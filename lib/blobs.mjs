// Icon segmentation: threshold -> 8-connected components -> merge nearby parts -> drop specks.
// Classical CV for layout only. Nothing here knows what the target looks like.
import { loadImage } from "./image.mjs";

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

/**
 * @param {string|{data,width,height}} src image path or loaded image
 * @param {{threshold?:number, gapFrac?:number, minAreaFrac?:number}} opts
 *   threshold: max(R,G,B) above this counts as ink (JPEG noise on black stays below ~30).
 *   gapFrac: parts whose ink pixels come within max(1, round(gapFrac * median component size)) px merge into one blob.
 *     0.05 gives a 1 px gap for icons about 27 px across: thin-outline icons stay whole and touching
 *     neighbors stay apart.
 *   minAreaFrac: merged blobs smaller than this fraction of the median blob area are dropped as specks.
 * @returns {{blobs: Array, labels: Int32Array, stats: {count, dropped, medianW, medianH, medianSize, gap, threshold}}}
 *   labels: per pixel (y*W+x) the id of the blob that owns that ink pixel, or -1 (background or a dropped speck).
 */
export async function extractBlobsWithStats(src, { threshold = 32, gapFrac = 0.05, minAreaFrac = 0.1 } = {}) {
  const img = typeof src === "string" ? await loadImage(src) : src;
  const { data, width: W, height: H } = img;
  const ink = (p) => Math.max(data[p * 3], data[p * 3 + 1], data[p * 3 + 2]) > threshold;
  const lab = new Int32Array(W * H).fill(-1);
  const comps = [];
  const stack = [];
  for (let s = 0; s < W * H; s++) {
    if (lab[s] >= 0 || !ink(s)) continue;
    const id = comps.length;
    const c = { x0: W, y0: H, x1: 0, y1: 0, area: 0 };
    lab[s] = id; stack.push(s);
    while (stack.length) {
      const p = stack.pop(), x = p % W, y = (p / W) | 0;
      c.area++;
      if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x; if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const q = ny * W + nx;
        if (lab[q] >= 0 || !ink(q)) continue;
        lab[q] = id; stack.push(q);
      }
    }
    comps.push(c);
  }
  if (!comps.length) return { blobs: [], labels: lab, stats: { count: 0, dropped: 0, medianW: 0, medianH: 0, medianSize: 0, gap: 0, threshold } };

  // Merge parts that come within `gap` pixels of each other (pixel distance, not box distance, so
  // neighboring icons with overlapping boxes stay apart). Union-find over component labels.
  const medSize = median(comps.map((c) => Math.max(c.x1 - c.x0 + 1, c.y1 - c.y0 + 1)));
  const gap = Math.max(1, Math.round(gapFrac * medSize));
  const parent = comps.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const l = lab[y * W + x];
    if (l < 0) continue;
    for (let dy = 0; dy <= gap; dy++) for (let dx = -gap; dx <= gap; dx++) {
      if (dy === 0 && dx <= 0) continue; // forward half-window only
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny >= H || nx >= W) continue;
      const m = lab[ny * W + nx];
      if (m >= 0 && m !== l) { const ra = find(l), rb = find(m); if (ra !== rb) parent[rb] = ra; }
    }
  }
  const groups = new Map();
  comps.forEach((c, i) => {
    const r = find(i), g = groups.get(r);
    if (!g) groups.set(r, { ...c, root: r });
    else { g.x0 = Math.min(g.x0, c.x0); g.y0 = Math.min(g.y0, c.y0); g.x1 = Math.max(g.x1, c.x1); g.y1 = Math.max(g.y1, c.y1); g.area += c.area; }
  });
  const all = [...groups.values()];
  const minArea = minAreaFrac * median(all.map((g) => g.area));
  const merged = all.filter((g) => g.area >= minArea);
  // Reading order: by center y, then x.
  merged.sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1) || a.x0 - b.x0);
  const blobs = merged.map((g, id) => ({
    id, x0: g.x0, y0: g.y0, x1: g.x1, y1: g.y1, // inclusive pixel bounds
    cx: (g.x0 + g.x1 + 1) / 2, cy: (g.y0 + g.y1 + 1) / 2, area: g.area,
  }));
  // Relabel pixels from component index to final blob id (-1 for dropped specks).
  const rootToId = new Map(merged.map((g, id) => [g.root, id]));
  const compToId = new Int32Array(comps.length);
  for (let i = 0; i < comps.length; i++) compToId[i] = rootToId.get(find(i)) ?? -1;
  for (let p = 0; p < lab.length; p++) if (lab[p] >= 0) lab[p] = compToId[lab[p]];
  const stats = {
    count: blobs.length,
    dropped: all.length - merged.length, // specks below minAreaFrac * median area
    medianW: median(blobs.map((b) => b.x1 - b.x0 + 1)),
    medianH: median(blobs.map((b) => b.y1 - b.y0 + 1)),
    medianSize: median(blobs.map((b) => Math.max(b.x1 - b.x0 + 1, b.y1 - b.y0 + 1))),
    gap, threshold,
  };
  return { blobs, labels: lab, stats };
}

/**
 * Entry point: returns the blob array with `.stats` and `.labels` (non-enumerable, so JSON dumps
 * stay small) attached. Pass `blobs.labels` to maskedRaw for exact masks.
 */
export async function extractBlobs(src, opts) {
  const { blobs, labels, stats } = await extractBlobsWithStats(src, opts);
  blobs.stats = stats;
  Object.defineProperty(blobs, "labels", { value: labels, enumerable: false });
  return blobs;
}
