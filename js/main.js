/*
 * main.js — glue: builds the world, runs the animation loop, wires up controls.
 */
(function () {
  'use strict';

  const el = (id) => document.getElementById(id);

  const worldCanvas = el('world');
  const netCanvas = el('net');
  const chartCanvas = el('chart');
  const wctx = worldCanvas.getContext('2d');
  const nctx = netCanvas.getContext('2d');
  const cctx = chartCanvas.getContext('2d');

  const world = new World(CONFIG);

  const FF_STEPS = 2000;   // how far "skip ahead" jumps
  const FRAME_BUDGET = 24; // ms of simulation per frame before we yield

  const state = {
    running: true,
    simSpeed: 6,          // simulation steps per rendered frame
    showSensors: true,
    watch: 'predator',    // 'predator' | 'prey' | 'manual'
    ff: 0,                // fast-forward steps still to burn through
  };

  // Logical (CSS-pixel) sizes of the side panels, set by fitCanvases().
  const view = {
    net: { w: 300, h: 380 },
    chart: { w: 300, h: 170 },
  };

  // Size every canvas backing store to the device pixel ratio so rendering is
  // crisp on hi-DPI screens; all drawing keeps using logical coordinates.
  function fitCanvases() {
    const dpr = window.devicePixelRatio || 1;

    worldCanvas.width = Math.round(CONFIG.width * dpr);
    worldCanvas.height = Math.round(CONFIG.height * dpr);
    wctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const fit = (canvas, ctx, box) => {
      const w = Math.max(140, canvas.clientWidth || 300);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(box.h * dpr);
      canvas.style.height = box.h + 'px';
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      box.w = w;
    };
    fit(netCanvas, nctx, view.net);
    fit(chartCanvas, cctx, view.chart);
  }
  window.addEventListener('resize', fitCanvases);

  // ---- controls -----------------------------------------------------------

  const playBtn = el('playBtn');
  playBtn.addEventListener('click', () => {
    state.running = !state.running;
    playBtn.textContent = state.running ? '⏸ Pause' : '▶ Play';
  });

  // Mode: watch evolution from scratch, or load the pre-trained population.
  el('freshBtn').addEventListener('click', () => {
    world.reset();
    updateMode();
  });

  const hasPretrained = !!(window.PRETRAINED && window.PRETRAINED.predBrains && window.PRETRAINED.preyBrains);
  const trainedBtn = el('trainedBtn');
  if (!hasPretrained) {
    trainedBtn.disabled = true;
    trainedBtn.title = 'pretrained.js not found';
  }
  trainedBtn.addEventListener('click', () => {
    if (world.loadPretrained(window.PRETRAINED)) {
      updateMode();
    } else {
      el('modeInfo').textContent =
        'The bundled brain snapshot was built for a different network — run "node _train.js" to regenerate it.';
    }
  });

  function updateMode() {
    const trained = world.mode === 'trained';
    trainedBtn.classList.toggle('active', trained);
    el('freshBtn').classList.toggle('active', !trained);
    el('modeInfo').textContent = trained
      ? 'Seeded from a pre-trained population — it already hunts and forages, and keeps evolving as animals breed and die.'
      : 'Starting from scratch with random brains. Watch hunting and evasion emerge as the survivors breed.';
  }

  // Fast-forward is chunked across frames (with a live countdown) instead of
  // freezing the page; clicking again cancels it.
  const ffBtn = el('ffBtn');
  ffBtn.addEventListener('click', () => {
    state.ff = state.ff > 0 ? 0 : FF_STEPS;
    updateFfBtn();
  });
  function updateFfBtn() {
    ffBtn.textContent = state.ff > 0 ? '✕ Skipping ' + state.ff.toLocaleString() + '…' : '⏭ Skip ahead';
    ffBtn.classList.toggle('active', state.ff > 0);
  }

  const speed = el('speed');
  speed.addEventListener('input', () => {
    state.simSpeed = parseInt(speed.value, 10);
    el('speedVal').textContent = state.simSpeed + '×';
  });

  el('sensorsChk').addEventListener('change', (e) => {
    state.showSensors = e.target.checked;
  });

  const immChk = el('immChk');
  immChk.checked = world.immigrationOn;
  immChk.addEventListener('change', (e) => {
    world.immigrationOn = e.target.checked;
  });

  const learnChk = el('learnChk');
  learnChk.checked = world.learningOn;
  learnChk.addEventListener('change', (e) => {
    world.learningOn = e.target.checked;
  });

  el('watchPred').addEventListener('click', () => { state.watch = 'predator'; refreshWatchButtons(); });
  el('watchPrey').addEventListener('click', () => { state.watch = 'prey'; refreshWatchButtons(); });

  function refreshWatchButtons() {
    el('watchPred').classList.toggle('active', state.watch === 'predator');
    el('watchPrey').classList.toggle('active', state.watch === 'prey');
  }
  refreshWatchButtons();

  // Click the world to pin a nearby animal and inspect its brain. Clicks on
  // empty ground do nothing — selection needs a target under the cursor.
  worldCanvas.addEventListener('click', (e) => {
    const rect = worldCanvas.getBoundingClientRect();
    const mx = (e.clientX - rect.left) * (CONFIG.width / rect.width);
    const my = (e.clientY - rect.top) * (CONFIG.height / rect.height);
    let best = null, bestD = Infinity;
    for (const a of world.agents) {
      if (!a.alive) continue;
      const dx = a.x - mx, dy = a.y - my;
      const d = dx * dx + dy * dy;
      if (d < bestD) { bestD = d; best = a; }
    }
    if (!best) return;
    const grab = Math.max(26, best.radius + 14);
    if (bestD <= grab * grab) {
      world.selected = best;
      state.watch = 'manual';
      refreshWatchButtons();
    }
  });

  // ---- stats panel --------------------------------------------------------

  function speciesStat(type, count) {
    const at = world.extinct[type];
    return at != null ? `extinct · step ${at.toLocaleString()}` : count.toLocaleString();
  }

  function updateStats() {
    el('timeVal').textContent = world.steps.toLocaleString();
    el('predVal').textContent = speciesStat('predator', world.countAlive('predator'));
    el('preyVal').textContent = speciesStat('prey', world.countAlive('prey'));
    el('foodVal').textContent = world.countFood().toLocaleString();
    el('birthVal').textContent = world.births.toLocaleString();
    el('deathVal').textContent = world.deaths.toLocaleString();

    const sel = world.selected;
    if (sel && sel.alive) {
      const learned = sel.brain.plasticity ? ` · adapted ${sel.brain.plasticity.toFixed(0)}` : '';
      el('selInfo').textContent =
        `${sel.type} #${sel.id} · age ${sel.age.toLocaleString()} · energy ${sel.energy.toFixed(2)} · offspring ${sel.offspring}` +
        (sel.type === 'predator' ? ` · kills ${sel.kills}` : ` · food ${sel.foodEaten}`) +
        learned;
    } else {
      el('selInfo').textContent = '—';
    }
  }

  // ---- main loop ----------------------------------------------------------

  function frame() {
    const t0 = performance.now();
    if (state.ff > 0) {
      // Burn through the skip in frame-sized chunks so the page stays live.
      while (state.ff > 0 && performance.now() - t0 < FRAME_BUDGET) {
        world.step();
        state.ff--;
      }
      updateFfBtn();
    } else if (state.running) {
      for (let i = 0; i < state.simSpeed; i++) {
        world.step();
        if (performance.now() - t0 > FRAME_BUDGET) break; // big worlds: yield early
      }
    }

    // Keep the watched species' current best in view unless the user pinned
    // one. A pinned animal that dies hands the spotlight back to its species.
    if (state.watch !== 'manual') {
      world.selected =
        world.getBestAlive(state.watch) ||
        world.getBestAlive(state.watch === 'predator' ? 'prey' : 'predator');
    } else if (world.selected && !world.selected.alive) {
      const type = world.selected.type;
      state.watch = type;
      world.selected =
        world.getBestAlive(type) ||
        world.getBestAlive(type === 'predator' ? 'prey' : 'predator');
      refreshWatchButtons();
    }

    const now = performance.now() / 1000;
    Viz.drawWorld(wctx, world, state, now);
    Viz.drawNet(nctx, world.selected, view.net.w, view.net.h);
    Viz.drawChart(cctx, world, view.chart.w, view.chart.h);
    updateStats();

    requestAnimationFrame(frame);
  }

  fitCanvases();
  el('speedVal').textContent = state.simSpeed + '×';
  updateFfBtn();
  updateMode();
  requestAnimationFrame(frame);
})();
