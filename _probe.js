/* Headless viability probe. Loads the sim modules and runs the ecosystem,
 * reporting population over time. Not shipped — deleted after tuning. */
const fs = require('fs');
const path = require('path');
global.window = global;
for (const f of ['nn.js', 'agent.js', 'world.js', 'pretrained.js']) {
  (0, eval)(fs.readFileSync(path.join(__dirname, 'js', f), 'utf8'));
}

const ovr = process.env.PROBE_OVR ? JSON.parse(process.env.PROBE_OVR) : {};
Object.assign(CONFIG, ovr);
const MODE = process.env.MODE || 'scratch'; // 'scratch' | 'trained'

const RUNS = parseInt(process.env.RUNS || '5', 10);
const STEPS = parseInt(process.env.STEPS || '60000', 10);

let extinctPrey = 0, extinctPred = 0, bothAlive = 0;
const finals = [];

for (let run = 0; run < RUNS; run++) {
  const w = new World(CONFIG);
  if (MODE === 'trained') w.loadPretrained(window.PRETRAINED);
  let minPrey = 1e9, minPred = 1e9, maxPrey = 0, maxPred = 0;
  let preyDead = -1, predDead = -1;
  let inRockHits = 0, samples = 0;

  // classify deaths by inspecting soon-to-be-pruned corpses
  const cause = { preyStarve: 0, preyGorge: 0, preyEaten: 0, predStarve: 0, predGorge: 0 };
  const origPrune = w.pruneDead.bind(w);
  w.pruneDead = function () {
    for (const a of this.agents) {
      if (a.alive) continue;
      if (a.type === 'prey') {
        if (a.energy <= 0) cause.preyStarve++;
        else if (a.energy >= CONFIG.lethalEnergy) cause.preyGorge++;
        else cause.preyEaten++;
      } else {
        if (a.energy >= CONFIG.lethalEnergy) cause.predGorge++;
        else cause.predStarve++;
      }
    }
    origPrune();
  };

  for (let s = 0; s < STEPS; s++) {
    w.step();
    if (s % 500 === 0) {
      const np = w.countAlive('prey'), nd = w.countAlive('predator');
      minPrey = Math.min(minPrey, np); minPred = Math.min(minPred, nd);
      maxPrey = Math.max(maxPrey, np); maxPred = Math.max(maxPred, nd);
      if (np === 0 && preyDead < 0) preyDead = s;
      if (nd === 0 && predDead < 0) predDead = s;
      // sanity: any live agent buried in a rock?
      for (const a of w.agents) {
        if (a.alive && w._inRock(a.x, a.y, -1)) inRockHits++;
      }
      samples++;
    }
  }
  const np = w.countAlive('prey'), nd = w.countAlive('predator');
  const food = w.countFood();
  if (np === 0) extinctPrey++;
  if (nd === 0) extinctPred++;
  if (np > 0 && nd > 0) bothAlive++;
  const rec = { run, prey: np, pred: nd, food,
    minPrey, minPred, maxPrey, maxPred,
    preyDead: preyDead < 0 ? '-' : preyDead,
    predDead: predDead < 0 ? '-' : predDead,
    births: w.births, deaths: w.deaths, inRockHits, cause };
  finals.push(rec);
  const c = rec.cause;
  console.log(
    `run${rec.run}: prey=${rec.prey} pred=${rec.pred} food=${rec.food} | ` +
    `preyRange[${rec.minPrey}-${rec.maxPrey}] predRange[${rec.minPred}-${rec.maxPred}] | ` +
    `preyDied@${rec.preyDead} predDied@${rec.predDead} | births=${rec.births} deaths=${rec.deaths} | ` +
    `preyDeath(starve=${c.preyStarve} eaten=${c.preyEaten} gorge=${c.preyGorge}) ` +
    `predDeath(starve=${c.predStarve} gorge=${c.predGorge})`);
}

console.log(`SUMMARY [${MODE}] ovr=${JSON.stringify(ovr)}`);
console.log(`  bothAlive=${bothAlive}/${RUNS} preyExtinct=${extinctPrey} predExtinct=${extinctPred}`);
