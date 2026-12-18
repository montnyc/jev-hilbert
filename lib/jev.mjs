// Wrapper over the TypeSafe SDK: timeout and retry settings, call, HTTP-attempt and token counts,
// a request trace, and one wire format for images.
import { AsyncLocalStorage } from "node:async_hooks";
import sharp from "sharp";
import { TypeSafeClient, noul, choice, image } from "@typesafe-ai/sdk";

export { noul, choice, image };
export const TIMEOUT_MS = 60000;
export const MAX_RETRIES = 2;
export const DEFAULT_MODEL = "jev-latest";

// Wire format for images. PNG is several times larger than JPEG q90 4:4:4 and slower to upload, with the
// same token cost, so ask() transcodes PNG to JPEG.
export const WIRE_JPEG = { quality: 90, chromaSubsampling: "4:4:4" };
const isPng = (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;

/** PNG -> JPEG q90 4:4:4 (alpha flattened onto black) when format is "jpeg". Non-PNG buffers pass unchanged. */
export async function toWire(buf, format = "jpeg") {
  if (format !== "jpeg" && format !== "png") throw new Error(`jev: unknown imageFormat ${format}`);
  if (format === "png" || !isPng(buf)) return buf;
  return sharp(buf).flatten({ background: "#000" }).jpeg(WIRE_JPEG).toBuffer();
}

/**
 * createJev({ log, maxInFlight, imageFormat }) -> { ask, abort, stats, trace }
 * ask(state, questions, { model }) is one logical request. state values that are Buffers are wrapped with image().
 * Returns the answers object keyed by question name. Failures are recorded in the trace and re-thrown.
 * maxInFlight caps concurrent requests (extra ones wait). Each trace record has waitMs, and stats().queued
 * counts requests that had to wait.
 * abort(reason) cancels every in-flight and queued request and makes later ask() calls throw (used by the
 * caller on timeout). An external `signal` does the same.
 * imageFormat: "jpeg" (default) transcodes PNG buffers to JPEG q90 4:4:4 before sending; "png" sends as given.
 * HTTP attempts: the SDK retries a timed-out or failed attempt itself. A counting fetch records each attempt
 * per request (trace()[i].attempts, stats().httpAttempts). With an injected `client`, both are null.
 */
export function createJev({ log = () => {}, maxInFlight = 24, client, signal, imageFormat = "jpeg" } = {}) {
  if (imageFormat !== "jpeg" && imageFormat !== "png") throw new Error(`jev: unknown imageFormat ${imageFormat}`);
  const t0 = performance.now();
  const als = new AsyncLocalStorage();
  let httpAttempts = 0;
  const countingFetch = async (input, init) => {
    const rec = als.getStore(), a = { t: Math.round(performance.now() - t0), status: null, error: null };
    httpAttempts++;
    rec?.attempts.push(a);
    try { const res = await globalThis.fetch(input, init); a.status = res.status; return res; }
    catch (e) { a.error = String(e?.name ?? e).slice(0, 80); throw e; }
  };
  const ownFetch = !client;
  const c = client ?? new TypeSafeClient({
    defaultHeaders: { "TypeSafe-Danger-Zone-Images": "true" }, // image input is experimental; the SDK docs opt in with this header
    timeout: TIMEOUT_MS,
    retry: { maxRetries: MAX_RETRIES },
    fetch: countingFetch,
  });
  const records = [];
  let calls = 0, inputTokens = 0, outputTokens = 0, ms = 0, errors = 0, inFlight = 0, peak = 0, queued = 0;
  const waiters = [];
  const ctl = new AbortController();
  if (signal) { if (signal.aborted) ctl.abort(signal.reason); else signal.addEventListener("abort", () => ctl.abort(signal.reason), { once: true }); }
  ctl.signal.addEventListener("abort", () => { while (waiters.length) waiters.shift()(); }, { once: true });
  const aborted = () => { if (ctl.signal.aborted) throw new Error(`jev: aborted (${ctl.signal.reason?.message ?? ctl.signal.reason ?? "no reason"})`); };
  const acquire = async () => {
    if (inFlight >= maxInFlight) queued++;
    while (inFlight >= maxInFlight) { aborted(); await new Promise((r) => waiters.push(r)); }
    aborted();
    inFlight++; peak = Math.max(peak, inFlight);
  };
  const release = () => { inFlight--; waiters.shift()?.(); };

  async function ask(state, questions, { model } = {}) {
    const qNames = Object.keys(questions);
    if (!qNames.length) throw new Error("jev.ask: no questions");
    const useModel = model ?? DEFAULT_MODEL;
    const st = {}; let nImages = 0, bytes = 0, rawBytes = 0;
    for (const [k, v] of Object.entries(state)) {
      if (Buffer.isBuffer(v)) { const w = await toWire(v, imageFormat); st[k] = image(w); nImages++; rawBytes += v.length; bytes += w.length; }
      else st[k] = v;
    }
    aborted();
    const asked = performance.now();
    await acquire();
    const start = performance.now();
    const rec = { t: Math.round(start - t0), waitMs: Math.round(start - asked), model: useModel, nImages, nQuestions: qNames.length, bytes, rawBytes, imageFormat, attempts: ownFetch ? [] : null, ms: 0, inputTokens: null, outputTokens: null, error: null };
    records.push(rec);
    calls++;
    try {
      const r = await als.run(rec, () => c.systemOne({ model: useModel, state: st, questions }, { timeout: TIMEOUT_MS, retry: { maxRetries: MAX_RETRIES }, signal: ctl.signal }));
      rec.inputTokens = r.usage?.input_tokens ?? null; rec.outputTokens = r.usage?.output_tokens ?? null;
      inputTokens += rec.inputTokens ?? 0; outputTokens += rec.outputTokens ?? 0;
      return r.answers;
    } catch (e) {
      rec.error = String(e?.message ?? e).slice(0, 300); errors++;
      throw e;
    } finally {
      rec.ms = Math.round(performance.now() - start); ms += rec.ms;
      release();
      const nA = rec.attempts?.length ?? 0;
      log(`jev #${calls} ${useModel} ${nImages}img ${qNames.length}q ${(bytes / 1e6).toFixed(2)}MB ${rec.ms}ms${nA > 1 ? ` (${nA} HTTP attempts)` : ""}${rec.error ? " ERROR " + rec.error : ""}`);
    }
  }
  return {
    ask,
    abort: (reason = new Error("aborted by caller")) => ctl.abort(reason),
    // calls = ask() calls that started; httpAttempts = HTTP attempts including SDK retries (null with an
    // injected client). inputTokens counts successful requests only: a failed attempt reports no usage.
    stats: () => ({
      calls, httpAttempts: ownFetch ? httpAttempts : null,
      retries: ownFetch ? records.reduce((s, r) => s + Math.max(0, r.attempts.length - 1), 0) : null,
      inputTokens, outputTokens, ms, errors, peakInFlight: peak, queued, imageFormat,
      bytes: records.reduce((s, r) => s + r.bytes, 0),
    }),
    trace: () => records.map((r) => ({ ...r, attempts: r.attempts ? r.attempts.map((a) => ({ ...a })) : null })),
  };
}
