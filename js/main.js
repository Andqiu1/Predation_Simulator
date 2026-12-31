/*
 * main.js — the two screens (worlds list, one world), saving, and quick simulate.
 */
(function () {
  'use strict';

  const el = (id) => document.getElementById(id);
  const radio = (name) => document.querySelector(`input[name="${name}"]:checked`).value;
  const num = (n) => Math.round(n).toLocaleString();

  const STEPS_A_SECOND = 60;    // at speed 1, whatever the screen's refresh rate
  const FRAME_GAP = 9.5;        // ms: a screen faster than 100 Hz is redrawn every other time
  const PANEL_GAP = 100;        // ms between updates of the figures and charts
  const AUTOSAVE_MS = 20000;
  const CLOUD_MS = 5 * 60000;   // how often a watched world goes to the cloud
  let world = null;   // the open world, or null on the worlds screen
  let card = null;    // its card: { id, name, land, seed, … }
  let job = null;     // a running quick simulation
  let lastSave = 0, lastPush = 0, dirty = false;
  let storing = Promise.resolve(); // the last save given to another thread
  let stale = true;   // something on screen may be out of date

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

  // Sizes on screen, as reported when they change. Asking for them on every frame
  // would make the browser lay the page out again each time.
  const sizes = new WeakMap();
  const watcher = typeof ResizeObserver === 'function' ? new ResizeObserver((list) => {
    for (const e of list) sizes.set(e.target, { w: e.contentRect.width, h: e.contentRect.height });
    stale = true;
  }) : null;
  // Match a canvas's pixels to its size on screen; draws in CSS pixels.
  function fit(canvas) {
    if (watcher && !sizes.has(canvas)) {
      sizes.set(canvas, { w: canvas.clientWidth, h: canvas.clientHeight });
      watcher.observe(canvas);
    }
    const dpr = window.devicePixelRatio || 1;
    const { w, h } = sizes.get(canvas) || { w: canvas.clientWidth, h: canvas.clientHeight };
    const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
    // Hidden just now: keep the picture for when it is shown again.
    if (pw && ph && (canvas.width !== pw || canvas.height !== ph)) { canvas.width = pw; canvas.height = ph; }
    const c = canvas.getContext('2d');
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { c, w, h, dpr };
  }

  // Change a piece of text only if it differs, so the browser has nothing to redo.
  function setText(node, text) { if (node.textContent !== text) node.textContent = text; }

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
    leave();
    document.title = 'Predators and Prey';
    el('worldView').hidden = true;
    el('worldsView').hidden = false;
    notice(message);
    try {
      await loadCards();
    } catch (e) {
      cards = [];
      notice('This browser is blocking storage, so worlds can\'t be saved here. Use Save file to keep one.');
    }
    if (world) return; // one was opened while the list loaded
    pick(cards.find((k) => k.id === from) || cards[0] || null);
    if (Cloud.user) syncNow();
  }

  // Worlds of this browser, plus those of whoever is signed in.
  async function loadCards() {
    const u = Cloud.user;
    cards = (await Store.list()).filter((k) => !k.account || (u && k.account === u.id));
  }
  async function refreshList() {
    await loadCards();
    if (world) return;
    // Don't pull the new-world form out from under someone filling it in.
    if (picked) pick(cards.find((k) => k.id === picked.id) || cards[0] || null); else renderList();
  }

  async function syncNow() {
    el('syncState').textContent = 'Syncing with your account.';
    try {
      const notes = await Sync.run();
      el('syncState').textContent = 'In step with your account.';
      if (notes.length) notice(notes.join(' '));
    } catch (e) {
      el('syncState').textContent = e.message;
    }
    showAccount();
    await refreshList().catch(() => {});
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
        ...(Cloud.enabled ? [['Kept in', !k.account ? 'this browser only' : k.newer ? 'your account, newer copy there' : k.pending ? 'this browser, waiting to sync' : 'your account']] : []),
      ]);
      el('adoptBtn').hidden = !Cloud.user || !!k.account;
      el('shareBtn').hidden = !Cloud.enabled;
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
      if (r.start || r.key === 'thirst') preview(true);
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
    const where = k.account ? ' It will go from your account and every machine you use.' : '';
    if (!confirm(`Delete "${k.name}"?${where} This can't be undone.`)) return;
    try { await Sync.remove(k); } catch (e) { notice(e.message); return; }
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

  // still: only for its looks, so its animals get no brains.
  function build(rules, seed, brains, still) {
    NN.setSeed(hashSeed(seed));
    const w = new World(Object.assign(configFor(rules), { still: !!still }));
    w.begin(brains || null);
    return w;
  }

  // editing: a slider is being dragged or a seed typed, so more changes are likely.
  // If the map takes long to draw, wait for a pause.
  let pending = 0, previewCost = 0;
  function preview(editing) {
    clearTimeout(pending);
    pending = setTimeout(() => {
      if (world) return;
      const t0 = performance.now();
      if (picked) {
        Viz.drawStill(el('preview'), picked.map, picked.map.agents);
      } else {
        const seed = el('seed').value.trim();
        const w = build(draft, seed, null, true);
        Viz.drawStill(el('preview'), w, w.agents);
        el('newName').placeholder = 'World ' + seed;
      }
      previewCost = performance.now() - t0;
    }, editing && previewCost > 40 ? 150 : 0);
  }
  el('rollBtn').onclick = () => { el('seed').value = randomSeed(); preview(); };
  el('seed').oninput = () => preview(true);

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
        const source = await restoreWorld(k);
        brains = source.champions();
        source.dispose();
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

  // A new card, belonging to whoever is signed in.
  function newCard(from) {
    const k = Object.assign({ id: Store.newId(), created: Date.now() }, from);
    if (Cloud.user) Object.assign(k, { account: Cloud.user.id, rev: 0, file: null, pending: true });
    return k;
  }

  async function createWorld(name, rules, seed, brains) {
    const w = build(rules, seed, brains);
    if (brains && w.mode !== 'trained') throw new Error('Those brains don\'t fit this version of the simulator.');
    enter(w, newCard({ name, rules, seed }));
    await save();
  }

  async function restoreWorld(k) {
    if (k.newer) Object.assign(k, await Sync.fetch(k));
    const body = await Store.load(k.id);
    if (!body) throw new Error(`"${k.name}" has no saved data.`);
    k.rules = Rules.legacy(k.rules);
    const w = new World(configFor(k.rules));
    w.restore(body);
    return w;
  }

  async function openWorld(k) {
    try {
      if (k.account) {
        // Another machine may have saved since this list was drawn. Without a
        // connection, carry on with what is here.
        el('syncState').textContent = 'Checking for a newer copy.';
        const notes = await Sync.run().catch((e) => { if (k.newer) throw e; return []; });
        const now = await Store.card(k.id);
        if (!now) throw new Error('It is no longer here.');
        k = now;
        if (notes.length) notice(notes.join(' '));
      }
      const w = await restoreWorld(k);
      delete k.newer;
      enter(w, k);
    } catch (e) { el('syncState').textContent = ''; notice(`Couldn't open "${k.name}". ${e.message}`); }
  }

  // Add a world from a file or link as a new one, so it never replaces anything.
  async function addWorld(blob) {
    const d = await SaveFile.unpack(blob);
    const rules = Rules.clean(d.card.rules);
    const w = new World(configFor(rules));
    const stream = NN.getSeed(), nextId = Agent._next;
    w.restore(d.body);
    const k = newCard({ name: d.card.name, rules, seed: d.card.seed });
    describe(k, w);
    await Store.save(k, w.serialize());
    w.dispose();
    NN.setSeed(stream);
    Agent._next = nextId;
    return k;
  }

  async function importFiles(files) {
    const failed = [];
    let last = null;
    for (const f of files) {
      try { last = await addWorld(f); } catch (e) { failed.push(`${f.name}: ${e.message}`); }
    }
    if (world) return;
    await loadCards();
    if (last) pick(cards.find((k) => k.id === last.id) || null);
    notice(failed.join(' '));
    if (last && Cloud.user) syncNow();
  }
  el('importFile').onchange = (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    importFiles(files);
  };
  document.addEventListener('dragover', (e) => { if (!world && [...e.dataTransfer.types].includes('Files')) e.preventDefault(); });
  document.addEventListener('drop', (e) => {
    if (world || !e.dataTransfer.files.length) return;
    e.preventDefault();
    importFiles([...e.dataTransfer.files]);
  });

  // ===== account ============================================================

  function showAccount() {
    const u = Cloud.user;
    el('account').hidden = !Cloud.enabled;
    el('shareOpenBtn').hidden = !Cloud.enabled;
    el('accountName').textContent = u ? u.email : '';
    el('signInBtn').hidden = !!u;
    el('signOutBtn').hidden = !u;
    if (!u) el('syncState').textContent = '';
  }
  let joining = false;
  function accountMode(join) {
    joining = join;
    el('accountTitle').textContent = join ? 'Create account' : 'Sign in';
    el('accountGo').textContent = join ? 'Create account' : 'Sign in';
    el('accountSwap').textContent = join ? 'I have an account' : 'Create an account';
    el('password').autocomplete = join ? 'new-password' : 'current-password';
    el('passwordHint').hidden = !join;
    el('accountError').textContent = '';
  }
  el('signInBtn').onclick = () => { accountMode(false); el('password').value = ''; el('accountDialog').showModal(); };
  el('accountSwap').onclick = () => accountMode(!joining);
  el('accountCancel').onclick = () => el('accountDialog').close();
  el('accountForm').onsubmit = async (e) => {
    e.preventDefault();
    el('accountGo').disabled = true;
    el('accountError').textContent = '';
    try {
      await Cloud[joining ? 'signUp' : 'signIn'](el('email').value.trim(), el('password').value);
      el('password').value = '';
      el('accountDialog').close();
      showAccount();
      await syncNow();
    } catch (err) { el('accountError').textContent = err.message; }
    el('accountGo').disabled = false;
  };
  el('signOutBtn').onclick = async () => {
    el('signOutBtn').disabled = true;
    const kept = await Sync.signOut().catch(() => 0);
    el('signOutBtn').disabled = false;
    showAccount();
    picked = null;
    await loadCards();
    pick(cards[0] || null);
    if (kept) notice(`${plural(kept, 'world')} had changes that couldn't be sent. They stay in this browser, hidden, until you sign in again.`);
  };
  el('adoptBtn').onclick = async () => {
    el('adoptBtn').disabled = true;
    try { const n = await Sync.adopt(picked.id); if (n) notice(n); } catch (e) { notice(e.message); }
    el('adoptBtn').disabled = false;
    await refreshList();
  };

  // ===== sharing ============================================================

  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }
  // A world as a file, whether it is being watched or just listed.
  async function fileOf(k) {
    if (world && card === k) return SaveFile.pack(k, world.serialize());
    if (k.newer) Object.assign(k, await Sync.fetch(k));
    const body = await Store.load(k.id);
    if (!body) throw new Error(`"${k.name}" has no saved data.`);
    return SaveFile.pack(Object.assign({}, k, { rules: Rules.legacy(k.rules) }), body);
  }
  const say = (text) => { if (world) el('saveState').textContent = text; else notice(text); };
  async function saveFile(k) {
    try { download(await fileOf(k), SaveFile.fileName(k.name)); } catch (e) { say(e.message); }
  }
  el('fileBtn').onclick = () => saveFile(picked);
  el('exportBtn').onclick = () => saveFile(card);

  let sharing = null;
  const linkOf = (code) => location.origin + location.pathname + '#share=' + code;
  async function drawShares() {
    const box = el('shareList');
    box.textContent = '';
    if (!Cloud.user) return;
    for (const s of await Cloud.shares(sharing.id)) {
      const row = document.createElement('li'), when = document.createElement('span');
      const copy = document.createElement('button'), stop = document.createElement('button');
      row.className = 'row';
      when.className = 'grow';
      when.textContent = 'Made ' + ago(Date.parse(s.created));
      copy.type = stop.type = 'button';
      copy.textContent = 'Copy link';
      stop.textContent = 'Stop sharing';
      copy.onclick = () => copyLink(s.code);
      stop.onclick = async () => {
        stop.disabled = true;
        try { await Cloud.unshare(s.code); el('shareNote').textContent = 'That link is off. It can take a minute to stop working.'; await drawShares(); } catch (e) { el('shareNote').textContent = e.message; stop.disabled = false; }
      };
      row.append(when, copy, stop);
      box.append(row);
    }
  }
  async function copyLink(code) {
    el('shareLink').value = linkOf(code);
    el('shareLink').hidden = false;
    el('shareLink').select();
    try { await navigator.clipboard.writeText(linkOf(code)); el('shareNote').textContent = 'Link copied.'; } catch (e) { el('shareNote').textContent = 'Copy the link above.'; }
  }
  function openShare(k) {
    sharing = k;
    el('shareTitle').textContent = 'Share ' + k.name;
    el('shareLink').hidden = true;
    el('shareNote').textContent = Cloud.user ? '' : 'Sign in on the worlds screen to make a link. Save file works without an account.';
    el('shareMake').disabled = !Cloud.user;
    el('shareDialog').showModal();
    drawShares().catch((e) => { el('shareNote').textContent = e.message; });
  }
  el('shareBtn').onclick = () => openShare(picked);
  el('shareOpenBtn').onclick = () => openShare(card);
  el('shareClose').onclick = () => el('shareDialog').close();
  el('shareFile').onclick = () => saveFile(sharing);
  el('shareMake').onclick = async () => {
    el('shareMake').disabled = true;
    el('shareNote').textContent = 'Making the link.';
    try {
      await copyLink(await Cloud.share(sharing.id, sharing.name, await fileOf(sharing)));
      await drawShares();
    } catch (e) { el('shareNote').textContent = e.message; }
    el('shareMake').disabled = false;
  };

  // Arriving by a share link.
  async function openLink() {
    const m = /^#share=([a-z0-9]+)$/.exec(location.hash);
    if (!m) return;
    history.replaceState(null, '', location.pathname + location.search);
    if (!Cloud.enabled) { notice('Share links are not set up on this copy of the game.'); return; }
    if (!confirm('Add the shared world to your worlds?')) return;
    try {
      const k = await addWorld(await Cloud.fetchShared(m[1]));
      await loadCards();
      pick(cards.find((c) => c.id === k.id));
      if (Cloud.user) syncNow();
    } catch (e) { notice(e.message); }
  }
  window.addEventListener('hashchange', () => { if (!world) openLink(); });

  // ===== saving =============================================================

  // Bring a card up to date with its world.
  function describe(k, w) {
    const last = w.history[w.history.length - 1];
    Object.assign(k, {
      saved: Date.now(), steps: w.steps,
      pred: w.countAlive('predator'), prey: w.countAlive('prey'),
      gen: last ? last.gen : 0,
      map: {
        landSeed: w.landSeed,
        rocks: w.rocks.map((r) => ({ x: r.x, y: r.y, radius: r.radius })),
        hazards: w.hazards.map((h) => ({ x: h.x, y: h.y, radius: h.radius })),
        agents: w.agents.filter((a) => a.alive).map((a) => ({ x: Math.round(a.x), y: Math.round(a.y), type: a.type, heading: +a.heading.toFixed(2), sex: w.cfg.sexes ? a.sex : '' })),
        food: w.food.filter((f) => f.active).map((f) => ({ x: Math.round(f.x), y: Math.round(f.y) })),
      },
    });
    if (k.account) k.pending = true;
  }

  // later: let another thread store it, so the picture doesn't stutter. It can take
  // a moment longer, so not when the page may be about to close.
  async function save(later) {
    if (!world) return true;
    lastSave = performance.now();
    dirty = false;
    describe(card, world);
    const mine = card, kept = Object.assign({}, card);
    try {
      if (later) {
        const room = World.shelf(), body = world.serialize(room);
        await (storing = Helpers.run('store', { card: kept, body }, room.blocks));
      } else await Store.save(kept, world.serialize());
      if (card === mine) el('saveState').textContent = 'Saved at ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      return true;
    } catch (e) {
      dirty = true;
      if (card === mine) el('saveState').textContent = 'Not saved: this browser refused. Use Save file to keep it.';
      return false;
    }
  }
  // Save here, then send to the account if there is one.
  async function saveAndSend(later) {
    const ok = await save(later);
    const mine = card;
    if (!ok || !mine || !mine.account || !Cloud.user) return;
    lastPush = performance.now();
    el('saveState').textContent = 'Saving to your account.';
    let text = 'Saved to your account.';
    try { const note = await Sync.push(mine.id); if (note) text = note; } catch (e) { text = e.message; }
    if (card === mine) el('saveState').textContent = text;
  }
  el('saveBtn').onclick = () => saveAndSend();
  document.addEventListener('visibilitychange', () => { if (document.hidden && dirty) saveAndSend(); });
  window.addEventListener('pagehide', () => { if (dirty) save(); });

  // ===== world screen =======================================================

  // Close the open world, giving back its brains' memory.
  function leave() {
    if (world) world.dispose();
    world = card = null;
  }

  function enter(w, k) {
    if (world !== w) leave();
    world = w;
    card = k;
    lastSave = lastPush = performance.now();
    dirty = false;
    state.running = true;
    state.watch = 'predator';
    owed = 0;
    chartDrawn = '';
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
    if (name && name.trim()) { card.name = name.trim().slice(0, 40); syncName(); saveAndSend(); }
  };
  function togglePlay() {
    state.running = !state.running;
    syncPlay();
    if (!state.running) saveAndSend();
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
      setText(d.children[0], k);
      setText(d.children[1], v);
    });
  }

  let chartDrawn = ''; // what the chart shows now
  function drawPanels() {
    const h = world.history, last = h[h.length - 1];
    const c = world.cfg;
    setText(el('clock'), 'Step ' + num(world.steps) +
      (c.dayNight ? (world.darkness() > 0 ? ', night ' : ', day ') + num(Math.floor(world.steps / c.dayLength) + 1) : '') +
      (c.seasons ? ', ' + ['spring', 'summer', 'autumn', 'winter'][Math.floor(((world.steps / c.yearLength + 0.125) % 1) * 4)] : ''));
    setText(el('counts'), `${num(world.countAlive('predator'))} predators, ${num(world.countAlive('prey'))} prey, ${num(world.countFood())} plants`);
    setText(el('mapNote'), [['predator', 'The predators have died out'], ['prey', 'The prey have died out']]
      .filter(([type]) => world.extinct[type] != null).map(([, words]) => words).join('\n'));
    if (el('panel-watch').hidden) return;
    facts(el('worldFacts'), [
      ['Births', num(world.births)], ['Deaths', num(world.deaths)],
      ['Generation', last ? last.gen.toFixed(1) : '0'],
      ['Extinctions', num(world.extinctions.predator + world.extinctions.prey)],
    ]);
    const a = world.selected && world.selected.alive ? world.selected : null;
    setText(el('selTitle'), a ? `${a.type === 'predator' ? 'Fox' : 'Hare'} ${a.id}${world.cfg.sexes ? (a.sex === 'f' ? ', female' : ', male') : ''}` : 'Nobody to follow');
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
    if (f.w) Viz.drawNet(f.c, a, f.w, f.h, f.dpr);
    // The chart only gains a point every so many steps.
    f = fit(el('chart'));
    const shows = [h.length, last && last.t, state.chart, f.w, f.h, f.dpr].join();
    if (f.w && shows !== chartDrawn) {
      Viz.drawChart(f.c, world, f.w, f.h, state.chart);
      chartDrawn = shows;
    }
  }

  // The world steps by the clock, not by the frame, so it runs at the same speed
  // on a 60 Hz screen as on a 144 Hz one. If the computer can't keep up, the world
  // slows down rather than the page: each frame has only so long to simulate.
  let owed = 0, spent = 0, lastFrame = 0, lastPanels = 0, panelGap = PANEL_GAP;
  function frame(t) {
    requestAnimationFrame(frame);
    if (!world || job) return;
    const gap = t - lastFrame;
    if (gap < FRAME_GAP) return;
    lastFrame = t;
    const now = performance.now();
    let moved = false;
    if (state.running && !el('simDialog').open) {
      owed += (state.speed * STEPS_A_SECOND * Math.min(gap, 100)) / 1000;
      // The faster it is asked to go, the more of each frame it gets. Where drawing
      // is slow it gets as long as that takes, or the world would hardly move.
      const budget = Math.max(Math.min(24, 9 + state.speed), Math.min(30, gap - spent));
      while (owed >= 1) {
        world.step();
        owed--;
        moved = true;
        if (performance.now() - now > budget) { owed = 0; break; }
      }
    }
    spent = performance.now() - now;
    if (moved) dirty = true;
    if (moved || stale) { // otherwise nothing has changed since the last drawing
      const touched = stale;
      stale = false;
      follow();
      Viz.drawWorld(mapCanvas, world, state);
      if (touched || now - lastPanels > panelGap) {
        const t0 = performance.now();
        lastPanels = now;
        drawPanels();
        panelGap = Math.max(PANEL_GAP, 12 * (performance.now() - t0)); // never much of its time
      }
    }
    if (dirty && card.account && now - lastPush > CLOUD_MS) saveAndSend(true);
    else if (dirty && now - lastSave > AUTOSAVE_MS) save(true);
  }
  // Anything the person does may change what should be on screen.
  for (const e of ['input', 'change', 'click', 'keydown']) document.addEventListener(e, () => { stale = true; }, true);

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
  const resting = [];
  channel.port1.onmessage = () => { const r = resting.shift(); if (r) r(); };
  const breathe = () => new Promise((r) => { resting.push(r); channel.port2.postMessage(0); });
  const nap = (ms) => new Promise((r) => setTimeout(r, ms));

  function tally() {
    const w = world;
    return { steps: w.steps, pred: w.countAlive('predator'), prey: w.countAlive('prey'), births: w.births, kills: w.totalKills, meals: w.totalForage, ext: w.extinctions.predator + w.extinctions.prey, gen: w.agents.length ? w.agents.reduce((n, a) => n + a.generation, 0) / w.agents.length : 0 };
  }

  async function start(kind, total) {
    const me = (job = { stop: false });
    const t0 = performance.now();
    let done = 0, trainer = null, lastDraw = 0, failed = null, rounds = 0, crew = [], playing = null;
    pane('simRun');
    el('runTitle').textContent = kind === 'ahead' ? `Simulating ${num(total)} steps` : `Playing ${num(total)} training games`;
    el('runBar').value = 0;
    const before = tally();
    const stream = NN.getSeed();
    if (kind === 'games') {
      trainer = new Trainer(world.cfg, world.champions());
      // Whole rounds only: a half-played round can't be judged.
      rounds = Math.max(1, Math.ceil(total / trainer.o.games));
      total = rounds * trainer.o.games;
      el('runTitle').textContent = `Playing ${num(total)} training games`;
    } else world.hidden = true;

    // Share a round's games out among the crew, then score them in order. The
    // outcome doesn't depend on how many helpers there are.
    const rules = Object.assign({}, card.rules);
    const playRound = async () => {
      const results = [];
      let next = 0;
      await Promise.all(crew.map(async (helper) => {
        while (next < trainer.jobs.length && !me.stop) {
          const i = next++;
          results[i] = await helper.ask('game', { rules, job: trainer.jobs[i].job });
          done++;
          await breathe();
        }
      }));
      if (me.stop) return;
      trainer.jobs.forEach((entry, i) => trainer.record(entry, results[i]));
      trainer.breed();
      playing = null;
    };

    try {
      // One core stays free for the page.
      if (trainer) crew = await Helpers.hire(Math.min(trainer.o.games, (navigator.hardwareConcurrency || 2) - 1));
      while ((trainer ? trainer.round < rounds : done < total) && !me.stop) {
        if (trainer) {
          playing = playing || playRound();
          await Promise.race([playing, nap(100)]);
        } else {
          const s0 = performance.now();
          while (done < total && performance.now() - s0 < 30) { world.step(); done++; }
        }
        const now = performance.now();
        if (now - lastDraw > 120) {
          lastDraw = now;
          const rate = done / (now - t0);
          el('runBar').value = done / total;
          const left = Math.ceil((total - done) / rate / 1000);
          el('runText').textContent = `${num(done)} of ${num(total)}${!done ? '' : left < 90 ? `, ${plural(left, 'second')} left` : `, ${plural(Math.round(left / 60), 'minute')} left`}.` +
            (trainer ? '' : ` ${num(world.countAlive('predator'))} predators and ${num(world.countAlive('prey'))} prey alive.`);
          const f = fit(el('runChart'));
          if (trainer) Viz.drawTraining(f.c, trainer.log, trainer.o.games, f.w, f.h);
          else Viz.drawChart(f.c, world, f.w, f.h, 'animals');
          if (!trainer && now - lastSave > AUTOSAVE_MS) save(true);
        }
        await breathe();
      }
    } catch (e) { failed = e; console.error(e); }
    for (const helper of crew) helper.dismiss();
    world.hidden = false;
    if (trainer) NN.setSeed(stream); // training leaves this world untouched
    else { dirty = true; await save(); saveAndSend(); }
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
    stale = true;
    chartDrawn = '';
    drawPanels();
    el('doneTitle').focus();
  }

  // For checking things from the browser console.
  window.Sim = { get world() { return world; }, get card() { return card; } };

  for (const [id, type, sex] of [['key-pm', 'predator', 'm'], ['key-pf', 'predator', 'f'], ['key-hm', 'prey', 'm'], ['key-hf', 'prey', 'f']]) {
    Viz.drawPortrait(el(id), type, sex);
  }

  Sync.hooks.open = () => (world ? card : null);
  Sync.hooks.save = async () => {
    await storing.catch(() => {}); // it was for the world's old place in the list
    if (!(await save())) throw new Error('This browser refused to store the world.');
  };
  Sync.hooks.renamed = syncName;
  // Signing in or out in another tab.
  window.addEventListener('storage', (e) => { if (e.key === 'pnp-account') { showAccount(); if (!world) showWorlds(); } });

  showAccount();
  showWorlds().then(openLink);
  requestAnimationFrame(frame);
})();
