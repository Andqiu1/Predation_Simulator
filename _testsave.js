/* Save-file checks: node _testsave.js */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
global.window = global;
for (const f of ['kernel.js', 'nn.js', 'agent.js', 'terrain.js', 'rules.js', 'world.js', 'savefile.js', 'pretrained.js']) {
  (0, eval)(fs.readFileSync(path.join(__dirname, 'js', f), 'utf8'));
}
const finger = (w) => JSON.stringify([w.steps, w.births, w.deaths, w.agents.map((a) => [a.id, a.x, a.y, a.energy, a.brain.w[5]])]);
const rules = Rules.clean({ pregnancy: 1, dayNight: 1, seasons: 1, stamina: 1, predSpeed: 1.2 });
const fresh = () => { const c = Rules.apply(Object.create(CONFIG), rules); c.deferSpawn = true; return new World(c); };
const gz = async (text) => new Blob(['PNPWORLD1\n', await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()]);

(async () => {
  NN.setSeed(42);
  const a = fresh();
  a.loadPretrained(PRETRAINED);
  for (let i = 0; i < 500; i++) a.step();
  const card = { name: 'My world', seed: '42', rules };
  const blob = await SaveFile.pack(card, a.serialize());
  console.log(`file: ${(blob.size / 1e6).toFixed(2)} MB for ${a.agents.length} animals`);

  const d = await SaveFile.unpack(blob);
  assert.deepStrictEqual(d.card, { name: 'My world', seed: '42', rules });
  for (let i = 0; i < 200; i++) a.step();
  const b = fresh();
  b.restore(d.body);
  for (let i = 0; i < 200; i++) b.step();
  assert.strictEqual(finger(b), finger(a));
  console.log('ok  a saved file resumes exactly where it stopped');

  // Every kind of damage must be refused, never half-loaded. A few animals of
  // each species are enough to damage, and much quicker to pack 200 times.
  const few = (type) => b.agents.filter((a) => a.type === type).slice(0, 6);
  b.agents = [...few('predator'), ...few('prey')];
  for (const type of ['predator', 'prey']) { b.hall[type].length = Math.min(3, b.hall[type].length); b.founders[type].length = 3; }
  const base = () => JSON.parse(JSON.stringify({ app: 'predators-and-prey', card, body: b.serialize() }, (k, v) =>
    (v instanceof Float32Array ? { f32: NN.bytesToText(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) } : v)));
  const good = JSON.stringify(base());
  await SaveFile.unpack(new Blob([good]));
  console.log('ok  files from before .pnpworld still open');
  const nan = NN.bytesToText(new Uint8Array(new Float32Array(NN.genomeLength(CONFIG.layersFor('prey'))).fill(NaN).buffer));
  const attacks = {
    'animal off the map': (x) => { x.body.agents[0].x = 1e9; },
    'text where a number goes': (x) => { x.body.agents[0].energy = '<img src=x onerror=alert(1)>'; },
    'unknown species': (x) => { x.body.agents[0].type = '__proto__'; },
    'too many animals': (x) => { x.body.agents = new Array(5000).fill(x.body.agents[0]); },
    'too many plants': (x) => { x.body.food = new Array(5000).fill(x.body.food[0]); },
    'huge rock': (x) => { x.body.rocks[0].radius = 1e9; },
    'brain of the wrong shape': (x) => { x.body.agents[0].brain.w = { f32: 'AAAAAAAA' }; },
    'brain of NaNs': (x) => { const p = x.body.agents.find((q) => q.type === 'prey'); p.brain.w = { f32: nan }; },
    'brain that is not text': (x) => { x.body.agents[0].brain.w = { f32: 12 }; },
    'bad ancestor': (x) => { x.body.founders.prey[0].genome = [1, 2]; },
    'zero sample step': (x) => { x.body.sampleEvery = 0; },
    'half a step': (x) => { x.body.steps = 1.5; },
    'null animals': (x) => { x.body.agents = null; },
    'null animal': (x) => { x.body.agents[0] = null; },
    'no body': (x) => { delete x.body; },
    'card is a list': (x) => { x.card = []; },
  };
  for (const [name, hurt] of Object.entries(attacks)) {
    const x = base();
    hurt(x);
    await assert.rejects(SaveFile.unpack(await gz(JSON.stringify(x))), /not a world/, name);
  }
  console.log(`ok  refuses ${Object.keys(attacks).length} kinds of bad world`);

  const bytes = new Uint8Array(await blob.arrayBuffer());
  await assert.rejects(SaveFile.unpack(new Blob([bytes.slice(0, bytes.length / 2)])), /not a world/);
  await assert.rejects(SaveFile.unpack(new Blob(['hello'])), /not a world/);
  await assert.rejects(SaveFile.unpack(new Blob([])), /not a world/);
  await assert.rejects(SaveFile.unpack(new Blob([new Uint8Array(21 * 1024 * 1024)])), /too big/);
  await assert.rejects(SaveFile.unpack(await gz('0'.repeat(100 * 1024 * 1024))), /too big/);
  console.log('ok  refuses cut-off, foreign, oversized and zip-bomb files');

  const x = base();
  x.card.name = 'A‮B\u0000' + 'x'.repeat(99);
  x.card.rules = JSON.parse('{"__proto__":{"evil":1},"predSpeed":9e9,"nonsense":4}');
  x.body.evil = 1;
  x.body.agents[0].evil = 1;
  const c = await SaveFile.unpack(await gz(JSON.stringify(x)));
  assert(c.card.name.startsWith('ABx') && c.card.name.length === 40);
  assert(Rules.clean(c.card.rules).predSpeed === 1.5 && !('nonsense' in c.card.rules) && !('evil' in c.card.rules));
  assert(({}).evil === undefined && c.body.evil === undefined && c.body.agents[0].evil === undefined);
  console.log('ok  drops everything a world does not contain');

  // Random damage: either refused, or a world that still runs on finite numbers.
  let refused = 0, ran = 0;
  for (let i = 0; i < 150; i++) {
    const y = base(), junk = [null, -1, 1e308, 'x', [], {}, 0.5, true][i % 8];
    let o = y.body;
    for (;;) {
      const keys = Object.keys(o), k = keys[Math.floor(Math.random() * keys.length)];
      if (o[k] && typeof o[k] === 'object' && Math.random() < 0.8 && Object.keys(o[k]).length) o = o[k]; else { o[k] = junk; break; }
    }
    let e;
    try { e = await SaveFile.unpack(new Blob([JSON.stringify(y)])); } catch (err) { assert(/not a world/.test(err.message), err.stack); refused++; continue; }
    const w = fresh();
    try { w.restore(e.body); } catch (err) { assert(/different/.test(err.message), err.stack); refused++; continue; }
    for (let t = 0; t < 10; t++) w.step();
    assert(w.agents.every((q) => isFinite(q.x + q.y + q.energy)));
    w.dispose();
    ran++;
  }
  console.log(`ok  150 random corruptions: ${refused} refused, ${ran} harmless`);
})().catch((e) => { console.error(e); process.exit(1); });
