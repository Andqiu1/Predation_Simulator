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

  // Wrap any angle into [-π, π]. Headings and view angles must stay bounded or
  // they slowly drift into huge values that cost precision (and once cost a
  // multi-hundred-iteration normalisation loop per glance).
  function wrapAngle(a) {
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

  // Does the segment (x0,y0)-(x1,y1) pass within r of (cx,cy)? Used for rocks
  // blocking line of sight.
  function segHitsCircle(x0, y0, x1, y1, cx, cy, r) {
    const dx = x1 - x0, dy = y1 - y0;
    const fx = x0 - cx, fy = y0 - cy;
    const aa = dx * dx + dy * dy;
    let t = aa === 0 ? 0 : -(fx * dx + fy * dy) / aa;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const px = x0 + t * dx - cx, py = y0 + t * dy - cy;
    return px * px + py * py <= r * r;
  }

  // ---- spatial hash grid -------------------------------------------------

  // A uniform bucket grid so vision, eating, and mate-finding query only the
  // neighbourhood instead of scanning every agent. With no population caps
  // this is what keeps large populations affordable: O(neighbours), not O(n).
  class Grid {
    constructor(w, h, cell) {
      this.cell = cell;
      this.cols = Math.max(1, Math.ceil(w / cell));
      this.rows = Math.max(1, Math.ceil(h / cell));
      this.buckets = new Array(this.cols * this.rows);
      for (let i = 0; i < this.buckets.length; i++) this.buckets[i] = [];
    }

    clear() {
      for (let i = 0; i < this.buckets.length; i++) this.buckets[i].length = 0;
    }

    insert(item, x, y) {
      let cx = (x / this.cell) | 0, cy = (y / this.cell) | 0;
      if (cx < 0) cx = 0; else if (cx >= this.cols) cx = this.cols - 1;
      if (cy < 0) cy = 0; else if (cy >= this.rows) cy = this.rows - 1;
      this.buckets[cy * this.cols + cx].push(item);
    }

    // Call cb for every item in buckets overlapping the circle (x,y,r). Items
    // just outside the circle can be included — callers do their own exact
    // distance check.
    forEach(x, y, r, cb) {
      let x0 = ((x - r) / this.cell) | 0, x1 = ((x + r) / this.cell) | 0;
      let y0 = ((y - r) / this.cell) | 0, y1 = ((y + r) / this.cell) | 0;
      if (x0 < 0) x0 = 0;
      if (y0 < 0) y0 = 0;
      if (x1 >= this.cols) x1 = this.cols - 1;
      if (y1 >= this.rows) y1 = this.rows - 1;
      for (let gy = y0; gy <= y1; gy++) {
        for (let gx = x0; gx <= x1; gx++) {
          const b = this.buckets[gy * this.cols + gx];
          for (let i = 0; i < b.length; i++) cb(b[i]);
        }
      }
    }
  }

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
  function cloneStock(s) {
    const c = (r) => Object.assign({}, r, { genome: Float32Array.from(r.genome) });
    return { predator: s.predator.map(c), prey: s.prey.map(c) };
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

      this.agentGrid = new Grid(this.w, this.h, 64);
      this.foodGrid = new Grid(this.w, this.h, 64);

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

      this._spawnTerrain();      // rocks + bogs first, so life spawns clear of them

      this.agents = [];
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

    // The land itself (see terrain.js), plus a coarse map of soil quality.
    _spawnTerrain() {
      const land = Terrain.generate(this.cfg);
      this.landSeed = land.seed;
      this.rocks = land.rocks;
      this.hazards = land.hazards;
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
      const founders = [];
      for (let i = 0; i < count; i++) {
        const brain = new NN.NeuralNet(this.cfg.layersFor(type));
        // Cycle through the loaded genomes if there are fewer than `count`.
        if (brains && brains.length) brain.fromGenome(brains[i % brains.length]);
        const s = this._freeSpot(base + 4);
        const a = new Agent(type, s.x, s.y, brain, this.cfg);
        this.agents.push(a);
        founders.push({ genome: brain.toGenome(), hue: a.hue, generation: 0 });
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
      const p = pad || 0;
      for (let i = 0; i < this.rocks.length; i++) {
        const r = this.rocks[i];
        const dx = x - r.x, dy = y - r.y;
        const rr = r.radius + p;
        if (dx * dx + dy * dy < rr * rr) return true;
      }
      return false;
    }

    // Is (x,y) inside any bog?
    _inHazard(x, y) {
      for (let i = 0; i < this.hazards.length; i++) {
        const hz = this.hazards[i];
        const dx = x - hz.x, dy = y - hz.y;
        if (dx * dx + dy * dy < hz.radius * hz.radius) return true;
      }
      return false;
    }

    _atWater(x, y) {
      const reach = this.cfg.drinkReach;
      for (let i = 0; i < this.hazards.length; i++) {
        const h = this.hazards[i], dx = x - h.x, dy = y - h.y, r = h.radius + reach;
        if (dx * dx + dy * dy < r * r) return true;
      }
      return false;
    }

    // Is the line of sight from (x0,y0) to (x1,y1) blocked by a rock?
    _blocked(x0, y0, x1, y1) {
      for (let i = 0; i < this.rocks.length; i++) {
        const r = this.rocks[i];
        if (segHitsCircle(x0, y0, x1, y1, r.x, r.y, r.radius)) return true;
      }
      return false;
    }

    // How far a ray from (x,y) along unit direction (dx,dy) travels before it
    // hits terrain: a rock, the edge of a bog, or an arena wall. Powers the
    // obstacle vision channel, so agents can SEE the terrain they must avoid
    // rather than only discovering it by collision. A bog the agent is already
    // wading in is skipped — the in-hazard body sense covers that, and skipping
    // it keeps the channel directional (which way OUT is shorter).
    _terrainRay(x, y, dx, dy, range) {
      let best = range;
      if (dx > 1e-9) best = Math.min(best, (this.w - x) / dx);
      else if (dx < -1e-9) best = Math.min(best, -x / dx);
      if (dy > 1e-9) best = Math.min(best, (this.h - y) / dy);
      else if (dy < -1e-9) best = Math.min(best, -y / dy);

      const test = (c, skipIfInside) => {
        const fx = x - c.x, fy = y - c.y;
        const b = fx * dx + fy * dy;
        const cc = fx * fx + fy * fy - c.radius * c.radius;
        if (cc <= 0) { if (!skipIfInside) best = 0; return; }
        if (b > 0) return; // circle is behind the ray
        const disc = b * b - cc;
        if (disc < 0) return;
        const t = -b - Math.sqrt(disc);
        if (t >= 0 && t < best) best = t;
      };
      for (let i = 0; i < this.rocks.length; i++) test(this.rocks[i], false);
      for (let i = 0; i < this.hazards.length; i++) test(this.hazards[i], true);
      return best < 0 ? 0 : best;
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

    _rebuildGrids() {
      this.agentGrid.clear();
      for (let i = 0; i < this.agents.length; i++) {
        const a = this.agents[i];
        if (a.alive) this.agentGrid.insert(a, a.x, a.y);
      }
      this.foodGrid.clear();
      for (let i = 0; i < this.food.length; i++) {
        const f = this.food[i];
        if (f.active) this.foodGrid.insert(f, f.x, f.y);
      }
    }

    // ---- sensing -----------------------------------------------------------

    // Build the input vector for one agent: for each vision sector, the
    // strongest predator / prey / food / obstacle signal, then five body/danger
    // senses — hunger, over-fullness, own speed, whether it's wading through a
    // bog, and how close the nearest predator is. Rocks occlude vision, bigger
    // bodies are easier to spot, and the two species have very different eyes:
    // prey see almost all the way around but not far; predators see a narrow,
    // long cone straight ahead.
    sense(agent) {
      const cfg = this.cfg;
      const isPred = agent.type === 'predator';
      // Night shortens sight, less so for hunters.
      const dark = this.darkness();
      const range = (isPred ? cfg.predVisionRange : cfg.visionRange) * (1 - dark * (isPred ? cfg.nightPred : cfg.nightPrey));
      const fov = isPred ? cfg.predFov : cfg.preyFov;
      const sectors = cfg.visionSectors, chans = cfg.visionChannels;
      const sectorW = fov / sectors, half = fov / 2;
      const n = sectors * chans;
      let S = agent.sensors;
      if (!S) {
        S = agent.sensors = {
          vals: new Float32Array(n), angs: new Float32Array(n),
          hx: new Float32Array(n), hy: new Float32Array(n),
          range, sectors, chans, sectorW, half,
        };
      }
      S.range = range;
      const vals = S.vals, angs = S.angs;
      vals.fill(0);
      const ax = agent.x, ay = agent.y, heading = agent.heading, range2 = range * range;
      // Only terrain within sight can block or be seen; test against just that.
      const allRocks = this.rocks, allHazards = this.hazards;
      const nearby = (c) => {
        const dx = c.x - ax, dy = c.y - ay, r = range + c.radius;
        return dx * dx + dy * dy < r * r;
      };
      this.rocks = allRocks.filter(nearby);
      this.hazards = allHazards.filter(nearby);
      const hasRocks = this.rocks.length > 0;

      let mate = null, mateD = range2;
      const wantsMate = this._canBreed(agent);
      const consider = (ox, oy, channel, sizeFactor) => {
        const dx = ox - ax, dy = oy - ay;
        const d2 = dx * dx + dy * dy;
        if (d2 > range2 || d2 === 0) return;
        const ang = wrapAngle(Math.atan2(dy, dx) - heading);
        if (ang < -half || ang > half) return;
        let sec = ((ang + half) / sectorW) | 0;
        if (sec >= sectors) sec = sectors - 1;
        let intensity = (1 - Math.sqrt(d2) / range) * sizeFactor; // nearer/bigger = stronger
        if (intensity > 1) intensity = 1;
        const idx = sec * chans + channel;
        // Only pay for the rock occlusion test on a would-be new strongest.
        if (intensity > vals[idx]) {
          if (hasRocks && this._blocked(ax, ay, ox, oy)) return;
          vals[idx] = intensity;
          angs[idx] = ang;
          S.hx[idx] = ox; S.hy[idx] = oy;
        }
      };

      this.agentGrid.forEach(ax, ay, range, (o) => {
        if (o === agent || !o.alive) return;
        consider(o.x, o.y, o.type === 'predator' ? 0 : 1, o.radius / o.baseRadius);
        if (wantsMate && o.type === agent.type && this._compatible(agent, o) && this._canBreed(o)) {
          const dx = o.x - ax, dy = o.y - ay, d2 = dx * dx + dy * dy;
          if (d2 < mateD) { mateD = d2; mate = o; }
        }
      });
      // Predators don't eat plants, but the channel still tells them where prey gather.
      this.foodGrid.forEach(ax, ay, range, (f) => {
        if (f.active) consider(f.x, f.y, 2, 1);
      });

      // Obstacle channel: one ray down the centre of each sector, reporting how
      // close the nearest rock / bog / wall is in that direction.
      for (let s = 0; s < sectors; s++) {
        const ang = heading - half + (s + 0.5) * sectorW;
        const dirx = Math.cos(ang), diry = Math.sin(ang);
        const d = this._terrainRay(ax, ay, dirx, diry, range);
        if (d < range) {
          const idx = s * chans + 3;
          vals[idx] = 1 - d / range;
          S.hx[idx] = ax + dirx * d; S.hy[idx] = ay + diry * d;
        }
      }

      // Strongest predator sighting, and strongest sighting of a meal.
      const mealChan = isPred ? 1 : 2;
      let threat = 0, threatAng = 0, target = 0, targetAng = 0;
      for (let s = 0; s < sectors; s++) {
        const t = s * chans, m = t + mealChan;
        if (vals[t] > threat) { threat = vals[t]; threatAng = angs[t]; }
        if (vals[m] > target) { target = vals[m]; targetAng = angs[m]; }
      }
      const closing = (now, before) => {
        if (now === 0 || before === 0) return 0;
        const v = (now - before) * cfg.closingGain;
        return v > 1 ? 1 : v < -1 ? -1 : v;
      };

      const input = agent.input;
      input.set(vals, 0);
      let hunger = (cfg.fullEnergy - agent.energy) / cfg.fullEnergy; // 1 = starving
      hunger = hunger < 0 ? 0 : hunger > 1 ? 1 : hunger;
      let fullness = (agent.energy - cfg.fullEnergy) / (cfg.lethalEnergy - cfg.fullEnergy);
      fullness = fullness < 0 ? 0 : fullness > 1 ? 1 : fullness; // 1 = about to gorge
      input[n] = hunger;
      input[n + 1] = fullness;
      input[n + 2] = agent.speed / agent.maxSpeed;
      input[n + 3] = this._inHazard(ax, ay) ? 1 : 0;
      input[n + 4] = threat;
      input[n + 5] = target ? Math.sin(targetAng) : 0;
      input[n + 6] = target ? Math.cos(targetAng) : 0;
      input[n + 7] = closing(target, agent.targetSense);
      input[n + 8] = threat ? Math.sin(threatAng) : 0;
      input[n + 9] = threat ? Math.cos(threatAng) : 0;
      input[n + 10] = closing(threat, agent.threat);
      input[n + 11] = agent.lastOutput[0];
      input[n + 12] = this._inRock(ax, ay, cfg.coverPad) ? 1 : 0;

      // Animals smell water from afar, over rocks and all.
      let wa = 0, wn = 0;
      if (cfg.thirst) {
        let best = 1e9, spot = null;
        for (const h of allHazards) {
          const d = Math.hypot(h.x - ax, h.y - ay) - h.radius;
          if (d < best) { best = d; spot = h; }
        }
        if (spot) {
          wa = Math.atan2(spot.y - ay, spot.x - ax) - heading;
          wn = best < 0 ? 1 : Math.max(cfg.waterSmellMin, 1 - best / cfg.waterSmell);
        }
      }
      input[n + 13] = cfg.thirst ? 1 - agent.water : 0;
      input[n + 14] = wn ? Math.sin(wa) : 0;
      input[n + 15] = wn ? Math.cos(wa) : 0;
      input[n + 16] = wn;
      input[n + 17] = dark;
      input[n + 18] = cfg.stamina ? 1 - agent.stamina : 0;
      const ma = mate ? Math.atan2(mate.y - ay, mate.x - ax) - heading : 0;
      input[n + 19] = mate ? Math.sin(ma) : 0;
      input[n + 20] = mate ? Math.cos(ma) : 0;
      input[n + 21] = mate ? 1 - Math.sqrt(mateD) / range : 0;
      agent.waterSense = wn;

      this.rocks = allRocks;
      this.hazards = allHazards;
      agent.threat = threat;
      agent.targetSense = target;
      return input;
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
    _compatible(a, b) { return !this.cfg.sexes || a.sex !== b.sex; }

    // ---- one simulation step ----------------------------------------------

    step() {
      const cfg = this.cfg;
      const learnParams = {
        rate: cfg.learnRate, criticRate: cfg.learnCriticRate, gamma: cfg.learnGamma,
        trace: cfg.learnTrace, anchor: cfg.learnAnchor,
      };
      this._rebuildGrids();

      // Phase 1: every agent senses and thinks against the SAME snapshot of
      // the world, so update order gives nobody fresher information.
      for (let i = 0; i < this.agents.length; i++) {
        const a = this.agents[i];
        if (!a.alive) continue;

        // Body condition drives size: skinny when starving, obese when over-full.
        a.radius = a.baseRadius * (cfg.bodyCondition ? bodyRadiusMult(a.energy, cfg) : 1);
        const oldWater = a.waterSense || 0;
        const oldTarget = a.targetSense, oldThreat = a.threat;
        const input = this.sense(a);

        // Exploration anneals with age: juveniles try things, adults mostly
        // use what they know.
        let sigma = 0;
        if (this.learningOn) {
          const f = 1 - a.age / cfg.learnExploreAnneal;
          sigma = cfg.learnExplore * (f > cfg.learnExploreFloor ? f : cfg.learnExploreFloor);
        }
        const out = a.brain.forward(input, sigma); // [steer, throttle], about [-1, 1]
        if (this.learningOn) {
          // Reward for everything since the last decision. A meal that was just
          // eaten vanishes from sight; that must not read as "lost the meal".
          // A full animal gets no credit for chasing food it won't eat.
          let reward = a.energy - a.prevEnergy;
          if (!a.ate && !a.sated) reward += cfg.learnApproach * (a.targetSense - oldTarget);
          if (a.type === 'prey') reward -= cfg.learnDanger * (a.threat - oldThreat);
          // Thirsty animals are rewarded for nearing water and for drinking.
          if (cfg.thirst) reward += cfg.learnApproach * (1 - a.water) * ((a.waterSense || 0) - oldWater) + (a.drank || 0);
          a.brain.learn(reward, learnParams);
        } else if (a.brain.primed) a.brain.forget();
        a.prevEnergy = a.energy;
        a.drank = 0;
        a.ate = false;
        a.sated = a.energy >= a.satiated;
        a.lastOutput[0] = out[0] < -1 ? -1 : out[0] > 1 ? 1 : out[0];
        a.lastOutput[1] = out[1] < -1 ? -1 : out[1] > 1 ? 1 : out[1];
      }

      // Phase 2: everyone acts on their decision, then pays for it.
      for (let i = 0; i < this.agents.length; i++) {
        const a = this.agents[i];
        if (!a.alive) continue;

        // Steering + throttle. Throttle maps to a minimum-to-max speed band so
        // agents always drift a little (no "freeze in place" strategy) — unless a
        // body/terrain penalty knocks the multiplier to zero.
        a.heading = wrapAngle(a.heading + a.lastOutput[0] * a.maxTurn);
        const throttle = (a.lastOutput[1] + 1) / 2; // 0..1

        const inHaz = this._inHazard(a.x, a.y);
        let mult = cfg.bodyCondition ? bodySpeedMult(a.energy, cfg) : 1; // hunger / over-full slows you
        if (a.unborn) mult *= cfg.carrySlow;                     // carrying young slows you
        if (cfg.stamina) {
          if (a.stamina <= cfg.tiredBelow) mult *= cfg.tiredSlow;           // worn out
          a.stamina += throttle > cfg.sprintAbove ? -cfg.sprintCost * (throttle - cfg.sprintAbove) / cfg.sprintRange : cfg.restGain;
          a.stamina = a.stamina < 0 ? 0 : a.stamina > 1 ? 1 : a.stamina;
        }
        if (cfg.thirst) {
          a.water = Math.max(0, a.water - 1 / cfg.thirstTime);
          if (a.water < cfg.drinkBelow && this._atWater(a.x, a.y)) {
            const sip = Math.min(1 - a.water, cfg.drinkRate);
            a.water += sip;
            a.drank = (a.drank || 0) + sip * cfg.drinkReward;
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

        for (let k = 0; k < this.rocks.length; k++) {
          const rock = this.rocks[k];
          const ddx = nx - rock.x, ddy = ny - rock.y;
          const md = rock.radius + r;
          const d2 = ddx * ddx + ddy * ddy;
          if (d2 < md * md && d2 > 1e-6) {
            const d = Math.sqrt(d2);
            const nxn = ddx / d, nyn = ddy / d;   // outward surface normal
            nx = rock.x + nxn * md;               // push back to the surface
            ny = rock.y + nyn * md;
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
          this.window.preySteps++;
          a.energy -= cfg.moveCostPrey * (cfg.idleCostPrey + a.speed / a.maxSpeed);
          a.fitness += cfg.fitStepPrey; // longevity (spotlight only: survival itself is the selection)
        } else {
          this.window.predSteps++;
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

      this._rebuildGrids();  // positions changed; contact queries need fresh buckets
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
        const brain = new NN.NeuralNet(layers).fromGenome(genome);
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
      const cfg = this.cfg;

      for (let i = 0; i < this.agents.length; i++) {
        const p = this.agents[i];
        if (p.type !== 'predator' || !p.alive) continue;
        if (p.energy >= p.satiated || p.handling > 0) continue; // fed, or busy with its last catch
        // Reach covers the fattest possible prey body plus a contact pad, with
        // a margin for the movement since the grid was rebuilt.
        this.agentGrid.forEach(p.x, p.y, p.radius + 14, (q) => {
          if (q.type !== 'prey' || !q.alive) return;
          if (p.energy >= p.satiated || p.handling > 0) return;
          const dx = q.x - p.x, dy = q.y - p.y;
          const r = p.radius + q.radius + cfg.killReach;
          if (dx * dx + dy * dy < r * r) {
            if (this._inRock(q.x, q.y, cfg.coverPad)) return; // safe against cover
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
          }
        });
      }

      for (let j = 0; j < this.agents.length; j++) {
        const q = this.agents[j];
        if (q.type !== 'prey' || !q.alive) continue;
        if (q.energy >= q.satiated) continue; // full: leaves the rest of the food be
        this.foodGrid.forEach(q.x, q.y, q.radius + 8, (food) => {
          if (!food.active) return;
          if (q.energy >= q.satiated) return;   // sated mid-graze — stop foraging
          const dx = food.x - q.x, dy = food.y - q.y;
          const r = q.radius + food.radius;
          if (dx * dx + dy * dy < r * r) {
            food.active = false;
            q.foodEaten++;
            q.ate = true;
            this.window.forage++;
            q.fitness += cfg.fitMeal;
            q.energy += cfg.foodEnergy; // no cap — over-eating is possible
            q.digest = cfg.digestSteps;
            this.totalForage++;
            if (!this.hidden && Math.random() < 0.5) this._addFx(food.x, food.y, 'eat');
          }
        });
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
      const cfg = this.cfg;
      const newborns = [];
      const paired = new Set();

      const eligible = (a) => !paired.has(a) && this._canBreed(a);

      // Chance this pairing yields a child given local crowding of its own
      // kind: 1 when uncrowded, tapering to 0 as neighbours exceed comfort+span.
      const breedChance = (a) => {
        const isPrey = a.type === 'prey';
        const cr = isPrey ? cfg.preyCrowdRadius : cfg.predCrowdRadius;
        const cr2 = cr * cr;
        let n = 0;
        this.agentGrid.forEach(a.x, a.y, cr, (b) => {
          if (b !== a && b.alive && b.type === a.type) {
            const dx = b.x - a.x, dy = b.y - a.y;
            if (dx * dx + dy * dy <= cr2) n++;
          }
        });
        const comfort = isPrey ? cfg.preyCrowdComfort : cfg.predCrowdComfort;
        const span = isPrey ? cfg.preyCrowdSpan : cfg.predCrowdSpan;
        if (n <= comfort) return 1;
        const c = 1 - (n - comfort) / span;
        return c < 0 ? 0 : c;
      };

      for (let i = 0; i < this.agents.length; i++) {
        const a = this.agents[i];
        if (!eligible(a)) continue;
        const isPrey = a.type === 'prey';
        const radius = isPrey ? cfg.matingRadius : cfg.predMatingRadius;

        // Crowding may cost this animal its chance to breed this step.
        if (NN.random() >= breedChance(a)) continue;

        // Find the nearest eligible partner of the same species.
        let mate = null, bestD = radius * radius;
        this.agentGrid.forEach(a.x, a.y, radius, (b) => {
          if (b === a || b.type !== a.type || !this._compatible(a, b) || !eligible(b)) return;
          const dx = b.x - a.x, dy = b.y - a.y;
          const d2 = dx * dx + dy * dy;
          if (d2 < bestD) { bestD = d2; mate = b; }
        });
        if (!mate) continue;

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
        paired.add(a); paired.add(mate);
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
      const brain = new NN.NeuralNet(this.cfg.layersFor(mother.type)).fromGenome(young.genome);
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
        if (food.life > cfg.foodLifespan && NN.random() < cfg.witherChance) { food.active = false; continue; } // withers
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
      let near = 0;
      this.foodGrid.forEach(x, y, cfg.foodCrowdRadius, (f) => {
        const dx = f.x - x, dy = f.y - y;
        if (f.active && dx * dx + dy * dy < r2) near++;
      });
      if (near > cfg.foodCrowdMax) return false;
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
      const keep = [];
      for (let i = 0; i < this.agents.length; i++) {
        const a = this.agents[i];
        if (a.alive) { keep.push(a); continue; }
        this.deaths++;
        this._enshrine(a);
        this.corpses.push({
          x: a.x, y: a.y, heading: a.heading, radius: a.radius, type: a.type,
          eaten: a.wasEaten, ttl: this.cfg.corpseTtl, max: this.cfg.corpseTtl,
        });
      }
      this.agents = keep;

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
      for (const a of this.agents) {
        a.embody(this.cfg);
        // The eye's shape is cached per animal; rebuild it at the new range.
        a.sensors = null;
      }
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
    serialize() {
      const brainOf = (b) => ({
        w: b.w.slice(), birth: b.birth.slice(), h2: b.activations[2].slice(),
        trace: b.trace ? b.trace.slice() : null,
        age: b.age, value: b.value, primed: b.primed, plasticity: b.plasticity,
      });
      const agent = (a) => {
        const o = { brain: brainOf(a.brain), lastOutput: a.lastOutput.slice(),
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
        hall: cloneStock(this.hall), founders: cloneStock(this.founders),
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
      this._mapSoil();
      this.hall = cloneStock(d.hall);
      this.founders = cloneStock(d.founders);
      this.corpses = []; this.fx = [];
      this.agents = d.agents.map((s) => {
        const b = new NN.NeuralNet(this.cfg.layersFor(s.type));
        b.w.set(s.brain.w); b.birth.set(s.brain.birth); b.activations[2].set(s.brain.h2);
        if (s.brain.trace) b.trace = Float32Array.from(s.brain.trace);
        b.age = s.brain.age; b.value = s.brain.value; b.primed = s.brain.primed; b.plasticity = s.brain.plasticity;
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

  global.World = World;
})(window);
