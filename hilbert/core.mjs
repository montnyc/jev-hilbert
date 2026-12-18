// Thin JS wrapper around hilbert.wat: loads the module and moves numbers in and out of its memory.
// No decisions here; plan/tell/stop all live in the WAT.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadWat } from "../lib/wat.mjs";

export const WAT_PATH = join(dirname(fileURLToPath(import.meta.url)), "hilbert.wat");

// Parameter ids and the values the search uses. Each describes Jev or the probability model, not one image.
// setParams() sets every one.
export const PARAM_IDS = {
  kMax: 0, kConfirm: 1, tokenBudget: 2, pxPerToken: 3, readablePx: 4, maxIconPx: 5, minSide: 6, maxSide: 7,
  eps: 8, pStop: 9, pLead: 10, vYes: 11, maxRounds: 12, maxCalls: 13, gMax: 14, padFrac: 15, minPad: 16, duelK: 17,
};
export const DEFAULT_PARAMS = {
  kMax: 48, kConfirm: 12, tokenBudget: 26000, pxPerToken: 320, readablePx: 36, maxIconPx: 200, minSide: 320, maxSide: 1568,
  eps: 0.005, pStop: 0.9, pLead: 0.5, vYes: 0.7, maxRounds: 8, maxCalls: 12, gMax: 8, padFrac: 0.3, minPad: 4, duelK: 8,
};
export const ERRORS = {
  [-1]: "bad blob count or image size", [-2]: "wrong call order", [-3]: "more than 256 options in one round (K_MAX)", [-4]: "more groups than gMax (image too large for the token budget)",
  [-5]: "answer out of range", [-6]: "a group's answers sum to 0", [-7]: "posterior not finite or zero", [-8]: "bad parameter", [-9]: "bad blob box",
};
const check = (what, code) => { if (code < 0) throw new Error(`hilbert.wat ${what}: error ${code} (${ERRORS[code] ?? "unknown"})`); return code; };

export async function loadCore() {
  const ex = await loadWat(WAT_PATH, {});
  const mem = () => ex.memory.buffer;
  const i32 = (ptr, n) => new Int32Array(mem(), ptr, n);
  const f64 = (ptr, n) => new Float64Array(mem(), ptr, n);
  let n = 0;
  const core = {
    ex,
    setParams(params) {
      for (const [k, id] of Object.entries(PARAM_IDS)) {
        if (!(k in params) || !Number.isFinite(params[k])) throw new Error(`hilbert: parameter ${k} missing or not a finite number`);
        ex.set_param(id, params[k]);
      }
      for (const k of Object.keys(params)) if (!(k in PARAM_IDS)) throw new Error(`hilbert: unknown parameter ${k}`);
    },
    param: (k) => ex.get_param(PARAM_IDS[k]),
    /** blobs: [{x0,y0,x1,y1}] with INCLUSIVE x1/y1 (lib convention); stored exclusive in the WAT. */
    init(blobs, width, height) {
      if (blobs.length > ex.n_max()) throw new Error(`hilbert: ${blobs.length} blobs > N_MAX ${ex.n_max()}`);
      const b = i32(ex.ptr_blobs(), blobs.length * 4);
      blobs.forEach((q, i) => { b[i * 4] = q.x0; b[i * 4 + 1] = q.y0; b[i * 4 + 2] = q.x1 + 1; b[i * 4 + 3] = q.y1 + 1; });
      n = blobs.length;
      return check("init", ex.init(blobs.length, width, height));
    },
    order: () => Array.from(i32(ex.ptr_order(), n)),
    posterior: () => Array.from(f64(ex.ptr_post(), n)),
    plan() {
      const k = check("plan", ex.plan());
      const s = ex.opt_stride() / 4, raw = i32(ex.ptr_opts(), k * s), zoom = f64(ex.ptr_opts(), (k * s) / 2);
      const opts = [];
      for (let j = 0; j < k; j++) {
        const r = raw.subarray(j * s, j * s + s);
        opts.push({ j, a: r[0], b: r[1], group: r[2], flags: r[3], single: !!(r[3] & 1), reask: !!(r[3] & 2), unfit: !!(r[3] & 4), anchor: !!(r[3] & 8),
          x0: r[4], y0: r[5], x1: r[6], y1: r[7], outW: r[8], outH: r[9], sw: r[10], sh: r[11], zoom: zoom[(j * s + 12) / 2] });
      }
      return { opts, nGroups: ex.n_groups(), kind: ["normal", "confirm", "duel"][ex.plan_kind()], pxBudget: ex.px_budget() };
    },
    /** answers: { prob: number[] per option, v: (number|null)[] per option, none: number[] per group } */
    tell({ prob, v, none }, calls) {
      const k = ex.n_opts(), P = f64(ex.ptr_ans_prob(), k), V = f64(ex.ptr_ans_v(), k), N = f64(ex.ptr_ans_none(), ex.g_max());
      for (let j = 0; j < k; j++) { P[j] = prob[j] ?? 0; V[j] = v[j] == null ? -1 : v[j]; }
      for (let g = 0; g < ex.g_max(); g++) N[g] = none[g] ?? 0;
      return check("tell", ex.tell(calls));
    },
    tellFail: (reason, calls) => check("tell_fail", ex.tell_fail(reason, calls)),
    leader: () => ({ pos: ex.leader_pos(), blob: ex.leader_blob(), p: ex.leader_p(), v: ex.leader_v(), single: !!ex.leader_single() }),
    info: () => ({ rounds: ex.rounds(), pieces: ex.n_pieces(), medianSide: ex.median_side(), pad: ex.pad_px(), zRead: ex.z_read() }),
  };
  return core;
}
