/* Proves the access rules on your real project: node cloud/check.js
 *
 * Makes two throwaway accounts, has one attack the other's data, and cleans up
 * the data afterwards. The accounts themselves stay: delete the two
 * "pnp-check-…" users in Supabase under Authentication, Users.
 */
const fs = require('fs');
const path = require('path');
global.window = global;
const CONF = path.join(__dirname, '..', 'js', 'config.js');
(0, eval)(fs.readFileSync(CONF, 'utf8'));
const url = (process.env.CLOUD_URL || CLOUD.url).replace(/\/+$/, ''), key = process.env.CLOUD_KEY || CLOUD.key;
if (!url || !key) { console.log('Fill in js/config.js first. See cloud/SETUP.md.'); process.exit(1); }
if (key.startsWith('sb_secret_')) { console.log('That is a secret key. Use the publishable one, and revoke this one now.'); process.exit(1); }

const rand = () => require('crypto').randomBytes(16).toString('hex');
async function http(method, p, { token, json, body, headers } = {}) {
  const h = Object.assign({ apikey: key }, headers);
  if (token) h.Authorization = 'Bearer ' + token;
  if (json) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  const r = await fetch(url + p, { method, headers: h, body });
  const text = await r.text();
  let data = text;
  try { data = JSON.parse(text); } catch (e) { /* a file */ }
  return { ok: r.ok, status: r.status, data };
}
let failed = 0;
const expect = (name, good, r) => {
  console.log((good ? 'ok    ' : 'FAIL  ') + name + (good ? '' : `  (${r.status} ${JSON.stringify(r.data).slice(0, 160)})`));
  if (!good) failed++;
};
async function account() {
  const r = await http('POST', '/auth/v1/signup', { json: { email: `pnp-check-${rand()}@example.com`, password: rand() } });
  if (!r.ok || !r.data.access_token) {
    console.log('Could not make a test account. Is "Confirm email" off and sign-up on? ' + JSON.stringify(r.data).slice(0, 200));
    process.exit(1);
  }
  return { id: r.data.user.id, token: r.data.access_token };
}
const none = (r) => !r.ok || (Array.isArray(r.data) && r.data.length === 0);

(async () => {
  const A = await account(), B = await account();
  const id = 'check' + rand().slice(0, 12), code = (rand() + rand()).slice(0, 26), file = `${A.id}/${id}/1-a`;
  const W = '/rest/v1/worlds', S = '/rest/v1/shares', O = '/storage/v1/object';
  const card = { name: 'check' }, bin = { 'Content-Type': 'application/octet-stream' }, rep = { Prefer: 'return=representation' };
  let r;

  console.log('The owner can');
  r = await http('POST', W, { token: A.token, json: { id, name: 'check', card } }); expect('create a world', r.ok, r);
  r = await http('POST', `${O}/worlds/${file}`, { token: A.token, body: 'data', headers: bin }); expect('upload its save', r.ok, r);
  r = await http('PATCH', `${W}?id=eq.${id}&rev=eq.0`, { token: A.token, json: { file, rev: 1 }, headers: rep }); expect('record the save', r.ok && r.data.length === 1, r);
  r = await http('PATCH', `${W}?id=eq.${id}&rev=eq.0`, { token: A.token, json: { rev: 1 }, headers: rep }); expect('not save over a newer revision', none(r), r);
  r = await http('GET', `${O}/authenticated/worlds/${file}`, { token: A.token }); expect('download it', r.ok && r.data === 'data', r);
  r = await http('POST', S, { token: A.token, json: { code, world: id, name: 'check' } }); expect('make a share', r.ok, r);
  r = await http('POST', `${O}/shared/${code}`, { token: A.token, body: 'shared', headers: bin }); expect('upload the shared copy', r.ok, r);

  console.log('Anyone with the link can');
  r = await http('GET', `${O}/public/shared/${code}`); expect('read the shared copy', r.ok && r.data === 'shared', r);

  for (const [who, token] of [['Another account', B.token], ['A visitor', undefined]]) {
    console.log(who + ' cannot');
    r = await http('GET', `${W}?select=*`, { token }); expect('list worlds', none(r), r);
    r = await http('GET', `${S}?select=*`, { token }); expect('list share links', none(r), r);
    r = await http('GET', `${O}/authenticated/worlds/${file}`, { token }); expect('download a private save', !r.ok, r);
    r = await http('GET', `${O}/public/worlds/${file}`, { token }); expect('download it as a public file', !r.ok, r);
    r = await http('POST', `${O}/list/worlds`, { token, json: { prefix: A.id } }); expect('list private files', none(r), r);
    r = await http('POST', `${O}/list/shared`, { token, json: { prefix: '' } }); expect('list shared files', none(r), r);
    r = await http('PATCH', `${W}?id=eq.${id}`, { token, json: { name: 'hacked' }, headers: rep }); expect('change a world', none(r), r);
    r = await http('DELETE', `${W}?id=eq.${id}`, { token, headers: rep }); expect('delete a world', none(r), r);
    await http('DELETE', `${S}?code=eq.${code}`, { token });
    r = await http('GET', `${S}?code=eq.${code}&select=code`, { token: A.token }); expect('delete a share', r.ok && r.data.length === 1, r);
    r = await http('POST', W, { token, json: { owner: A.id, id: id + 'x', name: 'x', card } }); expect('create a world in someone else\'s name', !r.ok, r);
    r = await http('POST', `${O}/worlds/${A.id}/${id}/2-b`, { token, body: 'x', headers: bin }); expect('upload into someone else\'s folder', !r.ok, r);
    r = await http('POST', `${O}/shared/${'z'.repeat(26)}`, { token, body: 'x', headers: bin }); expect('upload a shared file without a share', !r.ok, r);
    r = await http('POST', `${O}/shared/${code}`, { token, body: 'x', headers: Object.assign({ 'x-upsert': 'true' }, bin) }); expect('replace a shared file', !r.ok, r);
    await http('DELETE', `${O}/worlds`, { token, json: { prefixes: [file] } });
    await http('DELETE', `${O}/shared`, { token, json: { prefixes: [code] } });
    r = await http('GET', `${O}/authenticated/worlds/${file}`, { token: A.token }); expect('delete a private save', r.ok && r.data === 'data', r);
    r = await http('GET', `${O}/public/shared/${code}?t=${rand()}`); expect('delete a shared file', r.ok && r.data === 'shared', r);
  }

  console.log('Limits');
  r = await http('POST', `${O}/worlds/${A.id}/nosuchworld/1-a`, { token: A.token, body: 'x', headers: bin }); expect('no uploads for a world that doesn\'t exist', !r.ok, r);
  let last = { ok: true };
  for (let i = 0; i < 25 && last.ok; i++) last = await http('POST', W, { token: B.token, json: { id: 'limit' + String(i).padStart(6, '0'), name: 'x', card } });
  r = await http('POST', W, { token: B.token, json: { id: 'limit999999', name: 'x', card } }); expect('no more than 25 worlds', last.ok && !r.ok, r);

  await http('DELETE', `${O}/worlds`, { token: A.token, json: { prefixes: [file] } });
  await http('DELETE', `${O}/shared`, { token: A.token, json: { prefixes: [code] } });
  await http('DELETE', `${S}?code=eq.${code}`, { token: A.token });
  await http('DELETE', `${W}?id=eq.${id}`, { token: A.token });
  await http('DELETE', `${W}?id=like.limit*`, { token: B.token });
  console.log(failed ? `\n${failed} FAILED. Don't publish yet: run cloud/schema.sql again and check the steps in cloud/SETUP.md.` : '\nAll good. Safe to publish.');
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exit(1); });
