// Unroll: the Hilbert curve turns the 2D puzzle into a 1D strip, and three noisy Jev answers stack up.
// Every frame is a pure function of the time t (seconds). Every number comes from run.json via replay.js.
import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { ShaderPass } from "three/addons/postprocessing/ShaderPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { loadReplay } from "./replay.js";
import { TL, CALLS, CAM_KEYS, FLOOR, PORTRAIT } from "./timeline.js";

// Two cuts share one timeline: 16:9 (1920 x 1080) and, with ?fmt=4x5, a 4:5 portrait (1080 x 1350).
const W = PORTRAIT ? 1080 : 1920, H = PORTRAIT ? 1350 : 1080;
if (PORTRAIT) document.body.classList.add("p45");
{
  const st = document.getElementById("stage"), sv = document.getElementById("svg");
  for (const e of [st, document.getElementById("gl"), sv]) { e.style.width = `${W}px`; e.style.height = `${H}px`; }
  sv.setAttribute("viewBox", `0 0 ${W} ${H}`);
}
const REDUCED_T = 54.5; // reduced motion: show the finished card

// ---------- math ----------
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const lerp = (a, b, u) => a + (b - a) * u;
const seg = (t, a, b) => clamp((t - a) / (b - a));
const eio = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
const eo = (x) => 1 - Math.pow(1 - x, 3);
const eo5 = (x) => 1 - Math.pow(1 - x, 5);
const sstep = (a, b, x) => { const u = clamp((x - a) / (b - a)); return u * u * (3 - 2 * u); };
const qb = (a, c, b, u) => (1 - u) * (1 - u) * a + 2 * (1 - u) * u * c + u * u * b; // quadratic bezier
const hash = (i) => { const s = Math.sin(i * 12.9898 + 78.233) * 43758.5453; return s - Math.floor(s); };
const pct = (p) => `${Math.round(p * 100)}%`; // Jev says and logo check: recorded to 2 decimals
const chance = (p) => { const v = p * 100; return v >= 10 ? `${Math.round(v)}%` : `${Number(v.toPrecision(2))}%`; };
const fmtInt = (n) => n.toLocaleString("en-US");
const win = (t, a, b, fi = 0.5, fo = 0.4) => eo(seg(t, a, a + fi)) * (1 - sstep(b - fo, b, t));

function fail(e) {
  const box = document.getElementById("err");
  box.style.display = "grid";
  box.innerHTML = "";
  box.append(document.createTextNode(`Could not load the replay.\n${e && e.message ? e.message : e}`));
  const s = document.createElement("small");
  s.textContent = "Run npm install and npm run demo from the repo root, then reload.";
  box.append(s);
  console.error(e);
}

// ---------- stage scaling (letterbox, never crop) ----------
const stage = document.getElementById("stage");
function fit() {
  const k = Math.min(innerWidth / W, innerHeight / H);
  stage.style.transform = `translate(${(innerWidth - W * k) / 2}px, ${(innerHeight - H * k) / 2}px) scale(${k})`;
  return k;
}

function loadImg(url) {
  return new Promise((res, rej) => {
    const im = new Image();
    im.onload = () => im.decode().then(() => res(im), () => res(im));
    im.onerror = () => rej(new Error(`image failed to load: ${url}`));
    im.src = url;
  });
}

// OKLCH -> linear sRGB (clamped to gamut). Used for an equal-lightness pink ramp.
function oklch(L, C, hDeg) {
  const h = (hDeg * Math.PI) / 180, a = C * Math.cos(h), b = C * Math.sin(h);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map((v) => clamp(v, 0, 1));
}

let run;
try {
  run = await loadReplay();
} catch (e) {
  fail(e);
  throw e;
}
try {
  await main(run);
} catch (e) {
  fail(e);
  throw e;
}

async function main(run) {
  const N = run.blobs.length;
  const IW = run.image.width, IH = run.image.height;
  const SIDE = Math.max(IW, IH); // Hilbert keys live on the square of side max(W, H) (see hilbert.wat init)
  const calls = run.calls;
  if (calls.length !== CALLS.length) throw new Error(`expected ${CALLS.length} calls in run.json, found ${calls.length}`);

  // ---------- images ----------
  const [puzzleImg, logoImg, ...cropImgs] = await Promise.all([
    loadImg(run.url(run.image.src)),
    loadImg(run.url(run.logo)),
    ...calls.flatMap((c) => c.pieces.map((p) => loadImg(run.url(p.image)))),
  ]);
  const crops = calls.map((c, ci) => c.pieces.map((p, j) => cropImgs[ci * 48 + j]));

  // ---------- renderer ----------
  const canvas = document.getElementById("gl");
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: "high-performance" });
  renderer.setClearColor(0x000000, 1); // the backdrop quad sets the real background color
  renderer.toneMapping = THREE.NoToneMapping;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(30, W / H, 10, 20000);

  const rt = new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType, samples: 4 });
  const composer = new EffectComposer(renderer, rt);
  composer.addPass(new RenderPass(scene, camera));
  // Only three things carry light above this threshold: the highlighted patch, the winning bar and the found logo.
  // Lines, labels and ordinary icons stay under it, so nothing else glows.
  const bloom = new UnrealBloomPass(new THREE.Vector2(W, H), 0.7, 0.5, 0.88);
  composer.addPass(bloom);
  const finish = new ShaderPass({
    uniforms: { tDiffuse: { value: null }, uTime: { value: 0 }, uFade: { value: 1 } },
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `
      uniform sampler2D tDiffuse; uniform float uTime; uniform float uFade; varying vec2 vUv;
      void main(){
        vec4 c = texture2D(tDiffuse, vUv);
        vec2 q = vUv - 0.5; q *= ${PORTRAIT ? "vec2(1.0, 1.25)" : "vec2(1.5, 1.0)"};
        float v = 1.0 - smoothstep(0.2, 0.92, length(q));
        c.rgb *= mix(0.55, 1.0, v);
        float n = fract(sin(dot(floor(vUv * vec2(${W.toFixed(1)}, ${H.toFixed(1)})) + floor(uTime * 60.0) * 7.31, vec2(12.9898, 78.233))) * 43758.5453);
        c.rgb += (n - 0.5) * 0.005;
        c.rgb = max(c.rgb, 0.0) * uFade;
        gl_FragColor = c;
      }`,
  });
  composer.addPass(finish);
  composer.addPass(new OutputPass());

  function resize() {
    const k = fit();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pr = clamp(k * dpr, 0.25, 2560 / W);
    renderer.setPixelRatio(pr);
    renderer.setSize(W, H, false);
    composer.setPixelRatio(pr);
    composer.setSize(W, H);
  }
  resize();

  // ---------- textures ----------
  const puzzleTex = new THREE.Texture(puzzleImg);
  puzzleTex.colorSpace = THREE.SRGBColorSpace;
  puzzleTex.anisotropy = 8;
  puzzleTex.needsUpdate = true;

  const atlases = crops.map((list) => {
    const cv = document.createElement("canvas");
    cv.width = cv.height = 2048;
    const g = cv.getContext("2d");
    g.fillStyle = "#000"; g.fillRect(0, 0, 2048, 2048);
    const rects = list.map((im, j) => {
      const cx = (j % 8) * 256, cy = Math.floor(j / 8) * 256;
      const s = Math.min(248 / im.width, 248 / im.height);
      const dw = Math.round(im.width * s), dh = Math.round(im.height * s);
      const dx = cx + Math.round((256 - dw) / 2), dy = cy + Math.round((256 - dh) / 2);
      g.drawImage(im, dx, dy, dw, dh);
      return { u: dx / 2048, v: 1 - (dy + dh) / 2048, du: dw / 2048, dv: dh / 2048, aspect: im.width / im.height };
    });
    const lx = 0, ly = 6 * 256; // the logo goes in slot 48
    g.drawImage(logoImg, lx + 4, ly + 4, 248, 248);
    rects.push({ u: (lx + 4) / 2048, v: 1 - (ly + 252) / 2048, du: 248 / 2048, dv: 248 / 2048, aspect: 1 });
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    return { tex, rects };
  });

  // ---------- color ----------
  // Position on the curve: one pink family at equal lightness (OKLCH L 0.70, C 0.17), hue 330 to 368 (= 8).
  // Equal lightness so no end of the curve reads as "the answer".
  const POSCOL = new Float32Array(N * 3);
  for (let p = 0; p < N; p++) POSCOL.set(oklch(0.7, 0.17, lerp(330, 368, p / (N - 1))), p * 3);
  const lin = (hex) => { const c = new THREE.Color(hex); return [c.r, c.g, c.b]; };
  const C_GAIN0 = lin("#ff4f9d"), C_GAIN1 = lin("#ffd3e7"), C_LOSS0 = lin("#7d2a52"), C_LOSS1 = lin("#3a1428");
  const C_JS = lin("#ff9ccb"), C_DOT = lin("#ffd3e7");

  // ---------- per-icon data ----------
  const order = run.order;
  const BX = new Float32Array(N), BY = new Float32Array(N), BW = new Float32Array(N), BH = new Float32Array(N), RAD = new Float32Array(N), HS = new Float32Array(N);
  const CX6 = new Float32Array(N), CY6 = new Float32Array(N); // level-6 cell center for each icon (by blob)
  run.blobs.forEach((b, i) => {
    BX[i] = (b.x0 + b.x1) / 2 - IW / 2;
    BY[i] = IH / 2 - (b.y0 + b.y1) / 2;
    BW[i] = b.x1 - b.x0; BH[i] = b.y1 - b.y0;
    RAD[i] = Math.hypot(BX[i] / (IW / 2), BY[i] / (IH / 2)) / Math.SQRT2;
    HS[i] = hash(i);
    const cx = 0.5 * (b.x0 + b.x1), cy = 0.5 * (b.y0 + b.y1);
    const gx = Math.min(65535, Math.trunc((cx * 65535) / SIDE)) >> 10, gy = Math.min(65535, Math.trunc((cy * 65535) / SIDE)) >> 10;
    CX6[i] = ((gx + 0.5) * SIDE) / 64 - IW / 2;
    CY6[i] = IH / 2 - ((gy + 0.5) * SIDE) / 64;
  });

  // Hilbert curves of level 1..6 from the WASM core (cell centers, world coords)
  const CURVE = [new Float32Array([SIDE / 2 - IW / 2, IH / 2 - SIDE / 2])];
  for (let k = 1; k <= 6; k++) {
    const n = 1 << k, m = n * n, a = new Float32Array(m * 2);
    for (let d = 0; d < m; d++) {
      const [x, y] = run.hilbert(k, d);
      a[d * 2] = ((x + 0.5) * SIDE) / n - IW / 2;
      a[d * 2 + 1] = IH / 2 - ((y + 0.5) * SIDE) / n;
    }
    CURVE.push(a);
  }
  // sanity: icons in curve order visit level-6 cells in curve order (checks our reading of the core)
  {
    const cellD = new Map();
    for (let d = 0; d < 4096; d++) cellD.set(`${CURVE[6][d * 2].toFixed(1)},${CURVE[6][d * 2 + 1].toFixed(1)}`, d);
    let last = -1;
    for (let p = 0; p < N; p++) {
      const b = order[p], d = cellD.get(`${CX6[b].toFixed(1)},${CY6[b].toFixed(1)}`);
      if (d === undefined || d < last) throw new Error(`curve check failed at position ${p}`);
      last = d;
    }
  }

  // ---------- chart layout (chart camera: 1 world unit = 1 px, screen x = W/2 + X, y = H/2 - Y) ----------
  const LOGP = [run.posterior0, ...calls.map((c) => c.posterior)].map((arr) => Float32Array.from(arr, (v) => Math.log10(v)));
  const PIECE = calls.map((c) => {
    const a = new Int16Array(N).fill(-1);
    c.pieces.forEach((q, j) => { for (let i = q.a; i < q.b; i++) a[i] = j; });
    return a;
  });
  // Landscape: the strip runs from x 260 to 1816 px at y 905; 100% at y 440; the Jev node at (960, 140).
  // Portrait: the strip runs from x 228 to 1016 px at y 1180; 100% at y 690; the Jev node at (540, 416).
  const G = PORTRAIT
    ? { STRIP_L: 788, SX0: 82, GAP: 4, YS: -505, K_DEC: 88, Y_TOP: -15, Y_JS: -524, JS_H: 48, JEV: { x: 0, y: 259 }, LOGO_X: 160,
      TRAY: { cols: 16, y0: 130, dy: 50, bw: 46, bh: 42 }, CO: { w: 320, h: 240, top: 600 }, PANEL: { x: 552, imgY: 108, row: 72 },
      BAR_MIN_W: 1.6 } // bars drawn at least 1.6 px wide so thin bars stay visible
    : { STRIP_L: 1556, SX0: 78, GAP: 7, YS: -365, K_DEC: 74, Y_TOP: 100, Y_JS: -384, JS_H: 58, JEV: { x: 0, y: 400 }, LOGO_X: 190,
      TRAY: { cols: 24, y0: 222, dy: 66, bw: 58, bh: 52 }, CO: { w: 400, h: 300, top: 436 }, PANEL: { x: 1456, imgY: 131, row: 64 },
      BAR_MIN_W: 0 };
  const { STRIP_L, SX0, GAP, YS, K_DEC, Y_TOP, Y_JS, JS_H, JEV } = G;
  const SLAB_H = 14;
  const LG_START = Math.log10(1 / N); // the baseline: every icon starts at 1 in 1,461
  const Y_BASE = Y_TOP + LG_START * K_DEC; // 1 in 1,461
  const yOf = (lg) => Y_BASE + (lg - LG_START) * K_DEC;
  const HF = 430; // folded back onto the puzzle: height of 100% above the start
  function layout(call) {
    const shown = new Float32Array(N).fill(1), k = new Int32Array(N);
    if (call) {
      shown.fill(0);
      const br = new Uint8Array(N + 1);
      for (const q of call.pieces) { br[q.a] = 1; br[q.b] = 1; for (let i = q.a; i < q.b; i++) shown[i] = 1; }
      let c = 0;
      for (let p = 0; p < N; p++) { if (p > 0 && br[p]) c++; k[p] = c; }
    }
    const sp = (STRIP_L - k[N - 1] * GAP) / N;
    const X = new Float32Array(N);
    for (let p = 0; p < N; p++) X[p] = SX0 - STRIP_L / 2 + (p + 0.5) * sp + k[p] * GAP;
    return { X, sp, shown };
  }
  const LAYOUTS = [layout(null), ...calls.map(layout)];
  const pieceX = (c, q) => { const L = LAYOUTS[c + 1]; return (L.X[q.a] + L.X[q.b - 1]) / 2; };
  const pieceW = (c, q) => { const L = LAYOUTS[c + 1]; return L.X[q.b - 1] - L.X[q.a] + L.sp; };

  const PATCH = calls[0].pieces.find((q) => q.a <= run.result.pos && run.result.pos < q.b); // the call-1 piece that holds the recorded answer (this is a replay, so the answer is known)
  const LOGO_P = run.result.pos, LOGO_B = run.result.blob;
  const PATCH_LANDED = TL.unrollA + TL.unrollSpread * ((PATCH.b - 1) / (N - 1)) + TL.flight;
  const sortedPieces = (c) => [...c.pieces].sort((a, b) => b.prob - a.prob || a.j - b.j);
  const top3 = (c) => sortedPieces(c).slice(0, 3);

  // ---------- the puzzle plane ----------
  function floorAt(t) {
    const F0 = FLOOR.flat, FU = FLOOR.unroll, FF = FLOOR.fold;
    const mix = (A, B, u) => ({ phi: lerp(A.phi, B.phi, u), px: lerp(A.px, B.px, u), py: lerp(A.py, B.py, u), pz: lerp(A.pz, B.pz, u) });
    if (t < TL.floorA) return F0;
    if (t < TL.call0 + 4) return mix(F0, FU, eio(seg(t, TL.floorA, TL.floorB)));
    if (t < TL.diveA) return FF; // swapped while the puzzle plane is empty
    return mix(FF, F0, eio(seg(t, TL.diveA, TL.diveB)));
  }
  const fp = { x: 0, y: 0, z: 0 };
  function floorPoint(F, x, y, z) {
    const c = Math.cos(F.phi), s = Math.sin(F.phi);
    fp.x = F.px + x; fp.y = F.py + y * c + z * s; fp.z = F.pz - y * s + z * c;
    return fp;
  }

  // ---------- instanced geometry helper ----------
  function instGeo(base, n, attrs) {
    const g = new THREE.InstancedBufferGeometry();
    g.index = base.index;
    for (const k of Object.keys(base.attributes)) g.setAttribute(k, base.attributes[k]);
    const out = {};
    for (const [name, size] of Object.entries(attrs)) {
      const at = new THREE.InstancedBufferAttribute(new Float32Array(n * size), size);
      at.setUsage(THREE.DynamicDrawUsage);
      g.setAttribute(name, at);
      out[name] = at;
    }
    g.instanceCount = n;
    return { g, a: out };
  }

  // ---------- background ----------
  const sky = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
    depthTest: false, depthWrite: false,
    uniforms: { cIn: { value: new THREE.Color("#100a12") }, cOut: { value: new THREE.Color("#050307") } },
    vertexShader: `varying vec2 vQ; void main(){ vQ = position.xy; gl_Position = vec4(position.xy, 0.9999, 1.0); }`,
    fragmentShader: `uniform vec3 cIn; uniform vec3 cOut; varying vec2 vQ;
      void main(){ float r = length(vQ * vec2(1.0, 0.75)); gl_FragColor = vec4(mix(cIn, cOut, smoothstep(0.0, 1.25, r)), 1.0); }`,
  }));
  sky.frustumCulled = false;
  sky.renderOrder = -10;
  scene.add(sky);

  const bgMat = new THREE.MeshBasicMaterial({ map: puzzleTex, transparent: true, opacity: 0, depthWrite: false });
  const bg = new THREE.Mesh(new THREE.PlaneGeometry(IW, IH), bgMat);
  scene.add(bg);

  // ---------- icons: one instanced draw for all 1,461 ----------
  const tiles = instGeo(new THREE.PlaneGeometry(1, 1), N, { iPos: 4, iSize: 2, iUV: 4, iTint: 4, iFx: 4 });
  {
    const uv = tiles.a.iUV.array, pad = 1;
    for (let p = 0; p < N; p++) {
      const b = run.blobs[order[p]];
      const x0 = b.x0 - pad, x1 = b.x1 + pad, y0 = b.y0 - pad, y1 = b.y1 + pad;
      uv[p * 4] = x0 / IW; uv[p * 4 + 1] = 1 - y1 / IH; uv[p * 4 + 2] = (x1 - x0) / IW; uv[p * 4 + 3] = (y1 - y0) / IH;
    }
  }
  const tileMat = new THREE.ShaderMaterial({
    uniforms: { map: { value: puzzleTex } },
    transparent: true, depthWrite: false, depthTest: true,
    vertexShader: `
      attribute vec4 iPos; attribute vec2 iSize; attribute vec4 iUV; attribute vec4 iTint; attribute vec4 iFx;
      varying vec2 vUv; varying vec4 vTint; varying vec4 vFx;
      void main(){
        float c = cos(iPos.w), s = sin(iPos.w);
        vec3 up = vec3(0.0, c, -s);
        vec3 p = iPos.xyz + vec3(position.x * iSize.x, 0.0, 0.0) + up * position.y * iSize.y;
        vUv = iUV.xy + (position.xy + 0.5) * iUV.zw;
        vTint = iTint; vFx = iFx;
        gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
      }`,
    fragmentShader: `
      uniform sampler2D map;
      varying vec2 vUv; varying vec4 vTint; varying vec4 vFx;
      void main(){
        vec3 tx = texture2D(map, vUv).rgb;
        float lum = max(tx.r, max(tx.g, tx.b));
        float m = smoothstep(0.04, 0.32, lum);
        vec3 col = mix(tx, vTint.rgb * (0.18 + 0.82 * m), vTint.a);
        col = mix(col, vTint.rgb * (0.82 + 0.18 * m), vFx.z);
        float a = mix(m, 1.0, vFx.z) * vFx.x;
        if (a < 0.004) discard;
        gl_FragColor = vec4(col * vFx.y, a);
      }`,
  });
  const tileMesh = new THREE.Mesh(tiles.g, tileMat);
  tileMesh.frustumCulled = false;
  tileMesh.renderOrder = 2;
  scene.add(tileMesh);

  // ---------- chance bars: one instanced draw. They grow up from 1 in 1,461 for a gain, down for a loss. ----------
  const boxBase = new THREE.BoxGeometry(1, 1, 1);
  boxBase.translate(0, 0.5, 0);
  const bars = instGeo(boxBase, N, { iBase: 4, iSize: 4, iColor: 4 });
  const barMat = new THREE.ShaderMaterial({
    uniforms: { uCap: { value: 30 } },
    transparent: true, depthWrite: true,
    vertexShader: `
      attribute vec4 iBase; attribute vec4 iSize; attribute vec4 iColor;
      varying vec3 vN; varying vec4 vC; varying float vTip;
      void main(){
        float c = cos(iBase.w), s = sin(iBase.w);
        vec3 X = vec3(1.0, 0.0, 0.0), U = vec3(0.0, s, c), D = vec3(0.0, -c, s);
        vec3 p = iBase.xyz + X * position.x * iSize.x + U * position.y * iSize.y + D * position.z * iSize.z;
        vN = X * normal.x + U * normal.y + D * normal.z;
        vC = iColor;
        // distance from the tip: the top for a gain (iSize.w > 0), the bottom for a loss
        vTip = (iSize.w > 0.0 ? 1.0 - position.y : position.y) * iSize.y;
        gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
      }`,
    fragmentShader: `
      uniform float uCap;
      varying vec3 vN; varying vec4 vC; varying float vTip;
      void main(){
        if (vC.a < 0.004) discard;
        float l = 0.6 + 0.25 * max(dot(vN, normalize(vec3(-0.35, 0.85, 0.45))), 0.0) + 0.15 * max(vN.z, 0.0);
        float tip = max(vTip, 0.0);
        float cap = exp(-tip / uCap);
        float edge = 1.0 - smoothstep(0.0, 2.5, tip);
        vec3 col = clamp(vC.rgb * l * (0.22 + 0.7 * cap + 0.4 * edge), 0.0, 4.0);
        gl_FragColor = vec4(col, vC.a);
      }`,
  });
  const barMesh = new THREE.Mesh(bars.g, barMat);
  barMesh.frustumCulled = false;
  barMesh.renderOrder = 3;
  scene.add(barMesh);

  // ---------- flat marks: Jev's 48 numbers in flight (dots) and the "Jev says" row ----------
  const MARKS = 96;
  const marks = instGeo(new THREE.PlaneGeometry(1, 1), MARKS, { iPos: 3, iSize: 2, iColor: 4, iRound: 1 });
  const markMat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, depthTest: false,
    vertexShader: `
      attribute vec3 iPos; attribute vec2 iSize; attribute vec4 iColor; attribute float iRound;
      varying vec2 vQ; varying vec2 vS; varying vec4 vC; varying float vR;
      void main(){
        vQ = position.xy; vS = iSize; vC = iColor; vR = iRound;
        gl_Position = projectionMatrix * viewMatrix * vec4(iPos + vec3(position.xy * iSize, 0.0), 1.0);
      }`,
    fragmentShader: `
      varying vec2 vQ; varying vec2 vS; varying vec4 vC; varying float vR;
      void main(){
        if (vC.a < 0.004) discard;
        float r = vR * 0.5 * min(vS.x, vS.y);
        vec2 d = abs(vQ) * vS - (vS * 0.5 - r);
        float sd = length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - r;
        float a = 1.0 - smoothstep(-0.8, 0.4, sd);
        gl_FragColor = vec4(vC.rgb, vC.a * a);
      }`,
  });
  const markMesh = new THREE.Mesh(marks.g, markMat);
  markMesh.frustumCulled = false;
  markMesh.renderOrder = 6;
  scene.add(markMesh);

  // ---------- fat lines ----------
  function lines(maxSeg, width, { order: ro = 5 } = {}) {
    const geo = new LineSegmentsGeometry();
    geo.setPositions(new Float32Array(maxSeg * 6));
    geo.setColors(new Float32Array(maxSeg * 6));
    const mat = new LineMaterial({ linewidth: width, vertexColors: true, transparent: true, depthWrite: false, depthTest: false,
      blending: THREE.NormalBlending });
    mat.resolution.set(W, H);
    const obj = new LineSegments2(geo, mat);
    obj.frustumCulled = false;
    obj.renderOrder = ro;
    scene.add(obj);
    const pb = geo.attributes.instanceStart.data, cb = geo.attributes.instanceColorStart.data;
    return { obj, mat, P: pb.array, C: cb.array,
      commit(n) { geo.instanceCount = n; pb.needsUpdate = true; cb.needsUpdate = true; obj.visible = n > 0 && mat.opacity > 0.002; } };
  }
  const growLine = lines(4095, 3);
  const curveLine = lines(N - 1, 2);
  const jsRow = lines(48, 2, { order: 5 });
  const grid = lines(6, 1.5, { order: 1 });

  // ---------- pieces in flight to Jev (one instanced draw; atlas swapped per call) ----------
  const cropsI = instGeo(new THREE.PlaneGeometry(1, 1), 49, { iPos: 3, iSize: 2, iUV: 4, iA: 1 });
  const cropMat = new THREE.ShaderMaterial({
    uniforms: { map: { value: atlases[0].tex } },
    transparent: true, depthWrite: false, depthTest: false,
    vertexShader: `
      attribute vec3 iPos; attribute vec2 iSize; attribute vec4 iUV; attribute float iA;
      varying vec2 vUv; varying vec2 vQ; varying vec2 vS; varying float vA;
      void main(){
        vQ = position.xy + 0.5; vUv = iUV.xy + vQ * iUV.zw; vS = iSize; vA = iA;
        gl_Position = projectionMatrix * viewMatrix * vec4(iPos + vec3(position.x * iSize.x, position.y * iSize.y, 0.0), 1.0);
      }`,
    fragmentShader: `
      uniform sampler2D map;
      varying vec2 vUv; varying vec2 vQ; varying vec2 vS; varying float vA;
      void main(){
        if (vA < 0.004) discard;
        float r = min(6.0, 0.2 * min(vS.x, vS.y));
        vec2 d = abs(vQ - 0.5) * vS - (vS * 0.5 - r);
        float sd = length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - r;
        float aa = 1.0 - smoothstep(-1.0, 0.0, sd);
        float edge = 1.0 - smoothstep(0.0, 1.2, abs(sd + 0.8));
        vec3 c = mix(texture2D(map, vUv).rgb, vec3(0.45), edge * 0.6);
        gl_FragColor = vec4(c, aa * vA);
      }`,
  });
  const cropMesh = new THREE.Mesh(cropsI.g, cropMat);
  cropMesh.frustumCulled = false;
  cropMesh.renderOrder = 8;
  scene.add(cropMesh);

  // ---------- HUD ----------
  const hud = document.getElementById("hud");
  const svg = document.getElementById("svg");
  const els = {};
  function el(id, cls, html) {
    const d = document.createElement("div");
    if (id) d.id = id;
    if (cls) d.className = cls;
    d.innerHTML = html; // static strings and numbers from run.json only
    hud.append(d);
    if (id) els[id] = d;
    return d;
  }
  function svgEl(tag, attrs) {
    const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    svg.append(e);
    return e;
  }
  const range = (c) => [Math.min(...c.pieces.map((q) => q.icons)), Math.max(...c.pieces.map((q) => q.icons))];
  const singles = (c) => c.pieces.filter((q) => q.single).length;
  const shownCount = (c) => c.pieces.reduce((s, q) => s + q.icons, 0);
  const startPct = chance(1 / N);

  el("cap-intro", "cap", `<h1>One of these ${fmtInt(N)} icons is the TypeSafe logo.</h1><div class="sub">${PORTRAIT ? "Jev, a vision model, must find it in as few calls as possible." : "A vision model, Jev, has to find it. Every call to Jev costs time, so use as few as possible."}</div>`);
  el("ref", "", `<img src="${run.url(run.logo)}" alt="The TypeSafe logo"><span>The logo to find</span>`);
  el("cap-grow", "cap", `<h1>A Hilbert curve visits every spot in one line.</h1>`);
  el("level", "", `Level<b>1</b>of 6. Each level splits every square into four.`);
  el("cap-thread", "cap", `<h1>Run the curve through all ${fmtInt(N)} icons.</h1><div class="sub">Color shows each icon's position on the curve.</div>`);
  el("cap-patch", "cap", `<h1>Close on the curve means close in the puzzle.</h1><div class="sub">${PORTRAIT ? `${PATCH.icons} icons in a row on the curve form one tight patch.` : `These ${PATCH.icons} icons sit in a row on the curve. In the puzzle, they form one tight patch.`}</div>`);
  el("tag-patch", "tag", `<span class="dot"></span>${PATCH.icons} icons, one patch`);
  el("cap-unroll", "cap", `<h1 class="xl">2D puzzle,<br><span class="pinkword">1D search.</span></h1><div class="sub">${PORTRAIT ? "The curve pulled straight. Neighbors stay neighbors." : "The curve, pulled straight, is the strip. Neighbors stay neighbors."}</div>`);
  el("tag-run", "tag", `<span class="dot"></span>the same ${PATCH.icons}, still together`);
  el("cap-bars", "cap", `<h1>Every icon starts at 1 in ${fmtInt(N)}.</h1><div class="sub">${PORTRAIT ? "Bars above the line gained chance. Bars below lost it." : `A ${startPct} chance each. Bars above the line gained chance; bars below lost it.`}</div>`);
  const AX = [
    { lg: 0, txt: "100%", keep: true }, { lg: -2, txt: "1%" }, { lg: LG_START, txt: `1 in ${fmtInt(N)}`, start: true, keep: true }, { lg: -4, txt: "0.01%" }, { lg: -5, txt: "0.001%" },
  ];
  AX.forEach((a, i) => el(`ax${i}`, `axis${a.start ? " start" : ""}`, a.txt));
  el("axis-title", "axis", "chance, log scale"); // not shown in portrait: the 100% and 1 in 1,461 labels carry it
  el("strip-tag", "axis", "the strip");
  el("js-tag", "axis", "Jev says");

  const callouts = [];
  calls.forEach((c, ci) => {
    const [lo, hi] = range(c);
    const sub = PORTRAIT
      ? [`${c.pieces.length} pieces. Jev sees one image per piece.`, "Smaller pieces where the chance is high.", `${singles(c)} pieces are one icon, with a logo check.`][ci]
      : ci === 0
        ? `Cut the strip into 48 pieces of ${lo} to ${hi} icons. Jev sees one image per piece.`
        : ci === 1
          ? `Smaller pieces where the chance is high. ${fmtInt(N - shownCount(c))} unlikely icons are left out.`
          : `${singles(c)} pieces are a single icon. Each also gets a logo check.`;
    el(`head${ci}`, "callhead", `<h2>Call ${c.call} <i>of ${calls.length}</i></h2><div class="sub">${sub}</div>`);
    const rows = top3(c).slice(0, PORTRAIT ? 2 : 3).map((q, r) => { // portrait: the top two answers
      const l2 = q.check != null ? `logo check ${pct(q.check)}` : `${q.icons} icons`;
      const l1 = q.check != null ? `piece ${q.j}, 1 icon` : `piece ${q.j}`;
      return `<div class="row${r === 0 && q.prob > c.none ? " lead" : ""}"><img src="${run.url(q.image)}" alt="What Jev saw, piece ${q.j}"><div class="pct">${pct(q.prob)}</div><div class="lab">${l1}<br>${l2}</div></div>`;
    }).join("");
    const noneRow = `<div class="row${c.none > top3(c)[0].prob ? " lead" : ""}"><div class="none"></div><div class="pct">${pct(c.none)}</div><div class="lab">none of these</div></div>`;
    el(`panel${ci}`, "panel", `<div class="ph">Jev says</div>${rows}${noneRow}`);
    const q = top3(c)[0];
    const name = ci === 0 ? `piece ${q.j} (t${q.j})` : `piece ${q.j}`;
    const co = el(`co${ci}`, "callout", `<img src="${run.url(q.image)}" alt="What Jev saw, ${name}"><div class="cl">What Jev saw: ${name}</div><div class="cv">Jev says ${pct(q.prob)}</div>${q.check != null ? `<div class="cl">logo check ${pct(q.check)}</div>` : ""}`);
    const im = crops[ci][q.j];
    const sc = Math.min(G.CO.w / im.width, G.CO.h / im.height); // object-fit: contain inside the callout image box
    callouts.push({ el: co, img: co.querySelector("img"), labs: [...co.querySelectorAll(".cl,.cv")], q, dw: im.width * sc, dh: im.height * sc,
      line: svgEl("line", { stroke: "rgba(255,255,255,.55)", "stroke-width": "1.5", opacity: "0" }),
      dot: svgEl("circle", { r: "4", fill: "#fbf4f8", opacity: "0" }) });
    el(`peak${ci}`, "tag", `top icon ${chance(c.leader.p)}`);
  });
  el("jev", "", "Jev");
  el("jevq", "", "Which piece has the logo? Or none of these?");
  el("logotag", "", "logo");

  const aboveN = calls.at(-1).posterior.filter((v) => v > 1 / N).length;
  el("cap-fold", "cap", `<h1>Fold the strip back onto the puzzle.</h1><div class="sub">After ${calls.length} calls, only ${aboveN} icons are above 1 in ${fmtInt(N)}.</div>`);
  const st = run.stats, R = run.result, P = run.params;
  const passed = R.p >= P.pStop && R.check >= P.vYes;
  if (!passed) throw new Error("run.json: the result does not meet its own stop rule");
  const meter = (v, thr) => `<div class="meter"><i style="width:${(v * 100).toFixed(1)}%"></i><b style="left:${(thr * 100).toFixed(1)}%"></b></div>`;
  el("card", "", `<h1>Found it.</h1><div class="grid">
      <div><div class="v">${st.calls} calls</div><div class="k">to Jev</div></div>
      <div><div class="v">${(st.totalMs / 1000).toFixed(1)} s</div><div class="k">of Jev time, in total</div></div>
      <div><div class="v pinkword">${chance(R.p)}</div><div class="k">chance</div>${meter(R.p, P.pStop)}</div>
      <div><div class="v">${pct(R.check)}</div><div class="k">logo check</div>${meter(R.check, P.vYes)}</div>
    </div>
    <div class="rule">Stop rule: chance ${pct(P.pStop)} and logo check ${pct(P.vYes)}. Both passed.</div>
    <div class="saw"><figure><img src="${run.url(calls.at(-1).pieces.find((q) => q.a === LOGO_P).image)}" alt=""><figcaption>What Jev saw</figcaption></figure>
      <figure><img src="${run.url(run.logo)}" alt=""><figcaption>The logo</figcaption></figure></div>
    <div class="loc">At x ${R.x}, y ${R.y} in the puzzle.<br>${fmtInt(st.inputTokens)} tokens in, ${(st.bytesSent / 1e6).toFixed(2)} MB of images sent.</div>`);
  const cardbg = document.getElementById("cardbg");
  // the found logo: corner marks and a leader line to the card
  const corners = svgEl("path", { fill: "none", stroke: "#ff7ab8", "stroke-width": "2.5", opacity: "0" });
  const leader = svgEl("line", { stroke: "rgba(255,255,255,.6)", "stroke-width": "1.5", opacity: "0" });

  function show(id, a) {
    const e = els[id];
    if (a <= 0.001) { if (e._v !== 0) { e.style.opacity = "0"; e.style.visibility = "hidden"; e._v = 0; } return false; }
    e.style.visibility = "visible";
    e.style.opacity = a.toFixed(3);
    e._v = 1;
    return true;
  }
  function place(id, x, y, a, anchor = "left") {
    if (!show(id, a)) return;
    const e = els[id];
    const tx = anchor === "center" ? "translateX(-50%)" : anchor === "right" ? "translateX(-100%)" : "";
    e.style.left = `${x.toFixed(1)}px`;
    e.style.top = `${y.toFixed(1)}px`;
    e.style.transform = tx;
  }
  // Text enters with a short rise and a fade; it only fades on the way out.
  function cap(id, t, a, b) {
    const k = win(t, a, b, 0.6, 0.4);
    if (show(id, k)) els[id].style.transform = `translateY(${((1 - eo(seg(t, a, a + 0.6))) * 14).toFixed(1)}px)`;
  }
  const V = new THREE.Vector3();
  function proj(x, y, z) {
    V.set(x, y, z).project(camera);
    return [(V.x + 1) * 0.5 * W, (1 - V.y) * 0.5 * H];
  }

  // ---------- camera: a time spline through the keys, continuous velocity, resting at hold keys ----------
  const keys = CAM_KEYS({ logoFlat: [BX[LOGO_B], BY[LOGO_B]] });
  const tang = keys.map((k, i) => {
    const zero = { p: [0, 0, 0], q: [0, 0, 0] };
    if (k.hold || i === 0 || i === keys.length - 1) return zero;
    const a = keys[i - 1], b = keys[i + 1], dt = b.t - a.t;
    return { p: k.p.map((_, j) => (b.p[j] - a.p[j]) / dt), q: k.q.map((_, j) => (b.q[j] - a.q[j]) / dt) };
  });
  const herm = (a, b, ma, mb, u, dt) => {
    const u2 = u * u, u3 = u2 * u;
    return (2 * u3 - 3 * u2 + 1) * a + (u3 - 2 * u2 + u) * dt * ma + (-2 * u3 + 3 * u2) * b + (u3 - u2) * dt * mb;
  };
  function cameraAt(t) {
    let i = 0;
    while (i < keys.length - 2 && t > keys[i + 1].t) i++;
    const A = keys[i], B = keys[i + 1], dt = B.t - A.t, u = seg(t, A.t, B.t);
    const p = A.p.map((v, j) => herm(v, B.p[j], tang[i].p[j], tang[i + 1].p[j], u, dt));
    const q = A.q.map((v, j) => herm(v, B.q[j], tang[i].q[j], tang[i + 1].q[j], u, dt));
    camera.position.set(p[0], p[1], p[2]);
    camera.lookAt(q[0], q[1], q[2]);
    camera.updateMatrixWorld();
  }

  // ---------- state helpers ----------
  const callStart = (c) => CALLS[c].start;
  function layoutAt(t) {
    let from = 0, to = 0, u = 0;
    for (let c = 0; c < 3; c++) {
      const s = callStart(c);
      if (t >= s) { from = c; to = c + 1; u = eio(seg(t, s, s + 0.8)); }
    }
    return { A: LAYOUTS[from], B: LAYOUTS[to], u };
  }
  function logWeight(t, p) {
    let lg = LOGP[0][p];
    for (let c = 0; c < 3; c++) {
      const j = PIECE[c][p];
      const s = callStart(c) + CALLS[c].upd + (j >= 0 ? 0.4 * (j / 47) : 0.45);
      const e = eio(seg(t, s, s + 1.1));
      if (e <= 0) break;
      lg = lerp(LOGP[c][p], LOGP[c + 1][p], e);
      if (e < 1) break;
    }
    return lg;
  }

  const TX = new Float32Array(N), TY = new Float32Array(N), TZ = new Float32Array(N), TPHI = new Float32Array(N), TW = new Float32Array(N);

  // ---------- frame ----------
  function frame(t) {
    t = clamp(t, 0, TL.end);
    cameraAt(t);
    const F = floorAt(t);
    const L = layoutAt(t);
    const open = PORTRAIT ? 1 : sstep(0, 0.35, t); // portrait: opens on the full picture
    finish.uniforms.uFade.value = (1 - sstep(TL.end - 0.8, TL.end, t)) * open;
    finish.uniforms.uTime.value = t;

    // the puzzle image under the icons
    bg.position.set(F.px, F.py, F.pz);
    bg.rotation.set(-F.phi, 0, 0);
    bgMat.opacity = (PORTRAIT ? 1 : sstep(0.0, 1.2, t)) * lerp(1, 0.1, sstep(TL.liftA, TL.liftB, t)) * (1 - sstep(TL.grow0 - 0.3, TL.grow0 + 0.6, t) * 0.6)
      * (1 - sstep(TL.floorA, TL.floorA + 1.0, t));
    bg.visible = bgMat.opacity > 0.002;

    // ----- icons -----
    const ip = tiles.a.iPos.array, is = tiles.a.iSize.array, it = tiles.a.iTint.array, ifx = tiles.a.iFx.array;
    const introA = PORTRAIT ? 1 : sstep(0.0, 1.2, t);
    const growDim = sstep(TL.grow0 - 0.3, TL.grow0 + 0.6, t) * (1 - sstep(TL.threadA, TL.threadA + 0.9, t));
    const hiOn = sstep(TL.hiA, TL.hiA + 0.7, t);
    const hiDim = hiOn * (1 - sstep(TL.unrollA - 0.3, TL.unrollA + 0.5, t));
    const hiKeep = hiOn * (1 - sstep(TL.barsA, TL.barsA + 0.8, t));
    const diveU = sstep(TL.diveA, TL.diveA + 1.6, t);
    const logoGlow = sstep(TL.diveA + 0.8, TL.diveB, t);
    for (let p = 0; p < N; p++) {
      const b = order[p];
      const isPatch = p >= PATCH.a && p < PATCH.b;
      const ls = TL.liftA + 1.6 * RAD[b] + 0.4 * HS[b];
      const lu = seg(t, ls, ls + 1.3);
      const lift = 30 * eo(lu) + (isPatch ? 40 * eio(hiDim) : 0);
      const ts = TL.threadA + 0.6 + 1.6 * (p / (N - 1));
      let tm = 0.9 * eio(seg(t, ts, ts + 0.6));
      let a = introA * (1 - 0.6 * growDim) * (isPatch ? 1 : 1 - 0.7 * hiDim);
      // only the highlighted patch carries light above the bloom threshold
      let br = 1 + 0.15 * Math.sin(Math.PI * lu) + (isPatch ? 1.7 * hiKeep : -0.1 * hiKeep);
      let fill = 0;
      const fs = TL.unrollA + TL.unrollSpread * (p / (N - 1));
      const fe = eio(seg(t, fs, fs + TL.flight));
      const ds = TL.foldA + TL.foldSpread * (p / (N - 1));
      const fd = eio(seg(t, ds, ds + TL.foldFlight));
      let x, y, z, phi, w, h;
      const sx = lerp(L.A.X[p], L.B.X[p], L.u), sp = lerp(L.A.sp, L.B.sp, L.u);
      const shown = lerp(L.A.shown[p], L.B.shown[p], L.u);
      if (fe <= 0) {
        const q = floorPoint(F, BX[b], BY[b], lift);
        x = q.x; y = q.y; z = q.z; phi = F.phi; w = BW[b]; h = BH[b];
      } else if (fd <= 0) {
        const q = floorPoint(F, BX[b], BY[b], lift);
        const cx = (q.x + sx) / 2, cy = Math.max(q.y, YS) + 100, cz = q.z / 2 + 380;
        x = qb(q.x, cx, sx, fe); y = qb(q.y, cy, YS, fe); z = qb(q.z, cz, 0, fe);
        phi = lerp(F.phi, 0, eio(fe));
        w = lerp(BW[b], sp * 1.04, eo(fe)); h = lerp(BH[b], SLAB_H, eo(fe));
        fill = sstep(0.45, 1, fe);
        tm = lerp(tm, 1, fe);
        a *= lerp(1, lerp(0.25, 1, shown), fe);
      } else {
        const q = floorPoint(F, BX[b], BY[b], 6);
        const cx = (q.x + sx) / 2, cy = Math.max(q.y, YS) + 240, cz = q.z / 2 + 240;
        x = qb(sx, cx, q.x, fd); y = qb(YS, cy, q.y, fd); z = qb(0, cz, q.z, fd);
        phi = lerp(0, F.phi, eio(fd));
        w = lerp(sp * 1.04, BW[b], eo(fd)); h = lerp(SLAB_H, BH[b], eo(fd));
        fill = 1 - sstep(0, 0.6, fd);
        tm = lerp(1, 0.6, fd);
        a *= lerp(lerp(0.25, 1, shown), 1, fd);
      }
      if (diveU > 0) {
        tm = lerp(tm, 0, diveU);
        // the found logo is the third thing allowed to bloom
        if (p === LOGO_P) br = lerp(br, 3.6, logoGlow) + 2.0 * Math.exp(-Math.pow((t - (TL.diveA + 2.05)) / 0.3, 2));
        else { a *= lerp(1, 0.22, diveU); br = lerp(br, 0.75, diveU); }
      }
      TX[p] = x; TY[p] = y; TZ[p] = z; TPHI[p] = phi; TW[p] = w;
      ip[p * 4] = x; ip[p * 4 + 1] = y; ip[p * 4 + 2] = z; ip[p * 4 + 3] = phi;
      is[p * 2] = w; is[p * 2 + 1] = h;
      it[p * 4] = POSCOL[p * 3]; it[p * 4 + 1] = POSCOL[p * 3 + 1]; it[p * 4 + 2] = POSCOL[p * 3 + 2]; it[p * 4 + 3] = tm;
      ifx[p * 4] = a; ifx[p * 4 + 1] = br; ifx[p * 4 + 2] = fill; ifx[p * 4 + 3] = 0;
    }
    tiles.a.iPos.needsUpdate = tiles.a.iSize.needsUpdate = tiles.a.iTint.needsUpdate = tiles.a.iFx.needsUpdate = true;

    // ----- chance bars -----
    const bb = bars.a.iBase.array, bs = bars.a.iSize.array, bc = bars.a.iColor.array;
    barMesh.visible = t >= TL.call0 && t < TL.diveB + 0.5;
    if (barMesh.visible) {
      const shrinkOthers = eio(sstep(TL.diveA, TL.diveA + 1.2, t));
      const shrinkLogo = eio(seg(t, TL.diveA + 1.0, TL.diveA + 2.0));
      for (let p = 0; p < N; p++) {
        const lg = logWeight(t, p);
        const d = (lg - LG_START) * K_DEC; // signed px from the baseline
        const gain = d >= 0;
        const ds = TL.foldA + TL.foldSpread * (p / (N - 1));
        const fd = eio(seg(t, ds, ds + TL.foldFlight));
        const theta = lerp(Math.PI / 2, F.phi, fd);
        const s = Math.sin(theta), c = Math.cos(theta);
        const b = order[p];
        // on the strip: from the baseline; folded onto the puzzle: only the gain above the start, from the icon
        const above = clamp((lg - LG_START) / -LG_START);
        let hgt = lerp(Math.abs(d), gain ? HF * above : 0, fd);
        hgt *= p === LOGO_P ? 1 - shrinkLogo : 1 - shrinkOthers;
        const yStrip = gain ? Y_BASE : Y_BASE + d;
        const bx = TX[p], by = lerp(yStrip, TY[p] + s * 6, fd), bz = lerp(0, TZ[p] + c * 6, fd);
        bb[p * 4] = bx; bb[p * 4 + 1] = by; bb[p * 4 + 2] = bz; bb[p * 4 + 3] = theta;
        const u = clamp(d / (-LG_START * K_DEC)), v = clamp(-d / (2.8 * K_DEC));
        const wide = 5 * sstep(0.8, 1, u);
        bs[p * 4] = lerp(Math.max(TW[p] + wide, G.BAR_MIN_W), BW[b] * 0.5, fd); bs[p * 4 + 1] = hgt; bs[p * 4 + 2] = lerp(4 + wide, BW[b] * 0.5, fd); bs[p * 4 + 3] = gain ? 1 : -1;
        // gains: pink to pale; only a bar past ~50% chance gets enough light to bloom. losses: dark rose.
        const hdr = 1 + 2.4 * sstep(0.8, 0.95, u);
        for (let j = 0; j < 3; j++) bc[p * 4 + j] = gain ? lerp(C_GAIN0[j], C_GAIN1[j], u) * hdr : lerp(C_LOSS0[j], C_LOSS1[j], v);
        const shown = lerp(L.A.shown[p], L.B.shown[p], L.u);
        bc[p * 4 + 3] = hgt > 0.4 ? lerp(lerp(0.45, 1, shown), 1, fd) * (fd > 0 ? sstep(0.5, 4, hgt) : 1) : 0;
      }
      bars.a.iBase.needsUpdate = bars.a.iSize.needsUpdate = bars.a.iColor.needsUpdate = true;
    }

    // ----- the curve grows (levels 1..6); the part outside the puzzle fades out -----
    {
      let k = 0, e = 0;
      for (let i = 1; i <= 6; i++) { const gs = TL.grow0 + (i - 1) * TL.growStep; if (t >= gs) { k = i; e = eio(seg(t, gs, gs + TL.growMorph)); } }
      const op = sstep(TL.grow0, TL.grow0 + 0.4, t) * (1 - sstep(TL.threadA + 0.2, TL.threadA + 1.2, t));
      growLine.mat.opacity = op;
      if (k > 0 && op > 0.002) {
        const cur = CURVE[k], prev = CURVE[k - 1], m = cur.length / 2;
        const Pa = growLine.P, Ca = growLine.C;
        const a0 = [0, 0, 0], a1 = [0, 0, 0];
        const ptx = (d, out) => {
          const pd = k === 1 ? 0 : d >> 2;
          const x = lerp(prev[pd * 2], cur[d * 2], e), y = lerp(prev[pd * 2 + 1], cur[d * 2 + 1], e);
          const q = floorPoint(F, x, y, 40);
          out[0] = q.x; out[1] = q.y; out[2] = q.z;
          return y;
        };
        for (let d = 0; d < m - 1; d++) {
          const y0 = ptx(d, a0), y1 = ptx(d + 1, a1);
          Pa.set(a0, d * 6); Pa.set(a1, d * 6 + 3);
          const in0 = sstep(-IH / 2 - 24, -IH / 2 + 8, y0), in1 = sstep(-IH / 2 - 24, -IH / 2 + 8, y1);
          const c0 = oklch(0.74, 0.15, lerp(330, 368, d / (m - 1))), c1 = oklch(0.74, 0.15, lerp(330, 368, (d + 1) / (m - 1)));
          for (let j = 0; j < 3; j++) { Ca[d * 6 + j] = c0[j] * in0; Ca[d * 6 + 3 + j] = c1[j] * in1; }
        }
        growLine.mat.linewidth = [0, 5, 4.2, 3.4, 2.8, 2.2, 1.7][k];
        growLine.commit(m - 1);
      } else growLine.commit(0);
    }

    // ----- the curve through every icon -----
    {
      const op = sstep(TL.threadA, TL.threadA + 0.6, t) * (1 - sstep(TL.unrollA + 2.0, TL.unrollA + 3.6, t));
      curveLine.mat.opacity = op * 0.9;
      if (op > 0.002) {
        const e = eio(seg(t, TL.threadA, TL.threadA + 2.0));
        const Pa = curveLine.P, Ca = curveLine.C;
        for (let p = 0; p < N; p++) {
          const b = order[p];
          let x = TX[p], y = TY[p], z = TZ[p];
          if (e < 1) {
            const q = floorPoint(F, CX6[b], CY6[b], 40);
            x = lerp(q.x, x, e); y = lerp(q.y, y, e); z = lerp(q.z, z, e);
          }
          const nz = Math.cos(TPHI[p]) * 3, ny = Math.sin(TPHI[p]) * 3;
          if (p < N - 1) { Pa[p * 6] = x; Pa[p * 6 + 1] = y + ny; Pa[p * 6 + 2] = z + nz; }
          if (p > 0) { Pa[(p - 1) * 6 + 3] = x; Pa[(p - 1) * 6 + 4] = y + ny; Pa[(p - 1) * 6 + 5] = z + nz; }
          const hi = p >= PATCH.a && p < PATCH.b ? 1 : 1 - 0.55 * hiDim;
          for (let j = 0; j < 3; j++) {
            const v = POSCOL[p * 3 + j] * 0.85 * hi;
            if (p < N - 1) Ca[p * 6 + j] = v;
            if (p > 0) Ca[(p - 1) * 6 + 3 + j] = v;
          }
        }
        curveLine.commit(N - 1);
      } else curveLine.commit(0);
    }

    // ----- calls: the Jev says row, the 48 numbers, pieces in flight -----
    let ac = -1;
    for (let c = 0; c < 3; c++) if (t >= callStart(c) && t < callStart(c) + CALLS[c].len) ac = c;
    {
      const Pa = jsRow.P, Ca = jsRow.C, M = marks.a;
      const mp = M.iPos.array, ms = M.iSize.array, mc = M.iColor.array, mr = M.iRound.array;
      mc.fill(0);
      let n = 0;
      if (ac >= 0) {
        const c = ac, S = CALLS[c], C0 = S.start, call = calls[c];
        jsRow.mat.opacity = win(t, C0 + 0.3, C0 + S.len, 0.5, 0.35);
        call.pieces.forEach((q, j) => {
          const x = pieceX(c, q), w = pieceW(c, q);
          Pa.set([x - w / 2 + 0.5, Y_JS, 0, x + w / 2 - 0.5, Y_JS, 0], n * 6);
          for (let i = 0; i < 6; i++) Ca[n * 6 + i] = 0.42;
          n++;
          // a dot leaves Jev and lands on its piece; its size and the bar under the piece follow "Jev says"
          const s0 = C0 + S.ans + 0.3 * (j / 47);
          const e = eio(seg(t, s0, s0 + 0.55));
          const r = 3 + 10 * Math.sqrt(q.prob);
          if (e > 0 && e < 1) {
            const dx = lerp(JEV.x, x, e), dy = qb(JEV.y - 40, (JEV.y + Y_JS) / 2 + 60, Y_JS, e);
            mp.set([dx, dy, 2], j * 3); ms[j * 2] = r * 2; ms[j * 2 + 1] = r * 2; mr[j] = 1;
            mc.set([...C_DOT, q.prob > 0 ? 1 : 0.35], j * 4);
          }
          const g = eo(seg(t, s0 + 0.5, s0 + 0.9)) * (1 - sstep(C0 + S.len - 0.35, C0 + S.len, t));
          const hh = JS_H * q.prob * g;
          if (hh > 0.3) {
            mp.set([x, Y_JS - hh / 2, 1], (48 + j) * 3); ms[(48 + j) * 2] = Math.max(2, w - 1); ms[(48 + j) * 2 + 1] = hh; mr[48 + j] = 0;
            mc.set([...C_JS, 1], (48 + j) * 4);
          }
        });
      }
      jsRow.commit(n);
      markMesh.visible = n > 0;
      M.iPos.needsUpdate = M.iSize.needsUpdate = M.iColor.needsUpdate = M.iRound.needsUpdate = true;
    }
    {
      // chart grid: 100%, 1%, 1 in 1,461 (the baseline), 0.01%, 0.001%
      const Pa = grid.P, Ca = grid.C;
      const ga = win(t, TL.barsA + 0.3, TL.foldA + 0.3, 0.8, 0.6);
      grid.mat.opacity = ga;
      const draw = eio(seg(t, TL.barsA + 0.3, TL.barsA + 1.5));
      const x0 = SX0 - STRIP_L / 2 - 8, x1 = lerp(x0, SX0 + STRIP_L / 2 + 8, draw);
      AX.forEach((ax, i) => {
        const y = yOf(ax.lg);
        Pa.set([x0, y, -2, x1, y, -2], i * 6);
        const k = ax.start ? 0.75 : PORTRAIT && !ax.keep ? 0.09 : 0.16;
        for (let j = 0; j < 6; j++) Ca[i * 6 + j] = k;
      });
      grid.commit(ga > 0.002 ? AX.length : 0);
    }
    {
      // pieces fly from the strip to a tray, then into Jev with the logo
      const ca = cropsI.a, Pa = ca.iPos.array, S = ca.iSize.array, U = ca.iUV.array, A = ca.iA.array;
      let any = false;
      A.fill(0);
      if (ac >= 0) {
        const c = ac, SP = CALLS[c], C0 = SP.start, call = calls[c], at = atlases[c];
        cropMat.uniforms.map.value = at.tex;
        for (let j = 0; j < 49; j++) {
          const r = at.rects[j];
          U.set([r.u, r.v, r.du, r.dv], j * 4);
          let x0, y0, cx, cy;
          if (j < 48) {
            const q = call.pieces[j];
            x0 = pieceX(c, q); y0 = YS + 10;
            const T = G.TRAY;
            cx = SX0 - STRIP_L / 2 + ((j % T.cols) + 0.5) * (STRIP_L / T.cols); cy = T.y0 - Math.floor(j / T.cols) * T.dy;
          } else { x0 = G.LOGO_X; y0 = JEV.y; cx = G.LOGO_X; cy = JEV.y; }
          const rs = C0 + SP.img + (j < 48 ? 0.6 * (j / 47) : 0.1);
          const e1 = eo5(seg(t, rs, rs + 0.75));
          const cs = C0 + SP.conv + (j < 48 ? 0.35 * hash(j + 17 * c) : 0.4);
          const e2 = eio(seg(t, cs, cs + 0.6));
          const bw = j < 48 ? G.TRAY.bw : 60, bh = j < 48 ? G.TRAY.bh : 60;
          const sw = Math.min(bw, bh * r.aspect), sh = sw / r.aspect;
          let x = lerp(x0, cx, e1), y = lerp(y0, cy, e1) + Math.sin(Math.PI * e1) * 50;
          let sc = lerp(j < 48 ? 0.15 : 1, 1, e1);
          x = lerp(x, JEV.x, e2); y = lerp(y, JEV.y, e2);
          sc *= lerp(1, 0.1, e2);
          const a = (j < 48 ? sstep(0, 0.2, e1) : sstep(0, 1, e1)) * (1 - sstep(0.7, 1, e2));
          Pa.set([x, y, 4 + j * 0.01], j * 3);
          S[j * 2] = sw * sc; S[j * 2 + 1] = sh * sc;
          A[j] = a;
          if (a > 0) any = true;
        }
      }
      cropMesh.visible = any;
      if (any) ca.iPos.needsUpdate = ca.iSize.needsUpdate = ca.iUV.needsUpdate = ca.iA.needsUpdate = true;
    }

    composer.render();
    hudFrame(t, ac);
  }

  // ---------- HUD per frame ----------
  function hudFrame(t, ac) {
    const introA = PORTRAIT ? -1 : TL.capA; // portrait: the title is on from the first frame
    cap("cap-intro", t, introA, TL.grow0 - 0.1);
    {
      const k = win(t, introA + 0.3, TL.grow0 - 0.3, 0.7, 0.4);
      if (show("ref", k)) els.ref.style.transform = `translateY(${((1 - eo(seg(t, introA + 0.3, introA + 1.0))) * 14).toFixed(1)}px)`;
    }
    cap("cap-grow", t, TL.grow0 + 0.2, TL.threadA + 0.1);
    {
      let k = 1;
      for (let i = 1; i <= 6; i++) if (t >= TL.grow0 + (i - 1) * TL.growStep) k = i;
      if (show("level", win(t, TL.grow0 + 0.5, TL.threadA + 0.1, 0.5, 0.4)) && els.level._k !== k) {
        els.level.querySelector("b").textContent = String(k);
        els.level._k = k;
      }
    }
    cap("cap-thread", t, TL.threadA + 0.4, TL.hiA);
    cap("cap-patch", t, TL.hiA + 0.2, TL.unrollA + 0.8);
    cap("cap-unroll", t, TL.unrollA + 1.0, TL.barsA + 0.2);
    cap("cap-bars", t, TL.barsA + 0.4, TL.call0 - 0.05);

    {
      let sx = 0, sy = 0, sz = 0, mxX = -1e9;
      for (let p = PATCH.a; p < PATCH.b; p++) { sx += TX[p]; sy += TY[p]; sz += TZ[p]; mxX = Math.max(mxX, TX[p]); }
      const n = PATCH.b - PATCH.a;
      const [x, y] = proj(mxX, sy / n, sz / n);
      let mnX = 1e9;
      for (let p = PATCH.a; p < PATCH.b; p++) mnX = Math.min(mnX, TX[p]);
      const tw = els["tag-patch"].scrollWidth || 240, edge = W - (PORTRAIT ? 64 : 104);
      if (x + 40 + tw <= edge) place("tag-patch", x + 40, y - 14, win(t, TL.hiA + 0.5, TL.unrollA + 0.4, 0.5, 0.4));
      else { const [lx] = proj(mnX, sy / n, sz / n); place("tag-patch", lx - 24, y - 14, win(t, TL.hiA + 0.5, TL.unrollA + 0.4, 0.5, 0.4), "right"); }
      els["tag-patch"].classList.toggle("flip", !(x + 40 + tw <= edge));
      const X = LAYOUTS[0].X;
      const [rx, ry] = proj((X[PATCH.a] + X[PATCH.b - 1]) / 2, YS - 14, 0);
      place("tag-run", rx, ry + 12, win(t, PATCH_LANDED - 0.2, TL.barsA + 0.6, 0.5, 0.4), "center");
    }

    // chart labels (the camera is still from barsA to foldA, so these do not move)
    {
      const a = win(t, TL.barsA + 0.4, TL.foldA + 0.3, 0.8, 0.6);
      const lx = SX0 - STRIP_L / 2 - 18;
      AX.forEach((ax, i) => { const [x, y] = proj(lx, yOf(ax.lg), 0); place(`ax${i}`, x, y - (PORTRAIT ? 18 : 14), PORTRAIT && !ax.keep ? 0 : a, "right"); });
      { const [x, y] = proj(lx, Y_TOP + 40, 0); place("axis-title", x, y - 14, PORTRAIT ? 0 : a, "right"); }
      { const [x, y] = proj(lx, YS, 0); place("strip-tag", x, y - (PORTRAIT ? 18 : 14), win(t, TL.unrollA + 2.4, TL.foldA + 0.3, 0.6, 0.6), "right"); }
      let js = 0;
      for (let c = 0; c < 3; c++) js = Math.max(js, win(t, callStart(c) + CALLS[c].ans + 0.3, callStart(c) + CALLS[c].len, 0.5, 0.35));
      { const [x, y] = proj(lx, Y_JS - 18, 0); place("js-tag", x, y - 14, js, "right"); }
    }

    // calls
    for (let c = 0; c < 3; c++) {
      const S = CALLS[c], C0 = S.start, C1 = C0 + S.len, call = calls[c];
      cap(`head${c}`, t, C0 + 0.1, C1);
      const pa = win(t, C0 + S.panel, C1, 0.5, 0.35);
      if (show(`panel${c}`, pa)) {
        // the panel's first image is hidden until the enlarged one has flown into its place
        els[`panel${c}`].querySelector(".row img").style.opacity = t >= C0 + S.co[1] ? "1" : "0";
      }
      // enlarged "what Jev saw" beside its piece, then it flies into the panel's first row
      const co = callouts[c];
      const x = pieceX(c, co.q) + W / 2;
      const CW = G.CO.w, stripL = W / 2 + SX0 - STRIP_L / 2;
      const LW = co.lw || (co.lw = Math.max(CW, ...co.labs.map((l) => l.scrollWidth))); // labels may be wider than the image
      const left = Math.min(x - LW - 40 < stripL ? x + 40 : x - LW - 40, W - (PORTRAIT ? 64 : 104) - LW), top = G.CO.top;
      const inA = C0 + S.co[0], outA = C0 + S.co[1] - 0.55, outB = C0 + S.co[1];
      const k = eo(seg(t, inA, inA + 0.5)) * (t < outB ? 1 : 0);
      if (show(`co${c}`, k)) {
        const e = els[`co${c}`];
        e.style.left = `${left}px`; e.style.top = `${top}px`;
        const m = eio(seg(t, outA, outB));
        // contained image box inside the callout frame, flying to the panel's first row
        const ix = (CW - co.dw) / 2, iy = (G.CO.h - co.dh) / 2, rs = G.PANEL.row / CW;
        const tx = G.PANEL.x + (G.PANEL.row - co.dw * rs) / 2 - left - ix * rs, ty = G.PANEL.imgY - top;
        co.img.style.transform = `translate(${(tx * m).toFixed(1)}px, ${(ty * m + (1 - k) * 16).toFixed(1)}px) scale(${lerp(1, rs, m).toFixed(4)})`;
        co.labs.forEach((l) => { l.style.opacity = (1 - sstep(0, 0.3, m)).toFixed(3); });
        const la = (1 - sstep(0, 0.25, m)) * k;
        const lx1 = PORTRAIT ? (left > x ? left - 10 : left + LW + 10) : left > x ? left + ix : left + ix + co.dw;
        const ly1 = PORTRAIT ? top + G.CO.h + 82 : top + iy + co.dh / 2; // portrait: from the "Jev says" line; else from the image
        co.line.setAttribute("x1", lx1.toFixed(1)); co.line.setAttribute("y1", ly1.toFixed(1));
        const sy = (H / 2 - YS - 8).toFixed(1); // just above the strip
        co.line.setAttribute("x2", x.toFixed(1)); co.line.setAttribute("y2", sy);
        co.dot.setAttribute("cx", x.toFixed(1)); co.dot.setAttribute("cy", sy);
        co.line.setAttribute("opacity", la.toFixed(3)); co.dot.setAttribute("opacity", la.toFixed(3));
      } else { co.line.setAttribute("opacity", "0"); co.dot.setAttribute("opacity", "0"); }
      const lp = call.leader.pos;
      const [px, py] = proj(LAYOUTS[c + 1].X[lp], yOf(LOGP[c + 1][lp]), 0);
      place(`peak${c}`, px - 16, py + 8, win(t, C0 + S.peak, C1, 0.45, 0.35), "right");
    }
    {
      show("jev", win(t, TL.call0 + 0.3, TL.foldA, 0.6, 0.5));
      // the node lights its border while the 48 images and the logo enter it
      let recv = 0;
      for (let c = 0; c < 3; c++) recv = Math.max(recv, Math.sin(Math.PI * seg(t, callStart(c) + CALLS[c].conv, callStart(c) + CALLS[c].conv + 0.9)));
      els.jev.style.boxShadow = `inset 0 0 0 1.5px rgba(255,255,255,${(0.55 + 0.45 * recv).toFixed(3)})`;
      let qa = 0, la = 0;
      for (let c = 0; c < 3; c++) {
        const S = CALLS[c], C0 = S.start;
        qa = Math.max(qa, win(t, C0 + S.img + 0.2, C0 + S.co[0] - 0.1, 0.4, 0.3));
        la = Math.max(la, win(t, C0 + S.img + 0.1, C0 + S.conv + 0.6, 0.3, 0.3));
      }
      if (show("jevq", qa)) els.jevq.style.transform = "translateX(-50%)";
      if (show("logotag", la)) els.logotag.style.transform = "translateX(-50%)";
    }

    // finish
    cap("cap-fold", t, TL.foldA + 0.3, TL.diveA + (PORTRAIT ? 0.3 : 1.0)); // portrait: gone before the dive reaches the text zone
    {
      const k = win(t, TL.cardA, TL.end + 1, 0.8, 0.5);
      if (show("card", k)) els.card.style.transform = `translateY(${((1 - eo(seg(t, TL.cardA, TL.cardA + 0.8))) * 18).toFixed(1)}px)`;
      cardbg.style.opacity = sstep(TL.cardA - 0.6, TL.cardA + 0.4, t).toFixed(3);
      // corner marks around the found logo, and a leader line to the card
      const bx = R.box, m = 10, Fl = floorAt(t);
      const c0 = floorPoint(Fl, bx.x0 - m - IW / 2, IH / 2 - (bx.y0 - m), 8); const [ax, ay] = proj(c0.x, c0.y, c0.z);
      const c1 = floorPoint(Fl, bx.x1 + m - IW / 2, IH / 2 - (bx.y1 + m), 8); const [bx2, by2] = proj(c1.x, c1.y, c1.z);
      const L = 14;
      corners.setAttribute("d", `M${ax},${ay + L}V${ay}H${ax + L} M${bx2 - L},${ay}H${bx2}V${ay + L} M${bx2},${by2 - L}V${by2}H${bx2 - L} M${ax + L},${by2}H${ax}V${by2 - L}`);
      const ca = sstep(TL.diveB - 0.6, TL.diveB + 0.2, t);
      corners.setAttribute("opacity", ca.toFixed(3));
      const lk = eo(seg(t, TL.cardA + 0.2, TL.cardA + 1.0));
      if (PORTRAIT) { // down from the logo to the card
        const lx = (ax + bx2) / 2;
        leader.setAttribute("x1", lx.toFixed(1)); leader.setAttribute("y1", (by2 + 8).toFixed(1));
        leader.setAttribute("x2", lx.toFixed(1)); leader.setAttribute("y2", lerp(by2 + 8, 452, lk).toFixed(1));
      } else {
        const ly = (ay + by2) / 2, lx2 = lerp(bx2 + 8, 1030, lk);
        leader.setAttribute("x1", (bx2 + 8).toFixed(1)); leader.setAttribute("y1", ly.toFixed(1));
        leader.setAttribute("x2", lx2.toFixed(1)); leader.setAttribute("y2", ly.toFixed(1));
      }
      leader.setAttribute("opacity", (k * ca).toFixed(3));
    }
  }

  // ---------- clock and controls ----------
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let t = reduce ? REDUCED_T : 0;
  let paused = reduce;
  let last = performance.now();
  const btn = document.getElementById("play"), icon = document.getElementById("play-icon");
  const syncBtn = () => {
    btn.setAttribute("aria-label", paused ? "Play" : "Pause");
    icon.setAttribute("d", paused ? "M5 2.5v13l11-6.5z" : "M4 2h3.5v14H4zM10.5 2H14v14h-3.5z");
  };
  const toggle = () => { paused = !paused; last = performance.now(); syncBtn(); };
  btn.hidden = false;
  btn.addEventListener("click", toggle);
  syncBtn();
  addEventListener("resize", () => { resize(); frame(t); });
  addEventListener("keydown", (e) => {
    if (e.code === "Space") { if (e.target === btn) return; toggle(); e.preventDefault(); }
    else if (e.code === "ArrowLeft") t = clamp(t - 2, 0, TL.end);
    else if (e.code === "ArrowRight") t = clamp(t + 2, 0, TL.end);
    else if (e.code === "KeyR") t = 0;
    else return;
    if (paused) frame(t);
  });

  // compile every program before the first reveal, so no frame stalls on a shader compile
  const vis = [];
  scene.traverse((o) => { vis.push([o, o.visible]); o.visible = true; });
  await renderer.compileAsync(scene, camera);
  [puzzleTex, ...atlases.map((a) => a.tex)].forEach((tx) => renderer.initTexture(tx)); // upload textures up front
  vis.forEach(([o, v]) => { o.visible = v; });
  frame(t);
  const loop = (now) => {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    if (!paused) {
      t += dt;
      if (t >= TL.end) t -= TL.end;
      frame(t);
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}
