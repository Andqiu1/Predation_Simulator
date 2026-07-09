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
    preyEnergyOnKill: 0.46, // enough that an occasional catch sustains a hunter, but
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
    predReproCooldown: 110, // predators breed slowly — few, long-lived hunters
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
    preyCrowdComfort: 4,    // prey breed freely below this many neighbours…
    preyCrowdSpan: 6,       //   …and not at all once neighbours exceed comfort+span.
                            //   Kept tight so prey settle WELL below what the food can
                            //   feed — otherwise a birth pulse strips the food and the
                            //   whole cohort starves at once
    predCrowdRadius: 270,   // predators are territorial: they feel rivals across a
                            //   wide range, so their numbers self-limit regionally
                            //   long before they can overhunt the prey to collapse
    predCrowdComfort: 2,
    predCrowdSpan: 5,

    // Terrain. Rocks are solid: they block movement AND line of sight — you can
    // neither path nor see through one. Bogs (hazard pools) slow anything inside
    // them and steadily bleed its energy. A scatter of rocks also gives prey
    // line-of-sight refuges, which helps damp the predator/prey oscillation.
    numRocks: 9,
    rockMinR: 24,
    rockMaxR: 46,
    coverPad: 13,          // prey pressed within this margin of a boulder are "in
                           //   cover" — a fox can't dig them out, so rocks are true
                           //   refuges. This is the ecosystem's key stabiliser: a
                           //   sheltering remnant always survives a predator peak, so
                           //   the prey/predator cycle oscillates instead of crashing
                           //   to zero — and it gives the obstacle sense real meaning,
                           //   since fleeing toward cover is now a survival skill
    numHazards: 3,
    hazardMinR: 40,
    hazardMaxR: 72,
    hazardSlow: 0.5,       // speed multiplier while wading through a bog
    hazardDrain: 0.004,    // extra energy lost per step in a bog

    // Food propagation. A plant left uneaten long enough starts seeding new
    // plants in the empty space around it, so food grows in spreading patches.
    // On top of that a background regrowth (proportional to how much has been
    // grazed away) lets a wiped-out patch bounce back — this is what keeps the
    // prey/food loop from overshooting into a total crash.
    foodMatureAge: 90,     // steps before a plant is ripe enough to spread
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

    // Lifetime learning (reward-modulated Hebbian plasticity). On top of
    // evolution, every animal adapts its own brain as it lives: a reward signal
    // — mostly the energy it just gained or lost, plus a danger penalty that
    // teaches prey to value NOT being near a predator — nudges the connections
    // that were just firing. Evolution supplies the instinct; learning tunes it
    // to the individual. Learned weights are inherited (a well-adapted parent
    // passes on what it worked out), so instinct and experience compound.
    learningOn: true,
    learnExplore: 0.09,   // std-dev of a JUVENILE's exploration jitter per neuron
    learnExploreAnneal: 500, // steps over which exploration decays as it matures…
    learnExploreFloor: 0.12, //   …down to this fraction (a little lifelong curiosity)
    learnRate: 0.05,      // step size of each policy-gradient weight nudge
    learnTrace: 0.9,      // eligibility-trace decay — how far credit reaches back
    learnBaseline: 0.02,  // how fast the reward baseline tracks — only surprises learn
    // Reward shaping (dense per-step signal on top of the sparse energy reward):
    // closing on what you eat is good, and for prey, closing on a predator is
    // bad. This is what the traces spread over the whole approach.
    learnApproach: 0.6,   // reward per unit increase in "food/prey in sight" (nearer)
    learnDanger: 0.5,     // prey penalty per unit increase in "predator is near"

    // Mutation applied to each child's inherited brain.
    mutationRate: 0.10,   // chance each gene mutates
    mutationAmount: 0.32, // std-dev of the mutation nudge

    // Network shapes. Inputs = visionSectors*4 vision signals + 5 body/danger
    // senses: hunger, over-fullness, own speed, whether it's wading through a
    // bog, and how close the nearest predator is ("seeing danger"). The two
    // species carry different brains: prey get a slightly larger net to
    // integrate their huge field of view; predators a leaner, focused one.
    extraInputs: 5,
    preyHidden1: 24,
    preyHidden2: 14,
    predHidden1: 20,
    predHidden2: 12,
  };
  CONFIG.inputs = CONFIG.visionSectors * CONFIG.visionChannels + CONFIG.extraInputs; // 7*4 + 5 = 33
  // Outputs for both species: [steer, throttle].
  CONFIG.layersFor = function (type) {
    return type === 'predator'
      ? [CONFIG.inputs, CONFIG.predHidden1, CONFIG.predHidden2, 2]
      : [CONFIG.inputs, CONFIG.preyHidden1, CONFIG.preyHidden2, 2];
  };

  class Agent {
    constructor(type, x, y, brain) {
      this.id = Agent._next++;
      this.type = type; // 'predator' | 'prey'
      this.x = x;
      this.y = y;
      this.heading = Math.random() * TWO_PI - Math.PI;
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
      this.gait = Math.random() * TWO_PI; // walk-cycle phase, driven by movement
      this.prevEnergy = this.energy; // energy at the start of the step (for the learning reward)
      this.threat = 0;    // last-sensed "predator is near" signal (for the learning reward)
      this.targetSense = 0;   // last-sensed "a meal is in sight" signal
      this.prevThreat = 0;    // previous step's values, for the shaping deltas
      this.prevTargetSense = 0;

      this.baseRadius = type === 'predator' ? 7 : 5;
      this.radius = this.baseRadius; // recomputed each step from body condition
      this.maxSpeed = type === 'predator' ? CONFIG.maxSpeedPred : CONFIG.maxSpeedPrey;
      this.maxTurn = type === 'predator' ? CONFIG.predMaxTurn : CONFIG.preyMaxTurn;
      this.satiated = type === 'predator' ? CONFIG.predSatiatedEnergy : CONFIG.preySatiatedEnergy;
      this.hue = Math.random() * 360; // lineage colour, inherited by offspring

      // Populated by World.sense() each step; used by the visualiser.
      this.sensors = null;
      this.lastOutput = [0, 0];
    }
  }
  Agent._next = 1; // running id counter, for labelling in the viewer

  global.CONFIG = CONFIG;
  global.Agent = Agent;
  global.TWO_PI = TWO_PI;
})(window);
