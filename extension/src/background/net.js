// Low-level Real-Debrid transport: host fallback, per-attempt timeouts, error
// parsing. Also home of RdError (re-exported by api.js) so auth.js and api.js
// can share it without an import cycle. See docs/ARCHITECTURE.md › net.js.
import '../shared/protocol.js';

const RDS = globalThis.RDS;
const { ERR, KEYS } = RDS;

export const HOSTS = Object.freeze(['https://api.real-debrid.com', 'https://app.real-debrid.com']);
export const DEFAULT_TIMEOUT_MS = 15000;

/**
 * Time source for every background timer in net/auth/api. Tests replace the
 * members (see tests/helpers/fake-chrome.js › installFakeClock); production
 * code must call through the object (clock.now()), never cache the functions.
 */
export const clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  sleep: (ms) => new Promise((resolve) => clock.setTimeout(resolve, ms)),
};

const DEFAULT_MESSAGES = Object.freeze({
  [ERR.NO_AUTH]: 'Not connected to Real-Debrid.',
  [ERR.BAD_TOKEN]: 'Your Real-Debrid session expired. Sign in again.',
  [ERR.INVALID_MAGNET]: 'This is not a valid magnet link.',
  [ERR.DEAD_MAGNET]: 'Real-Debrid could not process this magnet.',
  [ERR.RATE_LIMITED]: 'Real-Debrid is rate limiting requests. Try again in a moment.',
  [ERR.NOT_PREMIUM]: 'This needs a Real-Debrid premium account.',
  [ERR.ACTIVE_LIMIT]: 'Too many active downloads on Real-Debrid.',
  [ERR.INFRINGING]: 'Real-Debrid refused this torrent (infringing file).',
  [ERR.NETWORK]: 'Could not reach Real-Debrid.',
  [ERR.RD_ERROR]: 'Real-Debrid returned an error.',
  [ERR.DOWNLOAD_FAILED]: 'The download could not be started.',
});

/** Real-Debrid error_code → readable text (from the RD API docs). */
export const RD_CODE_MESSAGES = Object.freeze({
  [-1]: 'Real-Debrid internal error',
  1: 'Missing parameter',
  2: 'Bad parameter value',
  3: 'Unknown method',
  4: 'Method not allowed',
  5: 'Slow down',
  6: 'Resource unreachable',
  7: 'Resource not found',
  8: 'Bad token',
  9: 'Permission denied',
  10: 'Two-factor authentication needed',
  11: 'Two-factor authentication pending',
  12: 'Invalid login',
  13: 'Invalid password',
  14: 'Account locked',
  15: 'Account not activated',
  16: 'Unsupported hoster',
  17: 'Hoster in maintenance',
  18: 'Hoster limit reached',
  19: 'Hoster temporarily unavailable',
  20: 'Hoster not available for free users',
  21: 'Too many active downloads',
  22: 'IP address not allowed',
  23: 'Traffic exhausted',
  24: 'File unavailable',
  25: 'Service unavailable',
  26: 'Upload too big',
  27: 'Upload error',
  28: 'File not allowed',
  29: 'Torrent too big',
  30: 'Torrent file invalid',
  31: 'Action already done',
  32: 'Image resolution error',
  33: 'Torrent already active',
  34: 'Too many requests',
  35: 'Infringing file',
  36: 'Fair usage limit reached',
  37: 'Endpoint disabled',
});

/**
 * Error thrown by every background RD call.
 *   new RdError(code, message?, { status, rdCode, cause })
 *   new RdError({ code, message, status, rdCode, cause })
 * `code` is an RDS.ERR value; `status` the HTTP status (0 when none);
 * `rdCode` RD's error_code (null when none).
 */
export class RdError extends Error {
  constructor(code, message, { status = 0, rdCode = null, cause } = {}) {
    if (code && typeof code === 'object') ({ code, message, status = 0, rdCode = null, cause } = code);
    code = code || ERR.RD_ERROR;
    super(message || DEFAULT_MESSAGES[code] || DEFAULT_MESSAGES[ERR.RD_ERROR], cause ? { cause } : undefined);
    this.name = 'RdError';
    this.code = code;
    this.status = status;
    this.rdCode = rdCode;
  }

  toJSON() {
    return { code: this.code, message: this.message };
  }
}

/** Read a response body without ever throwing: { text, json } (json null unless valid JSON). */
export async function readBody(res) {
  let text = '';
  try {
    text = await res.text();
  } catch {
    text = '';
  }
  if (!text) return { text: '', json: null };
  try {
    return { text, json: JSON.parse(text) };
  } catch {
    return { text, json: null };
  }
}

function toRdCode(v) {
  if (Number.isInteger(v)) return v;
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return Number(v);
  return null;
}

/** Map HTTP status + RD error_code to an RDS.ERR code. */
export function classify(status, rdCode) {
  if (rdCode === 8) return ERR.BAD_TOKEN;
  if (rdCode === 5 || rdCode === 34) return ERR.RATE_LIMITED;
  if (rdCode === 21) return ERR.ACTIVE_LIMIT;
  if (rdCode === 35) return ERR.INFRINGING;
  if (rdCode === 9 || rdCode === 14 || rdCode === 20) return ERR.NOT_PREMIUM;
  if (status === 401) return ERR.BAD_TOKEN;
  if (status === 429) return ERR.RATE_LIMITED;
  // A bare 403 means "premium needed"; a 403 carrying another documented
  // error_code (22 IP not allowed, 23 traffic exhausted, …) is reported as is.
  if (status === 403 && rdCode === null) return ERR.NOT_PREMIUM;
  return ERR.RD_ERROR;
}

function humanize(s) {
  const t = s.replace(/_/g, ' ').trim();
  return t ? t[0].toUpperCase() + t.slice(1) : '';
}

/**
 * Build an RdError from a non-2xx response. Tolerates HTML/empty bodies.
 * Pass `body` if it was already read with readBody().
 */
export async function errorFromResponse(res, body) {
  const { json } = body || (await readBody(res));
  const obj = json && typeof json === 'object' ? json : {};
  const rdCode = toRdCode(obj.error_code);
  const rdText = typeof obj.error === 'string' ? obj.error : '';
  const code = classify(res.status, rdCode);
  let message;
  if (code === ERR.RD_ERROR) {
    const detail = RD_CODE_MESSAGES[rdCode] || humanize(rdText) || `HTTP ${res.status}`;
    message = `Real-Debrid error: ${detail}.`;
  } else {
    message = DEFAULT_MESSAGES[code];
  }
  return new RdError(code, message, { status: res.status, rdCode });
}

// ---- host selection ------------------------------------------------------

let hostIndex = null; // in-memory copy of storage.session[KEYS.host]

async function preferredHost() {
  if (hostIndex !== null) return hostIndex;
  let i = 0;
  try {
    const v = (await chrome.storage.session.get(KEYS.host))[KEYS.host];
    if (Number.isInteger(v) && v >= 0 && v < HOSTS.length) i = v;
  } catch {
    // storage unavailable: start with the primary host
  }
  hostIndex ??= i;
  return hostIndex;
}

async function rememberHost(i) {
  if (hostIndex === i) return;
  hostIndex = i;
  try {
    await chrome.storage.session.set({ [KEYS.host]: i });
  } catch {
    // memory copy still works for this worker's lifetime
  }
}

/** Origin currently tried first (for diagnostics/tests). */
export async function currentHost() {
  return HOSTS[await preferredHost()];
}

async function attempt(url, init, timeoutMs) {
  const outer = init.signal;
  if (outer?.aborted) return { cancelled: true, error: outer.reason };
  const ctrl = new AbortController();
  let timedOut = false;
  const onOuterAbort = () => ctrl.abort(outer.reason);
  outer?.addEventListener('abort', onOuterAbort, { once: true });
  const timer = clock.setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  try {
    const response = await globalThis.fetch(url, { cache: 'no-store', ...init, signal: ctrl.signal });
    return { response };
  } catch (error) {
    return { error, timedOut, cancelled: !timedOut && !!outer?.aborted };
  } finally {
    clock.clearTimeout(timer);
    outer?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * fetch() against Real-Debrid with host fallback.
 * @param {string} path  '/rest/1.0/…' or '/oauth/v2/…' (query string allowed)
 * @param {RequestInit} [init]
 * @param {{timeoutMs?: number}} [opts]  per attempt; covers the time to response headers
 * @returns {Promise<Response>} any HTTP status; throws RdError NETWORK when no host answered
 */
export async function rdFetch(path, init = {}, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (typeof path !== 'string' || !/^\/(rest\/1\.0|oauth\/v2)\//.test(path)) {
    throw new TypeError(`rdFetch: unexpected path ${String(path).slice(0, 40)}`);
  }
  const method = String(init.method || 'GET').toUpperCase();
  const replayable = method === 'GET' || method === 'HEAD';
  const start = await preferredHost();
  let last = null;
  for (let k = 0; k < HOSTS.length; k++) {
    const i = (start + k) % HOSTS.length;
    const r = await attempt(HOSTS[i] + path, init, timeoutMs);
    if (r.response) {
      await rememberHost(i);
      return r.response;
    }
    last = r;
    if (r.cancelled) throw new RdError(ERR.NETWORK, 'Request cancelled.', { cause: r.error });
    // A timed-out POST/DELETE may have reached RD; replaying it elsewhere
    // could add the same magnet twice.
    if (r.timedOut && !replayable) break;
  }
  throw new RdError(ERR.NETWORK, last?.timedOut ? 'Real-Debrid did not answer in time.' : DEFAULT_MESSAGES[ERR.NETWORK], {
    cause: last?.error,
  });
}

/** Test only: forget the in-memory host choice (simulates a worker restart). */
export function __resetForTests() {
  hostIndex = null;
}
