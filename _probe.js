/* Headless ecology check: how healthy do worlds stay, and how skilled do the
 * animals get? Runs RUNS worlds across CPU cores.
 *
 *   node _probe.js
 *   MODE=scratch RUNS=8 STEPS=20000 OVR='{"learningOn":false}' node _probe.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker, isMainThread, parentPort } = require('worker_threads');
global.window = global;
for (const f of ['kernel.js', 'nn.js', 'agent.js', 'terrain.js', 'rules.js', 'world.js', 'pretrained.js']) {
  const p = f === 'pretrained.js' && process.env.BRAINS || path.join(__dirname, 'js', f);
  (0, eval)(fs.readFileSync(p, 'utf8'));
}
Object.assign(CONFIG, JSON.parse(process.env.OVR || '{}'));
const STEPS = parseInt(process.env.STEPS || '20000', 10);
const RUNS = parseInt(process.env.RUNS || '8', 10);

function run(seed) {
  NN.setSeed(1000 + seed);
  const w = new World(Rules.apply(Object.create(CONFIG), JSON.parse(process.env.RULES || '{}')));
  if (process.env.MODE !== 'scratch') w.loadPretrained(PRETRAINED);
  w.hidden = true;
  const r = { prey: 0, pred: 0, minPrey: 1e9, minPred: 1e9, maxPrey: 0, maxPred: 0, low: 0 };
  let n = 0, predSteps = 0, preySteps = 0, half = null;
  const t0 = Date.now();
  for (let s = 0; s < STEPS; s++) {
    w.step();
    const py = w.countAlive('prey'), pd = w.countAlive('predator');
    if (s === STEPS / 2) { half = { k: w.totalKills, f: w.totalForage }; predSteps = preySteps = 0; }
    predSteps += pd; preySteps += py;
    r.prey += py; r.pred += pd; n++;
    r.minPrey = Math.min(r.minPrey, py); r.minPred = Math.min(r.minPred, pd);
    r.maxPrey = Math.max(r.maxPrey, py); r.maxPred = Math.max(r.maxPred, pd);
    if (py < 10 || pd < 2) r.low++; // on the brink
  }
  r.prey /= n; r.pred /= n; r.low = (100 * r.low) / n;
  r.ext = w.extinctions.prey + w.extinctions.predator;
  r.hunt = (1000 * (w.totalKills - half.k)) / predSteps;
  r.forage = (1000 * (w.totalForage - half.f)) / preySteps;
  r.gen = w.history[w.history.length - 1].gen;
  r.rate = (1000 * STEPS) / (Date.now() - t0);
  return r;
}

if (!isMainThread) parentPort.on('message', (s) => parentPort.postMessage(run(s)));
else {
  const out = [];
  let next = 0;
  for (let i = 0; i < Math.min(RUNS, os.cpus().length); i++) {
    const w = new Worker(__filename);
    const feed = () => (next < RUNS ? w.postMessage(next++) : w.terminate());
    w.on('message', (r) => {
      out.push(r);
      feed();
      if (out.length < RUNS) return;
      const m = (k) => out.reduce((s, x) => s + x[k], 0) / out.length;
      console.log(`prey ${m('prey').toFixed(0)} [${m('minPrey').toFixed(1)}-${m('maxPrey').toFixed(0)}]  ` +
        `pred ${m('pred').toFixed(1)} [${m('minPred').toFixed(1)}-${m('maxPred').toFixed(0)}]  ` +
        `on the brink ${m('low').toFixed(1)}% of steps  extinctions/world ${m('ext').toFixed(1)}  ` +
        `catches/1k ${m('hunt').toFixed(2)}  meals/1k ${m('forage').toFixed(2)}  gen ${m('gen').toFixed(1)}  ${m('rate').toFixed(0)} steps/s`);
    });
    feed();
  }
}
