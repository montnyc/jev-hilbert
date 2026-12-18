// Image helpers. Images are {data: Buffer(RGB, 3 channels), width, height}.
// Layout and rendering only. No logo-finding logic lives here.
import sharp from "sharp";

const rawOpts = (img) => ({ raw: { width: img.width, height: img.height, channels: 3 } });

export async function loadImage(path) {
  const { data, info } = await sharp(path).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}
export const toPng = (img) => sharp(img.data, rawOpts(img)).png().toBuffer();
export const blankImage = (width, height) => ({ data: Buffer.alloc(width * height * 3), width, height });

/**
 * Mask: black out everything except the kept blobs. Returns the raw image {data, width, height}.
 * Each kept blob shows the pixels inside its box grown by `pad` px. With `labels` (blobs.labels from
 * extractBlobs) a pixel there is shown only if it is background/edge (-1) or owned by a kept blob, so a
 * neighbor whose box overlaps a kept box stays hidden. Without `labels`, whole boxes are copied.
 */
export function maskedRaw(img, keepBlobs, { pad = 1, labels } = {}) {
  if (labels && labels.length !== img.width * img.height) throw new Error(`maskedRaw: labels length ${labels.length} != ${img.width}x${img.height}`);
  const out = blankImage(img.width, img.height);
  const keepIds = labels ? new Set(keepBlobs.map((b) => b.id)) : null;
  for (const b of keepBlobs) {
    const x0 = Math.max(0, b.x0 - pad), x1 = Math.min(img.width - 1, b.x1 + pad);
    for (let y = Math.max(0, b.y0 - pad); y <= Math.min(img.height - 1, b.y1 + pad); y++) {
      if (!keepIds) { img.data.copy(out.data, (y * img.width + x0) * 3, (y * img.width + x0) * 3, (y * img.width + x1 + 1) * 3); continue; }
      for (let x = x0; x <= x1; x++) {
        const p = y * img.width + x, l = labels[p];
        if (l === -1 || keepIds.has(l)) { out.data[p * 3] = img.data[p * 3]; out.data[p * 3 + 1] = img.data[p * 3 + 1]; out.data[p * 3 + 2] = img.data[p * 3 + 2]; }
      }
    }
  }
  return out;
}

/** Measured pink of a puzzle: mean color of pixels whose brightest channel is in the top band of the ink. */
export function measurePink(img, { minMax = 180 } = {}) {
  let r = 0, g = 0, b = 0, n = 0;
  for (let i = 0; i < img.width * img.height; i++) {
    const R = img.data[i * 3], G = img.data[i * 3 + 1], B = img.data[i * 3 + 2];
    if (Math.max(R, G, B) >= minMax) { r += R; g += G; b += B; n++; }
  }
  if (!n) throw new Error("measurePink: no bright pixels found");
  return [r / n, g / n, b / n].map(Math.round);
}

/**
 * Recolor a reference to the puzzle's look: pink lines on black. Accepts dark-lines-on-color (like logo.png)
 * or an image that is already light-on-dark. Line strength = darkness relative to the field, or brightness.
 * Crops tight to the lines plus a margin, makes it square and scales it to outPx (default 400). Returns {buffer, img, pink, box}.
 */
export async function prepareReference(logoPath, puzzlePath, { marginFrac = 0.15, outPx = 400 } = {}) {
  const logo = await loadImage(logoPath), puzzle = typeof puzzlePath === "string" ? await loadImage(puzzlePath) : puzzlePath;
  const pink = measurePink(puzzle);
  const lum = (i) => 0.299 * logo.data[i * 3] + 0.587 * logo.data[i * 3 + 1] + 0.114 * logo.data[i * 3 + 2];
  const n = logo.width * logo.height, hist = new Array(256).fill(0);
  for (let i = 0; i < n; i++) hist[Math.round(lum(i))]++;
  // Polarity: a mostly dark image is already light-on-dark (strength = brightness); otherwise lines are the
  // dark minority on a field (strength = how much darker than the field = most common bright luminance).
  let darkCount = 0;
  for (let v = 0; v < 64; v++) darkCount += hist[v];
  const lightOnDark = darkCount > n / 2;
  let field = 255, best = -1;
  for (let v = 64; v < 256; v++) if (hist[v] > best) { best = hist[v]; field = v; } // field = most common non-dark level
  let peak = 255, acc = 0;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > n * 0.002) { peak = Math.max(v, 1); break; } }
  // Darkest line level (0.2th percentile from the bottom), so line cores map to full pink.
  let ink = 0; acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > n * 0.002) { ink = v; break; } }
  if (!lightOnDark && field - ink < 16) throw new Error(`prepareReference: lines (${ink}) and field (${field}) have almost the same brightness`);
  const strength = new Float32Array(n);
  let x0 = logo.width, y0 = logo.height, x1 = 0, y1 = 0;
  for (let i = 0; i < n; i++) {
    const s = Math.min(1, Math.max(0, lightOnDark ? lum(i) / peak : (field - lum(i)) / (field - ink))); strength[i] = s;
    if (s > 0.5) { const x = i % logo.width, y = (i / logo.width) | 0; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  }
  if (x1 < x0) throw new Error("prepareReference: no dark lines found in reference");
  const side = Math.ceil(Math.max(x1 - x0 + 1, y1 - y0 + 1) * (1 + 2 * marginFrac));
  const cx = (x0 + x1 + 1) / 2, cy = (y0 + y1 + 1) / 2;
  const sx = Math.round(cx - side / 2), sy = Math.round(cy - side / 2);
  const sq = blankImage(side, side);
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    const X = sx + x, Y = sy + y;
    if (X < 0 || Y < 0 || X >= logo.width || Y >= logo.height) continue;
    const s = strength[Y * logo.width + X];
    for (let c = 0; c < 3; c++) sq.data[(y * side + x) * 3 + c] = Math.round(pink[c] * s);
  }
  const data = await sharp(sq.data, rawOpts(sq)).resize(outPx, outPx, { kernel: "lanczos3" }).raw().toBuffer();
  const img = { data, width: outPx, height: outPx };
  return { buffer: await toPng(img), img, pink, box: { x0, y0, x1, y1 } };
}
