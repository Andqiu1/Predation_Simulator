/*
 * kernel.js: the heavy arithmetic, and the memory it works in.
 *
 * Nearly all the work in this game is three things. Brains are weighted sums: every
 * animal uses, and then adjusts, some 1,800 connections on every step. Every animal
 * looks around, checking dozens of neighbours against its field of view. And the
 * picture of a brain is a thousand thin lines. Plain JavaScript does these one
 * number at a time, so they run as WebAssembly instead, up to four at a time. The
 * instructions are written out in _kernel.js, which assembles them into the text
 * below.
 *
 * A browser without WebAssembly SIMD uses the JavaScript twins further down.
 * They round every number just as the WebAssembly does (that is what all the
 * frounds are for), so a world grows the same either way, only slower.
 *
 * Pointers and lengths passed to the kernel are in bytes. Positions in M, and
 * what alloc hands out, count numbers of 4 bytes each.
 */
(function (global) {
  'use strict';

  const WASM = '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';
  const fround = Math.fround;

  // ---- the scene -------------------------------------------------------------
  // One block of memory describes whoever is looking, and what they find.
  const SCENE = {
    AX: 0, AY: 1, COS: 2, SIN: 3,       // where they are, and which way they face
    RANGE2: 4, PER: 5, RANGE: 6,        // how far they see: squared, 1 over it, plain
    EDGES: 7,                           // minus the number of sector edges (an integer)
    EDGE: 8,                            // 4 cosines: where sectors end, from ahead outward
    LEFT: 12, RIGHT: 13,                // innermost sector on each side (integers)
    WANTED: 14,                         // the mate key they are looking for (integer)
    MATE: 16, MATE2: 17,                // the nearest such animal (integer), its distance squared
    GAP: 18, GAPX: 19, GAPY: 20,        // from near(): distance to the nearest edge, offset of its centre
    W: 21, H: 22,                       // the arena
    // 24 to 47 are scratch
    VAL: 48,                            // 8 sectors of 4 channels: strength of the best sign
    WHO: 80,                            // the same: which item it was (integers)
    RAYCOS: 112, RAYSIN: 120,           // directions of 8 rays, from straight ahead
    LIST: 128, SPAN: 640,               // circles near them: dx, dy, r squared, distance squared - r squared
    size: 128 + 4 * 640,
  };

  // ---- the same functions in plain JavaScript -------------------------------

  const TOP = fround(7.90738964080810547);
  const P = [-2.76076847742355e-16, 2.00018790482477e-13, -8.60467152213735e-11, 5.12229709037114e-08,
    1.48572235717979e-05, 6.37261928875436e-04, 4.89352455891786e-03].map(fround);
  const Q = [1.19825839466702e-06, 1.18534705686654e-04, 2.26843463243900e-03, 4.89352518554385e-03].map(fround);

  const plain = {
    // y[r] = sum of w[r][i] * x[i]
    layer(w, x, y, rows, row) {
      const M = Kernel.M, n = row >>> 2;
      w >>>= 2; x >>>= 2; y >>>= 2;
      for (let r = 0; r < rows; r++, w += n) {
        let a = fround(0), b = fround(0), c = fround(0), d = fround(0);
        for (let i = 0; i < n; i += 4) {
          a = fround(a + fround(M[x + i] * M[w + i]));
          b = fround(b + fround(M[x + i + 1] * M[w + i + 1]));
          c = fround(c + fround(M[x + i + 2] * M[w + i + 2]));
          d = fround(d + fround(M[x + i + 3] * M[w + i + 3]));
        }
        M[y + r] = fround(fround(a + c) + fround(b + d));
      }
    },
    // p[i] = tanh(p[i])
    squash(p, bytes) {
      const M = Kernel.M;
      p >>>= 2;
      for (const end = p + (bytes >>> 2); p < end; p++) {
        let x = M[p];
        if (x > TOP) x = TOP;
        if (x < -TOP) x = -TOP;
        x = fround(x);
        const s = fround(x * x);
        let n = P[0], d = Q[0];
        for (let k = 1; k < P.length; k++) n = fround(fround(n * s) + P[k]);
        for (let k = 1; k < Q.length; k++) d = fround(fround(d * s) + Q[k]);
        M[p] = fround(fround(x * n) / d);
      }
    },
    // w[r][i] += rate * t[r][i], then t[r][i] = decay * t[r][i] + g[r] * x[i]
    learn(w, t, x, g, rows, row, rate, decay) {
      const M = Kernel.M, n = row >>> 2;
      w >>>= 2; t >>>= 2; x >>>= 2; g >>>= 2;
      rate = fround(rate); decay = fround(decay);
      for (let r = 0; r < rows; r++, w += n, t += n) {
        const s = fround(M[g + r]);
        for (let i = 0; i < n; i++) {
          const v = fround(M[t + i]);
          M[w + i] = fround(fround(M[w + i]) + fround(rate * v));
          M[t + i] = fround(fround(decay * v) + fround(s * fround(M[x + i])));
        }
      }
    },
    // d[i] = (sum over rows of g[r] * w[r][i]) * (1 - h[i]^2)
    back(w, g, h, d, rows, row, bytes) {
      const M = Kernel.M, n = row >>> 2;
      w >>>= 2; g >>>= 2; h >>>= 2; d >>>= 2;
      for (let i = 0; i < bytes >>> 2; i++) {
        let a = fround(0);
        for (let r = 0, k = w + i; r < rows; r++, k += n) a = fround(a + fround(M[g + r] * M[k]));
        const v = fround(M[h + i]);
        M[d + i] = fround(a * fround(1 - fround(v * v)));
      }
    },
    // w springs back toward b and stays within the limit; faded traces become 0
    settle(w, b, t, bytes, keep, limit, dust) {
      const M = Kernel.M;
      w >>>= 2; b >>>= 2; t >>>= 2;
      keep = fround(keep); limit = fround(limit); dust = fround(dust);
      for (let i = 0; i < bytes >>> 2; i++) {
        const v = fround(M[b + i]);
        let u = fround(v + fround(keep * fround(M[w + i] - v)));
        if (u > limit) u = limit;
        if (u < -limit) u = -limit;
        M[w + i] = u;
        if (!(Math.abs(M[t + i]) >= dust)) M[t + i] = 0;
      }
    },

    // Lists the circles in range after `to`, returns the new length, padded
    near(s, x, span, bytes, to) {
      const M = Kernel.M;
      s >>>= 2; x >>>= 2; span >>>= 2; to >>>= 2;
      const DX = s + SCENE.LIST, DY = DX + SCENE.SPAN, R2 = DY + SCENE.SPAN, OUT = R2 + SCENE.SPAN;
      const ax = M[s], ay = M[s + 1], range = M[s + SCENE.RANGE];
      let best = Infinity;
      for (let p = x, end = x + (bytes >>> 2); p < end; p++) {
        const dx = fround(M[p] - ax), dy = fround(M[p + span] - ay), r = M[p + 2 * span];
        const d2 = fround(fround(dx * dx) + fround(dy * dy)), gap = fround(fround(Math.sqrt(d2)) - r);
        if (gap < best) { best = gap; M[s + SCENE.GAPX] = dx; M[s + SCENE.GAPY] = dy; }
        if (gap < range) {
          const r2 = fround(r * r);
          M[DX + to] = dx; M[DY + to] = dy; M[R2 + to] = r2; M[OUT + to] = fround(d2 - r2);
          to++;
        }
      }
      M[s + SCENE.GAP] = best;
      for (; to & 3; to++) { M[DX + to] = 0; M[DY + to] = 0; M[R2 + to] = -1; M[OUT + to] = 1; }
      return to * 4;
    },
    // Obstacle strength down the middle of each sector; clears the other channels
    rays(s, from, bytes) {
      const M = Kernel.M;
      s >>>= 2; from = fround(from);
      const DX = s + SCENE.LIST, DY = DX + SCENE.SPAN, OUT = DY + 2 * SCENE.SPAN, n = bytes >>> 2;
      const ax = M[s], ay = M[s + 1], cos = M[s + SCENE.COS], sin = M[s + SCENE.SIN];
      const right = fround(M[s + SCENE.W] - ax), below = fround(M[s + SCENE.H] - ay);
      const range = M[s + SCENE.RANGE], per = M[s + SCENE.PER];
      for (let h = 0; h < 8; h++) {
        const c = M[s + SCENE.RAYCOS + h], k = M[s + SCENE.RAYSIN + h], at = s + SCENE.VAL + h * 4;
        const dx = fround(fround(cos * c) - fround(sin * k)), dy = fround(fround(sin * c) + fround(cos * k));
        let d = from;
        let t = fround((dx < 0 ? ax : right) / Math.abs(dx));
        if (t < d) d = t;
        t = fround((dy < 0 ? ay : below) / Math.abs(dy));
        if (t < d) d = t;
        for (let j = 0; j < n; j++) {
          const out = M[OUT + j];
          if (out <= 0) continue; // standing in it
          const al = fround(fround(M[DX + j] * dx) + fround(M[DY + j] * dy));
          if (!(al > 0)) continue;
          t = fround(al - fround(Math.sqrt(fround(fround(al * al) - out)))); // NaN if it misses
          if (t < d) d = t;
        }
        M[at] = M[at + 1] = M[at + 2] = 0;
        M[at + 3] = d < range ? fround(1 - fround(d * per)) : 0;
      }
    },
    // The strongest visible sign in each sector and channel, and the nearest mate
    scan(s, x, span, start, cells, cols, rows, rocks) {
      const M = Kernel.M, I = Kernel.I;
      s >>>= 2; x >>>= 2; span >>>= 2; start >>>= 2; cells >>>= 2; cols >>>= 2; rocks >>>= 2;
      const VAL = s + SCENE.VAL, WHO = s + SCENE.WHO, EDGE = s + SCENE.EDGE;
      const DX = s + SCENE.LIST, DY = DX + SCENE.SPAN, R2 = DY + SCENE.SPAN, OUT = R2 + SCENE.SPAN;
      const ax = M[s], ay = M[s + 1], cos = M[s + SCENE.COS], sin = M[s + SCENE.SIN];
      const range2 = M[s + SCENE.RANGE2], per = M[s + SCENE.PER], edges = -I[s + SCENE.EDGES];
      const left = I[s + SCENE.LEFT], right = I[s + SCENE.RIGHT], wanted = I[s + SCENE.WANTED];
      const hidden = (dx, dy, d2) => {
        for (let j = 0; j < rocks; j++) {
          const rx = M[DX + j], ry = M[DY + j], al = fround(fround(rx * dx) + fround(ry * dy));
          if (al <= 0) { if (M[OUT + j] <= 0) return true; continue; }
          if (al >= d2) {
            const ex = fround(rx - dx), ey = fround(ry - dy);
            if (fround(fround(ex * ex) + fround(ey * ey)) <= M[R2 + j]) return true;
          } else {
            const off = fround(fround(rx * dy) - fround(ry * dx));
            if (fround(off * off) <= fround(M[R2 + j] * d2)) return true;
          }
        }
        return false;
      };
      for (; rows > 0; rows--, start += cols) {
        const end = I[start + cells];
        // In fours, like the WebAssembly, which may look at a few past the end.
        for (let i = I[start]; i < end; i += 4) {
          for (let p = x + i; p < x + i + 4; p++) {
            const dx = fround(M[p] - ax), dy = fround(M[p + span] - ay);
            const d2 = fround(fround(dx * dx) + fround(dy * dy));
            if (!(d2 <= range2 && d2 > 0)) continue; // too far, or itself
            if (I[p + 4 * span] === wanted && d2 < M[s + SCENE.MATE2]) { M[s + SCENE.MATE2] = d2; I[s + SCENE.MATE] = p - x; }
            const d = fround(Math.sqrt(d2)), u = fround(fround(dx * cos) + fround(dy * sin)); // u: how far ahead
            let k = 0;
            for (let e = 0; e < 4; e++) if (u < fround(d * M[EDGE + e])) k++;
            if (k >= edges) continue; // out of view
            const v = fround(fround(dy * cos) - fround(dx * sin)); // v: how far to the right
            const at = (v < 0 ? left - k : right + k) * 4 + I[p + 3 * span];
            let q = fround(M[p + 2 * span] * fround(1 - fround(d * per)));
            if (!(q < 1)) q = 1;
            if (q <= M[VAL + at] || (rocks && hidden(dx, dy, d2))) continue;
            M[VAL + at] = q;
            I[WHO + at] = p - x;
          }
        }
      }
    },

    // A straight line with soft edges, over some rows of pixels. All whole numbers
    line(p, row, rows, x, step, lo, hi, n, e, down, per, edge, cap, colour) {
      const I = Kernel.I, rb = colour & 0xff00ff, g = colour & 0x00ff00;
      p >>>= 2; row >>>= 2;
      for (; rows > 0; rows--, p += row, x += step, e += down) {
        let i = x >> 16;
        if (i < lo) i = lo;
        if (i > hi) i = hi;
        let d = e + i * per;
        for (let at = p + i, k = 4 * n; k > 0; k--, at++, d += per) {
          let a = edge - (d < 0 ? -d : d);
          if (a < 1024) continue; // nothing of it
          a = (a > cap ? cap : a) >> 10;
          const b = 256 - a, was = I[at];
          I[at] = 0xff000000 | (Math.imul(was & 0xff00ff, b) + Math.imul(rb, a) + 0x800080) >>> 8 & 0xff00ff
            | (Math.imul(was & 0x00ff00, b) + Math.imul(g, a) + 0x008000) >>> 8 & 0x00ff00;
        }
      }
    },
  };

  // ---- memory ----------------------------------------------------------------

  const PAGE = 16384;       // numbers in one 64 KB page of WebAssembly memory
  const spare = new Map();  // blocks given back, by size
  let mem = null, top = 0;

  function grow(need) {
    const have = Kernel.M.length;
    const pages = Math.ceil(Math.max(need - have, have / 2) / PAGE);
    if (mem) {
      mem.grow(pages); // detaches the old view
      view(mem.buffer);
    } else {
      const m = new Float32Array(have + pages * PAGE);
      m.set(Kernel.M);
      view(m.buffer);
    }
  }
  function view(buffer) {
    Kernel.M = new Float32Array(buffer);
    Kernel.I = new Int32Array(buffer);
  }

  const Kernel = {
    M: null,       // all of the memory. Look it up afresh after any alloc
    I: null,       // the same memory, read as integers
    SCENE,
    fast: null,    // the WebAssembly functions, if this browser can run them
    plain,

    // A block of n zeroed numbers, n a multiple of 4.
    alloc(n) {
      const list = spare.get(n);
      let at;
      if (list && list.length) at = list.pop();
      else {
        at = top;
        top += n;
        if (top > Kernel.M.length) grow(top);
      }
      Kernel.M.fill(0, at, at + n);
      return at;
    },
    free(at, n) {
      const list = spare.get(n);
      if (list) list.push(at); else spare.set(n, [at]);
    },
    // Switch between the two versions (for the tests).
    use(set) { Object.assign(Kernel, set); },
  };

  try {
    const bytes = Uint8Array.from(atob(WASM), (ch) => ch.charCodeAt(0));
    if (WebAssembly.validate(bytes)) {
      const m = new WebAssembly.Memory({ initial: 32 });
      const run = new WebAssembly.Instance(new WebAssembly.Module(bytes), { js: { mem: m } }).exports;
      mem = m;
      Kernel.fast = {};
      for (const name of Object.keys(plain)) Kernel.fast[name] = run[name];
    }
  } catch (e) { /* no WebAssembly here: the twins will do */ }
  view(mem ? mem.buffer : new ArrayBuffer(32 * PAGE * 4));
  Kernel.use(Kernel.fast || plain);

  global.Kernel = Kernel;
})(window);
