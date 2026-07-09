/* Trainer — regenerates js/pretrained.js for the CURRENT network architecture.
 *
 * The shipped world has no population caps and no floors, so with random brains
 * it boom-busts to extinction long before competent behaviour can evolve. To
 * give evolution room, training runs the same ecosystem but with a soft
 * PERSISTENCE SCAFFOLD: whenever a species dips below a floor, a few new members
 * are re-seeded from mutated crossovers of the current best survivors (or fresh
 * random brains if the species is wiped out). Selection still does the work —
 * animals that hunt / forage / evade well are the ones that live and breed — but
 * neither species is allowed to vanish mid-experiment. We then snapshot the most
 * competent survivors; loaded into the real (scaffold-free) world, competent
 * brains coexist where random ones cannot.
 *
 *   node _train.js
 *   STEPS=60000 MAXRUNS=6 node _train.js
 */
const fs = require('fs');
const path = require('path');
global.window = global;
// Deliberately do NOT load the old pretrained.js — we're regenerating it, and it
// is the wrong genome length for the current architecture anyway.
for (const f of ['nn.js', 'agent.js', 'world.js']) {
  (0, eval)(fs.readFileSync(path.join(__dirname, 'js', f), 'utf8'));
}

const STEPS = parseInt(process.env.STEPS || '60000', 10);
const MAXRUNS = parseInt(process.env.MAXRUNS || '6', 10);
// Evolve robust priors with lifetime learning OFF by default: brains evolved
// WITH Lamarckian learning drift into fragile, learning-dependent policies.
// Evolution-only priors are robust, and runtime learning then improves them.
if (process.env.LEARN === '1') CONFIG.learningOn = true;
else CONFIG.learningOn = false;
const PREY_FLOOR = parseInt(process.env.PREY_FLOOR || '30', 10);
const PRED_FLOOR = parseInt(process.env.PRED_FLOOR || '6', 10);
const STORE_PREY = 80;   // how many brains to bank (seed uses CONFIG.numPrey)
const STORE_PRED = 16;

const round3 = (x) => Math.round(x * 1000) / 1000;
const round1 = (x) => Math.round(x * 10) / 10;

// Re-seed `type` up to `floor` members, cloning mutated crossovers of the
// fittest current survivors so the scaffold preserves (and keeps evolving)
// learned behaviour instead of injecting noise. Falls back to random brains
// only if the species is entirely gone.
function topUp(w, type, floor) {
  const alive = w.agents.filter((a) => a.type === type && a.alive);
  if (alive.length >= floor) return;
  alive.sort((a, b) => b.fitness - a.fitness);
  const stock = alive.slice(0, Math.max(2, (alive.length / 2) | 0));
  const layers = CONFIG.layersFor(type);
  const base = type === 'predator' ? 7 : 5;
  for (let i = alive.length; i < floor; i++) {
    let brain, hue;
    if (stock.length >= 2) {
      const p = stock[(Math.random() * stock.length) | 0];
      const q = stock[(Math.random() * stock.length) | 0];
      const g = NN.crossover(p.brain.toGenome(), q.brain.toGenome());
      NN.mutate(g, CONFIG.mutationRate, CONFIG.mutationAmount);
      brain = new NN.NeuralNet(layers).fromGenome(g);
      hue = p.hue;
    } else {
      brain = new NN.NeuralNet(layers);
      hue = Math.random() * 360;
    }
    const s = w._freeSpot(base + 4);
    const a = new Agent(type, s.x, s.y, brain);
    a.hue = hue;
    a.energy = 1.2; // a small head start so re-seeds aren't instantly culled
    w.agents.push(a);
  }
}

// Competence score: reward a healthy, productive BALANCE of both species plus
// evidence of skill (kills, food eaten). Weighted toward predators since they
// are the hard part.
function scoreWorld(w) {
  const prey = w.countAlive('prey'), pred = w.countAlive('predator');
  if (prey === 0 || pred === 0) return -1;
  let kills = 0, food = 0;
  for (const a of w.agents) {
    if (!a.alive) continue;
    if (a.type === 'predator') kills += a.kills; else food += a.foodEaten;
  }
  return prey + pred * 6 + Math.min(4000, w.births) / 50 +
    Math.min(1500, kills) / 20 + Math.min(4000, food) / 200;
}

function snapshot(w) {
  const pick = (t, cap) => w.agents
    .filter((a) => a.type === t && a.alive)
    .sort((a, b) => b.fitness - a.fitness)
    .slice(0, cap);
  const preds = pick('predator', STORE_PRED);
  const preys = pick('prey', STORE_PREY);
  return {
    predBrains: preds.map((a) => a.brain.toGenome().map(round3)),
    preyBrains: preys.map((a) => a.brain.toGenome().map(round3)),
    predHues: preds.map((a) => round1(a.hue)),
    preyHues: preys.map((a) => round1(a.hue)),
  };
}

let best = null, bestScore = -1, bestInfo = '';

for (let run = 0; run < MAXRUNS; run++) {
  const w = new World(CONFIG);
  for (let s = 0; s < STEPS; s++) {
    w.step();
    // Maintain the scaffold every few steps.
    if (s % 20 === 0) {
      topUp(w, 'prey', PREY_FLOOR);
      topUp(w, 'predator', PRED_FLOOR);
    }
    if (s % 1000 === 0 && s > 0) {
      const sc = scoreWorld(w);
      if (sc > bestScore) {
        bestScore = sc;
        best = snapshot(w);
        bestInfo = `run${run}@${s} prey=${w.countAlive('prey')} pred=${w.countAlive('predator')} births=${w.births}`;
      }
    }
  }
  const sc = scoreWorld(w);
  console.log(`run${run}: end prey=${w.countAlive('prey')} pred=${w.countAlive('predator')} ` +
    `births=${w.births} deaths=${w.deaths} score=${sc.toFixed(1)} best=${bestScore.toFixed(1)}`);
  if (sc > bestScore) { bestScore = sc; best = snapshot(w); bestInfo = `run${run}@end`; }
}

if (!best) {
  console.error('FAILED: never captured a moment with both species alive.');
  process.exit(1);
}

const header =
  '/* Auto-generated by _train.js: a population co-evolved headlessly under the\n' +
  ' * current network architectures pred=' + JSON.stringify(CONFIG.layersFor('predator')) +
  ' prey=' + JSON.stringify(CONFIG.layersFor('prey')) + '\n' +
  ' * and ecosystem config. Seeds the "Pre-trained" mode. */';
const body = 'window.PRETRAINED = ' + JSON.stringify(best) + ';\n';
fs.writeFileSync(path.join(__dirname, 'js', 'pretrained.js'), header + '\n' + body);

console.log(`WROTE js/pretrained.js  <-  ${bestInfo}  score=${bestScore.toFixed(1)}`);
console.log(
  `  predBrains=${best.predBrains.length} genomeLen=${best.predBrains[0] ? best.predBrains[0].length : 0}` +
  ` (expected ${NN.genomeLength(CONFIG.layersFor('predator'))})\n` +
  `  preyBrains=${best.preyBrains.length} genomeLen=${best.preyBrains[0] ? best.preyBrains[0].length : 0}` +
  ` (expected ${NN.genomeLength(CONFIG.layersFor('prey'))})`);
