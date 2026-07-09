# The Clearing — a predator–prey neuroevolution study

A zero-dependency browser simulation of a living clearing where **foxes** hunt
**voles**, every animal is driven by its own neural network, and nothing is
scripted. Open `index.html` and watch.

Each animal senses its surroundings, feeds the readings through a little
feed-forward brain, and acts. Brains change on **two timescales**:

- **Evolution across lives** — breeding is sexual: two mature, well-fed adults
  that meet pool their energy into a child whose brain is a genetic crossover of
  both parents', then mutated. Animals that survive and breed pass on their brains.
- **Learning within a life** — every animal also adapts its *own* brain as it
  goes, by reward-modulated policy-gradient learning (energy gained, danger
  avoided). Pin an animal and watch its network rewire in real time; the
  *adapted* figure shows how far it has drifted from its inborn instinct.

## What's in the clearing

- **Foxes & voles** with different eyes (voles watch nearly all the way around;
  foxes have a long, narrow hunter's gaze) and different networks. Predators are
  faster in a straight line; prey are more agile — a chase is not a guaranteed kill.
- **Terrain the animals can see:** boulders block movement and line of sight (and
  are true refuges — a fox can't dig a vole out of cover), bogs slow and drain.
- **Berry plants** that ripen, spread, and regrow where grazed bare.
- **No population caps.** Carrying capacity is emergent — food limits prey, prey
  limit predators, crowding limits breeding. Wide predator/prey oscillations are
  rescued from total collapse by occasional **wanderers** from the wider forest
  (toggle it off for an isolated arena where a crashed species dies out for good).

## Running it

Just open `index.html` in a browser — no build step, no dependencies. To avoid
`file://` quirks you can serve it instead:

```
python -m http.server 8848
# then open http://localhost:8848
```

Controls: watch from scratch or seed a pre-trained population, pause / skip
ahead, change speed, pin any animal to inspect its brain, and toggle vision
rays, immigration, and lifetime learning.

## Project layout

| File | Role |
|------|------|
| `index.html` | page, layout, styling |
| `js/nn.js` | neural network + evolution (crossover/mutation) + lifetime learning |
| `js/agent.js` | the `Agent` class and all tuning constants (`CONFIG`) |
| `js/world.js` | the simulation — sensing, movement, eating, breeding, terrain, immigration |
| `js/viz.js` | all rendering (world, brain panel, population chart) |
| `js/main.js` | glue: animation loop and controls |
| `js/pretrained.js` | a headlessly-evolved population, auto-generated |

`_train.js`, `_probe.js`, and `_sweep.js` are headless Node tools (no runtime
dependency) for regenerating `js/pretrained.js` and checking the ecology. Regenerate
the brains after any change to the network shape or a big balance shift:

```
node _train.js                    # evolve robust priors, write js/pretrained.js
MODE=trained node _probe.js       # sanity-check coexistence
```
