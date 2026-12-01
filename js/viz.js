/*
 * viz.js — all the drawing. Never changes the world.
 *
 * The map is pixel art made on the fly. Land is painted at one pixel per
 * PIX world units from the same height, soil, rock and marsh the simulation
 * uses: shaded by slope, then dithered down to a small palette. Animals are
 * sprites, drawn part by part on the same grid for every direction and stride.
 * Every colour comes from a role token in css/tokens.css.
 */
(function (global) {
  'use strict';

  const PIX = 1.5; // world units per art pixel

  let T = null;
  function theme() {
    if (T) return T;
    const css = getComputedStyle(document.documentElement);
    const v = (n) => css.getPropertyValue('--' + n).trim();
    const rgb = (n) => { const h = parseInt(v(n).slice(1), 16); return [(h >> 16) & 255, (h >> 8) & 255, h & 255]; };
    T = {
      // Dry to lush; the dither picks between neighbours.
      ground: ['dry-1', 'dry-2', 'grass-1', 'grass-2', 'lush-1', 'lush-2', 'shade'].map((n) => rgb('map-' + n)),
      water: ['water-1', 'water-2', 'water-3'].map((n) => rgb('map-' + n)),
      rock: ['rock-1', 'rock-2', 'rock-3', 'rock-4'].map((n) => rgb('map-' + n)),
      earth: rgb('map-earth'), reed: rgb('map-reed'), shade: rgb('map-shade'),
      predator: rgb('map-predator'), predatorDark: rgb('map-predator-dark'), predatorPale: rgb('map-predator-pale'),
      prey: rgb('map-prey'), preyDark: rgb('map-prey-dark'), preyPale: rgb('map-prey-pale'),
      // Coats: females light, males dark with a stripe, so the sexes differ in
      // lightness as well as hue.
      coats: {
        predatorf: ['vixen', 'predator'], predatorm: ['dogfox', 'predator'], preyf: ['doe', 'prey'], preym: ['buck', 'prey'],
      },
      outline: rgb('map-outline'), leaf: rgb('map-leaf'), leafLight: rgb('map-leaf-light'), berry: rgb('map-berry'),
      track: v('map-track'), night: v('map-night'), winter: v('map-winter'), ink: v('map-outline'), splash: v('map-water-1'), blood: v('map-berry'),
      cPred: v('chart-predator'), cPrey: v('chart-prey'), cPlant: v('chart-plant'),
      grid: v('chart-grid'), label: v('chart-text'), text: v('text'),
      excite: v('brain-excite'), inhibit: v('brain-inhibit'), rest: v('brain-rest'), link: v('brain-edge'),
      font: v('font'),
    };
    for (const k of Object.keys(T.coats)) {
      const [name, as] = T.coats[k];
      T.coats[k] = { [as]: rgb('map-' + name), [as + 'Dark']: rgb('map-' + name + '-dark'), [as + 'Pale']: rgb('map-' + name + '-pale') };
    }
    T.chan = [T.cPred, T.cPrey, T.cPlant, v('brain-terrain')];
    return T;
  }
  const font = (px, strong) => `${strong ? '700 ' : ''}${px}px ${theme().font}`;
  const blank = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };

  // ---- land ----------------------------------------------------------------

  const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16 - 0.5);

  function paintLand(land, W, H) {
    const t = theme(), N = Terrain.noise, seed = land.landSeed | 0;
    const w = Math.round(W / PIX), h = Math.round(H / PIX);
    const cv = blank(w, h), c = cv.getContext('2d');
    const im = c.createImageData(w, h), d = im.data;
    // Distance from each circle group, worked out once per pixel block.
    const dist = (list, x, y) => {
      let m = 1e9;
      for (const k of list) { const v = Math.hypot(k.x - x, k.y - y) - k.radius; if (v < m) m = v; }
      return m;
    };
    const heights = new Float32Array((w + 2) * (h + 2));
    for (let j = 0; j < h + 2; j++) for (let i = 0; i < w + 2; i++) heights[j * (w + 2) + i] = Terrain.height(i * PIX, j * PIX, seed);
    const soilLand = { seed, hazards: land.hazards };
    const sc = 6, sw = Math.ceil(w / sc) + 2, soil = [];
    for (let j = 0; j <= h / sc + 1; j++) for (let i = 0; i < sw; i++) soil.push(Terrain.fertility(soilLand, i * sc * PIX, j * sc * PIX));
    // Bend the coordinates first, so patches don't show the noise's own grid.
    const scrape = (x, y) => {
      const u = x + 34 * (N(x / 37, y / 37, seed + 18) - 0.5), q = y + 34 * (N(x / 37 + 50, y / 37, seed + 19) - 0.5);
      return 0.6 * N((u + q * 0.4) / 41, (q - u * 0.3) / 23, seed + 17) + 0.4 * N(u / 13 + q / 19, q / 12, seed + 20);
    };
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const x = i * PIX, y = j * PIX;
        const hk = heights[j * (w + 2) + i];
        const light = (heights[j * (w + 2) + i + 1] - hk) * 1 + (heights[(j + 1) * (w + 2) + i] - hk) * 1.4;
        const grain = N(x / 5, y / 5, seed + 11) - 0.5, rag = N(x / 13, y / 13, seed + 12) - 0.5;
        const speck = N(i * 0.97, j * 0.97, seed + 13);
        const dither = BAYER[(j & 3) * 4 + (i & 3)];
        const rk = dist(land.rocks, x, y) + rag * 5 + grain * 3;
        const wt = dist(land.hazards, x, y) + rag * 9;
        let col;
        if (rk < 0) {
          // Rock: facets lit from the top left, cracked, darker at the foot.
          const facet = N(x / 11 + y / 17, y / 9 - x / 21, seed + 14);
          const nx = dist(land.rocks, x + 4, y + 5) - dist(land.rocks, x - 4, y - 5);
          let v = 1.5 + nx * 0.14 + (facet - 0.5) * 3 + dither * 0.8;
          if (Math.abs(facet - 0.5) < 0.022) v = 3;
          if (rk > -2.2) v = Math.max(v, 2.6);
          col = t.rock[v < 0.5 ? 0 : v < 1.5 ? 1 : v < 2.5 ? 2 : 3];
        } else if (wt < 0 && rk > 1) {
          // Marsh: open water in the middle, tussocks and reeds at the edges.
          const bank = -wt;
          const tussock = N(x / 8, y / 6, seed + 15);
          if (bank < 2.2) col = t.earth;
          else if (tussock > 0.63 + bank * 0.004) col = speck > 0.62 ? t.reed : dither > 0 ? t.ground[4] : t.ground[5];
          else {
            const v = bank / 13 + dither * 0.9 + (N(x / 30, y / 4, seed + 16) - 0.5) * 1.8;
            col = t.water[v < 0.6 ? 0 : v < 1.7 ? 1 : 2];
          }
        } else {
          const a = (i / sc) | 0, b = (j / sc) | 0, fx = i / sc - a, fy = j / sc - b, k = b * sw + a;
          const rich = (soil[k] * (1 - fx) + soil[k + 1] * fx) * (1 - fy) + (soil[k + sw] * (1 - fx) + soil[k + sw + 1] * fx) * fy;
          let v = 0.5 + rich * 4.1 + light * 95 + grain * 1.3 + rag * 0.9 + dither * 1.15;
          // The cover fringe round rock: scrub and shadow, a little deeper below.
          if (rk < CONFIG.coverPad) v += 2.6 * (1 - (rk / CONFIG.coverPad) * 0.6) * (dist(land.rocks, x - 4, y - 6) < rk ? 1.15 : 0.95);
          v = Math.max(0, Math.min(6, v));
          col = t.ground[Math.round(v)];
          // Bare scrapes on the thinnest soil, and the odd pebble or tuft.
          if (rich < 0.32 && scrape(x, y) > 0.66 + rich * 0.25 + grain * 0.12 + dither * 0.07) col = t.earth;
          else if (speck > 0.955) col = t.ground[Math.max(0, Math.round(v) - 2)];
          else if (speck < 0.04) col = t.ground[Math.min(6, Math.round(v) + 2)];
        }
        const o = (j * w + i) * 4;
        d[o] = col[0]; d[o + 1] = col[1]; d[o + 2] = col[2]; d[o + 3] = 255;
      }
    }
    c.putImageData(im, 0, 0);
    return cv;
  }

  let layer = null, layerKey = null;
  function terrainLayer(world) {
    if (layer && layerKey === world.terrainVersion) return layer;
    layerKey = world.terrainVersion;
    return (layer = paintLand(world, world.w, world.h));
  }

  // ---- sprites ---------------------------------------------------------------

  const DIRS = 16, FRAMES = 4;
  const sprites = {};

  // An animal is a list of parts, painted in order on its own grid facing
  // right: [x, y, half-length, half-width, colour]. `sw` swings legs and tail.
  function parts(type, sw, t) {
    if (type === 'predator') return [
      [3.2, 2.2 , 1.5, 0.75, t.predatorDark, sw * 1.3], [3.2, -2.2, 1.5, 0.75, t.predatorDark, -sw * 1.3],
      [-3.2, 2.1, 1.6, 0.8, t.predatorDark, -sw * 1.3], [-3.2, -2.1, 1.6, 0.8, t.predatorDark, sw * 1.3],
      [-6.6, sw * 0.7, 2.8, 1.35, t.predator], [-9.4, sw * 1.5, 1.6, 1.1, t.predatorPale],
      [-0.6, 0, 4.6, 2.05, t.predator], [-1, 0, 3.4, 0.6, t.predatorDark],
      [5.2, 0, 2.2, 1.9, t.predator], [7.4, 0, 1.3, 0.75, t.predatorPale],
      [4.2, 1.75, 0.9, 0.8, t.predatorDark], [4.2, -1.75, 0.9, 0.8, t.predatorDark],
    ];
    return [
      [-2.6, 1.9, 1.7, 0.85, t.preyDark, sw * 1.4], [-2.6, -1.9, 1.7, 0.85, t.preyDark, sw * 1.4],
      [2.3, 1.2, 1.1, 0.6, t.preyDark, -sw * 1.2], [2.3, -1.2, 1.1, 0.6, t.preyDark, -sw * 1.2],
      [-4.2, 0, 1, 0.95, t.preyPale],
      [-0.8, 0, 3.3, 2.05, t.prey], [-1.4, 0, 1.7, 0.7, t.preyDark],
      [3.1, 0, 1.7, 1.45, t.prey],
      [1.5, 1, 1.9, 0.62, t.preyDark], [1.5, -1, 1.9, 0.62, t.preyDark],
    ];
  }

  // sex: 'f', 'm', or '' for worlds without sexes.
  function sprite(type, dir, frame, look, sex) {
    const key = type + dir + '/' + frame + '/' + look + (sex || '');
    if (sprites[key]) return sprites[key];
    const t = theme(), n = 29, m = 14;
    const cv = blank(n, n), c = cv.getContext('2d');
    const im = c.createImageData(n, n);
    const ang = (dir / DIRS) * TWO_PI, co = Math.cos(ang), si = Math.sin(ang);
    const size = look === 'thin' ? 0.82 : look === 'fat' ? 1.2 : 1;
    const coat = sex ? Object.assign({}, t, t.coats[type + sex]) : t;
    const list = parts(type, Math.sin((frame / FRAMES) * TWO_PI), coat);
    // Males: a broad dark stripe, and a dark head (foxes) or long dark ears (hares).
    if (sex === 'm') {
      if (type === 'predator') list.push([-0.5, 0, 4.4, 1.15, coat.predatorDark], [4.1, 0, 1, 1.7, coat.predatorDark]);
      else list.push([-1.2, 0, 2.8, 1, coat.preyDark], [1.2, 1.15, 2.3, 0.75, coat.preyDark], [1.2, -1.15, 2.3, 0.75, coat.preyDark]);
    } else if (sex === 'f') {
      // Females: a pale back with no stripe.
      if (type === 'predator') list.push([-1, 0, 3.2, 0.8, coat.predatorPale]);
      else list.push([-1.4, 0, 1.9, 0.9, coat.preyPale]);
    }
    const cell = new Array(n * n).fill(null);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const x = ((i - m) * co + (j - m) * si), y = ((j - m) * co - (i - m) * si);
      for (const p of list) {
        const dx = (x - p[0] - (p[5] || 0)) / (p[2] + 0.25), dy = (y - p[1] * size) / (p[3] * size + 0.25);
        if (dx * dx + dy * dy <= 1) cell[j * n + i] = p[4];
      }
    }
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      let col = cell[j * n + i], a = 255;
      if (!col) {
        const near = (j > 0 && cell[(j - 1) * n + i]) || (j < n - 1 && cell[(j + 1) * n + i]) ||
          (i > 0 && cell[j * n + i - 1]) || (i < n - 1 && cell[j * n + i + 1]);
        if (near) col = t.outline;
        else if (j > 1 && i > 0 && cell[(j - 2) * n + i - 1]) { col = t.outline; a = 70; } // ground shadow
        else continue;
      } else if (look === 'dead') col = col.map((v, k) => (v + t.earth[k] * 2) / 3);
      const o = (j * n + i) * 4;
      im.data[o] = col[0]; im.data[o + 1] = col[1]; im.data[o + 2] = col[2]; im.data[o + 3] = a;
    }
    c.putImageData(im, 0, 0);
    return (sprites[key] = cv);
  }

  // Plants, in letters: o outline, l leaf, h highlight, b berry.
  const PLANTS = [
    ['.l.', 'lhl', '.l.'],
    ['.hl.', 'hlll', 'llol', '.ll.'],
    ['.hhl.', 'hblll', 'hlllb', 'lblll', '.loo.'],
    ['..hl.', 'hhlbl', 'blhll', 'llllo', '.obl.'],
  ];
  function plantSprite(k) {
    const key = 'plant' + k;
    if (sprites[key]) return sprites[key];
    const t = theme(), rows = PLANTS[k], col = { o: t.shade, l: t.leaf, h: t.leafLight, b: t.berry };
    const cv = blank(rows[0].length, rows.length), c = cv.getContext('2d');
    rows.forEach((r, y) => [...r].forEach((ch, x) => {
      if (!col[ch]) return;
      c.fillStyle = `rgb(${col[ch].join()})`;
      c.fillRect(x, y, 1, 1);
    }));
    return (sprites[key] = cv);
  }

  // Draw a sprite centred on a world position, snapped to the art grid.
  function stamp(c, cv, x, y) {
    c.drawImage(cv, (Math.round(x / PIX) - (cv.width >> 1)) * PIX, (Math.round(y / PIX) - (cv.height >> 1)) * PIX, cv.width * PIX, cv.height * PIX);
  }
  const dirOf = (a) => (Math.round((a / TWO_PI) * DIRS) + DIRS * 4) % DIRS;

  function drawAgent(c, a, sexes) {
    const look = a.energy < CONFIG.hungerSlowEnergy ? 'thin' : a.energy > 2 || a.unborn ? 'fat' : '';
    const frame = a.speed < 0.2 ? 0 : ((a.gait / TWO_PI) * FRAMES) & (FRAMES - 1);
    stamp(c, sprite(a.type, dirOf(a.heading), frame, look, sexes ? a.sex : ''), a.x, a.y);
  }

  // ---- the live world ------------------------------------------------------

  function drawWorld(c, world, opts) {
    const t = theme();
    c.imageSmoothingEnabled = false;
    c.drawImage(terrainLayer(world), 0, 0, world.w, world.h);

    for (const f of world.food) {
      if (!f.active) continue;
      const ripe = f.age >= world.cfg.foodMatureAge;
      stamp(c, plantSprite(ripe ? 2 + ((f.x | 0) & 1) : f.age > 35 ? 1 : 0), f.x, f.y);
    }
    for (const k of world.corpses) {
      c.globalAlpha = Math.min(1, (k.ttl / k.max) * 1.6);
      stamp(c, sprite(k.type, dirOf(k.heading), 1, 'dead'), k.x, k.y);
    }
    // Events: a few square specks thrown outward.
    for (const f of world.fx) {
      const age = 1 - f.ttl / f.max;
      c.globalAlpha = 1 - age;
      c.fillStyle = f.kind === 'kill' ? t.blood : f.kind === 'eat' ? t.cPlant : t.splash;
      const n = f.kind === 'kill' ? 7 : 4, far = f.kind === 'kill' ? 15 : 8;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * TWO_PI + f.seed * 6, r = 2 + far * age * (0.6 + 0.4 * Math.sin(i * 5 + f.seed * 9));
        c.fillRect(Math.round((f.x + Math.cos(a) * r) / PIX) * PIX, Math.round((f.y + Math.sin(a) * r) / PIX) * PIX, PIX, PIX);
      }
    }
    c.globalAlpha = 1;

    const sel = world.selected && world.selected.alive ? world.selected : null;
    if (sel && opts.showSensors) drawVision(c, sel);
    for (const a of world.agents) if (a.alive && a.type === 'prey') drawAgent(c, a, world.cfg.sexes);
    for (const a of world.agents) if (a.alive && a.type === 'predator') drawAgent(c, a, world.cfg.sexes);
    // Night and winter wash over everything but the marker.
    const dark = world.darkness(), bloom = world.season();
    if (bloom < 1) { c.globalAlpha = 0.38 * (1 - bloom); c.fillStyle = t.winter; c.fillRect(0, 0, world.w, world.h); }
    if (dark > 0) { c.globalAlpha = 0.5 * dark; c.fillStyle = t.night; c.fillRect(0, 0, world.w, world.h); }
    c.globalAlpha = 1;
    if (sel) drawTrack(c, sel);

    let y = 26;
    for (const [type, name] of [['predator', 'The predators have died out'], ['prey', 'The prey have died out']]) {
      if (world.extinct[type] == null) continue;
      c.font = font(15, true);
      c.textAlign = 'center';
      c.strokeStyle = t.ink; c.lineWidth = 4; c.lineJoin = 'round';
      c.strokeText(name, world.w / 2, y);
      c.fillStyle = t.track; c.fillText(name, world.w / 2, y);
      c.textAlign = 'left';
      y += 22;
    }
  }

  // The followed animal: corner brackets, with its energy as a bar above.
  function drawTrack(c, a) {
    const t = theme(), r = 13, arm = 6;
    const x = Math.round(a.x / PIX) * PIX, y = Math.round(a.y / PIX) * PIX;
    const bracket = () => {
      c.beginPath();
      for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        c.moveTo(x + sx * (r - arm), y + sy * r); c.lineTo(x + sx * r, y + sy * r); c.lineTo(x + sx * r, y + sy * (r - arm));
      }
      c.stroke();
    };
    c.lineJoin = 'miter'; c.lineCap = 'square';
    c.strokeStyle = t.ink; c.lineWidth = 3.6; bracket();
    c.strokeStyle = t.track; c.lineWidth = 1.5; bracket();
    c.lineCap = 'butt';
    const frac = Math.max(0, Math.min(1, a.energy / a.satiated)), by = y - r - 7 < 2 ? y + r + 4 : y - r - 7;
    c.fillStyle = t.ink; c.fillRect(x - r - 1, by - 1, 2 * r + 2, 5);
    c.fillStyle = t.track; c.fillRect(x - r, by, 2 * r * frac, 3);
  }

  function drawVision(c, a) {
    const s = a.sensors, t = theme();
    if (!s) return;
    c.save();
    c.translate(a.x, a.y);
    c.rotate(a.heading);
    c.beginPath(); c.moveTo(0, 0); c.arc(0, 0, s.range, -s.half, s.half); c.closePath();
    c.fillStyle = t.track; c.globalAlpha = 0.09; c.fill();
    c.restore();
    c.globalAlpha = 1;
    for (let i = 0; i < s.vals.length; i++) {
      const v = s.vals[i], ch = i % s.chans;
      if (!v || ch === 3) continue;
      // A dotted sight line of art pixels, denser for a stronger sighting.
      c.fillStyle = ch === 0 ? t.blood : ch === 1 ? t.track : t.ink;
      c.globalAlpha = ch === 2 ? 0.45 : 0.9;
      const dx = s.hx[i] - a.x, dy = s.hy[i] - a.y, len = Math.hypot(dx, dy), gap = 10 - 6 * v;
      for (let k = 12; k < len - 5; k += gap) {
        c.fillRect(Math.round((a.x + (dx * k) / len) / PIX) * PIX, Math.round((a.y + (dy * k) / len) / PIX) * PIX, PIX, PIX);
      }
    }
    c.globalAlpha = 1;
  }

  // A still map for the world chooser. `land` needs rocks, hazards, landSeed.
  const stills = new Map();
  function drawStill(c, key, land, agents, W, H) {
    let cv = stills.get(key);
    if (!cv) {
      if (stills.size > 12) stills.clear();
      stills.set(key, (cv = paintLand(land, CONFIG.width, CONFIG.height)));
    }
    c.save();
    c.scale(W / CONFIG.width, H / CONFIG.height);
    c.imageSmoothingEnabled = false;
    c.drawImage(cv, 0, 0, CONFIG.width, CONFIG.height);
    for (const f of land.food || []) if (f.active !== false) stamp(c, plantSprite((f.x | 0) & 1 ? 2 : 3), f.x, f.y);
    for (const a of agents) stamp(c, sprite(a.type, dirOf(a.heading || 0), 0, '', !land.cfg || land.cfg.sexes ? a.sex : ''), a.x, a.y);
    c.restore();
  }

  // ---- the brain -----------------------------------------------------------

  const SENSES = ['hunger', 'fullness', 'speed', 'in marsh', 'threat',
    'meal side', 'meal ahead', 'meal closing', 'threat side', 'threat ahead', 'threat closing',
    'last turn', 'in cover', 'thirst', 'water side', 'water ahead', 'water near', 'darkness', 'tired',
    'mate side', 'mate ahead', 'mate near'];

  function drawNet(c, agent, W, H) {
    const t = theme();
    c.clearRect(0, 0, W, H);
    if (!agent) {
      c.fillStyle = t.label; c.font = font(14);
      c.fillText('Click an animal on the map to follow it.', 0, H / 2);
      return;
    }
    const b = agent.brain, acts = b.activations, g = b.geom;
    const left = 84, right = 64, top = 8, bottom = 8;
    const chans = CONFIG.visionChannels, seen = CONFIG.visionSectors * chans;
    const X = (l) => left + (l * (W - left - right)) / 3;
    // Inputs sit in groups: one per vision sector, then the named senses.
    const pos = acts.map((layer, l) => {
      const raw = [];
      let y = 0;
      for (let i = 0; i < layer.length; i++) {
        if (l === 0 && i > 0) {
          if (i < seen) y += i % chans === 0 ? 0.85 : 0.5;
          else y += i === seen ? 1.8 : 1.12;
        } else if (i > 0) y += 1;
        raw.push(y);
      }
      const span = y || 1;
      const pad = l === 0 ? 0 : l === 3 ? H * 0.36 : H * 0.04;
      return raw.map((r) => top + pad + (r / span) * (H - top - bottom - 2 * pad));
    });

    const link = (w, src, x0, y0, x1, y1) => {
      const mag = Math.min(1, Math.abs(w) / 2);
      const alpha = mag * (0.06 + 0.94 * Math.min(1, Math.abs(src)));
      if (alpha < 0.06) return;
      c.globalAlpha = alpha * 0.8;
      c.strokeStyle = w >= 0 ? t.excite : t.inhibit;
      c.lineWidth = 0.4 + mag * 1.3;
      c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1, y1); c.stroke();
    };
    let k = g.w1;
    for (let o = 0; o < g.n1; o++, k++) for (let i = 0; i < g.ni; i++) link(b.w[k++], acts[0][i], X(0), pos[0][i], X(1), pos[1][o]);
    k = g.w2;
    for (let o = 0; o < g.n2; o++) {
      for (let i = 0; i < g.n1; i++) link(b.w[k++], acts[1][i], X(1), pos[1][i], X(2), pos[2][o]);
      // The memory loop: an arc whose strength is the neuron's link to itself.
      const self = b.w[k + o], mag = Math.min(1, Math.abs(self) / 2);
      c.globalAlpha = 0.15 + 0.7 * mag * Math.abs(b.mem[o]);
      c.strokeStyle = self >= 0 ? t.excite : t.inhibit; c.lineWidth = 1.2;
      c.beginPath(); c.arc(X(2), pos[2][o] - 6, 4.5, 0, TWO_PI); c.stroke();
      k += g.n2 + 1;
    }
    k = g.w3;
    for (let o = 0; o < g.no; o++, k++) for (let i = 0; i < g.n2; i++) link(b.w[k++], acts[2][i], X(2), pos[2][i], X(3), pos[3][o]);

    c.globalAlpha = 1;
    for (let l = 0; l < 4; l++) {
      for (let i = 0; i < acts[l].length; i++) {
        const v = acts[l][i], r = l === 0 ? 2.6 : l === 3 ? 6 : 4;
        c.beginPath(); c.arc(X(l), pos[l][i], r, 0, TWO_PI);
        c.fillStyle = t.rest; c.fill();
        c.globalAlpha = Math.min(1, Math.abs(v));
        c.fillStyle = v >= 0 ? t.excite : t.inhibit; c.fill();
        c.globalAlpha = 1;
        c.strokeStyle = l === 0 && i < seen ? t.chan[i % chans] : t.link;
        c.lineWidth = 1; c.stroke();
      }
    }

    c.fillStyle = t.label; c.font = font(11); c.textBaseline = 'middle'; c.textAlign = 'right';
    for (let s = 0; s < CONFIG.visionSectors; s++) {
      const name = s === 0 ? 'sees left' : s === (CONFIG.visionSectors - 1) / 2 ? 'sees ahead' : s === CONFIG.visionSectors - 1 ? 'sees right' : '';
      const y = (pos[0][s * chans + 1] + pos[0][s * chans + 2]) / 2;
      if (name) c.fillText(name, X(0) - 7, y);
    }
    SENSES.forEach((n, i) => c.fillText(n, X(0) - 7, pos[0][seen + i]));
    c.textAlign = 'left'; c.fillStyle = t.text; c.font = font(13);
    const turn = acts[3][0];
    c.fillText(turn < -0.1 ? 'turn left' : turn > 0.1 ? 'turn right' : 'straight', X(3) + 10, pos[3][0]);
    const go = Math.max(0, Math.min(100, Math.round(50 * (acts[3][1] + 1))));
    c.fillText('run ' + go + '%', X(3) + 10, pos[3][1]);
    c.textBaseline = 'alphabetic';
  }

  // ---- charts --------------------------------------------------------------

  // series: [{ name, color, values, unit? }]; xs: matching x values.
  function drawLines(c, W, H, xs, series, xName, empty) {
    const t = theme();
    c.clearRect(0, 0, W, H);
    c.font = font(12);
    if (xs.length < 2) { c.fillStyle = t.label; c.fillText(empty, 0, H / 2); return; }
    let max = 1;
    for (const s of series) for (const v of s.values) if (v > max) max = v;
    const step = niceStep(max);
    max = Math.ceil(max / step) * step;
    const L = 30, R = 64, top = 8, B = 20;
    const x0 = xs[0], x1 = xs[xs.length - 1];
    const X = (v) => L + ((v - x0) / Math.max(1, x1 - x0)) * (W - L - R);
    const Y = (v) => top + (1 - v / max) * (H - top - B);
    c.textBaseline = 'middle'; c.textAlign = 'right';
    for (let v = 0; v <= max + 1e-9; v += step) {
      c.strokeStyle = t.grid; c.lineWidth = 1;
      c.beginPath(); c.moveTo(L, Y(v)); c.lineTo(W - R, Y(v)); c.stroke();
      c.fillStyle = t.label; c.fillText(String(+v.toFixed(2)), L - 6, Y(v));
    }
    c.textAlign = 'left';
    const labels = [];
    for (const s of series) {
      c.strokeStyle = s.color; c.lineWidth = 2; c.lineJoin = 'round';
      c.beginPath();
      s.values.forEach((v, i) => c[i ? 'lineTo' : 'moveTo'](X(xs[i]), Y(v)));
      c.stroke();
      labels.push({ y: Y(s.values[s.values.length - 1]), s });
    }
    // Label each line at its end, nudged apart so they never overlap.
    labels.sort((a, b) => a.y - b.y);
    for (let i = 1; i < labels.length; i++) labels[i].y = Math.max(labels[i].y, labels[i - 1].y + 14);
    const over = labels.length ? labels[labels.length - 1].y - (H - B) : 0;
    for (const l of labels) {
      if (over > 0) l.y -= over;
      c.fillStyle = l.s.color; c.font = font(12, true);
      c.fillText(l.s.name, W - R + 6, l.y);
    }
    c.textBaseline = 'alphabetic'; c.font = font(12); c.fillStyle = t.label;
    c.fillText(xName + ' ' + x0.toLocaleString(), L, H - 3);
    c.textAlign = 'right'; c.fillText(x1.toLocaleString(), W - R, H - 3); c.textAlign = 'left';
  }
  function niceStep(max) {
    const raw = max / 4, p = Math.pow(10, Math.floor(Math.log10(raw))), m = raw / p;
    return (m > 5 ? 10 : m > 2 ? 5 : m > 1 ? 2 : 1) * p;
  }

  function smooth(list, key, half) {
    return list.map((_, i) => {
      let n = 0, sum = 0;
      for (let j = Math.max(0, i - half); j <= Math.min(list.length - 1, i + half); j++) { sum += list[j][key]; n++; }
      return sum / n;
    });
  }

  function drawChart(c, world, W, H, kind) {
    const t = theme(), h = world.history, xs = h.map((s) => s.t);
    const empty = 'The chart fills in as the world runs.';
    if (kind === 'skill') {
      const half = Math.max(3, Math.round(h.length / 24));
      drawLines(c, W, H, xs, [
        { name: 'Meals', color: t.cPrey, values: smooth(h, 'forage', half) },
        { name: 'Catches', color: t.cPred, values: smooth(h, 'hunt', half) },
      ], 'step', empty);
    } else {
      drawLines(c, W, H, xs, [
        { name: 'Plants', color: t.cPlant, values: h.map((s) => s.food) },
        { name: 'Prey', color: t.cPrey, values: h.map((s) => s.prey) },
        { name: 'Predators', color: t.cPred, values: h.map((s) => s.pred) },
      ], 'step', empty);
    }
  }

  function drawTraining(c, log, gamesPerRound, W, H) {
    const t = theme(), half = Math.max(1, Math.round(log.length / 30));
    drawLines(c, W, H, log.map((_, i) => (i + 1) * gamesPerRound), [
      { name: 'Meals', color: t.cPrey, values: smooth(log, 'meals', half) },
      { name: 'Catches', color: t.cPred, values: smooth(log, 'kills', half) },
    ], 'game', 'The chart starts after two rounds.');
  }

  // One animal, enlarged, for the key.
  function drawPortrait(canvas, type, sex) {
    const cv = sprite(type, 0, 0, '', sex);
    canvas.width = canvas.height = cv.width;
    canvas.getContext('2d').drawImage(cv, 0, 0);
  }

  global.Viz = { drawWorld, drawPortrait, drawStill, drawNet, drawChart, drawTraining };
})(window);
