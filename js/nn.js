/*
 * nn.js — a tiny feed-forward neural network + genetic-algorithm helpers.
 *
 * The network is the "brain" of every agent. It changes on TWO timescales:
 *
 *   1. Across lives — evolution. The weights and biases are a genome we flatten
 *      to a plain array, cross over between two parents, and mutate to make a
 *      child. Animals that survive and breed pass on their brains.
 *
 *   2. Within a life — learning. Each animal also adapts its OWN brain as it
 *      goes, by reward-modulated Hebbian plasticity (see `reinforce`): a
 *      dopamine-like reward signal (energy gained, danger avoided) strengthens
 *      whichever connections were just firing when things went well and weakens
 *      them when they went badly. So a newborn starts with an evolved instinct
 *      and then genuinely gets better — or worse — from its own experience.
 *
 * No external dependencies — everything is hand-rolled so the whole thing runs
 * by just opening index.html in a browser.
 */
(function (global) {
  'use strict';

  // Standard-normal random number (Box–Muller transform). Used to seed weights
  // and to perturb them during mutation.
  function randn() {
    let u = 0, v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  }

  // How many numbers a flat genome needs for a given layer spec, e.g.
  // genomeLength([33, 24, 14, 2]) — every weight plus every bias.
  function genomeLength(layers) {
    let n = 0;
    for (let l = 1; l < layers.length; l++) n += layers[l] * layers[l - 1] + layers[l];
    return n;
  }

  class NeuralNet {
    // `layers` is an array of layer sizes, e.g. [33, 24, 14, 2].
    constructor(layers) {
      this.layers = layers.slice();
      this.weights = []; // weights[l][o][i]  — layer l, output node o, input node i
      this.biases = [];  // biases[l][o]

      for (let l = 1; l < layers.length; l++) {
        const inSize = layers[l - 1];
        const outSize = layers[l];
        const w = [];
        for (let o = 0; o < outSize; o++) {
          const row = new Float32Array(inSize);
          for (let i = 0; i < inSize; i++) row[i] = randn() * 0.8;
          w.push(row);
        }
        this.weights.push(w);

        const b = new Float32Array(outSize);
        for (let o = 0; o < outSize; o++) b[o] = randn() * 0.4;
        this.biases.push(b);
      }

      // Activations are cached so the visualiser can draw a live snapshot of
      // what the selected agent's brain is doing.
      this.activations = layers.map((n) => new Float32Array(n));
    }

    // Run one forward pass. `input` length must equal layers[0]. Every layer
    // (including the output) uses tanh, so outputs land in [-1, 1].
    //
    // If `sigma` > 0, a small Gaussian "exploration" jitter is added to each
    // neuron and remembered (this.noise). That jitter is what makes lifetime
    // learning possible: reinforce() later credits or blames exactly the jitter
    // that happened to precede a good or bad outcome, so the brain is nudged
    // toward the actions that earn reward (see reinforce).
    forward(input, sigma) {
      const a0 = this.activations[0];
      for (let i = 0; i < a0.length; i++) a0[i] = input[i];

      if (sigma && !this.noise) {
        this.noise = this.activations.map((a) => new Float32Array(a.length));
        this.rBar = 0;       // running-mean reward (the learning baseline)
        this.plasticity = 0; // total |Δweight| this life — "how much it has learned"
      }

      for (let l = 0; l < this.weights.length; l++) {
        const w = this.weights[l];
        const b = this.biases[l];
        const prev = this.activations[l];
        const out = this.activations[l + 1];
        const nz = sigma ? this.noise[l + 1] : null;
        for (let o = 0; o < w.length; o++) {
          let sum = b[o];
          const row = w[o];
          for (let i = 0; i < row.length; i++) sum += row[i] * prev[i];
          let v = Math.tanh(sum);
          if (nz) { const e = randn() * sigma; nz[o] = e; v += e; }
          out[o] = v;
        }
      }
      return this.activations[this.activations.length - 1];
    }

    // ---- lifetime learning (policy gradient with eligibility traces) -------
    //
    // Call once per step, AFTER forward(input, sigma) and after the step's
    // outcome is known, passing the reward earned this step. Two pieces:
    //
    //   1. Each step every connection accrues an ELIGIBILITY trace of the
    //      exploration it just tried, fading over time:
    //          e ← trace·e + noise[post] · pre
    //      The trace is why a reward that only lands at the end of a chase or a
    //      forage still teaches the whole approach that led to it — the steps
    //      leading up to the payoff are still "eligible" when it arrives. Without
    //      it, only the final step gets credit and the animal never learns the
    //      run-up (it just drifts on noise).
    //
    //   2. When the reward beats the running baseline (advantage A>0), every
    //      eligible connection is nudged the way its recent exploration pointed;
    //      when it falls short, the other way:
    //          w ← clamp( w + rate · A · e )
    //
    // Over a life this ascends the reward gradient, so the animal genuinely gets
    // better at what earns it energy — and, for prey, safer, since looming
    // danger is a negative reward. The baseline is a slow running mean, so only
    // outcomes that beat the norm move the weights.
    reinforce(reward, p) {
      if (!this.noise) return; // forward() ran without exploration; nothing to credit
      if (!this.elig) {
        this.elig = this.weights.map((w) => w.map((row) => new Float32Array(row.length)));
        this.eligB = this.biases.map((b) => new Float32Array(b.length));
      }
      const A = reward - this.rBar;
      const rate = p.rate, trace = p.trace, clamp = 6;
      const acts = this.activations, noise = this.noise;
      let moved = 0;
      for (let l = 0; l < this.weights.length; l++) {
        const W = this.weights[l], B = this.biases[l];
        const E = this.elig[l], EB = this.eligB[l];
        const pre = acts[l], nz = noise[l + 1];
        for (let o = 0; o < W.length; o++) {
          const no = nz[o];
          const row = W[o], erow = E[o];
          for (let i = 0; i < row.length; i++) {
            const e = trace * erow[i] + no * pre[i];
            erow[i] = e;
            let nw = row[i] + rate * A * e;
            if (nw > clamp) nw = clamp; else if (nw < -clamp) nw = -clamp;
            moved += nw > row[i] ? nw - row[i] : row[i] - nw;
            row[i] = nw;
          }
          const eb = trace * EB[o] + no;
          EB[o] = eb;
          let nb = B[o] + rate * A * eb;
          if (nb > clamp) nb = clamp; else if (nb < -clamp) nb = -clamp;
          B[o] = nb;
        }
      }
      this.plasticity += moved;
      this.rBar += p.baseline * (reward - this.rBar);
    }

    // Flatten every weight and bias into a single flat array (the genome).
    toGenome() {
      const g = [];
      for (let l = 0; l < this.weights.length; l++) {
        const w = this.weights[l];
        for (let o = 0; o < w.length; o++) {
          const row = w[o];
          for (let i = 0; i < row.length; i++) g.push(row[i]);
        }
        const b = this.biases[l];
        for (let o = 0; o < b.length; o++) g.push(b[o]);
      }
      return g;
    }

    // Load weights/biases back from a flat genome array.
    fromGenome(g) {
      let k = 0;
      for (let l = 0; l < this.weights.length; l++) {
        const w = this.weights[l];
        for (let o = 0; o < w.length; o++) {
          const row = w[o];
          for (let i = 0; i < row.length; i++) row[i] = g[k++];
        }
        const b = this.biases[l];
        for (let o = 0; o < b.length; o++) b[o] = g[k++];
      }
      return this;
    }

    clone() {
      return new NeuralNet(this.layers).fromGenome(this.toGenome());
    }
  }

  // Uniform crossover: each gene is copied from parent a or b at random.
  function crossover(a, b) {
    const child = new Array(a.length);
    for (let i = 0; i < a.length; i++) child[i] = Math.random() < 0.5 ? a[i] : b[i];
    return child;
  }

  // Gaussian mutation with clamping so weights can't explode.
  function mutate(g, rate, amount) {
    for (let i = 0; i < g.length; i++) {
      if (Math.random() < rate) {
        g[i] += randn() * amount;
        if (g[i] > 6) g[i] = 6;
        else if (g[i] < -6) g[i] = -6;
      }
    }
    return g;
  }

  global.NN = { NeuralNet, crossover, mutate, randn, genomeLength };
})(window);
