/*
 * viz.js — all the drawing (pure rendering; never mutates world state).
 *
 * Three things get rendered:
 *   1. the world — a forest floor at dusk: mossy ground, boulders, bogs,
 *      berry plants, and animated creatures (foxes and voles), plus the
 *      selected agent's vision rays to the exact things it currently senses
 *   2. the selected agent's neural network — nodes glow with their live
 *      activation so you can literally watch which neurons are firing
 *   3. a live population chart — predators, prey and food over the whole run
 *
 * Static terrain (ground, boulders, bog stains) is painted once per world
 * reset into an offscreen canvas and blitted each frame; only living things
 * and water effects are redrawn.
 */
(function (global) {
  'use strict';

  const PRED_COLOR = '#e8674b';
  const PREY_COLOR = '#5bc9a4';
  const FOOD_COLOR = '#a6d96a';
  const OBST_COLOR = '#c9b98a';
  const CHAN = [PRED_COLOR, PREY_COLOR, FOOD_COLOR, OBST_COLOR]; // vision channels 0-3

  // The scalar inputs that follow the vision sectors, in order (see World.sense).
  const SCALAR_LABELS = ['hunger', 'full', 'speed', 'bog', 'threat'];
  const SCALAR_RING = ['#e2953f', '#d9c04a', '#7f9bd6', '#6fae6f', '#e8674b'];

  // "#rrggbb" + alpha -> "rgba(r,g,b,a)". Used for soft translucent glows.
  function withAlpha(hex, a) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
  }

  // Cheap deterministic pseudo-random in [0,1) — stable per seed, so plants
  // and boulder details don't flicker between frames.
  function hash01(n) {
    const s = Math.sin(n) * 43758.5453123;
    return s - Math.floor(s);
  }

  function rr(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  // =====================================================================
  // TERRAIN LAYER (cached offscreen; rebuilt when the world resets)
  // =====================================================================

  let terrainCanvas = null;
  let terrainKey = '';

  function terrainLayer(world) {
    const dpr = global.devicePixelRatio || 1;
    const key = world.terrainVersion + '@' + dpr;
    if (terrainCanvas && terrainKey === key) return terrainCanvas;
    terrainKey = key;
    terrainCanvas = document.createElement('canvas');
    terrainCanvas.width = Math.round(world.w * dpr);
    terrainCanvas.height = Math.round(world.h * dpr);
    const t = terrainCanvas.getContext('2d');
    t.setTransform(dpr, 0, 0, dpr, 0, 0);
    paintTerrain(t, world);
    return terrainCanvas;
  }

  function paintTerrain(t, world) {
    const w = world.w, h = world.h;

    // Dusk forest floor.
    const bg = t.createRadialGradient(w * 0.5, h * 0.42, 60, w * 0.5, h * 0.5, Math.max(w, h) * 0.75);
    bg.addColorStop(0, '#1d2a1c');
    bg.addColorStop(0.6, '#151f14');
    bg.addColorStop(1, '#0e150e');
    t.fillStyle = bg;
    t.fillRect(0, 0, w, h);

    // Moss and leaf-litter patches.
    for (let i = 0; i < 120; i++) {
      const x = Math.random() * w, y = Math.random() * h;
      const r = 10 + Math.random() * 48;
      const g = t.createRadialGradient(x, y, 0, x, y, r);
      const mossy = Math.random() < 0.65;
      g.addColorStop(0, mossy
        ? `rgba(86,124,66,${0.03 + Math.random() * 0.06})`
        : `rgba(118,96,58,${0.03 + Math.random() * 0.045})`);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      t.fillStyle = g;
      t.beginPath(); t.arc(x, y, r, 0, TWO_PI); t.fill();
    }

    // Fine speckle — twigs, grit.
    for (let i = 0; i < 650; i++) {
      t.fillStyle = Math.random() < 0.5 ? 'rgba(190,220,160,0.035)' : 'rgba(0,0,0,0.06)';
      t.fillRect(Math.random() * w, Math.random() * h, 1.2, 1.2);
    }

    // Grass tufts.
    t.lineWidth = 1;
    for (let i = 0; i < 90; i++) {
      const x = Math.random() * w, y = Math.random() * h;
      t.strokeStyle = `rgba(122,156,88,${0.08 + Math.random() * 0.08})`;
      for (let b = 0; b < 3; b++) {
        const a = -0.6 + b * 0.6 + (Math.random() - 0.5) * 0.4;
        const len = 3 + Math.random() * 4;
        t.beginPath();
        t.moveTo(x, y);
        t.quadraticCurveTo(x + a * len * 0.6, y - len * 0.7, x + a * len, y - len);
        t.stroke();
      }
    }

    // Dusk light shafts slanting in through the canopy from the upper-left — a
    // few soft warm beams for depth and mood. Baked into the static layer.
    t.save();
    t.globalCompositeOperation = 'lighter';
    t.translate(w * 0.22, -20);
    t.rotate(0.42);
    for (let i = 0; i < 5; i++) {
      const bx = i * (w * 0.19) - w * 0.15;
      const bw = 26 + (i % 2) * 22;
      const g = t.createLinearGradient(bx, 0, bx + bw, 0);
      g.addColorStop(0, 'rgba(230,210,150,0)');
      g.addColorStop(0.5, `rgba(232,214,150,${0.020 + (i % 2) * 0.014})`);
      g.addColorStop(1, 'rgba(230,210,150,0)');
      t.fillStyle = g;
      t.fillRect(bx, -60, bw, h * 1.9);
    }
    t.restore();

    // Bogs — the murky standing water is static; ripples/bubbles are live.
    for (const hz of world.hazards) {
      let g = t.createRadialGradient(hz.x, hz.y, hz.radius * 0.8, hz.x, hz.y, hz.radius * 1.18);
      g.addColorStop(0, 'rgba(38,52,34,0.5)');   // damp margin around the pool
      g.addColorStop(1, 'rgba(38,52,34,0)');
      t.fillStyle = g;
      t.beginPath(); t.arc(hz.x, hz.y, hz.radius * 1.18, 0, TWO_PI); t.fill();

      g = t.createRadialGradient(hz.x - hz.radius * 0.15, hz.y - hz.radius * 0.15, hz.radius * 0.1, hz.x, hz.y, hz.radius);
      g.addColorStop(0, 'rgba(24,44,40,0.92)');
      g.addColorStop(0.75, 'rgba(18,36,32,0.88)');
      g.addColorStop(1, 'rgba(30,46,36,0.75)');
      t.fillStyle = g;
      t.beginPath(); t.arc(hz.x, hz.y, hz.radius, 0, TWO_PI); t.fill();

      t.strokeStyle = 'rgba(150,190,120,0.14)'; // sickly sheen at the waterline
      t.lineWidth = 1.5;
      t.beginPath(); t.arc(hz.x, hz.y, hz.radius - 1, 0, TWO_PI); t.stroke();

      for (let i = 0; i < 6; i++) { // scum rafts
        const ang = Math.random() * TWO_PI, d = Math.random() * hz.radius * 0.75;
        t.fillStyle = `rgba(112,146,84,${0.05 + Math.random() * 0.07})`;
        t.beginPath();
        t.ellipse(hz.x + Math.cos(ang) * d, hz.y + Math.sin(ang) * d,
          4 + Math.random() * 9, 2 + Math.random() * 4, ang, 0, TWO_PI);
        t.fill();
      }
    }

    // A ring of denser undergrowth around each boulder — the cover prey shelter
    // in. Painted before the boulders so the rocks sit on top of it.
    const coverPad = (world.cfg && world.cfg.coverPad) || 0;
    if (coverPad > 0) {
      for (const rk of world.rocks) {
        const rOut = rk.radius + coverPad;
        const g = t.createRadialGradient(rk.x, rk.y, rk.radius * 0.9, rk.x, rk.y, rOut);
        g.addColorStop(0, 'rgba(96,132,70,0.20)');
        g.addColorStop(1, 'rgba(96,132,70,0)');
        t.fillStyle = g;
        t.beginPath(); t.arc(rk.x, rk.y, rOut, 0, TWO_PI); t.fill();
        for (let k = 0; k < 14; k++) { // little tufts marking the cover edge
          const a = (k / 14) * TWO_PI + hash01(rk.x + k) * 0.4;
          const rad = rk.radius + coverPad * (0.4 + 0.5 * hash01(rk.y + k));
          const gx = rk.x + Math.cos(a) * rad, gy = rk.y + Math.sin(a) * rad;
          t.strokeStyle = `rgba(120,158,86,${0.16 + 0.1 * hash01(k + rk.x)})`;
          t.lineWidth = 1;
          t.beginPath();
          t.moveTo(gx, gy);
          t.lineTo(gx + (hash01(gx) - 0.5) * 4, gy - 3 - hash01(gy) * 3);
          t.stroke();
        }
      }
    }

    for (const rk of world.rocks) drawBoulder(t, rk);

    // Vignette + arena wall.
    const v = t.createRadialGradient(w * 0.5, h * 0.5, Math.min(w, h) * 0.35, w * 0.5, h * 0.5, Math.max(w, h) * 0.72);
    v.addColorStop(0, 'rgba(0,0,0,0)');
    v.addColorStop(1, 'rgba(0,0,0,0.34)');
    t.fillStyle = v;
    t.fillRect(0, 0, w, h);
    t.strokeStyle = 'rgba(196,224,178,0.08)';
    t.lineWidth = 2;
    t.strokeRect(1, 1, w - 2, h - 2);
  }

  // Irregular blob outline through a rock's jittered radius ring. Collision
  // still uses the plain circle; the wobble is small enough not to lie.
  function boulderPath(t, x, y, radius, verts, scale) {
    const s = scale || 1;
    const n = verts.length;
    const px = [], py = [];
    for (let k = 0; k < n; k++) {
      const a = (k / n) * TWO_PI;
      px.push(x + Math.cos(a) * radius * verts[k] * s);
      py.push(y + Math.sin(a) * radius * verts[k] * s);
    }
    t.beginPath();
    t.moveTo((px[0] + px[1]) / 2, (py[0] + py[1]) / 2);
    for (let k = 1; k <= n; k++) {
      const a = k % n, b = (k + 1) % n;
      t.quadraticCurveTo(px[a], py[a], (px[a] + px[b]) / 2, (py[a] + py[b]) / 2);
    }
    t.closePath();
  }

  function drawBoulder(t, rk) {
    // Contact shadow.
    t.save();
    t.shadowColor = 'rgba(0,0,0,0.55)';
    t.shadowBlur = 10;
    t.shadowOffsetY = 4;
    boulderPath(t, rk.x, rk.y, rk.radius, rk.verts);
    t.fillStyle = '#2c2f2e';
    t.fill();
    t.restore();

    // Body, lit from the upper-left.
    const g = t.createRadialGradient(
      rk.x - rk.radius * 0.4, rk.y - rk.radius * 0.45, rk.radius * 0.12,
      rk.x, rk.y, rk.radius * 1.05);
    g.addColorStop(0, '#6e6f66');
    g.addColorStop(0.55, '#4c4e49');
    g.addColorStop(1, '#2b2d2c');
    boulderPath(t, rk.x, rk.y, rk.radius, rk.verts);
    t.fillStyle = g;
    t.fill();
    t.strokeStyle = 'rgba(0,0,0,0.4)';
    t.lineWidth = 1;
    t.stroke();

    // Cracks and moss, clipped inside the boulder.
    t.save();
    boulderPath(t, rk.x, rk.y, rk.radius, rk.verts);
    t.clip();

    t.strokeStyle = 'rgba(0,0,0,0.30)';
    t.lineWidth = 1;
    for (let c = 0; c < 2; c++) {
      const a0 = hash01(rk.x * 3.1 + c * 7.7) * TWO_PI;
      let cx = rk.x + Math.cos(a0) * rk.radius * 0.55;
      let cy = rk.y + Math.sin(a0) * rk.radius * 0.55;
      t.beginPath();
      t.moveTo(cx, cy);
      for (let sgm = 0; sgm < 3; sgm++) {
        cx += (hash01(cx * 1.7 + sgm) * 2 - 1) * rk.radius * 0.35;
        cy += (hash01(cy * 2.3 + sgm) * 2 - 1) * rk.radius * 0.35;
        t.lineTo(cx, cy);
      }
      t.stroke();
    }

    for (let m = 0; m < 3; m++) {
      const a = hash01(rk.y * 5.3 + m * 3.3) * TWO_PI;
      const d = rk.radius * (0.3 + 0.5 * hash01(rk.x + m));
      const mx = rk.x + Math.cos(a) * d;
      const my = rk.y + Math.sin(a) * d - rk.radius * 0.2;
      const mg = t.createRadialGradient(mx, my, 0, mx, my, rk.radius * 0.3);
      mg.addColorStop(0, 'rgba(96,128,66,0.30)');
      mg.addColorStop(1, 'rgba(96,128,66,0)');
      t.fillStyle = mg;
      t.beginPath(); t.arc(mx, my, rk.radius * 0.3, 0, TWO_PI); t.fill();
    }
    t.restore();

    // Faint top-left rim light.
    boulderPath(t, rk.x - rk.radius * 0.08, rk.y - rk.radius * 0.1, rk.radius, rk.verts, 0.85);
    t.strokeStyle = 'rgba(220,230,210,0.09)';
    t.lineWidth = 1.5;
    t.stroke();
  }

  // =====================================================================
  // LIVE WORLD
  // =====================================================================

  function drawWorld(ctx, world, opts, timeSec) {
    ctx.drawImage(terrainLayer(world), 0, 0, world.w, world.h);

    const matureAge = world.cfg.foodMatureAge;
    for (const f of world.food) {
      if (f.active) drawPlant(ctx, f, timeSec, matureAge);
    }
    for (const hz of world.hazards) drawBogLife(ctx, hz, timeSec);
    if (world.fx && world.fx.length) drawFx(ctx, world.fx);
    for (const c of world.corpses) drawCorpse(ctx, c);

    if (opts.showSensors && world.selected && world.selected.alive) {
      drawVision(ctx, world.selected);
    }

    // Prey under predators; the selected animal last so it reads on top. In a
    // crowded clearing the small fry drop their finest details (legs, eye
    // glints) — invisible at this size but costly by the hundred; the pinned
    // animal always keeps full detail.
    const sel = world.selected;
    const full = world.agents.length <= 130;
    for (const a of world.agents) {
      if (a.alive && a.type === 'prey' && a !== sel) drawCreature(ctx, a, false, timeSec, full);
    }
    for (const a of world.agents) {
      if (a.alive && a.type === 'predator' && a !== sel) drawCreature(ctx, a, false, timeSec, full);
    }
    if (sel && sel.alive) {
      drawCreature(ctx, sel, true, timeSec, true);
      drawTag(ctx, world, sel);
    }

    drawMotes(ctx, world, timeSec);
    drawExtinctions(ctx, world);
  }

  // Ambient dusk life: slow-drifting pollen and the odd firefly, floating above
  // the clearing. Purely atmospheric — positions are generated once and drift
  // with the wall clock, so it lives even while the sim is paused.
  let motes = null;
  function drawMotes(ctx, world, timeSec) {
    if (!motes || motes.w !== world.w || motes.h !== world.h) {
      const list = [];
      const n = 46;
      for (let i = 0; i < n; i++) {
        list.push({
          x: hash01(i * 1.7) * world.w,
          y: hash01(i * 3.3 + 1) * world.h,
          r: 0.5 + hash01(i * 5.1) * 1.1,
          spd: 3 + hash01(i * 2.2) * 7,
          drift: 5 + hash01(i * 4.4) * 12,
          phase: hash01(i * 6.6) * TWO_PI,
          fly: hash01(i * 9.9) < 0.22, // a fifth are warm fireflies
        });
      }
      motes = { w: world.w, h: world.h, list };
    }
    for (const m of motes.list) {
      const x = ((m.x + timeSec * m.spd) % (world.w + 40)) - 20;
      const y = m.y + Math.sin(timeSec * 0.5 + m.phase) * m.drift;
      if (m.fly) {
        const tw = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(timeSec * 3 + m.phase));
        ctx.globalAlpha = tw * 0.8;
        ctx.fillStyle = '#e9d27a';
        ctx.beginPath(); ctx.arc(x, y, m.r * 1.5, 0, TWO_PI); ctx.fill();
      } else {
        ctx.globalAlpha = 0.18 + 0.12 * Math.sin(timeSec * 0.9 + m.phase);
        ctx.fillStyle = '#cfe0c0';
        ctx.beginPath(); ctx.arc(x, y, m.r, 0, TWO_PI); ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }

  // Cosmetic event particles: a kill leaves a spray of dark motes and a fading
  // ring; a forage a tiny green sparkle; a bog crossing a pale splash.
  function drawFx(ctx, fx) {
    for (const f of fx) {
      const t = f.ttl / f.max;      // 1 → 0 as it fades
      const age = 1 - t;
      if (f.kind === 'kill') {
        ctx.globalAlpha = t * 0.6;   // expanding shock ring
        ctx.strokeStyle = '#e8674b';
        ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.arc(f.x, f.y, 3 + age * 12, 0, TWO_PI); ctx.stroke();
        ctx.fillStyle = '#7a2418';   // spray
        for (let k = 0; k < 6; k++) {
          const a = (k / 6) * TWO_PI + f.seed * 6.28;
          const d = age * (7 + f.seed * 6);
          ctx.globalAlpha = t * 0.8;
          ctx.beginPath();
          ctx.arc(f.x + Math.cos(a) * d, f.y + Math.sin(a) * d, 1.3 * t + 0.4, 0, TWO_PI);
          ctx.fill();
        }
      } else if (f.kind === 'eat') {
        ctx.globalAlpha = t * 0.85;
        ctx.fillStyle = '#c7ef8f';
        for (let k = 0; k < 3; k++) {
          const a = (k / 3) * TWO_PI + f.seed * 6.28;
          const d = age * 5;
          ctx.beginPath();
          ctx.arc(f.x + Math.cos(a) * d, f.y - age * 3 + Math.sin(a) * d, 0.9 * t + 0.3, 0, TWO_PI);
          ctx.fill();
        }
      } else { // splash
        ctx.globalAlpha = t * 0.5;
        ctx.strokeStyle = '#aecfa6';
        ctx.lineWidth = 0.8;
        ctx.beginPath(); ctx.arc(f.x, f.y, 1.5 + age * 6, 0, TWO_PI); ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  }

  // Food as a small berry plant: a couple of blades with a berry cluster that
  // grows in with age, ripens brighter, and sways in a light breeze. Drawn
  // without save/rotate (there can be a couple hundred on screen) — the gentle
  // sway is applied as a horizontal offset to the tips instead.
  function drawPlant(ctx, f, timeSec, matureAge) {
    const seed = hash01(f.x * 12.9898 + f.y * 78.233);
    const grow = Math.min(1, 0.4 + 0.6 * (f.age / 60));
    const ripe = f.age >= matureAge;
    const s = (2.4 + seed * 1.6) * grow;
    const sway = Math.sin(timeSec * 1.4 + seed * 6.283 + f.x * 0.02) * s * 0.5;
    const x = f.x, y = f.y;
    // Variety: some plants are leafier, some sparser; blade tint varies a little.
    const blades = seed < 0.30 ? 3 : 2;
    const berries = ripe ? (seed < 0.4 ? 2 : seed < 0.8 ? 3 : 4) : 2;
    const tint = 92 + ((seed * 40) | 0);

    // Blades.
    ctx.strokeStyle = `rgba(${tint},${140 + ((seed * 24) | 0)},76,0.8)`;
    ctx.lineWidth = 1.05;
    ctx.beginPath();
    for (let b = 0; b < blades; b++) {
      const off = (b - (blades - 1) / 2);
      const bx = off * 1.2;
      ctx.moveTo(x + bx, y + 1.5);
      ctx.quadraticCurveTo(x + bx + off * s * 0.7 + sway, y - s * 1.05,
        x + bx + off * s * 1.1 + sway, y - s * 1.85);
    }
    ctx.stroke();

    // Berry cluster, brighter when ripe; unripe reads as pale sprouts.
    ctx.fillStyle = ripe ? FOOD_COLOR : '#8bbf63';
    const br = 1.0 + 0.5 * grow + (ripe ? 0.35 : 0);
    ctx.beginPath();
    for (let b = 0; b < berries; b++) {
      const a = (b / berries) * TWO_PI + seed * 6.28;
      const d = berries === 1 ? 0 : s * 0.5;
      ctx.arc(x + Math.cos(a) * d + sway * 0.6, y - s * 1.4 + Math.sin(a) * d * 0.6, br, 0, TWO_PI);
    }
    ctx.fill();
    if (ripe) { // a tiny sheen only on ripe berries
      ctx.fillStyle = 'rgba(235,255,200,0.75)';
      ctx.beginPath(); ctx.arc(x + sway * 0.6, y - s * 1.7, 0.5, 0, TWO_PI); ctx.fill();
    }
  }

  // The living surface of a bog: drifting ripple rings and rising bubbles.
  function drawBogLife(ctx, hz, timeSec) {
    for (let k = 0; k < 2; k++) {
      const ph = (timeSec * 0.10 + k * 0.5 + hz.seed) % 1;
      ctx.strokeStyle = `rgba(168,205,160,${0.10 * (1 - ph)})`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(hz.x, hz.y, hz.radius * (0.2 + 0.75 * ph), 0, TWO_PI);
      ctx.stroke();
    }
    for (let k = 0; k < 3; k++) {
      const cyc = timeSec * 0.45 + k * 1.71 + hz.seed;
      const ph = cyc - Math.floor(cyc);
      const gen = Math.floor(cyc) * 3.17 + k * 11.3 + hz.seed;
      const ang = hash01(gen) * TWO_PI;
      const d = hash01(gen + 1) * hz.radius * 0.7;
      ctx.strokeStyle = `rgba(190,220,180,${0.25 * (1 - ph)})`;
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.arc(hz.x + Math.cos(ang) * d, hz.y + Math.sin(ang) * d - ph * 2, 0.8 + 1.6 * ph, 0, TWO_PI);
      ctx.stroke();
    }
  }

  function drawCorpse(ctx, c) {
    const t = c.ttl / c.max;
    const r = Math.max(2.5, c.radius);
    ctx.save();
    ctx.translate(c.x, c.y);
    ctx.rotate(c.heading);
    ctx.globalAlpha = 0.5 * t;
    ctx.fillStyle = c.type === 'predator' ? '#63514a' : '#57635a';
    ctx.beginPath();
    ctx.ellipse(0, 0, r * (c.eaten ? 0.8 : 1.25), r * 0.55, 0, 0, TWO_PI);
    ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.4)';
    ctx.lineWidth = 0.8;
    ctx.stroke();
    if (c.eaten) { // scattered remains
      ctx.fillStyle = 'rgba(30,25,22,0.7)';
      for (let k = 0; k < 4; k++) {
        ctx.beginPath();
        ctx.arc((hash01(c.x + k) - 0.5) * r * 2.4, (hash01(c.y + k) - 0.5) * r * 1.6, 0.8, 0, TWO_PI);
        ctx.fill();
      }
    }
    ctx.restore();
    ctx.globalAlpha = 1;
  }

  function drawCreature(ctx, a, selected, timeSec, full) {
    if (a.type === 'predator') drawPredator(ctx, a, full);
    else drawPrey(ctx, a, full);
    if (selected) {
      ctx.save();
      ctx.strokeStyle = 'rgba(233,196,106,0.9)';
      ctx.lineWidth = 1.6;
      ctx.setLineDash([5, 4]);
      ctx.lineDashOffset = -timeSec * 14;
      ctx.beginPath();
      ctx.arc(a.x, a.y, a.radius + 8, 0, TWO_PI);
      ctx.stroke();
      ctx.restore();
    }
  }

  // Predator — a fox seen from above: pointed snout, ears, white-tipped
  // swishing tail, trotting legs. Lean when starving; amber eye glints while
  // it's hungry enough to hunt.
  function drawPredator(ctx, a, full) {
    const r = a.radius;
    const hunting = a.energy < a.satiated;
    const starving = a.energy < CONFIG.hungerSlowEnergy;

    ctx.fillStyle = 'rgba(0,0,0,0.30)';
    ctx.beginPath();
    ctx.ellipse(a.x + 1.4, a.y + 2.2, r * 1.6, r * 1.0, a.heading, 0, TWO_PI);
    ctx.fill();

    ctx.save();
    ctx.translate(a.x, a.y);
    ctx.rotate(a.heading);
    // Lean into a run: a little longer and leaner at speed (purely cosmetic).
    const sp = a.speed / a.maxSpeed;
    ctx.scale(1 + sp * 0.13, 1 - sp * 0.05);
    ctx.lineCap = 'round';

    if (full && a.speed > 0.25) { // trotting legs
      ctx.strokeStyle = 'rgba(56,30,22,0.9)';
      ctx.lineWidth = 1.4;
      for (let side = -1; side <= 1; side += 2) {
        for (let i = 0; i < 2; i++) {
          const lx = i === 0 ? r * 0.55 : -r * 0.6;
          const ph = Math.sin(a.gait + i * Math.PI + (side > 0 ? Math.PI * 0.5 : 0));
          ctx.beginPath();
          ctx.moveTo(lx, side * r * 0.45);
          ctx.lineTo(lx + ph * r * 0.4, side * (r * 0.45 + r * 0.5));
          ctx.stroke();
        }
      }
    }

    // Bushy tail with a white tip.
    const wag = Math.sin(a.gait * 0.5) * r * 0.45;
    ctx.strokeStyle = 'hsl(14, 52%, 34%)';
    ctx.lineWidth = r * 0.62;
    ctx.beginPath();
    ctx.moveTo(-r * 1.0, 0);
    ctx.quadraticCurveTo(-r * 1.7, wag * 0.6, -r * 2.1, wag);
    ctx.stroke();
    ctx.strokeStyle = '#e3dcc9';
    ctx.lineWidth = r * 0.4;
    ctx.beginPath();
    ctx.moveTo(-r * 2.05, wag * 0.95);
    ctx.lineTo(-r * 2.4, wag * 1.2);
    ctx.stroke();

    // Body: nose → cheeks → flanks → rump. Solid fill (fast) with a painted-on
    // highlight instead of a per-frame gradient.
    ctx.fillStyle = starving ? 'hsl(13, 38%, 38%)' : 'hsl(13, 57%, 42%)';
    ctx.beginPath();
    ctx.moveTo(r * 1.75, 0);
    ctx.quadraticCurveTo(r * 0.9, r * 0.62, r * 0.15, r * 0.72);
    ctx.quadraticCurveTo(-r * 0.7, r * 0.80, -r * 1.15, r * 0.35);
    ctx.quadraticCurveTo(-r * 1.4, 0, -r * 1.15, -r * 0.35);
    ctx.quadraticCurveTo(-r * 0.7, -r * 0.80, r * 0.15, -r * 0.72);
    ctx.quadraticCurveTo(r * 0.9, -r * 0.62, r * 1.75, 0);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = 'rgba(25,12,8,0.55)';
    ctx.lineWidth = 0.8;
    ctx.stroke();

    // Back highlight (upper-left light) + lighter muzzle and chest.
    ctx.fillStyle = starving ? 'hsla(18,42%,50%,0.34)' : 'hsla(20,62%,55%,0.38)';
    ctx.beginPath();
    ctx.ellipse(r * 0.2, -r * 0.28, r * 0.7, r * 0.3, 0, 0, TWO_PI);
    ctx.fill();
    ctx.fillStyle = 'rgba(238,222,196,0.26)';
    ctx.beginPath();
    ctx.ellipse(r * 1.05, 0, r * 0.55, r * 0.34, 0, 0, TWO_PI);
    ctx.fill();

    // Lineage saddle along the spine — inherited hue, so families are visible.
    ctx.strokeStyle = `hsla(${a.hue | 0}, 55%, 58%, 0.75)`;
    ctx.lineWidth = r * 0.30;
    ctx.beginPath();
    ctx.moveTo(-r * 0.85, 0);
    ctx.quadraticCurveTo(-r * 0.1, -r * 0.12, r * 0.45, 0);
    ctx.stroke();

    // Ears (both outer triangles in one path).
    ctx.fillStyle = 'hsl(11, 50%, 30%)';
    ctx.beginPath();
    for (let side = -1; side <= 1; side += 2) {
      ctx.moveTo(r * 0.30, side * r * 0.30);
      ctx.lineTo(r * 0.62, side * r * 0.95);
      ctx.lineTo(r * 0.78, side * r * 0.34);
    }
    ctx.fill();
    if (full) { // inner ears
      ctx.fillStyle = 'rgba(30,14,10,0.65)';
      ctx.beginPath();
      for (let side = -1; side <= 1; side += 2) {
        ctx.moveTo(r * 0.42, side * r * 0.40);
        ctx.lineTo(r * 0.60, side * r * 0.78);
        ctx.lineTo(r * 0.68, side * r * 0.40);
      }
      ctx.fill();
    }

    // Eyes (both in one path) with an amber glint while hunting; nose tip.
    ctx.fillStyle = '#170f0a';
    ctx.beginPath();
    ctx.arc(r * 1.02, -r * 0.30, Math.max(0.9, r * 0.15), 0, TWO_PI);
    ctx.arc(r * 1.02, r * 0.30, Math.max(0.9, r * 0.15), 0, TWO_PI);
    ctx.arc(r * 1.72, 0, Math.max(0.8, r * 0.14), 0, TWO_PI);
    ctx.fill();
    if (full && hunting) {
      ctx.fillStyle = 'rgba(255,190,90,0.95)';
      ctx.beginPath();
      ctx.arc(r * 1.06, -r * 0.27, Math.max(0.4, r * 0.06), 0, TWO_PI);
      ctx.arc(r * 1.06, r * 0.27, Math.max(0.4, r * 0.06), 0, TWO_PI);
      ctx.fill();
    }

    ctx.restore();
  }

  // Prey — a vole: round body, little ears, thin tail, scurrying legs.
  function drawPrey(ctx, a, full) {
    const r = a.radius;
    const starving = a.energy < CONFIG.hungerSlowEnergy;

    ctx.fillStyle = 'rgba(0,0,0,0.28)';
    ctx.beginPath();
    ctx.ellipse(a.x + 1.1, a.y + 1.8, r * 1.3, r * 0.95, a.heading, 0, TWO_PI);
    ctx.fill();

    ctx.save();
    ctx.translate(a.x, a.y);
    ctx.rotate(a.heading);
    const sp = a.speed / a.maxSpeed;
    ctx.scale(1 + sp * 0.13, 1 - sp * 0.05); // lean into a scurry
    ctx.lineCap = 'round';

    if (full && a.speed > 0.2) { // scurrying legs (all six in one path)
      ctx.strokeStyle = 'rgba(24,36,28,0.85)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let side = -1; side <= 1; side += 2) {
        for (let i = 0; i < 3; i++) {
          const lx = (i - 1) * r * 0.55;
          const ph = Math.sin(a.gait * 1.15 + i * 2.1 + (side > 0 ? Math.PI : 0));
          ctx.moveTo(lx, side * r * 0.55);
          ctx.lineTo(lx + ph * r * 0.32, side * r * 0.95);
        }
      }
      ctx.stroke();
    }

    // Thin tail.
    const wag = Math.sin(a.gait * 0.6) * r * 0.25;
    ctx.strokeStyle = 'rgba(146,124,116,0.85)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(-r * 1.05, 0);
    ctx.quadraticCurveTo(-r * 1.5, wag, -r * 1.9, wag * 1.7);
    ctx.stroke();

    // Body — solid fill with a painted highlight (no per-frame gradient).
    ctx.fillStyle = starving ? 'hsl(162, 19%, 39%)' : 'hsl(162, 28%, 43%)';
    ctx.beginPath();
    ctx.ellipse(0, 0, r * 1.18, r * 0.88, 0, 0, TWO_PI);
    ctx.fill();
    ctx.strokeStyle = 'rgba(12,22,16,0.5)';
    ctx.lineWidth = 0.7;
    ctx.stroke();
    ctx.fillStyle = starving ? 'hsla(158,22%,52%,0.32)' : 'hsla(158,30%,57%,0.38)';
    ctx.beginPath();
    ctx.ellipse(r * 0.05, -r * 0.28, r * 0.7, r * 0.34, 0, 0, TWO_PI);
    ctx.fill();

    // Ears (both) then head, in as few fills as possible.
    ctx.fillStyle = 'hsl(163, 24%, 36%)';
    ctx.beginPath();
    ctx.arc(r * 0.72, -r * 0.44, r * 0.22, 0, TWO_PI);
    ctx.arc(r * 0.72, r * 0.44, r * 0.22, 0, TWO_PI);
    ctx.fill();
    ctx.fillStyle = 'hsl(161, 26%, 47%)';
    ctx.beginPath();
    ctx.arc(r * 0.95, 0, r * 0.5, 0, TWO_PI);
    ctx.fill();
    if (full) { // inner ears
      ctx.fillStyle = 'rgba(220,180,180,0.4)';
      ctx.beginPath();
      ctx.arc(r * 0.72, -r * 0.44, r * 0.10, 0, TWO_PI);
      ctx.arc(r * 0.72, r * 0.44, r * 0.10, 0, TWO_PI);
      ctx.fill();
    }

    // Lineage stripe along the back.
    ctx.strokeStyle = `hsla(${a.hue | 0}, 50%, 62%, 0.8)`;
    ctx.lineWidth = r * 0.26;
    ctx.beginPath();
    ctx.moveTo(-r * 0.75, 0);
    ctx.quadraticCurveTo(0, -r * 0.14, r * 0.45, 0);
    ctx.stroke();

    // Eyes (both) + nose in one fill.
    ctx.fillStyle = '#0d120e';
    ctx.beginPath();
    ctx.arc(r * 1.1, -r * 0.22, Math.max(0.8, r * 0.13), 0, TWO_PI);
    ctx.arc(r * 1.1, r * 0.22, Math.max(0.8, r * 0.13), 0, TWO_PI);
    ctx.arc(r * 1.42, 0, Math.max(0.6, r * 0.1), 0, TWO_PI);
    ctx.fill();

    ctx.restore();
  }

  function drawTag(ctx, world, a) {
    const label = `${a.type} #${a.id}`;
    ctx.font = '11px system-ui, sans-serif';
    const tw = ctx.measureText(label).width;
    const bw = Math.max(tw, 44) + 12, bh = 24;
    let x = a.x - bw / 2;
    x = Math.max(4, Math.min(world.w - bw - 4, x));
    let y = a.y - a.radius - bh - 10;
    if (y < 4) y = a.y + a.radius + 10; // flip below near the top edge

    rr(ctx, x, y, bw, bh, 5);
    ctx.fillStyle = 'rgba(10,14,10,0.85)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(233,196,106,0.4)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = '#e9c46a';
    ctx.fillText(label, x + 6, y + 11);

    // Energy bar — how full the belly is, out of a satiated one.
    const frac = Math.max(0, Math.min(1, a.energy / a.satiated));
    ctx.fillStyle = 'rgba(255,255,255,0.14)';
    ctx.fillRect(x + 6, y + 16, bw - 12, 3);
    ctx.fillStyle = `hsl(${(10 + 115 * frac) | 0}, 70%, 55%)`;
    ctx.fillRect(x + 6, y + 16, (bw - 12) * frac, 3);
  }

  // The selected agent's field of view: a faint cone with sector dividers, plus
  // a colored ray to the strongest thing it senses in each sector/channel.
  function drawVision(ctx, a) {
    const s = a.sensors;
    if (!s) return;

    ctx.save();
    ctx.translate(a.x, a.y);
    ctx.rotate(a.heading);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, s.range, -s.half, s.half);
    ctx.closePath();
    ctx.fillStyle = 'rgba(255,255,255,0.035)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    for (let k = 0; k <= s.sectors; k++) {
      const ang = -s.half + k * s.sectorW;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(Math.cos(ang) * s.range, Math.sin(ang) * s.range);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(0, 0, s.range, -s.half, s.half);
    ctx.stroke();
    ctx.restore();

    for (let idx = 0; idx < s.hits.length; idx++) {
      const hit = s.hits[idx];
      if (!hit) continue;
      const c = idx % s.chans;
      const inten = s.vals[idx];
      const dim = c === 3 ? 0.55 : 1; // obstacle rays kept quieter
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(hit.x, hit.y);
      ctx.strokeStyle = CHAN[c];
      ctx.globalAlpha = (0.30 + 0.6 * inten) * dim;
      ctx.lineWidth = 1 + 2 * inten;
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.arc(hit.x, hit.y, c === 3 ? 2.4 : 3.5, 0, TWO_PI);
      ctx.fillStyle = CHAN[c];
      ctx.globalAlpha = dim;
      ctx.fill();
      ctx.globalAlpha = 1;
    }
  }

  function drawExtinctions(ctx, world) {
    const msgs = [];
    if (world.extinct.predator != null) {
      msgs.push({ text: 'Predators died out · step ' + world.extinct.predator.toLocaleString(), color: PRED_COLOR });
    }
    if (world.extinct.prey != null) {
      msgs.push({ text: 'Prey died out · step ' + world.extinct.prey.toLocaleString(), color: PREY_COLOR });
    }
    let y = 12;
    ctx.font = '12px system-ui, sans-serif';
    for (const m of msgs) {
      const tw = ctx.measureText(m.text).width;
      const bw = tw + 34, bh = 24;
      const x = (world.w - bw) / 2;
      rr(ctx, x, y, bw, bh, 12);
      ctx.fillStyle = 'rgba(8,12,9,0.85)';
      ctx.fill();
      ctx.strokeStyle = m.color;
      ctx.globalAlpha = 0.6;
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillStyle = m.color;
      ctx.fillText('☠', x + 10, y + 16);
      ctx.fillStyle = '#dce4d6';
      ctx.fillText(m.text, x + 24, y + 16);
      y += bh + 8;
    }
  }

  // =====================================================================
  // NEURAL NETWORK  (live activations = "which neurons are firing")
  // =====================================================================

  // Map an activation to a fill colour: 0 = dark, +1 = warm yellow (excited),
  // -1 = cool blue (inhibited).
  function actColor(a) {
    const mix = (t, r0, g0, b0, r1, g1, b1) =>
      `rgb(${(r0 + (r1 - r0) * t) | 0},${(g0 + (g1 - g0) * t) | 0},${(b0 + (b1 - b0) * t) | 0})`;
    if (a >= 0) return mix(Math.min(1, a), 26, 32, 26, 255, 224, 74);
    return mix(Math.min(1, -a), 26, 32, 26, 74, 150, 255);
  }

  function evenPositions(n, H, padY, x) {
    const pos = [];
    const gap = (H - padY * 2) / Math.max(1, n - 1);
    for (let i = 0; i < n; i++) pos.push({ x, y: n === 1 ? H / 2 : padY + i * gap });
    return pos;
  }

  // Input nodes are grouped: one cluster of channels per vision sector (with a
  // small gap between sectors), then the scalar body/danger senses at the bottom.
  function inputPositions(n, H, padY, x, chans) {
    const visionCount = n - SCALAR_LABELS.length;
    let cursor = 0;
    const raw = [];
    for (let i = 0; i < n; i++) {
      if (i > 0) {
        if (i === visionCount) cursor += 1.3;                    // gap before the scalar senses
        else if (i < visionCount && i % chans === 0) cursor += 0.7; // gap between sectors
      }
      raw.push(cursor);
      cursor += 1;
    }
    const span = raw[n - 1] || 1;
    return raw.map((r) => ({ x, y: padY + (r / span) * (H - padY * 2) }));
  }

  function drawNet(ctx, agent, W, H) {
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0d130e';
    ctx.fillRect(0, 0, W, H);

    if (!agent) {
      ctx.fillStyle = '#66755f';
      ctx.font = '13px system-ui, sans-serif';
      ctx.fillText('Click an animal to inspect its brain', 16, H / 2);
      return;
    }

    const brain = agent.brain;
    const acts = brain.activations;
    const nLayers = acts.length;
    const chans = CONFIG.visionChannels;
    const leftPad = 46, rightPad = 82, padY = 14;
    const colGap = (W - leftPad - rightPad) / (nLayers - 1);

    const pos = acts.map((layer, li) => {
      const x = leftPad + li * colGap;
      return li === 0
        ? inputPositions(layer.length, H, padY, x, chans)
        : evenPositions(layer.length, H, padY, x);
    });

    // ---- edges: alpha scales with weight AND with the firing of the source
    // node, so active signal pathways light up ----
    for (let l = 0; l < brain.weights.length; l++) {
      const w = brain.weights[l];
      const src = acts[l];
      for (let o = 0; o < w.length; o++) {
        const row = w[o];
        for (let i = 0; i < row.length; i++) {
          const wt = row[i];
          const mag = Math.min(1, Math.abs(wt) / 2.5);
          if (mag < 0.05) continue;
          const active = 0.12 + 0.88 * Math.min(1, Math.abs(src[i]));
          const alpha = mag * active * 0.9;
          ctx.beginPath();
          ctx.moveTo(pos[l][i].x, pos[l][i].y);
          ctx.lineTo(pos[l + 1][o].x, pos[l + 1][o].y);
          ctx.strokeStyle = wt >= 0
            ? `rgba(90,170,255,${alpha})`
            : `rgba(255,110,110,${alpha})`;
          ctx.lineWidth = 0.5 + mag * 1.7;
          ctx.stroke();
        }
      }
    }

    // ---- nodes ----
    const visionCount = acts[0].length - SCALAR_LABELS.length; // sectors * channels
    ctx.font = '10px system-ui, sans-serif';
    ctx.textBaseline = 'middle';

    for (let l = 0; l < nLayers; l++) {
      const layer = acts[l];
      for (let i = 0; i < layer.length; i++) {
        const p = pos[l][i];
        const a = layer[i];
        const col = actColor(a);
        const mag = Math.min(1, Math.abs(a));

        // Cheap halo for firing nodes instead of per-node shadowBlur.
        if (mag > 0.15) {
          ctx.globalAlpha = 0.28 * mag;
          ctx.fillStyle = col;
          ctx.beginPath();
          ctx.arc(p.x, p.y, 4.5 + mag * 6, 0, TWO_PI);
          ctx.fill();
          ctx.globalAlpha = 1;
        }
        ctx.beginPath();
        ctx.arc(p.x, p.y, 4.5, 0, TWO_PI);
        ctx.fillStyle = col;
        ctx.fill();

        // ring: input channel colours make the vision structure readable
        let ring = 'rgba(255,255,255,0.28)';
        if (l === 0) {
          ring = i < visionCount
            ? CHAN[i % chans]
            : (SCALAR_RING[i - visionCount] || 'rgba(255,255,255,0.5)');
        }
        ctx.strokeStyle = ring;
        ctx.lineWidth = l === 0 ? 1.8 : 1;
        ctx.stroke();
      }
    }

    // ---- input labels ----
    ctx.fillStyle = '#8c9c88';
    ctx.textAlign = 'right';
    const sectors = visionCount / chans;
    for (let s = 0; s < sectors; s++) {
      const y = (pos[0][s * chans + 1].y + pos[0][s * chans + 2].y) / 2;
      ctx.fillText('sec ' + (s + 1), pos[0][0].x - 12, y);
    }
    for (let k = 0; k < SCALAR_LABELS.length; k++) {
      const idx = visionCount + k;
      if (idx >= pos[0].length) break;
      ctx.fillStyle = SCALAR_RING[k];
      ctx.fillText(SCALAR_LABELS[k], pos[0][idx].x - 12, pos[0][idx].y);
    }

    // ---- output labels with live values ----
    const out = acts[nLayers - 1];
    const outPos = pos[nLayers - 1];
    ctx.textAlign = 'left';
    ctx.fillStyle = '#cdd8c6';
    const steer = out[0];
    const throttle = (out[1] + 1) / 2;
    const steerTxt = steer < -0.05 ? '◄ ' : steer > 0.05 ? '► ' : '• ';
    ctx.fillText(steerTxt + 'steer ' + steer.toFixed(2), outPos[0].x + 11, outPos[0].y);
    ctx.fillText('speed ' + throttle.toFixed(2), outPos[1].x + 11, outPos[1].y);

    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }

  // =====================================================================
  // POPULATION CHART  (predators / prey / food over the whole run)
  // =====================================================================

  function drawChart(ctx, world, W, H) {
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0d130e';
    ctx.fillRect(0, 0, W, H);
    ctx.font = '10px system-ui, sans-serif';

    const history = world.history;
    if (history.length < 2) {
      ctx.fillStyle = '#66755f';
      ctx.font = '13px system-ui, sans-serif';
      ctx.fillText('Population history builds as the world runs…', 12, H / 2);
      return;
    }

    let maxV = 10;
    for (const s of history) maxV = Math.max(maxV, s.prey, s.pred, s.food);
    const padL = 8, padR = 8, padT = 8, padB = 15;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const n = history.length;
    const X = (i) => padL + (i / (n - 1)) * plotW;
    const Y = (v) => padT + plotH - (v / maxV) * plotH;

    ctx.strokeStyle = 'rgba(190,220,180,0.07)';
    ctx.lineWidth = 1;
    for (const fr of [0.5, 1]) {
      const y = Y(maxV * fr);
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
    }

    const area = (key, color, alpha) => {
      ctx.beginPath();
      ctx.moveTo(X(0), Y(history[0][key]));
      for (let i = 1; i < n; i++) ctx.lineTo(X(i), Y(history[i][key]));
      ctx.lineTo(X(n - 1), padT + plotH);
      ctx.lineTo(X(0), padT + plotH);
      ctx.closePath();
      ctx.fillStyle = withAlpha(color, alpha);
      ctx.fill();
    };
    const line = (key, color, width, alpha) => {
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const x = X(i), y = Y(history[i][key]);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = color;
      ctx.globalAlpha = alpha;
      ctx.lineWidth = width;
      ctx.stroke();
      ctx.globalAlpha = 1;
    };

    area('prey', PREY_COLOR, 0.08);
    area('pred', PRED_COLOR, 0.08);
    line('food', FOOD_COLOR, 1.1, 0.5); // faint — food is the backdrop resource
    line('prey', PREY_COLOR, 1.7, 1);
    line('pred', PRED_COLOR, 1.7, 1);

    // Extinction markers.
    const t0 = history[0].t, t1 = history[n - 1].t;
    for (const [type, color] of [['predator', PRED_COLOR], ['prey', PREY_COLOR]]) {
      const t = world.extinct[type];
      if (t == null || t < t0 || t > t1) continue;
      const x = padL + ((t - t0) / Math.max(1, t1 - t0)) * plotW;
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = withAlpha(color, 0.6);
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + plotH); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = color;
      ctx.fillText('☠', x - 3, padT + 9);
    }

    // Scale, time axis, and live read-out.
    ctx.fillStyle = '#8c9c88';
    ctx.fillText(String(maxV), padL + 2, padT + 8);
    ctx.fillText('step ' + t0.toLocaleString(), padL, H - 4);
    ctx.textAlign = 'right';
    ctx.fillText('step ' + t1.toLocaleString(), W - padR, H - 4);
    const last = history[n - 1];
    ctx.fillStyle = PRED_COLOR;
    ctx.fillText(last.pred + ' pred', W - padR, padT + 8);
    ctx.fillStyle = PREY_COLOR;
    ctx.fillText(last.prey + ' prey', W - padR, padT + 18);
    ctx.fillStyle = FOOD_COLOR;
    ctx.fillText(last.food + ' food', W - padR, padT + 28);
    ctx.textAlign = 'left';
  }

  global.Viz = { drawWorld, drawNet, drawChart };
})(window);
