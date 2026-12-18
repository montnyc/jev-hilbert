// Compiles hilbert/hilbert.wat to demo/data/hilbert.wasm (the file the browser demo loads).
// Run: npm run build:wasm
import { readFile, writeFile } from "node:fs/promises";
import wabtInit from "wabt";

const WAT = new URL("../hilbert/hilbert.wat", import.meta.url);
const OUT = new URL("../demo/data/hilbert.wasm", import.meta.url);
const wabt = await wabtInit();
const mod = wabt.parseWat("hilbert.wat", await readFile(WAT, "utf8"),
  { bulk_memory: true, mutable_globals: true, sat_float_to_int: true, sign_extension: true, simd: false });
mod.validate();
const { buffer } = mod.toBinary({});
mod.destroy();
await writeFile(OUT, buffer);
console.log(`wrote demo/data/hilbert.wasm: ${buffer.length} bytes`);
