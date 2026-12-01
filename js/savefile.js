/*
 * savefile.js — worlds as files people can pass around.
 *
 * A .pnpworld file is a short marker followed by gzipped JSON. Files come from
 * other people, so nothing in one is trusted: reading rebuilds the world field
 * by field from a list of what a world contains, checking every number, and
 * drops everything else.
 */
(function (global) {
  'use strict';

  const MAGIC = 'PNPWORLD1\n';
  const MAX_FILE = 20 * 1024 * 1024, MAX_TEXT = 90 * 1024 * 1024;
  const bad = (why) => { throw new Error('That file is not a world, or it is damaged (' + why + ').'); };

  // ---- writing ---------------------------------------------------------------

  async function pack(card, body) {
    const text = JSON.stringify({
      app: 'predators-and-prey',
      card: { name: card.name, seed: card.seed, rules: card.rules }, body,
    }, (k, v) => (v instanceof Float32Array
      ? { f32: NN.bytesToText(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) } : v));
    const zip = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
    const blob = new Blob([MAGIC, await new Response(zip).arrayBuffer()]);
    if (blob.size > MAX_FILE) throw new Error('This world is too big for a file (20 MB).');
    return blob;
  }

  // ---- reading ---------------------------------------------------------------

  // Unzip with a ceiling, so a tiny file can't expand to fill memory.
  async function unzip(blob) {
    const reader = blob.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    const parts = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_TEXT) { reader.cancel().catch(() => {}); bad('too big'); }
      parts.push(value);
    }
    return new Blob(parts).text();
  }

  async function unpack(blob) {
    if (blob.size > MAX_FILE) bad('too big');
    const head = await blob.slice(0, MAGIC.length).text();
    let text;
    if (head === MAGIC) {
      try { text = await unzip(blob.slice(MAGIC.length)); } catch (e) {
        if (/not a world/.test(e.message)) throw e;
        bad('incomplete');
      }
    } else text = await blob.text(); // files exported before .pnpworld
    let d;
    try { d = JSON.parse(text); } catch (e) { bad('unreadable'); }
    if (!d || d.app !== 'predators-and-prey') bad('not from this game');
    return clean(d);
  }

  const num = (v, lo, hi, what) => {
    if (typeof v !== 'number' || !isFinite(v) || v < lo || v > hi) bad(what);
    return v;
  };
  const opt = (v, lo, hi, def, what) => (v == null ? def : num(v, lo, hi, what));
  const int = (v, lo, hi, what) => { if (!Number.isInteger(v)) bad(what); return num(v, lo, hi, what); };
  const list = (v, max, what) => { if (!Array.isArray(v) || v.length > max) bad(what); return v; };
  const obj = (v, what) => { if (!v || typeof v !== 'object' || Array.isArray(v)) bad(what); return v; };
  // Plain text only: no control or direction-changing characters.
  const text = (v, max, def) => {
    const s = typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim() : '';
    return [...s].slice(0, max).join('') || def;
  };
  function floats(v, max, what) {
    if (!(v instanceof Float32Array)) {
      obj(v, what);
      if (typeof v.f32 !== 'string' || v.f32.length > max * 6) bad(what);
      let u8;
      try { u8 = NN.textToBytes(v.f32); } catch (e) { bad(what); }
      if (!u8.length || u8.length % 4) bad(what);
      v = new Float32Array(u8.buffer);
    }
    if (v.length > max) bad(what);
    for (let i = 0; i < v.length; i++) if (!(Math.abs(v[i]) < 1e4)) bad(what);
    return v;
  }

  function clean(d) {
    const card = obj(d.card, 'card'), b = obj(d.body, 'body'), W = CONFIG.width, H = CONFIG.height;
    const big = 1e12;
    const format = int(b.format, 2, 1000, 'version');
    const rules = {}, given = card.rules && typeof card.rules === 'object' ? card.rules : {};
    for (const r of Rules.ALL) {
      if (Object.prototype.hasOwnProperty.call(given, r.key) && isFinite(+given[r.key])) rules[r.key] = +given[r.key];
    }
    const genome = (g, t, what) => {
      const f = floats(g, 20000, what);
      if (!NN.adapt(f, CONFIG.layersFor(t))) bad(what);
      return f;
    };
    const stock = (s) => {
      obj(s, 'ancestors');
      const out = {};
      for (const t of ['predator', 'prey']) {
        out[t] = list(s[t], 400, 'ancestors').map((r) => ({
          genome: genome(obj(r, 'ancestor').genome, t, 'ancestor'), hue: opt(r.hue, -1e6, 1e6, 0, 'ancestor'),
          generation: opt(r.generation, 0, 1e9, 0, 'ancestor'), score: opt(r.score, 0, 1e9, 0, 'ancestor'),
        }));
      }
      return out;
    };
    const circles = (l, what) => list(l, 300, what).map((c) => ({
      x: num(obj(c, what).x, -200, W + 200, what), y: num(c.y, -200, H + 200, what), radius: num(c.radius, 0.1, 400, what),
    }));
    const both = (o, def) => {
      const v = obj(o, 'tally');
      return { predator: opt(v.predator, 0, big, def, 'tally'), prey: opt(v.prey, 0, big, def, 'tally') };
    };
    const animal = (a) => {
      const t = obj(a, 'animal').type;
      if (t !== 'predator' && t !== 'prey') bad('animal');
      const br = obj(a.brain, 'brain'), L = CONFIG.layersFor(t);
      const n = (k, lo, hi, def) => opt(a[k], lo, hi, def, 'animal ' + k);
      const w = genome(br.w, t, 'brain'), birth = genome(br.birth, t, 'brain');
      const h2 = floats(br.h2, 1000, 'brain');
      if (h2.length !== L[2] || w.length !== birth.length) bad('brain');
      let trace = br.trace ? floats(br.trace, 20000, 'brain') : null;
      if (trace && trace.length !== NN.geometry(L).meta) trace = null;
      let unborn = null;
      if (a.unborn) {
        const u = obj(a.unborn, 'unborn');
        unborn = {
          steps: num(u.steps, -1, 1e6, 'unborn'), hue: opt(u.hue, -1e6, 1e6, 0, 'unborn'),
          generation: opt(u.generation, 0, 1e9, 0, 'unborn'), energy: num(u.energy, 0, 100, 'unborn'),
          genome: NN.adapt(genome(u.genome, t, 'unborn'), L),
        };
      }
      const out = list(a.lastOutput, 2, 'animal');
      return {
        type: t, id: int(a.id, 0, big, 'animal'), x: num(a.x, 0, W, 'animal'), y: num(a.y, 0, H, 'animal'),
        heading: n('heading', -100, 100, 0), speed: n('speed', 0, 100, 0), energy: n('energy', 0, 100, 1),
        fitness: n('fitness', 0, big, 0), alive: true, wasEaten: false, age: n('age', 0, big, 0),
        foodEaten: n('foodEaten', 0, big, 0), kills: n('kills', 0, big, 0), offspring: n('offspring', 0, big, 0),
        cooldown: n('cooldown', 0, 1e6, 0), digest: n('digest', 0, 1e6, 0), handling: n('handling', 0, 1e6, 0),
        gait: n('gait', -big, big, 0), generation: n('generation', 0, 1e9, 0),
        sex: a.sex === 'f' || a.sex === 'm' ? a.sex : (a.id % 2 ? 'f' : 'm'),
        water: n('water', 0, 1, 1), stamina: n('stamina', 0, 1, 1), span: n('span', 0.1, 10, 1),
        waterSense: n('waterSense', 0, 1, 0), drank: n('drank', 0, 100, 0), prevEnergy: n('prevEnergy', -100, 100, 1),
        threat: n('threat', 0, 2, 0), targetSense: n('targetSense', 0, 2, 0), ate: !!a.ate, sated: !!a.sated,
        radius: n('radius', 0.1, 100, 5), hue: n('hue', -1e6, 1e6, 0),
        lastOutput: [num(out[0], -1, 1, 'animal'), num(out[1], -1, 1, 'animal')], unborn,
        brain: {
          w, birth, h2, trace, age: opt(br.age, 0, big, 0, 'brain'), value: opt(br.value, -1e6, 1e6, 0, 'brain'),
          primed: !!br.primed && !!trace, plasticity: opt(br.plasticity, 0, big, 0, 'brain'),
        },
      };
    };
    const win = obj(b.window, 'tally');
    const body = {
      format, rng: int(b.rng, 0, 4294967295, 'seed'), nextId: int(b.nextId, 0, big, 'id'),
      steps: int(b.steps, 0, big, 'steps'), births: int(b.births, 0, big, 'births'), deaths: int(b.deaths, 0, big, 'deaths'),
      totalKills: opt(b.totalKills, 0, big, 0, 'tally'), totalForage: opt(b.totalForage, 0, big, 0, 'tally'),
      mode: b.mode === 'trained' ? 'trained' : 'scratch', immigrationOn: !!b.immigrationOn, learningOn: !!b.learningOn,
      sampleEvery: int(b.sampleEvery, 1, big, 'history'),
      window: {
        kills: num(win.kills, 0, big, 'tally'), forage: num(win.forage, 0, big, 'tally'),
        predSteps: num(win.predSteps, 0, big, 'tally'), preySteps: num(win.preySteps, 0, big, 'tally'),
      },
      extinct: both(b.extinct, null), extinctions: both(b.extinctions, 0),
      history: list(b.history, 1000, 'history').map((h) => {
        const o = {};
        for (const k of ['t', 'prey', 'pred', 'food', 'hunt', 'forage', 'gen']) o[k] = opt(obj(h, 'history')[k], 0, big, 0, 'history');
        return o;
      }),
      landSeed: b.landSeed == null ? undefined : int(b.landSeed, -2147483648, 4294967295, 'land'),
      rocks: circles(b.rocks, 'rock'), hazards: circles(b.hazards, 'marsh'),
      food: list(b.food, 1000, 'plants').map((f) => ({
        x: num(obj(f, 'plants').x, 0, W, 'plants'), y: num(f.y, 0, H, 'plants'), active: !!f.active, radius: 3,
        age: opt(f.age, 0, big, 0, 'plants'), life: opt(f.life, 0, big, 0, 'plants'),
      })),
      hall: stock(b.hall), founders: stock(b.founders),
      agents: list(b.agents, 3000, 'animals').map(animal),
    };
    return {
      card: { name: text(card.name, 40, 'Shared world'), seed: text(String(card.seed == null ? '' : card.seed), 24, '?'), rules: Rules.legacy(rules) },
      body,
    };
  }

  const fileName = (name) => (name.replace(/[^\w -]+/g, '').trim().replace(/\s+/g, '-') || 'world') + '.pnpworld';

  global.SaveFile = { pack, unpack, clean, fileName, text };
})(window);
