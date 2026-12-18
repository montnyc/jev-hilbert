// Offline tests of hilbert.wat (no Jev). Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadCore, DEFAULT_PARAMS } from "../core.mjs";
import { search, askGroups } from "../find.mjs";
import { gridBlobs, makeFakeJev, mulberry32 } from "./sim.mjs";

async function fresh(params = {}, layout = {}) {
  const core = await loadCore();
  core.setParams({ ...DEFAULT_PARAMS, ...params });
  const rnd = mulberry32(layout.seed ?? 1);
  const { blobs, W, H } = gridBlobs(rnd, layout);
  core.init(blobs, W, H);
  return { core, blobs, W, H, rnd };
}

test("Hilbert xy2d/d2xy round trip and adjacency, orders 1..8", async () => {
  const { ex } = await loadCore();
  for (let order = 1; order <= 8; order++) {
    const n = 1 << order, seen = new Set();
    let prev = null;
    for (let d = 0; d < n * n; d++) {
      const xy = ex.hilbert_d2xy(order, d), x = Number(xy >> 32n), y = Number(xy & 0xffffffffn);
      assert.ok(x >= 0 && x < n && y >= 0 && y < n, `order ${order} d ${d} out of range`);
      assert.equal(ex.hilbert_xy2d(order, x, y) >>> 0, d, `order ${order}: round trip at d=${d}`);
      if (prev) assert.equal(Math.abs(prev[0] - x) + Math.abs(prev[1] - y), 1, `order ${order}: d=${d - 1}->${d} not 4-neighbors`);
      seen.add(x * n + y); prev = [x, y];
    }
    assert.equal(seen.size, n * n);
  }
  // order 16 keys above 2^31 must stay unsigned-consistent
  const d = ex.hilbert_xy2d(16, 65535, 0) >>> 0;
  assert.equal(d, 2 ** 32 - 1);
});

test("init: ORDER is a permutation sorted by unsigned Hilbert key", async () => {
  const { core, blobs } = await fresh();
  const order = core.order(), ex = core.ex;
  assert.deepEqual([...order].sort((a, b) => a - b), blobs.map((_, i) => i));
  const keys = new Uint32Array(ex.memory.buffer, ex.ptr_hkey(), blobs.length);
  for (let p = 1; p < order.length; p++) assert.ok(keys[order[p - 1]] <= keys[order[p]], `not sorted at ${p}`);
  assert.equal(core.info().medianSide > 0, true);
});

test("init rejects n < 2 and bad boxes", async () => {
  const core = await loadCore();
  core.setParams(DEFAULT_PARAMS);
  assert.throws(() => core.init([{ x0: 0, y0: 0, x1: 5, y1: 5 }], 100, 100), /error -1/);
  assert.throws(() => core.init([{ x0: 0, y0: 0, x1: 5, y1: 5 }, { x0: 10, y0: 10, x1: 200, y1: 20 }], 100, 100), /error -9/);
});

test("plan on a flat posterior partitions 0..N within kMax and the pixel budget, every option readable", async () => {
  const { core, blobs } = await fresh();
  const plan = core.plan();
  const opts = [...plan.opts].sort((x, y) => x.a - y.a);
  assert.equal(opts[0].a, 0);
  for (let i = 1; i < opts.length; i++) assert.equal(opts[i].a, opts[i - 1].b, "pieces must tile 0..N");
  assert.equal(opts.at(-1).b, blobs.length);
  assert.ok(opts.length <= DEFAULT_PARAMS.kMax && opts.length >= 2);
  const px = opts.reduce((s, o) => s + o.outW * o.outH, 0);
  assert.equal(plan.nGroups, 1);
  assert.ok(px <= DEFAULT_PARAMS.tokenBudget * DEFAULT_PARAMS.pxPerToken, `px ${px} over budget`);
  for (const o of opts) {
    assert.ok(!o.unfit, "option below readable zoom");
    assert.ok(o.outW >= 320 && o.outH >= 320 && o.outW <= 1568 && o.outH <= 1568, "Jev side limits");
    assert.ok(o.sw <= o.outW && o.sh <= o.outH);
    // the crop rectangle covers every blob of the piece
    const order = core.order();
    for (let p = o.a; p < o.b; p++) { const b = blobs[order[p]]; assert.ok(b.x0 >= o.x0 && b.x1 < o.x1 && b.y0 >= o.y0 && b.y1 < o.y1); }
  }
});

test("a small token budget splits the round into several groups, each within budget", async () => {
  const { core } = await fresh({ tokenBudget: 9000 });
  const plan = core.plan();
  assert.ok(plan.nGroups >= 2, `expected several groups, got ${plan.nGroups}`);
  const budget = 9000 * DEFAULT_PARAMS.pxPerToken;
  for (let g = 0; g < plan.nGroups; g++) {
    const os = plan.opts.filter((o) => o.group === g);
    assert.ok(os.length > 0);
    const px = os.reduce((s, o) => s + o.outW * o.outH, 0);
    assert.ok(px <= budget || os.length === 1, `group ${g} px ${px} over budget`);
  }
  for (const o of plan.opts) assert.ok(!o.unfit);
});

test("an impossible budget is an error (-3 or -4)", async () => {
  const { core } = await fresh({ tokenBudget: 500, gMax: 2 });
  assert.throws(() => core.plan(), /error -[34]/);
});

test("tell with all-zero answers is an error, not NaN", async () => {
  const { core } = await fresh();
  const plan = core.plan();
  assert.throws(() => core.tell({ prob: plan.opts.map(() => 0), v: [], none: [0] }, 1), /error -6/);
  // out-of-range answers too
  const core2 = (await fresh()).core; const plan2 = core2.plan();
  assert.throws(() => core2.tell({ prob: plan2.opts.map(() => 1.5), v: [], none: [0.1] }, 1), /error -5/);
});

test("call order is enforced", async () => {
  const { core } = await fresh();
  assert.throws(() => core.tell({ prob: [], v: [], none: [] }, 0), /error -2/);
  core.plan();
  assert.throws(() => core.plan(), /error -2/);
});

test("tell_fail shrinks the token budget and re-asks the same pieces", async () => {
  const { core } = await fresh();
  const p1 = core.plan();
  assert.equal(core.tellFail(1, 1), 0);
  assert.ok(Math.abs(core.param("tokenBudget") - DEFAULT_PARAMS.tokenBudget * 0.7) < 1e-6);
  const p2 = core.plan();
  const cover = (opts) => opts.reduce((s, o) => s + (o.b - o.a), 0);
  assert.equal(cover(p2.opts), cover(p1.opts), "all positions must be asked again");
  const px2 = p2.opts.reduce((s, o) => s + o.outW * o.outH, 0);
  const budget = DEFAULT_PARAMS.tokenBudget * 0.7 * DEFAULT_PARAMS.pxPerToken;
  for (let g = 0; g < p2.nGroups; g++) {
    const gp = p2.opts.filter((o) => o.group === g).reduce((s, o) => s + o.outW * o.outH, 0);
    assert.ok(gp <= budget, `group ${g} over shrunk budget`);
  }
  assert.ok(px2 > 0);
});

test("simulated Jev: the target is found on 200 seeds, within 4 rounds normally and 6 when round 1 misranks it", async () => {
  const fails = [], roundsUsed = [];
  for (let seed = 1; seed <= 200; seed++) {
    const { core, blobs, rnd } = await fresh({}, { seed });
    const target = Math.floor(rnd() * blobs.length);
    const decoys = [0, 1, 2].map(() => Math.floor(rnd() * blobs.length)).filter((d) => d !== target);
    const fakeJev = makeFakeJev(rnd, core.order(), { target, decoys, misrankFirst: seed % 2 === 0 });
    let calls = 0;
    const res = await search(core, async (plan) => { calls += plan.nGroups; return fakeJev.ask(plan); }, { calls: () => calls });
    const L = core.leader();
    roundsUsed.push(res.waves);
    if (res.status !== 1 || L.blob !== target || res.waves > (seed % 2 === 0 ? 6 : 4)) fails.push({ seed, status: res.status, waves: res.waves, got: L.blob, target, p: L.p });
  }
  const mean = roundsUsed.reduce((s, x) => s + x, 0) / roundsUsed.length;
  console.log(`simulated Jev: mean rounds ${mean.toFixed(2)}, max ${Math.max(...roundsUsed)}, fails ${fails.length}/200`);
  assert.equal(fails.length, 0, JSON.stringify(fails.slice(0, 5)));
});

test("simulated Jev that prefers a decoy with check 0.45 ends with cap hit, never done", async () => {
  for (let seed = 1; seed <= 20; seed++) {
    const { core, blobs, rnd } = await fresh({}, { seed: 1000 + seed });
    const target = Math.floor(rnd() * blobs.length);
    let decoy = Math.floor(rnd() * blobs.length); if (decoy === target) decoy = (decoy + 7) % blobs.length;
    const fakeJev = makeFakeJev(rnd, core.order(), { target, decoys: [decoy], preferDecoy: true, decoyCheck: 0.45 });
    let calls = 0;
    const res = await search(core, async (plan) => { calls += plan.nGroups; return fakeJev.ask(plan); }, { calls: () => calls });
    assert.equal(res.status, 2, `seed ${seed}: expected cap hit, got ${res.status}`);
    assert.ok(res.waves <= DEFAULT_PARAMS.maxRounds && calls <= DEFAULT_PARAMS.maxCalls + DEFAULT_PARAMS.gMax);
  }
});

test("tiny scene: once every blob is a single asked piece, plan re-asks the heaviest ones (duel)", async () => {
  const core = await loadCore();
  core.setParams({ ...DEFAULT_PARAMS, kMax: 4, duelK: 3 });
  const blobs = [0, 1, 2, 3].map((i) => ({ x0: 10 + 40 * i, y0: 10, x1: 30 + 40 * i, y1: 30 }));
  core.init(blobs, 200, 60);
  const p1 = core.plan();
  assert.equal(p1.opts.length, 4);
  core.tell({ prob: [0.1, 0.4, 0.3, 0.1], v: [0.1, 0.3, 0.3, 0.1], none: [0.1] }, 1);
  const p2 = core.plan();
  assert.equal(p2.kind, "duel");
  assert.equal(p2.opts.length, 3);
  assert.ok(p2.opts.every((o) => o.reask && o.single));
});

test("large image (4x the area): round 1 uses several requests, each with <= kMax options within budget", async () => {
  const { core } = await fresh({}, { W: 3342, H: 1882, seed: 5 });
  const plan = core.plan();
  assert.ok(plan.nGroups >= 2 && plan.nGroups <= DEFAULT_PARAMS.gMax, `groups ${plan.nGroups}`);
  const budget = DEFAULT_PARAMS.tokenBudget * DEFAULT_PARAMS.pxPerToken;
  for (let g = 0; g < plan.nGroups; g++) {
    const os = plan.opts.filter((o) => o.group === g);
    assert.ok(os.length >= 2 && os.length <= DEFAULT_PARAMS.kMax, `group ${g} has ${os.length} options`);
    assert.ok(os.reduce((s, o) => s + o.outW * o.outH, 0) <= budget, `group ${g} over budget`);
  }
  const maxBlobs = Math.max(...plan.opts.map((o) => o.b - o.a));
  assert.ok(maxBlobs <= 100, `largest piece has ${maxBlobs} blobs`);
  for (const o of plan.opts) assert.ok(!o.unfit);
});

test("simulated Jev on a large image with multi-request rounds finds the target", async () => {
  let ok = 0;
  for (let seed = 1; seed <= 30; seed++) {
    const { core, blobs, rnd } = await fresh({}, { W: 3342, H: 1882, seed: 300 + seed });
    const target = Math.floor(rnd() * blobs.length);
    const decoys = [0, 1, 2].map(() => Math.floor(rnd() * blobs.length)).filter((d) => d !== target);
    const fakeJev = makeFakeJev(rnd, core.order(), { target, decoys });
    let calls = 0;
    const res = await search(core, async (plan) => { calls += plan.nGroups; return fakeJev.ask(plan); }, { calls: () => calls });
    if (res.status === 1 && core.leader().blob === target) ok++;
  }
  console.log(`large simulated Jev: ${ok}/30`);
  assert.ok(ok >= 28, `only ${ok}/30 found`);
});

test("simulated Jev that prefers a decoy with check 0.55-0.65 never ends done on the decoy", async () => {
  for (const decoyCheck of [0.55, 0.6, 0.65]) for (let seed = 1; seed <= 20; seed++) {
    const { core, blobs, rnd } = await fresh({}, { seed: 5000 + seed });
    const target = Math.floor(rnd() * blobs.length);
    let decoy = Math.floor(rnd() * blobs.length); if (decoy === target) decoy = (decoy + 7) % blobs.length;
    const fakeJev = makeFakeJev(rnd, core.order(), { target, decoys: [decoy], preferDecoy: true, decoyCheck });
    let calls = 0;
    const res = await search(core, async (plan) => { calls += plan.nGroups; return fakeJev.ask(plan); }, { calls: () => calls });
    assert.ok(!(res.status === 1 && core.leader().blob === decoy), `decoyCheck ${decoyCheck} seed ${seed}: done on the decoy`);
  }
});

test("simulated Jev with target check 0.78 still finds and stops on the target", async () => {
  let ok = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const { core, blobs, rnd } = await fresh({}, { seed: 7000 + seed });
    const target = Math.floor(rnd() * blobs.length);
    const decoys = [0, 1, 2].map(() => Math.floor(rnd() * blobs.length)).filter((d) => d !== target);
    const fakeJev = makeFakeJev(rnd, core.order(), { target, decoys, targetCheck: 0.78 });
    let calls = 0;
    const res = await search(core, async (plan) => { calls += plan.nGroups; return fakeJev.ask(plan); }, { calls: () => calls });
    if (res.status === 1 && core.leader().blob === target) ok++;
  }
  console.log(`check-0.78 simulated Jev: ${ok}/40 done on target`);
  assert.ok(ok >= 38, `only ${ok}/40`);
});

test("a failed group (none = -1) is no evidence and its pieces are asked again", async () => {
  const { core } = await fresh({ tokenBudget: 9000 });
  const p1 = core.plan();
  assert.ok(p1.nGroups >= 2);
  const prob = [], v = [], none = [];
  for (let g = 0; g < p1.nGroups; g++) none[g] = g === 0 ? -1 : 0.15;
  for (const o of p1.opts) { prob[o.j] = o.group === 0 ? 0 : 0.85 / p1.opts.filter((q) => q.group === o.group).length; v[o.j] = null; }
  assert.equal(core.tell({ prob, v, none }, p1.nGroups), 0);
  const after = core.posterior();
  const g0 = p1.opts.filter((o) => o.group === 0);
  // relative posterior inside group 0 unchanged (flat prior stays flat there)
  const ps = g0.flatMap((o) => after.slice(o.a, o.b));
  assert.ok(Math.max(...ps) - Math.min(...ps) < 1e-12, "group 0 positions must not get evidence");
  const p2 = core.plan();
  const covered = new Set(); for (const q of p2.opts) for (let p = q.a; p < q.b; p++) covered.add(p);
  for (const o of g0) for (let p = o.a; p < o.b; p++) assert.ok(covered.has(p), `position ${p} of the failed group not re-asked`);
});

test("askGroups: other errors become none = -1, abort and token cap are thrown", async () => {
  const { core } = await fresh({ tokenBudget: 9000 });
  const plan = core.plan();
  const images = plan.opts.map(() => Buffer.from([0xff, 0xd8, 0xff]));
  let n = 0;
  const mk = (failWith) => ({ ask: async (state, q) => {
    const i = n++;
    if (i === 0 && failWith) throw new Error(failWith);
    const names = Object.keys(state).filter((k) => k !== "logo"), probabilities = { none: 0.2 };
    names.forEach((k) => { probabilities[k] = 0.8 / names.length; });
    const out = { pick: { probabilities } };
    for (const k of Object.keys(q)) if (k.startsWith("v")) out[k] = { noul: 0.1 };
    return out;
  } });
  n = 0;
  const a = await askGroups(plan, images, { ref: images[0], jev: mk("500 Internal Server Error") });
  assert.equal(a.none.filter((x) => x === -1).length, 1);
  assert.match(a.errors.find(Boolean), /500/);
  assert.equal(a.none.filter((x) => x === 0.2).length, plan.nGroups - 1);
  n = 0;
  await assert.rejects(askGroups(plan, images, { ref: images[0], jev: mk("jev: aborted (TIMEOUT)") }), /aborted/);
  n = 0;
  await assert.rejects(askGroups(plan, images, { ref: images[0], jev: mk("400 max_tokens_exceeded") }), /max_tokens_exceeded/);
  // and search survives a round where one group fails, but throws if every request of the run failed
  const s1 = await fresh({ tokenBudget: 9000 });
  let round = 0, calls = 0;
  const res = await search(s1.core, async (p) => {
    round++; calls += p.nGroups;
    const out = { prob: [], v: [], none: [], errors: [] };
    for (let g = 0; g < p.nGroups; g++) { const bad = round === 1 && g === 0; out.none[g] = bad ? -1 : 0.2; if (bad) out.errors[g] = "503"; }
    for (const o of p.opts) { out.prob[o.j] = out.none[o.group] === -1 ? 0 : 0.8 / p.opts.filter((q) => q.group === o.group).length; out.v[o.j] = o.single ? 0.1 : null; }
    return out;
  }, { calls: () => calls });
  assert.equal(res.requestFails, 1);
  assert.match(res.errors[0], /503/);
  const s2 = await fresh();
  let c2 = 0;
  await assert.rejects(search(s2.core, async (p) => { c2 += p.nGroups; return { prob: p.opts.map(() => 0), v: [], none: Array(p.nGroups).fill(-1), errors: Array(p.nGroups).fill("401 unauthorized") }; }, { calls: () => c2 }),
    /every Jev request failed.*401/);
});
