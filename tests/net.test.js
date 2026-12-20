import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeChrome, installFakeFetch, installFakeClock, networkError, HANG, flush } from './helpers/fake-chrome.js';
import * as net from '../extension/src/background/net.js';

const { KEYS, ERR } = globalThis.RDS;
const API = 'https://api.real-debrid.com';
const APP = 'https://app.real-debrid.com';

let chromeH;
let fetchH;
let clk;

beforeEach(() => {
  chromeH = installFakeChrome();
  clk = installFakeClock(net.clock);
  net.__resetForTests();
});

afterEach(() => {
  fetchH?.restore();
  fetchH = null;
  clk.restore();
  chromeH.uninstall();
});

test('uses the api host first and passes the response through', async () => {
  fetchH = installFakeFetch(() => ({ json: { ok: 1 } }));
  const res = await net.rdFetch('/rest/1.0/user');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: 1 });
  assert.equal(fetchH.calls.length, 1);
  assert.equal(fetchH.calls[0].url, `${API}/rest/1.0/user`);
});

test('network failure falls back to the app host and remembers it', async () => {
  fetchH = installFakeFetch((req) => {
    if (req.host === API) throw networkError();
    return { json: { host: 'app' } };
  });
  const res = await net.rdFetch('/rest/1.0/user');
  assert.deepEqual(await res.json(), { host: 'app' });
  assert.deepEqual(fetchH.calls.map((c) => c.host), [API, APP]);
  assert.equal(chromeH.storage.session.dump()[KEYS.host], 1);

  // In memory: the next call goes straight to app.
  await net.rdFetch('/rest/1.0/torrents/info/X');
  assert.equal(fetchH.last.host, APP);
  assert.equal(fetchH.calls.length, 3);

  // After a worker restart the choice comes back from storage.session.
  net.__resetForTests();
  await net.rdFetch('/rest/1.0/user');
  assert.equal(fetchH.last.host, APP);
  assert.equal(fetchH.calls.length, 4);
});

test('switches back to api when app stops answering', async () => {
  await chromeH.storage.session.set({ [KEYS.host]: 1 });
  fetchH = installFakeFetch((req) => {
    if (req.host === APP) throw networkError();
    return { json: {} };
  });
  await net.rdFetch('/rest/1.0/user');
  assert.deepEqual(fetchH.calls.map((c) => c.host), [APP, API]);
  assert.equal(chromeH.storage.session.dump()[KEYS.host], 0);
});

test('an HTTP error status is an answer and never switches hosts', async () => {
  fetchH = installFakeFetch(() => ({ status: 503, body: '<html>bad gateway</html>' }));
  const res = await net.rdFetch('/rest/1.0/user');
  assert.equal(res.status, 503);
  assert.equal(fetchH.calls.length, 1);
  assert.equal(chromeH.storage.session.dump()[KEYS.host], undefined);
});

test('a timed-out GET is retried on the other host', async () => {
  fetchH = installFakeFetch((req) => (req.host === API ? HANG : { json: { ok: true } }));
  const p = net.rdFetch('/rest/1.0/torrents/info/1', {}, { timeoutMs: 15000 });
  await clk.advance(15000);
  const res = await p;
  assert.equal(res.status, 200);
  assert.deepEqual(fetchH.calls.map((c) => c.host), [API, APP]);
  assert.equal(fetchH.calls[0].signal.aborted, true);
});

test('a timed-out POST is not replayed on the other host', async () => {
  fetchH = installFakeFetch(() => HANG);
  const p = net.rdFetch('/rest/1.0/torrents/addMagnet', { method: 'POST', body: 'magnet=x' });
  const assertion = assert.rejects(p, (e) => e instanceof net.RdError && e.code === ERR.NETWORK && /in time/.test(e.message));
  await clk.advance(15000);
  await assertion;
  assert.equal(fetchH.calls.length, 1);
  assert.equal(chromeH.storage.session.dump()[KEYS.host], undefined);
});

test('a POST that failed to connect (not a timeout) does try the other host', async () => {
  fetchH = installFakeFetch((req) => {
    if (req.host === API) throw networkError();
    return { status: 201, json: { id: 'T1' } };
  });
  const res = await net.rdFetch('/rest/1.0/torrents/addMagnet', { method: 'POST', body: 'magnet=x' });
  assert.equal(res.status, 201);
  assert.equal(fetchH.calls.length, 2);
});

test('both hosts down → RdError NETWORK', async () => {
  fetchH = installFakeFetch(() => {
    throw networkError();
  });
  await assert.rejects(net.rdFetch('/rest/1.0/user'), (e) => e instanceof net.RdError && e.code === ERR.NETWORK && e.status === 0);
  assert.equal(fetchH.calls.length, 2);
});

test('clears its timeout timers after an answer', async () => {
  fetchH = installFakeFetch(() => ({ json: {} }));
  await net.rdFetch('/rest/1.0/user');
  await flush();
  assert.equal(clk.pending(), 0);
});

test('a caller abort is not treated as a host failure', async () => {
  fetchH = installFakeFetch(() => HANG);
  const ctrl = new AbortController();
  const p = net.rdFetch('/rest/1.0/user', { signal: ctrl.signal });
  await flush();
  ctrl.abort();
  await assert.rejects(p, (e) => e.code === ERR.NETWORK && /cancel/i.test(e.message));
  assert.equal(fetchH.calls.length, 1);
});

test('rejects paths outside the RD API', async () => {
  await assert.rejects(net.rdFetch('https://evil.example/'), TypeError);
  await assert.rejects(net.rdFetch('/torrents/info/1'), TypeError);
});

test('errorFromResponse parses JSON, HTML and empty bodies', async () => {
  let e = await net.errorFromResponse(new Response('{"error":"bad_token","error_code":8}', { status: 401 }));
  assert.equal(e.code, ERR.BAD_TOKEN);
  assert.equal(e.status, 401);
  assert.equal(e.rdCode, 8);

  e = await net.errorFromResponse(new Response('<html><body>502 Bad Gateway</body></html>', { status: 502 }));
  assert.equal(e.code, ERR.RD_ERROR);
  assert.equal(e.rdCode, null);
  assert.match(e.message, /HTTP 502/);

  e = await net.errorFromResponse(new Response(null, { status: 500 }));
  assert.equal(e.code, ERR.RD_ERROR);
  assert.match(e.message, /HTTP 500/);

  e = await net.errorFromResponse(new Response('{"error":"some_new_thing","error_code":99}', { status: 400 }));
  assert.equal(e.code, ERR.RD_ERROR);
  assert.match(e.message, /Some new thing/);

  e = await net.errorFromResponse(new Response('{"error":"x","error_code":"21"}', { status: 400 }));
  assert.equal(e.code, ERR.ACTIVE_LIMIT);
  assert.equal(e.rdCode, 21);
});

test('RdError supports positional and object construction and serialises safely', () => {
  const a = new net.RdError(ERR.NO_AUTH);
  assert.equal(a.code, ERR.NO_AUTH);
  assert.ok(a.message);
  assert.equal(a.status, 0);
  assert.equal(a.rdCode, null);
  const b = new net.RdError({ code: ERR.RD_ERROR, message: 'boom', status: 500, rdCode: -1 });
  assert.deepEqual(JSON.parse(JSON.stringify(b)), { code: ERR.RD_ERROR, message: 'boom' });
  assert.equal(b.status, 500);
  assert.ok(b instanceof Error);
});
