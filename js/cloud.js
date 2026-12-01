/*
 * cloud.js — accounts, cloud saves and share links, over Supabase's web API.
 *
 * No library: just fetch. Which data an account can reach is decided on the
 * server by cloud/schema.sql, never here.
 */
(function (global) {
  'use strict';

  const cfg = global.CLOUD || {};
  const url = String(cfg.url || '').replace(/\/+$/, ''), key = String(cfg.key || '');
  const KEY = 'pnp-account';

  // Refuse a key that would give every visitor full control of the project.
  function isSecret(k) {
    if (k.startsWith('sb_secret_')) return true;
    try { return JSON.parse(atob(k.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).role === 'service_role'; } catch (e) { return false; }
  }
  const safe = /^https:\/\//.test(url) || /^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(url);
  const enabled = safe && !!key && !isSecret(key);
  if (isSecret(key)) console.error('js/config.js holds a secret key. Remove it and revoke it in Supabase now. Cloud saves are off.');

  class CloudError extends Error { constructor(msg, kind) { super(msg); this.kind = kind; } }

  const session = () => { try { return JSON.parse(localStorage.getItem(KEY)); } catch (e) { return null; } };
  function keep(s) {
    if (!s) { localStorage.removeItem(KEY); return null; }
    const v = { access: s.access_token, refresh: s.refresh_token, until: Date.now() + s.expires_in * 1000, id: s.user.id, email: s.user.email };
    localStorage.setItem(KEY, JSON.stringify(v));
    return v;
  }

  async function raw(method, path, opts) {
    const o = opts || {};
    const headers = Object.assign({ apikey: key }, o.headers);
    if (o.token) headers.Authorization = 'Bearer ' + o.token;
    let body = o.body;
    if (o.json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(o.json); }
    let r;
    try { r = await fetch(url + path, { method, headers, body, cache: 'no-store' }); } catch (e) {
      throw new CloudError('Can\'t reach the cloud right now. Your worlds are still saved in this browser.', 'offline');
    }
    if (r.ok) return r;
    const e = await r.json().catch(() => ({}));
    const msg = String(e.msg || e.message || e.error_description || e.error || '');
    if (/limit reached/.test(msg)) throw new CloudError('Your account is full (' + msg.replace(/.*limit reached: /, '') + '). Delete some first.', 'full');
    // Storage reports an expired token as a 400 or 403 rather than a 401.
    const auth = r.status === 401 || /jwt expired|exp.*claim/i.test(msg);
    throw Object.assign(new CloudError(msg || 'The cloud refused that (' + r.status + ').', auth ? 'auth' : 'refused'), { status: r.status });
  }

  // Refresh tokens work once, so only one tab may spend one at a time.
  async function refresh(stale) {
    const go = async () => {
      const s = session();
      if (!s) throw new CloudError('Sign in again to use cloud saves.', 'signedout');
      if (s.access !== stale && s.until - Date.now() > 60000) return s; // another tab did it
      try {
        return keep(await (await raw('POST', '/auth/v1/token?grant_type=refresh_token', { json: { refresh_token: s.refresh } })).json());
      } catch (e) {
        if (e.kind === 'offline' || e.status >= 500 || e.status === 429) throw e;
        keep(null);
        throw new CloudError('You have been signed out. Sign in again to use cloud saves.', 'signedout');
      }
    };
    return navigator.locks ? navigator.locks.request(KEY, go) : go();
  }
  async function call(method, path, opts) {
    let s = session();
    if (!s) throw new CloudError('Sign in to use cloud saves.', 'signedout');
    if (s.until - Date.now() < 60000) s = await refresh(s.access);
    try { return await raw(method, path, Object.assign({}, opts, { token: s.access })); } catch (e) {
      if (e.kind !== 'auth') throw e;
      s = await refresh(s.access);
      return raw(method, path, Object.assign({}, opts, { token: s.access }));
    }
  }

  const q = encodeURIComponent;
  const ids = (n) => {
    // 36 symbols; bytes past 251 are dropped so every symbol is equally likely.
    let s = '';
    while (s.length < n) for (const b of crypto.getRandomValues(new Uint8Array(n))) if (b < 252 && s.length < n) s += (b % 36).toString(36);
    return s;
  };
  const drop = (bucket, names) => call('DELETE', '/storage/v1/object/' + bucket, { json: { prefixes: names } });
  const put = (bucket, name, blob, age) => call('POST', `/storage/v1/object/${bucket}/${name}`, {
    body: blob, headers: { 'Content-Type': 'application/octet-stream', 'cache-control': 'max-age=' + age, 'x-upsert': 'false' },
  });

  const Cloud = {
    enabled, CloudError,
    get user() { return enabled ? session() : null; },

    async signIn(email, password) {
      try {
        return keep(await (await raw('POST', '/auth/v1/token?grant_type=password', { json: { email, password } })).json());
      } catch (e) {
        if (e.status === 429) throw new CloudError('Too many tries. Wait a minute and try again.', 'refused');
        if (e.status === 400) throw new CloudError(/confirm/i.test(e.message) ? 'Confirm your email first, using the link you were sent.' : 'That email and password don\'t match an account.', 'refused');
        throw e;
      }
    },
    async signUp(email, password) {
      const d = await (await raw('POST', '/auth/v1/signup', { json: { email, password } })).json();
      if (!d.access_token) throw new CloudError('Account made. Confirm it with the link in your email, then sign in.', 'confirm');
      return keep(d);
    },
    async signOut() {
      const s = session();
      keep(null);
      if (s) await raw('POST', '/auth/v1/logout?scope=local', { token: s.access }).catch(() => {});
    },

    // Cards of every world in the account.
    async list() {
      const rows = await (await call('GET', '/rest/v1/worlds?select=id,name,card,file,rev&order=saved.desc')).json();
      return rows.filter((r) => r.file); // a row without a file never finished uploading
    },
    // Save a world, but only over the revision this machine last saw. Throws a
    // 'conflict' if another machine saved in between; nothing is overwritten.
    async push(uid, id, card, rev, oldFile, blob) {
      if (!session() || session().id !== uid) throw new CloudError('Sign in to the account this world belongs to.', 'signedout');
      const name = card.name;
      if (!rev) {
        await call('POST', '/rest/v1/worlds?on_conflict=owner,id', {
          json: { id, name, card }, headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
        });
      }
      const file = `${uid}/${id}/${rev + 1}-${ids(12)}`;
      await put('worlds', file, blob, 0);
      const rows = await (await call('PATCH', `/rest/v1/worlds?id=eq.${q(id)}&rev=eq.${rev}`, {
        json: { name, card, file, rev: rev + 1, saved: new Date().toISOString() }, headers: { Prefer: 'return=representation' },
      })).json();
      if (!rows.length) {
        drop('worlds', [file]).catch(() => {});
        throw new CloudError('This world was changed on another machine.', 'conflict');
      }
      if (oldFile) drop('worlds', [oldFile]).catch(() => {});
      return { rev: rev + 1, file };
    },
    async pull(file) {
      return (await call('GET', '/storage/v1/object/authenticated/worlds/' + file)).blob();
    },
    async remove(id) {
      const rows = await (await call('DELETE', `/rest/v1/worlds?id=eq.${q(id)}`, { headers: { Prefer: 'return=representation' } })).json();
      if (rows[0] && rows[0].file) await drop('worlds', [rows[0].file]).catch(() => {});
    },

    // ---- share links: a frozen copy anyone with the code can read ----------
    async share(world, name, blob) {
      const code = ids(26);
      await call('POST', '/rest/v1/shares', { json: { code, world, name }, headers: { Prefer: 'return=minimal' } });
      try { await put('shared', code, blob, 60); } catch (e) {
        await call('DELETE', '/rest/v1/shares?code=eq.' + code).catch(() => {});
        throw e;
      }
      return code;
    },
    async shares(world) {
      return (await call('GET', `/rest/v1/shares?select=code,name,created&world=eq.${q(world)}&order=created.desc`)).json();
    },
    // The file goes first: its access rule depends on the row.
    async unshare(code) {
      await drop('shared', [code]);
      await call('DELETE', '/rest/v1/shares?code=eq.' + q(code));
    },
    async fetchShared(code) {
      if (!/^[a-z0-9]{26}$/.test(code)) throw new CloudError('That share link is incomplete.', 'refused');
      try { return await (await raw('GET', '/storage/v1/object/public/shared/' + code)).blob(); } catch (e) {
        if (e.kind === 'offline') throw new CloudError('Can\'t reach the cloud to open that link. Try again when you\'re online.', 'offline');
        throw new CloudError('That share link no longer works. Whoever made it may have stopped sharing.', 'refused');
      }
    },
  };
  global.Cloud = Cloud;
})(window);
