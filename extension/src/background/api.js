// Real-Debrid REST client: bearer auth, one refresh+replay on 401, backoff on
// 429 / error_code 5|34, error mapping. See docs/ARCHITECTURE.md › api.js.
//
// Every method takes an optional trailing options object:
//   { onRetry(waitMs) }  called before each rate-limit wait (e.g. to show
//                        "Rate limited, retrying…").
import '../shared/protocol.js';
import { rdFetch, RdError, errorFromResponse, readBody, clock } from './net.js';
import { getAccessToken } from './auth.js';

export { RdError };

const { ERR } = globalThis.RDS;

const REST = '/rest/1.0';
const MAX_RATE_RETRIES = 3;
const MAX_WAIT_MS = 30000; // a worker idles out after ~30 s; never sleep longer
const FORM_HEADERS = Object.freeze({ 'Content-Type': 'application/x-www-form-urlencoded' });

/**
 * Retry-After header → milliseconds (null when absent/invalid).
 * Accepts delta-seconds or an HTTP date.
 */
export function parseRetryAfter(value, now = clock.now()) {
  if (value == null) return null;
  const v = String(value).trim();
  if (!v) return null;
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.max(0, t - now);
}

/**
 * @param {string} method
 * @param {string} path      relative to /rest/1.0
 * @param {{form?: object, onRetry?: (waitMs:number)=>void}} [opts]
 * @returns {Promise<any>}   parsed JSON, or null for 202/204/empty bodies
 */
async function request(method, path, { form, onRetry } = {}) {
  let token = await getAccessToken();
  let replayed = false;
  let retries = 0;
  for (;;) {
    const init = { method, headers: { Authorization: `Bearer ${token}` } };
    if (form) {
      Object.assign(init.headers, FORM_HEADERS);
      init.body = new URLSearchParams(form).toString();
    }
    const res = await rdFetch(REST + path, init);
    if (res.status === 204 || res.status === 202) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const body = await readBody(res);
    if (res.ok) {
      if (!body.text) return null;
      if (body.json === null) throw new RdError(ERR.RD_ERROR, 'Real-Debrid returned an unreadable response.', { status: res.status });
      return body.json;
    }
    const err = await errorFromResponse(res, body);
    if (res.status === 401 && !replayed) {
      replayed = true;
      token = await getAccessToken({ forceRefresh: true, staleToken: token });
      continue;
    }
    if (err.code === ERR.RATE_LIMITED && retries < MAX_RATE_RETRIES) {
      const hinted = parseRetryAfter(res.headers.get('Retry-After'));
      const waitMs = Math.min(hinted ?? 1000 * 2 ** retries, MAX_WAIT_MS);
      retries++;
      try {
        onRetry?.(waitMs);
      } catch {
        // UI callback problems must not break the request
      }
      await clock.sleep(waitMs);
      continue;
    }
    throw err;
  }
}

function pickOpts(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

const enc = (id) => encodeURIComponent(String(id));

export const api = {
  /** GET /user → raw RD user object. */
  user(opts) {
    return request('GET', '/user', pickOpts(opts));
  },

  /** POST /torrents/addMagnet → { id, uri } */
  async addMagnet(magnet, opts) {
    const r = await request('POST', '/torrents/addMagnet', { ...pickOpts(opts), form: { magnet } });
    if (!r || r.id == null) throw new RdError(ERR.RD_ERROR, 'Real-Debrid did not return a torrent id.');
    return { ...r, id: String(r.id) };
  },

  /** GET /torrents/info/{id} */
  info(id, opts) {
    return request('GET', `/torrents/info/${enc(id)}`, pickOpts(opts));
  },

  /** POST /torrents/selectFiles/{id} files=all|"1,2,3"|[1,2,3] → null */
  selectFiles(id, files = 'all', opts) {
    if (files && typeof files === 'object' && !Array.isArray(files)) [files, opts] = ['all', files];
    const list = Array.isArray(files) ? files.join(',') : String(files || 'all');
    return request('POST', `/torrents/selectFiles/${enc(id)}`, { ...pickOpts(opts), form: { files: list } });
  },

  /** DELETE /torrents/delete/{id} → null. Already gone (404) counts as success. */
  async remove(id, opts) {
    try {
      return await request('DELETE', `/torrents/delete/${enc(id)}`, pickOpts(opts));
    } catch (e) {
      if (e instanceof RdError && (e.status === 404 || e.rdCode === 7)) return null;
      throw e;
    }
  },

  /** POST /unrestrict/link → { download, filename, filesize, ... } */
  async unrestrict(link, opts) {
    const r = await request('POST', '/unrestrict/link', { ...pickOpts(opts), form: { link } });
    if (!r || typeof r.download !== 'string') throw new RdError(ERR.RD_ERROR, 'Real-Debrid did not return a download link.');
    return r;
  },
};
