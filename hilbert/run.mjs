// node hilbert/run.mjs [puzzle] [reference] [--out found.png]
// Runs the search once with live Jev, prints the result, writes found.png (yellow circle + box at the answer).
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { createJev } from "../lib/jev.mjs";
import { find } from "./find.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)), ROOT = join(HERE, "..");
const argv = process.argv.slice(2), flag = (k) => { const i = argv.indexOf("--" + k); if (i < 0) return undefined; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const outPng = resolve(flag("out") ?? join(HERE, "found.png"));
const puzzlePath = resolve(argv[0] ?? join(ROOT, "demo/data/puzzle.jpg")), referencePath = resolve(argv[1] ?? join(ROOT, "demo/data/logo.png"));

const jev = createJev({ log: (m) => console.error("  " + m) });
const t0 = performance.now();
const res = await find({ puzzlePath, referencePath, jev, log: (m) => console.error(m) });
const ms = Math.round(performance.now() - t0), st = jev.stats();
const { history, ...result } = res;
console.log(JSON.stringify({ puzzle: relative(ROOT, puzzlePath), reference: relative(ROOT, referencePath), ...result, calls: st.calls, inputTokens: st.inputTokens, outputTokens: st.outputTokens, ms }, null, 2));

const meta = await sharp(puzzlePath).metadata(), b = res.box;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${meta.width}" height="${meta.height}">
  <circle cx="${res.x}" cy="${res.y}" r="${Math.max(b.right - b.left, b.bottom - b.top)}" fill="none" stroke="#ffee00" stroke-width="3"/>
  <rect x="${b.left}" y="${b.top}" width="${b.right - b.left}" height="${b.bottom - b.top}" fill="none" stroke="#00e5ff" stroke-width="1"/></svg>`;
await sharp(puzzlePath).composite([{ input: Buffer.from(svg) }]).png().toFile(outPng);
console.error(`wrote ${relative(process.cwd(), outPng)}`);
