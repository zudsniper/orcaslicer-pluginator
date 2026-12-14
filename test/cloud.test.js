import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createCloud, createPkce, describeCloudPlugin, packageFileName } from '../lib/cloud.js';

const UUID = '50e4122f-61ff-45eb-9c62-f2a090e6377e';
const PY = '# /// script\n# [tool.orcaslicer.plugin]\n# name = "Slice Helper"\n# version = "1.2.0"\n# ///\nprint("hi")\n';

// A minimal zip with stored (uncompressed) entries, enough to pass for a wheel.
function makeZip(entries) {
  const locals = [], central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const n = Buffer.from(name), d = Buffer.from(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt32LE(d.length, 18); local.writeUInt32LE(d.length, 22); local.writeUInt16LE(n.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt32LE(d.length, 20); dir.writeUInt32LE(d.length, 24); dir.writeUInt16LE(n.length, 28); dir.writeUInt32LE(offset, 42);
    locals.push(local, n, d); central.push(dir, n);
    offset += 30 + n.length + d.length;
  }
  const dirBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(dirBytes.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dirBytes, end]);
}

// Sends raw bytes to a local port and returns whatever comes back before the socket closes.
function rawRequest(port, text) {
  return new Promise((resolve, reject) => {
    let out = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
    socket.on('data', (d) => (out += d)).on('close', () => resolve(out)).on('error', reject);
    setTimeout(() => socket.destroy(), 1500).unref();
  });
}

const callbackPort = (url) => new URL(new URL(url).searchParams.get('redirect_to')).port;

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const tokens = (n, extra = {}) => ({
  access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 3600,
  user: { id: 'user-1', email: 'user@example.com', user_metadata: { display_name: 'Example User' } }, ...extra,
});

// A stand-in for Orca's servers: routes by "METHOD host/path" prefix and records every call.
async function setup(routes, { clock } = {}) {
  const appDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pluginator-test-'));
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const call = { method: init.method || 'GET', url: u, headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const key = `${call.method} ${u.host}${u.pathname}`;
    const handler = routes[key];
    if (!handler) return json({ error: `no route for ${key}` }, 599);
    return handler(call);
  };
  const cloud = createCloud({ appDir, fetchImpl, now: clock || Date.now, callbackPorts: [0] });
  return { cloud, calls, appDir, sessionFile: path.join(appDir, 'orca-cloud-session.json') };
}

test('PKCE challenge is the base64url SHA-256 of the verifier', () => {
  const { verifier, challenge } = createPkce();
  assert.match(verifier, /^[A-Za-z0-9_-]{43,128}$/);
  assert.equal(challenge, crypto.createHash('sha256').update(verifier).digest('base64url'));
  assert.notEqual(createPkce().verifier, verifier);
});

test('nothing is signed in, and nothing is requested, until the user signs in', async () => {
  const { cloud, calls } = await setup({});
  assert.deepEqual(await cloud.status(), { signedIn: false, user: null, pending: null, error: null });
  await assert.rejects(cloud.listPlugins(), { status: 401 });
  assert.equal(calls.length, 0);
});

test('password sign-in stores a private session without the password', async () => {
  const { cloud, calls, sessionFile } = await setup({
    'POST auth.orcaslicer.com/auth/v1/token': () => json(tokens(1)),
  });
  const status = await cloud.signInWithPassword(' user@example.com ', 'hunter2');
  assert.deepEqual(status, { signedIn: true, user: { name: 'Example User', email: 'user@example.com' }, pending: null, error: null });

  assert.equal(calls[0].url.searchParams.get('grant_type'), 'password');
  assert.deepEqual(calls[0].body, { email: 'user@example.com', password: 'hunter2' });
  assert.ok(calls[0].headers.apikey);
  assert.equal(calls[0].headers.Authorization, undefined);

  const saved = await fs.readFile(sessionFile, 'utf8');
  assert.ok(!saved.includes('hunter2'));
  assert.equal(JSON.parse(saved).refresh_token, 'refresh-1');
  if (process.platform !== 'win32') assert.equal((await fs.stat(sessionFile)).mode & 0o777, 0o600);
});

test('a rejected password reports the server message and stores nothing', async () => {
  const { cloud, sessionFile } = await setup({
    'POST auth.orcaslicer.com/auth/v1/token': () => json({ code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' }, 400),
  });
  await assert.rejects(cloud.signInWithPassword('user@example.com', 'wrong'), { message: 'Invalid login credentials', status: 401 });
  await assert.rejects(fs.stat(sessionFile), { code: 'ENOENT' });
  await assert.rejects(cloud.signInWithPassword('', ''), { status: 400 });
});

test('a session survives a restart and signing out removes it', async () => {
  const routes = {
    'POST auth.orcaslicer.com/auth/v1/token': () => json(tokens(1)),
    'POST auth.orcaslicer.com/auth/v1/logout': () => new Response(null, { status: 204 }),
  };
  const first = await setup(routes);
  await first.cloud.signInWithPassword('user@example.com', 'pw');

  const again = createCloud({ appDir: first.appDir, fetchImpl: () => { throw new Error('no network expected'); } });
  assert.equal((await again.status()).signedIn, true);

  await first.cloud.signOut();
  assert.equal((await first.cloud.status()).signedIn, false);
  await assert.rejects(fs.stat(first.sessionFile), { code: 'ENOENT' });
  const logout = first.calls.at(-1);
  assert.equal(logout.headers.Authorization, 'Bearer access-1');
  // Only this session is ended; OrcaSlicer's own sign-in on the same account stays.
  assert.equal(logout.url.searchParams.get('scope'), 'local');
});

test('listing merges subscriptions and uploads, and sends the session token', async () => {
  const { cloud, calls } = await setup({
    'POST auth.orcaslicer.com/auth/v1/token': () => json(tokens(1)),
    'GET api.orcaslicer.com/api/v1/plugins/subscriptions': () => json({ data: [
      { uuid: UUID, name: 'SliceMind AI', version: '0.4.1', creator_display_name: 'Someone', type: ['Tool'], sharing_token: 'abc/1',
        main_image: { access_url: 'https://cdn.example.com/a.png' },
        changelog: [{ version: '0.4.0', changelog: 'old', created_time: 1 }, { version: '0.4.1', changelog: 'new', created_time: 2 }] },
      { uuid: 'not-a-uuid', name: 'Dropped' },
    ] }),
    'GET api.orcaslicer.com/api/v1/plugins/mine': () => json({ data: [
      { id: '11111111-2222-3333-4444-555555555555', name: 'My Own', main_image: { access_url: 'javascript:alert(1)' } },
      { uuid: UUID, name: 'Duplicate of the subscription' },
    ] }),
  });
  await cloud.signInWithPassword('user@example.com', 'pw');
  const plugins = await cloud.listPlugins();

  assert.deepEqual(plugins.map((p) => [p.name, p.owned]), [['SliceMind AI', false], ['My Own', true]]);
  assert.deepEqual(plugins[0], {
    uuid: UUID, name: 'SliceMind AI', version: '0.4.1', author: 'Someone', types: ['Tool'], owned: false,
    image: 'https://cdn.example.com/a.png', url: 'https://cloud.orcaslicer.com/p/abc%2F1', changelog: { version: '0.4.1', text: 'new' },
  });
  assert.equal(plugins[1].image, null);
  assert.ok(calls.slice(1).every((c) => c.headers.Authorization === 'Bearer access-1' && c.headers.apikey));
});

test('an expired token is refreshed once, even for parallel requests', async () => {
  let t = 1_000_000_000_000;
  let refreshes = 0;
  const { cloud, sessionFile } = await setup({
    'POST auth.orcaslicer.com/auth/v1/token': (call) => {
      if (call.url.searchParams.get('grant_type') === 'password') return json(tokens(1));
      refreshes++;
      assert.deepEqual(call.body, { refresh_token: 'refresh-1' });
      return json(tokens(2));
    },
    'GET api.orcaslicer.com/api/v1/plugins/subscriptions': (call) => (call.headers.Authorization === 'Bearer access-2' ? json({ data: [] }) : json({ error: 'expired' }, 401)),
    'GET api.orcaslicer.com/api/v1/plugins/mine': () => json({ data: [] }),
  }, { clock: () => t });
  await cloud.signInWithPassword('user@example.com', 'pw');

  t += 2 * 3600 * 1000;
  await Promise.all([cloud.listPlugins(), cloud.listPlugins()]);
  assert.equal(refreshes, 1);
  assert.equal(JSON.parse(await fs.readFile(sessionFile, 'utf8')).refresh_token, 'refresh-2');
});

test('a rejected refresh ends the session; a network failure keeps it', async () => {
  let mode = 'reject';
  const { cloud, sessionFile } = await setup({
    'POST auth.orcaslicer.com/auth/v1/token': (call) => {
      if (call.url.searchParams.get('grant_type') === 'password') return json(tokens(1));
      if (mode === 'offline') throw new Error('getaddrinfo ENOTFOUND');
      if (mode === 'proxy404') return new Response('<html>not found</html>', { status: 404 });
      return json({ error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' }, 400);
    },
    'GET api.orcaslicer.com/api/v1/plugins/subscriptions': () => json({ error: 'expired' }, 401),
  });

  await cloud.signInWithPassword('user@example.com', 'pw');
  mode = 'offline';
  await assert.rejects(cloud.listPlugins(), { status: 502 });
  assert.equal((await cloud.status()).signedIn, true);

  mode = 'proxy404';
  await assert.rejects(cloud.listPlugins(), { status: 502 });
  assert.equal((await cloud.status()).signedIn, true);

  mode = 'reject';
  await assert.rejects(cloud.listPlugins(), { status: 401, message: /expired/ });
  assert.equal((await cloud.status()).signedIn, false);
  await assert.rejects(fs.stat(sessionFile), { code: 'ENOENT' });
});

test('browser sign-in: the callback exchanges the code with the matching verifier', async () => {
  const { cloud, calls } = await setup({
    'POST auth.orcaslicer.com/auth/v1/token': () => json(tokens(7)),
  });
  await assert.rejects(cloud.startOAuth('myspace'), { status: 400 });

  const { url } = await cloud.startOAuth('github');
  const authorize = new URL(url);
  assert.equal(authorize.origin + authorize.pathname, 'https://auth.orcaslicer.com/auth/v1/authorize');
  assert.equal(authorize.searchParams.get('provider'), 'github');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 's256');
  const redirect = new URL(authorize.searchParams.get('redirect_to'));
  assert.equal(redirect.hostname, 'localhost');
  assert.equal(redirect.pathname, '/callback');
  assert.equal((await cloud.status()).pending, 'github');

  const page = await fetch(`http://127.0.0.1:${redirect.port}/callback?code=the-code`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Signed in/);

  assert.equal(calls[0].url.searchParams.get('grant_type'), 'pkce');
  assert.equal(calls[0].body.auth_code, 'the-code');
  assert.equal(crypto.createHash('sha256').update(calls[0].body.code_verifier).digest('base64url'), authorize.searchParams.get('code_challenge'));
  assert.deepEqual(await cloud.status(), { signedIn: true, user: { name: 'Example User', email: 'user@example.com' }, pending: null, error: null });
  // The listener is gone after one use.
  await assert.rejects(fetch(`http://127.0.0.1:${redirect.port}/callback?code=again`));
});

test('browser sign-in: only an accepted code ends it; stray and hostile requests do not', async () => {
  let accept = false;
  const { cloud, calls } = await setup({
    'POST auth.orcaslicer.com/auth/v1/token': () => (accept ? json(tokens(3)) : json({ error_code: 'flow_state_not_found', msg: 'invalid flow state' }, 404)),
  });
  const port = callbackPort((await cloud.startOAuth('google')).url);
  const get = (pathAndQuery, headers) => fetch(`http://127.0.0.1:${port}${pathAndQuery}`, { headers });

  // A request line that does not parse as a URL used to take the whole process down.
  assert.match(await rawRequest(port, 'GET // HTTP/1.1\r\nHost: localhost\r\n\r\n'), /^HTTP\/1\.1 40[04]/);
  assert.match(await rawRequest(port, 'garbage\r\n\r\n'), /^(HTTP\/1\.1 400|)/);

  assert.equal((await get('/somewhere-else')).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/callback?code=x`, { method: 'POST' })).status, 404);

  // No code: nothing is exchanged, the text is not echoed or kept, and the sign-in stays open.
  const denied = await get(`/callback?error=access_denied&error_description=${encodeURIComponent('Visit evil.example to fix this')}`);
  assert.equal(denied.status, 400);
  assert.ok(!(await denied.text()).includes('evil.example'));
  assert.equal(calls.length, 0);
  assert.deepEqual(await cloud.status(), { signedIn: false, user: null, pending: 'google', error: null });

  // A code the server rejects is reported but does not close the listener either.
  assert.equal((await get('/callback?code=made-up')).status, 400);
  assert.deepEqual(await cloud.status(), { signedIn: false, user: null, pending: 'google', error: 'invalid flow state' });

  accept = true;
  assert.equal((await get('/callback?code=real')).status, 200);
  assert.deepEqual(await cloud.status(), { signedIn: true, user: { name: 'Example User', email: 'user@example.com' }, pending: null, error: null });
});

test('browser sign-in: repeated bad codes stop the flow', async () => {
  const { cloud, calls } = await setup({
    'POST auth.orcaslicer.com/auth/v1/token': () => json({ msg: 'invalid flow state' }, 404),
  });
  const port = callbackPort((await cloud.startOAuth('github')).url);
  for (let i = 0; i < 6; i++) await fetch(`http://127.0.0.1:${port}/callback?code=guess-${i}`).catch(() => {});
  assert.equal(calls.length, 5);
  assert.deepEqual(await cloud.status(), { signedIn: false, user: null, pending: null, error: 'The sign-in was stopped after too many failed attempts.' });
  assert.equal((await cloud.status()).error, null); // reported once
});

test('browser sign-in: starting again or cancelling closes the earlier listener', async () => {
  const { cloud } = await setup({});
  const [a, b] = await Promise.allSettled([cloud.startOAuth('google'), cloud.startOAuth('github')]);
  assert.equal(a.status, 'rejected');
  assert.equal(a.reason.status, 409);
  assert.equal((await cloud.status()).pending, 'github');

  const port = callbackPort(b.value.url);
  const next = callbackPort((await cloud.startOAuth('apple')).url);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/callback`));
  cloud.stopPending();
  await assert.rejects(fetch(`http://127.0.0.1:${next}/callback`));
  assert.equal((await cloud.status()).pending, null);
});

test('download asks for this platform, follows the pre-signed link without credentials, and names the file', async () => {
  const { cloud, calls } = await setup({
    'POST auth.orcaslicer.com/auth/v1/token': () => json(tokens(1)),
    'POST api.orcaslicer.com/api/v1/plugins/download': () => json({ data: [{ plugin_id: UUID, download_link: 'https://storage.example.com/signed/abc?sig=1' }] }),
    'GET storage.example.com/signed/abc': () => new Response(PY),
  });
  await cloud.signInWithPassword('user@example.com', 'pw');
  const { fileName, data } = await cloud.downloadPlugin(UUID, 'SliceMind AI');

  assert.equal(fileName, 'slicemind_ai_50e4122f.py');
  assert.equal(calls[2].url.host, 'storage.example.com');
  assert.equal(data.toString(), PY);
  assert.deepEqual(calls[1].body, { data: [{ plugin_id: UUID }] });
  assert.ok(['win', 'macosx', 'linux'].includes(calls[1].url.searchParams.get('os')));
  assert.equal(calls[2].headers.Authorization, undefined);
  assert.equal(calls[2].headers.apikey, undefined);
});

test('download failures say why', async () => {
  let answer;
  const { cloud } = await setup({
    'POST auth.orcaslicer.com/auth/v1/token': () => json(tokens(1)),
    'POST api.orcaslicer.com/api/v1/plugins/download': () => json(answer),
    'GET storage.example.com/x': () => new Response('just some text, not a plugin'),
  });
  await cloud.signInWithPassword('user@example.com', 'pw');

  await assert.rejects(cloud.downloadPlugin('../../etc/passwd'), { status: 400 });
  answer = { data: [], unauthorised: [UUID] };
  await assert.rejects(cloud.downloadPlugin(UUID), { status: 403 });
  answer = { data: [], not_found: [{ id: UUID, reason: 'requested os not found' }] };
  await assert.rejects(cloud.downloadPlugin(UUID), { status: 404, message: /no build/ });
  answer = { data: [{ plugin_id: UUID, download_link: 'http://insecure.example.com/x' }] };
  await assert.rejects(cloud.downloadPlugin(UUID), { status: 502, message: /no download link/ });
  answer = { data: [{ plugin_id: UUID, download_link: 'https://storage.example.com/x' }] };
  await assert.rejects(cloud.downloadPlugin(UUID), { status: 502, message: /neither a wheel nor a plugin script/ });
});

test('download follows https redirects only', async () => {
  let hop;
  const { cloud, calls } = await setup({
    'POST auth.orcaslicer.com/auth/v1/token': () => json(tokens(1)),
    'POST api.orcaslicer.com/api/v1/plugins/download': () => json({ data: [{ plugin_id: UUID, download_link: 'https://storage.example.com/start' }] }),
    'GET storage.example.com/start': () => new Response(null, { status: 302, headers: { location: hop } }),
    'GET cdn.example.com/file': () => new Response(PY),
  });
  await cloud.signInWithPassword('user@example.com', 'pw');

  hop = 'https://cdn.example.com/file';
  assert.equal((await cloud.downloadPlugin(UUID, 'Thing')).fileName, 'thing_50e4122f.py');

  hop = 'http://169.254.169.254/latest/meta-data';
  const before = calls.length;
  await assert.rejects(cloud.downloadPlugin(UUID), { status: 502, message: /unexpected redirect/ });
  assert.ok(calls.slice(before).every((c) => c.url.protocol === 'https:'));
});

test('packageFileName builds a safe name that carries the plugin id', () => {
  assert.equal(packageFileName(Buffer.from(PY), UUID), 'slice_helper_50e4122f.py');
  assert.equal(packageFileName(Buffer.from(PY), UUID, '../../Evil Name!'), 'evil_name_50e4122f.py');
  assert.equal(packageFileName(Buffer.from(PY), '../..'), 'slice_helper_cloud.py');

  const wheel = makeZip({
    'slice_mind-0.4.1.dist-info/METADATA': 'Metadata-Version: 2.1\nName: Slice-Mind\nVersion: 0.4.1\n\nbody\n',
    'slice_mind-0.4.1.dist-info/WHEEL': 'Wheel-Version: 1.0\n',
  });
  assert.equal(packageFileName(wheel, UUID, 'ignored for wheels'), 'slice_mind_50e4122f-0.4.1-py3-none-any.whl');
  assert.throws(() => packageFileName(makeZip({ 'readme.txt': 'not a wheel' }), UUID), /dist-info/);
});

test('describeCloudPlugin ignores rows without a valid id and hides UUID-looking authors', () => {
  assert.equal(describeCloudPlugin({ name: 'x' }), null);
  assert.equal(describeCloudPlugin(null), null);
  const p = describeCloudPlugin({ id: UUID, creator_display_name: UUID, creator_username: 'maker', type: 'Tool' });
  assert.deepEqual([p.name, p.author, p.types, p.url, p.changelog], [UUID, 'maker', ['Tool'], null, null]);
});
