// Static server for the demo. Serves only demo/ and node_modules/three/, to localhost only.
// Run: node demo/serve.mjs [port]   then open http://localhost:5178/demo/unroll/
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const PORT = Number(process.argv[2] ?? 5178);
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
const SERVED = ["/demo/", "/node_modules/three/"];
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".wasm": "application/wasm",
  ".jpg": "image/jpeg", ".png": "image/png", ".css": "text/css", ".svg": "image/svg+xml" };

createServer(async (req, res) => {
  try {
    // only answer requests addressed to this machine (blocks DNS rebinding from other sites)
    if (!ALLOWED_HOSTS.has(req.headers.host)) { res.writeHead(403).end("forbidden"); return; }
    let path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname));
    if (path.includes("..")) { res.writeHead(400).end(); return; }
    if (path.split("/").some((s) => s.startsWith("."))) { res.writeHead(404).end("not found"); return; }
    if (!SERVED.some((p) => path.startsWith(p))) { res.writeHead(404).end("not found"); return; }
    let file = join(ROOT, path);
    if ((await stat(file)).isDirectory()) file = join(file, "index.html");
    const body = await readFile(file);
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" }).end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
}).listen(PORT, "127.0.0.1", () => console.log(`demo on http://localhost:${PORT}/demo/unroll/  (4:5 cut: add ?fmt=4x5)`));
