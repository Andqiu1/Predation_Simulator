/*
 * main.js — the two screens (worlds list, one world), saving, and quick simulate.
 */
(function () {
  'use strict';

  const el = (id) => document.getElementById(id);
  const radio = (name) => document.querySelector(`input[name="${name}"]:checked`).value;
  const num = (n) => Math.round(n).toLocaleString();

  const FRAME_BUDGET = 24;      // ms of simulation per drawn frame
  const AUTOSAVE_MS = 20000;
  let world = null;   // the open world, or null on the worlds screen
  let card = null;    // its card: { id, name, land, seed, … }
  let job = null;     // a running quick simulation
  let lastSave = 0, dirty = false;

  const state = { running: true, speed: 3, showSensors: true, watch: 'predator', chart: 'animals' };
  let draft = {};     // rule values being set up for a new world
  let picked = null;  // the saved world selected in the chooser, or null for a new one

  function configFor(rules) {
    const c = Rules.apply(Object.create(CONFIG), rules);
    c.deferSpawn = true;
    return c;
  }
  // A typed seed can be any text; hash it to a number.
  function hashSeed(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return h >>> 0;
  }
  const randomSeed = () => String(100000 + Math.floor(Math.random() * 900000));

  // Match a canvas's pixels to its size on screen; draws in CSS pixels.
  function fit(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
    const c = canvas.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { c, w, h };
  }

  function notice(text) {
    el('notice').textContent = text || '';
    el('notice').hidden = !text;
  }

  // ===== rule sliders =======================================================

  // Fill `box` with a slider per rule. live: leave out what can't change once
  // a world exists. onchange gets the values object after each edit.
  function buildRules(box, values, live, onchange) {
    box.textContent = '';
    Rules.GROUPS.forEach((g, gi) => {
      const list = g.rules.filter((r) => !live || !r.start || r.key === 'plants');
      if (!list.length) return;
      const d = document.createElement('details'), sum = document.createElement('summary'), set = document.createElement('div');
      d.open = gi === 0;
      sum.textContent = g.name;
      set.className = 'set';
      for (const r of list) {
        if (r.toggle) {
          const l = document.createElement('label'), tick = document.createElement('input');
          const text = document.createElement('span'), hint = document.createElement('span');
          l.className = 'check rule-toggle';
          tick.type = 'checkbox';
          tick.id = (live ? 'live-' : 'new-') + r.key;
          tick.checked = !!values[r.key];
          tick.onchange = () => { values[r.key] = tick.checked ? 1 : 0; onchange(r); };
          hint.className = 'small quiet';
          hint.textContent = r.hint;
          text.append(r.name, document.createElement('br'), hint);
          l.append(tick, text);
          set.append(l);
          continue;
        }
        const row = document.createElement('div'), label = document.createElement('label');
        const input = document.createElement('input'), out = document.createElement('output');
        row.className = 'rule';
        label.textContent = r.name;
        input.type = 'range';
        input.min = r.min; input.max = r.max; input.step = r.step;
        input.id = (live ? 'live-' : 'new-') + r.key;
        label.htmlFor = input.id;
        if (r.hint) row.title = r.hint;
        const show = () => {
          const v = values[r.key];
          input.value = v;
          out.textContent = r.show(v);
          row.classList.toggle('changed', Math.abs(v - r.def) > 1e-9);
        };
        input.oninput = () => { values[r.key] = +input.value; show(); onchange(r); };
        // Double-click a value to put it back.
        row.ondblclick = () => { values[r.key] = r.def; show(); onchange(r); };
        show();
        row.append(label, input, out);
        set.append(row);
      }
      d.append(sum, set);
      box.append(d);
    });
  }

  // ===== choosing a world ====================================================

  let cards = [];

  async function showWorlds(message) {
    const from = card && card.id;
    world = card = null;
    document.title = 'Predators and Prey';
    el('worldView').hidden = true;
    el('worldsView').hidden = false;
    notice(message);
    try {
      cards = await Store.list();
    } catch (e) {
      cards = [];
      notice('This browser is blocking storage, so worlds can\'t be saved here. Use Export to keep one as a file.');
    }
    if (world) return; // one was opened while the list loaded
    pick(cards.find((k) => k.id === from) || cards[0] || null);
  }

  function pick(k) {
    picked = k;
    el('newForm').hidden = !!k;
    el('savedPane').hidden = !k;
    el('newBtn').setAttribute('aria-pressed', String(!k));
    renderList();
    if (k) {
      el('savedName').textContent = k.name;
      facts(el('savedFacts'), [
        ['Predators', num(k.pred)], ['Prey', num(k.prey)], ['Step', num(k.steps)],
        ['Generation', k.gen.toFixed(1)], ['Last saved', ago(k.saved)], ['Map seed', k.seed],
      ]);
      k.rules = Rules.legacy(k.rules);
      const diff = Rules.changed(k.rules);
      const group = (r) => Rules.GROUPS.find((g) => g.rules.includes(r)).name;
      el('savedRules').textContent = diff.length
        ? 'Changed rules: ' + diff.map((r) => `${group(r) === 'Predators' || group(r) === 'Prey' ? group(r).toLowerCase() + ' ' : ''}${r.name.toLowerCase()} ${r.show(k.rules[r.key])}`).join(', ') + '.'
        : 'Standard rules.';
    } else if (!el('seed').value) startDraft({});
    preview();
  }

  function renderList() {
    const list = el('worldList');
    list.textContent = '';
    for (const k of cards) {
      const b = document.createElement('button'), s = document.createElement('small');
      b.type = 'button';
      b.textContent = k.name;
      s.textContent = `Step ${num(k.steps)}, ${ago(k.saved)}`;
      b.append(s);
      b.setAttribute('aria-pressed', String(k === picked));
      b.onclick = () => pick(k);
      b.ondblclick = () => openWorld(k);
      list.append(b);
    }
    if (!cards.length) {
      const p = document.createElement('p');
      p.className = 'block quiet';
      p.textContent = 'Worlds you create are kept here, so you can continue them later.';
      list.append(p);
    }
    const sel = el('brains'), keep = sel.value;
    [...sel.querySelectorAll('[data-world]')].forEach((o) => o.remove());
    for (const k of cards) {
      const o = document.createElement('option');
      o.textContent = 'From ' + k.name;
      o.value = 'world:' + k.id;
      o.dataset.world = '1';
      sel.append(o);
    }
    sel.value = keep;
    if (!sel.value) sel.value = 'trained';
  }

  for (const name of [...Object.keys(Rules.PRESETS), 'Custom']) {
    const o = document.createElement('option');
    o.value = o.textContent = name;
    o.hidden = name === 'Custom';
    el('preset').append(o);
  }
  // Begin setting up a new world from some rule values.
  function startDraft(values, preset) {
    draft = Rules.clean(values);
    el('preset').value = preset || (Rules.changed(draft).length ? 'Custom' : 'Balanced');
    if (!el('seed').value) el('seed').value = randomSeed();
    buildRules(el('newRules'), draft, false, (r) => {
      el('preset').value = 'Custom';
      if (r.start || r.key === 'thirst') preview();
    });
  }
  el('preset').onchange = (e) => { startDraft(Rules.PRESETS[e.target.value], e.target.value); preview(); };
  el('newBtn').onclick = () => pick(null);
  el('copyBtn').onclick = () => {
    const rules = picked.rules;
    el('seed').value = randomSeed();
    startDraft(rules);
    pick(null);
  };
  el('continueBtn').onclick = () => openWorld(picked);
  el('deleteBtn').onclick = async () => {
    const k = picked;
    if (!confirm(`Delete "${k.name}"? This can't be undone.`)) return;
    try { await Store.remove(k.id); } catch (e) { notice(e.message); return; }
    cards = cards.filter((c) => c !== k);
    pick(cards[0] || null);
  };

  function ago(t) {
    const m = (Date.now() - t) / 60000;
    if (m < 1) return 'just now';
    if (m < 60) return plural(m, 'minute') + ' ago';
    if (m < 1440) return plural(m / 60, 'hour') + ' ago';
    return plural(m / 1440, 'day') + ' ago';
  }
  function plural(n, word) { n = Math.floor(n); return `${num(n)} ${word}${n === 1 ? '' : 's'}`; }

  function build(rules, seed, brains) {
    NN.setSeed(hashSeed(seed));
    const w = new World(configFor(rules));
    w.begin(brains || null);
    return w;
  }

  let pending = 0;
  function preview() {
    cancelAnimationFrame(pending);
    pending = requestAnimationFrame(() => {
      if (world) return;
      const f = fit(el('preview'));
      if (!f.w) return;
      if (picked) {
        Viz.drawStill(f.c, picked.id, picked.map, picked.map.agents, f.w, f.h);
      } else {
        const seed = el('seed').value.trim();
        const w = build(draft, seed, null);
        Viz.drawStill(f.c, [seed, draft.rocks, draft.marsh, draft.thirst].join(), w, w.agents, f.w, f.h);
        el('newName').placeholder = 'World ' + seed;
      }
    });
  }
  el('rollBtn').onclick = () => { el('seed').value = randomSeed(); preview(); };
  el('seed').oninput = preview;

  el('newForm').onsubmit = async (e) => {
    e.preventDefault();
    const choice = el('brains').value;
    const seed = el('seed').value.trim() || randomSeed();
    const rules = Object.assign({}, draft);
    let brains = null;
    try {
      if (choice === 'trained') brains = pretrained();
      else if (choice.startsWith('world:')) {
        const k = cards.find((c) => 'world:' + c.id === choice);
        brains = (await restoreWorld(k)).champions();
      }
      await createWorld(el('newName').value.trim() || `World ${seed}`, rules, seed, brains);
      el('newName').value = '';
    } catch (err) { notice(err.message); window.scrollTo(0, 0); }
  };

  function pretrained() {
    const P = window.PRETRAINED;
    if (!P || !P.predator || !P.prey) throw new Error('The trained brains are missing. Run "node _train.js" to make them, or start with random brains.');
    return { predator: P.predator.map(NN.decode), prey: P.prey.map(NN.decode) };
  }

  async function createWorld(name, rules, seed, brains) {
    const w = build(rules, seed, brains);
    if (brains && w.mode !== 'trained') throw new Error('Those brains don\'t fit this version of the simulator.');
    enter(w, { id: Store.newId(), name, rules, seed, created: Date.now() });
    await save();
  }

  async function restoreWorld(k) {
    const body = await Store.load(k.id);
    if (!body) throw new Error(`"${k.name}" has no saved data.`);
    k.rules = Rules.legacy(k.rules);
    const w = new World(configFor(k.rules));
    w.restore(body);
    return w;
  }

  async function openWorld(k) {
    try { enter(await restoreWorld(k), k); } catch (e) { notice(`Couldn't open "${k.name}". ${e.message}`); }
  }

  el('importFile').onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const d = Store.fromFile(await file.text());
      d.card.rules = Rules.legacy(d.card.rules);
      const w = new World(configFor(d.card.rules));
      w.restore(d.body);
      // A fresh id, so importing never overwrites a world already here.
      enter(w, { id: Store.newId(), name: String(d.card.name || 'Imported world').slice(0, 40), rules: Rules.clean(d.card.rules), seed: String(d.card.seed), created: Date.now() });
      await save();
    } catch (err) {
      notice(`Couldn't import ${file.name}. ${err instanceof TypeError ? 'The file is damaged.' : err.message}`);
    }
  };

  // ===== saving =============================================================

  function refreshCard() {
    const last = world.history[world.history.length - 1];
    Object.assign(card, {
      saved: Date.now(), steps: world.steps,
      pred: world.countAlive('predator'), prey: world.countAlive('prey'),
      gen: last ? last.gen : 0,
      map: {
        landSeed: world.landSeed,
        rocks: world.rocks.map((r) => ({ x: r.x, y: r.y, radius: r.radius })),
        hazards: world.hazards.map((h) => ({ x: h.x, y: h.y, radius: h.radius })),
        agents: world.agents.filter((a) => a.alive).map((a) => ({ x: a.x, y: a.y, type: a.type, heading: a.heading })),
        food: world.food.filter((f) => f.active).map((f) => ({ x: f.x, y: f.y })),
      },
    });
  }

  async function save() {
    if (!world) return true;
    lastSave = performance.now();
    dirty = false;
    refreshCard();
    const mine = card;
    try {
      await Store.save(Object.assign({}, card), world.serialize());
      if (card === mine) el('saveState').textContent = 'Saved at ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      return true;
    } catch (e) {
      dirty = true;
      if (card === mine) el('saveState').textContent = 'Not saved: this browser refused. Use Export to keep it.';
      return false;
    }
  }
  el('saveBtn').onclick = save;
  el('exportBtn').onclick = () => {
    refreshCard();
    const url = URL.createObjectURL(new Blob([Store.toFile(card, world.serialize())], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = card.name.replace(/[^\w -]+/g, '').trim().replace(/\s+/g, '-') + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  };
  document.addEventListener('visibilitychange', () => { if (document.hidden && dirty) save(); });
  window.addEventListener('pagehide', () => { if (dirty) save(); });

  // ===== world screen =======================================================

  function enter(w, k) {
    world = w;
    card = k;
    lastSave = performance.now();
    dirty = false;
    state.running = true;
    state.watch = 'predator';
    notice('');
    el('worldsView').hidden = true;
    el('worldView').hidden = false;
    el('saveState').textContent = '';
    el('immChk').checked = w.immigrationOn;
    el('learnChk').checked = w.learningOn;
    syncPlay();
    syncName();
    card.rules = Rules.clean(card.rules);
    buildRules(el('liveRules'), card.rules, true, () => { w.setRules(card.rules); dirty = true; });
    window.scrollTo(0, 0);
  }
  function syncName() {
    el('worldName').textContent = card.name;
    document.title = card.name + ', Predators and Prey';
  }
  function syncPlay() { el('playBtn').textContent = state.running ? 'Pause' : 'Play'; }

  el('backBtn').onclick = async () => {
    el('backBtn').disabled = true;
    const ok = await save();
    el('backBtn').disabled = false;
    if (!ok && !confirm('This world could not be saved. Leave and lose its progress?')) return;
    showWorlds();
  };
  el('renameBtn').onclick = () => {
    const name = prompt('Name this world', card.name);
    if (name && name.trim()) { card.name = name.trim().slice(0, 40); syncName(); save(); }
  };
  function togglePlay() {
    state.running = !state.running;
    syncPlay();
    if (!state.running) save();
  }
  el('playBtn').onclick = togglePlay;
  document.addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || !world || el('simDialog').open) return;
    if (/^(INPUT|SELECT|BUTTON|TEXTAREA|SUMMARY)$/.test(e.target.tagName)) return;
    e.preventDefault();
    togglePlay();
  });
  el('speed').oninput = (e) => { state.speed = +e.target.value; el('speedVal').textContent = state.speed + '×'; };
  el('sensorsChk').onchange = (e) => { state.showSensors = e.target.checked; };
  el('immChk').onchange = (e) => { world.immigrationOn = e.target.checked; dirty = true; };
  el('learnChk').onchange = (e) => { world.learningOn = e.target.checked; dirty = true; };
  el('watch').onchange = (e) => { state.watch = e.target.value; };
  el('chartKind').onchange = (e) => { state.chart = e.target.value; };
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  tabs.forEach((t, i) => {
    t.onclick = () => {
      for (const o of tabs) {
        o.setAttribute('aria-selected', String(o === t));
        o.tabIndex = o === t ? 0 : -1;
        el(o.getAttribute('aria-controls')).hidden = o !== t;
      }
    };
    t.onkeydown = (e) => {
      const by = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (by) { const n = tabs[(i + by + tabs.length) % tabs.length]; n.click(); n.focus(); }
    };
  });

  const mapCanvas = el('world');
  mapCanvas.onclick = (e) => {
    const rect = mapCanvas.getBoundingClientRect();
    const x = ((e.clientX - rect.left) * world.w) / rect.width;
    const y = ((e.clientY - rect.top) * world.h) / rect.height;
    let best = null, bestD = 32 * 32;
    for (const a of world.agents) {
      const d = (a.x - x) ** 2 + (a.y - y) ** 2;
      if (a.alive && d < bestD) { bestD = d; best = a; }
    }
    if (best) { world.selected = best; state.watch = 'manual'; }
  };

  function follow() {
    if (state.watch === 'manual' && world.selected && !world.selected.alive) state.watch = world.selected.type;
    if (state.watch !== 'manual') {
      world.selected = world.getBestAlive(state.watch) ||
        world.getBestAlive(state.watch === 'predator' ? 'prey' : 'predator');
    }
    if (el('watch').value !== state.watch) el('watch').value = state.watch;
  }

  function facts(node, rows) {
    while (node.children.length > rows.length) node.lastChild.remove();
    rows.forEach(([k, v], i) => {
      let d = node.children[i];
      if (!d) {
        d = document.createElement('div');
        d.append(document.createElement('dt'), document.createElement('dd'));
        node.append(d);
      }
      d.children[0].textContent = k;
      d.children[1].textContent = v;
    });
  }

  function drawPanels() {
    const h = world.history, last = h[h.length - 1];
    const c = world.cfg;
    el('clock').textContent = 'Step ' + num(world.steps) +
      (c.dayNight ? (world.darkness() > 0 ? ', night ' : ', day ') + num(Math.floor(world.steps / c.dayLength) + 1) : '') +
      (c.seasons ? ', ' + ['spring', 'summer', 'autumn', 'winter'][Math.floor(((world.steps / c.yearLength + 0.125) % 1) * 4)] : '');
    el('counts').textContent = `${num(world.countAlive('predator'))} predators, ${num(world.countAlive('prey'))} prey, ${num(world.countFood())} plants`;
    if (el('panel-watch').hidden) return;
    facts(el('worldFacts'), [
      ['Births', num(world.births)], ['Deaths', num(world.deaths)],
      ['Generation', last ? last.gen.toFixed(1) : '0'],
      ['Extinctions', num(world.extinctions.predator + world.extinctions.prey)],
    ]);
    const a = world.selected && world.selected.alive ? world.selected : null;
    el('selTitle').textContent = a ? `${a.type === 'predator' ? 'Predator' : 'Prey'} ${a.id}` : 'Nobody to follow';
    facts(el('selFacts'), a ? [
      ['Age', num(a.age)], ['Energy', a.energy.toFixed(2)],
      ['Generation', num(a.generation)], ['Young', num(a.offspring)],
      a.type === 'predator' ? ['Catches', num(a.kills)] : ['Meals', num(a.foodEaten)],
      ...(world.cfg.sexes ? [['Sex', a.sex === 'f' ? (a.unborn ? 'pregnant female' : 'female') : 'male']] : []),
      ...(world.cfg.bodyCondition ? [['Body', a.energy < world.cfg.hungerSlowEnergy ? 'starving' : a.energy > world.cfg.fullEnergy ? 'obese' : 'healthy']] : []),
      ...(world.cfg.thirst ? [['Water', Math.round(a.water * 100) + '%']] : []),
      ...(world.cfg.stamina ? [['Stamina', Math.round(a.stamina * 100) + '%']] : []),
      ['Learned change', a.brain.plasticity.toFixed(1)],
    ] : []);
    let f = fit(el('net'));
    Viz.drawNet(f.c, a, f.w, f.h);
    f = fit(el('chart'));
    Viz.drawChart(f.c, world, f.w, f.h, state.chart);
  }

  let tick = 0;
  function frame() {
    requestAnimationFrame(frame);
    if (!world || job) return;
    const t0 = performance.now();
    if (state.running && !el('simDialog').open) {
      for (let i = 0; i < state.speed; i++) {
        world.step();
        if (performance.now() - t0 > FRAME_BUDGET) break; // busy world: draw first
      }
      dirty = true;
    }
    follow();
    const f = fit(mapCanvas), scale = mapCanvas.width / world.w;
    f.c.setTransform(scale, 0, 0, scale, 0, 0);
    Viz.drawWorld(f.c, world, state);
    if (tick++ % 3 === 0) drawPanels(); // 20 times a second is plenty to read
    if (dirty && t0 - lastSave > AUTOSAVE_MS) save();
  }

  // ===== quick simulate =====================================================

  const dlg = el('simDialog');
  const AMOUNTS = {
    ahead: { label: 'Steps', max: 2000000, list: [5000, 20000, 100000] },
    games: { label: 'Games', max: 100000, list: [120, 600, 2400] },
  };
  function showAmounts() {
    const a = AMOUNTS[radio('kind')];
    el('amountLabel').textContent = a.label;
    el('custom').max = a.max;
    el('custom').value = a.list[1];
    el('custom').hidden = true;
    el('amount').textContent = '';
    for (const n of [...a.list, 'custom']) {
      const o = document.createElement('option');
      o.value = n;
      o.textContent = n === 'custom' ? 'Other' : num(n);
      el('amount').append(o);
    }
    el('amount').value = a.list[1];
  }
  el('amount').onchange = () => { el('custom').hidden = el('amount').value !== 'custom'; };
  document.querySelectorAll('input[name="kind"]').forEach((r) => { r.onchange = showAmounts; });
  function pane(id) { for (const p of ['simForm', 'simRun', 'simDone']) el(p).hidden = p !== id; }

  el('simBtn').onclick = () => { showAmounts(); pane('simForm'); dlg.showModal(); };
  el('simCancel').onclick = () => dlg.close();
  el('doneClose').onclick = () => dlg.close();
  // Escape while running means stop, not abandon.
  dlg.addEventListener('cancel', (e) => { if (job) { e.preventDefault(); job.stop = true; } });
  el('runStop').onclick = () => { if (job) job.stop = true; };

  el('simForm').onsubmit = (e) => {
    e.preventDefault();
    const kind = radio('kind'), a = AMOUNTS[kind];
    const choice = el('amount').value;
    let n = choice === 'custom' ? Math.floor(+el('custom').value) : +choice;
    if (!(n >= 1)) n = 1;
    n = Math.min(n, a.max);
    start(kind, n);
  };

  // Yield to the browser between slices without timer throttling, so a run
  // keeps its pace even when the tab is in the background.
  const channel = new MessageChannel();
  let wake = null;
  channel.port1.onmessage = () => { const w = wake; wake = null; if (w) w(); };
  const breathe = () => new Promise((r) => { wake = r; channel.port2.postMessage(0); });

  function tally() {
    const w = world;
    return { steps: w.steps, pred: w.countAlive('predator'), prey: w.countAlive('prey'), births: w.births, kills: w.totalKills, meals: w.totalForage, ext: w.extinctions.predator + w.extinctions.prey, gen: w.agents.length ? w.agents.reduce((n, a) => n + a.generation, 0) / w.agents.length : 0 };
  }

  async function start(kind, total) {
    const me = (job = { stop: false });
    const t0 = performance.now();
    let done = 0, trainer = null, lastDraw = 0, failed = null;
    pane('simRun');
    el('runTitle').textContent = kind === 'ahead' ? `Simulating ${num(total)} steps` : `Playing ${num(total)} training games`;
    el('runBar').value = 0;
    const before = tally();
    const stream = NN.getSeed();
    if (kind === 'games') {
      trainer = new Trainer(world.cfg, world.champions());
      // Whole rounds only: a half-played round can't be judged.
      total = Math.max(1, Math.ceil(total / trainer.o.games)) * trainer.o.games;
      el('runTitle').textContent = `Playing ${num(total)} training games`;
    } else world.hidden = true;

    try {
      while (done < total && !me.stop) {
        const s0 = performance.now();
        while (done < total && performance.now() - s0 < 30) {
          if (trainer) trainer.playNext(); else world.step();
          done++;
        }
        const now = performance.now();
        if (now - lastDraw > 120) {
          lastDraw = now;
          const rate = done / (now - t0);
          el('runBar').value = done / total;
          const left = Math.ceil((total - done) / rate / 1000);
          el('runText').textContent = `${num(done)} of ${num(total)}, ${left < 90 ? plural(left, 'second') : plural(Math.round(left / 60), 'minute')} left.` +
            (trainer ? '' : ` ${num(world.countAlive('predator'))} predators and ${num(world.countAlive('prey'))} prey alive.`);
          const f = fit(el('runChart'));
          if (trainer) Viz.drawTraining(f.c, trainer.log, trainer.o.games, f.w, f.h);
          else Viz.drawChart(f.c, world, f.w, f.h, 'animals');
          if (!trainer && now - lastSave > AUTOSAVE_MS) save();
        }
        await breathe();
      }
    } catch (e) { failed = e; console.error(e); }
    world.hidden = false;
    if (trainer) NN.setSeed(stream); // training leaves this world untouched
    else { dirty = true; await save(); }
    job = null;
    report(kind, done, (performance.now() - t0) / 1000, before, trainer, failed);
  }

  function rows(head, body) {
    const fill = (node, list, cell) => {
      node.textContent = '';
      for (const r of list) {
        const tr = document.createElement('tr');
        r.forEach((v, i) => {
          const c = document.createElement(i === 0 ? 'th' : cell);
          c.scope = i === 0 && cell === 'td' ? 'row' : 'col';
          c.textContent = v;
          tr.append(c);
        });
        node.append(tr);
      }
    };
    fill(el('doneHead'), [head], 'th');
    fill(el('doneBody'), body, 'td');
  }

  function report(kind, done, secs, before, trainer, failed) {
    pane('simDone');
    el('doneTable').hidden = false;
    const newBtn = el('doneNew');
    newBtn.hidden = true;
    newBtn.onclick = null;
    if (failed) {
      el('doneTitle').textContent = 'The simulation stopped early';
      rows(['', ''], [['Problem', failed.message]]);
      el('doneNote').textContent = 'Nothing after that point was run.';
    } else if (trainer) {
      const log = trainer.log, n = Math.max(1, Math.min(5, Math.floor(log.length / 2)));
      const mean = (l, k) => (l.length ? l.reduce((s, x) => s + x[k], 0) / l.length : 0);
      const first = log.slice(0, n), last = log.slice(-n);
      el('doneTitle').textContent = `${plural(done, 'game')} in ${plural(Math.max(1, secs), 'second')}`;
      if (log.length) {
        rows(['Per animal, per game', 'First rounds', 'Last rounds'], [
          ['Catches', mean(first, 'kills').toFixed(2), mean(last, 'kills').toFixed(2)],
          ['Meals', mean(first, 'meals').toFixed(2), mean(last, 'meals').toFixed(2)],
          ['Prey surviving', Math.round(100 * mean(first, 'survived')) + '%', Math.round(100 * mean(last, 'survived')) + '%'],
        ]);
        el('doneNote').textContent = 'Both sides improve against each other, so one side\'s numbers can fall while its brains get better.';
        newBtn.hidden = false;
        newBtn.onclick = async () => {
          newBtn.disabled = true;
          const brains = trainer.champions();
          const name = (card.name.replace(/ \(trained( \d+)?\)$/, '').slice(0, 24) + ` (trained ${done})`);
          const rules = Object.assign({}, card.rules);
          await save();
          dlg.close();
          try { await createWorld(name, rules, randomSeed(), brains); } catch (e) { el('saveState').textContent = e.message; }
          newBtn.disabled = false;
        };
      } else {
        el('doneTitle').textContent = 'No rounds finished';
        el('doneTable').hidden = true;
        el('doneNote').textContent = 'Stopped before the first round finished, so there is nothing to keep.';
      }
    } else {
      const a = tally(), d = (k) => num(a[k] - before[k]);
      el('doneTitle').textContent = `${plural(done, 'step')} in ${plural(Math.max(1, secs), 'second')}`;
      rows(['', 'Before', 'Now'], [
        ['Predators', num(before.pred), num(a.pred)],
        ['Prey', num(before.prey), num(a.prey)],
        ['Average generation', before.gen.toFixed(1), a.gen.toFixed(1)],
      ]);
      el('doneNote').textContent = `Along the way: ${d('births')} births, ${d('kills')} catches, ${d('meals')} meals and ${plural(a.ext - before.ext, 'local extinction')}.`;
    }
    drawPanels();
    el('doneTitle').focus();
  }

  window.addEventListener('resize', () => { if (!world) preview(); });
  // For checking things from the browser console.
  window.Sim = { get world() { return world; }, get card() { return card; } };

  showWorlds();
  requestAnimationFrame(frame);
})();
