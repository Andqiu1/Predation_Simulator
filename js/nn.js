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
 * A living brain keeps its numbers in the kernel's memory (kernel.js), laid out
 * for speed; genomes and saves are plain Float32Arrays in the order above.
 */
(function (global) {
  'use strict';

  const K = global.Kernel;

  // ---- seeded randomness ---------------------------------------------------
  // The whole simulation draws from one seedable stream, so a world can be
  // recreated from its seed and a saved one resumes exactly where it stopped.

  const rng = new Int32Array(1);
  rng[0] = Math.random() * 4294967296;
  function random() {
    let t = (rng[0] = rng[0] + 0x6D2B79F5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  const getSeed = () => rng[0] >>> 0;
  const setSeed = (s) => { rng[0] = s; };

  function randn() {
    let u = 0, v = 0;
    while (u === 0) u = random();
    while (v === 0) v = random();
    return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  }
  // Two independent normal numbers for the price of one, left in `pair`.
  const pair = new Float64Array(2);
  function randnPair() {
    let u = 0;
    while (u === 0) u = random();
    const r = Math.sqrt(-2.0 * Math.log(u)), t = 2.0 * Math.PI * random();
    pair[0] = r * Math.cos(t);
    pair[1] = r * Math.sin(t);
  }

  // ---- genome geometry -----------------------------------------------------

  const META = 2; // [log mutation-size multiplier, log learning-rate multiplier]
  const LIMIT = 6;
  const four = (n) => (n + 3) & ~3; // round up to a multiple of 4

  // Offsets of each block inside the flat genome, and inside a brain's block of
  // kernel memory, cached per layer shape.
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

    // In memory, one row of weights per neuron, padded with zeros to a multiple
    // of 4 numbers, and empty rows added until each layer has a multiple of 4.
    // The critic sits below the outputs, since it reads the same layer.
    g.len1 = four(ni + 1); g.len2 = four(g.row2); g.len3 = four(n2 + 1); // row lengths
    g.rows1 = four(n1); g.rows2 = four(n2); g.rows3 = four(no + 1);
    g.m2 = g.rows1 * g.len1;                    // where layer 2's rows start
    g.m3 = g.m2 + g.rows2 * g.len2;
    g.net = g.m3 + g.rows3 * g.len3;
    let at = 0;
    const take = (n) => { const was = at; at += n; return was; };
    take(g.net);                                // the weights now
    g.trace = take(g.net);                      // their traces
    g.birth = take(g.net);                      // the weights at birth
    g.x = take(g.len1);                         // the senses, then 1 for the bias
    g.y2 = take(g.len2);                        // hidden 1, the memory, 1
    g.y3 = take(g.len3);                        // hidden 2, 1
    g.out = take(g.rows3);                      // steer, throttle, the critic
    g.g3 = take(g.rows3); g.g2 = take(g.rows2); g.g1 = take(g.rows1); // gradients
    g.size = at;
    // Where each gene (but the meta genes) sits among the padded rows.
    g.map = new Int32Array(g.meta);
    for (let n = 0; n + 2 < g.blocks.length; n++) {
      const row = n < n1 ? n * g.len1
        : n < n1 + n2 ? g.m2 + (n - n1) * g.len2 : g.m3 + (n - n1 - n2) * g.len3;
      for (let i = g.blocks[n]; i < g.blocks[n + 1]; i++) g.map[i] = row + i - g.blocks[n];
    }
    g.result = new Float32Array(no); // what forward() returns
    return (geomCache[key] = g);
  }
  const genomeLength = (layers) => geometry(layers).length;

  // A fresh random genome. Weights are scaled by fan-in so new neurons start
  // responsive, instead of pinned at ±1 where neither learning nor mutation can
  // move them.
  function randomGenome(layers) {
    const g = geometry(layers), out = new Float32Array(g.length);
    const fill = (at, n, fan, gain) => {
      const s = gain / Math.sqrt(fan);
      for (let k = 0; k < n; k++) out[at + k] = randn() * s;
    };
    fill(g.w1, g.n1 * (g.ni + 1), g.ni, 2.2);
    fill(g.w2, g.n2 * g.row2, g.row2, 1.6);
    fill(g.w3, g.no * (g.n2 + 1), g.n2, 1.6);
    return out;
  }
  // Pass over the random numbers a fresh genome would take, two for each weight.
  // The generator's state moves on by the same amount every time, so it can jump.
  function skipGenome(layers) { rng[0] += Math.imul(2 * geometry(layers).critic, 0x6D2B79F5); }

  // ---- the network ---------------------------------------------------------

  // Brains that are dropped without free() (a world that was closed, say) give
  // their memory back once the browser notices they are gone.
  const lost = typeof FinalizationRegistry === 'function'
    ? new FinalizationRegistry((b) => K.free(b.at, b.size)) : null;

  class NeuralNet {
    // Without a genome the brain starts out random.
    constructor(layers, genome) {
      const g = (this.geom = geometry(layers));
      this.at = K.alloc(g.size);            // where its block starts
      this.ear = this.at + g.x;             // and where its senses go
      if (lost) lost.register(this, { at: this.at, size: g.size }, this);
      K.M[this.ear + g.ni] = 1;             // the bias each neuron of layer 1 reads
      this.guess = 0;                       // critic's estimate for this step
      this.value = 0;                       // and for the one before
      this.primed = false;                  // is there a previous step to learn from?
      this.age = 0;                         // learning steps, for housekeeping
      this.fromGenome(genome || randomGenome(layers));
    }

    // Give the memory back. The brain can't be used afterwards.
    free() {
      if (this.at < 0) return;
      if (lost) lost.unregister(this);
      K.free(this.at, this.geom.size);
      this.at = -1;
    }

    // One step of thought. sigma > 0 adds exploration to the outputs. `input` can
    // be null if the senses are already in memory, from `ear` on. The array it
    // returns is reused by the next call.
    forward(input, sigma) {
      const g = this.geom, M = K.M, at = this.at, B = at * 4;
      const { ni, n1, n2, no, x, y2, y3, out, g3, result } = g;
      if (input) for (let i = 0; i < ni; i++) M[at + x + i] = input[i];
      K.layer(B, B + x * 4, B + y2 * 4, g.rows1, g.len1 * 4);
      K.squash(B + y2 * 4, g.rows1 * 4);
      // Beside hidden 1, hidden 2 hears itself one step ago.
      for (let i = 0; i < n2; i++) M[at + y2 + n1 + i] = M[at + y3 + i];
      M[at + y2 + n1 + n2] = 1;
      K.layer(B + g.m2 * 4, B + y2 * 4, B + y3 * 4, g.rows2, g.len2 * 4);
      K.squash(B + y3 * 4, g.rows2 * 4);
      M[at + y3 + n2] = 1;
      K.layer(B + g.m3 * 4, B + y3 * 4, B + out * 4, g.rows3, g.len3 * 4);
      this.guess = M[at + out + no];
      K.squash(B + out * 4, g.rows3 * 4);
      for (let o = 0; o < no; o++) {
        if (sigma && !(o & 1)) randnPair();
        const mean = M[at + out + o], e = sigma ? pair[o & 1] * sigma : 0;
        M[at + g3 + o] = e * (1 - mean * mean); // the gradient learn() starts from
        result[o] = M[at + out + o] = mean + e;
      }
      return result;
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
      const g = this.geom, W = this.at * 4, T = W + g.trace * 4, fade = p.trace;
      const { n1, n2, no } = g, l1 = g.len1 * 4, l2 = g.len2 * 4, l3 = g.len3 * 4;
      const x = W + g.x * 4, y2 = W + g.y2 * 4, y3 = W + g.y3 * 4;
      const g1 = W + g.g1 * 4, g2 = W + g.g2 * 4, g3 = W + g.g3 * 4;
      const m2 = g.m2 * 4, m3 = g.m3 * 4, critic = m3 + no * l3;

      let rate = 0, criticRate = 0;
      if (this.primed) {
        let d = reward + p.gamma * this.guess - this.value;
        if (d > 1) d = 1; else if (d < -1) d = -1;
        rate = p.rate * this.pace * d;
        criticRate = p.criticRate * d;
      }
      // Top layer first: each layer's gradients come from the one above.
      K.learn(W + m3, T + m3, y3, g3, no, l3, rate, fade);
      K.learn(W + critic, T + critic, y3, y3 + n2 * 4, 1, l3, criticRate, fade); // its gradient is 1
      K.back(W + m3, g3, y3, g2, no, l3, g.rows2 * 4);
      K.learn(W + m2, T + m2, y2, g2, n2, l2, rate, fade);
      K.back(W + m2, g2, y2, g1, n2, l2, g.rows1 * 4);
      K.learn(W, T, x, g1, n1, l1, rate, fade);
      // Housekeeping touches every weight, so it happens every 16 steps: the pull
      // toward birth, the weight limit, and clearing traces that have faded away.
      if (++this.age % 16 === 0) K.settle(W, W + g.birth * 4, T, critic, 1 - 16 * p.anchor, LIMIT, 1e-9);

      this.value = this.guess;
      this.primed = true;
    }

    // Drop any half-finished learning step (learning was switched off).
    forget() {
      const { trace, net } = this.geom;
      this.primed = false;
      K.M.fill(0, this.at + trace, this.at + trace + net);
    }

    // ---- getting numbers in and out ---------------------------------------

    // Copy genes from (or to) one of the block's padded sets of rows. The meta
    // genes come along if there is room for them.
    _read(set, out) {
      const { map, meta } = this.geom, M = K.M, at = this.at + set;
      for (let i = 0; i < meta; i++) out[i] = M[at + map[i]];
      for (let i = meta; i < out.length; i++) out[i] = this.metaGenes[i - meta];
      return out;
    }
    _write(set, from) {
      const { map, meta } = this.geom, M = K.M, at = this.at + set;
      for (let i = 0; i < meta; i++) M[at + map[i]] = from[i];
    }
    // Each of these is a fresh copy.
    get w() { return this._read(0, new Float32Array(this.geom.length)); }
    get birth() { return this._read(this.geom.birth, new Float32Array(this.geom.length)); }
    get trace() { return this._read(this.geom.trace, new Float32Array(this.geom.meta)); }

    toGenome() { return this.w; }

    fromGenome(genes) {
      const g = this.geom;
      this._write(0, genes);
      this._write(g.birth, genes);
      this.metaGenes = Float32Array.from(genes.subarray(g.meta));
      this.pace = Math.exp(this.metaGenes[1]);         // its own learning speed
      return this;
    }

    // What children inherit: the inborn genome plus a share of what was learned.
    heritable(share) {
      const out = this.birth, now = this.w;
      for (let i = 0; i < out.length; i++) out[i] += share * (now[i] - out[i]);
      return out;
    }

    // How far the weights have moved since birth, summed.
    get plasticity() {
      const { map, critic, birth } = this.geom, M = K.M, at = this.at;
      let sum = 0;
      for (let i = 0; i < critic; i++) { const k = at + map[i]; sum += Math.abs(M[k] - M[k + birth]); }
      return sum;
    }

    // Everything the last step of thought left behind, for drawing.
    look() {
      const { ni, n1, n2, no, x, y2, y3, out } = this.geom, at = this.at;
      const part = (from, n) => K.M.slice(at + from, at + from + n);
      return { w: this.w, mem: part(y2 + n1, n2), layers: [part(x, ni), part(y2, n1), part(y3, n2), part(out, no)] };
    }

    // The state a saved world keeps. `room` hands out arrays to put it in.
    save(room) {
      const { n2, y3, birth, trace, length, meta } = this.geom, at = this.at + y3, h2 = room(n2);
      for (let i = 0; i < n2; i++) h2[i] = K.M[at + i];
      return {
        w: this._read(0, room(length)), birth: this._read(birth, room(length)), h2,
        trace: this.age ? this._read(trace, room(meta)) : null,
        age: this.age, value: this.value, primed: this.primed, plasticity: this.plasticity,
      };
    }
    // Take up a saved state, in a brain just made from its `birth` genome.
    load(s) {
      this._write(0, s.w);
      if (s.trace) this._write(this.geom.trace, s.trace);
      K.M.set(s.h2, this.at + this.geom.y3);
      this.age = s.age; this.value = s.value; this.primed = s.primed;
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
    if (!(rate > 0)) return g;
    const sd = amount * Math.exp(g[geo.meta]);
    // Each gene mutates with chance `rate`. Drawing how many to skip until the
    // next one that does takes far fewer draws than asking gene by gene. The
    // critic's weights are learned, not mutated.
    const miss = Math.log(1 - Math.min(rate, 0.999999));
    const skip = () => Math.floor(Math.log(1 - random()) / miss);
    for (let i = skip(); i < geo.critic; i += 1 + skip()) nudge(i, sd, -LIMIT, LIMIT);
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
    NeuralNet, randomGenome, skipGenome, crossover, mutate, random, randn, getSeed, setSeed,
    genomeLength, geometry, adapt, encode, decode, bytesToText, textToBytes,
  };
})(window);
