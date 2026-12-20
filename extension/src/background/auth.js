// Real-Debrid sign-in: OAuth device flow, private API tokens, token refresh,
// cached user. See docs/ARCHITECTURE.md › auth.js.
//
// MV3 notes: the worker may be killed at any time. A pending login is fully
// described by chrome.storage.session[KEYS.login]; the poll loop is only an
// in-memory convenience that RDS.ALARM.login (every 30 s) restarts through
// resumeLogin(). Tokens are never logged.
import '../shared/protocol.js';
import { rdFetch, RdError, errorFromResponse, readBody, clock } from './net.js';

const RDS = globalThis.RDS;
const { KEYS, ERR, ALARM } = RDS;

const CLIENT_ID = RDS.OPEN_SOURCE_CLIENT_ID;
const DEVICE_GRANT = 'http://oauth.net/grant_type/device/1.0';
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const FORM_HEADERS = Object.freeze({ 'Content-Type': 'application/x-www-form-urlencoded' });
const RD_URL = /^https:\/\/([a-z0-9-]+\.)*real-debrid\.com(\/|$)/i;

const listeners = new Set();
let refreshing = null; // shared in-flight refresh promise
let starting = null; // shared in-flight startLogin promise
// Poll loop (one per worker): `loopActive` while running, `kick` asks it to
// re-read storage before deciding to stop, `wake` interrupts its sleep.
let loopActive = false;
let kick = false;
let wake = null;

// ---- small helpers ---------------------------------------------------------

async function getLocal(key) {
  return (await chrome.storage.local.get(key))[key];
}

async function readLogin() {
  const v = (await chrome.storage.session.get(KEYS.login))[KEYS.login];
  return v && typeof v === 'object' ? v : null;
}

function isPending(login) {
  return login?.status === 'pending' && typeof login.device_code === 'string';
}

function isAuth(a) {
  return !!a && typeof a === 'object' && (a.kind === 'oauth' || a.kind === 'token') && typeof a.access_token === 'string' && !!a.access_token;
}

function form(fields) {
  return new URLSearchParams(fields).toString();
}

function expiresAt(seconds) {
  const s = Number(seconds);
  return clock.now() + (s > 0 ? s : 3600) * 1000;
}

function isTransient(status) {
  return status === 429 || status >= 500;
}

async function discard(res) {
  try {
    await res.body?.cancel();
  } catch {
    // ignore
  }
}

function emit(auth) {
  for (const cb of [...listeners]) {
    try {
      const r = cb(auth);
      if (r && typeof r.catch === 'function') r.catch((e) => console.warn('[rds] onAuthChanged listener failed:', e?.message));
    } catch (e) {
      console.warn('[rds] onAuthChanged listener failed:', e?.message);
    }
  }
}

/** Remove auth + user only if the stored auth is still `auth` (not a newer login). */
async function clearAuthIf(auth) {
  const cur = await getAuth();
  if (!cur || (auth && cur.access_token !== auth.access_token)) return false;
  await chrome.storage.local.remove([KEYS.auth, KEYS.user]);
  return true;
}

async function rejectAuth(auth, status) {
  if (await clearAuthIf(auth)) emit(null);
  return new RdError(ERR.BAD_TOKEN, undefined, { status });
}

async function getSettings() {
  try {
    return { ...RDS.DEFAULT_SETTINGS, ...((await getLocal(KEYS.settings)) || {}) };
  } catch {
    return { ...RDS.DEFAULT_SETTINGS };
  }
}

function toUser(json) {
  if (!json || typeof json !== 'object' || typeof json.username !== 'string') {
    throw new RdError(ERR.RD_ERROR, 'Real-Debrid returned an unexpected user response.');
  }
  return {
    username: json.username,
    type: json.type === 'premium' ? 'premium' : 'free',
    premium: Number(json.premium) > 0 ? Number(json.premium) : 0,
    expiration: typeof json.expiration === 'string' ? json.expiration : '',
    fetched_at: clock.now(),
  };
}

function fetchUserWith(token) {
  return rdFetch('/rest/1.0/user', { headers: { Authorization: `Bearer ${token}` } });
}

// ---- public: auth state ------------------------------------------------------

/** @returns {Promise<Auth|null>} */
export async function getAuth() {
  const a = await getLocal(KEYS.auth);
  return isAuth(a) ? a : null;
}

/**
 * Subscribe to auth changes: cb(auth) after login / setPrivateToken, cb(null)
 * after logout or when a token is rejected for good. Returns an unsubscribe fn.
 */
export function onAuthChanged(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/**
 * A usable access token, refreshing an OAuth token that expires within 5 min.
 * @param {{forceRefresh?: boolean, staleToken?: string}} [opts]
 *   forceRefresh: the server rejected the current token.
 *   staleToken (optional extension): the token that was rejected; if another
 *   caller already replaced it, the newer token is returned without refreshing.
 * @throws RdError NO_AUTH (never signed in) / BAD_TOKEN (rejected, auth cleared) /
 *   NETWORK, RATE_LIMITED, RD_ERROR (refresh failed transiently, auth kept)
 */
export async function getAccessToken({ forceRefresh = false, staleToken } = {}) {
  const auth = await getAuth();
  if (!auth) throw new RdError(ERR.NO_AUTH);
  const alreadyReplaced = forceRefresh && staleToken && staleToken !== auth.access_token;
  if (auth.kind === 'token') {
    if (forceRefresh && !alreadyReplaced) throw await rejectAuth(auth, 401);
    return auth.access_token;
  }
  const fresh = Number(auth.expires_at) - REFRESH_MARGIN_MS > clock.now();
  if ((!forceRefresh || alreadyReplaced) && fresh) return auth.access_token;
  refreshing ??= doRefresh().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

async function doRefresh() {
  const auth = await getAuth();
  if (!auth) throw new RdError(ERR.NO_AUTH);
  if (auth.kind !== 'oauth' || !auth.refresh_token || !auth.client_id || !auth.client_secret) {
    throw await rejectAuth(auth, 0);
  }
  const res = await rdFetch('/oauth/v2/token', {
    method: 'POST',
    headers: FORM_HEADERS,
    body: form({
      client_id: auth.client_id,
      client_secret: auth.client_secret,
      code: auth.refresh_token,
      grant_type: DEVICE_GRANT,
    }),
  });
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    await discard(res);
    throw await rejectAuth(auth, res.status);
  }
  if (!res.ok) throw await errorFromResponse(res);
  const { json } = await readBody(res);
  if (!json || typeof json.access_token !== 'string' || !json.access_token) {
    throw new RdError(ERR.RD_ERROR, 'Real-Debrid returned an unexpected token response.', { status: res.status });
  }
  // Do not resurrect a session that was logged out (or replaced) meanwhile.
  const cur = await getAuth();
  if (!cur) throw new RdError(ERR.NO_AUTH);
  if (cur.access_token !== auth.access_token) return cur.access_token;
  const next = {
    ...auth,
    access_token: json.access_token,
    refresh_token: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : auth.refresh_token,
    expires_at: expiresAt(json.expires_in),
  };
  await chrome.storage.local.set({ [KEYS.auth]: next });
  return next.access_token;
}

/** GET /user → stores RDS.KEYS.user → User. */
export async function refreshUser() {
  let token = await getAccessToken();
  let res = await fetchUserWith(token);
  if (res.status === 401) {
    await discard(res);
    token = await getAccessToken({ forceRefresh: true, staleToken: token });
    res = await fetchUserWith(token);
  }
  if (!res.ok) throw await errorFromResponse(res);
  const user = toUser((await readBody(res)).json);
  if (await getAuth()) await chrome.storage.local.set({ [KEYS.user]: user });
  return user;
}

/** Validate a private API token with GET /user and store it. → User */
export async function setPrivateToken(token) {
  const t = typeof token === 'string' ? token.trim() : '';
  if (!t) throw new RdError(ERR.BAD_TOKEN, 'Paste your Real-Debrid API token first.');
  const res = await fetchUserWith(t);
  if (!res.ok) {
    const err = await errorFromResponse(res);
    if (err.code === ERR.BAD_TOKEN) err.message = 'Real-Debrid rejected this token.';
    throw err;
  }
  const user = toUser((await readBody(res)).json);
  const auth = { kind: 'token', access_token: t };
  await chrome.storage.local.set({ [KEYS.auth]: auth, [KEYS.user]: user });
  if (await readLogin()) await cancelLogin();
  emit(auth);
  return user;
}

/** Clear auth and user. OAuth tokens are also revoked on RD (best effort). */
export async function logout() {
  const auth = await getAuth();
  if (await readLogin()) await cancelLogin();
  await chrome.storage.local.remove([KEYS.auth, KEYS.user]);
  emit(null);
  if (auth?.kind === 'oauth') {
    try {
      const res = await rdFetch(
        '/rest/1.0/disable_access_token',
        { headers: { Authorization: `Bearer ${auth.access_token}` } },
        { timeoutMs: 5000 },
      );
      await discard(res);
    } catch {
      // best effort
    }
  }
}

// ---- public: device flow -----------------------------------------------------

/**
 * Start (or re-show) the device flow. A non-expired pending login is reused:
 * its approval tab is focused, or reopened if it was closed.
 * @returns {Promise<LoginState>}
 */
export function startLogin() {
  starting ??= doStartLogin().finally(() => {
    starting = null;
  });
  return starting;
}

async function doStartLogin() {
  const cur = await readLogin();
  if (isPending(cur) && clock.now() < cur.expires_at) {
    const tabId = await showApprovalTab(cur);
    let login = cur;
    if (tabId !== null && tabId !== cur.tabId) {
      login = { ...cur, tabId };
      const now = await readLogin();
      if (now?.device_code === cur.device_code) await chrome.storage.session.set({ [KEYS.login]: { ...now, tabId } });
    }
    await ensureAlarm();
    ensureLoop(false);
    return withoutSecrets(login);
  }

  const res = await rdFetch(`/oauth/v2/device/code?client_id=${CLIENT_ID}&new_credentials=yes`);
  if (!res.ok) throw await errorFromResponse(res);
  const { json } = await readBody(res);
  if (!json || typeof json.device_code !== 'string' || typeof json.user_code !== 'string') {
    throw new RdError(ERR.RD_ERROR, 'Real-Debrid returned an unexpected device code response.', { status: res.status });
  }
  const interval = Number(json.interval) >= 1 ? Math.min(Number(json.interval), 60) : 5;
  const expiresIn = Number(json.expires_in) > 0 ? Number(json.expires_in) : 900;
  const login = {
    status: 'pending',
    user_code: json.user_code,
    verification_url: json.verification_url || 'https://real-debrid.com/device',
    direct_verification_url: json.direct_verification_url || json.verification_url || 'https://real-debrid.com/device',
    device_code: json.device_code,
    interval,
    expires_at: clock.now() + expiresIn * 1000,
  };
  const tabId = await openTab(login.direct_verification_url);
  if (tabId !== null) login.tabId = tabId;
  await chrome.storage.session.set({ [KEYS.login]: login });
  await chrome.alarms.create(ALARM.login, { periodInMinutes: 0.5 });
  ensureLoop(true);
  return login;
}

/** Abandon a pending (or failed) login. */
export async function cancelLogin() {
  await chrome.storage.session.remove(KEYS.login);
  await clearAlarm();
  if (loopActive) {
    kick = true;
    wake?.();
  }
}

/**
 * Pick a pending login back up (worker start, RDS.ALARM.login). Safe to call
 * any number of times: at most one poll loop runs.
 * @returns {Promise<LoginState|null>}
 */
export async function resumeLogin() {
  const login = await readLogin();
  if (!isPending(login)) {
    await clearAlarm();
    return login;
  }
  if (clock.now() >= login.expires_at) return expireLogin(login);
  await ensureAlarm();
  ensureLoop(false);
  return withoutSecrets(login);
}

/** chrome.alarms.onAlarm handler for RDS.ALARM.login (ignores other alarms). */
export async function handleAlarm(alarm) {
  if (alarm?.name === ALARM.login) await resumeLogin();
}

function withoutSecrets(login) {
  const { client_id, client_secret, ...rest } = login;
  return rest;
}

async function ensureAlarm() {
  try {
    if (!(await chrome.alarms.get(ALARM.login))) await chrome.alarms.create(ALARM.login, { periodInMinutes: 0.5 });
  } catch {
    // alarms are a safety net; the in-memory loop still runs
  }
}

async function clearAlarm() {
  try {
    await chrome.alarms.clear(ALARM.login);
  } catch {
    // ignore
  }
}

async function openTab(url) {
  try {
    const tab = await chrome.tabs.create({ url, active: true });
    return tab?.id ?? null;
  } catch {
    return null;
  }
}

async function showApprovalTab(login) {
  if (login.tabId != null) {
    try {
      const tab = await chrome.tabs.get(login.tabId);
      await chrome.tabs.update(tab.id, { active: true });
      try {
        if (tab.windowId != null) await chrome.windows?.update(tab.windowId, { focused: true });
      } catch {
        // focusing the window is cosmetic
      }
      return tab.id;
    } catch {
      // tab was closed: open a new one
    }
  }
  return openTab(login.direct_verification_url || login.verification_url);
}

async function closeApprovalTab(tabId) {
  if (tabId == null || !(await getSettings()).closeAuthTab) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    // Only close it if it still shows Real-Debrid (the user may have navigated away).
    if (!RD_URL.test(tab.url || tab.pendingUrl || '')) return;
    await chrome.tabs.remove(tabId);
  } catch {
    // already closed
  }
}

async function failLogin(login, error) {
  const { client_id, client_secret, ...rest } = login;
  const state = { ...rest, status: 'error', error };
  const cur = await readLogin();
  if (cur && cur.device_code === login.device_code) await chrome.storage.session.set({ [KEYS.login]: state });
  await clearAlarm();
  return state;
}

function expireLogin(login) {
  return failLogin(login, 'The sign-in code expired. Start again to get a new code.');
}

// ---- poll loop -----------------------------------------------------------------

function ensureLoop(kickIt) {
  if (loopActive) {
    if (kickIt) {
      kick = true;
      wake?.();
    }
    return;
  }
  loopActive = true;
  kick = false;
  runLoop()
    .catch((e) => console.warn('[rds] login poll loop stopped:', e?.message))
    .finally(() => {
      loopActive = false;
      wake = null;
      // State changed while the loop was deciding to stop: look again.
      if (kick) {
        kick = false;
        ensureLoop(false);
      }
    });
}

function loopSleep(ms) {
  if (kick) return Promise.resolve('kick');
  return new Promise((resolve) => {
    const t = clock.setTimeout(() => {
      wake = null;
      resolve('timer');
    }, ms);
    wake = () => {
      clock.clearTimeout(t);
      wake = null;
      resolve('kick');
    };
  });
}

async function runLoop() {
  for (;;) {
    kick = false;
    const login = await readLogin();
    if (!isPending(login)) return;
    const remaining = login.expires_at - clock.now();
    if (remaining <= 0) {
      await expireLogin(login);
      return;
    }
    if ((await loopSleep(Math.min(login.interval * 1000, remaining))) === 'kick') continue;
    const cur = await readLogin();
    if (!isPending(cur)) return;
    if (cur.device_code !== login.device_code) continue;
    if (clock.now() >= cur.expires_at) {
      await expireLogin(cur);
      return;
    }
    if (await pollOnce(cur)) return;
  }
}

/** One poll. Returns true when the flow ended (success or permanent failure). */
async function pollOnce(login) {
  let creds = login.client_id && login.client_secret ? { client_id: login.client_id, client_secret: login.client_secret } : null;

  if (!creds) {
    let res;
    try {
      res = await rdFetch(`/oauth/v2/device/credentials?client_id=${CLIENT_ID}&code=${encodeURIComponent(login.device_code)}`);
    } catch {
      return false; // network: keep polling
    }
    if (res.status === 403 || isTransient(res.status)) {
      await discard(res); // 403 = not approved yet
      return false;
    }
    if (!res.ok) {
      const err = await errorFromResponse(res);
      await failLogin(login, `Real-Debrid refused the sign-in. ${err.message}`);
      return true;
    }
    const { json } = await readBody(res);
    if (!json || typeof json.client_id !== 'string' || typeof json.client_secret !== 'string') return false;
    creds = { client_id: json.client_id, client_secret: json.client_secret };
    // Keep the credentials so a failed token exchange can be retried next tick
    // (session storage is trusted-contexts only).
    const cur = await readLogin();
    if (!isPending(cur) || cur.device_code !== login.device_code) return false;
    await chrome.storage.session.set({ [KEYS.login]: { ...cur, ...creds } });
  }

  let res;
  try {
    res = await rdFetch('/oauth/v2/token', {
      method: 'POST',
      headers: FORM_HEADERS,
      body: form({ ...creds, code: login.device_code, grant_type: DEVICE_GRANT }),
    });
  } catch {
    return false;
  }
  if (isTransient(res.status)) {
    await discard(res);
    return false;
  }
  if (!res.ok) {
    const err = await errorFromResponse(res);
    await failLogin(login, `Real-Debrid refused the sign-in. ${err.message}`);
    return true;
  }
  const { json } = await readBody(res);
  if (!json || typeof json.access_token !== 'string' || !json.access_token) {
    await failLogin(login, 'Real-Debrid returned an unexpected token response.');
    return true;
  }
  const cur = await readLogin();
  if (!isPending(cur) || cur.device_code !== login.device_code) return false; // cancelled meanwhile

  const auth = {
    kind: 'oauth',
    access_token: json.access_token,
    refresh_token: json.refresh_token,
    client_id: creds.client_id,
    client_secret: creds.client_secret,
    expires_at: expiresAt(json.expires_in),
  };
  await chrome.storage.local.set({ [KEYS.auth]: auth });
  try {
    await refreshUser();
  } catch (e) {
    console.warn('[rds] could not load the Real-Debrid user:', e?.code || e?.message);
  }
  await chrome.storage.session.remove(KEYS.login);
  await clearAlarm();
  await closeApprovalTab(cur.tabId);
  emit(auth);
  return true;
}

/** Test only: drop in-memory state (listeners, loop, shared promises). */
export function __resetForTests() {
  listeners.clear();
  refreshing = null;
  starting = null;
  loopActive = false;
  kick = false;
  wake = null;
}
