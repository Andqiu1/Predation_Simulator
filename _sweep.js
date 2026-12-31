/* Parameter sweep: find a config where predators and prey coexist.
 * Not shipped — deleted after tuning. */
const fs = require('fs');
const path = require('path');
global.window = global;
for (const f of ['kernel.js', 'nn.js', 'agent.js', 'terrain.js', 'rules.js', 'world.js', 'pretrained.js']) {
  (0, eval)(fs.readFileSync(path.join(__dirname, 'js', f), 'utf8'));
}
const BASE = JSON.parse(JSON.stringify(CONFIG));

const RUNS = +(process.env.RUNS || 4), STEPS = +(process.env.STEPS || 40000);

function trial(ovr, mode) {
  let both = 0, preyAliveEnd = 0, predSurv = 0, preySum = 0, predSum = 0;
  for (let r = 0; r < RUNS; r++) {
    Object.assign(CONFIG, BASE, ovr);
    // layersFor() reads these live, so only the input count needs recomputing.
    CONFIG.inputs = CONFIG.visionSectors * CONFIG.visionChannels + CONFIG.extraInputs;
    const w = new World(CONFIG);
    if (mode === 'trained') w.loadPretrained(window.PRETRAINED);
    let predLast = 0;
    for (let s = 0; s < STEPS; s++) {
      w.step();
      if (s === STEPS - 3500) predLast = w.countAlive('predator'); // predators alive late
    }
    const np = w.countAlive('prey'), nd = w.countAlive('predator');
    preySum += np; predSum += nd;
    if (np > 0) preyAliveEnd++;
    if (nd > 0 || predLast > 0) predSurv++;
    if (np > 0 && nd > 0) both++;
  }
  return { both, preyAliveEnd, predSurv, preyAvg: (preySum / RUNS) | 0, predAvg: (predSum / RUNS) | 0 };
}

// Grid over the most impactful levers. Prey breed fast; vary predation payoff,
// speed gap, food abundance, predator numbers.
const foodCfg = { foodMatureAge: 90, foodSpreadChance: 0.06, foodRegrow: 0.012,
  preyReproEnergy: 0.8, reproMinAge: 30, reproCooldown: 40, matingRadius: 130,
  predReproEnergy: 1.15, hungerSlowMult: 0.55 };

const grid = [];
for (const numFood of [90, 140])
  for (const preyEnergyOnKill of [0.38, 0.5])
    for (const maxSpeedPred of [2.85, 3.0])
      for (const maxSpeedPrey of [2.7, 2.85])
        for (const nPred of [10, 16])
          grid.push({ numFood, preyEnergyOnKill, maxSpeedPred, maxSpeedPrey,
            numPredators: nPred });

console.log(`sweep: ${grid.length} configs x ${RUNS} runs x ${STEPS} steps (trained mode)`);
const results = [];
for (const g of grid) {
  const ovr = Object.assign({}, foodCfg, g);
  const t = trial(ovr, 'trained');
  results.push({ g, t });
}
// rank by coexistence, then predator survival, then balance
results.sort((a, b) =>
  (b.t.both - a.t.both) || (b.t.predSurv - a.t.predSurv) ||
  (b.t.predAvg - a.t.predAvg));
for (const { g, t } of results.slice(0, 12)) {
  console.log(
    `both=${t.both}/${RUNS} predSurv=${t.predSurv} preyEnd=${t.preyAliveEnd} ` +
    `avg(prey=${t.preyAvg},pred=${t.predAvg}) | ` +
    `food=${g.numFood} kill=${g.preyEnergyOnKill} predSpd=${g.maxSpeedPred} ` +
    `preySpd=${g.maxSpeedPrey} nPred=${g.numPredators}`);
}
