/*
 * store.js — saved worlds, kept in this browser (IndexedDB).
 *
 * Each world has a small card (name, counts, thumbnail: what the list needs)
 * and a body (the full state), written together so they can't disagree. Worlds
 * can also leave as a JSON file, which is the way to move one between browsers.
 */
(function (global) {
  'use strict';

  let opening = null;
  function open() {
    if (opening) return opening;
    opening = new Promise((resolve, reject) => {
      const rq = indexedDB.open('predators-and-prey', 1);
      rq.onupgradeneeded = () => {
        rq.result.createObjectStore('cards', { keyPath: 'id' });
        rq.result.createObjectStore('bodies');
      };
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
    });
    opening.catch(() => { opening = null; });
    return opening;
  }

  async function tx(mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(['cards', 'bodies'], mode);
      const rq = fn(t.objectStore('cards'), t.objectStore('bodies'));
      t.oncomplete = () => resolve(rq && rq.result);
      t.onerror = t.onabort = () => reject(t.error || new Error('The browser refused to store the world.'));
    });
  }

  const Store = {
    list: async () => (await tx('readonly', (c) => c.getAll())).sort((a, b) => b.saved - a.saved),
    load: (id) => tx('readonly', (c, b) => b.get(id)),
    save: (card, body) => tx('readwrite', (c, b) => { c.put(card); b.put(body, card.id); }),
    remove: (id) => tx('readwrite', (c, b) => { c.delete(id); b.delete(id); }),

    newId: () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8),

    toFile(card, body) {
      return JSON.stringify({ app: 'predators-and-prey', card, body }, (k, v) =>
        v instanceof Float32Array ? { f32: NN.bytesToText(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) } : v);
    },
    fromFile(text) {
      let d;
      try {
        d = JSON.parse(text, (k, v) =>
          v && typeof v === 'object' && typeof v.f32 === 'string' ? new Float32Array(NN.textToBytes(v.f32).buffer) : v);
      } catch (e) { throw new Error('That file is not a saved world.'); }
      if (!d || d.app !== 'predators-and-prey' || !d.card || !d.body) throw new Error('That file is not a saved world.');
      return d;
    },
  };
  global.Store = Store;
})(window);
