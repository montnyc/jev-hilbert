// Browser replay of the recorded run. Loads hilbert.wasm (the same 5.7 KB core the Node search uses), feeds
// it the icons and the recorded Jev answers, and lets the core make every decision here in the browser.
// It checks each planned piece and each posterior against the recording, so the demo cannot drift from
// what really happened.
//
// Usage:
//   import { loadReplay } from "./replay.js";
//   const run = await loadReplay();            // throws if the in-browser core disagrees with the recording
//   run.blobs[i]      icon i: {x0,y0,x1,y1 (exclusive), cx, cy} in puzzle pixels
//   run.order[pos]    icon index at Hilbert position pos (0 .. n-1)
//   run.posterior0    weight per Hilbert position before any call (flat, sums to 1)
//   run.calls[c]      { call, question, pieces: [{j,a,b,icons,single,crop,zoom,image,prob,check}], none,
//                       posterior (per Hilbert position, after this call), leader {pos,blob,p,v}, status }
//   run.result        { blob, pos, x, y, box, p, check }
//   run.stats         { calls, totalMs, inputTokens, outputTokens, bytesSent }
//   run.hilbert(order, d) -> [x, y]   Hilbert d2xy from the WASM core
//   run.url(path)     resolves a data path such as run.calls[0].pieces[3].image
//   run.verified      true: the WASM core in this browser reproduced every piece and weight
//   run.wasmBytes     size of hilbert.wasm
const DATA = new URL("../data/", import.meta.url);

const PARAM_IDS = {
  kMax: 0, kConfirm: 1, tokenBudget: 2, pxPerToken: 3, readablePx: 4, maxIconPx: 5, minSide: 6, maxSide: 7,
  eps: 8, pStop: 9, pLead: 10, vYes: 11, maxRounds: 12, maxCalls: 13, gMax: 14, padFrac: 15, minPad: 16, duelK: 17,
};

export async function loadReplay() {
  const [run, bytes] = await Promise.all([
    fetch(new URL("run.json", DATA)).then((r) => { if (!r.ok) throw new Error(`run.json: HTTP ${r.status}`); return r.json(); }),
    fetch(new URL("hilbert.wasm", DATA)).then((r) => { if (!r.ok) throw new Error(`hilbert.wasm: HTTP ${r.status}`); return r.arrayBuffer(); }),
  ]);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const ex = instance.exports;
  const check = (what, code) => { if (code < 0) throw new Error(`hilbert.wasm ${what}: error ${code}`); return code; };
  for (const [k, id] of Object.entries(PARAM_IDS)) {
    if (!Number.isFinite(run.params[k])) throw new Error(`run.json: parameter ${k} missing or not a finite number`);
    ex.set_param(id, run.params[k]);
  }
  const n = run.blobs.length;
  const B = new Int32Array(ex.memory.buffer, ex.ptr_blobs(), n * 4);
  run.blobs.forEach((b, i) => { B[i * 4] = b.x0; B[i * 4 + 1] = b.y0; B[i * 4 + 2] = b.x1; B[i * 4 + 3] = b.y1; });
  check("init", ex.init(n, run.image.width, run.image.height));
  const order = Array.from(new Int32Array(ex.memory.buffer, ex.ptr_order(), n));
  if (order.some((b, p) => b !== run.order[p])) throw new Error("replay: Hilbert order differs from the recording");
  const post = () => Array.from(new Float64Array(ex.memory.buffer, ex.ptr_post(), n));
  const close = (a, b) => Math.abs(a - b) <= 1e-4 * Math.max(1e-9, Math.abs(b)) + 1e-9;

  for (const c of run.calls) {
    const k = check("plan", ex.plan());
    if (k !== c.pieces.length) throw new Error(`replay call ${c.call}: core planned ${k} pieces, recording has ${c.pieces.length}`);
    const s = ex.opt_stride() / 4, raw = new Int32Array(ex.memory.buffer, ex.ptr_opts(), k * s);
    c.pieces.forEach((p, j) => {
      if (raw[j * s] !== p.a || raw[j * s + 1] !== p.b) throw new Error(`replay call ${c.call} piece ${j}: core planned ${raw[j * s]}-${raw[j * s + 1]}, recording ${p.a}-${p.b}`);
    });
    const P = new Float64Array(ex.memory.buffer, ex.ptr_ans_prob(), k), V = new Float64Array(ex.memory.buffer, ex.ptr_ans_v(), k);
    const N = new Float64Array(ex.memory.buffer, ex.ptr_ans_none(), ex.g_max());
    c.pieces.forEach((p, j) => { P[j] = p.prob; V[j] = p.check == null ? -1 : p.check; });
    N.fill(0); N[0] = c.none;
    const st = check("tell", ex.tell(c.call));
    const said = ["continue", "done", "cap hit"][st];
    if (said !== c.status) throw new Error(`replay call ${c.call}: core says ${said}, recording ${c.status}`);
    const now = post();
    const bad = now.findIndex((v, i) => !close(v, c.posterior[i]));
    if (bad >= 0) throw new Error(`replay call ${c.call}: posterior at ${bad} is ${now[bad]}, recording ${c.posterior[bad]}`);
    c.posterior = now; // full precision from the core
  }
  if (ex.leader_blob() !== run.result.blob) throw new Error("replay: final leader differs from the recording");

  run.hilbert = (ord, d) => { const v = ex.hilbert_d2xy(ord, d); return [Number(v >> 32n), Number(v & 0xffffffffn)]; }; // packed x<<32 | y
  run.url = (path) => new URL(path.replace(/^data\//, ""), DATA).href;
  run.verified = true;
  run.wasmBytes = bytes.byteLength;
  return run;
}
