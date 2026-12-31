/*
 * viz.js — all the drawing. Never changes the world.
 *
 * The map is pixel art made on the fly. Land is painted at one pixel per
 * PIX world units from the same height, soil, rock and marsh the simulation
 * uses: shaded by slope, then dithered down to a small palette. Animals are
 * sprites, drawn part by part on the same grid for every direction and stride.
 * Every colour comes from a role token in css/tokens.css.
 *
 * The map is always drawn at its natural size, one canvas pixel per art pixel,
 * straight into an array of colours. The browser then enlarges it to fit the
 * screen, so a frame costs the same on a 4K monitor as on an old laptop. The
 * picture of a brain is drawn into an array too, at full size.
 */
(function (global) {
  'use strict';

  const PIX = 1.5; // world units per art pixel
  const WIDE = Math.round(CONFIG.width / PIX), HIGH = Math.round(CONFIG.height / PIX);
  // The array has a margin all round, so a sprite at the edge needs no clipping.
  const PAD = 16, ROW = WIDE + 2 * PAD, ROWS = HIGH + 2 * PAD;
  const pack = (c) => (255 << 24 | c[2] << 16 | c[1] << 8 | c[0]) >>> 0; // [r, g, b] as one pixel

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
      predatorMark: rgb('map-predator-mark'), preyMark: rgb('map-prey-mark'),
      outline: rgb('map-outline'), leaf: rgb('map-leaf'), leafLight: rgb('map-leaf-light'), berry: rgb('map-berry'),
      track: v('map-track'), night: v('map-night'), winter: v('map-winter'), ink: v('map-outline'),
      px: {
        track: pack(rgb('map-track')), ink: pack(rgb('map-outline')), splash: pack(rgb('map-water-1')),
        blood: pack(rgb('map-berry')), crumb: pack(rgb('chart-plant')),
        paper: pack(rgb('well')), excite: pack(rgb('brain-excite')), inhibit: pack(rgb('brain-inhibit')),
        rest: pack(rgb('brain-rest')), rim: pack(rgb('brain-edge')),
        chan: ['chart-predator', 'chart-prey', 'chart-plant', 'brain-terrain'].map((n) => pack(rgb(n))),
      },
      cPred: v('chart-predator'), cPrey: v('chart-prey'), cPlant: v('chart-plant'),
      grid: v('chart-grid'), label: v('chart-text'), text: v('text'),
      font: v('font'),
    };
    return T;
  }
  const font = (px, strong) => `${strong ? '700 ' : ''}${px}px ${theme().font}`;
  const blank = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };

  // Mix two pixels: `a` parts in 256 of the second, the rest of the first.
  function mix(p, q, a) {
    const b = 256 - a;
    const rb = (Math.imul(p & 0xff00ff, b) + Math.imul(q & 0xff00ff, a) + 0x800080) >>> 8 & 0xff00ff;
    const g = (Math.imul(p & 0x00ff00, b) + Math.imul(q & 0x00ff00, a) + 0x008000) >>> 8 & 0x00ff00;
    return 0xff000000 | rb | g;
  }

  // ---- land ----------------------------------------------------------------

  const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16 - 0.5);

  // The land as an array of pixels, margin included.
  function paintLand(land) {
    const t = theme(), N = Terrain.noise, seed = land.landSeed | 0, w = WIDE, h = HIGH;
    const colours = {
      ground: t.ground.map(pack), water: t.water.map(pack), rock: t.rock.map(pack), earth: pack(t.earth), reed: pack(t.reed),
    };
    const px = new Uint32Array(ROW * ROWS).fill(colours.ground[2]);

    // Most pixels are far from any rock or marsh. List the circles that come
    // near each tile of the map, so a pixel only measures its own tile's.
    const TILE = 20, across = Math.ceil(w / TILE), tiles = across * Math.ceil(h / TILE);
    const nearTile = (list, reach) => Array.from({ length: tiles }, (_, n) => {
      const cx = ((n % across) + 0.5) * TILE * PIX, cy = (((n / across) | 0) + 0.5) * TILE * PIX;
      return list.filter((k) => Math.hypot(k.x - cx, k.y - cy) - k.radius < reach + TILE * PIX * 0.71);
    });
    const rocks = nearTile(land.rocks, 34), pools = nearTile(land.hazards, 10);
    const dist = (list, x, y) => {
      let m = 1e9;
      for (let k = 0; k < list.length; k++) {
        const c = list[k], dx = c.x - x, dy = c.y - y, v = Math.sqrt(dx * dx + dy * dy) - c.radius;
        if (v < m) m = v;
      }
      return m;
    };

    const heights = Terrain.heights(w + 2, h + 2, PIX, seed);
    const soilLand = { seed, hazards: land.hazards };
    const sc = 6, sw = Math.ceil(w / sc) + 2, soil = [];
    for (let j = 0; j <= h / sc + 1; j++) for (let i = 0; i < sw; i++) soil.push(Terrain.fertility(soilLand, i * sc * PIX, j * sc * PIX));
    // Bend the coordinates first, so patches don't show the noise's own grid.
    const scrape = (x, y) => {
      const u = x + 34 * (N(x / 37, y / 37, seed + 18) - 0.5), q = y + 34 * (N(x / 37 + 50, y / 37, seed + 19) - 0.5);
      return 0.6 * N((u + q * 0.4) / 41, (q - u * 0.3) / 23, seed + 17) + 0.4 * N(u / 13 + q / 19, q / 12, seed + 20);
    };
    const grains = new Float64Array(w), rags = new Float64Array(w), specks = new Float64Array(w);
    for (let j = 0; j < h; j++) {
      const y = j * PIX;
      Terrain.noiseRow(grains, PIX, 5, 0, y / 5, seed + 11);
      Terrain.noiseRow(rags, PIX, 13, 0, y / 13, seed + 12);
      Terrain.noiseRow(specks, 0.97, 1, 0, j * 0.97, seed + 13);
      for (let i = 0; i < w; i++) {
        const x = i * PIX, tile = ((j / TILE) | 0) * across + ((i / TILE) | 0);
        const nearRocks = rocks[tile], nearPools = pools[tile];
        const hk = heights[j * (w + 2) + i];
        const light = (heights[j * (w + 2) + i + 1] - hk) * 1 + (heights[(j + 1) * (w + 2) + i] - hk) * 1.4;
        const grain = grains[i] - 0.5, rag = rags[i] - 0.5, speck = specks[i];
        const dither = BAYER[(j & 3) * 4 + (i & 3)];
        const rk = nearRocks.length ? dist(nearRocks, x, y) + rag * 5 + grain * 3 : 1e9;
        const wt = nearPools.length ? dist(nearPools, x, y) + rag * 9 : 1e9;
        let col;
        if (rk < 0) {
          // Rock: facets lit from the top left, cracked, darker at the foot.
          const facet = N(x / 11 + y / 17, y / 9 - x / 21, seed + 14);
          const nx = dist(nearRocks, x + 4, y + 5) - dist(nearRocks, x - 4, y - 5);
          let v = 1.5 + nx * 0.14 + (facet - 0.5) * 3 + dither * 0.8;
          if (Math.abs(facet - 0.5) < 0.022) v = 3;
          if (rk > -2.2) v = Math.max(v, 2.6);
          col = colours.rock[v < 0.5 ? 0 : v < 1.5 ? 1 : v < 2.5 ? 2 : 3];
        } else if (wt < 0 && rk > 1) {
          // Marsh: open water in the middle, tussocks and reeds at the edges.
          const bank = -wt;
          const tussock = N(x / 8, y / 6, seed + 15);
          if (bank < 2.2) col = colours.earth;
          else if (tussock > 0.63 + bank * 0.004) col = speck > 0.62 ? colours.reed : colours.ground[dither > 0 ? 4 : 5];
          else {
            const v = bank / 13 + dither * 0.9 + (N(x / 30, y / 4, seed + 16) - 0.5) * 1.8;
            col = colours.water[v < 0.6 ? 0 : v < 1.7 ? 1 : 2];
          }
        } else {
          const a = (i / sc) | 0, b = (j / sc) | 0, fx = i / sc - a, fy = j / sc - b, k = b * sw + a;
          const rich = (soil[k] * (1 - fx) + soil[k + 1] * fx) * (1 - fy) + (soil[k + sw] * (1 - fx) + soil[k + sw + 1] * fx) * fy;
          let v = 0.5 + rich * 4.1 + light * 95 + grain * 1.3 + rag * 0.9 + dither * 1.15;
          // The cover fringe round rock: scrub and shadow, a little deeper below.
          if (rk < CONFIG.coverPad) v += 2.6 * (1 - (rk / CONFIG.coverPad) * 0.6) * (dist(nearRocks, x - 4, y - 6) < rk ? 1.15 : 0.95);
          v = Math.max(0, Math.min(6, v));
          col = colours.ground[Math.round(v)];
          // Bare scrapes on the thinnest soil, and the odd pebble or tuft.
          if (rich < 0.32 && scrape(x, y) > 0.66 + rich * 0.25 + grain * 0.12 + dither * 0.07) col = colours.earth;
          else if (speck > 0.955) col = colours.ground[Math.max(0, Math.round(v) - 2)];
          else if (speck < 0.04) col = colours.ground[Math.min(6, Math.round(v) + 2)];
        }
        px[(j + PAD) * ROW + PAD + i] = col;
      }
    }
    return px;
  }

  // Painted lands, by what is in them, so that a world opens with the one its
  // preview has just painted.
  const lands = new Map();
  function painted(land) {
    const key = [land.landSeed, land.rocks.length, ...[...land.rocks, ...land.hazards].flatMap((c) => [c.x, c.y, c.radius])].join();
    if (!lands.has(key)) {
      if (lands.size > 12) lands.clear();
      lands.set(key, paintLand(land));
    }
    return lands.get(key);
  }
  let layer = null, layerKey = -1;
  function terrainLayer(world) {
    if (layerKey !== world.terrainVersion) {
      layer = painted(world);
      layerKey = world.terrainVersion;
    }
    return layer;
  }

  // ---- sprites ---------------------------------------------------------------

  // A sprite is a list of pixels: where each goes, counted from the pixel at the
  // animal's centre, and its colour. Its ground shadow only darkens what is there.
  const DIRS = 16, FRAMES = 4, SHADOW = 70;
  const LOOKS = { plain: 0, thin: 1, fat: 2, dead: 3 };
  const sprites = new Array(2 * 3 * 4 * FRAMES * DIRS);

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
    const key = ((((type === 'predator' ? 0 : 1) * 3 + (sex === 'm' ? 1 : sex === 'f' ? 2 : 0)) * 4 + look) * FRAMES + frame) * DIRS + dir;
    return sprites[key] || (sprites[key] = drawSprite(type, dir, frame, look, sex));
  }
  function drawSprite(type, dir, frame, look, sex) {
    const t = theme(), n = 29, m = 14;
    const at = [], colour = [], shade = [];
    const ang = (dir / DIRS) * TWO_PI, co = Math.cos(ang), si = Math.sin(ang);
    const size = look === LOOKS.thin ? 0.82 : look === LOOKS.fat ? 1.2 : 1;
    const list = parts(type, Math.sin((frame / FRAMES) * TWO_PI), t);
    // Both sexes share the species' coat. Only the marking differs, and by shape:
    // males have a stripe along the back, females a band across it.
    if (sex) {
      const mark = t[type + 'Mark'], fox = type === 'predator';
      const back = list.find((p) => p[1] === 0 && p[4] === t[type + 'Dark'] && p[0] < 0);
      if (back) list.splice(list.indexOf(back), 1); // the plain coat's own back mark
      if (sex === 'm') list.push(fox ? [-0.8, 0, 3.6, 0.6, mark] : [-1.1, 0, 2.2, 0.55, mark]);
      else list.push(fox ? [-1.2, 0, 0.7, 2, mark] : [-1.6, 0, 0.6, 2, mark]);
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
      let col = cell[j * n + i];
      const spot = (j - m) * ROW + i - m;
      if (!col) {
        const near = (j > 0 && cell[(j - 1) * n + i]) || (j < n - 1 && cell[(j + 1) * n + i]) ||
          (i > 0 && cell[j * n + i - 1]) || (i < n - 1 && cell[j * n + i + 1]);
        if (near) col = t.outline;
        else {
          if (j > 1 && i > 0 && cell[(j - 2) * n + i - 1]) shade.push(spot); // ground shadow
          continue;
        }
      } else if (look === LOOKS.dead) col = col.map((v, k) => (v + t.earth[k] * 2) / 3);
      at.push(spot);
      colour.push(pack(col.map(Math.round)));
    }
    return { at: Int32Array.from(at), colour: Uint32Array.from(colour), shade: Int32Array.from(shade) };
  }

  // Plants, in letters: o outline, l leaf, h highlight, b berry.
  const PLANTS = [
    ['.l.', 'lhl', '.l.'],
    ['.hl.', 'hlll', 'llol', '.ll.'],
    ['.hhl.', 'hblll', 'hlllb', 'lblll', '.loo.'],
    ['..hl.', 'hhlbl', 'blhll', 'llllo', '.obl.'],
  ];
  const plants = [];
  function plantSprite(k) {
    if (plants[k]) return plants[k];
    const t = theme(), rows = PLANTS[k], col = { o: t.shade, l: t.leaf, h: t.leafLight, b: t.berry };
    const at = [], colour = [];
    rows.forEach((r, y) => [...r].forEach((ch, x) => {
      if (!col[ch]) return;
      at.push((y - (rows.length >> 1)) * ROW + x - (r.length >> 1));
      colour.push(pack(col[ch]));
    }));
    return (plants[k] = { at: Int32Array.from(at), colour: Uint32Array.from(colour), shade: new Int32Array(0) });
  }

  // Where a world position falls in the array.
  const spotOf = (x, y) => (Math.round(y / PIX) + PAD) * ROW + Math.round(x / PIX) + PAD;

  // Put a sprite down at a world position.
  function stamp(px, s, x, y) {
    const c = spotOf(x, y), { at, colour, shade } = s, ink = theme().px.ink;
    for (let i = 0; i < shade.length; i++) px[c + shade[i]] = mix(px[c + shade[i]], ink, SHADOW);
    for (let i = 0; i < at.length; i++) px[c + at[i]] = colour[i];
  }
  // The same, fading out: `a` parts in 256 of it are left.
  function stampFaded(px, s, x, y, a) {
    const c = spotOf(x, y), { at, colour, shade } = s, ink = theme().px.ink;
    for (let i = 0; i < shade.length; i++) px[c + shade[i]] = mix(px[c + shade[i]], ink, (SHADOW * a) >> 8);
    for (let i = 0; i < at.length; i++) px[c + at[i]] = mix(px[c + at[i]], colour[i], a);
  }
  const dirOf = (a) => (Math.round((a / TWO_PI) * DIRS) + DIRS * 4) % DIRS;

  function drawAgent(px, a, sexes) {
    const look = a.energy < CONFIG.hungerSlowEnergy ? LOOKS.thin : a.energy > 2 || a.unborn ? LOOKS.fat : LOOKS.plain;
    const frame = a.speed < 0.2 ? 0 : ((a.gait / TWO_PI) * FRAMES) & (FRAMES - 1);
    stamp(px, sprite(a.type, dirOf(a.heading), frame, look, sexes ? a.sex : ''), a.x, a.y);
  }

  // ---- the live world ------------------------------------------------------

  // The array a frame is composed in, and the same memory as an image.
  let frame = null;
  function canvasFor(canvas) {
    if (canvas.width !== WIDE || canvas.height !== HIGH) { canvas.width = WIDE; canvas.height = HIGH; }
    if (!frame) {
      const px = new Uint32Array(ROW * ROWS);
      frame = { px, image: new ImageData(new Uint8ClampedArray(px.buffer), ROW, ROWS) };
    }
    return canvas.getContext('2d', { alpha: false });
  }
  const show = (c) => c.putImageData(frame.image, -PAD, -PAD, PAD, PAD, WIDE, HIGH);

  function drawWorld(canvas, world, opts) {
    const t = theme(), c = canvasFor(canvas), px = frame.px;
    px.set(terrainLayer(world));

    const mature = world.cfg.foodMatureAge;
    for (const f of world.food) {
      if (f.active) stamp(px, plantSprite(f.age >= mature ? 2 + ((f.x | 0) & 1) : f.age > 35 ? 1 : 0), f.x, f.y);
    }
    for (const k of world.corpses) {
      stampFaded(px, sprite(k.type, dirOf(k.heading), 1, LOOKS.dead, ''), k.x, k.y, Math.min(1, (k.ttl / k.max) * 1.6) * 256 | 0);
    }
    // Events: a few square specks thrown outward.
    for (const f of world.fx) {
      const age = 1 - f.ttl / f.max, a = (1 - age) * 256 | 0;
      const colour = f.kind === 'kill' ? t.px.blood : f.kind === 'eat' ? t.px.crumb : t.px.splash;
      const n = f.kind === 'kill' ? 7 : 4, far = f.kind === 'kill' ? 15 : 8;
      for (let i = 0; i < n; i++) {
        const turn = (i / n) * TWO_PI + f.seed * 6, r = 2 + far * age * (0.6 + 0.4 * Math.sin(i * 5 + f.seed * 9));
        speck(px, f.x + Math.cos(turn) * r, f.y + Math.sin(turn) * r, colour, a);
      }
    }

    const sel = world.selected && world.selected.alive ? world.selected : null;
    if (sel && opts.showSensors) drawVision(px, world, sel);
    const sexes = world.cfg.sexes;
    for (const a of world.agents) if (a.alive && a.type === 'prey') drawAgent(px, a, sexes);
    for (const a of world.agents) if (a.alive && a.type === 'predator') drawAgent(px, a, sexes);
    show(c);

    // Night and winter wash over everything but the marker.
    const dark = world.darkness(), bloom = world.season();
    if (bloom < 1) { c.globalAlpha = 0.38 * (1 - bloom); c.fillStyle = t.winter; c.fillRect(0, 0, WIDE, HIGH); }
    if (dark > 0) { c.globalAlpha = 0.5 * dark; c.fillStyle = t.night; c.fillRect(0, 0, WIDE, HIGH); }
    c.globalAlpha = 1;
    if (sel) drawTrack(c, sel);
  }

  // One pixel at a world position, if it is on the map.
  function speck(px, x, y, colour, a) {
    const i = Math.round(x / PIX), j = Math.round(y / PIX);
    if (i < 0 || j < 0 || i >= WIDE || j >= HIGH) return;
    const at = (j + PAD) * ROW + i + PAD;
    px[at] = mix(px[at], colour, a);
  }

  // The followed animal: corner brackets, with its energy as a bar above.
  function drawTrack(c, a) {
    const t = theme(), r = 9, arm = 4;
    const x = Math.round(a.x / PIX), y = Math.round(a.y / PIX);
    const corners = (grow) => {
      for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
        const cx = x + sx * r, cy = y + sy * r;
        c.fillRect(Math.min(cx, cx - sx * arm) - grow, cy - grow, arm + 1 + 2 * grow, 1 + 2 * grow);
        c.fillRect(cx - grow, Math.min(cy, cy - sy * arm) - grow, 1 + 2 * grow, arm + 1 + 2 * grow);
      }
    };
    c.fillStyle = t.ink; corners(1);
    c.fillStyle = t.track; corners(0);
    const frac = Math.max(0, Math.min(1, a.energy / a.satiated)), top = y - r - 5 < 1 ? y + r + 3 : y - r - 5;
    c.fillStyle = t.ink; c.fillRect(x - r - 1, top - 1, 2 * r + 3, 4);
    c.fillStyle = t.track; c.fillRect(x - r, top, Math.round((2 * r + 1) * frac), 2);
  }

  // The followed animal's field of view, and a dotted line to all it can see.
  function drawVision(px, world, a) {
    const s = world.look(a), t = theme();
    tintWedge(px, a.x / PIX, a.y / PIX, s.range / PIX, a.heading, s.half, t.px.track, 23);
    for (const sign of s.signs) {
      // Denser for a stronger sighting.
      const colour = sign.kind === 0 ? t.px.blood : sign.kind === 1 ? t.px.track : t.px.ink, alpha = sign.kind === 2 ? 115 : 230;
      const dx = sign.x - a.x, dy = sign.y - a.y, len = Math.hypot(dx, dy), gap = 10 - 6 * sign.strength;
      for (let k = 12; k < len - 5; k += gap) speck(px, a.x + (dx * k) / len, a.y + (dy * k) / len, colour, alpha);
    }
  }

  // Tint a slice of a circle, everything within `half` radians of `heading`. Goes
  // row by row, working out where the slice starts and ends, so only the pixels
  // inside it are touched. A slice of more than half a circle is the circle less
  // the slice behind.
  function tintWedge(px, cx, cy, r, heading, half, colour, alpha) {
    const most = half > Math.PI / 2, h = most ? Math.PI - half : half, way = most ? heading + Math.PI : heading;
    const ax = Math.cos(way - h), ay = Math.sin(way - h), bx = Math.cos(way + h), by = Math.sin(way + h);
    const b = 256 - alpha; // as mix() does, with the colour's share worked out once
    const rb = Math.imul(colour & 0xff00ff, alpha) + 0x800080, g = Math.imul(colour & 0x00ff00, alpha) + 0x008000;
    const fill = (j, from, to) => {
      let i = Math.max(0, Math.ceil(from)), end = Math.min(WIDE - 1, Math.floor(to));
      for (let at = (j + PAD) * ROW + PAD + i; i <= end; i++, at++) {
        const p = px[at];
        px[at] = 0xff000000 | (Math.imul(p & 0xff00ff, b) + rb) >>> 8 & 0xff00ff | (Math.imul(p & 0x00ff00, b) + g) >>> 8 & 0x00ff00;
      }
    };
    for (let j = Math.max(0, Math.ceil(cy - r)); j <= Math.min(HIGH - 1, cy + r); j++) {
      const y = j - cy, wide = Math.sqrt(Math.max(0, r * r - y * y));
      // Inside the slice lies clockwise of its first side and anticlockwise of
      // its second: two limits on x in this row.
      let lo = -Infinity, hi = Infinity;
      if (ay > 0) hi = Math.min(hi, (ax * y) / ay); else if (ay < 0) lo = Math.max(lo, (ax * y) / ay); else if (ax * y < 0) hi = -Infinity;
      if (by > 0) lo = Math.max(lo, (bx * y) / by); else if (by < 0) hi = Math.min(hi, (bx * y) / by); else if (bx * y > 0) hi = -Infinity;
      if (!most) { if (lo <= hi) fill(j, cx + Math.max(lo, -wide), cx + Math.min(hi, wide)); }
      else if (lo > hi) fill(j, cx - wide, cx + wide);
      else {
        fill(j, cx - wide, cx + Math.min(lo, wide));
        fill(j, cx + Math.max(hi, -wide), cx + wide);
      }
    }
  }

  // A still map for the world chooser. `land` needs rocks, hazards, landSeed.
  function drawStill(canvas, land, agents) {
    const c = canvasFor(canvas), px = frame.px;
    px.set(painted(land));
    for (const f of land.food || []) if (f.active !== false) stamp(px, plantSprite((f.x | 0) & 1 ? 2 : 3), f.x, f.y);
    for (const a of agents) stamp(px, sprite(a.type, dirOf(a.heading || 0), 0, LOOKS.plain, !land.cfg || land.cfg.sexes ? a.sex : ''), a.x, a.y);
    show(c);
  }

  // ---- the brain -----------------------------------------------------------
  // A thousand thin lines. Having the browser stroke each of them costs ten times
  // as much as this, and more again on a computer without a graphics card.

  const SENSES = ['hunger', 'fullness', 'speed', 'in marsh', 'threat',
    'meal side', 'meal ahead', 'meal closing', 'threat side', 'threat ahead', 'threat closing',
    'last turn', 'in cover', 'thirst', 'water side', 'water ahead', 'water near', 'darkness', 'tired',
    'mate side', 'mate ahead', 'mate near'];

  // Where everything in the picture of a network goes, and the pixels themselves,
  // which are in the kernel's memory. Worked out once per brain shape and size,
  // along with the part that never changes: the names.
  let plan = null;
  function planNet(g, W, H, scale) {
    const key = [g.ni, g.n1, g.n2, g.no, W, H, scale].join();
    if (plan && plan.key === key) return plan;
    const t = theme(), left = 84, right = 64, top = 8, bottom = 8;
    const chans = CONFIG.visionChannels, seen = CONFIG.visionSectors * chans;
    const X = [0, 1, 2, 3].map((l) => left + (l * (W - left - right)) / 3);
    // Inputs sit in groups: one per vision sector, then the named senses.
    const Y = [g.ni, g.n1, g.n2, g.no].map((count, l) => {
      const raw = [];
      let y = 0;
      for (let i = 0; i < count; i++) {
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
    const names = blank(Math.ceil(left * scale), Math.ceil(H * scale)), c = names.getContext('2d');
    c.scale(scale, scale);
    c.fillStyle = t.label; c.font = font(11); c.textBaseline = 'middle'; c.textAlign = 'right';
    const last = CONFIG.visionSectors - 1;
    for (const [at, name] of [[0, 'sees left'], [last / 2, 'sees ahead'], [last, 'sees right']]) {
      if (Number.isInteger(at)) c.fillText(name, X[0] - 7, (Y[0][at * chans + 1] + Y[0][at * chans + 2]) / 2);
    }
    SENSES.forEach((n, i) => c.fillText(n, X[0] - 7, Y[0][seen + i]));
    // Rows have some pixels to spare on the right: the kernel goes in fours.
    const wide = Math.round(W * scale), high = Math.round(H * scale), row = wide + 3;
    let room = 1 << 16;
    while (room < row * high) room *= 2; // few different sizes, so memory is reused
    if (plan) Kernel.free(plan.at, plan.room);
    const own = (v) => v * scale;
    plan = { key, X, Y, names, seen, chans, at: Kernel.alloc(room), room, wide, high, row, X1: X.map(own), Y1: Y.map((l) => l.map(own)) };
    return plan;
  }

  // A straight line, left to right, `wide` pixels across, with soft edges: the
  // further from its middle a pixel lies, the less of the colour it gets. The ends
  // are cut off upright, as they go under a neuron.
  function line(p, x0, y0, x1, y1, wide, colour, alpha) {
    const dx = x1 - x0, dy = Math.abs(y1 - y0) < 0.05 ? 0.05 : y1 - y0, step = dx / dy;
    const edge = wide / 2 + 0.5, per = Math.abs(dy) / Math.sqrt(dx * dx + dy * dy), reach = edge / per;
    // The rows and columns it can touch. Pixel 0 has its middle at 0.5.
    const top = Math.max(0, Math.ceil(Math.min(y0, y1) - edge - 0.5)), bottom = Math.min(p.high - 1, Math.floor(Math.max(y0, y1) + edge - 0.5));
    const left = Math.max(0, Math.ceil(x0 - 0.5)), right = Math.min(p.wide - 1, Math.floor(x1 - 0.5));
    if (bottom < top || right < left) return;
    const x = x0 - 0.5 + (top + 0.5 - y0) * step; // where it crosses the first row
    const n = Math.min(Math.floor(reach / 2) + 1, Math.ceil((right - left + 1) / 4)), all = alpha * 256 * 1024;
    Kernel.line((p.at + top * p.row) * 4, p.row * 4, bottom - top + 1, ((x - reach) * 65536 | 0) + 65535, step * 65536 | 0,
      left, Math.max(left, right + 1 - 4 * n), n, -x * per * all | 0, -step * per * all | 0, per * all | 0,
      edge * all + 512 | 0, Math.min(1, wide) * all + 512 | 0, colour);
  }
  // A circle of radius r, drawn `wide` pixels across, and filled if there is a fill.
  function circle(p, px, x, y, r, wide, colour, alpha, fill) {
    const far = r + wide / 2 + 0.5, cap = Math.min(1, wide);
    for (let j = Math.max(0, Math.floor(y - far)); j < Math.min(p.high, y + far); j++) {
      for (let i = Math.max(0, Math.floor(x - far)); i < Math.min(p.wide, x + far); i++) {
        const dx = i + 0.5 - x, dy = j + 0.5 - y, d = Math.sqrt(dx * dx + dy * dy) - r, at = j * p.row + i;
        if (fill != null && d < 0.5) px[at] = mix(px[at], fill, Math.min(1, 0.5 - d) * 256 | 0);
        const on = Math.min(cap, wide / 2 + 0.5 - Math.abs(d));
        if (on > 0) px[at] = mix(px[at], colour, on * alpha * 256 + 0.5 | 0);
      }
    }
  }

  // scale: canvas pixels per unit of W and H.
  function drawNet(c, agent, W, H, scale) {
    const t = theme(), P = t.px;
    if (!agent) {
      c.clearRect(0, 0, W, H);
      c.fillStyle = t.label; c.font = font(14);
      c.fillText('Click an animal on the map to follow it.', 0, H / 2);
      return;
    }
    const b = agent.brain.look(), acts = b.layers, w = b.w, g = agent.brain.geom;
    const p = planNet(g, W, H, scale), { X, Y, X1, Y1, names, seen, chans } = p;
    const px = new Uint32Array(Kernel.M.buffer, p.at * 4, p.row * p.high).fill(P.paper);

    // The links between two layers. Strong ones are thick, and one shows only as
    // far as its source is active. `skip` passes over weights that aren't drawn.
    const links = (from, k, count, skip) => {
      const source = acts[from], ys = Y1[from], to = Y1[from + 1];
      for (let o = 0; o < to.length; o++, k += skip) {
        for (let i = 0; i < count; i++, k++) {
          const mag = Math.min(1, Math.abs(w[k]) / 2);
          const alpha = mag * (0.06 + 0.94 * Math.min(1, Math.abs(source[i])));
          if (alpha < 0.06) continue;
          line(p, X1[from], ys[i], X1[from + 1], to[o], (0.4 + mag * 1.3) * scale, w[k] >= 0 ? P.excite : P.inhibit, alpha * 0.8);
        }
      }
    };
    links(0, g.w1, g.ni, 1);
    links(1, g.w2, g.n1, g.n2 + 1);
    // The memory loops: circles whose strength is each neuron's link to itself.
    for (let o = 0; o < g.n2; o++) {
      const self = w[g.w2 + o * g.row2 + g.n1 + o], mag = Math.min(1, Math.abs(self) / 2);
      circle(p, px, X1[2], Y1[2][o] - 6 * scale, 4.5 * scale, 1.2 * scale, self >= 0 ? P.excite : P.inhibit, 0.15 + 0.7 * mag * Math.abs(b.mem[o]));
    }
    links(2, g.w3, g.n2, 1);

    // Neurons fill in as they become active.
    for (let l = 0; l < 4; l++) {
      const r = (l === 0 ? 2.6 : l === 3 ? 6 : 4) * scale;
      for (let i = 0; i < acts[l].length; i++) {
        const v = acts[l][i], fill = mix(P.rest, v >= 0 ? P.excite : P.inhibit, Math.min(1, Math.abs(v)) * 256 | 0);
        circle(p, px, X1[l], Y1[l][i], r, scale, l === 0 && i < seen ? P.chan[i % chans] : P.rim, 1, fill);
      }
    }
    c.putImageData(new ImageData(new Uint8ClampedArray(px.buffer, px.byteOffset, px.byteLength), p.row), 0, 0);

    c.drawImage(names, 0, 0, names.width / scale, names.height / scale);
    c.textAlign = 'left'; c.textBaseline = 'middle'; c.fillStyle = t.text; c.font = font(13);
    const turn = acts[3][0];
    c.fillText(turn < -0.1 ? 'turn left' : turn > 0.1 ? 'turn right' : 'straight', X[3] + 10, Y[3][0]);
    const go = Math.max(0, Math.min(100, Math.round(50 * (acts[3][1] + 1))));
    c.fillText('run ' + go + '%', X[3] + 10, Y[3][1]);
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

  // Each value averaged with up to `half` neighbours on either side.
  function smooth(list, key, half) {
    const sums = [0];
    for (const v of list) sums.push(sums[sums.length - 1] + v[key]);
    return list.map((_, i) => {
      const from = Math.max(0, i - half), to = Math.min(list.length, i + half + 1);
      return (sums[to] - sums[from]) / (to - from);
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
    const n = 29, s = sprite(type, 0, 0, LOOKS.plain, sex), c = canvas.getContext('2d'), image = c.createImageData(n, n);
    const px = new Uint32Array(image.data.buffer), middle = (n >> 1) * n + (n >> 1);
    const put = (spot, colour) => { // from the map's row length to this one's
      const j = Math.round(spot / ROW);
      px[middle + j * n + spot - j * ROW] = colour;
    };
    s.shade.forEach((spot) => put(spot, (theme().px.ink & 0xffffff | SHADOW << 24) >>> 0));
    s.at.forEach((spot, i) => put(spot, s.colour[i]));
    canvas.width = canvas.height = n;
    c.putImageData(image, 0, 0);
  }

  global.Viz = { drawWorld, drawPortrait, drawStill, drawNet, drawChart, drawTraining };
})(window);
