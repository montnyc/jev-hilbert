// Search: noisy k-ary bisection along a Hilbert curve.
// The host (this file) does I/O only: load, segment, render the options the WAT asks for, call Jev, write the
// answers back. hilbert.wat decides what to ask, how to update the posterior and when to stop.
import sharp from "sharp";
import { noul, choice } from "../lib/jev.mjs";
import { loadImage, maskedRaw, prepareReference } from "../lib/image.mjs";
import { extractBlobs } from "../lib/blobs.mjs";
import { loadCore, DEFAULT_PARAMS } from "./core.mjs";

export const MODEL = "jev-latest";
export const JPEG = { quality: 90, chromaSubsampling: "4:4:4" };
export const pickText = (names) => `Which one of the images ${names.map((n) => "`" + n + "`").join(", ")} contains an icon with the same shape as \`logo\`? Answer none if no image does.`;
export const checkText = (name) => `The icon in \`${name}\` is the same logo as \`logo\`: the identical design, ignoring size and blur.`;
const isTokenCap = (e) => /max_tokens_exceeded/i.test(String(e?.message ?? e));
// An abort (caller timeout) stops the run. Other errors count as one failed request.
const isAbort = (e) => /abort/i.test(`${e?.name ?? ""} ${e?.message ?? e}`);
const errText = (e) => String(e?.message ?? e).slice(0, 160);

/**
 * The ask/tell loop, shared by find() and the offline tests.
 * askRound(plan) -> { prob[], v[], none[], errors? } fires one request per group, all together (one round).
 * A group whose request failed has none[g] = -1 and errors[g] set; the WAT treats it as no evidence and
 * asks its pieces again next round. A token-cap failure in any group is thrown instead (whole round re-planned
 * with a smaller budget).
 * calls() -> requests made so far (for the WAT's call cap).
 * Throws if every request of the run failed.
 */
export async function search(core, askRound, { calls, log = () => {} }) {
  const history = [], errors = [];
  let status = 0, waves = 0, fails = 0, requestFails = 0, okRequests = 0;
  for (;;) {
    const plan = core.plan();
    waves++;
    const sizes = plan.opts.map((o) => o.b - o.a);
    const estPx = plan.opts.reduce((s, o) => s + o.outW * o.outH, 0);
    let answers;
    try {
      answers = await askRound(plan);
    } catch (e) {
      if (!isTokenCap(e)) throw e;
      fails++;
      log(`round ${waves}: token cap hit (${String(e.message).slice(0, 120)}); budget x0.7, re-plan`);
      history.push({ round: waves, kind: plan.kind, options: plan.opts.length, groups: plan.nGroups, estPx, failed: "max_tokens_exceeded" });
      status = core.tellFail(1, calls());
      if (status === 2) break;
      continue;
    }
    const failedGroups = [];
    for (let g = 0; g < plan.nGroups; g++) {
      if (answers.none[g] === -1) { failedGroups.push(g); errors.push(`round ${waves} group ${g}: ${answers.errors?.[g] ?? "unknown error"}`); }
      else okRequests++;
    }
    requestFails += failedGroups.length;
    if (failedGroups.length) log(`round ${waves}: ${failedGroups.length}/${plan.nGroups} request(s) failed (${errors.at(-1)}); their pieces are asked again next round`);
    status = core.tell(answers, calls());
    const L = core.leader();
    const rec = { round: waves, kind: plan.kind, options: plan.opts.length, groups: plan.nGroups, singles: plan.opts.filter((o) => o.single).length,
      minSize: Math.min(...sizes), maxSize: Math.max(...sizes), estPx, leaderBlob: L.blob, leaderP: +L.p.toFixed(4), leaderV: +L.v.toFixed(3), status, failedGroups: failedGroups.length };
    history.push(rec);
    log(`round ${waves} (${plan.kind}): ${plan.opts.length} options in ${plan.nGroups} request(s), pieces ${rec.minSize}-${rec.maxSize} blobs, ${rec.singles} single, est ${estPx} px; leader blob ${L.blob} P=${L.p.toFixed(3)} check=${L.v.toFixed(2)} -> ${["continue", "done", "cap hit"][status]}`);
    if (status !== 0) break;
  }
  if (okRequests === 0) throw new Error(`hilbert: every Jev request failed (${requestFails} request errors, ${fails} token caps): ${errors.slice(0, 3).join(" | ")}`);
  return { status, waves, fails, requestFails, errors, history };
}

/** Render one option: only the piece's blobs visible, crop, enlarge, center on black, JPEG. */
export async function renderOption(img, blobs, order, o) {
  const keep = [];
  for (let p = o.a; p < o.b; p++) keep.push(blobs[order[p]]);
  const masked = maskedRaw(img, keep, { pad: 1, labels: blobs.labels });
  const w = o.x1 - o.x0, h = o.y1 - o.y0;
  const padX = o.outW - o.sw, padY = o.outH - o.sh;
  return sharp(masked.data, { raw: { width: img.width, height: img.height, channels: 3 } })
    .extract({ left: o.x0, top: o.y0, width: w, height: h })
    .resize(o.sw, o.sh, { kernel: "lanczos3", fit: "fill" })
    .extend({ left: padX >> 1, right: padX - (padX >> 1), top: padY >> 1, bottom: padY - (padY >> 1), background: { r: 0, g: 0, b: 0 } })
    .jpeg(JPEG).toBuffer();
}

function jevAsker({ img, blobs, order, ref, jev, log }) {
  let round = 0;
  return async (plan) => {
    round++;
    const images = await Promise.all(plan.opts.map((o) => renderOption(img, blobs, order, o)));
    return askGroups(plan, images, { ref, jev, log, round });
  };
}

/**
 * Fire one request per group of a planned round, all together, and turn the replies into WAT answers.
 * images[j] is option j's rendered image. Abort and token-cap errors are thrown; any other failed request
 * becomes none[g] = -1 (no evidence) with its message in errors[g].
 */
export async function askGroups(plan, images, { ref, jev, log = () => {}, round = 0 }) {
  const groups = Array.from({ length: plan.nGroups }, (_, g) => plan.opts.filter((o) => o.group === g));
  // allSettled: a failed request loses only its own group's answers.
  const settled = await Promise.allSettled(groups.map(async (os) => {
    const state = { logo: ref }, questions = {}, options = {}, names = [];
    os.forEach((o, i) => {
      const name = `t${i}`;
      names.push(name); state[name] = images[o.j]; options[name] = null;
      if (o.single) questions[`v${i}`] = noul(checkText(name));
    });
    options.none = null;
    questions.pick = choice(pickText(names), options);
    const ans = await jev.ask(state, questions, { model: MODEL });
    const probs = ans?.pick?.probabilities;
    if (!probs || typeof probs !== "object") throw new Error(`hilbert: no choice probabilities in answer: ${JSON.stringify(ans?.pick)}`);
    return { os, ans, probs };
  }));
  const abort = settled.find((r) => r.status === "rejected" && isAbort(r.reason));
  if (abort) throw abort.reason;
  const cap = settled.find((r) => r.status === "rejected" && isTokenCap(r.reason));
  if (cap) throw cap.reason;
  const prob = [], v = [], none = [], errors = [];
  settled.forEach((r, g) => {
    if (r.status === "rejected") {
      none[g] = -1; errors[g] = errText(r.reason);
      for (const o of groups[g]) { prob[o.j] = 0; v[o.j] = null; }
      return;
    }
    const { os, ans, probs } = r.value;
    none[g] = probs.none ?? 0;
    os.forEach((o, i) => {
      prob[o.j] = probs[`t${i}`] ?? 0;
      if (o.single) {
        const s = ans[`v${i}`]?.noul;
        if (typeof s !== "number") log(`round ${round}: check v${i} missing in the answer; treated as not asked`);
        v[o.j] = typeof s === "number" ? s : null;
      } else v[o.j] = null;
    });
  });
  return { prob, v, none, errors };
}

/** Runs the search. params: optional overrides of DEFAULT_PARAMS. */
export async function find({ puzzlePath, referencePath, jev, log = () => {}, params = {} } = {}) {
  const t0 = performance.now();
  const P = { ...DEFAULT_PARAMS, ...params };
  const img = await loadImage(puzzlePath);
  const blobs = await extractBlobs(img);
  const ref = await prepareReference(referencePath, img);
  const core = await loadCore();
  core.setParams(P);
  core.init(blobs, img.width, img.height);
  const info = core.info();
  log(`hilbert: ${blobs.length} blobs (${blobs.stats.dropped} specks dropped), median side ${info.medianSide}px, readable zoom ${info.zRead.toFixed(2)}, pad ${info.pad}px`);
  const calls0 = jev.stats().calls, tok0 = jev.stats().inputTokens;
  const calls = () => jev.stats().calls - calls0;
  const res = await search(core, jevAsker({ img, blobs, order: core.order(), ref: ref.buffer, jev, log }), { calls, log });
  const L = core.leader(), b = blobs[L.blob];
  const side = Math.max(b.x1 - b.x0 + 1, b.y1 - b.y0 + 1);
  const notes = [
    res.status === 1 ? "done: stop rule met" : "cap hit: returning the current leader; stop rule not met",
    `P=${L.p.toFixed(3)} check=${L.v.toFixed(2)} single=${L.single}`,
    `calls=${calls()} inTokens=${jev.stats().inputTokens - tok0} tokenFails=${res.fails} requestFails=${res.requestFails}`,
    `ms=${Math.round(performance.now() - t0)}`,
  ];
  if (res.errors.length) notes.push(`request errors: ${res.errors.slice(0, 3).join(" | ")}${res.errors.length > 3 ? ` (+${res.errors.length - 3} more)` : ""}`);
  if (side > 1.8 * info.medianSide) notes.push(`blob is ${side}px, over 1.8x the median side: may be two icons merged`);
  return {
    x: b.cx, y: b.cy,
    box: { left: b.x0, top: b.y0, right: b.x1 + 1, bottom: b.y1 + 1 },
    confidence: L.p,
    rounds: res.waves,
    notes: notes.join("; "),
    history: res.history,
  };
}
