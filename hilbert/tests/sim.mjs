// Jev-free helpers for the offline tests: synthetic blob layouts and a fake Jev. Its answers: target option
// 0.4-0.9, decoy options 0.1-0.4, none 0.1-0.2, jitter 0.1; single-blob checks: target 0.9, decoy 0.4, plain 0.02.
export const mulberry32 = (a) => () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

/** Jittered grid of icon boxes (inclusive bounds, lib convention) on a W x H image. */
export function gridBlobs(rnd, { W = 1671, H = 941, step = 31, size = 25 } = {}) {
  const blobs = [];
  for (let y = 4; y + size + 4 < H; y += step) for (let x = 4; x + size + 4 < W; x += step) {
    const w = Math.max(8, Math.round(size * (0.6 + 0.6 * rnd()))), h = Math.max(8, Math.round(size * (0.6 + 0.6 * rnd())));
    const x0 = x + Math.floor(rnd() * 3), y0 = y + Math.floor(rnd() * 3);
    blobs.push({ id: blobs.length, x0, y0, x1: Math.min(W - 1, x0 + w - 1), y1: Math.min(H - 1, y0 + h - 1) });
  }
  for (const b of blobs) { b.cx = (b.x0 + b.x1 + 1) / 2; b.cy = (b.y0 + b.y1 + 1) / 2; }
  return { blobs, W, H };
}

/**
 * Fake Jev for one run. target: blob index; decoys: blob indices that Jev half-confuses with the target.
 * misrankFirst: in the first round the target's option is pushed below the two strongest decoy options.
 * preferDecoy: Jev always prefers decoys[0] over the target, and gives it check `decoyCheck`.
 */
export function makeFakeJev(rnd, order, { target, decoys = [], misrankFirst = false, preferDecoy = false, decoyCheck = 0.4, targetCheck = 0.9 }) {
  const posOf = new Map(order.map((b, p) => [b, p]));
  const tPos = posOf.get(target), dPos = decoys.map((d) => posOf.get(d));
  let round = 0;
  const jit = () => (rnd() - 0.5) * 0.2;
  const contains = (o, p) => p !== undefined && o.a <= p && p < o.b;
  const ask = async (plan) => {
    round++;
    const prob = [], v = [], none = [];
    for (let g = 0; g < plan.nGroups; g++) {
      const os = plan.opts.filter((o) => o.group === g);
      // Probabilities: target option 0.4-0.9, decoy options 0.1-0.4 (halved for a lone
      // decoy icon), none 0.1-0.2, each with +-0.1 jitter; the remaining options share what is left.
      const named = os.map((o) => {
        const hasT = contains(o, tPos), nD = dPos.filter((p) => contains(o, p)).length;
        if (preferDecoy && contains(o, dPos[0]) && !hasT) return 0.7 + jit();
        if (preferDecoy && hasT) return 0.1 + 0.5 * jit();
        if (hasT) return 0.4 + 0.5 * rnd() + jit();
        if (nD) return (0.1 + 0.3 * rnd()) * (o.b - o.a === 1 ? 0.5 : 1) + jit();
        return null;
      });
      if (misrankFirst && round === 1) {
        const ti = os.findIndex((o) => contains(o, tPos));
        if (ti >= 0) {
          // two other options are pushed above the target
          const others = os.map((_, i) => i).filter((i) => i !== ti).sort(() => rnd() - 0.5).slice(0, 2);
          named[ti] = 0.15; others.forEach((i, k) => { named[i] = 0.35 - 0.05 * k; });
        }
      }
      let nn = 0.1 + 0.1 * rnd() + jit() * 0.5;
      const fixed = named.reduce((s, x) => s + (x == null ? 0 : Math.max(0, x)), 0) + Math.max(0, nn);
      const rest = Math.max(0.02, 1 - fixed), wts = os.map((_, i) => (named[i] == null ? rnd() : 0)), W = wts.reduce((s, x) => s + x, 0) || 1;
      const raw = os.map((_, i) => (named[i] == null ? (rest * wts[i]) / W : Math.max(0, named[i])));
      const Z = raw.reduce((s, x) => s + x, 0) + Math.max(0, nn);
      os.forEach((o, i) => { prob[o.j] = Math.round((raw[i] / Z) * 100) / 100; });
      none[g] = Math.round((Math.max(0, nn) / Z) * 100) / 100;
      os.forEach((o) => {
        if (!o.single) { v[o.j] = null; return; }
        const p = o.a;
        let s = p === tPos ? targetCheck : dPos.includes(p) ? decoyCheck : 0.02;
        if (preferDecoy && p === tPos) s = 0.3;
        v[o.j] = Math.min(1, Math.max(0, Math.round((s + jit() * 0.5) * 100) / 100));
      });
    }
    return { prob, v, none };
  };
  return { ask, rounds: () => round, tPos };
}
