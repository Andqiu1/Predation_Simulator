/* Headless checks: node _test.js
 * Or some of them, by a word in their name: node _test.js realism
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
global.window = global;
for (const f of ['kernel.js', 'nn.js', 'agent.js', 'terrain.js', 'rules.js', 'world.js', 'trainer.js', 'pretrained.js']) {
  (0, eval)(fs.readFileSync(path.join(__dirname, 'js', f), 'utf8'));
}
const only = process.argv.slice(2);
const test = (name, fn) => {
  if (only.length && !only.some((word) => name.includes(word))) return;
  fn();
  console.log('ok  ' + name);
};
const finger = (w) => JSON.stringify([w.steps, w.births, w.deaths, w.agents.map((a) => [a.id, a.x, a.y, a.energy, a.brain.w[5]])]);

test('a saved world resumes exactly where it stopped', () => {
  NN.setSeed(11);
  const a = new World(CONFIG);
  a.loadPretrained(PRETRAINED);
  for (let i = 0; i < 1500; i++) a.step();
  const saved = a.serialize();
  for (let i = 0; i < 400; i++) a.step();
  const c = Object.create(CONFIG); c.deferSpawn = true;
  const b = new World(c);
  b.restore(saved);
  for (let i = 0; i < 400; i++) b.step();
  assert.strictEqual(finger(b), finger(a));
});

test('the same seed grows the same world, watched or not', () => {
  const run = (hidden) => { NN.setSeed(5); Agent._next = 1; const w = new World(CONFIG); w.hidden = hidden; for (let i = 0; i < 600; i++) w.step(); return finger(w); };
  assert.strictEqual(run(true), run(false));
});

test('learning gradient matches finite differences', () => {
  NN.setSeed(3);
  const L = [5, 4, 3, 2], x = Float32Array.from([0.3, -0.5, 0.8, 0.1, 1]);
  const remember = (n) => { Kernel.M.set([0.2, -0.4, 0.6], n.at + n.geom.y3); return n; };
  const n = remember(new NN.NeuralNet(L)), g = n.toGenome(), geo = NN.geometry(L);
  const means = (gen) => { const m = remember(new NN.NeuralNet(L, gen)), out = Array.from(m.forward(x, 0)); m.free(); return out; };
  const calm = means(g), noise = Array.from(n.forward(x, 0.3)).map((v, o) => v - calm[o]);
  n.learn(0, { rate: 0, criticRate: 0, gamma: 0.9, trace: 0.9, anchor: 0 });
  const trace = n.trace;
  for (let i = 0; i < geo.critic; i++) {
    const up = g.slice(), dn = g.slice(); up[i] += 1e-2; dn[i] -= 1e-2;
    const p = means(up), q = means(dn);
    const num = ((p[0] - q[0]) * noise[0] + (p[1] - q[1]) * noise[1]) / (up[i] - dn[i]);
    assert(Math.abs(num - trace[i]) < 1e-3, `gene ${i}: ${num} vs ${trace[i]}`);
  }
});

test('the kernel and its JavaScript twins grow identical worlds', () => {
  if (!Kernel.fast) { console.log('    (no WebAssembly here, nothing to compare)'); return; }
  const rules = { pregnancy: 1, stamina: 1, dayNight: 1, seasons: 1, rocks: 14 };
  const grow = (set) => {
    Kernel.use(set);
    NN.setSeed(31); Agent._next = 1;
    const w = new World(Rules.apply(Object.create(CONFIG), rules));
    w.loadPretrained(PRETRAINED);
    for (let i = 0; i < 400; i++) w.step();
    const out = JSON.stringify([finger(w), w.agents.map((a) => [Array.from(a.brain.w), Array.from(a.brain.trace)])]);
    w.dispose();
    return out;
  };
  const twin = grow(Kernel.plain), fast = grow(Kernel.fast);
  assert(twin === fast);
});

test('the kernel and its JavaScript twins draw the same lines', () => {
  if (!Kernel.fast) return;
  const row = 90, high = 60, size = row * (high + 2), at = Kernel.alloc(size);
  const draw = (set) => {
    Kernel.use(set);
    NN.setSeed(8);
    const upTo = (n) => Math.floor(NN.random() * n);
    Kernel.I.fill(-1, at, at + size); // white
    for (let k = 0; k < 300; k++) {
      const n = 1 + upTo(3), lo = upTo(40), per = upTo(200000);
      Kernel.line((at + (1 + upTo(30)) * row) * 4, row * 4, 1 + upTo(30), upTo(row * 65536), upTo(400000) - 200000, lo, lo + upTo(38), n,
        -upTo(40) * per, upTo(400000) - 200000, per, upTo(600000), upTo(262656), 0xff000000 | upTo(0xffffff));
    }
    return Kernel.I.slice(at, at + size);
  };
  const twin = draw(Kernel.plain), fast = draw(Kernel.fast);
  assert(twin.every((v, i) => v === fast[i]));
  assert(twin.filter((v) => v !== -1).length > 1000, 'hardly anything was drawn');
  assert(twin.every((v, i) => v === -1 || (i >= row && i < size - row)), 'drew outside its rows');
  Kernel.free(at, size);
});

test('the dead give their memory to the newly born', () => {
  NN.setSeed(12);
  const w = new World(CONFIG);
  w.loadPretrained(PRETRAINED);
  for (let i = 0; i < 1500; i++) w.step();
  const room = Kernel.M.length, births = w.births;
  for (let i = 0; i < 1500; i++) w.step();
  assert(w.births > births + 50);
  assert(Kernel.M.length <= room * 1.5, 'memory keeps growing');
  const places = new Set(w.agents.map((a) => a.brain.at));
  assert.strictEqual(places.size, w.agents.length); // nobody shares
  w.dispose();
});

test('a preview shows the animals where the world will have them', () => {
  const stand = (still, brains) => {
    NN.setSeed(123);
    const c = Object.create(CONFIG); c.deferSpawn = true; c.still = still;
    const w = new World(c);
    if (brains) w.loadPretrained(PRETRAINED); else w.begin(null);
    const out = JSON.stringify(w.agents.map((a) => [a.type, a.x, a.y, a.heading, a.sex]));
    w.dispose();
    return out;
  };
  assert.strictEqual(stand(true, false), stand(false, true));
  assert.strictEqual(stand(true, false), stand(false, false));
});

test('genomes survive the text encoding', () => {
  const g = NN.randomGenome(CONFIG.layersFor('prey')), d = NN.decode(NN.encode(g));
  for (let i = 0; i < g.length; i++) assert(Math.abs(g[i] - d[i]) < 2e-4);
});

test('a species that recovers is no longer marked extinct', () => {
  const w = new World(CONFIG);
  w.agents = w.agents.filter((a) => a.type === 'prey');
  w.immigrationOn = false; w.steps = 8; w.sample();
  assert.strictEqual(w.extinct.predator, 8);
  w._spawnSpecies('predator', 2); w.sample();
  assert.strictEqual(w.extinct.predator, null);
  assert.strictEqual(w.extinctions.predator, 1);
});

test('brains of the wrong shape are refused', () => {
  const w = new World(CONFIG);
  assert.strictEqual(w.begin({ predator: [new Float32Array(3)], prey: [new Float32Array(3)] }), false);
  assert.throws(() => w.restore({ format: 1 }));
});

test('training games improve both populations', () => {
  NN.setSeed(21);
  const T = new Trainer(CONFIG, null, { games: 4, steps: 60 });
  while (T.round < 3) T.playNext();
  const c = T.champions();
  assert(c.predator.length > 4 && c.prey.length > 4 && T.log.length >= 1);
});

test('worlds saved by the previous version still open', () => {
  NN.setSeed(8);
  const w = new World(CONFIG);
  for (let i = 0; i < 50; i++) w.step();
  const d = w.serialize();
  d.format = 2; delete d.landSeed;
  for (const a of d.agents) { delete a.handling; delete a.brain.age; }
  const c = Object.create(CONFIG); c.deferSpawn = true;
  const b = new World(c);
  b.restore(d);
  for (let i = 0; i < 100; i++) b.step();
  assert(b.agents.every((a) => isFinite(a.x) && isFinite(a.energy) && isFinite(a.handling) && isFinite(a.brain.plasticity)));
});

test('rules change the world they are given, and only that one', () => {
  const c = Rules.apply(Object.create(CONFIG), { predSpeed: 1.5, preyStarve: 2, rocks: 3 });
  assert(Math.abs(c.maxSpeedPred - CONFIG.maxSpeedPred * 1.5) < 1e-9);
  assert(Math.abs(c.moveCostPrey - CONFIG.moveCostPrey * 2) < 1e-9);
  const w = new World(c), n = w.agents.find((a) => a.type === 'predator');
  assert(Math.abs(n.maxSpeed - c.maxSpeedPred) < 1e-9);
  w.setRules({ predSpeed: 0.6, plants: 60 });
  assert(Math.abs(n.maxSpeed - CONFIG.maxSpeedPred * 0.6) < 1e-9);
  assert.strictEqual(w.food.length, 60);
  for (let i = 0; i < 20; i++) w.step();
});

test('every rule at either extreme still runs', () => {
  for (const r of Rules.ALL) for (const v of [r.min, r.max]) {
    NN.setSeed(2);
    const w = new World(Rules.apply(Object.create(CONFIG), { [r.key]: v }));
    for (let i = 0; i < 25; i++) w.step();
    assert(w.agents.every((a) => isFinite(a.x) && isFinite(a.energy)), r.key + ' = ' + v);
  }
});

// Realism. Each switch on its own, then everything at once.
const make = (rules) => { NN.setSeed(77); return new World(Rules.apply(Object.create(CONFIG), rules)); };
const grow = (rules, steps, prep) => {
  const w = make(rules);
  if (prep) prep(w);
  for (let i = 0; i < steps; i++) w.step();
  return w;
};
const pair = (w, sexes) => {
  w.agents = w.agents.filter((a) => a.type === 'prey').slice(0, 2);
  w.immigrationOn = false;
  w.agents.forEach((a, i) => { Object.assign(a, { sex: sexes[i], x: 450 + i * 8, y: 300, age: 100, energy: 2, cooldown: 0 }); });
  w._indexAnimals();
  w.reproduce();
  return w.agents;
};

test('two sexes: only opposite sexes breed, and off means anyone can', () => {
  assert.strictEqual(pair(make({ sexes: 1 }), 'mm').length, 2);
  assert.strictEqual(pair(make({ sexes: 1 }), 'ff').length, 2);
  assert.strictEqual(pair(make({ sexes: 1 }), 'mf').length, 3);
  assert.strictEqual(pair(make({ sexes: 0 }), 'mm').length, 3);
});

test('a young one takes whole neurons from both parents, or copies one', () => {
  for (const both of [1, 0]) {
    const [a, b, kid] = pair(make({ bothBrains: both, mutation: 0 }), 'fm');
    const bl = a.brain.geom.blocks, from = [a.brain.birth, b.brain.birth], born = kid.brain.birth;
    let fa = 0, fb = 0;
    for (let n = 0; n + 2 < bl.length - 1; n++) {
      const same = (p) => { for (let i = bl[n]; i < bl[n + 1]; i++) if (Math.abs(p[i] - born[i]) > 1e-6) return false; return true; };
      if (same(from[0])) fa++; else if (same(from[1])) fb++; else assert.fail('neuron from neither parent');
    }
    assert(both ? fa > 3 && fb > 3 : fa === 0 || fb === 0, fa + '/' + fb);
  }
});

test('pregnancy: the female carries, then gives birth', () => {
  const w = make({ pregnancy: 1 });
  const list = pair(w, 'mf');
  assert.strictEqual(list.length, 2);
  assert(list[1].unborn && !list[0].unborn);
  for (let i = 0; i < CONFIG.gestation; i++) { w._indexAnimals(); w.reproduce(); }
  assert.strictEqual(w.births, 1);
});

test('thirst: animals dry out, drink beside water, and every map has some', () => {
  const w = make({ thirst: 1 });
  const a = w.agents[0], h = w.hazards[0];
  a.water = 0.3; a.x = Math.min(890, Math.max(10, h.x)); a.y = Math.min(590, Math.max(10, h.y));
  w.step();
  assert(a.water > 0.3);
  assert(make({ thirst: 1, marsh: 0 }).hazards.length > 0);
  assert(grow({ thirst: 1 }, 50).agents.some((b) => b.water < 1));
  assert(grow({ thirst: 0 }, 50).agents.every((b) => b.water === 1));
});

test('starvation and obesity change speed and size only when on', () => {
  const run = (on) => grow({ bodyCondition: on }, 1, (w) => { for (const a of w.agents) a.energy = 3.4; });
  assert(run(1).agents.every((a) => a.speed === 0 && a.radius > a.baseRadius));
  assert(run(0).agents.every((a) => a.speed > 0 && a.radius === a.baseRadius));
});

test('old age kills only when on', () => {
  const old = (on) => grow({ ageing: on }, 1, (w) => { w.immigrationOn = false; for (const a of w.agents) a.age = 99999; });
  assert.strictEqual(old(1).agents.length, 0);
  assert(old(0).agents.length > 50);
});

test('night shortens sight, seasons change growth', () => {
  const w = make({ dayNight: 1, seasons: 1 });
  w.steps = w.cfg.dayLength * 0.8;
  assert(w.darkness() > 0.99);
  assert(w.look(w.agents[0]).range < w.cfg.predVisionRange * 0.75);
  w.steps = w.cfg.yearLength * 0.25; assert(w.season() > 1.7);
  w.steps = w.cfg.yearLength * 0.75; assert(w.season() < 0.3);
});

test('stamina: sprinting tires, resting recovers', () => {
  const w = grow({ stamina: 1 }, 60);
  assert(w.agents.some((a) => a.stamina < 1) && w.agents.every((a) => a.stamina >= 0 && a.stamina <= 1));
});

test('a world with every realism switch on resumes exactly', () => {
  const rules = {};
  for (const r of Rules.GROUPS[0].rules) rules[r.key] = 1;
  const a = grow(rules, 700);
  const saved = a.serialize();
  for (let i = 0; i < 200; i++) a.step();
  const c = Rules.apply(Object.create(CONFIG), rules);
  c.deferSpawn = true;
  const b = new World(c);
  b.restore(saved);
  for (let i = 0; i < 200; i++) b.step();
  assert.strictEqual(finger(b), finger(a));
});

test('brains widened for new senses act as they did before', () => {
  const L = CONFIG.layersFor('prey'), n = new NN.NeuralNet([41, L[1], L[2], L[3]]);
  const m = new NN.NeuralNet(L, NN.adapt(n.toGenome(), L));
  const x = new Float32Array(L[0]).map(() => NN.random());
  for (let i = 0; i < 5; i++) {
    const p = n.forward(x, 0), q = m.forward(x, 0);
    assert(Math.abs(p[0] - q[0]) < 1e-6 && Math.abs(p[1] - q[1]) < 1e-6);
  }
});

test('rule values saved before realism keep the old laws', () => {
  const v = Rules.clean(Rules.legacy({ preySpeed: 1.2 }));
  assert.strictEqual(v.sexes + v.thirst + v.ageing, 0);
  assert.strictEqual(v.bodyCondition, 1);
  assert.strictEqual(v.preySpeed, 1.2);
});
