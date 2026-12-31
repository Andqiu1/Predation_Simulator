/*
 * terrain.js — makes the land.
 *
 * Everything follows from one height field, as it would outdoors. Water gathers
 * in the hollows and creeps along the valley floor, so that is where marsh is.
 * Rock breaks through on the high ground, in outcrops that share the map's
 * grain and shed a few loose boulders downhill. Soil is richest low down and
 * beside water, so plants (and whatever eats them) collect there.
 *
 * Rock and marsh are stored as overlapping circles, which keeps collision and
 * line of sight cheap; the drawing joins each group into one irregular shape.
 */
(function (global) {
  'use strict';

  function hash(ix, iy, seed) {
    let h = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ seed;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }
  // Smooth value noise in [0, 1).
  function noise(x, y, seed) {
    const ix = Math.floor(x), iy = Math.floor(y);
    let fx = x - ix, fy = y - iy;
    fx = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
    fy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
    const a = hash(ix, iy, seed), b = hash(ix + 1, iy, seed);
    const c = hash(ix, iy + 1, seed), d = hash(ix + 1, iy + 1, seed);
    return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
  }
  // The same noise along a row: out[i] = noise((i * step) / wave + shift, y, seed).
  // Neighbours mostly share the corners they lie between, so look those up only
  // when they change.
  function noiseRow(out, step, wave, shift, y, seed) {
    const iy = Math.floor(y);
    let fy = y - iy, last = NaN, a = 0, b = 0, c = 0, d = 0;
    fy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
    for (let i = 0; i < out.length; i++) {
      const x = (i * step) / wave + shift, ix = Math.floor(x);
      if (ix !== last) {
        if (ix === last + 1) { a = b; c = d; } else { a = hash(ix, iy, seed); c = hash(ix, iy + 1, seed); }
        b = hash(ix + 1, iy, seed); d = hash(ix + 1, iy + 1, seed);
        last = ix;
      }
      let fx = x - ix;
      fx = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
      out[i] = a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
    }
  }
  const height = (x, y, s) =>
    0.62 * noise(x / 310, y / 310, s) + 0.27 * noise(x / 140 + 9, y / 140, s + 1) + 0.11 * noise(x / 62, y / 62 + 5, s + 2);

  // height() at every point of a grid `step` apart, row after row.
  function heights(cols, rows, step, s) {
    const out = new Float32Array(cols * rows), n1 = new Float64Array(cols), n2 = new Float64Array(cols), n3 = new Float64Array(cols);
    for (let j = 0; j < rows; j++) {
      const y = j * step;
      noiseRow(n1, step, 310, 0, y / 310, s);
      noiseRow(n2, step, 140, 9, y / 140, s + 1);
      noiseRow(n3, step, 62, 0, y / 62 + 5, s + 2);
      for (let i = 0; i < cols; i++) out[j * cols + i] = 0.62 * n1[i] + 0.27 * n2[i] + 0.11 * n3[i];
    }
    return out;
  }

  function slope(x, y, s) {
    const e = 8;
    return [height(x + e, y, s) - height(x - e, y, s), height(x, y + e, s) - height(x, y - e, s)];
  }

  // Draws from NN.random, so the world's seed decides everything.
  function generate(cfg) {
    const W = cfg.width, H = cfg.height, R = NN.random;
    const seed = (R() * 4294967296) | 0;
    const rocks = [], hazards = [];
    const between = (a, b) => a + R() * (b - a);
    // Best of n random spots by score(x, y); null scores are not allowed.
    const choose = (n, pad, score) => {
      let best = null, top = -Infinity;
      for (let i = 0; i < n; i++) {
        const x = between(pad, W - pad), y = between(pad, H - pad), v = score(x, y);
        if (v != null && v > top) { top = v; best = { x, y }; }
      }
      return best;
    };
    const clear = (list, x, y, gap) => list.every((c) => Math.hypot(c.x - x, c.y - y) > c.radius + gap);

    // Marsh: start in a hollow, then creep along the valley floor (across the
    // slope, sagging downhill), widening where the ground is lowest.
    const pools = cfg.thirst ? Math.max(1, cfg.numHazards) : cfg.numHazards; // thirst needs water
    for (let m = 0; m < pools; m++) {
      const at = choose(26, 10, (x, y) => (clear(hazards, x, y, 90) ? -height(x, y, seed) : null));
      if (!at) continue;
      let { x, y } = at, dir = between(0, TWO_PI);
      const n = 4 + ((R() * 5) | 0), girth = between(0.75, 1.25);
      for (let k = 0; k < n; k++) {
        const taper = 1 - 0.55 * Math.abs((2 * k) / (n - 1) - 1);
        const radius = Math.max(11, 33 * girth * taper * between(0.8, 1.15));
        hazards.push({ x, y, radius });
        const [gx, gy] = slope(x, y, seed), steep = Math.hypot(gx, gy) || 1;
        let vx = Math.cos(dir) - (1.1 * gx) / steep, vy = Math.sin(dir) - (1.1 * gy) / steep;
        const v = Math.hypot(vx, vy) || 1;
        vx /= v; vy /= v;
        dir = Math.atan2(vy, vx) + between(-0.5, 0.5);
        x += vx * radius * 0.95; y += vy * radius * 0.95;
        if (x < -10 || y < -10 || x > W + 10 || y > H + 10) break;
      }
    }

    // Rock: outcrops on high ground, all striking in roughly one direction.
    const grain = between(0, Math.PI);
    const addRock = (x, y, radius) => {
      if (x < 4 || y < 4 || x > W - 4 || y > H - 4) return false;
      rocks.push({ x, y, radius });
      return true;
    };
    for (let o = 0; o < cfg.numRocks; o++) {
      const at = choose(14, 24, (x, y) =>
        (clear(rocks, x, y, 62) && clear(hazards, x, y, 22) ? height(x, y, seed) : null));
      if (!at) continue;
      const size = R();
      if (size < 0.3) { addRock(at.x, at.y, between(9, 17)); continue; }  // a lone tor
      const n = 2 + ((R() * (size > 0.75 ? 4 : 2)) | 0);
      let { x, y } = at, dir = grain + between(-0.35, 0.35);
      let radius = between(14, 24);
      for (let k = 0; k < n; k++) {
        if (!addRock(x, y, radius)) break;
        const next = Math.max(8, radius * between(0.65, 1.1));
        const step = (radius + next) * between(0.55, 0.72);
        x += Math.cos(dir) * step; y += Math.sin(dir) * step;
        dir += between(-0.45, 0.45);
        radius = next;
      }
      if (R() < 0.55) { // scree: a loose block or two below the outcrop
        const [gx, gy] = slope(at.x, at.y, seed), v = Math.hypot(gx, gy) || 1;
        const far = between(46, 64);
        addRock(at.x - (gx / v) * far + between(-12, 12), at.y - (gy / v) * far + between(-12, 12), between(5, 9));
      }
    }
    return { seed, rocks, hazards };
  }

  // How well plants grow at a spot, 0..1.
  function fertility(land, x, y) {
    let wet = 0;
    for (const h of land.hazards) {
      const dx = h.x - x, dy = h.y - y, far = h.radius + 70, d2 = dx * dx + dy * dy;
      if (d2 >= far * far) continue;
      const d = Math.sqrt(d2) - h.radius;
      wet = Math.max(wet, d < 0 ? 1 : 1 - d / 70);
    }
    const low = 1 - (height(x, y, land.seed) - 0.3) / 0.4;
    const patch = noise(x / 95 + 31, y / 95 + 17, land.seed + 7) - 0.5;
    return Math.max(0, Math.min(1, 0.5 * low + 0.3 * wet + 0.9 * patch + 0.12));
  }

  global.Terrain = { generate, fertility, height, heights, noise, noiseRow };
})(window);
