/*
 * mechanics.js: the text of mechanics.html.
 *
 * Values come from CONFIG, Trainer and the network's own geometry wherever the
 * simulation keeps them there, so the page follows any change. Every number on
 * the page is then wrapped in a span, which the stylesheet colours.
 */
(function (global) {
  'use strict';

  const c = CONFIG, D = Trainer.DEFAULTS, G = Trainer.GAME;
  const f = (v, d) => String(+(+v).toFixed(d == null ? 4 : d)).replace('-', '−');
  const pct = (v) => f(v * 100, 1) + '%';
  const deg = (r) => f((r * 180) / Math.PI, 1) + '°';
  const th = (n) => n.toLocaleString('en-US');
  const len = (t) => th(NN.genomeLength(c.layersFor(t)));
  const shape = (t) => c.layersFor(t).join(' : ');
  const vis = c.visionSectors * c.visionChannels;
  const net = (t) => NN.geometry(c.layersFor(t));
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const eq = (s) => `<code class="eq">${esc(s)}</code>`;
  const table = (head, rows) => `<div class="scroll-x"><table><thead><tr>${head.map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>${
    rows.map((r) => `<tr>${r.map((v, i) => (i ? `<td>${v}</td>` : `<th scope="row">${v}</th>`)).join('')}</tr>`).join('')}</tbody></table></div>`;
  const two = (rows) => table(['Parameter', 'Predator', 'Prey'], rows);
  const onOff = (v) => (v ? 'on' : 'off');

  const SECTIONS = [
    ['Scope and notation', `
<p>All values below are defaults. A world's rules scale many of them, so a world with changed sliders will differ. Distances are in world units (wu), time is in discrete steps, angles are in radians unless marked in degrees, and energy <code>E</code> is dimensionless.</p>
<p>The arena is ${c.width} by ${c.height} wu with reflecting boundaries. Every stochastic draw that affects the simulation comes from one seeded generator (mulberry32), so a seed and a set of rules fully determine a world, and a saved world resumes exactly.</p>
<h3>Order of operations in one step</h3>
<ul>
<li>Sense and decide: every agent reads the same snapshot of the world and evaluates its network. The lifetime learning update is applied here.</li>
<li>Act: steering, locomotion, collision, metabolism, and death by starvation or age.</li>
<li>Feeding: predators first, then prey.</li>
<li>Reproduction, immigration, plant dynamics, removal of the dead, and sampling for the charts.</li>
</ul>`],

    ['Selecting the best predator and prey', `
<p>The spotlight follows the living agent of the chosen species with the largest cumulative fitness <code>F</code>, re-evaluated on every rendered frame. <code>F</code> starts at 0 and never decreases.</p>
${eq(`F_predator = ${f(c.fitCatch)} * catches + ${f(c.fitYoung)} * young + ${f(c.fitStepPred)} * age
F_prey     = ${f(c.fitMeal)} * meals   + ${f(c.fitYoung)} * young + ${f(c.fitStepPrey)} * age`)}
<ul>
<li>Both parents are credited for each young. With pregnancy on, credit is given at conception.</li>
<li><code>F</code> is a running total, not a rate, so it favours longevity. For prey, ${th(Math.round(1 / c.fitStepPrey))} steps of age contribute 1 point, equal to ${f(1 / c.fitMeal, 2)} meals. For predators, 1 point of age takes ${th(Math.round(1 / c.fitStepPred))} steps.</li>
<li>Selecting an agent on the map overrides the rule until that agent dies.</li>
<li><code>F</code> has no effect on mate choice or breeding within a world. It ranks the living when brains are exported to a new world or to training games: the top 40 of each species, followed by the hall of fame.</li>
</ul>`],

    ['Sensory input', `
<p>Each agent receives a vector of ${c.inputs} inputs: ${vis} visual values and ${c.extraInputs} scalar values.</p>
<h3>Vision</h3>
${two([
    ['Field of view', deg(c.predFov), deg(c.preyFov)],
    ['Sectors', f(c.visionSectors), f(c.visionSectors)],
    ['Sector width', deg(c.predFov / c.visionSectors), deg(c.preyFov / c.visionSectors)],
    ['Range (wu)', f(c.predVisionRange), f(c.visionRange)],
  ])}
<p>Each sector has ${c.visionChannels} channels: predator, prey, plant, and obstacle. For the first three, the value is the strongest visible stimulus in that sector, where <code>d</code> is distance, <code>R</code> is range, and <code>s</code> is the ratio of the target's current radius to its base radius (1 for plants).</p>
${eq('intensity = min(1, (1 - d / R) * s)')}
<p>Rock occludes these three channels. The obstacle channel casts one ray along the centre of each sector and returns <code>1 - d / R</code> for the nearest rock, marsh edge, or boundary. A marsh the agent is standing in is ignored.</p>
<h3>Scalar inputs</h3>
${table(['Count', 'Inputs', 'Definition'], [
    ['5', 'Hunger, fullness, speed, in marsh, threat', `Hunger is (${f(c.fullEnergy)} - E) / ${f(c.fullEnergy)}. Fullness is (E - ${f(c.fullEnergy)}) / ${f(c.lethalEnergy - c.fullEnergy, 2)}. Both are clamped to 0 to 1. Threat is the strongest predator stimulus in view.`],
    ['3', 'Meal bearing (sine, cosine) and closing', `Strongest meal in view. Closing is the change in stimulus since the last step times ${f(c.closingGain)}, clamped to −1 to 1.`],
    ['3', 'Threat bearing (sine, cosine) and closing', 'As above, for the strongest predator in view.'],
    ['1', 'Previous steering output', 'The command issued on the last step, from −1 to 1.'],
    ['1', 'In cover', `1 when within ${f(c.coverPad)} wu of rock, otherwise 0.`],
    ['4', 'Thirst, water bearing (sine, cosine), water proximity', `Thirst is 1 minus hydration. Proximity is max(${f(c.waterSmellMin)}, 1 - d / ${f(c.waterSmell)}) to the nearest marsh edge, and is not limited by field of view or occlusion.`],
    ['1', 'Darkness', '0 in daylight, 1 at the middle of the night.'],
    ['1', 'Tiredness', '1 minus stamina.'],
    ['3', 'Mate bearing (sine, cosine) and proximity', 'Nearest eligible mate within visual range, in any direction. Zero unless this agent can breed.'],
  ])}`],

    ['Neural network', `
<p>Each brain is a recurrent multilayer perceptron with hyperbolic tangent activations. The second hidden layer also receives its own activation from the previous step (an Elman recurrence), which provides short-term memory. A linear critic reads the second hidden layer and is used only for learning.</p>
${two([
    ['Layer sizes', shape('predator'), shape('prey')],
    ['Genes in the genome', len('predator'), len('prey')],
    ['Recurrent connections', th(net('predator').n2 ** 2), th(net('prey').n2 ** 2)],
  ])}
${eq(`h1(t)  = tanh(W1 * x(t) + b1)
h2(t)  = tanh(W2 * h1(t) + R * h2(t - 1) + b2)
out(t) = tanh(W3 * h2(t) + b3) + noise
V(t)   = w_c * h2(t) + b_c`)}
<p>The 2 outputs are steering and throttle, clamped to −1 to 1. Random initial weights are normal with standard deviation <code>g / sqrt(n)</code>, where <code>n</code> is the fan-in and the gain <code>g</code> is 2.2 for the first layer and 1.6 for the others. Evolved weights are limited to the interval from −6 to 6.</p>`],

    ['Locomotion and collision', `
${two([
    ['Maximum speed (wu per step)', f(c.maxSpeedPred), f(c.maxSpeedPrey)],
    ['Maximum turn per step', `${f(c.predMaxTurn)} rad (${deg(c.predMaxTurn)})`, `${f(c.preyMaxTurn)} rad (${deg(c.preyMaxTurn)})`],
    ['Base body radius (wu)', f(c.baseRadiusPred), f(c.baseRadiusPrey)],
  ])}
${eq(`heading += steering * max_turn
throttle = (output + 1) / 2
speed    = (${f(c.idleSpeed)} + ${f(1 - c.idleSpeed)} * throttle) * max_speed * M`)}
<p>Agents cannot stand still by choice: zero throttle still yields ${pct(c.idleSpeed)} of maximum speed. <code>M</code> is the product of the active multipliers:</p>
${table(['Condition', 'Multiplier'], [
    ['Body condition', 'See Body condition'],
    [`Digesting (${f(c.digestSteps)} steps after a meal)`, f(c.digestSlow)],
    ['Wading in marsh', f(c.hazardSlow)],
    ['Pregnant', f(c.carrySlow)],
    [`Exhausted (stamina at or below ${f(c.tiredBelow)})`, f(c.tiredSlow)],
  ])}
<p>Contact with a boundary or rock is resolved by moving the agent to the surface and reflecting its heading. Agents do not collide with each other.</p>`],

    ['Energy metabolism', `
<p>Initial energy is 1. Per step, with <code>v</code> as speed divided by maximum speed:</p>
${eq(`predator: E -= ${f(c.baseCostPred)} + ${f(c.moveCostPred)} * v
prey:     E -= ${f(c.moveCostPrey)} * (${f(c.idleCostPrey)} + v)`)}
${two([
    ['Cost per step at full speed', f(c.baseCostPred + c.moveCostPred), f(c.moveCostPrey * (1 + c.idleCostPrey), 5)],
    ['Energy gained per meal', f(c.preyEnergyOnKill), f(c.foodEnergy)],
    ['Full-speed steps funded by one meal', th(Math.round(c.preyEnergyOnKill / (c.baseCostPred + c.moveCostPred))), th(Math.round(c.foodEnergy / (c.moveCostPrey * (1 + c.idleCostPrey))))],
    ['Satiation threshold (stops feeding)', f(c.predSatiatedEnergy), f(c.preySatiatedEnergy)],
    ['Highest energy reachable by feeding', 'below ' + f(c.predSatiatedEnergy + c.preyEnergyOnKill), 'below ' + f(c.preySatiatedEnergy + c.foodEnergy)],
  ])}
<p>Death occurs when <code>E</code> reaches 0.</p>`],

    ['Feeding and predation', `
<ul>
<li><b>Capture.</b> A predator captures prey when the distance between centres is less than the sum of both radii plus ${f(c.killReach)} wu. There is no probabilistic roll.</li>
<li><b>Cover.</b> Prey whose centre is within ${f(c.coverPad)} wu of a rock surface cannot be captured. The refuge keeps a remnant alive through predator peaks.</li>
<li><b>Handling time.</b> After a capture, a predator cannot capture again for ${f(c.handlingSteps)} steps. This produces a saturating (Holling type II) functional response, with at most ${f(1000 / c.handlingSteps, 2)} captures per predator per 1,000 steps.</li>
<li><b>Satiation.</b> A predator does not feed at or above ${f(c.predSatiatedEnergy)} energy, and prey do not feed at or above ${f(c.preySatiatedEnergy)}.</li>
<li><b>Grazing.</b> Prey consume a plant when the distance between centres is less than the body radius plus ${f(c.plantRadius)} wu.</li>
<li><b>Digestion.</b> Any meal slows the agent to ${pct(c.digestSlow)} of its speed for ${f(c.digestSteps)} steps.</li>
</ul>`],

    ['Body condition', `
<p>Default: ${onOff(c.bodyCondition)}. Energy maps to a speed multiplier and to body radius.</p>
${table(['Energy', 'Speed multiplier'], [
    [`0 to ${f(c.hungerSlowEnergy)}`, `Rises linearly from ${f(c.hungerSlowMult)} to 1`],
    [`${f(c.hungerSlowEnergy)} to ${f(c.fullEnergy)}`, '1'],
    [`${f(c.fullEnergy)} to ${f(c.immobileEnergy)}`, 'Falls linearly from 1 to 0'],
    [`${f(c.immobileEnergy)} and above`, '0'],
  ])}
${eq(`radius = base_radius * clamp(0.55 + 0.45 * E, ${f(c.bodySizeMin)}, ${f(c.bodySizeMax)})`)}
<p>A larger body is visible as a stronger stimulus, and a larger radius extends the capture distance of a predator and the exposure of prey.</p>
<p>The model also defines a lethal energy of ${f(c.lethalEnergy)}. Satiation caps intake at below ${f(c.preySatiatedEnergy + c.foodEnergy)} for prey and below ${f(c.predSatiatedEnergy + c.preyEnergyOnKill)} for predators, so feeding alone does not reach it.</p>`],

    ['Reproduction', `
<p>An agent is eligible when it is at least ${f(c.reproMinAge)} steps old, is off cooldown, is not pregnant, and holds enough energy. Each eligible agent pairs with the nearest eligible partner inside the mating radius. Mate choice ignores fitness.</p>
${two([
    ['Energy required', f(c.predReproEnergy), f(c.preyReproEnergy)],
    ['Mating radius (wu)', f(c.predMatingRadius), f(c.matingRadius)],
    ['Cooldown (steps)', f(c.predReproCooldown), f(c.reproCooldown)],
    ['Crowding radius (wu)', f(c.predCrowdRadius), f(c.preyCrowdRadius)],
    ['Crowding comfort (neighbours)', f(c.predCrowdComfort), f(c.preyCrowdComfort)],
    ['Crowding span (neighbours)', f(c.predCrowdSpan), f(c.preyCrowdSpan)],
  ])}
<h3>Density dependence</h3>
<p>With <code>n</code> conspecifics inside the crowding radius, the probability that an eligible agent attempts to pair on a given step is:</p>
${eq('p = clamp(1 - (n - comfort) / span, 0, 1)')}
<p>Breeding attempts therefore stop at ${f(c.predCrowdComfort + c.predCrowdSpan)} neighbours for predators and ${f(c.preyCrowdComfort + c.preyCrowdSpan)} for prey. There is no hard population cap.</p>
<h3>Parental investment</h3>
${eq(`E_young = min(${f(c.fullEnergy)}, ${f(1 - c.reproTax)} * ${f(c.parentShare)} * (E_a + E_b))`)}
<p>Each parent transfers ${pct(c.parentShare)} of its energy, and ${pct(c.reproTax)} of the pooled amount is lost. Each pairing yields 1 young.</p>`],

    ['Sex and pregnancy', `
<ul>
<li><b>Two sexes</b> (default: ${onOff(c.sexes)}). Sex is assigned at birth with probability 0.5. Only opposite sexes may pair. When off, any two eligible agents of a species may pair. Both sexes share the coat of their species. Males are marked with a stripe along the back and females with a band across it.</li>
<li><b>Pregnancy</b> (default: ${onOff(c.pregnancy)}). The female carries the young for ${f(c.gestation)} steps at ${pct(c.carrySlow)} of normal speed, and gives birth at her own position. If she dies first, the young is lost.</li>
</ul>`],

    ['Genetics and inheritance', `
<h3>Crossover</h3>
<p>With two-parent inheritance (default: ${onOff(c.bothBrains)}), crossover is uniform at the level of whole neurons: each neuron, with all its incoming weights and its bias, is copied from one parent with probability 0.5. The critic and the meta genes are each copied as a block. When off, the young receives a copy of one parent chosen at random. Mutation applies in both cases.</p>
<h3>Mutation</h3>
<p>Each network gene mutates with probability ${f(c.mutationRate)} by adding a normal deviate. The step size is self-adaptive: the genome carries a meta gene <code>m</code>, which mutates first.</p>
${eq(`m     = clamp(m + N(0, 0.15), -1.6, 0.7)
sigma = ${f(c.mutationAmount)} * exp(m)
gene  = clamp(gene + N(0, sigma), -6, 6)`)}
<p>A second meta gene scales the learning rate by <code>exp(m2)</code>, with <code>m2</code> limited to −1.5 to 1. Critic weights are learned and are not mutated.</p>
<h3>Partial Lamarckian inheritance</h3>
<p>A parent transmits its inborn weights plus a fraction of what it learned:</p>
${eq(`transmitted = w_birth + ${f(c.inheritLearned)} * (w_now - w_birth)`)}`],

    ['Lifetime learning', `
<p>Default: ${onOff(c.learningOn)}. Each agent adapts its own weights during life by an actor-critic policy gradient with eligibility traces.</p>
<h3>Exploration</h3>
<p>Gaussian noise is added to both outputs. Its standard deviation anneals with age:</p>
${eq(`sigma = ${f(c.learnExplore)} * max(${f(c.learnExploreFloor)}, 1 - age / ${f(c.learnExploreAnneal)})`)}
<h3>Reward</h3>
${eq(`r = dE
  + ${f(c.learnApproach)} * d(meal stimulus)
  - ${f(c.learnDanger)} * d(threat stimulus)                  [prey only]
  + ${f(c.learnApproach)} * thirst * d(water proximity)       [thirst on]
  + ${f(c.drinkReward)} * water drunk                         [thirst on]`)}
<p>Here <code>d</code> denotes the change since the previous decision. The meal term is omitted on the step after eating, and while the agent is sated. Energy given to young is excluded from <code>dE</code>.</p>
<h3>Update</h3>
${eq(`delta = clamp(r + ${f(c.learnGamma)} * V(now) - V(before), -1, 1)
trace = ${f(c.learnTrace)} * trace + gradient
w     = w + ${f(c.learnRate)} * exp(m2) * delta * trace
w_c   = w_c + ${f(c.learnCriticRate)} * delta * trace_c`)}
<p>The gradient is backpropagated through one time step of the network. An elastic term returns weights toward their inborn values at a rate of ${f(c.learnAnchor)} per step, applied every 16 steps.</p>
<p>Measured effect on lone foragers over 60 held-out seeds: random brains improved by 19% (0.95 ± 0.37 meals). For trained brains the change was not distinguishable from zero (1.95 ± 3.33 meals on a mean of 83.2).</p>`],

    ['Hall of fame and immigration', `
<h3>Hall of fame</h3>
<p>When an agent dies, its record competes for one of ${f(c.hallSize)} places per species, scored as:</p>
${eq(`predator: ${f(c.hallCatch)} * catches + ${f(c.hallYoung)} * young
prey:     ${f(c.hallMeal)} * meals + ${f(c.hallYoung)} * young + age / ${f(c.hallAge)}`)}
<p>A minimum score of ${f(c.hallMin)} is required. A full hall replaces its lowest record. Stored scores are multiplied by ${f(c.hallFade)} at every immigration check, so records fade by half in about ${th(Math.round((Math.log(0.5) / Math.log(c.hallFade)) * c.immigrationInterval))} steps.</p>
<h3>Immigration</h3>
<p>Default: ${onOff(c.immigrationOn)}. Every ${f(c.immigrationInterval)} steps, a species below its threshold may receive 1 wanderer at the edge of the map.</p>
${two([
    ['Population threshold', f(c.predImmigrateBelow), f(c.preyImmigrateBelow)],
    ['Probability per check', f(c.predImmigrateChance), f(c.preyImmigrateChance)],
  ])}
<p>Each of its 2 parents is the better of 2 records drawn at random from the hall of fame (tournament selection), followed by crossover and mutation. Until the hall holds 2 records, the founding population is used. A wanderer starts with ${f(c.wandererEnergy)} energy.</p>`],

    ['Thirst', `
<p>Default: ${onOff(c.thirst)}. Hydration falls linearly from 1 to 0 over ${th(c.thirstTime)} steps.</p>
<ul>
<li>An agent within ${f(c.drinkReach)} wu of marsh, or in it, drinks automatically when hydration is below ${f(c.drinkBelow)}, gaining up to ${f(c.drinkRate)} per step.</li>
<li>At 0 hydration, the agent loses an additional ${f(c.parchedDrain)} energy per step.</li>
<li>Young start with the hydration of their mother, with a minimum of ${f(c.newbornWater)}.</li>
<li>With thirst on, every generated map contains at least 1 marsh.</li>
</ul>`],

    ['Ageing', `
<p>Default: ${onOff(c.ageing)}. Each agent draws a longevity factor at birth, uniform from ${f(c.spanMin)} to ${f(c.spanMin + c.spanRange)}. It dies when its age exceeds that factor times the species lifespan.</p>
${two([
    ['Species lifespan (steps)', th(c.predLifespan), th(c.preyLifespan)],
    ['Individual range (steps)', `${th(c.predLifespan * c.spanMin)} to ${th(Math.round(c.predLifespan * (c.spanMin + c.spanRange)))}`, `${th(c.preyLifespan * c.spanMin)} to ${th(Math.round(c.preyLifespan * (c.spanMin + c.spanRange)))}`],
  ])}`],

    ['Stamina', `
<p>Default: ${onOff(c.stamina)}. Stamina ranges from 0 to 1. Above a throttle of ${f(c.sprintAbove)} it falls, and otherwise it recovers by ${f(c.restGain)} per step.</p>
${eq(`stamina -= ${f(c.sprintCost)} * (throttle - ${f(c.sprintAbove)}) / ${f(c.sprintRange)}`)}
<p>A full sprint empties it in ${th(Math.ceil(1 / c.sprintCost))} steps, and full recovery takes ${th(Math.ceil(1 / c.restGain))}. At or below ${f(c.tiredBelow)}, speed is multiplied by ${f(c.tiredSlow)}.</p>`],

    ['Day, night and seasons', `
<h3>Day and night</h3>
<p>Default: ${onOff(c.dayNight)}. A day lasts ${th(c.dayLength)} steps. The first ${pct(c.nightStart)} is daylight. Darkness then follows a half sine, peaking at 1. Visual range is multiplied by <code>1 - k * darkness</code>, with <code>k</code> equal to ${f(c.nightPred)} for predators and ${f(c.nightPrey)} for prey. At the darkest point, range falls to ${f(c.predVisionRange * (1 - c.nightPred), 1)} wu and ${f(c.visionRange * (1 - c.nightPrey), 1)} wu respectively.</p>
<h3>Seasons</h3>
<p>Default: ${onOff(c.seasons)}. A year lasts ${th(c.yearLength)} steps. Plant spreading and regrowth are multiplied by:</p>
${eq(`season = 1 + ${f(c.seasonSwing)} * sin(2 * pi * step / ${c.yearLength})`)}
<p>The multiplier ranges from ${f(1 - c.seasonSwing)} in winter to ${f(1 + c.seasonSwing)} in summer.</p>`],

    ['Plant dynamics', `
<p>Plants occupy a fixed pool of ${f(c.numFood)} sites, which sets the carrying capacity of the producer level.</p>
<ul>
<li><b>Regrowth.</b> On each step, the expected number of new plants is ${f(c.foodRegrow)} times the number of empty sites. Locations are chosen by rejection sampling, with acceptance probability 0.12 plus local fertility, for up to 6 retries.</li>
<li><b>Vegetative spread.</b> A plant at least ${f(c.foodMatureAge)} steps old spreads with probability ${f(c.foodSpreadChance)} per step, to a point ${f(c.foodSpreadMin)} to ${f(c.foodSpreadDist)} wu away, accepted with probability 0.35 plus local fertility. After spreading it must mature again.</li>
<li><b>Competition.</b> A plant with more than ${f(c.foodCrowdMax)} living plants inside ${f(c.foodCrowdRadius)} wu, itself included, does not spread. Without this rule, one ungrazed cluster could occupy every site.</li>
<li><b>Senescence.</b> After ${f(c.foodLifespan)} steps, a plant withers with probability ${f(c.witherChance)} per step.</li>
</ul>`],

    ['Terrain generation', `
<p>The land derives from a height field <code>H</code>, a sum of 3 octaves of smoothed value noise with wavelengths of 310, 140 and 62 wu and weights of 0.62, 0.27 and 0.11.</p>
<ul>
<li><b>Marsh</b> (${f(c.numHazards)} by default). Each starts at the lowest of 26 random points and extends in 4 to 8 overlapping circles, following a heading biased downslope. Marsh multiplies speed by ${f(c.hazardSlow)} and drains ${f(c.hazardDrain)} energy per step. With thirst on, agents that still need water are exempt from the drain.</li>
<li><b>Rock</b> (${f(c.numRocks)} outcrops by default). Each starts at the highest of 14 random points. An outcrop is a lone tor with probability 0.3, and otherwise a chain of 2 to 5 circles along a bearing shared by the map, within 0.35 rad. With probability 0.55 a chain sheds a loose block 46 to 64 wu downslope.</li>
<li><b>Fertility</b> combines low elevation, proximity to marsh within 70 wu, and patch noise:</li>
</ul>
${eq('fertility = clamp(0.5 * low + 0.3 * wet + 0.9 * (patch - 0.5) + 0.12, 0, 1)\nlow       = 1 - (H - 0.3) / 0.4')}`],

    ['Training games', `
<p>Training games are short, isolated arenas used to evolve brains by a coevolutionary genetic algorithm. Breeding, immigration and lifetime learning are disabled, so a score reflects inherited behaviour only.</p>
${two([
    ['Population', f(D.pop.predator), f(D.pop.prey)],
    ['Contestants per game', f(D.seats.predator), f(D.seats.prey)],
    ['Elites kept unchanged', f(Math.max(2, Math.round(D.pop.predator * D.elite))), f(Math.max(2, Math.round(D.pop.prey * D.elite)))],
    ['Parents selected from', 'top ' + pct(D.parents), 'top ' + pct(D.parents)],
  ])}
<ul>
<li>A round has ${f(D.games)} games of ${f(D.steps)} steps.</li>
<li>Thirst, night and stamina are enabled independently with probabilities ${f(G.thirst)}, ${f(G.dayNight)} and ${f(G.stamina)}, so brains must generalise. Ageing is disabled.</li>
<li>Prey metabolism is multiplied by ${f(G.preyBurn)}, hydration lasts ${f(G.thirstTime)} steps, and handling time is ${f(G.handlingSteps)} steps. Energy is capped at ${f(G.maxEnergy)}, and predators do not fall below ${f(G.minPredEnergy)}.</li>
</ul>
<h3>Scoring</h3>
${eq(`predator: catches + (${f(G.seen)} * sum(meal stimulus) - ${f(G.predDry)} * dry) / T
prey:     (${f(G.preyAge)} * survived - ${f(G.preyDry)} * dry) / T + ${f(G.preyMeal)} * meals`)}
<p><code>T</code> is the number of steps in the game and <code>dry</code> counts steps with hydration below ${f(G.dryBelow)}. Each score is centred on the mean of its own game and species, which removes the effect of an easy map or weak opponents.</p>
<h3>Selection</h3>
<p>Parent rank is the lower of 2 uniform draws, which favours the best. A young is produced by crossover with probability ${f(D.crossover)} and is otherwise a copy. All are mutated. Every 5 rounds the best genome of each species enters an archive of ${f(D.archive)}. Once the archive holds a genome, each game has probability ${f(D.archiveSeats)} of replacing one species with archived champions, which discourages cycling between strategies.</p>
<p>The trained brains that ship with the game came from a larger offline run of the same algorithm.</p>`],

    ['Charts and statistics', `
<ul>
<li><b>Numbers</b> shows living predators, prey and plants. Sampling starts at every 8 steps. When more than 360 samples are held, every second one is dropped and the interval doubles.</li>
<li><b>Skill</b> shows catches and meals per 1,000 agent-steps lived, smoothed by a moving average.</li>
<li><b>Generation</b> is the mean over living agents. Founders are generation 0, and any young or wanderer is 1 more than its higher parent.</li>
<li><b>Extinctions</b> counts the times a species was found at 0 when sampled.</li>
<li><b>Learned change</b> is the sum of absolute differences between current and inborn network weights, refreshed every 16 steps.</li>
</ul>`],
  ];

  const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const doc = document.getElementById('doc'), toc = document.getElementById('toc');
  doc.innerHTML = SECTIONS.map(([t, body]) => `<h2 id="${slug(t)}">${t}</h2>${body}`).join('');
  toc.innerHTML = SECTIONS.map(([t]) => `<a href="#${slug(t)}">${t}</a>`).join('');

  // Colour every number. Digits inside a name (h1, w_c, mulberry32) are not numbers.
  const NUM = /(?<![\p{L}\p{N}_.])(?:[−±]\s?|(?<=[(,[]\s?)-)?\d[\d,]*(?:\.\d+)?(?:%|°)?(?![\p{L}_])/gu;
  const walk = document.createTreeWalker(doc, NodeFilter.SHOW_TEXT), texts = [];
  while (walk.nextNode()) texts.push(walk.currentNode);
  for (const n of texts) {
    const s = n.data, parts = document.createDocumentFragment();
    let at = 0;
    for (const m of s.matchAll(NUM)) {
      // A trailing comma is punctuation, not part of the number.
      const v = m[0].replace(/,+$/, '');
      const span = document.createElement('span');
      span.className = 'num';
      span.textContent = v;
      parts.append(s.slice(at, m.index), span);
      at = m.index + v.length;
    }
    if (at) { parts.append(s.slice(at)); n.replaceWith(parts); }
  }

  if (location.hash) {
    const t = document.getElementById(location.hash.slice(1));
    if (t) t.scrollIntoView();
  }
})(window);
