/*
 * world.js — the simulation itself.
 *
 * The world is a bounded 2D arena — agents bounce off the walls, nothing wraps
 * around or teleports across the screen. It is dotted with terrain: solid rocks
 * that block both movement and line of sight, and bogs that slow and drain
 * anything wading through them. Each step every agent senses its surroundings
 * (including the terrain itself, via an obstacle vision channel), feeds those
 * readings through its neural network, and acts on the output. Predators eat
 * prey, prey eat food; both burn energy.
 *
 * There are no generations and no population caps. Life is continuous:
 * breeding is sexual — two well-fed adults of the same species that meet in
 * space pool their energy into a single child whose brain is a genetic
 * crossover of both parents'. An agent that runs out of energy (or, for prey,
 * gets caught) dies and is removed; one that gorges itself past the lethal
 * line dies too. Nothing is topped up, so a species that can't keep breeding
 * can genuinely go extinct — and nothing but food, terrain, and each other
 * limits how far a successful species can spread.
 */
(function (global) {
  'use strict';

  // ---- small math helpers ----------------------------------------------------

  // Wrap any angle into [-π, π]. Headings must stay bounded or they slowly drift
  // into huge values that cost precision.
  function wrapAngle(a) {
    if (a >= -Math.PI && a <= Math.PI) return a;
    a = (a + Math.PI) % TWO_PI;
    if (a < 0) a += TWO_PI;
    return a - Math.PI;
  }

  // ---- body-condition curves -------------------------------------------------

  // How fast an agent can move given how full it is. Starving (near-empty) and
  // gorged (over-full) both slow it down; a healthy middle band runs at 100%.
  function bodySpeedMult(e, cfg) {
    if (e < cfg.hungerSlowEnergy) {
      const t = (e < 0 ? 0 : e) / cfg.hungerSlowEnergy;
      return cfg.hungerSlowMult + (1 - cfg.hungerSlowMult) * t; // hungry → 1
    }
    if (e <= cfg.fullEnergy) return 1;                            // healthy band
    if (e >= cfg.immobileEnergy) return 0;                        // gorged: frozen
    return 1 - (e - cfg.fullEnergy) / (cfg.immobileEnergy - cfg.fullEnergy);
  }

  // Body radius multiplier: skinny when starving, obese when over-full.
  function bodyRadiusMult(e, cfg) {
    let m = 0.55 + 0.45 * (e < 0 ? 0 : e);
    if (m < cfg.bodySizeMin) m = cfg.bodySizeMin;
    else if (m > cfg.bodySizeMax) m = cfg.bodySizeMax;
    return m;
  }

  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

  // How fast something seen is getting nearer, from -1 to 1. 0 if it just came
  // into sight or just left it.
  function closing(now, before, gain) {
    if (now === 0 || before === 0) return 0;
    const v = (now - before) * gain;
    return v > 1 ? 1 : v < -1 ? -1 : v;
  }

  // ---- who is near here? ---------------------------------------------------

  // Sight, meals and mates all come down to finding neighbours. The living and
  // the plants are each sorted by grid cell into flat lists, cell after cell and
  // row after row, so a search reads straight along memory and only ever meets
  // its own neighbourhood. With no population caps this is what keeps large
  // populations affordable. One pair serves every world: a step fills it afresh.
  // The lists live in the kernel's memory, where it can search them four at a time.
  const CELL = 64;
  const GONE = 9;                 // the kind of something caught or eaten since
  const NONE = 255, NEVER = 254;  // mate keys: can't breed now; matches nobody
  const FAR = 1e9;                // where padding goes, out of everyone's sight
  const four = (n) => (n + 3) & ~3;
  class Near {
    constructor() {
      this.cols = this.rows = this.cells = 0;
      this.room = 0;
      this.hold(256);
    }
    hold(n) {
      if (this.room) Kernel.free(this.X, this.span * 5);
      this.room = four(n);
      this.span = this.room + 4;           // the kernel may read 3 past the last
      // By place in the sorted order, in kernel memory:
      this.X = Kernel.alloc(this.span * 5);
      this.Y = this.X + this.span;
      this.BULK = this.Y + this.span;      // how large it looks, 1 being normal
      this.KIND = this.BULK + this.span;   // vision channel: 0 predator, 1 prey, 2 plant
      this.KEY = this.KIND + this.span;    // see World._mateKey
      this.who = new Int32Array(this.room);   // which item it is
      // By item, in the order of the world's own list:
      this.cell = new Int32Array(this.room);
      this.place = new Int32Array(this.room); // where it was put, or -1
      this.marsh = new Uint8Array(this.room); // is it wading?
      this.shore = new Uint8Array(this.room); // can it drink from here?
    }
    // Start over for n items: count() each one's cell, then order(), then put().
    begin(w, h, n) {
      if (n > this.room) this.hold(Math.max(n, this.room * 2));
      this.cols = Math.max(1, Math.ceil(w / CELL));
      this.rows = Math.max(1, Math.ceil(h / CELL));
      if (this.cells !== this.cols * this.rows) {
        this.cells = this.cols * this.rows;
        this.FIRST = Kernel.alloc(four(this.cells + 1)); // by cell: the first place it uses
        this.next = new Int32Array(this.cells + 1);
      }
      Kernel.I.fill(0, this.FIRST, this.FIRST + this.cells + 1);
    }
    count(i, x, y) {
      const c = this.row(y) * this.cols + this.col(x);
      this.cell[i] = c;
      Kernel.I[this.FIRST + c + 1]++;
    }
    order() {
      const I = Kernel.I, first = this.FIRST;
      for (let c = 1; c <= this.cells; c++) I[first + c] += I[first + c - 1];
      for (let c = 0; c <= this.cells; c++) this.next[c] = I[first + c];
      // Padding after the last one.
      const M = Kernel.M, n = I[first + this.cells];
      for (let p = n; p < n + 4; p++) { M[this.X + p] = FAR; M[this.Y + p] = FAR; }
    }
    put(i, x, y, bulk, kind, key) {
      const M = Kernel.M, I = Kernel.I, p = this.next[this.cell[i]]++;
      this.place[i] = p;
      this.who[p] = i;
      M[this.X + p] = x;
      M[this.Y + p] = y;
      M[this.BULK + p] = bulk;
      I[this.KIND + p] = kind;
      I[this.KEY + p] = key;
    }
    // The grid column (or row) holding x, or the nearest one there is.
    col(x) { const c = (x / CELL) | 0; return c < 0 ? 0 : c >= this.cols ? this.cols - 1 : c; }
    row(y) { const r = (y / CELL) | 0; return r < 0 ? 0 : r >= this.rows ? this.rows - 1 : r; }
    // The places used by columns c0 to c1 of a row: from first(row, c0) up to
    // first(row, c1 + 1).
    first(row, col) { return Kernel.I[this.FIRST + row * this.cols + col]; }
    // Have the kernel scan every cell within range of (x, y).
    scan(x, y, range, rocks) {
      const c0 = this.col(x - range), c1 = this.col(x + range), r0 = this.row(y - range), r1 = this.row(y + range);
      Kernel.scan(SCENE * 4, this.X * 4, this.span * 4, (this.FIRST + r0 * this.cols + c0) * 4,
        (c1 + 1 - c0) * 4, this.cols * 4, r1 + 1 - r0, rocks);
    }
  }
  const S = Kernel.SCENE, SCENE = Kernel.alloc(S.size); // see kernel.js
  const ANIMALS = new Near(), PLANTS = new Near();

  // The rocks and marsh of the world being stepped, as lists for the kernel.
  const LAND = {
    of: 0, room: 0, rocks: 0, pools: 0,
    // Lay out a world's circles, unless they are the ones already here.
    bring(world) {
      if (this.of === world.landId) return;
      this.of = world.landId;
      const n = four(Math.max(world.rockX.length, world.poolX.length, 1));
      if (n > this.room) {
        if (this.room) Kernel.free(this.ROCKS, this.room * 6);
        this.room = n;
        this.ROCKS = Kernel.alloc(n * 6);
        this.POOLS = this.ROCKS + n * 3;
      }
      const M = Kernel.M, lay = (at, x, y, r) => {
        for (let i = 0; i < this.room; i++) {
          M[at + i] = i < x.length ? x[i] : FAR;
          M[at + this.room + i] = i < x.length ? y[i] : FAR;
          M[at + 2 * this.room + i] = i < x.length ? r[i] : 0;
        }
        return four(x.length) * 4;
      };
      this.rocks = lay(this.ROCKS, world.rockX, world.rockY, world.rockR);
      this.pools = lay(this.POOLS, world.poolX, world.poolY, world.poolR);
    },
  };
  let landCounter = 0;

  // The shape of a field of view: which way each sector's middle points, and the
  // cosines of the angles, out from straight ahead, where one sector ends and
  // the next begins. Comparing those finds a sector without working out angles.
  function eyeFor(fov, sectors) {
    if (sectors > 8) throw new Error('The kernel looks through 8 sectors at most.');
    const width = fov / sectors, odd = sectors % 2 === 1, n = Math.ceil(sectors / 2);
    const middle = (i) => (i + 0.5) * width - fov / 2;
    return {
      half: fov / 2, n, right: sectors >> 1, left: odd ? sectors >> 1 : (sectors >> 1) - 1,
      edge: Array.from({ length: 4 }, (_, k) => (k < n ? Math.cos(Math.min(Math.PI, (k + (odd ? 0.5 : 1)) * width)) : -2)),
      cos: Array.from({ length: 8 }, (_, i) => (i < sectors ? Math.cos(middle(i)) : 0)),
      sin: Array.from({ length: 8 }, (_, i) => (i < sectors ? Math.sin(middle(i)) : 0)),
    };
  }
  let eyeInUse = null; // whose shape the scene holds now

  // What the last look found about the ground and mates. The rest is in the scene.
  const VIEW = { cos: 0.5, sin: 0.5, cover: false, marsh: false, shore: false, water: 0.5, waterX: 0.5, waterY: 0.5, mate: -1, mateD: 0.5 };
  const NOWHERE = { side: 0, ahead: 0 }, BEARING = { side: 0.5, ahead: 0.5 };

  let terrainCounter = 0;

  const FORMAT = 4; // bump when a saved world can no longer be read
  const AGENT_FIELDS = ['id', 'type', 'x', 'y', 'heading', 'speed', 'energy', 'fitness', 'alive',
    'wasEaten', 'age', 'foodEaten', 'kills', 'offspring', 'cooldown', 'digest', 'handling', 'gait', 'generation',
    'sex', 'water', 'stamina', 'span', 'waterSense', 'drank', 'prevEnergy', 'threat', 'targetSense', 'ate', 'sated', 'radius', 'hue'];
  // Format 2 had no height field, handling time or brain age.
  function fromFormat2(d) {
    const agents = d.agents.map((a) => Object.assign({ handling: 0 }, a, { brain: Object.assign({ age: 0 }, a.brain) }));
    return Object.assign({}, d, { format: 3, agents, landSeed: (d.rocks[0] ? d.rocks[0].x * 7919 : 1) | 0 });
  }
  // Format 3 had fewer senses and none of the realism state.
  function fromFormat3(d, cfg) {
    const widen = (g, type) => NN.adapt(g, cfg.layersFor(type)) || g;
    const stock = (s) => ({
      predator: s.predator.map((r) => Object.assign({}, r, { genome: widen(r.genome, 'predator') })),
      prey: s.prey.map((r) => Object.assign({}, r, { genome: widen(r.genome, 'prey') })),
    });
    const agents = d.agents.map((a, i) => Object.assign({}, a, {
      sex: i % 2 ? 'f' : 'm', water: 1, stamina: 1, span: 1, unborn: null, waterSense: 0, drank: 0,
      brain: Object.assign({}, a.brain, {
        w: widen(a.brain.w, a.type), birth: widen(a.brain.birth, a.type), trace: null, primed: false,
      }),
    }));
    return Object.assign({}, d, { format: 4, agents, hall: stock(d.hall), founders: stock(d.founders) });
  }
  function cloneStock(s, room) {
    const c = (r) => {
      const genome = room(r.genome.length);
      genome.set(r.genome);
      return Object.assign({}, r, { genome });
    };
    return { predator: s.predator.map(c), prey: s.prey.map(c) };
  }
  // Hands out arrays cut from a few large blocks, listed in `blocks`. A saved
  // world's numbers are quicker to pass around in a few pieces than in a thousand.
  function shelf() {
    const SIZE = 1 << 18;
    let block = null, used = 0;
    const room = (n) => {
      if (!block || used + n > block.length) {
        block = new Float32Array(Math.max(n, SIZE));
        used = 0;
        room.blocks.push(block.buffer);
      }
      return block.subarray(used, used += n);
    };
    room.blocks = [];
    return room;
  }

  class World {
    constructor(cfg) {
      this.cfg = cfg;
      this.window = { kills: 0, forage: 0, predSteps: 0, preySteps: 0 };
      this.extinctions = { predator: 0, prey: 0 };
      this.w = cfg.width;
      this.h = cfg.height;

      this.agents = [];
      this.food = [];
      this.rocks = [];    // solid obstacles: block movement + line of sight
      this.hazards = [];  // bogs: slow + drain agents wading through them
      this.corpses = [];  // recent deaths, kept briefly so they can fade out
      this.fx = [];       // purely-cosmetic event particles (kills, forage, splashes)
      this.steps = 0;   // global clock (there are no generations)
      this.births = 0;  // running totals for the stats panel
      this.deaths = 0;
      this.totalKills = 0;   // lifetime tallies (survive pruning of the animals)
      this.totalForage = 0;

      // Population-over-time samples for the chart. When the run outgrows the
      // buffer, samples are thinned and the cadence doubled, so the chart
      // always covers the WHOLE run at whatever resolution fits.
      this.history = [];
      this.sampleEvery = 8;

      // Permanent extinction record: step at which a species hit zero.
      this.extinct = { predator: null, prey: null };

      // Bumped every reset so the renderer knows to rebuild its cached
      // terrain layer.
      this.terrainVersion = 0;

      this.eyes = {
        predator: eyeFor(cfg.predFov, cfg.visionSectors),
        prey: eyeFor(cfg.preyFov, cfg.visionSectors),
      };

      // Genomes used to seed the INITIAL population only. null = random brains.
      this.init = null; // { predator: [genome…], prey: [genome…] }

      this.mode = 'scratch';   // 'scratch' | 'trained' — how the world was seeded
      this.selected = null;    // agent whose brain is shown in the NN panel
      this.founders = { predator: [], prey: [] }; // seed stock for immigrants
      this.breedingOn = true;
      this.immigrationOn = cfg.immigrationOn;
      this.learningOn = cfg.learningOn;

      this.hall = { predator: [], prey: [] };
      this.hidden = false;   // true while quick-simulating: skip cosmetic work
      if (!cfg.deferSpawn) this.spawnInitial();
    }

    // ---- setup -------------------------------------------------------------

    spawnInitial() {
      const cfg = this.cfg;

      this.dispose();
      this._spawnTerrain();      // rocks + bogs first, so life spawns clear of them

      this._spawnSpecies('predator', cfg.numPredators);
      this._spawnSpecies('prey', cfg.numPrey);

      this.hall = { predator: [], prey: [] };
      this._spawnFood();

      this.corpses = [];
      this.fx = [];
      this.steps = 0;
      this.births = 0;
      this.deaths = 0;
      this.totalKills = 0;
      this.totalForage = 0;
      this.history = [];
      this.sampleEvery = 8;
      this.window = { kills: 0, forage: 0, predSteps: 0, preySteps: 0 };
      this.extinct = { predator: null, prey: null };
      this.extinctions = { predator: 0, prey: 0 };
      this.terrainVersion = ++terrainCounter;
      this.selected = this.getBestAlive('predator') || this.getBestAlive('prey');
    }

    // Give back the memory of every brain. For a world nobody will use again.
    dispose() {
      for (const a of this.agents) if (a.brain) a.brain.free();
      this.agents = [];
    }

    // The land itself (see terrain.js), plus a coarse map of soil quality.
    _spawnTerrain() {
      const land = Terrain.generate(this.cfg);
      this.landSeed = land.seed;
      this.rocks = land.rocks;
      this.hazards = land.hazards;
      this._mapLand();
    }

    // Lay the land out as flat arrays, which every step reads many times over.
    _mapLand() {
      const flat = (list, k) => Float64Array.from(list, (c) => c[k]);
      this.rockX = flat(this.rocks, 'x'); this.rockY = flat(this.rocks, 'y'); this.rockR = flat(this.rocks, 'radius');
      this.poolX = flat(this.hazards, 'x'); this.poolY = flat(this.hazards, 'y'); this.poolR = flat(this.hazards, 'radius');
      this.landId = ++landCounter;
      this._mapSoil();
    }

    _mapSoil() {
      const cols = (this.soilCols = Math.ceil(this.w / 12) + 1), rows = Math.ceil(this.h / 12) + 1;
      const soil = (this.soil = new Float32Array(cols * rows));
      const land = { seed: this.landSeed, hazards: this.hazards };
      for (let j = 0; j < rows; j++)
        for (let i = 0; i < cols; i++) soil[j * cols + i] = Terrain.fertility(land, i * 12, j * 12);
    }
    _soilAt(x, y) { return this.soil[((y / 12) | 0) * this.soilCols + ((x / 12) | 0)]; }

    // Scatter plants that were already growing when the world began.
    _spawnFood() {
      this.food = [];
      for (let i = 0; i < this.cfg.numFood; i++) this.food.push(this.newFood());
    }

    // Create `count` agents of a species, each with its own brain (a loaded
    // genome, or a fresh random one) and lineage hue, placed clear of terrain.
    // The genomes are also banked as "founders" so immigrants (and post-
    // extinction recolonisers) can draw on the same stock the world was seeded
    // from, be it random or pre-trained.
    _spawnSpecies(type, count) {
      const base = type === 'predator' ? 7 : 5;
      const brains = this.init && this.init[type];
      const layers = this.cfg.layersFor(type);
      const founders = [];
      for (let i = 0; i < count; i++) {
        // Loaded genomes are dealt out in turn. Where no fresh one is made, the
        // random numbers it would have taken are passed over, so the same seed puts
        // everyone in the same places. A `still` world is only for looking at.
        const still = this.cfg.still, loaded = brains && brains.length;
        if (still || loaded) NN.skipGenome(layers);
        const genome = still ? null : loaded ? brains[i % brains.length] : NN.randomGenome(layers);
        const s = this._freeSpot(base + 4);
        const a = new Agent(type, s.x, s.y, genome && new NN.NeuralNet(layers, genome), this.cfg);
        this.agents.push(a);
        if (genome) founders.push({ genome: Float32Array.from(genome), hue: a.hue, generation: 0 });
      }
      this.founders[type] = founders;
    }

    newFood() {
      // Seeds fall anywhere but mostly take where the soil is good.
      let s = this._freeSpot(6);
      for (let t = 0; t < 6 && NN.random() > 0.12 + this._soilAt(s.x, s.y); t++) s = this._freeSpot(6);
      return { x: s.x, y: s.y, active: true, radius: 3, age: 0 };
    }

    // ---- geometry helpers --------------------------------------------------

    // Clamp a coordinate so an agent stays inside the arena.
    clampX(x) { return x < 0 ? 0 : x > this.w ? this.w : x; }
    clampY(y) { return y < 0 ? 0 : y > this.h ? this.h : y; }

    // Is (x,y) inside any rock (optionally with a padding margin)?
    _inRock(x, y, pad) {
      const { rockX, rockY, rockR } = this, p = pad || 0;
      for (let i = 0; i < rockX.length; i++) {
        const dx = x - rockX[i], dy = y - rockY[i], rr = rockR[i] + p;
        if (dx * dx + dy * dy < rr * rr) return true;
      }
      return false;
    }

    // Is (x,y) inside any bog?
    _inHazard(x, y) {
      const { poolX, poolY, poolR } = this;
      for (let i = 0; i < poolX.length; i++) {
        const dx = x - poolX[i], dy = y - poolY[i];
        if (dx * dx + dy * dy < poolR[i] * poolR[i]) return true;
      }
      return false;
    }

    // A random point clear of terrain. Prefers a spot outside rocks AND bogs;
    // settles for merely rock-free, and only then for anywhere at all.
    _freeSpot(pad) {
      for (let t = 0; t < 40; t++) {
        const x = NN.random() * this.w, y = NN.random() * this.h;
        if (!this._inRock(x, y, pad) && !this._inHazard(x, y)) return { x, y };
      }
      for (let t = 0; t < 20; t++) {
        const x = NN.random() * this.w, y = NN.random() * this.h;
        if (!this._inRock(x, y, pad)) return { x, y };
      }
      return { x: NN.random() * this.w, y: NN.random() * this.h };
    }

    // Sort the living into ANIMALS.
    _indexAnimals() {
      const list = this.agents, n = list.length;
      ANIMALS.begin(this.w, this.h, n);
      for (let i = 0; i < n; i++) { const a = list[i]; if (a.alive) ANIMALS.count(i, a.x, a.y); }
      ANIMALS.order();
      for (let i = 0; i < n; i++) {
        const a = list[i];
        if (a.alive) ANIMALS.put(i, a.x, a.y, a.radius / a.baseRadius, a.type === 'predator' ? 0 : 1, this._mateKey(a));
        else ANIMALS.place[i] = -1;
      }
    }

    // Sort the growing plants into PLANTS.
    _indexPlants() {
      const list = this.food, n = list.length;
      PLANTS.begin(this.w, this.h, n);
      for (let i = 0; i < n; i++) { const f = list[i]; if (f.active) PLANTS.count(i, f.x, f.y); }
      PLANTS.order();
      for (let i = 0; i < n; i++) {
        const f = list[i];
        if (f.active) PLANTS.put(i, f.x, f.y, 1, 2, NONE); else PLANTS.place[i] = -1;
      }
    }

    // ---- sensing -----------------------------------------------------------

    // Look around from a spot. Each vision sector reports the strongest sign of a
    // predator, of prey and of a plant, and how close the nearest obstacle is.
    // Rocks hide what is behind them and bigger bodies are easier to spot. Also
    // finds the nearest animal whose mate key is `wanted`, in any direction, and
    // what the ground is like. Fills the scene and VIEW; needs fresh indexes, and
    // this world's land brought in.
    _see(ax, ay, heading, eye, range, wanted) {
      const M = Kernel.M, I = Kernel.I, V = VIEW, cfg = this.cfg;
      if (eyeInUse !== eye) {
        eyeInUse = eye;
        for (let k = 0; k < 4; k++) M[SCENE + S.EDGE + k] = eye.edge[k];
        for (let k = 0; k < 8; k++) { M[SCENE + S.RAYCOS + k] = eye.cos[k]; M[SCENE + S.RAYSIN + k] = eye.sin[k]; }
        I[SCENE + S.EDGES] = -eye.n; I[SCENE + S.LEFT] = eye.left; I[SCENE + S.RIGHT] = eye.right;
      }
      V.cos = Math.cos(heading); V.sin = Math.sin(heading);
      M[SCENE + S.AX] = ax; M[SCENE + S.AY] = ay;
      M[SCENE + S.COS] = V.cos; M[SCENE + S.SIN] = V.sin;
      M[SCENE + S.RANGE] = range; M[SCENE + S.RANGE2] = range * range; M[SCENE + S.PER] = 1 / range;
      M[SCENE + S.W] = this.w; M[SCENE + S.H] = this.h;
      I[SCENE + S.WANTED] = wanted; I[SCENE + S.MATE] = -1; M[SCENE + S.MATE2] = range * range;

      // Only land within sight can block or be seen, so first list just that.
      const span = LAND.room * 4;
      const rocks = Kernel.near(SCENE * 4, LAND.ROCKS * 4, span, LAND.rocks, 0);
      const toRock = M[SCENE + S.GAP];
      const all = Kernel.near(SCENE * 4, LAND.POOLS * 4, span, LAND.pools, rocks);
      V.water = M[SCENE + S.GAP]; V.waterX = M[SCENE + S.GAPX]; V.waterY = M[SCENE + S.GAPY];
      V.cover = toRock < cfg.coverPad; V.marsh = V.water < 0; V.shore = V.water < cfg.drinkReach;
      // Obstacles: one ray down the middle of each sector, to the nearest rock,
      // marsh or wall. A marsh the animal is already wading in is skipped, which
      // keeps the rays telling it which way out is shorter.
      Kernel.rays(SCENE * 4, toRock <= 0 ? 0 : range, all);
      ANIMALS.scan(ax, ay, range, rocks);
      PLANTS.scan(ax, ay, range, rocks);
      V.mate = I[SCENE + S.MATE]; V.mateD = Math.sqrt(M[SCENE + S.MATE2]);
    }

    // How far a species can see right now. Night shortens sight, less so for hunters.
    _sight(type, dark) {
      const c = this.cfg;
      return type === 'predator' ? c.predVisionRange * (1 - dark * c.nightPred) : c.visionRange * (1 - dark * c.nightPrey);
    }

    // Fill the ears of the i-th animal's brain: what it sees, then its body and
    // danger senses. The two species see very differently: prey almost all the way
    // around but not far, predators a narrow, long cone straight ahead.
    sense(a, i, range, dark) {
      const cfg = this.cfg, isPred = a.type === 'predator', V = VIEW, A = ANIMALS;
      this._see(a.x, a.y, a.heading, isPred ? this.eyes.predator : this.eyes.prey, range, this._partnerKey(Kernel.I[A.KEY + A.place[i]]));
      A.marsh[i] = V.marsh ? 1 : 0;
      A.shore[i] = V.shore ? 1 : 0;

      const M = Kernel.M, chans = cfg.visionChannels, ear = a.brain.ear, n = ear + cfg.visionSectors * chans;
      for (let k = ear, from = SCENE + S.VAL; k < n; k++, from++) M[k] = M[from];
      // Strongest predator sighting, and strongest sighting of a meal. Predators
      // don't eat plants, but seeing them still tells where prey gather.
      let threat = 0, threatAt = 0, target = 0, targetAt = 0;
      for (let t = ear, m = ear + (isPred ? 1 : 2); t < n; t += chans, m += chans) {
        if (M[t] > threat) { threat = M[t]; threatAt = t - ear; }
        if (M[m] > target) { target = M[m]; targetAt = m - ear; }
      }
      const toTarget = target ? this._bearing(a, targetAt, isPred ? ANIMALS : PLANTS) : NOWHERE;
      const targetSide = toTarget.side, targetAhead = toTarget.ahead;
      const toThreat = threat ? this._bearing(a, threatAt, ANIMALS) : NOWHERE;

      M[n] = clamp01((cfg.fullEnergy - a.energy) / cfg.fullEnergy); // hunger, 1 = starving
      M[n + 1] = clamp01((a.energy - cfg.fullEnergy) / (cfg.lethalEnergy - cfg.fullEnergy)); // 1 = about to gorge
      M[n + 2] = a.speed / a.maxSpeed;
      M[n + 3] = V.marsh ? 1 : 0;
      M[n + 4] = threat;
      M[n + 5] = targetSide;
      M[n + 6] = targetAhead;
      M[n + 7] = closing(target, a.targetSense, cfg.closingGain);
      M[n + 8] = toThreat.side;
      M[n + 9] = toThreat.ahead;
      M[n + 10] = closing(threat, a.threat, cfg.closingGain);
      M[n + 11] = a.lastOutput[0];
      M[n + 12] = V.cover ? 1 : 0;

      // Animals smell water from afar, over rocks and all.
      let near = 0, waterSide = 0, waterAhead = 0;
      if (cfg.thirst && V.water < Infinity) {
        near = V.water < 0 ? 1 : Math.max(cfg.waterSmellMin, 1 - V.water / cfg.waterSmell);
        const d = Math.sqrt(V.waterX * V.waterX + V.waterY * V.waterY) || 1;
        waterSide = (V.waterY * V.cos - V.waterX * V.sin) / d;
        waterAhead = (V.waterX * V.cos + V.waterY * V.sin) / d;
      }
      M[n + 13] = cfg.thirst ? 1 - a.water : 0;
      M[n + 14] = waterSide;
      M[n + 15] = waterAhead;
      M[n + 16] = near;
      M[n + 17] = dark;
      M[n + 18] = cfg.stamina ? 1 - a.stamina : 0;
      let mateSide = 0, mateAhead = 0, mateNear = 0;
      if (V.mate >= 0) {
        const dx = M[A.X + V.mate] - a.x, dy = M[A.Y + V.mate] - a.y;
        mateSide = (dy * V.cos - dx * V.sin) / V.mateD;
        mateAhead = (dx * V.cos + dy * V.sin) / V.mateD;
        mateNear = 1 - V.mateD / range;
      }
      M[n + 19] = mateSide;
      M[n + 20] = mateAhead;
      M[n + 21] = mateNear;

      a.waterSense = near;
      a.threat = threat;
      a.targetSense = target;
    }

    // Which way the thing seen in one cell of the scene lies: the sine and cosine
    // of its angle from straight ahead. The object is reused by the next call.
    _bearing(a, cell, list) {
      const M = Kernel.M, p = Kernel.I[SCENE + S.WHO + cell];
      const dx = M[list.X + p] - a.x, dy = M[list.Y + p] - a.y, d = Math.sqrt(dx * dx + dy * dy) || 1;
      BEARING.side = (dy * VIEW.cos - dx * VIEW.sin) / d;
      BEARING.ahead = (dx * VIEW.cos + dy * VIEW.sin) / d;
      return BEARING;
    }

    // What an animal sees from where it is now, for drawing.
    look(a) {
      LAND.bring(this);
      this._indexAnimals();
      this._indexPlants();
      const eye = this.eyes[a.type], range = this._sight(a.type, this.darkness());
      this._see(a.x, a.y, a.heading, eye, range, NEVER);
      const M = Kernel.M, chans = this.cfg.visionChannels, signs = [];
      for (let k = 0; k < this.cfg.visionSectors * chans; k++) {
        const kind = k % chans, strength = M[SCENE + S.VAL + k];
        if (kind === 3 || !strength) continue; // obstacles aren't drawn
        const list = kind === 2 ? PLANTS : ANIMALS, p = Kernel.I[SCENE + S.WHO + k];
        signs.push({ kind, strength, x: M[list.X + p], y: M[list.Y + p] });
      }
      return { signs, range, half: eye.half };
    }

    // 0 in daylight, 1 in the middle of the night.
    darkness() {
      if (!this.cfg.dayNight) return 0;
      const t = (this.steps / this.cfg.dayLength) % 1; // day for the first 60%
      const dusk = this.cfg.nightStart;
      return t < dusk ? 0 : Math.sin(((t - dusk) / (1 - dusk)) * Math.PI);
    }
    // Plant growth multiplier: 1 in spring and autumn, highest in summer.
    season() {
      if (!this.cfg.seasons) return 1;
      return 1 + this.cfg.seasonSwing * Math.sin((this.steps / this.cfg.yearLength) * TWO_PI);
    }

    _canBreed(a) {
      const cfg = this.cfg;
      return a.alive && a.cooldown <= 0 && !a.unborn && a.age >= cfg.reproMinAge &&
        a.energy >= (a.type === 'prey' ? cfg.preyReproEnergy : cfg.predReproEnergy);
    }
    // NONE for an animal that can't breed now. Otherwise a number for its species
    // and, in a world with sexes, its sex in the last bit.
    _mateKey(a) {
      if (!this._canBreed(a)) return NONE;
      return (a.type === 'predator' ? 0 : 2) + (this.cfg.sexes && a.sex === 'm' ? 1 : 0);
    }
    // The key of those it can pair with: the other sex, if there are sexes.
    _partnerKey(key) { return key === NONE ? NEVER : this.cfg.sexes ? key ^ 1 : key; }

    // ---- one simulation step ----------------------------------------------

    step() {
      const cfg = this.cfg, agents = this.agents, count = agents.length;
      const learnParams = {
        rate: cfg.learnRate, criticRate: cfg.learnCriticRate, gamma: cfg.learnGamma,
        trace: cfg.learnTrace, anchor: cfg.learnAnchor,
      };
      const dark = this.darkness();
      const sight = { predator: this._sight('predator', dark), prey: this._sight('prey', dark) };

      // Body condition drives size: skinny when starving, obese when over-full.
      for (let i = 0; i < count; i++) {
        const a = agents[i];
        a.radius = a.baseRadius * (cfg.bodyCondition ? bodyRadiusMult(a.energy, cfg) : 1);
      }
      LAND.bring(this);
      this._indexAnimals();
      this._indexPlants();

      // Phase 1: every agent senses and thinks against the SAME snapshot of
      // the world, so update order gives nobody fresher information.
      for (let i = 0; i < count; i++) {
        const a = agents[i];
        if (!a.alive) continue;

        const oldWater = a.waterSense, oldTarget = a.targetSense, oldThreat = a.threat;
        this.sense(a, i, sight[a.type], dark);

        // Exploration anneals with age: juveniles try things, adults mostly
        // use what they know.
        let sigma = 0;
        if (this.learningOn) {
          const f = 1 - a.age / cfg.learnExploreAnneal;
          sigma = cfg.learnExplore * (f > cfg.learnExploreFloor ? f : cfg.learnExploreFloor);
        }
        const out = a.brain.forward(null, sigma); // [steer, throttle], about [-1, 1]
        const steer = out[0], push = out[1];
        if (this.learningOn) {
          // Reward for everything since the last decision. A meal that was just
          // eaten vanishes from sight; that must not read as "lost the meal".
          // A full animal gets no credit for chasing food it won't eat.
          let reward = a.energy - a.prevEnergy;
          if (!a.ate && !a.sated) reward += cfg.learnApproach * (a.targetSense - oldTarget);
          if (a.type === 'prey') reward -= cfg.learnDanger * (a.threat - oldThreat);
          // Thirsty animals are rewarded for nearing water and for drinking.
          if (cfg.thirst) reward += cfg.learnApproach * (1 - a.water) * (a.waterSense - oldWater) + a.drank;
          a.brain.learn(reward, learnParams);
        } else if (a.brain.primed) a.brain.forget();
        a.prevEnergy = a.energy;
        a.drank = 0;
        a.ate = false;
        a.sated = a.energy >= a.satiated;
        a.lastOutput[0] = steer < -1 ? -1 : steer > 1 ? 1 : steer;
        a.lastOutput[1] = push < -1 ? -1 : push > 1 ? 1 : push;
      }

      // Phase 2: everyone acts on their decision, then pays for it.
      const { rockX, rockY, rockR } = this, rocks = rockX.length;
      let predSteps = 0, preySteps = 0;
      for (let i = 0; i < count; i++) {
        const a = agents[i];
        if (!a.alive) continue;

        // Steering + throttle. Throttle maps to a minimum-to-max speed band so
        // agents always drift a little (no "freeze in place" strategy) — unless a
        // body/terrain penalty knocks the multiplier to zero.
        a.heading = wrapAngle(a.heading + a.lastOutput[0] * a.maxTurn);
        const throttle = (a.lastOutput[1] + 1) / 2; // 0..1

        const inHaz = ANIMALS.marsh[i] === 1; // it has not moved since it looked
        let mult = cfg.bodyCondition ? bodySpeedMult(a.energy, cfg) : 1; // hunger / over-full slows you
        if (a.unborn) mult *= cfg.carrySlow;                     // carrying young slows you
        if (cfg.stamina) {
          if (a.stamina <= cfg.tiredBelow) mult *= cfg.tiredSlow;           // worn out
          a.stamina += throttle > cfg.sprintAbove ? -cfg.sprintCost * (throttle - cfg.sprintAbove) / cfg.sprintRange : cfg.restGain;
          a.stamina = a.stamina < 0 ? 0 : a.stamina > 1 ? 1 : a.stamina;
        }
        if (cfg.thirst) {
          a.water = Math.max(0, a.water - 1 / cfg.thirstTime);
          if (a.water < cfg.drinkBelow && ANIMALS.shore[i] === 1) {
            const sip = Math.min(1 - a.water, cfg.drinkRate);
            a.water += sip;
            a.drank += sip * cfg.drinkReward;
          }
          if (a.water <= 0) a.energy -= cfg.parchedDrain; // parched
        }
        if (a.digest > 0) { mult *= cfg.digestSlow; a.digest--; } // a fresh meal slows you
        if (inHaz) mult *= cfg.hazardSlow;              // bogs slow you
        a.speed = (cfg.idleSpeed + (1 - cfg.idleSpeed) * throttle) * a.maxSpeed * mult;
        a.gait += 0.15 + (a.speed / a.maxSpeed) * 0.55; // drives the walk animation

        // Move, then bounce off the arena walls and off any rock. Nothing wraps
        // around or teleports — an agent that reaches an edge or a rock simply
        // turns away from it.
        let nx = a.x + Math.cos(a.heading) * a.speed;
        let ny = a.y + Math.sin(a.heading) * a.speed;
        const r = a.radius;
        if (nx < r) { nx = r; a.heading = wrapAngle(Math.PI - a.heading); }
        else if (nx > this.w - r) { nx = this.w - r; a.heading = wrapAngle(Math.PI - a.heading); }
        if (ny < r) { ny = r; a.heading = -a.heading; }
        else if (ny > this.h - r) { ny = this.h - r; a.heading = -a.heading; }

        for (let k = 0; k < rocks; k++) {
          const ddx = nx - rockX[k], ddy = ny - rockY[k];
          const md = rockR[k] + r;
          const d2 = ddx * ddx + ddy * ddy;
          if (d2 < md * md && d2 > 1e-6) {
            const d = Math.sqrt(d2);
            const nxn = ddx / d, nyn = ddy / d;   // outward surface normal
            nx = rockX[k] + nxn * md;             // push back to the surface
            ny = rockY[k] + nyn * md;
            const vx = Math.cos(a.heading), vy = Math.sin(a.heading);
            const dot = vx * nxn + vy * nyn;
            a.heading = Math.atan2(vy - 2 * dot * nyn, vx - 2 * dot * nxn); // reflect
          }
        }
        a.x = nx;
        a.y = ny;

        a.age++;
        if (a.cooldown > 0) a.cooldown--;
        if (a.handling > 0) a.handling--;
        if (a.type === 'prey') {
          preySteps++;
          a.energy -= cfg.moveCostPrey * (cfg.idleCostPrey + a.speed / a.maxSpeed);
          a.fitness += cfg.fitStepPrey; // longevity (spotlight only: survival itself is the selection)
        } else {
          predSteps++;
          a.energy -= cfg.baseCostPred + cfg.moveCostPred * (a.speed / a.maxSpeed);
          a.fitness += cfg.fitStepPred;
        }
        if (inHaz) {
          // Drinkers who wade in don't pay for it.
          if (!cfg.thirst || a.water > cfg.drinkBelow) a.energy -= cfg.hazardDrain; // bogs bleed energy
          if (!this.hidden && a.speed > 0.6 && Math.random() < 0.06) this._addFx(a.x, a.y, 'splash');
        }

        if (a.energy <= 0) {
          a.energy = 0;
          a.alive = false;                       // starved
        } else if (cfg.ageing && a.age > a.span * (a.type === 'prey' ? cfg.preyLifespan : cfg.predLifespan)) {
          a.alive = false;                       // old age
        } else if (cfg.bodyCondition && a.energy >= cfg.lethalEnergy) {
          a.alive = false;                       // gorged to death
        }
      }

      this.window.preySteps += preySteps;
      this.window.predSteps += predSteps;

      this._indexAnimals();  // everyone has moved
      this.handleEating();
      if (this.breedingOn) this.reproduce(); // continuous, energy-driven sexual breeding
      this.immigrate();      // occasional wanderers from the wider forest
      this.replenishFood();  // food ages and spreads into empty space
      this.pruneDead();      // corpses linger briefly, then fade
      this._decayFx();       // fade cosmetic event particles
      this.sample();         // record population counts for the chart
      this.steps++;
    }

    // Occasionally admit a wanderer from the surrounding forest to refill a
    // thinned species — the metapopulation rescue effect. Arrivals only ever
    // top a species UP toward its immigration line (never past it), so this
    // stabilises the ecosystem without ever capping a thriving population. A
    // wanderer carries a mutated copy of a random current member's brain, or —
    // if the species has crashed entirely — of one of the original founders, so
    // an empty clearing can be recolonised with the same calibre of animal it
    // was seeded with.
    immigrate() {
      if (!this.immigrationOn) return;
      const cfg = this.cfg;
      if (this.steps % cfg.immigrationInterval !== 0) return;
      for (const type of ['predator', 'prey'])
        for (const r of this.hall[type]) r.score *= cfg.hallFade;

      const tryOne = (type, below, chance) => {
        if (this.countAlive(type) >= below) return;
        if (NN.random() >= chance) return;
        const layers = cfg.layersFor(type);
        // Two parents from the hall of fame; founders only before anyone has
        // earned a place in it.
        const stock = this.hall[type].length >= 2 ? this.hall[type] : this.founders[type];
        if (!stock || stock.length === 0) return;
        const pick = () => {
          const a = stock[(NN.random() * stock.length) | 0], b = stock[(NN.random() * stock.length) | 0];
          return (a.score || 0) >= (b.score || 0) ? a : b;
        };
        const p = pick(), q = pick();
        const genome = NN.crossover(p.genome, q.genome, layers);
        NN.mutate(genome, cfg.mutationRate, cfg.mutationAmount, layers);
        const brain = new NN.NeuralNet(layers, genome);
        const hue = p.hue;
        // Wanderers arrive at the edge, as if walking in from the treeline.
        const s = this._edgeSpot(type === 'predator' ? 11 : 9);
        const a = new Agent(type, s.x, s.y, brain, this.cfg);
        a.hue = ((hue + NN.randn() * 5) % 360 + 360) % 360;
        a.generation = Math.max(p.generation, q.generation) + 1;
        a.energy = a.prevEnergy = cfg.wandererEnergy; // arrives with a little reserve from its travels
        this.agents.push(a);
      };

      tryOne('prey', cfg.preyImmigrateBelow, cfg.preyImmigrateChance);
      tryOne('predator', cfg.predImmigrateBelow, cfg.predImmigrateChance);
    }

    // Offer a dead animal a place in its species' hall of fame.
    _enshrine(a) {
      const c = this.cfg;
      const score = a.type === 'predator'
        ? c.hallCatch * a.kills + c.hallYoung * a.offspring
        : c.hallMeal * a.foodEaten + c.hallYoung * a.offspring + a.age / c.hallAge;
      if (score < c.hallMin) return;
      const hall = this.hall[a.type], size = this.cfg.hallSize;
      let slot = hall.length;
      if (hall.length >= size) {
        slot = 0;
        for (let i = 1; i < hall.length; i++) if (hall[i].score < hall[slot].score) slot = i;
        if (hall[slot].score >= score) return;
      }
      hall[slot] = {
        genome: a.brain.heritable(this.cfg.inheritLearned),
        hue: a.hue, generation: a.generation, score,
      };
    }

    // A free spot near a random edge of the arena (for arriving wanderers).
    _edgeSpot(pad) {
      for (let t = 0; t < 30; t++) {
        const edge = (NN.random() * 4) | 0;
        let x, y;
        const m = 12;
        if (edge === 0) { x = m + NN.random() * 40; y = NN.random() * this.h; }
        else if (edge === 1) { x = this.w - m - NN.random() * 40; y = NN.random() * this.h; }
        else if (edge === 2) { x = NN.random() * this.w; y = m + NN.random() * 40; }
        else { x = NN.random() * this.w; y = this.h - m - NN.random() * 40; }
        if (!this._inRock(x, y, pad) && !this._inHazard(x, y)) return { x, y };
      }
      return this._freeSpot(pad);
    }

    handleEating() {
      const agents = this.agents;
      for (let i = 0; i < agents.length; i++) {
        const p = agents[i];
        if (p.type !== 'predator' || !p.alive) continue;
        if (p.energy < p.satiated && p.handling <= 0) this._hunt(p); // else fed, or busy with its last catch
      }
      for (let i = 0; i < agents.length; i++) {
        const q = agents[i];
        if (q.type === 'prey' && q.alive && q.energy < q.satiated) this._graze(q); // the full leave the rest be
      }
    }

    // A hungry predator takes the first prey it touches that isn't in cover.
    _hunt(p) {
      const cfg = this.cfg, A = ANIMALS, M = Kernel.M, I = Kernel.I;
      const far = p.radius + cfg.killReach + cfg.baseRadiusPrey * Math.max(1, cfg.bodySizeMax); // the fattest prey
      const c0 = A.col(p.x - far), c1 = A.col(p.x + far), r1 = A.row(p.y + far);
      for (let row = A.row(p.y - far); row <= r1; row++) {
        for (let k = A.first(row, c0), end = A.first(row, c1 + 1); k < end; k++) {
          if (I[A.KIND + k] !== 1) continue;
          const dx = M[A.X + k] - p.x, dy = M[A.Y + k] - p.y, d2 = dx * dx + dy * dy;
          if (d2 >= far * far) continue;
          const q = this.agents[A.who[k]], r = p.radius + q.radius + cfg.killReach;
          if (d2 >= r * r || this._inRock(q.x, q.y, cfg.coverPad)) continue; // out of reach, or safe against cover
          I[A.KIND + k] = GONE;
          q.alive = false;
          q.wasEaten = true;
          p.kills++;
          p.ate = true;
          this.window.kills++;
          p.fitness += cfg.fitCatch;
          p.energy += cfg.preyEnergyOnKill; // no cap — over-eating is possible
          p.handling = cfg.handlingSteps;   // must eat this one before the next
          p.digest = cfg.digestSteps;       // a fresh meal slows you down
          this.totalKills++;
          this._addFx(q.x, q.y, 'kill');
          if (p.energy >= p.satiated || p.handling > 0) return;
        }
      }
    }

    // A hungry prey eats every plant it touches until it is full.
    _graze(q) {
      const cfg = this.cfg, P = PLANTS, M = Kernel.M, I = Kernel.I, r = q.radius + cfg.plantRadius;
      const c0 = P.col(q.x - r), c1 = P.col(q.x + r), r1 = P.row(q.y + r);
      for (let row = P.row(q.y - r); row <= r1; row++) {
        for (let k = P.first(row, c0), end = P.first(row, c1 + 1); k < end; k++) {
          const dx = M[P.X + k] - q.x, dy = M[P.Y + k] - q.y;
          if (dx * dx + dy * dy >= r * r || I[P.KIND + k] === GONE) continue;
          I[P.KIND + k] = GONE;
          const food = this.food[P.who[k]];
          food.active = false;
          q.foodEaten++;
          q.ate = true;
          this.window.forage++;
          q.fitness += cfg.fitMeal;
          q.energy += cfg.foodEnergy; // no cap — over-eating is possible
          q.digest = cfg.digestSteps;
          this.totalForage++;
          if (!this.hidden && Math.random() < 0.5) this._addFx(food.x, food.y, 'eat');
          if (q.energy >= q.satiated) return; // sated mid-graze — stop foraging
        }
      }
    }

    // Spawn a purely-cosmetic event particle. These never touch the simulation;
    // the renderer fades them out. The list is capped so a mass die-off can't
    // let it balloon, and it is only worth spawning near real-time speeds.
    _addFx(x, y, kind) {
      if (this.hidden || this.fx.length > 240) return;
      const ttl = kind === 'kill' ? 34 : kind === 'splash' ? 22 : 18;
      this.fx.push({ x, y, kind, ttl, max: ttl, seed: Math.random() });
    }

    _decayFx() {
      let w = 0;
      for (let i = 0; i < this.fx.length; i++) {
        const f = this.fx[i];
        if (--f.ttl > 0) this.fx[w++] = f;
      }
      this.fx.length = w;
    }

    // Sexual reproduction. Two mature, off-cooldown, well-fed adults of the same
    // species that meet within their species' mating range pair up: they pool a
    // slice of their energy into one child whose brain is a crossover of both
    // parents' networks (then mutated). Both parents pay the cost and go on
    // cooldown. Prey must nearly meet; predators — sparse animals that patrol
    // whole territories — can pair across a much wider gap, which is what keeps
    // a handful of hunters a breeding population instead of lonely wanderers.
    // There are no population caps and no floor: numbers are limited only by
    // food and predation, and a species that can't find partners dwindles away.
    reproduce() {
      const cfg = this.cfg, agents = this.agents, A = ANIMALS;
      const newborns = [];
      // Nobody has moved since they were sorted, but eating has changed who is
      // well fed (and the caught are marked GONE already).
      for (let i = 0; i < agents.length; i++) {
        if (A.place[i] >= 0) Kernel.I[A.KEY + A.place[i]] = this._mateKey(agents[i]);
      }

      for (let i = 0; i < agents.length; i++) {
        const M = Kernel.M, I = Kernel.I; // afresh, as a birth can move them
        const at = A.place[i];
        if (at < 0 || I[A.KEY + at] === NONE) continue; // dead, not ready, or already paired
        const a = agents[i], isPrey = a.type === 'prey', kind = I[A.KIND + at];

        // One search finds both the nearest willing partner in mating range and
        // how crowded it is here with animals of its own kind.
        const reachOut = isPrey ? cfg.matingRadius : cfg.predMatingRadius;
        const crowd = isPrey ? cfg.preyCrowdRadius : cfg.predCrowdRadius;
        const crowd2 = crowd * crowd, far = Math.max(reachOut, crowd), wanted = this._partnerKey(I[A.KEY + at]);
        // Crowding may cost this animal its chance to breed this step: certain
        // when uncrowded, tapering to never as neighbours exceed comfort + span.
        const comfort = isPrey ? cfg.preyCrowdComfort : cfg.predCrowdComfort;
        const span = isPrey ? cfg.preyCrowdSpan : cfg.predCrowdSpan;
        let near = 0, partner = -1, best = reachOut * reachOut;
        const c0 = A.col(a.x - far), c1 = A.col(a.x + far), r1 = A.row(a.y + far);
        search: for (let row = A.row(a.y - far); row <= r1; row++) {
          for (let k = A.first(row, c0), end = A.first(row, c1 + 1); k < end; k++) {
            if (I[A.KIND + k] !== kind || k === at) continue;
            const dx = M[A.X + k] - a.x, dy = M[A.Y + k] - a.y, d2 = dx * dx + dy * dy;
            if (d2 <= crowd2 && ++near >= comfort + span) break search; // no chance at all
            if (d2 < best && I[A.KEY + k] === wanted) { best = d2; partner = k; }
          }
        }
        const chance = near <= comfort ? 1 : 1 - (near - comfort) / span;
        if (partner < 0 || chance <= 0 || NN.random() >= chance) continue;
        const mate = agents[A.who[partner]];
        I[A.KEY + at] = I[A.KEY + partner] = NONE;

        // The young one's brain: neurons drawn from both parents and mutated, or,
        // with two-parent inheritance off, a mutated copy of one parent's.
        const layers = cfg.layersFor(a.type), share = cfg.inheritLearned;
        const g = cfg.bothBrains
          ? NN.crossover(a.brain.heritable(share), mate.brain.heritable(share), layers)
          : (NN.random() < 0.5 ? a : mate).brain.heritable(share);
        NN.mutate(g, cfg.mutationRate, cfg.mutationAmount, layers);

        // Both parents pool a slice of energy; the child gets the taxed sum,
        // clamped to a healthy belly — nobody is born gorged into paralysis.
        const giveA = a.energy * cfg.parentShare;
        const giveB = mate.energy * cfg.parentShare;
        a.energy -= giveA;
        mate.energy -= giveB;
        // Breeding is not a loss to learn from: forgive the energy handed over.
        a.prevEnergy -= giveA; mate.prevEnergy -= giveB;
        // Blend the two lineage hues (circular mean) with a little drift.
        const hue = blendHue(a.hue, mate.hue) + NN.randn() * 4;
        const young = {
          steps: cfg.gestation, genome: g, hue: ((hue % 360) + 360) % 360,
          energy: Math.min((giveA + giveB) * (1 - cfg.reproTax), cfg.fullEnergy),
          generation: Math.max(a.generation, mate.generation) + 1,
        };
        // The female carries it; without sexes, whichever started the pairing.
        const mother = cfg.sexes && mate.sex === 'f' ? mate : a;
        if (cfg.pregnancy) mother.unborn = young;
        else newborns.push(this._bear(mother, young, (a.x + mate.x) / 2, (a.y + mate.y) / 2));

        a.cooldown = mate.cooldown = isPrey ? cfg.reproCooldown : cfg.predReproCooldown;
        a.offspring++; mate.offspring++;
        a.fitness += cfg.fitYoung; mate.fitness += cfg.fitYoung;
      }

      for (let i = 0; i < this.agents.length; i++) {
        const a = this.agents[i];
        if (!a.unborn || !a.alive) continue;
        if (cfg.pregnancy && --a.unborn.steps > 0) continue;
        newborns.push(this._bear(a, a.unborn, a.x, a.y));
        a.unborn = null;
      }
      for (let k = 0; k < newborns.length; k++) this.agents.push(newborns[k]);
    }

    // Bring a young animal into the world near (x, y).
    _bear(mother, young, x, y) {
      let cx = this.clampX(x + (NN.random() - 0.5) * 16), cy = this.clampY(y + (NN.random() - 0.5) * 16);
      if (this._inRock(cx, cy, 6) || this._inHazard(cx, cy)) {
        // Nudge clear of terrain, keeping the young one with its mother.
        cx = mother.x; cy = mother.y;
      }
      const brain = new NN.NeuralNet(this.cfg.layersFor(mother.type), young.genome);
      const child = new Agent(mother.type, cx, cy, brain, this.cfg);
      child.energy = child.prevEnergy = young.energy;
      child.hue = young.hue;
      child.generation = young.generation;
      child.water = Math.max(this.cfg.newbornWater, mother.water);
      this.births++;
      return child;
    }

    // Food propagation + regrowth. Living plants age; a ripe one occasionally
    // seeds a fresh plant in the empty space beside it (reusing an eaten slot,
    // never inside a rock), so food creeps outward in visible patches. On top of
    // that, a background regrowth — proportional to how many slots have been
    // grazed empty — lets a wiped-out patch bounce back. With no population
    // caps, this regrowth rate IS the ecosystem's carrying capacity.
    replenishFood() {
      const cfg = this.cfg;
      const season = this.season();
      let empty = 0;
      for (let f = 0; f < this.food.length; f++) {
        const food = this.food[f];
        if (!food.active) { empty++; continue; }
        food.age++;
        food.life = (food.life || 0) + 1;
        if (food.life > cfg.foodLifespan && NN.random() < cfg.witherChance) { // withers
          food.active = false;
          Kernel.I[PLANTS.KIND + PLANTS.place[f]] = GONE;
          continue;
        }
        if (food.age >= cfg.foodMatureAge && NN.random() < cfg.foodSpreadChance * season) {
          if (this._seedNear(food.x, food.y)) food.age = 0; // rest after seeding
        }
      }
      // The more food has been eaten, the faster it grows back.
      let seeds = empty * cfg.foodRegrow * season;
      let n = Math.floor(seeds) + (NN.random() < (seeds - Math.floor(seeds)) ? 1 : 0);
      while (n-- > 0) {
        const slot = this._freeFoodSlot();
        if (slot < 0) break;
        this.food[slot] = this.newFood();
      }
    }

    // Drop a new plant near (x,y) into an empty food slot, avoiding rocks.
    // Returns true if one took root.
    // Plants choke each other: no seeding into already crowded ground, or one
    // ungrazed clump would hoard every plant site while animals starved.
    _seedNear(x, y) {
      const cfg = this.cfg, r2 = cfg.foodCrowdRadius * cfg.foodCrowdRadius;
      const P = PLANTS, M = Kernel.M, I = Kernel.I, far = cfg.foodCrowdRadius;
      const c0 = P.col(x - far), c1 = P.col(x + far), r1 = P.row(y + far);
      let near = 0;
      for (let row = P.row(y - far); row <= r1; row++) {
        for (let k = P.first(row, c0), end = P.first(row, c1 + 1); k < end; k++) {
          const dx = M[P.X + k] - x, dy = M[P.Y + k] - y;
          if (I[P.KIND + k] !== GONE && dx * dx + dy * dy < r2 && ++near > cfg.foodCrowdMax) return false;
        }
      }
      const slot = this._freeFoodSlot();
      if (slot < 0) return false;
      for (let t = 0; t < 6; t++) {
        const ang = NN.random() * TWO_PI;
        const dist = cfg.foodSpreadMin + NN.random() * (cfg.foodSpreadDist - cfg.foodSpreadMin);
        const x2 = this.clampX(x + Math.cos(ang) * dist);
        const y2 = this.clampY(y + Math.sin(ang) * dist);
        if (this._inRock(x2, y2, 3) || NN.random() > 0.35 + this._soilAt(x2, y2)) continue;
        this.food[slot] = { x: x2, y: y2, active: true, radius: 3, age: 0 };
        return true;
      }
      return false;
    }

    _freeFoodSlot() {
      for (let f = 0; f < this.food.length; f++) if (!this.food[f].active) return f;
      return -1;
    }

    // Drop dead agents from the array so it doesn't grow without bound, tally
    // deaths, and leave a short-lived corpse behind so the renderer can let it
    // fade out instead of blinking away.
    pruneDead() {
      let kept = 0;
      for (let i = 0; i < this.agents.length; i++) {
        const a = this.agents[i];
        if (a.alive) { this.agents[kept++] = a; continue; }
        this.deaths++;
        this._enshrine(a);
        a.brain.free(); // its memory goes to the next one born
        this.corpses.push({
          x: a.x, y: a.y, heading: a.heading, radius: a.radius, type: a.type,
          eaten: a.wasEaten, ttl: this.cfg.corpseTtl, max: this.cfg.corpseTtl,
        });
      }
      this.agents.length = kept;

      // Decay corpses in place; cap the list so a mass die-off can't flood it.
      let w = 0;
      for (let i = 0; i < this.corpses.length; i++) {
        const c = this.corpses[i];
        c.ttl--;
        if (c.ttl > 0) this.corpses[w++] = c;
      }
      this.corpses.length = w;
      if (this.corpses.length > 220) this.corpses.splice(0, this.corpses.length - 220);
    }

    // Record population counts for the chart, and note the moment a species
    // goes extinct. When the buffer fills, thin it and double the cadence so
    // the chart always spans the entire run.
    sample() {
      if (this.steps % this.sampleEvery !== 0) return;
      const prey = this.countAlive('prey');
      const pred = this.countAlive('predator');
      if (this.steps > 0) {
        for (const [type, n] of [['prey', prey], ['predator', pred]]) {
          if (n > 0) this.extinct[type] = null;             // wanderers brought it back
          else if (this.extinct[type] == null) { this.extinct[type] = this.steps; this.extinctions[type]++; }
        }
      }
      // Skill since the last sample, per animal per 1,000 steps of its life.
      const W = this.window;
      const hunt = W.predSteps > 0 ? (1000 * W.kills) / W.predSteps : 0;
      const forage = W.preySteps > 0 ? (1000 * W.forage) / W.preySteps : 0;
      let gen = 0;
      for (const a of this.agents) gen += a.generation;
      gen = this.agents.length ? gen / this.agents.length : 0;
      this.history.push({ t: this.steps, prey, pred, food: this.countFood(), hunt, forage, gen });
      W.kills = W.forage = W.predSteps = W.preySteps = 0;
      if (this.history.length > 360) {
        const kept = [];
        for (let i = 0; i < this.history.length; i += 2) kept.push(this.history[i]);
        this.history = kept;
        this.sampleEvery *= 2;
      }
    }

    // ---- seeding modes (used by the viewer's buttons) ---------------------

    // Start over, seeded from genomes ({ predator, prey }) or random brains.
    // Refuses (returns false) if the genomes are for a different network.
    begin(brains) {
      if (brains) {
        for (const type of ['predator', 'prey']) {
          const len = NN.genomeLength(this.cfg.layersFor(type));
          const list = brains[type];
          if (!list || !list.length) return false;
          const fitted = list.map((g) => NN.adapt(g, this.cfg.layersFor(type)));
          if (fitted.some((g) => !g || g.length !== len)) return false;
          brains = Object.assign({}, brains, { [type]: fitted });
        }
      }
      this.init = brains || null;
      this.mode = brains ? 'trained' : 'scratch';
      this.spawnInitial();
      return true;
    }

    loadPretrained(data) {
      if (!data || !data.predator || !data.prey) return false;
      return this.begin({ predator: data.predator.map(NN.decode), prey: data.prey.map(NN.decode) });
    }

    // Genomes worth passing to a new world: the living, then the hall of fame.
    champions() {
      const out = { predator: [], prey: [] };
      for (const type of ['predator', 'prey']) {
        const living = this.agents.filter((a) => a.alive && a.type === type);
        living.sort((a, b) => b.fitness - a.fitness);
        const hall = this.hall[type].slice().sort((a, b) => b.score - a.score);
        out[type] = living.slice(0, 40).map((a) => a.brain.heritable(this.cfg.inheritLearned))
          .concat(hall.map((r) => r.genome));
        if (!out[type].length) out[type] = this.founders[type].map((f) => f.genome);
      }
      return out;
    }

    // Change the rules of a running world.
    setRules(values) {
      Rules.apply(this.cfg, values);
      if (!this.hazards.length) this.cfg.thirst = false; // nowhere to drink
      for (const a of this.agents) a.embody(this.cfg);
      // More or fewer plant sites: grow or shrink the list, living plants first.
      const n = this.cfg.numFood;
      if (this.food.length > n) {
        this.food.sort((a, b) => b.active - a.active);
        this.food.length = n;
      }
      while (this.food.length < n) this.food.push({ x: 0, y: 0, active: false, radius: 3, age: 0 });
    }

    // ---- saving ------------------------------------------------------------

    // Everything needed to resume exactly where the world stopped. Typed arrays
    // stay typed arrays (IndexedDB stores them natively).
    serialize(room = shelf()) {
      const agent = (a) => {
        const o = { brain: a.brain.save(room), lastOutput: a.lastOutput.slice(),
          unborn: a.unborn && Object.assign({}, a.unborn) };
        for (const k of AGENT_FIELDS) o[k] = a[k];
        return o;
      };
      return {
        format: FORMAT, rng: NN.getSeed(), nextId: Agent._next,
        steps: this.steps, births: this.births, deaths: this.deaths,
        totalKills: this.totalKills, totalForage: this.totalForage,
        mode: this.mode, immigrationOn: this.immigrationOn, learningOn: this.learningOn,
        sampleEvery: this.sampleEvery, window: Object.assign({}, this.window),
        extinct: Object.assign({}, this.extinct), extinctions: Object.assign({}, this.extinctions),
        history: this.history.map((h) => Object.assign({}, h)),
        landSeed: this.landSeed,
        rocks: this.rocks.map((r) => Object.assign({}, r)),
        hazards: this.hazards.map((h) => Object.assign({}, h)),
        food: this.food.map((f) => Object.assign({}, f)),
        hall: cloneStock(this.hall, room), founders: cloneStock(this.founders, room),
        agents: this.agents.filter((a) => a.alive).map(agent),
      };
    }

    // Restore a serialize() result. Throws if it doesn't fit this version.
    restore(d) {
      if (d && d.format === 2) d = fromFormat2(d);
      if (d && d.format === 3) d = fromFormat3(d, this.cfg);
      if (!d || d.format !== FORMAT) throw new Error('This world was saved by a different version of the simulator.');
      for (const a of d.agents) {
        if (a.brain.w.length !== NN.genomeLength(this.cfg.layersFor(a.type))) {
          throw new Error('This world\'s brains have a different shape from this version of the simulator.');
        }
      }
      for (const k of ['steps', 'births', 'deaths', 'totalKills', 'totalForage', 'mode',
        'immigrationOn', 'learningOn', 'sampleEvery']) this[k] = d[k];
      this.window = Object.assign({}, d.window);
      this.extinct = Object.assign({}, d.extinct);
      this.extinctions = Object.assign({}, d.extinctions);
      this.history = d.history.map((h) => Object.assign({}, h));
      this.rocks = d.rocks.map((r) => Object.assign({}, r));
      this.hazards = d.hazards.map((h) => Object.assign({}, h));
      if (!this.hazards.length) this.cfg.thirst = false; // nowhere to drink
      this.food = d.food.map((f) => Object.assign({}, f));
      this.landSeed = d.landSeed;
      this._mapLand();
      const own = (n) => new Float32Array(n);
      this.hall = cloneStock(d.hall, own);
      this.founders = cloneStock(d.founders, own);
      this.corpses = []; this.fx = [];
      this.dispose();
      this.agents = d.agents.map((s) => {
        const b = new NN.NeuralNet(this.cfg.layersFor(s.type), s.brain.birth).load(s.brain);
        const a = new Agent(s.type, s.x, s.y, b, this.cfg);
        for (const k of AGENT_FIELDS) a[k] = s[k];
        a.unborn = s.unborn ? Object.assign({}, s.unborn) : null;
        a.lastOutput = s.lastOutput.slice();
        return a;
      });
      this.terrainVersion = ++terrainCounter;
      this.selected = this.getBestAlive('predator') || this.getBestAlive('prey');
      // Last, because building the animals above consumes random numbers.
      Agent._next = d.nextId;
      NN.setSeed(d.rng);
    }

    // ---- small helpers -----------------------------------------------------

    countAlive(type) {
      let n = 0;
      for (const a of this.agents) if (a.type === type && a.alive) n++;
      return n;
    }

    countFood() {
      let n = 0;
      for (const f of this.food) if (f.active) n++;
      return n;
    }

    getBestAlive(type) {
      let best = null;
      for (const a of this.agents) {
        if (a.type === type && a.alive && (!best || a.fitness > best.fitness)) best = a;
      }
      return best;
    }
  }

  // Circular mean of two hues (degrees), so a child of a red and a violet parent
  // lands on the short arc between them rather than averaging to green.
  function blendHue(h1, h2) {
    const a1 = (h1 * Math.PI) / 180, a2 = (h2 * Math.PI) / 180;
    const x = Math.cos(a1) + Math.cos(a2);
    const y = Math.sin(a1) + Math.sin(a2);
    if (x === 0 && y === 0) return h1;
    let h = (Math.atan2(y, x) * 180) / Math.PI;
    return (h + 360) % 360;
  }

  World.shelf = shelf;
  global.World = World;
})(window);
