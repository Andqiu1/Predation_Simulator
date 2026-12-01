/*
 * rules.js — the parameters a person can tune for a world.
 *
 * Each rule is one slider: its name, range, default, and how it changes CONFIG.
 * A world stores only { key: value } for its rules; apply() turns that into a
 * config. A rule left out of a saved world keeps its default, so adding rules
 * later doesn't break old worlds.
 */
(function (global) {
  'use strict';

  const times = (v) => (+v).toFixed(2).replace(/0$/, '') + '×';
  const count = (v) => String(v);
  // A slider that multiplies one or more CONFIG values.
  const scale = (key, name, min, max, keys, hint) => ({
    key, name, min, max, step: 0.05, def: 1, show: times, hint,
    set: (c, v) => { for (const k of keys) c[k] = CONFIG[k] * v; },
  });
  const number = (key, name, min, max, cfgKey, hint, step) => ({
    key, name, min, max, step: step || 1, get def() { return CONFIG[cfgKey]; }, show: count, hint, start: true,
    set: (c, v) => { c[cfgKey] = v; },
  });

  // Breeding sooner means both a lower energy bar and a shorter rest, so one
  // slider moves both, in the direction its name says.
  const breeding = (key, energy, rest) => ({
    key, name: 'Reproduction', min: 0.25, max: 2.5, step: 0.05, def: 1, show: times,
    hint: 'Higher breeds more often and on less food',
    set: (c, v) => {
      c[rest] = Math.max(1, Math.round(CONFIG[rest] / v));
      c[energy] = CONFIG[energy] / Math.pow(v, 0.4);
    },
  });

  const toggle = (key, name, hint) => ({
    key, name, hint, toggle: true, min: 0, max: 1, step: 1,
    get def() { return CONFIG[key] ? 1 : 0; },
    show: (v) => (v ? 'on' : 'off'),
    set: (c, v) => { c[key] = !!v; },
  });

  const GROUPS = [
    { name: 'Realism', rules: [
      toggle('sexes', 'Two sexes', 'Breeding takes one male and one female'),
      toggle('bothBrains', 'Young inherit both parents\' brains', 'Each neuron comes from one parent or the other. Off: a copy of one parent'),
      toggle('bodyCondition', 'Starvation and obesity', 'Thin and overfed animals slow down. Gorging can kill'),
      toggle('thirst', 'Thirst', 'Animals must find marsh water and drink. Every map gets some'),
      toggle('ageing', 'Old age', 'Animals die when their time is up'),
      toggle('pregnancy', 'Pregnancy', 'Females carry their young, and are slower while they do'),
      toggle('stamina', 'Stamina', 'Sprinting tires animals out, and they must slow down to recover'),
      toggle('dayNight', 'Day and night', 'Darkness shortens sight, more for prey than predators'),
      toggle('seasons', 'Seasons', 'Plants flourish in summer and barely grow in winter'),
    ] },
    { name: 'Land', rules: [
      number('rocks', 'Rock outcrops', 0, 24, 'numRocks', 'Cover for prey, and blocked sight'),
      number('marsh', 'Marshes', 0, 10, 'numHazards', 'Slow ground that drains energy'),
      number('plants', 'Plant sites', 40, 320, 'numFood', 'The most plants that can grow at once', 10),
      scale('regrow', 'Plant growth', 0.2, 3, ['foodRegrow', 'foodSpreadChance'], 'How fast grazed ground recovers'),
    ] },
    { name: 'Predators', rules: [
      number('preds', 'At the start', 0, 40, 'numPredators'),
      scale('predStarve', 'Starvation', 0.2, 3, ['baseCostPred', 'moveCostPred'], 'How fast they burn energy'),
      breeding('predBreed', 'predReproEnergy', 'predReproCooldown'),
      scale('predSpeed', 'Speed', 0.6, 1.5, ['maxSpeedPred']),
      scale('predSight', 'Eyesight', 0.4, 1.8, ['predVisionRange']),
      scale('predMeal', 'Energy from a catch', 0.3, 3, ['preyEnergyOnKill']),
      scale('predRoom', 'Tolerance of crowding', 0.3, 3, ['predCrowdComfort', 'predCrowdSpan'], 'How many can breed close together'),
    ] },
    { name: 'Prey', rules: [
      number('prey', 'At the start', 0, 160, 'numPrey'),
      scale('preyStarve', 'Starvation', 0.2, 3, ['moveCostPrey'], 'How fast they burn energy'),
      breeding('preyBreed', 'preyReproEnergy', 'reproCooldown'),
      scale('preySpeed', 'Speed', 0.6, 1.5, ['maxSpeedPrey']),
      scale('preySight', 'Eyesight', 0.4, 1.8, ['visionRange']),
      scale('preyMeal', 'Energy from a plant', 0.3, 3, ['foodEnergy']),
      scale('preyRoom', 'Tolerance of crowding', 0.3, 3, ['preyCrowdComfort', 'preyCrowdSpan'], 'How many can breed close together'),
    ] },
    { name: 'Life and change', rules: [
      { key: 'maturity', name: 'Age to breed', min: 5, max: 400, step: 5, get def() { return CONFIG.reproMinAge; }, show: (v) => v + ' steps', set: (c, v) => { c.reproMinAge = v; } },
      scale('mutation', 'Mutation', 0, 3, ['mutationAmount'], 'How different young are from their parents'),
      scale('learning', 'Learning speed', 0, 3, ['learnRate']),
      scale('inherit', 'Learning passed on', 0, 4, ['inheritLearned'], 'Share of what parents learned that young are born with'),
      scale('wander', 'Wanderers', 0, 2, ['preyImmigrateChance', 'predImmigrateChance'], '0 seals the world off'),
      scale('lifespan', 'Lifespan', 0.3, 3, ['preyLifespan', 'predLifespan'], 'Needs old age on'),
      scale('thirstTime', 'Time between drinks', 0.4, 3, ['thirstTime'], 'Needs thirst on'),
      scale('carry', 'Length of pregnancy', 0.3, 4, ['gestation'], 'Needs pregnancy on'),
      scale('day', 'Length of a day', 0.3, 3, ['dayLength'], 'Needs day and night on'),
      scale('year', 'Length of a year', 0.3, 3, ['yearLength'], 'Needs seasons on'),
      scale('drain', 'Marsh danger', 0, 4, ['hazardDrain']),
    ] },
  ];
  const ALL = [].concat(...GROUPS.map((g) => g.rules));

  const PRESETS = {
    Balanced: {},
    'Lean years': { regrow: 0.6, plants: 110, predStarve: 1.25, preyStarve: 1.3 },
    'Rich pasture': { regrow: 1.8, plants: 240, prey: 100 },
    'Rocky refuge': { rocks: 18, marsh: 1, preySight: 0.85 },
    'Great marsh': { marsh: 8, rocks: 4, drain: 0.6, plants: 220 },
    'Sealed world': { wander: 0, preyBreed: 1.3, predBreed: 0.8 },
    'Full realism': { pregnancy: 1, stamina: 1, dayNight: 1, seasons: 1 },
    'Simple': { sexes: 0, thirst: 0, ageing: 0 },
    'Fast evolution': { mutation: 1.6, maturity: 25, predBreed: 1.3, preyBreed: 1.3, learning: 1.5 },
  };

  function clean(values) {
    const out = {};
    for (const r of ALL) {
      const v = values ? +values[r.key] : NaN;
      out[r.key] = values && values[r.key] != null && isFinite(v) ? Math.max(r.min, Math.min(r.max, v)) : r.def;
    }
    return out;
  }
  // Worlds made before realism existed keep living by the laws they had.
  function legacy(values) {
    if (values && values.sexes != null) return values;
    const out = Object.assign({}, values);
    for (const r of GROUPS[0].rules) out[r.key] = r.key === 'bothBrains' || r.key === 'bodyCondition' ? 1 : 0;
    return out;
  }
  // Write rule values onto a config object (which inherits from CONFIG).
  function apply(cfg, values) {
    const v = clean(values);
    for (const r of ALL) r.set(cfg, v[r.key]);
    return cfg;
  }
  // The rules that differ from their defaults.
  const changed = (values) => { const v = clean(values); return ALL.filter((r) => Math.abs(v[r.key] - r.def) > 1e-9); };

  global.Rules = { GROUPS, ALL, PRESETS, clean, legacy, apply, changed };
})(window);
