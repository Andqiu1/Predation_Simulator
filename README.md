# Predators and Prey

A zero-dependency browser simulation of foxes and hares in which every animal
runs its own small neural network and nothing is scripted. Open `index.html`.

## Worlds

The first screen lists your saved worlds. **Continue** one exactly where it
stopped, or make a **new world**: pick a map seed, whether brains start trained,
random or taken from another of your worlds, and tune the rules. Worlds autosave
in this browser (IndexedDB).

**Save file** writes a world to a `.pnpworld` file anyone can open with **Open save
file** or by dropping it on the page. With cloud saves set up
([cloud/SETUP.md](cloud/SETUP.md)), an account keeps your worlds in step across
machines, and **Share** makes a link that gives people their own copy. If two
machines change the same world, both versions are kept.

**Quick simulate** runs without drawing anything, in two ways:

- *This world, ahead in time* runs the open world as fast as the computer allows.
- *Training games* plays rounds of short hunts between the world's best brains
  and breeds the winners, using every processor core but one. The open world is
  untouched, and the result can seed a new one.

## Rules

Every world has its own rules, set when it is made and adjustable later in the
Rules tab: starvation, reproduction, speed, eyesight, crowding, plant growth,
mutation, learning, lifespan and so on. Presets are starting points.

Realism is a set of switches:

| Switch | When on | Default |
|---|---|---|
| Two sexes | breeding takes one male and one female | on |
| Young inherit both parents' brains | each neuron comes from one parent or the other (off: a copy of one) | on |
| Starvation and obesity | thin and overfed animals slow down, gorging kills | on |
| Thirst | animals must find water and drink | on |
| Old age | animals die when their time is up | on |
| Pregnancy | females carry their young, and are slower | off |
| Stamina | sprinting tires animals out | off |
| Day and night | darkness shortens sight, more for prey | off |
| Seasons | plants flourish in summer, barely grow in winter | off |

## How the brains work

Each brain is a recurrent network: 50 senses, two hidden layers, then steering
and speed. The second hidden layer hears its own last state, a short-term memory.
Senses cover seven vision sectors, body state, and the exact bearing and
closeness of the best meal, nearest threat, water and a possible mate.

They change on two timescales:

- **Across lives.** Crossover moves whole neurons, so circuits that work together
  survive. Every genome carries its own mutation size and learning speed, which
  evolve too. Each world keeps a hall of fame, and wanderers are bred from it.
- **Within a life.** An actor-critic with eligibility traces. A critic predicts
  how things will go, and surprises adjust the weights behind recent actions. A
  weak spring toward the inborn brain prevents drift. Young inherit a tunable
  share of what their parents learned.

## The land

Height comes first. Marsh gathers in hollows and creeps along valleys, rock
breaks through on high ground along a shared grain, and soil is richest low down
and near water. A seed always makes the same land.

## Speed

With 200 animals, every step uses some 350,000 network weights, adjusts them all,
and checks about 9,000 pairs of neighbours for who sees whom. So:

- That arithmetic is WebAssembly, four numbers at a time, and the brains and lists
  of neighbours live in its memory (`js/kernel.js`). Browsers without it use a
  JavaScript version that gives exactly the same results.
- The map and the picture of a brain are drawn straight into arrays of pixels. The
  map is drawn at its natural 600 by 400 and enlarged by CSS.
- The world steps by the clock, 60 steps a second at speed 1. When the computer
  can't keep up, the world slows down and the page stays responsive.
- Saving and training games run on background threads (`js/helpers.js`).
- Nothing is drawn while a world is paused and nobody touches the page.

To see what a change costs, compare old and new side by side on the same saved
world, and also with the browser's graphics acceleration switched off.

## Project layout

| File | Role |
|------|------|
| `css/tokens.css` | design tokens: every colour, size and font, also read by the canvases |
| `css/app.css` | layout and components, using tokens only |
| `js/kernel.js` | the heavy arithmetic: WebAssembly, with JavaScript twins for older browsers |
| `js/nn.js` | network, learning, crossover and mutation, seeded randomness |
| `js/agent.js` | the `Agent` class and default constants (`CONFIG`) |
| `js/terrain.js` | land generation |
| `js/rules.js` | tunable rules, realism switches and presets |
| `js/world.js` | the simulation, and saving and restoring it |
| `js/trainer.js` | training games |
| `js/viz.js` | all drawing |
| `js/store.js` | worlds saved in this browser |
| `js/savefile.js` | save files: packing, and checking files from strangers |
| `js/helpers.js` | background threads for saving, packing and training games |
| `js/config.js` | address of the cloud project, blank for none |
| `mechanics.html`, `js/mechanics.js` | reference page; its numbers are read from the constants |
| `js/cloud.js` | accounts, cloud files and share links |
| `js/sync.js` | keeping this browser and the account in step |
| `cloud/` | database and access rules, setup guide, live security check |
| `js/main.js` | screens and controls |
| `js/pretrained.js` | trained brains, generated |

Node tools, no dependencies:

```
node _test.js      # checks (add words to run only those: node _test.js thirst)
node _testsave.js  # save-file checks, including hostile files
node cloud/check.js  # attack your real cloud project's access rules
node _train.js     # evolve js/pretrained.js on every core (RESUME=1 to continue)
node _probe.js     # ecology health and skill over many worlds
node _kernel.js    # rebuild the WebAssembly in js/kernel.js after editing its text
```

Adding a sense: append it to the end of the input in `World.sense`, raise
`extraInputs`, bump the save `FORMAT` with a migration, and retrain with
`RESUME=1`. `NN.adapt` widens existing brains so old worlds still open.
