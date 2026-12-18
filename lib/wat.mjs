// Compile and instantiate a .wat file at runtime with the wabt npm package.
import { readFile } from "node:fs/promises";
import wabtInit from "wabt";

let wabtP;
/** loadWat(path, imports) -> instance.exports. Throws with the wabt message if the text does not parse/validate. */
export async function loadWat(path, imports = {}) {
  const wabt = await (wabtP ??= wabtInit());
  const src = await readFile(path, "utf8");
  const m = wabt.parseWat(path, src, { bulk_memory: true, mutable_globals: true, sat_float_to_int: true, sign_extension: true, simd: false });
  try {
    m.validate();
    const { buffer } = m.toBinary({});
    const { instance } = await WebAssembly.instantiate(buffer, imports);
    return instance.exports;
  } finally {
    m.destroy();
  }
}
