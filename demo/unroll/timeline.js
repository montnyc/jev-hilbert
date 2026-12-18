// Timeline (seconds), camera keys and puzzle poses for Unroll.
const deg = Math.PI / 180;

// Per call: length, and offsets inside the call.
//   img: pieces leave the strip for Jev   conv: they enter Jev   ans: Jev's 48 numbers come out
//   co: [in, out] of the enlarged "what Jev saw"   panel: answers panel in   upd: chances change
//   peak: "top icon" label in
const CALL_SPECS = [
  { len: 8.6, img: 0.6, conv: 2.1, ans: 3.0, co: [3.4, 5.5], panel: 5.4, upd: 5.8, peak: 7.0 },
  { len: 5.4, img: 0.35, conv: 1.2, ans: 1.8, co: [2.1, 3.3], panel: 3.2, upd: 3.4, peak: 4.5 },
  { len: 7.4, img: 0.35, conv: 1.2, ans: 1.8, co: [2.1, 3.5], panel: 3.4, upd: 3.6, peak: 4.9 },
];

const CALL0 = 27.0;
let s = CALL0;
export const CALLS = CALL_SPECS.map((c) => { const o = { ...c, start: s }; s += c.len; return o; });

export const TL = {
  intro: 2.0, // the puzzle alone, no text
  capA: 3.0,
  liftA: 3.6, liftB: 6.6,
  grow0: 7.2, growStep: 1.15, growMorph: 0.8, // curve levels 1..6
  threadA: 14.2,
  hiA: 16.9,
  floorA: 18.9, floorB: 20.7,
  unrollA: 19.3, unrollSpread: 2.6, flight: 1.4, // last icon lands at 23.3
  barsA: 23.6,
  call0: CALL0,
  foldA: s, foldSpread: 1.2, foldFlight: 1.3, // s = 48.4
  diveA: s + 2.2, diveB: s + 5.0,
  cardA: s + 4.9,
  end: s + 11.6,
};

// 4:5 portrait cut (?fmt=4x5): 1080 x 1350 stage, same timeline, its own framing.
export const PORTRAIT = new URLSearchParams(location.search).get("fmt") === "4x5";

// Puzzle plane poses. phi tilts the plane back about the x axis.
const FLOOR_LAND = {
  flat: { phi: 0, px: 0, py: 0, pz: 0 },
  unroll: { phi: 66 * deg, px: 330, py: 300, pz: -620 },
  fold: { phi: 58 * deg, px: 160, py: -140, pz: -260 },
};
const FLOOR_P45 = {
  flat: { phi: 0, px: 0, py: 0, pz: 0 },
  unroll: { phi: 66 * deg, px: 0, py: 140, pz: -620 },
  fold: { phi: 58 * deg, px: 0, py: -300, pz: -260 },
};
export const FLOOR = PORTRAIT ? FLOOR_P45 : FLOOR_LAND;

// Camera keys. A key with hold: true has zero velocity (the camera rests there).
// D1 is the distance where 1 world unit = 1 px at the z = 0 plane (fov 30, 1080 px tall).
export const D1 = 540 / Math.tan(15 * deg);
export function CAM_KEYS(a) { return PORTRAIT ? camKeysP45(a) : camKeysLand(a); }
function camKeysLand({ logoFlat }) {
  const [fx, fy] = logoFlat;
  const fr = 0.68; // puzzle framed below the text zone: 1671 * 0.68 = 1136 px wide
  const ty = (664 - 540) / fr; // puzzle center sits at y = 664 px
  const chart = { p: [0, 0, D1], q: [0, 0, 0] };
  const fin = 1.6; // final frame: 1.6 px per puzzle pixel, logo at x = 560 px
  return [
    { t: 0.0, p: [0, 45, D1 / 0.86], q: [0, 45, 0], hold: true }, // opening frame: the puzzle alone, clear of the bottom band
    { t: TL.intro, p: [0, 50, D1 / 0.9], q: [0, 50, 0] },
    { t: TL.capA + 0.5, p: [0, ty, D1 / fr], q: [0, ty, 0] },
    { t: TL.liftB, p: [0, ty - 640, D1 / fr - 260], q: [0, ty + 40, 0] },
    { t: TL.grow0 + 1.4, p: [0, ty - 80, D1 / fr], q: [0, ty, 0] },
    { t: TL.hiA, p: [30, ty - 140, D1 / fr - 120], q: [30, ty, 0] },
    { t: TL.unrollA + 1.6, p: [80, ty + 120, D1 / fr - 20], q: [80, ty - 30, -120] },
    { t: TL.barsA, ...chart, hold: true },
    { t: TL.foldA, ...chart, hold: true },
    { t: TL.foldA + 2.0, p: [240, 700, 2300], q: [200, -20, -260] },
    { t: TL.diveA + 0.9, p: [fx + 160, fy + 420, 1500], q: [fx + 200, fy - 40, -40] },
    { t: TL.diveB, p: [fx + 250, fy, D1 / fin], q: [fx + 250, fy, 0], hold: true },
    { t: TL.end, p: [fx + 250, fy, D1 / fin - 40], q: [fx + 250, fy, 0], hold: true },
  ];
}

// Portrait: 1350 px tall, so 1 world unit = 1 px at distance D1P. Screen center (540, 675).
// Portrait: the title is on from frame 1, the puzzle fills the height under the text (its sides crop),
// and the found logo ends large. Text zone y < 450; the scene lives below it.
export const D1P = 675 / Math.tan(15 * deg);
function camKeysP45({ logoFlat }) {
  const [fx, fy] = logoFlat;
  const fr = 0.78; // puzzle 941 * 0.78 = 734 px tall; 1671 * 0.78 = 1303 px wide, so ~110 px crop off each side
  const ty = (845 - 675) / fr; // puzzle center sits at y = 845 px
  const frU = 0.57, tyU = (800 - 675) / frU; // the unroll beat pulls back to show the whole puzzle above the strip
  const frG = 0.6, tyG = (790 - 675) / frG; // 1671 * 0.6 = 1003 px wide: the full curve fits inside the margins
  const chart = { p: [0, 0, D1P], q: [0, 0, 0] };
  const fin = 3.0; // final frame: 3 px per puzzle pixel, logo at (540, 250)
  const ly = fy - (675 - 250) / fin;
  return [
    { t: 0.0, p: [0, ty, D1P / fr], q: [0, ty, 0], hold: true }, // title and puzzle from the first frame
    { t: TL.capA + 0.5, p: [0, ty, D1P / fr - 60], q: [0, ty, 0] },
    { t: TL.liftB, p: [0, ty - 760, D1P / fr - 300], q: [0, ty + 40, 0] },
    { t: TL.grow0 + 1.4, p: [0, tyG - 90, D1P / frG], q: [0, tyG, 0] }, // the curve grows: whole puzzle in view
    { t: TL.threadA, p: [0, tyG - 60, D1P / frG], q: [0, tyG, 0] },
    { t: TL.hiA, p: [120, ty - 70, D1P / fr - 160], q: [120, ty + 90, 0] },
    { t: TL.unrollA + 1.6, p: [0, tyU - 60, D1P / frU - 20], q: [0, tyU - 220, -120] },
    { t: TL.barsA, ...chart, hold: true },
    { t: TL.foldA, ...chart, hold: true },
    { t: TL.foldA + 2.0, p: [0, 1300, 3300], q: [0, -160, -260] }, // the folded puzzle, large, below the caption
    { t: TL.diveA + 0.9, p: [fx, ly + 300, 1100], q: [fx, ly - 30, -30] },
    { t: TL.diveB, p: [fx, ly, D1P / fin], q: [fx, ly, 0], hold: true },
    { t: TL.end, p: [fx, ly, D1P / fin - 30], q: [fx, ly, 0], hold: true },
  ];
}
