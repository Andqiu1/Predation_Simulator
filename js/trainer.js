/*
 * trainer.js — evolves brains by playing short games nobody watches.
 *
 * A game drops a pack of predators and a herd of prey into a small arena with
 * fresh terrain, no breeding and no learning, and scores every animal on its
 * own skill: predators on catches, prey on meals and survival. After each round
 * the best breed. Some seats go to champions of earlier rounds (the archive),
 * so a species can't win by exploiting only its current opponents and forget
 * how to beat the old ones.
 *
 * Runs in the browser (training games) and in Node (_train.js), so it never
 * touches the DOM. Games are plain data in, plain data out, so they can also be
 * farmed to worker threads.
 */
(function (global) {
  'use strict';

  const TYPES = ['predator', 'prey'];
  const DEFAULTS = {
    pop: { predator: 48, prey: 96 },
    seats: { predator: 8, prey: 32 }, // per game
    games: 12,                        // per round
    steps: 450,                       // per game
    archive: 40,                      // champions remembered per species
    archiveSeats: 0.25,               // chance a game pits one side against the archive
    elite: 0.08,
    parents: 0.3,
    crossover: 0.6,                   // the rest are copies of one parent
  };
  // Conditions and scoring of one game.
  const GAME = {
    thirst: 0.75, dayNight: 0.35, stamina: 0.35, // chance each is on
    preyBurn: 3, thirstTime: 700, handlingSteps: 30,
    maxEnergy: 1.6, minPredEnergy: 0.35, dryBelow: 0.1,
    seen: 0.8, predDry: 2.5, preyAge: 5, preyDry: 2, preyMeal: 0.22,
  };

  // Play one game. job: { seed, predator: [genome…], prey: [genome…], steps }.
  // Returns a score per animal, in seat order, plus totals.
  function playGame(cfg, job) {
    NN.setSeed(job.seed);
    const c = Object.create(cfg);
    c.deferSpawn = true;
    // Vary the realism switches so brains learn to cope with each of them.
    c.ageing = false;
    c.thirst = NN.random() < GAME.thirst;
    c.dayNight = NN.random() < GAME.dayNight;
    c.stamina = NN.random() < GAME.stamina;
    // Games are short, so prey burn energy faster than in a world: otherwise
    // nobody could starve, and never eating would be a winning strategy.
    c.moveCostPrey = cfg.moveCostPrey * GAME.preyBurn;
    c.thirstTime = GAME.thirstTime;
    c.handlingSteps = GAME.handlingSteps; // brisker hunting than in a world, so both sides get practice
    const w = new World(c);
    w.hidden = true;
    w.breedingOn = w.immigrationOn = w.learningOn = false;
    w._spawnTerrain();
    w._spawnFood();
    const cast = { predator: [], prey: [] };
    for (const type of TYPES) {
      const layers = c.layersFor(type);
      for (const g of job[type]) {
        const s = w._freeSpot(11);
        const a = new Agent(type, s.x, s.y, new NN.NeuralNet(layers).fromGenome(g), c);
        a.energy = 0.5 + NN.random() * 0.8; // hunger varies, so skill must too
        a.water = 0.15 + NN.random() * 0.85;
        a.dry = 0;
        a.satiated = 1e9;
        a.seen = 0;
        cast[type].push(a);
        w.agents.push(a);
      }
    }
    w.steps = (NN.random() * c.dayLength) | 0; // start at any time of day
    for (let t = 0; t < job.steps; t++) {
      w.step();
      for (const a of w.agents) {
        if (a.energy > GAME.maxEnergy) a.energy = GAME.maxEnergy; // never too full to play on
        else if (a.energy < GAME.minPredEnergy && a.type === 'predator') a.energy = GAME.minPredEnergy;
        a.seen += a.targetSense;
        if (a.water < GAME.dryBelow) a.dry++;
      }
    }
    const scores = {
      // "seen" is a faint early gradient: staying on prey beats wandering.
      predator: cast.predator.map((a) => a.kills + (GAME.seen * a.seen - GAME.predDry * a.dry) / job.steps),
      // Both sides of the trade count. Pay too much per meal and prey graze under
      // a predator's nose; too little and they hide until they starve.
      prey: cast.prey.map((a) => (GAME.preyAge * a.age - GAME.preyDry * a.dry) / job.steps + GAME.preyMeal * a.foodEaten),
    };
    const sum = (l, f) => l.reduce((n, a) => n + f(a), 0);
    return {
      scores,
      kills: sum(cast.predator, (a) => a.kills) / cast.predator.length,
      meals: sum(cast.prey, (a) => a.foodEaten) / cast.prey.length,
      survived: sum(cast.prey, (a) => (a.alive ? 1 : 0)) / cast.prey.length,
    };
  }

  class Trainer {
    // seeds: { predator: [genome…], prey: [genome…] } or null for random brains.
    constructor(cfg, seeds, opts) {
      this.cfg = cfg;
      this.o = Object.assign({}, DEFAULTS, opts);
      this.round = 0;
      this.log = []; // per round: { kills, meals, survived }
      this.pop = {};
      this.archive = { predator: [], prey: [] };
      for (const type of TYPES) {
        const layers = cfg.layersFor(type);
        const list = (seeds && seeds[type]) || [];
        const pop = (this.pop[type] = []);
        for (let i = 0; i < this.o.pop[type]; i++) {
          let g;
          if (i < list.length) g = Float32Array.from(NN.adapt(list[i], layers));
          else if (list.length) {
            g = Float32Array.from(NN.adapt(list[i % list.length], layers));
            NN.mutate(g, cfg.mutationRate, cfg.mutationAmount, layers);
          } else g = new NN.NeuralNet(layers).toGenome();
          pop.push(g);
        }
      }
      this._deal();
    }

    // Deal everyone into this round's games. Each side's queue is a run of
    // shuffled decks, so every genome plays an equal number of games.
    _deal() {
      const o = this.o;
      this.jobs = [];
      this.tally = {};
      const queue = {};
      for (const type of TYPES) {
        const n = this.pop[type].length;
        this.tally[type] = { sum: new Float64Array(n), n: new Float64Array(n) };
        queue[type] = [];
      }
      const draw = (type) => {
        const q = queue[type];
        if (!q.length) {
          for (let i = 0; i < this.pop[type].length; i++) q.push(i);
          for (let i = q.length - 1; i > 0; i--) {
            const j = (NN.random() * (i + 1)) | 0;
            [q[i], q[j]] = [q[j], q[i]];
          }
        }
        return q.pop();
      };
      for (let k = 0; k < o.games; k++) {
        const job = { seed: (NN.random() * 4294967296) >>> 0, steps: o.steps };
        const seats = {};
        let old = null; // which species is played by the archive, if any
        if (this.archive.predator.length && NN.random() < o.archiveSeats) {
          old = NN.random() < 0.5 ? 'predator' : 'prey';
        }
        for (const type of TYPES) {
          seats[type] = [];
          job[type] = [];
          for (let i = 0; i < o.seats[type]; i++) {
            if (type === old) {
              const A = this.archive[type];
              seats[type].push(-1);
              job[type].push(A[(NN.random() * A.length) | 0]);
            } else {
              const id = draw(type);
              seats[type].push(id);
              job[type].push(this.pop[type][id]);
            }
          }
        }
        this.jobs.push({ job, seats, fair: old === null });
      }
      this.next = 0;
      this.stats = { kills: 0, meals: 0, survived: 0, n: 0 };
    }

    // Credit one finished game.
    record(entry, result) {
      for (const type of TYPES) {
        const t = this.tally[type];
        const sc = result.scores[type];
        // Score relative to the game's own average: an easy map or a weak
        // opponent lifts everyone in that game equally.
        let mean = 0;
        for (const s of sc) mean += s / sc.length;
        entry.seats[type].forEach((id, i) => {
          if (id < 0) return;
          t.sum[id] += sc[i] - mean; t.n[id]++;
        });
      }
      if (entry.fair) {
        this.stats.kills += result.kills; this.stats.meals += result.meals;
        this.stats.survived += result.survived; this.stats.n++;
      }
    }

    // Play the next game. Returns true when that completed a round.
    playNext() {
      const entry = this.jobs[this.next++];
      const stream = NN.getSeed();
      const result = playGame(this.cfg, entry.job);
      NN.setSeed(stream); // games use their own seeds; don't disturb ours
      this.record(entry, result);
      if (this.next < this.jobs.length) return false;
      this.breed();
      return true;
    }

    ranked(type) {
      const t = this.tally[type];
      const avg = (i) => (t.n[i] ? t.sum[i] / t.n[i] : -1e9);
      return this.pop[type].map((g, i) => i).sort((a, b) => avg(b) - avg(a));
    }

    // Turn scores into the next generation and deal the next round.
    breed() {
      const o = this.o, cfg = this.cfg;
      const st = this.stats;
      if (st.n) this.log.push({ kills: st.kills / st.n, meals: st.meals / st.n, survived: st.survived / st.n });
      for (const type of TYPES) {
        const layers = cfg.layersFor(type);
        const order = this.ranked(type);
        const pop = this.pop[type];
        const N = pop.length;
        const elite = Math.max(2, Math.round(N * o.elite));
        const parents = Math.max(4, Math.round(N * o.parents));
        // Rank-weighted parent choice.
        const pick = () => pop[order[Math.min((NN.random() * parents) | 0, (NN.random() * parents) | 0)]];
        if (this.round % 5 === 0) {
          const A = this.archive[type];
          const g = Float32Array.from(pop[order[0]]);
          if (A.length < o.archive) A.push(g);
          else A[(NN.random() * A.length) | 0] = g;
        }
        const next = [];
        for (let i = 0; i < elite; i++) next.push(pop[order[i]]);
        while (next.length < N) {
          const g = NN.random() < o.crossover ? NN.crossover(pick(), pick(), layers) : Float32Array.from(pick());
          next.push(NN.mutate(g, cfg.mutationRate, cfg.mutationAmount, layers));
        }
        this.pop[type] = next;
        this.best = this.best || {};
        // Elites and their close kin first: what a world should be seeded from.
        this.best[type] = order.slice(0, Math.ceil(N * 0.4)).map((i) => pop[i]);
      }
      this.round++;
      this._deal();
    }

    champions() { return this.best || { predator: this.pop.predator, prey: this.pop.prey }; }
  }

  Trainer.DEFAULTS = DEFAULTS;
  Trainer.GAME = GAME;
  global.Trainer = Trainer;
  global.playGame = playGame;
})(window);
