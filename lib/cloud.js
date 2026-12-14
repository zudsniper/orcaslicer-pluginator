// Optional Orca Cloud source. Nothing in this file runs unless the user opens the Orca Cloud tab
// and signs in there; the catalogue, search and installs from OrcaBits never touch it.
//
// Orca Cloud only lists plugins to a signed-in account, and what it lists is that account's own
// subscriptions and uploads (OrcaSlicer src/slic3r/Utils/OrcaCloudServiceAgent.cpp). Pluginator
// signs in for itself and keeps its own session: OrcaSlicer's stored refresh token is single-use,
// so borrowing it would sign OrcaSlicer out.
//
// Sign-in talks to the same Supabase auth server OrcaSlicer uses (auth.orcaslicer.com):
//   email + password   POST /auth/v1/token?grant_type=password
//   Google, GitHub...  PKCE: the browser goes to /auth/v1/authorize and comes back to a one-shot
//                      listener on http://localhost:41172/callback, the address OrcaSlicer itself
//                      registers, then POST /auth/v1/token?grant_type=pkce
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { readPep723 } from './resolve.js';
import { readWheelMetadata } from './zip.js';

export const CLOUD_URL = 'https://cloud.orcaslicer.com';
const API_URL = 'https://api.orcaslicer.com';
const AUTH_URL = 'https://auth.orcaslicer.com';
// OrcaSlicer's publishable client key (ORCA_DEFAULT_PUB_KEY). It identifies the client and is not a secret.
const PUBLIC_KEY = 'sb_publishable_lvVe_whOi80SU9BPSxM1kA_tbt9AbR_';
const CALLBACK_PORTS = [41172, 41173, 41174];
const CALLBACK_PATH = '/callback';
const OAUTH_PROVIDERS = { google: 'Google', github: 'GitHub', apple: 'Apple', facebook: 'Facebook' };
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const REFRESH_MARGIN_S = 60;
const SESSION_FILE = 'orca-cloud-session.json';
const MAX_API_BYTES = 5 * 1024 * 1024;
const MAX_PLUGIN_BYTES = 100 * 1024 * 1024;
const MAX_CODE_ATTEMPTS = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CloudError extends Error {
  constructor(message, status = 500) {
    super(message);
    this.status = status;
  }
}

const base64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const str = (v) => (typeof v === 'string' ? v : '');
const httpsOnly = (u) => (/^https:\/\//i.test(str(u)) ? u : null);

/** A PKCE verifier and its S256 challenge. */
export function createPkce() {
  const verifier = base64url(crypto.randomBytes(48));
  return { verifier, challenge: base64url(crypto.createHash('sha256').update(verifier).digest()) };
}

function describeUser(user) {
  const meta = user?.user_metadata || {};
  const name = [meta.display_name, meta.nickname, meta.full_name, meta.name, meta.username].map(str).find(Boolean) || '';
  return { id: str(user?.id), email: str(user?.email), name };
}

// One row of /plugins/subscriptions or /plugins/mine, reduced to what the UI shows. Every field is
// untrusted text from the server.
export function describeCloudPlugin(item, owned = false) {
  const uuid = str(item?.uuid) || str(item?.id);
  if (!UUID.test(uuid)) return null;
  const author = [item.creator_display_name, item.creator_username].map(str).find((a) => a && !UUID.test(a)) || '';
  const rawTypes = item.type_label ?? item.type;
  const types = (Array.isArray(rawTypes) ? rawTypes : [rawTypes]).filter((t) => typeof t === 'string' && t);
  const changes = Array.isArray(item.changelog) ? item.changelog.filter((c) => c && typeof c === 'object') : [];
  const latest = changes.sort((a, b) => (Number(b.created_time) || 0) - (Number(a.created_time) || 0))[0];
  return {
    uuid,
    name: str(item.name) || uuid,
    version: str(item.version),
    author,
    types,
    owned,
    image: httpsOnly(item.main_image?.access_url),
    url: str(item.sharing_token) ? `${CLOUD_URL}/p/${encodeURIComponent(item.sharing_token)}` : null,
    changelog: latest ? { version: str(latest.version), text: str(latest.changelog).slice(0, 2000) } : null,
  };
}

const fileStem = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

/**
 * Orca Cloud serves a plugin as bare bytes with no file name. OrcaSlicer tells the two formats
 * apart by the zip magic, so this does too, and names the file after the plugin's own metadata.
 * The start of the plugin's id goes into the name, so a cloud plugin never lands in the folder of
 * a catalogue plugin that happens to share its name.
 * @param {Buffer} data
 * @param {string} uuid the plugin's Orca Cloud id
 * @param {string} [fallbackName] the plugin's name on Orca Cloud
 * @returns {string} a .whl or .py file name
 */
export function packageFileName(data, uuid, fallbackName = '') {
  const tag = fileStem(uuid).slice(0, 8) || 'cloud';
  if (data.length >= 4 && data.readUInt32LE(0) === 0x04034b50) {
    const meta = readWheelMetadata(data);
    // OrcaSlicer reads a wheel's identity from its METADATA, not from these file-name tags.
    return `${fileStem(meta.name) || 'plugin'}_${tag}-${fileStem(meta.version).replace(/_/g, '.') || '0'}-py3-none-any.whl`;
  }
  const meta = readPep723(data.toString('utf8'));
  if (!meta?.name) throw new CloudError('Orca Cloud sent a file that is neither a wheel nor a plugin script.', 502);
  return `${fileStem(fallbackName) || fileStem(meta.name) || 'plugin'}_${tag}.py`;
}

// Reads a response body, giving up once it passes `max` bytes.
async function readCapped(res, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > max) throw new CloudError('Orca Cloud sent more data than expected.', 502);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const CALLBACK_PAGE = (title, text) => `<!doctype html><meta charset="utf-8"><title>Pluginator</title>
<body style="font:16px system-ui,sans-serif;max-width:460px;margin:18vh auto;padding:0 20px;text-align:center">
<h2>${title}</h2><p>${text}</p></body>`;

/**
 * @param {object} o
 * @param {string} o.appDir where Pluginator keeps its own state; the session file goes here
 * @param {typeof fetch} [o.fetchImpl]
 * @param {() => number} [o.now] milliseconds, for tests
 * @param {number[]} [o.callbackPorts] loopback ports to try for the OAuth return, for tests
 */
export function createCloud({ appDir, fetchImpl = fetch, now = Date.now, callbackPorts = CALLBACK_PORTS }) {
  const sessionFile = path.join(appDir, SESSION_FILE);
  let session;           // undefined = not read from disk yet, null = signed out
  let refreshing = null; // the one token refresh in flight
  let pending = null;    // the OAuth sign-in under way: { server, timer, provider, attempts }
  let lastError = null;  // why the last OAuth sign-in failed, shown once

  async function loadSession() {
    if (session !== undefined) return session;
    try {
      const s = JSON.parse(await fs.readFile(sessionFile, 'utf8'));
      session = s?.access_token && s?.refresh_token ? s : null;
    } catch {
      session = null;
    }
    return session;
  }

  async function saveSession(tokens) {
    if (!str(tokens?.access_token) || !str(tokens?.refresh_token)) throw new CloudError('Orca Cloud did not return a session.', 502);
    const expiresAt = Number(tokens.expires_at) || Math.floor(now() / 1000) + (Number(tokens.expires_in) || 3600);
    session = {
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: expiresAt,
      user: tokens.user ? describeUser(tokens.user) : session?.user || describeUser(null),
    };
    await fs.mkdir(appDir, { recursive: true });
    const tmp = `${sessionFile}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
    await fs.rename(tmp, sessionFile);
  }

  async function clearSession() {
    session = null;
    await fs.rm(sessionFile, { force: true });
  }

  async function request(url, { method = 'GET', body, token } = {}) {
    const headers = { apikey: PUBLIC_KEY, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    let res;
    try {
      res = await fetchImpl(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    } catch (err) {
      throw new CloudError(`Could not reach Orca Cloud (${err.name === 'TimeoutError' ? 'timed out' : err.message}).`, 502);
    }
    const text = (await readCapped(res, MAX_API_BYTES)).toString('utf8');
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, ok: res.ok, json };
  }

  const authMessage = (json, fallback) => str(json?.msg) || str(json?.error_description) || str(json?.message) || str(json?.error) || fallback;

  async function tokenGrant(grant, body) {
    const r = await request(`${AUTH_URL}/auth/v1/token?grant_type=${grant}`, { method: 'POST', body });
    if (!r.ok) {
      const err = new CloudError(authMessage(r.json, `Sign-in failed (HTTP ${r.status}).`).slice(0, 300), r.status >= 400 && r.status < 500 ? 401 : 502);
      err.upstream = r.status;
      throw err;
    }
    return r.json;
  }

  function refreshSession() {
    refreshing ||= (async () => {
      try {
        const current = session;
        if (!current) throw new CloudError('Not signed in to Orca Cloud.', 401);
        await saveSession(await tokenGrant('refresh_token', { refresh_token: current.refresh_token }));
      } catch (err) {
        // The auth server rejected the refresh token: the session is over. A network failure, a
        // server error or an unrelated answer such as a proxy's 404 keeps it.
        if (err.upstream === 400 || err.upstream === 401) { await clearSession(); throw new CloudError('Your Orca Cloud sign-in has expired. Sign in again.', 401); }
        if (err.upstream) throw new CloudError('Orca Cloud could not renew the sign-in just now. Try again in a moment.', 502);
        throw err;
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  // A request to the plugin API as the signed-in user; refreshes the token when due or rejected.
  async function authed(pathAndQuery, opts = {}) {
    if (!(await loadSession())) throw new CloudError('Not signed in to Orca Cloud.', 401);
    if (session.expires_at - REFRESH_MARGIN_S <= now() / 1000) await refreshSession();
    let r = await request(`${API_URL}${pathAndQuery}`, { ...opts, token: session.access_token });
    if (r.status === 401) {
      await refreshSession();
      r = await request(`${API_URL}${pathAndQuery}`, { ...opts, token: session.access_token });
    }
    if (!r.ok) throw new CloudError(authMessage(r.json, `Orca Cloud answered HTTP ${r.status}.`), r.status === 401 ? 401 : 502);
    return r.json;
  }

  // ---------------------------------------------------------------- sign-in ----------

  // Each browser sign-in is its own flow, so a late request for an old one cannot end a newer one.
  // `after` is the response still being written by the request that ended the flow, if any.
  function stopFlow(flow, after = null) {
    if (!flow || flow.stopped) return;
    flow.stopped = true;
    clearTimeout(flow.timer);
    if (pending === flow) pending = null;
    // A server still opening its port is closed by startOAuth once the port is open.
    if (!flow.server.listening) return;
    const close = () => { flow.server.close(); flow.server.closeAllConnections?.(); };
    if (after && !after.writableEnded) after.once('close', close);
    else close();
  }

  const stopPending = () => stopFlow(pending);

  function listen(server, ports) {
    return new Promise((resolve, reject) => {
      const tryPort = (i) => {
        if (i >= ports.length) return reject(new CloudError('The sign-in return address is in use (ports 41172-41174). Close OrcaSlicer\'s own sign-in window and try again.', 409));
        server.once('error', () => tryPort(i + 1));
        server.listen(ports[i], '127.0.0.1', () => { server.removeAllListeners('error'); resolve(server.address().port); });
      };
      tryPort(0);
    });
  }

  /**
   * Starts a browser sign-in with an OAuth provider.
   * @param {string} provider google | github | apple | facebook
   * @returns {Promise<{ url: string }>} the page to open; the session appears in status() once the browser returns
   */
  async function startOAuth(provider) {
    if (!Object.hasOwn(OAUTH_PROVIDERS, provider)) throw new CloudError('Unknown sign-in provider.', 400);
    stopPending();
    lastError = null;
    const { verifier, challenge } = createPkce();
    const flow = { provider, attempts: 0, stopped: false, server: null, timer: null };

    // This listener is reachable by any local program and, in some browsers, by any web page, so
    // it trusts nothing: only a code that Orca's server accepts for this flow's verifier ends the
    // flow. Anything else gets a page and is otherwise ignored.
    flow.server = http.createServer(async (req, res) => {
      const page = (status, title, text) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(CALLBACK_PAGE(title, text)); };
      try {
        const host = (req.headers.host || '').split(':')[0];
        const url = new URL(req.url, 'http://localhost');
        if (req.method !== 'GET' || !['localhost', '127.0.0.1'].includes(host) || url.pathname !== CALLBACK_PATH) return page(404, 'Not found', '');
        const code = url.searchParams.get('code');
        if (!code || flow.stopped) return page(400, 'Sign-in not completed', 'Go back to Pluginator and press Cancel to start again.');
        if (++flow.attempts > MAX_CODE_ATTEMPTS) {
          lastError = 'The sign-in was stopped after too many failed attempts.';
          stopFlow(flow, res);
          return page(400, 'Sign-in failed', 'Go back to Pluginator and try again.');
        }
        try {
          const tokens = await tokenGrant('pkce', { auth_code: code, code_verifier: verifier });
          if (flow.stopped) return page(400, 'Sign-in not completed', 'This sign-in was cancelled in Pluginator.');
          await saveSession(tokens);
          lastError = null;
          stopFlow(flow, res);
          page(200, 'Signed in', 'You can close this tab and go back to Pluginator.');
        } catch (err) {
          if (pending === flow) lastError = err.message;
          page(400, 'Sign-in failed', 'Go back to Pluginator and try again.');
        }
      } catch {
        if (!res.headersSent) page(400, 'Bad request', '');
        else res.end();
      }
    });
    flow.server.on('clientError', (err, socket) => socket.destroy());
    pending = flow;
    let port;
    try {
      port = await listen(flow.server, callbackPorts);
    } catch (err) {
      stopFlow(flow);
      throw err;
    }
    // Another sign-in was started, or this one cancelled, while the port was being opened.
    if (flow.stopped || pending !== flow) {
      flow.server.close();
      stopFlow(flow);
      throw new CloudError('That sign-in was replaced by a newer one.', 409);
    }
    flow.timer = setTimeout(() => { if (pending === flow) lastError = 'The sign-in timed out.'; stopFlow(flow); }, LOGIN_TIMEOUT_MS);
    flow.timer.unref?.();

    const q = new URLSearchParams({
      provider,
      redirect_to: `http://localhost:${port}${CALLBACK_PATH}`,
      code_challenge: challenge,
      code_challenge_method: 's256',
    });
    return { url: `${AUTH_URL}/auth/v1/authorize?${q}` };
  }

  /** Signs in with an Orca Cloud e-mail and password. The password is sent to Orca's auth server and not kept. */
  async function signInWithPassword(email, password) {
    if (!str(email).trim() || !str(password)) throw new CloudError('Enter your e-mail and password.', 400);
    stopPending();
    lastError = null;
    await saveSession(await tokenGrant('password', { email: email.trim(), password }));
    return status();
  }

  async function signOut() {
    stopPending();
    lastError = null;
    const s = await loadSession();
    if (!s) return;
    // Best effort: the local session is removed whether or not the server hears about it.
    // scope=local ends this session only; the default would sign OrcaSlicer out as well.
    await request(`${AUTH_URL}/auth/v1/logout?scope=local`, { method: 'POST', body: { refresh_token: s.refresh_token }, token: s.access_token }).catch(() => {});
    await clearSession();
  }

  async function status() {
    const s = await loadSession();
    const error = lastError;
    if (!pending) lastError = null;
    return {
      signedIn: !!s,
      user: s ? { name: s.user?.name || '', email: s.user?.email || '' } : null,
      pending: pending ? pending.provider : null,
      error,
    };
  }

  // ---------------------------------------------------------------- plugins ----------

  /** The account's subscribed plugins, then the ones it uploaded itself. */
  async function listPlugins() {
    const byId = new Map();
    const add = (rows, owned) => {
      for (const row of Array.isArray(rows) ? rows : []) {
        const p = describeCloudPlugin(row, owned);
        if (p && !byId.has(p.uuid)) byId.set(p.uuid, p);
      }
    };
    add((await authed('/api/v1/plugins/subscriptions?include=changelog'))?.data, false);
    for (let offset = 0, page = 0; page < 20; page++, offset += 100) {
      const rows = (await authed(`/api/v1/plugins/mine?limit=100&offset=${offset}&include=changelog`))?.data;
      add(rows, true);
      if (!Array.isArray(rows) || rows.length < 100) break;
    }
    return [...byId.values()];
  }

  /**
   * Downloads the build of a plugin for this computer.
   * @param {string} uuid
   * @param {string} [name] the plugin's name, used for a .py file name
   * @returns {Promise<{ fileName: string, data: Buffer }>}
   */
  async function downloadPlugin(uuid, name = '') {
    if (!UUID.test(str(uuid))) throw new CloudError('Invalid plugin id.', 400);
    const os = { win32: 'win', darwin: 'macosx', linux: 'linux' }[process.platform];
    const arch = { x64: 'x86_64', arm64: 'arm64', ia32: 'i386' }[process.arch];
    const query = os ? `?os=${os}${arch ? `&arch=${arch}` : ''}` : '';
    const r = await authed(`/api/v1/plugins/download${query}`, { method: 'POST', body: { data: [{ plugin_id: uuid }] } });

    if (Array.isArray(r?.unauthorised) && r.unauthorised.includes(uuid)) throw new CloudError('Your account is not allowed to download this plugin.', 403);
    const missing = Array.isArray(r?.not_found) && r.not_found.find((n) => n?.id === uuid);
    if (missing) {
      throw new CloudError(missing.reason === 'requested os not found'
        ? `Orca Cloud has no build of this plugin for ${process.platform}/${process.arch}.`
        : `Orca Cloud could not provide this plugin${str(missing.reason) ? `: ${missing.reason}` : ''}.`, 404);
    }
    const link = httpsOnly((Array.isArray(r?.data) ? r.data : []).find((d) => d?.plugin_id === uuid)?.download_link);
    if (!link) throw new CloudError('Orca Cloud returned no download link for this plugin.', 502);

    // The link is pre-signed: no key and no token go with it. Redirects are followed by hand so
    // that every hop is checked to be https.
    let res;
    let target = link;
    const signal = AbortSignal.timeout(180000);
    try {
      for (let hop = 0; ; hop++) {
        res = await fetchImpl(target, { redirect: 'manual', signal });
        if (res.status < 300 || res.status >= 400) break;
        const next = httpsOnly(new URL(res.headers.get('location') || '', target).href);
        if (!next || hop >= 4) throw new Error('unexpected redirect');
        target = next;
      }
    } catch (err) {
      throw new CloudError(`Download failed: ${err.message}`, 502);
    }
    if (!res.ok) throw new CloudError(`Download failed with HTTP ${res.status}.`, 502);
    const data = await readCapped(res, MAX_PLUGIN_BYTES);
    if (!data.length) throw new CloudError('Orca Cloud sent an empty file.', 502);
    return { fileName: packageFileName(data, uuid, name), data };
  }

  return { status, startOAuth, signInWithPassword, signOut, listPlugins, downloadPlugin, stopPending };
}
