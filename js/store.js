/*
 * store.js — saved worlds, kept in this browser (IndexedDB).
 *
 * Each world has a small card (name, counts, thumbnail: what the list needs)
 * and a body (the full state), written together so they can't disagree. A world
 * that is only in the cloud so far has a card and a null body.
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
    // For a save handed to another thread, which may arrive late. Does nothing if
    // a newer save got there first or the world is gone, and keeps whatever Sync
    // noted on the card in the meantime.
    saveLate: (card, body) => tx('readwrite', (c, b) => {
      const rq = c.get(card.id);
      rq.onsuccess = () => {
        const now = rq.result;
        if (!now || now.saved > card.saved) return;
        for (const k of ['account', 'rev', 'file', 'newer', 'pending']) {
          if (k in now) card[k] = now[k]; else delete card[k];
        }
        if (card.account) card.pending = true;
        c.put(card);
        b.put(body, card.id);
      };
    }),
    remove: (id) => tx('readwrite', (c, b) => { c.delete(id); b.delete(id); }),

    card: (id) => tx('readonly', (c) => c.get(id)),
    // Change a stored card in one step, so a save can't slip in between.
    patch: (id, fn) => tx('readwrite', (c) => {
      const rq = c.get(id);
      rq.onsuccess = () => { if (rq.result) { fn(rq.result); c.put(rq.result); } };
    }),

    newId: () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8).padEnd(6, '0'),
  };
  global.Store = Store;
})(window);
