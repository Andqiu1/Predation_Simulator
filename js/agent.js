/*
 * agent.js — configuration constants and the Agent class.
 *
 * An Agent is either a 'predator' or 'prey'. It carries a NeuralNet brain, a
 * bit of physics state (position, heading, speed), and an energy budget. Energy
 * is the currency of life here: agents spend it to move, gain it by eating, and
 * once they have banked enough they reproduce — there are no generations.
 */
(function (global) {
  'use strict';

  const TWO_PI = Math.PI * 2;

  // Central tuning knobs for the whole simulation. Grouped here so behaviour is
  // easy to tweak without hunting through the code.
  const CONFIG = {
    width: 900,
    height: 600,

    // Starting population sizes. After this the counts float freely as agents
    // are born and die — there are NO population caps. Carrying capacity is
    // emergent: the food supply limits prey, and prey limit predators. A
    // prey-heavy pyramid plus the satiation damper (below) is what lets the two
    // species coexist instead of boom-bust crashing to extinction.
    numPrey: 70,
    numPredators: 8,
    numFood: 170,

    // Vision: a forward-facing arc split into sectors. Each sector reports the
    // strongest predator / prey / food / obstacle signal it can see (4
    // channels). The two species see the world differently, like real animals:
    // prey have wide, near-panoramic grazing vision; predators trade width for
    // a longer, forward-focused hunter's gaze.
    visionSectors: 7,
    visionChannels: 4,        // predator, prey, food, obstacle (rock/bog/wall)
    preyFov: Math.PI * 1.7,   // ~306° — eyes on the sides of the head
    predFov: Math.PI * 0.9,   // ~162° — binocular, forward-facing
    visionRange: 140,         // prey eyesight
    predVisionRange: 185,     // predators see further

    // Movement. Predators are faster in a straight line, but prey are far more
    // agile — a vole can cut and juke tighter than a fox can follow, which is
    // its one real escape edge and the reason a chase isn't a guaranteed kill.
    maxSpeedPrey: 2.62,
    maxSpeedPred: 2.9,   // a straight-line chase advantage over prey…
    preyMaxTurn: 0.46,   // …that prey answer with sharper turning
    predMaxTurn: 0.30,

    // Energy economy. Everything costs energy; food / kills replenish it. Energy
    // is also the currency of reproduction, so it drives the whole ecosystem.
    moveCostPrey: 0.0009,
    baseCostPred: 0.0011,
    moveCostPred: 0.0016,
    foodEnergy: 0.35,
    preyEnergyOnKill: 0.7, // enough that an occasional catch sustains a hunter, but
                            // low enough that predators can't wipe the prey out

    // Body condition. Energy doubles as "fullness": an agent's belly runs from
    // empty (starving, skinny, sluggish) through healthy to over-full (obese,
    // sluggish again) and finally lethal. There is no hard cap — gorging past
    // immobileEnergy freezes an agent in place, and past lethalEnergy it dies.
    hungerSlowEnergy: 0.6,  // below this, hunger starts to sap speed — this (and
                            //   every other body effect) applies to PREDATORS as
                            //   much as prey: a hungry hunter is visibly lean and
                            //   sluggish, which is its own pressure to keep eating
    hungerSlowMult: 0.5,    // speed multiplier when totally starving (energy→0)
    // A belly this full stops the animal hunting/foraging — the ecosystem's main
    // damper. Predators satiate EARLY: a fed fox stops chasing well before it is
    // stuffed, which hands the prey a breathing-space refuge exactly when
    // predation would otherwise peak. Prey can stockpile more before they stop
    // grazing, so they bank energy to out-breed the losses.
    predSatiatedEnergy: 1.8,
    preySatiatedEnergy: 2.4,
    fullEnergy: 2.2,        // above this an over-full belly starts to slow it down
    immobileEnergy: 3.2,    // gorged to a standstill
    lethalEnergy: 4.6,      // ate itself to death — a wide margin above "immobile",
                            //   so dying this way takes real gluttony, not a meal
    handlingSteps: 160,      // a predator busy eating can't catch anything else — this
                            //   stops one pack from emptying the map in seconds
    digestSteps: 20,        // a fresh meal slows you while you digest it
    digestSlow: 0.6,        // speed multiplier during digestion
    bodySizeMin: 0.55,      // radius multiplier when skinny (starving)
    bodySizeMax: 2.0,       // radius multiplier when obese

    // Reproduction (continuous — there are no generations). Breeding is sexual:
    // two mature, well-fed adults of the SAME species that meet in space pair up
    // and pool energy into a single child, whose brain is a genetic crossover of
    // both parents' networks (then mutated). The agents that hunt and forage best
    // are the ones that live long enough, and find a partner, to leave descendants.
    preyReproEnergy: 0.8,   // energy each prey parent needs before it can reproduce
    predReproEnergy: 1.5,   // a hunter must be well-fed (several kills) to breed — this
                            //   slow, high-bar predator cycle is the trophic pyramid
                            //   that keeps hunters from out-breeding their prey
    reproMinAge: 40,        // a newborn must mature this many steps before breeding
    reproCooldown: 45,      // steps a prey parent recharges between births — prey
                            //   breed briskly to stay ahead of predation
    predReproCooldown: 300, // predators breed slowly — few, long-lived hunters
    reproTax: 0.12,         // fraction of pooled energy burned as reproduction overhead
    matingRadius: 120,      // prey partners must nearly meet to pair
    predMatingRadius: 240,  // predators range over a whole hunting territory, so two
                            //   eligible hunters can pair across a wider gap — this is
                            //   what keeps the sparse predator population able to breed

    // Density-dependent breeding (logistic carrying capacity). Instead of a hard
    // population cap, a crowded animal simply breeds less: nearby rivals of its
    // own kind mean more competition for food and space, so each pairing may
    // fail. This is what damps the predator/prey boom-bust into a coexisting
    // oscillation — and it is a soft ceiling, not a wall, so a species can still
    // spike well past its comfortable density when conditions are rich.
    preyCrowdRadius: 110,   // prey "feel" rivals only nearby — a local grazing patch
    preyCrowdComfort: 2,    // prey breed freely below this many neighbours…
    preyCrowdSpan: 4,       //   …and not at all once neighbours exceed comfort+span.
                            //   Kept tight so prey settle WELL below what the food can
                            //   feed — otherwise a birth pulse strips the food and the
                            //   whole cohort starves at once
    predCrowdRadius: 270,   // predators are territorial: they feel rivals across a
                            //   wide range, so their numbers self-limit regionally
                            //   long before they can overhunt the prey to collapse
    predCrowdComfort: 1,
    predCrowdSpan: 3,

    // Terrain. Rocks are solid: they block movement AND line of sight — you can
    // neither path nor see through one. Bogs (hazard pools) slow anything inside
    // them and steadily bleed its energy. A scatter of rocks also gives prey
    // line-of-sight refuges, which helps damp the predator/prey oscillation.
    numRocks: 9,
    coverPad: 13,          // prey pressed within this margin of a boulder are "in
                           //   cover" — a fox can't dig them out, so rocks are true
                           //   refuges. This is the ecosystem's key stabiliser: a
                           //   sheltering remnant always survives a predator peak, so
                           //   the prey/predator cycle oscillates instead of crashing
                           //   to zero — and it gives the obstacle sense real meaning,
                           //   since fleeing toward cover is now a survival skill
    numHazards: 3,
    hazardSlow: 0.5,       // speed multiplier while wading through a bog
    hazardDrain: 0.004,    // extra energy lost per step in a bog

    // Food propagation. A plant left uneaten long enough starts seeding new
    // plants in the empty space around it, so food grows in spreading patches.
    // On top of that a background regrowth (proportional to how much has been
    // grazed away) lets a wiped-out patch bounce back — this is what keeps the
    // prey/food loop from overshooting into a total crash.
    foodMatureAge: 90,     // steps before a plant is ripe enough to spread
    foodCrowdRadius: 40,   // a plant with more than foodCrowdMax others this near
    foodCrowdMax: 3,       //   doesn't spread
    foodLifespan: 700,     // steps before an ungrazed plant starts to wither
    foodSpreadChance: 0.06,// per-step chance a ripe plant seeds a neighbour
    foodSpreadMin: 10,     // a seedling lands at least this far from its parent…
    foodSpreadDist: 34,    // …and at most this far
    foodRegrow: 0.012,     // background regrowth per empty slot per step — with no
                           //   population caps this is the ecosystem's true carrying
                           //   capacity, so nudge it with care

    corpseTtl: 90,         // steps a corpse stays visible while it fades away

    // Immigration — the "rescue effect" of a real forest. The clearing is one
    // patch of a much larger wood, so now and then a wanderer drifts in from
    // outside. This is what turns a fragile boom-bust that always ends in
    // extinction into a lasting, oscillating ecosystem, WITHOUT any upper cap:
    // a wanderer only ever arrives to refill a thinned or empty species, never
    // to hold a thriving one back. Toggle it off to watch a truly isolated
    // arena, where a species that crashes is gone for good.
    immigrationOn: true,
    immigrationInterval: 80,   // consider a new arrival this often (steps)
    preyImmigrateBelow: 45,    // prey wander in while the clearing holds fewer than this
    predImmigrateBelow: 8,     // predators are rarer wanderers, but reliably recolonise
    preyImmigrateChance: 0.55, // per-interval chance of a prey arrival when below the line
    predImmigrateChance: 0.45, //   a thinned fox pack so the clearing keeps its hunters

    // Lifetime learning (actor-critic, see NN.learn). On top of evolution, every
    // animal adapts its own brain as it lives. Reward is the energy it gained
    // or lost, plus shaping for closing on a meal and, for prey, for keeping
    // away from predators.
    learningOn: true,
    learnExplore: 0.1,       // a juvenile's exploration jitter on each output…
    learnExploreAnneal: 500, // …which decays over this many steps…
    learnExploreFloor: 0.15, // …to this fraction
    learnRate: 0.5,          // actor step size
    learnCriticRate: 0.01,   // critic step size
    learnGamma: 0.95,        // how far ahead the critic looks
    learnTrace: 0.88,        // how far back credit reaches
    learnAnchor: 0.0004,     // pull back toward the inborn brain, per step
    learnApproach: 0.6,      // reward per unit increase in "meal in sight"
    learnDanger: 0.5,        // prey penalty per unit increase in "predator near"
    inheritLearned: 0.25,    // share of what a parent learned that its children get

    // Realism. Each switch can be set per world (see rules.js).
    sexes: true,         // breeding takes one male and one female
    bothBrains: true,    // young mix both parents' brains; off = copy of one parent
    bodyCondition: true, // starving and overfed animals slow down; gorging kills
    thirst: true,        // animals must drink
    ageing: true,        // animals die of old age
    pregnancy: false,    // females carry their young before giving birth
    dayNight: false,     // it gets dark, and eyes work less well
    seasons: false,      // plants grow fast in summer and hardly in winter
    stamina: false,      // sprinting tires animals out
    thirstTime: 1300,    // steps from fully watered to parched
    drinkReach: 12,      // how near water an animal must be to drink
    drinkRate: 0.05,
    parchedDrain: 0.006, // energy lost per step while parched
    preyLifespan: 2600,
    predLifespan: 4200,
    gestation: 90,
    dayLength: 1500,
    yearLength: 9000,
    sprintCost: 0.011,
    restGain: 0.006,

    // Smaller constants, kept here so mechanics.html can quote them.
    baseRadiusPred: 7, baseRadiusPrey: 5,
    idleSpeed: 0.25,        // share of top speed at zero throttle
    idleCostPrey: 0.5,      // prey burn this share of moveCostPrey standing still
    killReach: 2,           // gap between bodies that still counts as a catch
    plantRadius: 3,
    closingGain: 20,        // scales the "closing" senses
    waterSmell: 400,        // how far off water can be sensed as nearer or further
    waterSmellMin: 0.05,
    drinkBelow: 0.97,       // animals with more water than this don't drink
    drinkReward: 0.5,
    tiredBelow: 0.05, tiredSlow: 0.6, sprintAbove: 0.7, sprintRange: 0.3,
    carrySlow: 0.85,
    nightStart: 0.6, nightPred: 0.3, nightPrey: 0.5,
    seasonSwing: 0.75,
    spanMin: 0.8, spanRange: 0.4,
    parentShare: 0.4,       // share of energy each parent gives its young
    newbornWater: 0.5,
    witherChance: 0.01,
    wandererEnergy: 1.3,

    // Spotlight score: picks the "best" animal to follow, and which living
    // animals' brains are passed on first. It doesn't decide who breeds.
    fitCatch: 1, fitMeal: 0.6, fitYoung: 2, fitStepPred: 0.002, fitStepPrey: 0.01,
    // Hall of fame score.
    hallCatch: 1, hallMeal: 0.35, hallYoung: 1.5, hallAge: 800, hallMin: 1,

    // Hall of fame: the most successful animals a world has seen. Wanderers are
    // bred from it, so a crash doesn't throw away what evolution found.
    hallSize: 24,
    hallFade: 0.985,         // old records fade per immigration check

    // Mutation applied to each child's inherited brain.
    mutationRate: 0.08,   // chance each gene mutates
    mutationAmount: 0.28, // std-dev of the nudge, scaled by each genome's own meta gene

    // Network shapes. Inputs = visionSectors*4 vision signals + 22 others:
    // 5 body senses (hunger, over-fullness, speed, in a bog, threat near), the
    // exact bearing and closing speed of the best meal and nearest predator
    // (3 each), the animal's own last steering, whether it is in cover,
    // thirst, bearing and nearness of water, darkness, tiredness, and bearing and
    // nearness of a possible mate.
    // Hidden layer 2 is recurrent.
    extraInputs: 22,
    preyHidden1: 24,
    preyHidden2: 14,
    predHidden1: 20,
    predHidden2: 12,
  };
  CONFIG.inputs = CONFIG.visionSectors * CONFIG.visionChannels + CONFIG.extraInputs; // 7*4 + 22 = 50
  // Outputs for both species: [steer, throttle].
  CONFIG.layersFor = function (type) {
    return type === 'predator'
      ? [CONFIG.inputs, CONFIG.predHidden1, CONFIG.predHidden2, 2]
      : [CONFIG.inputs, CONFIG.preyHidden1, CONFIG.preyHidden2, 2];
  };

  class Agent {
    constructor(type, x, y, brain, cfg) {
      this.id = Agent._next++;
      this.type = type; // 'predator' | 'prey'
      this.x = x;
      this.y = y;
      this.heading = NN.random() * TWO_PI - Math.PI;
      this.speed = 0;
      this.brain = brain;

      this.energy = 1.0;
      this.fitness = 0;  // lifetime score, only used to pick who to spotlight
      this.alive = true;
      this.wasEaten = false; // set when a predator gets it (vs starving/gorging)
      this.age = 0;      // steps survived
      this.foodEaten = 0;
      this.kills = 0;
      this.offspring = 0; // children produced so far
      this.cooldown = 0;  // steps until it can reproduce again
      this.digest = 0;    // steps left digesting a recent meal (slows movement)
      this.handling = 0;  // steps before a predator can catch again
      this.gait = NN.random() * TWO_PI; // walk-cycle phase, driven by movement
      this.generation = 0;
      this.sex = NN.random() < 0.5 ? 'f' : 'm';
      this.water = 1;       // 1 = fully watered, 0 = parched
      this.stamina = 1;
      this.span = CONFIG.spanMin + NN.random() * CONFIG.spanRange; // this one's share of the usual lifespan
      this.unborn = null;   // { steps, genome, hue, generation, energy } while pregnant
      this.prevEnergy = this.energy; // energy when it last decided (for the learning reward)
      this.threat = 0;        // last-sensed "predator is near" signal
      this.targetSense = 0;   // last-sensed "a meal is in sight" signal
      this.waterSense = 0;    // last-sensed "water is near" signal
      this.drank = 0;         // reward for drinking since it last decided
      this.ate = false;       // ate since it last decided
      this.sated = false;     // was full when it last decided

      this.baseRadius = type === 'predator' ? CONFIG.baseRadiusPred : CONFIG.baseRadiusPrey;
      this.radius = this.baseRadius; // recomputed each step from body condition
      this.embody(cfg || CONFIG);
      this.hue = NN.random() * 360; // lineage colour, inherited by offspring

      this.lastOutput = [0, 0]; // what it last decided: [steer, throttle]
    }

    // Take on the physical limits a world's rules set for this species.
    embody(cfg) {
      const pred = this.type === 'predator';
      this.maxSpeed = pred ? cfg.maxSpeedPred : cfg.maxSpeedPrey;
      this.maxTurn = pred ? cfg.predMaxTurn : cfg.preyMaxTurn;
      this.satiated = pred ? cfg.predSatiatedEnergy : cfg.preySatiatedEnergy;
    }
  }
  Agent._next = 1; // running id counter, for labelling in the viewer

  global.CONFIG = CONFIG;
  global.Agent = Agent;
  global.TWO_PI = TWO_PI;
})(window);
