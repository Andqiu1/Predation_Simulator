/*
 * nn.js — the brain, its genome, and how both change.
 *
 * Every animal runs a small recurrent network: inputs → hidden 1 → hidden 2 →
 * [steer, throttle], where hidden 2 also hears its own previous state. That
 * loop is a short-term memory: an animal can remember what it was chasing after
 * it slips behind a rock. A linear critic reads hidden 2 and predicts how well
 * things are about to go; only the learning rule uses it.
 *
 * Brains change on two timescales:
 *   - Across lives: parents' genomes are crossed neuron by neuron and mutated.
 *     Each genome carries its own mutation size and learning speed, so those
 *     evolve too.
 *   - Within a life: an actor-critic with eligibility traces (see `learn`).
 *
 * Genome layout: [network weights | critic weights | 2 meta genes].
 * No dependencies.
 */
(function (global) {
  'use strict';

  // ---- seeded randomness ---------------------------------------------------
  // The whole simulation draws from one seedable stream, so a world can be
  // recreated from its seed and a saved one resumes exactly where it stopped.

  let rngState = (Math.random() * 4294967296) >>> 0;
  function random() {
    rngState = (rngState + 0x6D2B79F5) >>> 0;
    let t = rngState;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  const getSeed = () => rngState;
  const setSeed = (s) => { rngState = s >>> 0; };

  function randn() {
    let u = 0, v = 0;
    while (u === 0) u = random();
    while (v === 0) v = random();
    return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  }

  // ---- genome geometry -----------------------------------------------------

  const META = 2; // [log mutation-size multiplier, log learning-rate multiplier]
  const LIMIT = 6;

  // Offsets of each block inside the flat genome, cached per layer shape.
  const geomCache = {};
  function geometry(layers) {
    const key = layers.join();
    if (geomCache[key]) return geomCache[key];
    const [ni, n1, n2, no] = layers;
    const g = { ni, n1, n2, no };
    g.w1 = 0;
    g.w2 = g.w1 + n1 * (ni + 1);      // each neuron: its incoming weights, then bias
    g.row2 = n1 + n2 + 1;             // hidden 2 also reads its own last state
    g.w3 = g.w2 + n2 * g.row2;
    g.critic = g.w3 + no * (n2 + 1);
    g.meta = g.critic + n2 + 1;
    g.length = g.meta + META;
    // Start index of every neuron's gene block, for neuron-wise crossover.
    g.blocks = [];
    for (let o = 0; o < n1; o++) g.blocks.push(g.w1 + o * (ni + 1));
    for (let o = 0; o < n2; o++) g.blocks.push(g.w2 + o * g.row2);
    for (let o = 0; o < no; o++) g.blocks.push(g.w3 + o * (n2 + 1));
    g.blocks.push(g.critic, g.meta, g.length);
    return (geomCache[key] = g);
  }
  const genomeLength = (layers) => geometry(layers).length;

  // ---- the network ---------------------------------------------------------

  class NeuralNet {
    constructor(layers) {
      this.layers = layers.slice();
      const g = (this.geom = geometry(layers));
      this.w = new Float32Array(g.length);
      // Scale initial weights by fan-in so fresh neurons start responsive
      // instead of pinned at ±1 where neither learning nor mutation can move them.
      const fill = (at, n, fan, gain) => {
        const s = gain / Math.sqrt(fan);
        for (let k = 0; k < n; k++) this.w[at + k] = randn() * s;
      };
      fill(g.w1, g.n1 * (g.ni + 1), g.ni, 2.2);
      fill(g.w2, g.n2 * g.row2, g.row2, 1.6);
      fill(g.w3, g.no * (g.n2 + 1), g.n2, 1.6);
      this.birth = this.w.slice();
      this.activations = layers.map((n) => new Float32Array(n));
      this.mem = new Float32Array(g.n2);    // hidden 2 one step ago
      this.noise = new Float32Array(g.no);
      this.trace = null;                    // allocated on first learning step
      this.value = 0;                       // critic's estimate for this step
      this.primed = false;                  // is there a previous step to learn from?
      this.age = 0;                         // learning steps, for trace housekeeping
      this.plasticity = 0;                  // how far the weights are from birth, summed
    }

    // One step of thought. sigma > 0 adds exploration to the two outputs.
    forward(input, sigma) {
      const g = this.geom, w = this.w;
      const A = this.activations, x = A[0], h1 = A[1], h2 = A[2], out = A[3];
      const { ni, n1, n2, no } = g;
      for (let i = 0; i < ni; i++) x[i] = input[i];
      let k = 0;
      for (let o = 0; o < n1; o++) {
        let s = 0;
        for (let i = 0; i < ni; i++) s += w[k++] * x[i];
        h1[o] = Math.tanh(s + w[k++]);
      }
      const mem = this.mem;
      mem.set(h2);
      for (let o = 0; o < n2; o++) {
        let s = 0;
        for (let i = 0; i < n1; i++) s += w[k++] * h1[i];
        for (let i = 0; i < n2; i++) s += w[k++] * mem[i];
        h2[o] = Math.tanh(s + w[k++]);
      }
      for (let o = 0; o < no; o++) {
        let s = 0;
        for (let i = 0; i < n2; i++) s += w[k++] * h2[i];
        const mean = Math.tanh(s + w[k++]);
        const e = sigma ? randn() * sigma : 0;
        this.noise[o] = e;
        out[o] = mean + e;
      }
      return out;
    }

    // ---- lifetime learning ------------------------------------------------
    //
    // Call right after forward(), with the reward earned since the previous
    // forward(). The critic's surprise
    //     δ = reward + γ·V(now) − V(before)
    // says whether the last moments went better or worse than expected, and
    // every weight moves along its eligibility trace by that much. The traces
    // hold the exact (backpropagated) gradient of the exploration tried so far,
    // so a catch credits the whole approach. A weak spring pulls weights back
    // to the inborn genome, which stops unlucky animals drifting into nonsense.
    learn(reward, p) {
      const g = this.geom, w = this.w;
      const { ni, n1, n2, no } = g;
      const A = this.activations, x = A[0], h1 = A[1], h2 = A[2], out = A[3];
      if (!this.trace) this.trace = new Float32Array(g.meta);
      const T = this.trace;

      let v = w[g.critic + n2];
      for (let i = 0; i < n2; i++) v += w[g.critic + i] * h2[i];

      if (this.primed) {
        let d = reward + p.gamma * v - this.value;
        if (d > 1) d = 1; else if (d < -1) d = -1;
        const rate = p.rate * Math.exp(w[g.meta + 1]) * d;
        for (let i = 0; i < g.critic; i++) w[i] += rate * T[i];
        const cr = p.criticRate * d;
        for (let i = g.critic; i < g.meta; i++) w[i] += cr * T[i];
      }

      // Housekeeping every 16 steps, since it touches every weight: the spring,
      // the weight limit, and flushing traces that have faded to (slow,
      // denormal) almost-nothing.
      if (++this.age % 16 === 0) {
        const spring = 16 * p.anchor, birth = this.birth;
        let drift = 0;
        for (let i = 0; i < g.critic; i++) {
          if (T[i] < 1e-9 && T[i] > -1e-9) T[i] = 0;
          const d = (w[i] - birth[i]) * (1 - spring);
          const nw = birth[i] + d;
          w[i] = nw > LIMIT ? LIMIT : nw < -LIMIT ? -LIMIT : nw;
          drift += Math.abs(d);
        }
        this.plasticity = drift;
      }
      // Fold this step's gradient into the traces.
      const decay = p.trace;
      const d2 = this._d2 || (this._d2 = new Float32Array(n2));
      const d1 = this._d1 || (this._d1 = new Float32Array(n1));
      d2.fill(0); d1.fill(0);
      let k = g.w3;
      for (let o = 0; o < no; o++) {
        const mean = out[o] - this.noise[o];
        const go = this.noise[o] * (1 - mean * mean);
        for (let i = 0; i < n2; i++) { d2[i] += go * w[k]; T[k] = decay * T[k] + go * h2[i]; k++; }
        T[k] = decay * T[k] + go; k++;
      }
      k = g.w2;
      for (let o = 0; o < n2; o++) {
        const go = d2[o] * (1 - h2[o] * h2[o]);
        for (let i = 0; i < n1; i++) { d1[i] += go * w[k]; T[k] = decay * T[k] + go * h1[i]; k++; }
        for (let i = 0; i < n2; i++) { T[k] = decay * T[k] + go * this.mem[i]; k++; }
        T[k] = decay * T[k] + go; k++;
      }
      k = g.w1;
      for (let o = 0; o < n1; o++) {
        const go = d1[o] * (1 - h1[o] * h1[o]);
        for (let i = 0; i < ni; i++) { T[k] = decay * T[k] + go * x[i]; k++; }
        T[k] = decay * T[k] + go; k++;
      }
      for (let i = 0; i < n2; i++) T[g.critic + i] = decay * T[g.critic + i] + h2[i];
      T[g.critic + n2] = decay * T[g.critic + n2] + 1;

      this.value = v;
      this.primed = true;
    }

    // Drop any half-finished learning step (learning was switched off).
    forget() { this.primed = false; if (this.trace) this.trace.fill(0); }

    toGenome() { return this.w.slice(); }

    // What children inherit: the inborn genome plus a share of what was learned.
    heritable(share) {
      const out = this.birth.slice();
      for (let i = 0; i < out.length; i++) out[i] += share * (this.w[i] - out[i]);
      return out;
    }

    fromGenome(g) {
      this.w.set(g);
      this.birth.set(g);
      return this;
    }
  }

  // ---- evolution -----------------------------------------------------------

  // Neuron-wise crossover: each neuron comes whole from one parent. Mixing
  // single weights breaks up circuits that only work together.
  function crossover(a, b, layers) {
    const child = new Float32Array(a.length);
    const bl = geometry(layers).blocks;
    for (let n = 0; n + 1 < bl.length; n++) {
      const src = random() < 0.5 ? a : b;
      for (let i = bl[n]; i < bl[n + 1]; i++) child[i] = src[i];
    }
    return child;
  }

  // Self-adaptive mutation, in place: the genome's own meta gene scales its
  // step size, and drifts first so good step sizes hitch-hike on good brains.
  function mutate(g, rate, amount, layers) {
    const geo = geometry(layers);
    const nudge = (i, s, lo, hi) => { g[i] = Math.max(lo, Math.min(hi, g[i] + randn() * s)); };
    nudge(geo.meta, 0.15, -1.6, 0.7);
    nudge(geo.meta + 1, 0.15, -1.5, 1);
    const sd = amount * Math.exp(g[geo.meta]);
    for (let i = 0; i < geo.critic; i++) { // critic weights are learned, not mutated
      if (random() < rate) nudge(i, sd, -LIMIT, LIMIT);
    }
    return g;
  }

  // Fit a genome evolved with fewer senses to today's network. New inputs start
  // unconnected, so the brain acts exactly as it did before. Returns null if
  // the genome can't be made to fit.
  function adapt(g, layers) {
    if (g.length === genomeLength(layers)) return g;
    const [ni, n1, n2, no] = layers;
    const was = ni - (genomeLength(layers) - g.length) / n1;
    if (!Number.isInteger(was) || was < 1 || was > ni) return null;
    const a = geometry([was, n1, n2, no]), b = geometry(layers), out = new Float32Array(b.length);
    for (let o = 0; o < n1; o++) {
      const from = o * (was + 1), to = o * (ni + 1);
      for (let i = 0; i < was; i++) out[to + i] = g[from + i];
      out[to + ni] = g[from + was];
    }
    for (let i = 0; i < a.length - a.w2; i++) out[b.w2 + i] = g[a.w2 + i];
    return out;
  }

  // ---- compact text form (pre-trained file and exported worlds) -------------

  function encode(f32) {
    const q = new Int16Array(f32.length);
    for (let i = 0; i < q.length; i++) q[i] = Math.max(-32767, Math.min(32767, Math.round(f32[i] * 4096)));
    return bytesToText(new Uint8Array(q.buffer));
  }
  function decode(text) {
    const q = new Int16Array(textToBytes(text).buffer);
    const f = new Float32Array(q.length);
    for (let i = 0; i < f.length; i++) f[i] = q[i] / 4096;
    return f;
  }
  function bytesToText(u8) {
    let s = '';
    for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192));
    return btoa(s);
  }
  function textToBytes(text) {
    const s = atob(text), u8 = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i);
    return u8;
  }

  global.NN = {
    NeuralNet, crossover, mutate, random, randn, getSeed, setSeed,
    genomeLength, geometry, adapt, encode, decode, bytesToText, textToBytes,
  };
})(window);
