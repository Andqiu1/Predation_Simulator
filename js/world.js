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

  class World {
    constructor(cfg) {
      this.cfg = cfg;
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

      // Brains / hues used to seed the INITIAL population only. null = fresh
      // random brains (watch-from-scratch); non-null = a loaded snapshot.
      this.initPreyBrains = null;
      this.initPredBrains = null;
      this.initPreyHues = null;
      this.initPredHues = null;

      this.mode = 'scratch';   // 'scratch' | 'trained' — how the world was seeded
      this.selected = null;    // agent whose brain is shown in the NN panel
      this.founders = { predator: [], prey: [] }; // seed stock for immigrants
      this.immigrationOn = cfg.immigrationOn;
      this.learningOn = cfg.learningOn;

      this.spawnInitial();
    }

    // ---- setup -------------------------------------------------------------

    spawnInitial() {
      const cfg = this.cfg;

      this._spawnTerrain();      // rocks + bogs first, so life spawns clear of them

      this.agents = [];
      this._spawnSpecies('predator', cfg.numPredators, this.initPredBrains, this.initPredHues);
      this._spawnSpecies('prey', cfg.numPrey, this.initPreyBrains, this.initPreyHues);

      this.food = [];
      for (let i = 0; i < cfg.numFood; i++) this.food.push(this.newFood());

      this.corpses = [];
      this.fx = [];
      this.steps = 0;
      this.births = 0;
      this.deaths = 0;
      this.totalKills = 0;
      this.totalForage = 0;
      this.history = [];
      this.sampleEvery = 8;
      this.extinct = { predator: null, prey: null };
      this.terrainVersion++;
      this.selected = this.getBestAlive('predator') || this.getBestAlive('prey');
    }

    // Scatter rocks and bogs. Rocks are nudged apart from one another so they
    // don't fuse into one big wall; bogs may sit anywhere (even over a rock,
    // which just reads as a boulder in a puddle). Each rock also gets a ring of
    // jittered radius multipliers so the renderer can draw it as an irregular
    // boulder — collision and sight-blocking still use the plain circle.
    _spawnTerrain() {
      const cfg = this.cfg;
      this.rocks = [];
      this.hazards = [];

      for (let i = 0; i < cfg.numRocks; i++) {
        const radius = cfg.rockMinR + Math.random() * (cfg.rockMaxR - cfg.rockMinR);
        let x = 0, y = 0;
        for (let t = 0; t < 24; t++) {
          x = radius + Math.random() * (this.w - radius * 2);
          y = radius + Math.random() * (this.h - radius * 2);
          let ok = true;
          for (const r of this.rocks) {
            const dd = Math.hypot(x - r.x, y - r.y);
            if (dd < radius + r.radius + 26) { ok = false; break; }
          }
          if (ok) break;
        }
        const verts = [];
        const n = 11 + ((Math.random() * 4) | 0);
        for (let k = 0; k < n; k++) verts.push(0.82 + Math.random() * 0.30);
        this.rocks.push({ x, y, radius, verts });
      }

      for (let i = 0; i < cfg.numHazards; i++) {
        const radius = cfg.hazardMinR + Math.random() * (cfg.hazardMaxR - cfg.hazardMinR);
        const x = radius + Math.random() * (this.w - radius * 2);
        const y = radius + Math.random() * (this.h - radius * 2);
        this.hazards.push({ x, y, radius, seed: Math.random() * 100 });
      }
    }

    // Create `count` agents of a species, each with its own brain (a loaded
    // genome, or a fresh random one) and lineage hue, placed clear of terrain.
    // The genomes are also banked as "founders" so immigrants (and post-
    // extinction recolonisers) can draw on the same stock the world was seeded
    // from, be it random or pre-trained.
    _spawnSpecies(type, count, brains, hues) {
      const base = type === 'predator' ? 7 : 5;
      const founders = [];
      const nb = brains ? brains.length : 0;
      for (let i = 0; i < count; i++) {
        const brain = new NN.NeuralNet(this.cfg.layersFor(type));
        // Cycle through the loaded genomes if there are fewer than `count`, so
        // every seeded animal starts from a trained brain (with repeats), not a
        // random one — a snapshot with few survivors still fills the clearing
        // with competent stock. Fresh random brains only for scratch mode.
        if (nb > 0) {
          const k = i % nb;
          brain.fromGenome(brains[k]);
          const s2 = this._freeSpot(base + 4);
          const a2 = new Agent(type, s2.x, s2.y, brain);
          a2.hue = hues && hues[k] != null ? hues[k] : Math.random() * 360;
          this.agents.push(a2);
          founders.push({ genome: brain.toGenome(), hue: a2.hue });
          continue;
        }
        const s = this._freeSpot(base + 4);
        const a = new Agent(type, s.x, s.y, brain);
        a.hue = Math.random() * 360;
        this.agents.push(a);
        founders.push({ genome: brain.toGenome(), hue: a.hue });
      }
      this.founders[type] = founders;
    }

    newFood() {
      const s = this._freeSpot(6);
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
        const x = Math.random() * this.w, y = Math.random() * this.h;
        if (!this._inRock(x, y, pad) && !this._inHazard(x, y)) return { x, y };
      }
      for (let t = 0; t < 20; t++) {
        const x = Math.random() * this.w, y = Math.random() * this.h;
        if (!this._inRock(x, y, pad)) return { x, y };
      }
      return { x: Math.random() * this.w, y: Math.random() * this.h };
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
      const range = isPred ? cfg.predVisionRange : cfg.visionRange;
      const fov = isPred ? cfg.predFov : cfg.preyFov;
      const sectors = cfg.visionSectors;
      const chans = cfg.visionChannels;
      const sectorW = fov / sectors;
      const half = fov / 2;
      const range2 = range * range;
      const vals = new Float32Array(sectors * chans);
      // World-space position of the strongest thing seen in each sector/channel,
      // so the viewer can draw a ray from the agent to exactly what it perceives.
      const hits = new Array(sectors * chans).fill(null);
      const hasRocks = this.rocks.length > 0;

      // sizeFactor scales the signal: a fat, obese target is "noticed more" than a
      // skinny one (food passes 1). We only pay for the rock occlusion test on a
      // target that would actually become the new strongest in its sector.
      const consider = (ox, oy, channel, sizeFactor) => {
        const dx = ox - agent.x, dy = oy - agent.y;
        const d2 = dx * dx + dy * dy;
        if (d2 > range2 || d2 === 0) return;
        const ang = wrapAngle(Math.atan2(dy, dx) - agent.heading);
        if (ang < -half || ang > half) return;
        let sec = Math.floor((ang + half) / sectorW);
        if (sec < 0) sec = 0; else if (sec >= sectors) sec = sectors - 1;
        let intensity = (1 - Math.sqrt(d2) / range) * (sizeFactor || 1); // nearer/bigger = stronger
        if (intensity > 1) intensity = 1;
        const idx = sec * chans + channel;
        if (intensity > vals[idx]) {
          if (hasRocks && this._blocked(agent.x, agent.y, ox, oy)) return; // can't see through rock
          vals[idx] = intensity;
          hits[idx] = { x: ox, y: oy };
        }
      };

      this.agentGrid.forEach(agent.x, agent.y, range, (o) => {
        if (o === agent || !o.alive) return;
        consider(o.x, o.y, o.type === 'predator' ? 0 : 1, o.radius / o.baseRadius);
      });
      this.foodGrid.forEach(agent.x, agent.y, range, (f) => {
        if (f.active) consider(f.x, f.y, 2, 1);
      });

      // Obstacle channel: one ray down the centre of each sector, reporting how
      // close the nearest rock / bog / wall is in that direction.
      for (let s = 0; s < sectors; s++) {
        const ang = agent.heading - half + (s + 0.5) * sectorW;
        const dirx = Math.cos(ang), diry = Math.sin(ang);
        const d = this._terrainRay(agent.x, agent.y, dirx, diry, range);
        if (d < range) {
          const idx = s * chans + 3;
          vals[idx] = 1 - d / range;
          hits[idx] = { x: agent.x + dirx * d, y: agent.y + diry * d };
        }
      }

      // Body & danger senses layered on top of vision.
      let hunger = (cfg.fullEnergy - agent.energy) / cfg.fullEnergy; // 1 = starving
      if (hunger < 0) hunger = 0; else if (hunger > 1) hunger = 1;
      let fullness = (agent.energy - cfg.fullEnergy) / (cfg.lethalEnergy - cfg.fullEnergy);
      if (fullness < 0) fullness = 0; else if (fullness > 1) fullness = 1; // 1 = about to gorge
      let threat = 0; // strongest predator seen anywhere — "danger is near"
      for (let s = 0; s < sectors; s++) { const v = vals[s * chans]; if (v > threat) threat = v; }
      // Strongest sighting of what THIS animal eats (prey→food ch2, pred→prey ch1)
      // — used by learning to reward closing in on a meal.
      const foodChan = isPred ? 1 : 2;
      let targetSense = 0;
      for (let s = 0; s < sectors; s++) { const v = vals[s * chans + foodChan]; if (v > targetSense) targetSense = v; }
      const inHaz = this._inHazard(agent.x, agent.y) ? 1 : 0;

      const base = sectors * chans;
      const input = new Float32Array(base + 5);
      input.set(vals, 0);
      input[base] = hunger;
      input[base + 1] = fullness;
      input[base + 2] = agent.speed / agent.maxSpeed;
      input[base + 3] = inHaz;
      input[base + 4] = threat;

      agent.threat = threat;         // remembered for the learning reward (danger)
      agent.targetSense = targetSense; // …and for the "closing on a meal" reward
      agent.sensors = { vals, hits, range, sectors, chans, sectorW, half };
      return input;
    }

    // ---- one simulation step ----------------------------------------------

    step() {
      const cfg = this.cfg;
      this._rebuildGrids();

      // Phase 1: every agent senses and thinks against the SAME snapshot of
      // the world, so update order gives nobody fresher information.
      for (let i = 0; i < this.agents.length; i++) {
        const a = this.agents[i];
        if (!a.alive) continue;

        // Body condition drives size: skinny when starving, obese when over-full.
        a.radius = a.baseRadius * bodyRadiusMult(a.energy, cfg);
        a.prevEnergy = a.energy;             // baselines for this step's learning reward
        a.prevTargetSense = a.targetSense;   // (last step's sightings, for shaping deltas)
        a.prevThreat = a.threat;

        // With learning on, a little exploration jitter rides on the outputs;
        // reinforce() then credits the jitter that led to reward. The jitter
        // anneals with age: juveniles explore boldly, adults mostly exploit what
        // they've learned, so the noise cost is paid young and repaid for life.
        let sigma = 0;
        if (this.learningOn) {
          const f = 1 - a.age / cfg.learnExploreAnneal;
          sigma = cfg.learnExplore * (f > cfg.learnExploreFloor ? f : cfg.learnExploreFloor);
        }
        const out = a.brain.forward(this.sense(a), sigma); // [steer, throttle] in [-1, 1]
        a.lastOutput[0] = out[0];
        a.lastOutput[1] = out[1];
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
        let mult = bodySpeedMult(a.energy, cfg);        // hunger / over-full slows you
        if (a.digest > 0) { mult *= cfg.digestSlow; a.digest--; } // a fresh meal slows you
        if (inHaz) mult *= cfg.hazardSlow;              // bogs slow you
        a.speed = (0.25 + 0.75 * throttle) * a.maxSpeed * mult;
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
        if (a.type === 'prey') {
          a.energy -= cfg.moveCostPrey * (0.5 + a.speed / a.maxSpeed);
          a.fitness += 0.01; // longevity score (spotlight only — survival itself is the selection)
        } else {
          a.energy -= cfg.baseCostPred + cfg.moveCostPred * (a.speed / a.maxSpeed);
          a.fitness += 0.002;
        }
        if (inHaz) {
          a.energy -= cfg.hazardDrain; // bogs bleed energy
          if (a.speed > 0.6 && Math.random() < 0.06) this._addFx(a.x, a.y, 'splash');
        }

        if (a.energy <= 0) {
          a.energy = 0;
          a.alive = false;                       // starved
        } else if (a.energy >= cfg.lethalEnergy) {
          a.alive = false;                       // gorged to death
        }
      }

      this._rebuildGrids();  // positions changed; contact queries need fresh buckets
      this.handleEating();
      this.learn();          // each animal adapts its own brain from the outcome
      this.reproduce();      // continuous, energy-driven sexual breeding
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

      const tryOne = (type, below, chance) => {
        if (this.countAlive(type) >= below) return;
        if (Math.random() >= chance) return;
        const layers = cfg.layersFor(type);
        const living = this.agents.filter((a) => a.type === type && a.alive);
        let genome, hue;
        if (living.length > 0) {
          const src = living[(Math.random() * living.length) | 0];
          genome = src.brain.toGenome();
          hue = src.hue;
        } else {
          const stock = this.founders[type];
          if (!stock || stock.length === 0) return;
          const f = stock[(Math.random() * stock.length) | 0];
          genome = f.genome.slice();
          hue = f.hue;
        }
        NN.mutate(genome, cfg.mutationRate, cfg.mutationAmount);
        const brain = new NN.NeuralNet(layers).fromGenome(genome);
        // Wanderers arrive at the edge, as if walking in from the treeline.
        const s = this._edgeSpot(type === 'predator' ? 11 : 9);
        const a = new Agent(type, s.x, s.y, brain);
        a.hue = ((hue + NN.randn() * 5) % 360 + 360) % 360;
        a.energy = 1.3; // arrives with a little reserve from its travels
        this.agents.push(a);
      };

      tryOne('prey', cfg.preyImmigrateBelow, cfg.preyImmigrateChance);
      tryOne('predator', cfg.predImmigrateBelow, cfg.predImmigrateChance);
    }

    // A free spot near a random edge of the arena (for arriving wanderers).
    _edgeSpot(pad) {
      for (let t = 0; t < 30; t++) {
        const edge = (Math.random() * 4) | 0;
        let x, y;
        const m = 12;
        if (edge === 0) { x = m + Math.random() * 40; y = Math.random() * this.h; }
        else if (edge === 1) { x = this.w - m - Math.random() * 40; y = Math.random() * this.h; }
        else if (edge === 2) { x = Math.random() * this.w; y = m + Math.random() * 40; }
        else { x = Math.random() * this.w; y = this.h - m - Math.random() * 40; }
        if (!this._inRock(x, y, pad) && !this._inHazard(x, y)) return { x, y };
      }
      return this._freeSpot(pad);
    }

    handleEating() {
      const cfg = this.cfg;

      for (let i = 0; i < this.agents.length; i++) {
        const p = this.agents[i];
        if (p.type !== 'predator' || !p.alive) continue;
        if (p.energy >= p.satiated) continue; // well-fed: not hunting right now
        // Reach covers the fattest possible prey body plus a contact pad, with
        // a margin for the movement since the grid was rebuilt.
        this.agentGrid.forEach(p.x, p.y, p.radius + 14, (q) => {
          if (q.type !== 'prey' || !q.alive) return;
          if (p.energy >= p.satiated) return;   // filled up mid-bite — stop hunting
          const dx = q.x - p.x, dy = q.y - p.y;
          const r = p.radius + q.radius + 2;
          if (dx * dx + dy * dy < r * r) {
            if (this._inRock(q.x, q.y, cfg.coverPad)) return; // safe against cover
            q.alive = false;
            q.wasEaten = true;
            p.kills++;
            p.fitness += 1.0;
            p.energy += cfg.preyEnergyOnKill; // no cap — over-eating is possible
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
            q.fitness += 0.6;
            q.energy += cfg.foodEnergy; // no cap — over-eating is possible
            q.digest = cfg.digestSteps;
            this.totalForage++;
            if (Math.random() < 0.5) this._addFx(food.x, food.y, 'eat');
          }
        });
      }
    }

    // Lifetime learning. After the step's outcome is settled (moved, metabolised,
    // ate), every animal gets a reward and nudges its own brain toward what just
    // worked. The reward is mostly the energy it gained or lost this step — so a
    // catch or a good graze is strongly reinforced, idle wandering mildly
    // discouraged — plus, for prey, a penalty for how near a predator loomed, so
    // they come to value fleeing and cover for their own sake, not only after
    // the fatal moment (by which point there is nothing left to learn).
    learn() {
      if (!this.learningOn) return;
      const cfg = this.cfg;
      const p = { rate: cfg.learnRate, trace: cfg.learnTrace, baseline: cfg.learnBaseline };
      for (let i = 0; i < this.agents.length; i++) {
        const a = this.agents[i];
        if (!a.alive) continue;
        // Sparse energy reward (eating spikes it) + dense shaping: closing on a
        // meal is good; for prey, closing on a predator is bad. The shaping is
        // what the eligibility traces spread over the whole approach.
        let reward = (a.energy - a.prevEnergy)
          + cfg.learnApproach * (a.targetSense - a.prevTargetSense);
        if (a.type === 'prey') reward -= cfg.learnDanger * (a.threat - a.prevThreat);
        a.brain.reinforce(reward, p);
      }
    }

    // Spawn a purely-cosmetic event particle. These never touch the simulation;
    // the renderer fades them out. The list is capped so a mass die-off can't
    // let it balloon, and it is only worth spawning near real-time speeds.
    _addFx(x, y, kind) {
      if (this.fx.length > 240) return;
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

      const eligible = (a) =>
        a.alive && !paired.has(a) && a.cooldown <= 0 && a.age >= cfg.reproMinAge &&
        a.energy >= (a.type === 'prey' ? cfg.preyReproEnergy : cfg.predReproEnergy);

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
        if (Math.random() >= breedChance(a)) continue;

        // Find the nearest eligible partner of the same species.
        let mate = null, bestD = radius * radius;
        this.agentGrid.forEach(a.x, a.y, radius, (b) => {
          if (b === a || b.type !== a.type || !eligible(b)) return;
          const dx = b.x - a.x, dy = b.y - a.y;
          const d2 = dx * dx + dy * dy;
          if (d2 < bestD) { bestD = d2; mate = b; }
        });
        if (!mate) continue;

        // Child brain: a genetic crossover of both parents, then mutated.
        const g = NN.crossover(a.brain.toGenome(), mate.brain.toGenome());
        NN.mutate(g, cfg.mutationRate, cfg.mutationAmount);
        const brain = new NN.NeuralNet(cfg.layersFor(a.type)).fromGenome(g);

        // Child spawns between the parents, nudged clear of rocks and bogs.
        let cx = this.clampX((a.x + mate.x) / 2 + (Math.random() - 0.5) * 16);
        let cy = this.clampY((a.y + mate.y) / 2 + (Math.random() - 0.5) * 16);
        if (this._inRock(cx, cy, 6) || this._inHazard(cx, cy)) {
          const s = this._freeSpot(6);
          cx = s.x; cy = s.y;
        }
        const child = new Agent(a.type, cx, cy, brain);

        // Both parents pool a slice of energy; the child gets the taxed sum,
        // clamped to a healthy belly — nobody is born gorged into paralysis.
        const giveA = a.energy * 0.4;
        const giveB = mate.energy * 0.4;
        a.energy -= giveA;
        mate.energy -= giveB;
        child.energy = Math.min((giveA + giveB) * (1 - cfg.reproTax), cfg.fullEnergy);

        // Blend the two lineage hues (circular mean) with a little drift.
        child.hue = blendHue(a.hue, mate.hue) + NN.randn() * 4;
        child.hue = ((child.hue % 360) + 360) % 360;

        a.cooldown = mate.cooldown = isPrey ? cfg.reproCooldown : cfg.predReproCooldown;
        a.offspring++; mate.offspring++;
        a.fitness += 2; mate.fitness += 2;
        paired.add(a); paired.add(mate);

        newborns.push(child);
        this.births++;
      }

      for (let k = 0; k < newborns.length; k++) this.agents.push(newborns[k]);
    }

    // Food propagation + regrowth. Living plants age; a ripe one occasionally
    // seeds a fresh plant in the empty space beside it (reusing an eaten slot,
    // never inside a rock), so food creeps outward in visible patches. On top of
    // that, a background regrowth — proportional to how many slots have been
    // grazed empty — lets a wiped-out patch bounce back. With no population
    // caps, this regrowth rate IS the ecosystem's carrying capacity.
    replenishFood() {
      const cfg = this.cfg;
      let empty = 0;
      for (let f = 0; f < this.food.length; f++) {
        const food = this.food[f];
        if (!food.active) { empty++; continue; }
        food.age++;
        if (food.age >= cfg.foodMatureAge && Math.random() < cfg.foodSpreadChance) {
          if (this._seedNear(food.x, food.y)) food.age = 0; // rest after seeding
        }
      }
      // The more food has been eaten, the faster it grows back.
      let seeds = empty * cfg.foodRegrow;
      let n = Math.floor(seeds) + (Math.random() < (seeds - Math.floor(seeds)) ? 1 : 0);
      while (n-- > 0) {
        const slot = this._freeFoodSlot();
        if (slot < 0) break;
        this.food[slot] = this.newFood();
      }
    }

    // Drop a new plant near (x,y) into an empty food slot, avoiding rocks.
    // Returns true if one took root.
    _seedNear(x, y) {
      const cfg = this.cfg;
      const slot = this._freeFoodSlot();
      if (slot < 0) return false;
      for (let t = 0; t < 6; t++) {
        const ang = Math.random() * TWO_PI;
        const dist = cfg.foodSpreadMin + Math.random() * (cfg.foodSpreadDist - cfg.foodSpreadMin);
        const x2 = this.clampX(x + Math.cos(ang) * dist);
        const y2 = this.clampY(y + Math.sin(ang) * dist);
        if (this._inRock(x2, y2, 3)) continue;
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
        if (prey === 0 && this.extinct.prey == null) this.extinct.prey = this.steps;
        if (pred === 0 && this.extinct.predator == null) this.extinct.predator = this.steps;
      }
      this.history.push({ t: this.steps, prey, pred, food: this.countFood() });
      if (this.history.length > 360) {
        const kept = [];
        for (let i = 0; i < this.history.length; i += 2) kept.push(this.history[i]);
        this.history = kept;
        this.sampleEvery *= 2;
      }
    }

    // ---- seeding modes (used by the viewer's buttons) ---------------------

    // Start over with fresh random brains.
    reset() {
      this.initPreyBrains = this.initPredBrains = null;
      this.initPreyHues = this.initPredHues = null;
      this.mode = 'scratch';
      this.spawnInitial();
    }

    // Seed the initial population from a pre-trained snapshot, then let it live
    // and evolve continuously from there. Refuses (returns false) rather than
    // throwing if the snapshot is missing, empty, or built for a different
    // network architecture.
    loadPretrained(data) {
      const expectPred = NN.genomeLength(this.cfg.layersFor('predator'));
      const expectPrey = NN.genomeLength(this.cfg.layersFor('prey'));
      const valid = (arr, expected) =>
        Array.isArray(arr) && arr.length > 0 &&
        arr.every((g) => Array.isArray(g) && g.length === expected);
      if (!data || !valid(data.predBrains, expectPred) || !valid(data.preyBrains, expectPrey)) {
        console.warn('Pretrained snapshot missing or built for a different architecture; ignoring.');
        return false;
      }
      this.initPredBrains = data.predBrains.map((g) => g.slice());
      this.initPreyBrains = data.preyBrains.map((g) => g.slice());
      this.initPredHues = data.predHues ? data.predHues.slice() : null;
      this.initPreyHues = data.preyHues ? data.preyHues.slice() : null;
      this.mode = 'trained';
      this.spawnInitial();
      return true;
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
