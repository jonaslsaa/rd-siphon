import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeChrome, installFakeFetch, installFakeClock, routes } from './helpers/fake-chrome.js';
import * as net from '../extension/src/background/net.js';
import * as auth from '../extension/src/background/auth.js';
import { api, RdError, parseRetryAfter } from '../extension/src/background/api.js';

const { KEYS, ERR } = globalThis.RDS;

let chromeH;
let fetchH;
let clk;
let sleeps;

beforeEach(async () => {
  chromeH = installFakeChrome();
  clk = installFakeClock(net.clock);
  sleeps = [];
  // Backoff waits resolve at once but are recorded (and advance the clock).
  net.clock.sleep = async (ms) => {
    sleeps.push(ms);
    clk.set(clk.now() + ms);
  };
  net.__resetForTests();
  auth.__resetForTests();
  await chromeH.storage.local.set({
    [KEYS.auth]: { kind: 'oauth', access_token: 'AT0', refresh_token: 'RT0', client_id: 'CID', client_secret: 'CS', expires_at: clk.now() + 3600_000 },
  });
});

afterEach(() => {
  fetchH?.restore();
  fetchH = null;
  clk.restore();
  chromeH.uninstall();
});

let tokenN = 0;
function server(table) {
  tokenN = 0;
  fetchH = installFakeFetch(
    routes({
      'POST /oauth/v2/token': () => {
        tokenN++;
        return { json: { access_token: `AT${tokenN}`, refresh_token: `RT${tokenN}`, expires_in: 3600 } };
      },
      ...table,
    }),
  );
}
const restCalls = () => fetchH.calls.filter((c) => c.path.startsWith('/rest/'));

test('RdError is re-exported from net.js', () => {
  assert.equal(RdError, net.RdError);
});

test('sends the bearer token and a form body; addMagnet → { id }', async () => {
  server({ 'POST /rest/1.0/torrents/addMagnet': { status: 201, json: { id: 'ABC', uri: 'https://api.real-debrid.com/rest/1.0/torrents/info/ABC' } } });
  const r = await api.addMagnet('magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=x y');
  assert.equal(r.id, 'ABC');
  const c = fetchH.last;
  assert.equal(c.method, 'POST');
  assert.equal(c.headers.authorization, 'Bearer AT0');
  assert.equal(c.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(c.form.get('magnet'), 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=x y');
});

test('info / user / unrestrict return parsed JSON', async () => {
  server({
    'GET /rest/1.0/torrents/info/*': (req) => ({ json: { id: req.path.split('/').pop(), status: 'downloaded', links: ['l1'] } }),
    'GET /rest/1.0/user': { json: { username: 'alice' } },
    'POST /rest/1.0/unrestrict/link': (req) => ({ json: { download: `https://dl/${req.form.get('link')}`, filename: 'f.mkv', filesize: 10 } }),
  });
  assert.deepEqual(await api.info('A/B'), { id: 'A%2FB', status: 'downloaded', links: ['l1'] });
  assert.equal((await api.user()).username, 'alice');
  assert.deepEqual(await api.unrestrict('l1'), { download: 'https://dl/l1', filename: 'f.mkv', filesize: 10 });
});

test('204 and 202 → null; selectFiles sends files=all by default', async () => {
  let status = 204;
  server({ 'POST /rest/1.0/torrents/selectFiles/*': () => ({ status }) });
  assert.equal(await api.selectFiles('T1'), null);
  assert.equal(fetchH.last.form.get('files'), 'all');
  status = 202;
  assert.equal(await api.selectFiles('T1', [1, 3]), null);
  assert.equal(fetchH.last.form.get('files'), '1,3');
  assert.equal(await api.selectFiles('T1', { onRetry() {} }), null);
  assert.equal(fetchH.last.form.get('files'), 'all');
});

test('remove(): 204 and 404 are both success', async () => {
  let answer = { status: 204 };
  server({ 'DELETE /rest/1.0/torrents/delete/*': () => answer });
  assert.equal(await api.remove('T1'), null);
  assert.equal(fetchH.last.method, 'DELETE');
  answer = { status: 404, json: { error: 'unknown_ressource', error_code: 7 } };
  assert.equal(await api.remove('T1'), null);
  answer = { status: 404, body: '' };
  assert.equal(await api.remove('T1'), null);
  answer = { status: 503, body: '<html>oops</html>' };
  await assert.rejects(api.remove('T1'), (e) => e.code === ERR.RD_ERROR && e.status === 503);
});

test('401 → one forced refresh and one replay with the new token', async () => {
  let n = 0;
  server({
    'GET /rest/1.0/torrents/info/*': (req) => {
      n++;
      if (req.headers.authorization === 'Bearer AT0') return { status: 401, json: { error: 'bad_token', error_code: 8 } };
      return { json: { id: 'T1' } };
    },
  });
  assert.deepEqual(await api.info('T1'), { id: 'T1' });
  assert.equal(n, 2);
  assert.equal(tokenN, 1);
  assert.equal(restCalls()[1].headers.authorization, 'Bearer AT1');
  assert.equal(chromeH.storage.local.dump()[KEYS.auth].access_token, 'AT1');
});

test('401 twice → BAD_TOKEN, no loop', async () => {
  server({ 'GET /rest/1.0/torrents/info/*': { status: 401, json: { error: 'bad_token', error_code: 8 } } });
  await assert.rejects(api.info('T1'), (e) => e instanceof RdError && e.code === ERR.BAD_TOKEN && e.status === 401);
  assert.equal(restCalls().length, 2);
  assert.equal(tokenN, 1);
});

test('concurrent 401s share a single refresh', async () => {
  server({
    'GET /rest/1.0/torrents/info/*': (req) =>
      req.headers.authorization === 'Bearer AT0' ? { status: 401, json: { error: 'bad_token', error_code: 8 } } : { json: { ok: true } },
  });
  const results = await Promise.all([api.info('1'), api.info('2'), api.info('3')]);
  assert.deepEqual(results, [{ ok: true }, { ok: true }, { ok: true }]);
  assert.equal(tokenN, 1);
});

test('401 with a private token: auth cleared, BAD_TOKEN', async () => {
  await chromeH.storage.local.set({ [KEYS.auth]: { kind: 'token', access_token: 'PRIV' } });
  server({ 'GET /rest/1.0/user': { status: 401, json: { error: 'bad_token', error_code: 8 } } });
  const changes = [];
  auth.onAuthChanged((a) => changes.push(a));
  await assert.rejects(api.user(), (e) => e.code === ERR.BAD_TOKEN);
  assert.equal(chromeH.storage.local.dump()[KEYS.auth], undefined);
  assert.deepEqual(changes, [null]);
  assert.equal(restCalls().length, 1);
});

test('not signed in → NO_AUTH without any request', async () => {
  await chromeH.storage.local.remove(KEYS.auth);
  server({});
  await assert.rejects(api.info('T1'), (e) => e.code === ERR.NO_AUTH);
  assert.equal(fetchH.calls.length, 0);
});

test('429 honours Retry-After seconds and reports onRetry', async () => {
  let n = 0;
  server({
    'GET /rest/1.0/torrents/info/*': () => (++n === 1 ? { status: 429, headers: { 'Retry-After': '2' }, json: { error: 'too_many_requests', error_code: 34 } } : { json: { id: 'T1' } }),
  });
  const retries = [];
  assert.deepEqual(await api.info('T1', { onRetry: (ms) => retries.push(ms) }), { id: 'T1' });
  assert.deepEqual(retries, [2000]);
  assert.deepEqual(sleeps, [2000]);
});

test('429 honours Retry-After as an HTTP date', async () => {
  let n = 0;
  server({
    'GET /rest/1.0/user': () =>
      ++n === 1 ? { status: 429, headers: { 'Retry-After': new Date(clk.now() + 3000).toUTCString() }, body: '' } : { json: { username: 'a' } },
  });
  await api.user();
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] > 2000 && sleeps[0] <= 3000, `waited ${sleeps[0]}`);
});

test('429 without Retry-After: 1 s, 2 s, 4 s, then RATE_LIMITED', async () => {
  server({ 'POST /rest/1.0/torrents/addMagnet': { status: 429, body: '' } });
  const retries = [];
  await assert.rejects(api.addMagnet('magnet:?xt=urn:btih:x', { onRetry: (ms) => retries.push(ms) }), (e) => e.code === ERR.RATE_LIMITED && e.status === 429);
  assert.deepEqual(sleeps, [1000, 2000, 4000]);
  assert.deepEqual(retries, [1000, 2000, 4000]);
  assert.equal(restCalls().length, 4);
});

test('error_code 5 / 34 on another status also backs off', async () => {
  let n = 0;
  server({
    'GET /rest/1.0/torrents/info/*': () => {
      n++;
      if (n === 1) return { status: 503, json: { error: 'slow_down', error_code: 5 } };
      if (n === 2) return { status: 400, json: { error: 'too_many_requests', error_code: 34 } };
      return { json: { ok: 1 } };
    },
  });
  assert.deepEqual(await api.info('T'), { ok: 1 });
  assert.deepEqual(sleeps, [1000, 2000]);
});

test('Retry-After waits are capped at 30 s; a throwing onRetry is ignored', async () => {
  let n = 0;
  server({ 'GET /rest/1.0/user': () => (++n === 1 ? { status: 429, headers: { 'Retry-After': '600' }, body: '' } : { json: { username: 'a' } }) });
  await api.user({
    onRetry() {
      throw new Error('ui bug');
    },
  });
  assert.deepEqual(sleeps, [30000]);
});

test('the backoff uses the injectable clock with real timers semantics', async () => {
  // Restore the fake clock's own sleep (timer based) to check nothing waits on real time.
  net.clock.sleep = clk.sleep;
  let n = 0;
  server({ 'GET /rest/1.0/user': () => (++n === 1 ? { status: 429, headers: { 'Retry-After': '1' }, body: '' } : { json: { username: 'a' } }) });
  const p = api.user();
  await clk.advance(999);
  assert.equal(n, 1);
  await clk.advance(1);
  assert.deepEqual(await p, { username: 'a' });
  assert.equal(n, 2);
});

const MAPPING = [
  [{ status: 401, json: { error: 'bad_token', error_code: 8 } }, ERR.BAD_TOKEN],
  [{ status: 403, json: { error: 'permission_denied', error_code: 9 } }, ERR.NOT_PREMIUM],
  [{ status: 403, body: '' }, ERR.NOT_PREMIUM],
  [{ status: 403, json: { error: 'account_locked', error_code: 14 } }, ERR.NOT_PREMIUM],
  [{ status: 503, json: { error: 'hoster_not_free', error_code: 20 } }, ERR.NOT_PREMIUM],
  [{ status: 509, json: { error: 'too_many_active_downloads', error_code: 21 } }, ERR.ACTIVE_LIMIT],
  [{ status: 451, json: { error: 'infringing_file', error_code: 35 } }, ERR.INFRINGING],
  [{ status: 400, json: { error: 'parameter_missing', error_code: 1 } }, ERR.RD_ERROR, /Missing parameter/],
  [{ status: 403, json: { error: 'ip_not_allowed', error_code: 22 } }, ERR.RD_ERROR, /IP address not allowed/],
  [{ status: 503, json: { error: 'disabled_endpoint', error_code: 37 } }, ERR.RD_ERROR, /Endpoint disabled/],
  [{ status: 502, body: '<!doctype html><title>Bad gateway</title>' }, ERR.RD_ERROR, /HTTP 502/],
  [{ status: 400, json: { error: 'brand_new_error' } }, ERR.RD_ERROR, /Brand new error/],
];

for (const [answer, code, msg] of MAPPING) {
  test(`maps HTTP ${answer.status} / error_code ${answer.json?.error_code ?? '—'} → ${code}`, async () => {
    server({
      'POST /oauth/v2/token': { status: 401, json: { error: 'bad_token', error_code: 8 } }, // so a 401 does not loop through refresh
      'POST /rest/1.0/torrents/addMagnet': answer,
    });
    await assert.rejects(api.addMagnet('magnet:?xt=urn:btih:x'), (e) => {
      assert.ok(e instanceof RdError);
      assert.equal(e.code, code);
      assert.equal(e.status, answer.status);
      // (a 401 ends in the failed forced refresh, which carries no RD error_code)
      if (answer.status !== 401) assert.equal(e.rdCode, answer.json?.error_code ?? null);
      assert.ok(e.message && e.message.length > 3);
      if (msg) assert.match(e.message, msg);
      return true;
    });
  });
}

test('a 2xx with a non-JSON body is an RD_ERROR; an empty 200 is null', async () => {
  let answer = { status: 200, body: '<html>captive portal</html>' };
  server({ 'GET /rest/1.0/torrents/info/*': () => answer });
  await assert.rejects(api.info('T'), (e) => e.code === ERR.RD_ERROR);
  answer = { status: 200, body: '' };
  assert.equal(await api.info('T'), null);
});

test('addMagnet / unrestrict validate the shape of the answer', async () => {
  server({
    'POST /rest/1.0/torrents/addMagnet': { status: 201, json: {} },
    'POST /rest/1.0/unrestrict/link': { json: { filename: 'x' } },
  });
  await assert.rejects(api.addMagnet('m'), (e) => e.code === ERR.RD_ERROR);
  await assert.rejects(api.unrestrict('l'), (e) => e.code === ERR.RD_ERROR);
});

test('network failure surfaces as NETWORK', async () => {
  server({});
  fetchH.setHandler(() => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(api.info('T'), (e) => e.code === ERR.NETWORK);
});

test('parseRetryAfter', () => {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0);
  assert.equal(parseRetryAfter('3', now), 3000);
  assert.equal(parseRetryAfter('0', now), 0);
  assert.equal(parseRetryAfter(new Date(now + 5000).toUTCString(), now), 5000);
  assert.equal(parseRetryAfter(new Date(now - 5000).toUTCString(), now), 0);
  assert.equal(parseRetryAfter('soon', now), null);
  assert.equal(parseRetryAfter(null, now), null);
  assert.equal(parseRetryAfter('', now), null);
});
