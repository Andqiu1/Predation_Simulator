/*
 * sync.js — keeps an account's worlds in step between this browser and the cloud.
 *
 * Worlds always live in this browser first. A card that belongs to an account
 * also carries:
 *   account  whose it is
 *   rev      the cloud revision this browser's copy came from (0 = none yet)
 *   file     that revision's file
 *   pending  changed here since then
 *   newer    { rev, file } of a later cloud copy not downloaded yet
 *
 * Two machines changing the same world never overwrite each other: the later
 * one becomes a separate copy. Nothing is deleted here because it is missing
 * there.
 */
(function (global) {
  'use strict';

  // The interface tells Sync about the world being watched, since its card in
  // memory has to change along with the stored one.
  const hooks = { open: () => null, save: async () => {}, renamed: () => {} };
  const copyName = (n) => [...n].slice(0, 44).join('') + ' (other copy)';

  const edit = async (id, fn) => {
    const o = hooks.open();
    if (o && o.id === id) fn(o);
    await Store.patch(id, fn);
  };

  // One sync at a time, across every tab of this browser.
  let chain = Promise.resolve();
  function alone(fn) {
    const go = () => (navigator.locks ? navigator.locks.request('pnp-sync', fn) : fn());
    const p = chain.then(go, go);
    chain = p.catch(() => {});
    return p;
  }

  // What a card looks like in the cloud: without this browser's bookkeeping.
  function bare(k) {
    const { id, account, rev, file, pending, newer, ...rest } = k;
    return rest;
  }
  // A card from the cloud, made safe to list and draw.
  function fromRow(r, account) {
    const c = r.card && typeof r.card === 'object' ? r.card : {};
    const n = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
    const pts = (l) => (Array.isArray(l) ? l.slice(0, 3000) : []);
    const m = c.map || {};
    const circle = (p) => ({ x: n(p.x), y: n(p.y), radius: n(p.radius) });
    return {
      id: r.id, account, name: SaveFile.text(c.name, 60, 'World'), seed: SaveFile.text(String(c.seed), 24, '?'),
      rules: Rules.clean(Rules.legacy(c.rules)), created: n(c.created), saved: n(c.saved), steps: n(c.steps),
      pred: n(c.pred), prey: n(c.prey), gen: n(c.gen),
      map: {
        landSeed: n(m.landSeed), rocks: pts(m.rocks).map(circle), hazards: pts(m.hazards).map(circle),
        food: pts(m.food).map((p) => ({ x: n(p.x), y: n(p.y) })),
        agents: pts(m.agents).map((p) => ({ x: n(p.x), y: n(p.y), heading: n(p.heading), type: p.type === 'predator' ? 'predator' : 'prey', sex: p.sex === 'f' || p.sex === 'm' ? p.sex : '' })),
      },
      rev: 0, file: null, pending: false, newer: { rev: r.rev, file: r.file },
    };
  }

  // Keep this browser's version as its own world, and let the cloud's version
  // have the original place.
  async function fork(id, row, account) {
    const o = hooks.open(), fresh = Store.newId();
    const become = (k) => { k.id = fresh; k.name = copyName(k.name); k.rev = 0; k.file = null; k.pending = true; delete k.newer; };
    if (o && o.id === id) {
      become(o);
      hooks.renamed();
      await hooks.save();
    } else {
      const k = await Store.card(id), body = await Store.load(id);
      become(k);
      await Store.save(k, body);
    }
    // Only now give up the original place, so a failure above loses nothing.
    if (row) await Store.save(fromRow(row, account), null);
    else await Store.remove(id);
    return fresh;
  }

  async function pushOne(id, account) {
    const k = await Store.card(id);
    if (!k || k.account !== account || !k.pending) return null;
    const body = await Store.load(id);
    if (!body) return null;
    try {
      const done = await Cloud.push(account, id, bare(k), k.rev || 0, k.file, await SaveFile.pack(k, body));
      await edit(id, (c) => {
        c.rev = done.rev; c.file = done.file;
        delete c.newer;
        if (c.saved === k.saved) c.pending = false; // unless it changed meanwhile
      });
      return null;
    } catch (e) {
      if (e.kind !== 'conflict') throw e;
      const row = (await Cloud.list()).find((r) => r.id === id);
      if (!row) {
        // Deleted on another machine: keep ours, as a world of this browser only.
        await edit(id, (c) => { delete c.account; delete c.rev; delete c.file; delete c.pending; delete c.newer; });
        return `"${k.name}" was deleted on another machine. Your copy is kept in this browser.`;
      }
      const copy = await fork(id, row, account);
      await pushOne(copy, account);
      return `"${k.name}" was also changed on another machine, so both versions are kept.`;
    }
  }

  // Compare everything with the cloud, then send what changed here. Returns
  // messages worth showing.
  const run = () => alone(async () => {
    const u = Cloud.user, notes = [];
    if (!u) return notes;
    const rows = await Cloud.list(), seen = new Set();
    const local = new Map((await Store.list()).map((k) => [k.id, k]));
    for (const r of rows) {
      seen.add(r.id);
      const k = local.get(r.id);
      if (!k) await Store.save(fromRow(r, u.id), null);
      else if (k.account === u.id && r.rev > (k.rev || 0) && !k.pending) {
        const o = hooks.open();
        const next = fromRow(r, u.id);
        if (o && o.id === r.id) o.newer = next.newer; // being watched: leave it be
        else await Store.patch(r.id, (c) => Object.assign(c, next, { rev: c.rev, file: c.file }));
      }
    }
    for (const k of local.values()) {
      if (k.account !== u.id) continue;
      if (k.rev && !seen.has(k.id)) {
        await edit(k.id, (c) => { delete c.account; delete c.rev; delete c.file; delete c.pending; delete c.newer; });
        notes.push(`"${k.name}" was deleted on another machine. Your copy is kept in this browser.`);
      } else if (!k.rev && k.newer && !seen.has(k.id)) {
        await Store.remove(k.id); // was only ever a listing: nothing of it is here
      } else if (k.pending) {
        const n = await pushOne(k.id, u.id);
        if (n) notes.push(n);
      }
    }
    return notes;
  });

  // Send one world now (while it's being watched).
  const push = (id) => alone(async () => (Cloud.user ? pushOne(id, Cloud.user.id) : null));

  // Make sure the newest copy is here before opening a world.
  const fetch = (k) => alone(async () => {
    const now = await Store.card(k.id);
    if (!now) throw new Error('It is no longer here.');
    if (!now.newer || now.pending) return now;
    // Look the file up afresh: another machine may have saved since this card
    // was listed, which replaces the file. Once more if it happens mid-download.
    let row, blob;
    for (let go = 0; !blob; go++) {
      row = (await Cloud.list()).find((r) => r.id === k.id);
      if (!row) throw new Error('It was deleted on another machine.');
      try { blob = await Cloud.pull(row.file); } catch (e) { if (e.kind !== 'refused' || go) throw e; }
    }
    const d = await SaveFile.unpack(blob);
    const c = Object.assign({}, now, fromRow(row, now.account), { rev: row.rev, file: row.file, pending: false });
    delete c.newer;
    await Store.save(c, d.body);
    return c;
  });

  // Put a world that only lives in this browser into the account.
  const adopt = (id) => alone(async () => {
    const u = Cloud.user;
    await edit(id, (c) => { c.account = u.id; c.rev = 0; c.file = null; c.pending = true; });
    return pushOne(id, u.id);
  });

  const remove = (k) => alone(async () => {
    if (k.account) await Cloud.remove(k.id);
    await Store.remove(k.id);
  });

  // Leave nothing of the account in a shared browser, except changes the cloud
  // doesn't have yet. Those stay hidden until the account signs in again.
  const signOut = async () => {
    const u = Cloud.user;
    await run().catch(() => {});
    let kept = 0;
    await alone(async () => {
      for (const k of await Store.list()) {
        if (!u || k.account !== u.id) continue;
        if (k.pending || !(k.rev || k.newer)) kept++; else await Store.remove(k.id);
      }
      await Cloud.signOut();
    });
    return kept;
  };

  global.Sync = { hooks, run, push, fetch, adopt, remove, signOut };
})(window);
