/*
 * helpers.js — heavy work, done on other threads so the page doesn't stutter.
 *
 * This one file plays both parts. Loaded by the page, it defines Helpers.
 * Started as a worker, it loads the rest of the game and waits for tasks. Where
 * workers can't start, as in a page opened straight from disk, the page does
 * the tasks itself.
 */
(function () {
  'use strict';

  const TASKS = {
    // One training game. It has a seed of its own, so it ends the same way
    // whoever plays it.
    game({ rules, job }) {
      const stream = NN.getSeed();
      const result = playGame(Rules.apply(Object.create(CONFIG), rules), job);
      NN.setSeed(stream);
      return result;
    },
    // Keep a world in this browser.
    store: ({ card, body }) => Store.saveLate(card, body),
    // A kept world as a file, or null if there is nothing of it here.
    async pack({ card }) {
      const body = await Store.load(card.id);
      return body && SaveFile.pack(card, body);
    },
  };

  // ---- in a worker -----------------------------------------------------------

  if (typeof document === 'undefined') {
    self.window = self;
    const files = ['kernel', 'nn', 'agent', 'terrain', 'rules', 'world', 'trainer', 'store', 'savefile'];
    importScripts(...files.map((f) => f + '.js' + location.search)); // the same versions as the page
    self.onmessage = async ({ data: { id, task, data } }) => {
      try { self.postMessage({ id, result: await TASKS[task](data) }); } catch (e) { self.postMessage({ id, error: e.message }); }
    };
    self.postMessage({ ready: true });
    return;
  }

  // ---- in the page -----------------------------------------------------------

  const here = document.currentScript.src;
  let count = 0;

  class Helper {
    constructor() {
      this.asked = new Map();
      this.lost = false;
      this.ready = new Promise((started) => { // to true, or false if it can't start
        const lose = () => {
          this.lost = true;
          started(false);
          for (const q of this.asked.values()) q.no(new Error('A background thread stopped.'));
          this.asked.clear();
        };
        try { this.thread = new Worker(here); } catch (e) { lose(); return; }
        this.thread.onerror = (e) => { e.preventDefault(); lose(); };
        this.thread.onmessage = ({ data }) => {
          if (data.ready) { started(true); return; }
          const q = this.asked.get(data.id);
          this.asked.delete(data.id);
          if (data.error != null) q.no(new Error(data.error)); else q.ok(data.result);
        };
      });
    }
    // Resolves to what the task returns. `give`: buffers to hand over, not copy.
    ask(task, data, give) {
      return new Promise((ok, no) => {
        if (this.lost) { no(new Error('A background thread stopped.')); return; }
        this.asked.set(++count, { ok, no });
        this.thread.postMessage({ id: count, task, data }, give || []);
      });
    }
    dismiss() { if (this.thread) this.thread.terminate(); }
  }
  const PAGE = { ask: async (task, data) => TASKS[task](data), dismiss() {} };

  // Up to n helpers, or the page in their place.
  async function hire(n) {
    const all = Array.from({ length: Math.max(1, n) }, () => new Helper());
    await Promise.all(all.map((h) => h.ready));
    const crew = all.filter((h) => !h.lost);
    return crew.length ? crew : [PAGE];
  }

  // Odd jobs go to one helper that stays on.
  let steady = null;
  async function run(task, data, give) {
    if (!steady) steady = hire(1);
    let [helper] = await steady;
    if (helper.lost) [helper] = await (steady = hire(1));
    return helper.ask(task, data, give);
  }

  window.Helpers = { hire, run };
})();
