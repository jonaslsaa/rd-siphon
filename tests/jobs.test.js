// Job engine tests. In-file fakes for chrome.*, the API and time, so these do
// not depend on net.js/api.js/auth.js and run in milliseconds.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/src/shared/protocol.js';
import '../extension/src/shared/util.js';
import { createJobEngine, step } from '../extension/src/background/jobs.js';
import { downloadLinks } from '../extension/src/background/downloads.js';

const RDS = globalThis.RDS;
const { PHASE, ERR, ACTION, KEYS, ALARM } = RDS;
const HASH = 'a'.repeat(40);
const MAGNET = `magnet:?xt=urn:btih:${HASH}&dn=Some.Show`;
const tick = () => new Promise((r) => setImmediate(r));

// ---------------------------------------------------------------- fakes

function fakeChrome() {
  const area = () => {
    const data = {};
    return {
      data,
      async get(key) {
        if (key == null) return structuredClone(data);
        const keys = Array.isArray(key) ? key : [key];
        const out = {};
        for (const k of keys) if (k in data) out[k] = structuredClone(data[k]);
        return out;
      },
      async set(obj) {
        for (const [k, v] of Object.entries(obj)) data[k] = structuredClone(v);
      },
      async remove(key) {
        for (const k of [].concat(key)) delete data[k];
      },
    };
  };
  const alarms = new Map();
  const chrome = {
    runtime: { id: 'ext', lastError: undefined, getURL: (p) => `chrome-extension://ext/${p}` },
    storage: { local: area(), session: area() },
    alarms: {
      map: alarms,
      async create(name, info) {
        alarms.set(name, { name, ...info });
      },
      async get(name) {
        return alarms.get(name);
      },
      async clear(name) {
        return alarms.delete(name);
      },
    },
    notifications: {
      sent: [],
      async create(opts) {
        chrome.notifications.sent.push(opts);
        return 'n' + chrome.notifications.sent.length;
      },
    },
  };
  return chrome;
}

class RdError extends Error {
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}

/**
 * Scriptable API. `infoFor(id, n)` returns the info for the n-th read of a
 * torrent (or throws). Defaults to a cached torrent.
 */
function fakeApi(infoFor = () => cachedInfo()) {
  let seq = 0;
  const api = {
    calls: [],
    removed: [],
    selected: [],
    unrestricted: [],
    reads: new Map(),
    inFlightInfo: 0,
    maxInFlightInfo: 0,
    addMagnetImpl: null,
    async addMagnet(magnet) {
      api.calls.push(['addMagnet', magnet]);
      if (api.addMagnetImpl) return api.addMagnetImpl(magnet);
      return { id: `T${++seq}` };
    },
    async info(id) {
      api.calls.push(['info', id]);
      const n = (api.reads.get(id) || 0) + 1;
      api.reads.set(id, n);
      api.inFlightInfo++;
      api.maxInFlightInfo = Math.max(api.maxInFlightInfo, api.inFlightInfo);
      try {
        await tick();
        return { id, ...infoFor(id, n) };
      } finally {
        api.inFlightInfo--;
      }
    },
    async selectFiles(id, files) {
      api.calls.push(['selectFiles', id, files]);
      api.selected.push(id);
      return null;
    },
    async remove(id) {
      api.calls.push(['remove', id]);
      api.removed.push(id);
      return null;
    },
    async unrestrict(link) {
      api.unrestricted.push(link);
      return { download: `https://dl.example/${encodeURIComponent(link)}`, filename: 'f', filesize: 1 };
    },
  };
  return api;
}

const files = [{ id: 1, path: '/a.mkv', bytes: 100, selected: 1 }];
const cachedInfo = (links = ['https://rd/l1']) => ({
  status: 'downloaded',
  filename: 'Some.Show.S01',
  progress: 100,
  files,
  links,
});
const wfs = () => ({ status: 'waiting_files_selection', filename: 'Some.Show.S01', progress: 0, files: [] });
const downloading = (progress = 10) => ({ status: 'downloading', filename: 'Some.Show.S01', progress, seeders: 4, speed: 1000, files, links: [] });
const conversion = () => ({ status: 'magnet_conversion', filename: 'Some.Show', progress: 0, seeders: 0, files: [], links: [] });

function fakeAuth(initial = { kind: 'token', access_token: 'x' }) {
  const a = {
    value: initial,
    logins: 0,
    async getAuth() {
      return a.value;
    },
    async startLogin() {
      a.logins++;
      return { status: 'pending' };
    },
  };
  return a;
}

function fakePort(id = 'ext') {
  const msgL = [];
  const discL = [];
  const port = {
    name: RDS.PORT,
    sender: { id },
    received: [],
    onMessage: { addListener: (f) => msgL.push(f) },
    onDisconnect: { addListener: (f) => discL.push(f) },
    postMessage(m) {
      port.received.push(structuredClone(m));
    },
    disconnect() {},
    // client side
    send(m) {
      for (const f of msgL) f(m);
    },
    drop() {
      for (const f of discL) f();
    },
    last() {
      return port.received.filter((m) => m.type === 'job').at(-1)?.job;
    },
  };
  return port;
}

const engines = [];
afterEach(() => {
  for (const e of engines.splice(0)) e.shutdown();
});

function setup({ api = fakeApi(), auth = fakeAuth(), chrome = fakeChrome(), clock = { t: 1_000_000 }, downloads } = {}) {
  const dl = downloads || { started: [], async download(opts) { dl.started.push(opts); return dl.started.length; } };
  let n = 0;
  const engine = createJobEngine({
    api,
    auth,
    chrome,
    downloadLinks: (links, deps) => downloadLinks(links, { ...deps, download: (o) => dl.download(o) }),
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
      await tick();
    },
    uuid: () => `job-${++n}-${clock.t}`,
    log: () => {},
  });
  engines.push(engine);
  return { engine, api, auth, chrome, clock, dl };
}

async function waitFor(pred, what = 'condition', max = 20000) {
  for (let i = 0; i < max; i++) {
    if (await pred()) return;
    await tick();
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function capture(engine, magnet = MAGNET) {
  const port = fakePort();
  engine.handleConnect(port);
  port.send({ type: 'capture', magnet, source: 'click' });
  await waitFor(() => port.last(), 'first job message');
  return port;
}

const storedJobs = (chrome) => chrome.storage.local.data[KEYS.jobs] || {};

// ---------------------------------------------------------------- step table

test('step: table decisions', () => {
  const T = { probeIntervalMs: 1000, probeUncachedAfterMs: 12000, probeLagReads: 3, probeLagMs: 700, uncachedPollMs: 2000, waitingPollMs: 5000 };
  const probing = { phase: PHASE.PROBING, name: '' };
  const ctx = { now: 1000, startedAt: 0, lagReads: 0, timings: T };
  assert.equal(step(probing, { status: 'magnet_error' }, ctx).kind, 'dead');
  assert.equal(step({ phase: PHASE.WAITING }, { status: 'dead' }, ctx).kind, 'dead');
  assert.equal(step({ phase: PHASE.UNCACHED }, wfs(), ctx).kind, 'select');
  assert.equal(step(probing, cachedInfo(), ctx).kind, 'ready');
  // downloaded without links is not ready
  assert.equal(step(probing, cachedInfo([]), ctx).kind, 'poll');
  assert.deepEqual(step(probing, conversion(), ctx).delay, 1000);
  assert.equal(step(probing, conversion(), { ...ctx, now: 12001 }).kind, 'uncached');
  assert.equal(step({ phase: PHASE.UNCACHED }, conversion(), ctx).delay, 2000);
  assert.equal(step({ phase: PHASE.WAITING }, downloading(), ctx).delay, 5000);
  const r1 = step(probing, downloading(), ctx);
  assert.equal(r1.kind, 'poll');
  assert.equal(r1.delay, 700);
  assert.equal(step(probing, downloading(), { ...ctx, lagReads: 2 }).kind, 'uncached');
  // name: dn → RD filename
  assert.equal(step({ phase: PHASE.PROBING, name: 'dn' }, downloading(), ctx).patch.name, 'Some.Show.S01');
  assert.equal(step({ phase: PHASE.PROBING, name: 'dn' }, conversion(), ctx).patch.name, undefined);
  assert.equal(step(probing, downloading(), ctx).patch.fileCount, 1);
});

// ---------------------------------------------------------------- probe outcomes

test('cached probe → cached (files selected first)', async () => {
  let n = 0;
  const api = fakeApi(() => (++n === 1 ? wfs() : cachedInfo()));
  const { engine, chrome } = setup({ api });
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.CACHED, 'cached');
  const job = port.last();
  assert.equal(job.torrentId, 'T1');
  assert.equal(job.name, 'Some.Show.S01');
  assert.equal(job.bytes, 100);
  assert.deepEqual(api.selected, ['T1']);
  assert.equal(storedJobs(chrome)[job.id].phase, PHASE.CACHED);
  assert.deepEqual(api.removed, []);
  engine.shutdown();
});

test('cached + autoDownload → done without user action', async () => {
  const api = fakeApi(() => cachedInfo(['https://rd/a', 'https://rd/b']));
  const { engine, chrome, dl } = setup({ api });
  await chrome.storage.local.set({ [KEYS.settings]: { autoDownload: true } });
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.DONE, 'done');
  const job = port.last();
  assert.equal(job.auto, true);
  assert.equal(job.keep, true);
  assert.equal(job.linkCount, 2);
  assert.equal(dl.started.length, 2);
  assert.equal(dl.started[0].conflictAction, 'uniquify');
  assert.ok(port.received.some((m) => m.job?.phase === PHASE.DOWNLOADING));
  // UI present → no notification
  assert.equal(chrome.notifications.sent.length, 0);
  // closing the toast must not delete a torrent whose download started
  port.drop();
  await engine.idle();
  await tick();
  assert.deepEqual(api.removed, []);
  engine.shutdown();
});

test('download action on a cached job', async () => {
  const { engine, dl, api } = setup();
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.CACHED, 'cached');
  port.send({ type: 'action', action: ACTION.DOWNLOAD });
  await waitFor(() => port.last()?.phase === PHASE.DONE, 'done');
  assert.equal(dl.started.length, 1);
  assert.equal(port.last().linkCount, 1);
  assert.deepEqual(api.removed, []);
  engine.shutdown();
});

test('uncached → wait → downloaded → download started, survives its UI', async () => {
  let ready = false;
  const api = fakeApi((id, n) => (n === 1 ? wfs() : ready ? cachedInfo() : downloading(20)));
  const { engine, chrome, dl } = setup({ api });
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.UNCACHED, 'uncached');
  assert.equal(port.last().progress, 20);
  assert.equal(port.last().seeders, 4);

  port.send({ type: 'action', action: ACTION.WAIT });
  await waitFor(() => port.last()?.phase === PHASE.WAITING, 'waiting');
  await waitFor(() => chrome.alarms.map.has(ALARM.poll), 'poll alarm');
  assert.equal(chrome.alarms.map.get(ALARM.poll).periodInMinutes, 0.5);

  // UI goes away: the job keeps going
  port.drop();
  await engine.idle();
  const id = port.last().id;
  assert.equal(storedJobs(chrome)[id].phase, PHASE.WAITING);
  assert.deepEqual(api.removed, []);

  ready = true;
  await waitFor(() => storedJobs(chrome)[id]?.phase === PHASE.DONE, 'done');
  assert.equal(dl.started.length, 1);
  assert.deepEqual(api.removed, []);
  // no port → notification with the icon
  await waitFor(() => chrome.notifications.sent.length === 1, 'notification');
  assert.equal(chrome.notifications.sent[0].title, 'Download started');
  assert.equal(chrome.notifications.sent[0].iconUrl, 'chrome-extension://ext/icons/icon-128.png');
  await waitFor(() => !chrome.alarms.map.has(ALARM.poll), 'poll alarm cleared');
  engine.shutdown();
});

test('slow magnet_conversion → uncached after 12 s → late waiting_files_selection → selectFiles', async () => {
  let reads = 0;
  const api = fakeApi(() => {
    reads++;
    if (reads <= 16) return conversion(); // 16 reads ≈ 16 s
    if (reads === 17) return wfs();
    return downloading(5);
  });
  const { engine, clock } = setup({ api });
  const start = clock.t;
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.UNCACHED, 'uncached');
  const took = port.last().updatedAt - start;
  assert.ok(took > 12000 && took <= 14000, `went uncached after ${took} ms`);
  assert.equal(port.last().status, 'magnet_conversion');
  assert.deepEqual(api.selected, []);
  await waitFor(() => api.selected.length === 1, 'late selectFiles');
  assert.deepEqual(api.selected, ['T1']);
  await waitFor(() => port.last()?.status === 'downloading', 'downloading status');
  assert.equal(port.last().phase, PHASE.UNCACHED);
  engine.shutdown();
});

test('active status after selectFiles: up to 3 reads ~700 ms apart, then uncached', async () => {
  const api = fakeApi((id, n) => (n === 1 ? wfs() : downloading()));
  const { engine, clock } = setup({ api });
  const start = clock.t;
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.UNCACHED, 'uncached');
  assert.equal(api.reads.get('T1'), 4); // wfs + 3 active reads
  assert.equal(port.last().updatedAt - start, 1400);
  engine.shutdown();
});

test('dead magnet → torrent deleted, error DEAD_MAGNET', async () => {
  const api = fakeApi(() => ({ status: 'magnet_error', filename: 'x' }));
  const { engine, chrome } = setup({ api });
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.ERROR, 'error');
  assert.equal(port.last().error.code, ERR.DEAD_MAGNET);
  await waitFor(() => api.removed.length === 1, 'removed');
  assert.deepEqual(api.removed, ['T1']);
  await waitFor(() => storedJobs(chrome)[port.last().id].torrentId === null, 'torrentId cleared');
  engine.shutdown();
});

test('invalid magnet → error INVALID_MAGNET, nothing added', async () => {
  const { engine, api } = setup();
  const port = await capture(engine, 'magnet:?dn=nohash');
  await waitFor(() => port.last()?.phase === PHASE.ERROR, 'error');
  assert.equal(port.last().error.code, ERR.INVALID_MAGNET);
  assert.equal(api.calls.filter((c) => c[0] === 'addMagnet').length, 0);
  engine.shutdown();
});

// ---------------------------------------------------------------- cleanup

test('dismiss action on a cached job deletes the torrent and the job', async () => {
  const { engine, api, chrome } = setup();
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.CACHED, 'cached');
  port.send({ type: 'action', action: ACTION.DISMISS });
  await waitFor(() => api.removed.length === 1, 'removed');
  assert.deepEqual(api.removed, ['T1']);
  assert.deepEqual(storedJobs(chrome), {});
  engine.shutdown();
});

test('port disconnect on an uncached job deletes the torrent and stops polling', async () => {
  const api = fakeApi((id, n) => (n === 1 ? wfs() : downloading()));
  const { engine, chrome } = setup({ api });
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.UNCACHED, 'uncached');
  port.drop();
  await waitFor(() => api.removed.length === 1, 'removed');
  assert.deepEqual(storedJobs(chrome), {});
  const reads = api.reads.get('T1');
  for (let i = 0; i < 50; i++) await tick();
  assert.equal(api.reads.get('T1'), reads, 'no more polling');
  engine.shutdown();
});

test('disconnect while addMagnet is in flight still deletes the new torrent', async () => {
  const api = fakeApi();
  let resolveAdd;
  api.addMagnetImpl = () => new Promise((r) => (resolveAdd = r));
  const { engine, chrome } = setup({ api });
  const port = await capture(engine);
  await waitFor(() => resolveAdd, 'addMagnet called');
  port.drop();
  await engine.idle();
  await tick();
  assert.deepEqual(storedJobs(chrome), {});
  resolveAdd({ id: 'LATE' });
  await waitFor(() => api.removed.includes('LATE'), 'late torrent removed');
  assert.equal(api.calls.filter((c) => c[0] === 'info').length, 0);
  engine.shutdown();
});

test('local while addMagnet is in flight deletes the new torrent', async () => {
  const api = fakeApi();
  let resolveAdd;
  api.addMagnetImpl = () => new Promise((r) => (resolveAdd = r));
  const { engine } = setup({ api });
  const port = await capture(engine);
  await waitFor(() => resolveAdd, 'addMagnet called');
  port.send({ type: 'action', action: ACTION.LOCAL });
  await waitFor(() => port.last()?.phase === PHASE.LOCAL, 'local');
  resolveAdd({ id: 'LATE' });
  await waitFor(() => api.removed.includes('LATE'), 'late torrent removed');
  engine.shutdown();
});

test('local deletes the torrent, then the job is removed shortly after', async () => {
  const { engine, api, chrome } = setup();
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.CACHED, 'cached');
  const id = port.last().id;
  port.send({ type: 'action', action: ACTION.LOCAL });
  await waitFor(() => port.last()?.phase === PHASE.LOCAL, 'local');
  assert.equal(port.last().torrentId, null);
  await waitFor(() => api.removed.includes('T1'), 'removed');
  await waitFor(() => !storedJobs(chrome)[id], 'job removed');
  engine.shutdown();
});

test('remove failing is best-effort and never throws into callers', async () => {
  const api = fakeApi();
  api.remove = async (id) => {
    api.removed.push(id);
    throw new RdError(ERR.NETWORK);
  };
  const { engine, chrome } = setup({ api });
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.CACHED, 'cached');
  port.drop();
  await waitFor(() => api.removed.length === 1, 'remove attempted');
  assert.deepEqual(storedJobs(chrome), {});
  engine.shutdown();
});

test('JOB_CANCEL deletes a waiting job and its torrent', async () => {
  const api = fakeApi((id, n) => (n === 1 ? wfs() : downloading()));
  const { engine, chrome } = setup({ api });
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.UNCACHED, 'uncached');
  port.send({ type: 'action', action: ACTION.WAIT });
  await waitFor(() => port.last()?.phase === PHASE.WAITING, 'waiting');
  const res = await engine.cancel(port.last().id);
  assert.deepEqual(res, { removed: true });
  assert.deepEqual(api.removed, ['T1']);
  assert.deepEqual(storedJobs(chrome), {});
  assert.ok(port.received.some((m) => m.type === 'gone'));
  await waitFor(() => !chrome.alarms.map.has(ALARM.poll), 'alarm cleared');
  engine.shutdown();
});

// ---------------------------------------------------------------- auth

test('no auth → needs_auth; auth change restarts the probe', async () => {
  const auth = fakeAuth(null);
  const { engine, api } = setup({ auth });
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.NEEDS_AUTH, 'needs_auth');
  assert.equal(port.last().error.code, ERR.NO_AUTH);
  port.send({ type: 'action', action: ACTION.LOGIN });
  await waitFor(() => auth.logins === 1, 'login started');
  assert.equal(api.calls.length, 0);
  auth.value = { kind: 'token', access_token: 'y' };
  await engine.onAuthChanged(auth.value);
  await waitFor(() => port.last()?.phase === PHASE.CACHED, 'cached after login');
  assert.equal(port.last().error, undefined);
  engine.shutdown();
});

test('BAD_TOKEN during the probe → needs_auth; stale probe torrent deleted on restart', async () => {
  let bad = true;
  const api = fakeApi(() => {
    if (bad) throw new RdError(ERR.BAD_TOKEN, 'expired');
    return cachedInfo();
  });
  const { engine } = setup({ api });
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.NEEDS_AUTH, 'needs_auth');
  assert.equal(port.last().error.code, ERR.BAD_TOKEN);
  bad = false;
  await engine.onAuthChanged({ kind: 'token', access_token: 'z' });
  await waitFor(() => port.last()?.phase === PHASE.CACHED, 'cached');
  assert.equal(port.last().torrentId, 'T2');
  await waitFor(() => api.removed.includes('T1'), 'old probe removed');
  engine.shutdown();
});

test('BAD_TOKEN while waiting keeps the torrent and resumes as waiting after login', async () => {
  let mode = 'downloading';
  const api = fakeApi((id, n) => {
    if (n === 1) return wfs();
    if (mode === 'bad') throw new RdError(ERR.BAD_TOKEN);
    return mode === 'ready' ? cachedInfo() : downloading();
  });
  const { engine, chrome, dl } = setup({ api });
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.UNCACHED, 'uncached');
  port.send({ type: 'action', action: ACTION.WAIT });
  await waitFor(() => port.last()?.phase === PHASE.WAITING, 'waiting');
  port.drop();
  await engine.idle();
  const id = port.last().id;
  mode = 'bad';
  await waitFor(() => storedJobs(chrome)[id]?.phase === PHASE.NEEDS_AUTH, 'needs_auth');
  assert.equal(storedJobs(chrome)[id].keep, true);
  assert.ok(chrome.notifications.sent.some((n) => n.title === 'Sign in to Real-Debrid'));
  // the orphan sweep must not delete a kept job
  await engine.sweep();
  assert.ok(storedJobs(chrome)[id]);
  assert.deepEqual(api.removed, []);
  mode = 'ready';
  await engine.onAuthChanged({ kind: 'token', access_token: 'z' });
  await waitFor(() => storedJobs(chrome)[id]?.phase === PHASE.DONE, 'done');
  assert.equal(storedJobs(chrome)[id].torrentId, 'T1');
  assert.equal(dl.started.length, 1);
  assert.deepEqual(api.removed, []);
  engine.shutdown();
});

// ---------------------------------------------------------------- transient errors

test('RATE_LIMITED while waiting sets a notice and keeps polling', async () => {
  let mode = 'ok';
  const api = fakeApi((id, n) => {
    if (n === 1) return wfs();
    if (mode === 'limited') throw new RdError(ERR.RATE_LIMITED);
    if (mode === 'net') throw new RdError(ERR.NETWORK);
    return mode === 'ready' ? cachedInfo() : downloading();
  });
  const { engine, chrome } = setup({ api });
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.UNCACHED, 'uncached');
  port.send({ type: 'action', action: ACTION.WAIT });
  await waitFor(() => port.last()?.phase === PHASE.WAITING, 'waiting');
  mode = 'limited';
  await waitFor(() => port.last()?.notice === 'Rate limited, retrying…', 'notice');
  assert.equal(port.last().phase, PHASE.WAITING);
  mode = 'net';
  await waitFor(() => port.last()?.notice === 'Connection problem, retrying…', 'network notice');
  mode = 'ready';
  await waitFor(() => port.last()?.phase === PHASE.DONE, 'done');
  assert.equal(port.last().notice, undefined);
  assert.equal(storedJobs(chrome)[port.last().id].phase, PHASE.DONE);
  engine.shutdown();
});

test('RATE_LIMITED during the probe → error with the code (retry available), probe deleted; retry re-probes', async () => {
  let limited = true;
  const api = fakeApi(() => {
    if (limited) throw new RdError(ERR.RATE_LIMITED, 'slow down');
    return cachedInfo();
  });
  const { engine } = setup({ api });
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.ERROR, 'error');
  assert.equal(port.last().error.code, ERR.RATE_LIMITED);
  await waitFor(() => api.removed.includes('T1'), 'probe removed');
  limited = false;
  port.send({ type: 'action', action: ACTION.RETRY });
  await waitFor(() => port.last()?.phase === PHASE.CACHED, 'cached after retry');
  assert.equal(port.last().torrentId, 'T2');
  engine.shutdown();
});

test('download failure → DOWNLOAD_FAILED, torrent stays; partial failure still done', async () => {
  const api = fakeApi(() => cachedInfo(['https://rd/a', 'https://rd/b']));
  const dl = {
    started: [],
    fail: 2,
    async download(o) {
      if (dl.fail-- > 0) throw new Error('blocked');
      dl.started.push(o);
      return 1;
    },
  };
  const { engine } = setup({ api, downloads: dl });
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.CACHED, 'cached');
  port.send({ type: 'action', action: ACTION.DOWNLOAD });
  await waitFor(() => port.last()?.phase === PHASE.ERROR, 'error');
  assert.equal(port.last().error.code, ERR.DOWNLOAD_FAILED);
  port.drop();
  await engine.idle();
  await tick();
  assert.deepEqual(api.removed, [], 'torrent stays on RD');

  dl.fail = 1;
  const port2 = await capture(engine);
  await waitFor(() => port2.last()?.phase === PHASE.CACHED, 'cached 2');
  port2.send({ type: 'action', action: ACTION.DOWNLOAD });
  await waitFor(() => port2.last()?.phase === PHASE.DONE, 'done');
  assert.equal(port2.last().linkCount, 1);
  assert.equal(port2.last().notice, '1 of 2 links failed');
  engine.shutdown();
});

test('retry does not block the port: wait/dismiss still handled while the new probe polls', async () => {
  let fail = true;
  const api = fakeApi((id, n) => {
    if (fail) throw new RdError(ERR.NETWORK);
    return n === 1 ? wfs() : downloading();
  });
  const { engine, chrome } = setup({ api });
  const port = await capture(engine);
  await waitFor(() => port.last()?.phase === PHASE.ERROR, 'error');
  fail = false;
  port.send({ type: 'action', action: ACTION.RETRY });
  await waitFor(() => port.last()?.phase === PHASE.UNCACHED, 'uncached after retry');
  port.send({ type: 'action', action: ACTION.DISMISS });
  await waitFor(() => !storedJobs(chrome)[port.last().id], 'dismissed');
  await waitFor(() => api.removed.includes('T2'), 'retry probe removed');
});

// ---------------------------------------------------------------- worker restarts

test('resume after a simulated worker restart: waiting job finishes via resumeAll', async () => {
  let ready = false;
  const api = fakeApi((id, n) => (n === 1 ? wfs() : ready ? cachedInfo() : downloading()));
  const chrome = fakeChrome();
  const clock = { t: 1_000_000 };
  const a = setup({ api, chrome, clock });
  const port = await capture(a.engine);
  await waitFor(() => port.last()?.phase === PHASE.UNCACHED, 'uncached');
  port.send({ type: 'action', action: ACTION.WAIT });
  await waitFor(() => port.last()?.phase === PHASE.WAITING, 'waiting');
  await a.engine.idle();
  a.engine.shutdown(); // worker killed: memory and loops gone, storage stays

  ready = true;
  const b = setup({ api, chrome, clock });
  await b.engine.handleAlarm({ name: ALARM.poll });
  const id = port.last().id;
  await waitFor(() => storedJobs(chrome)[id]?.phase === PHASE.DONE, 'done after restart');
  assert.equal(b.dl.started.length, 1);
  assert.deepEqual(api.removed, []);
  b.engine.shutdown();
});

test('resume over a new port after restart: uncached job polls again; unknown job → gone', async () => {
  let ready = false;
  const api = fakeApi((id, n) => (n === 1 ? wfs() : ready ? cachedInfo() : downloading()));
  const chrome = fakeChrome();
  const clock = { t: 1_000_000 };
  const a = setup({ api, chrome, clock });
  const port = await capture(a.engine);
  await waitFor(() => port.last()?.phase === PHASE.UNCACHED, 'uncached');
  await a.engine.idle();
  a.engine.shutdown();

  const b = setup({ api, chrome, clock });
  const p2 = fakePort();
  b.engine.handleConnect(p2);
  p2.send({ type: 'resume', jobId: port.last().id });
  await waitFor(() => p2.last()?.phase === PHASE.UNCACHED, 'resumed');
  // resume twice: still a single loop
  p2.send({ type: 'resume', jobId: port.last().id });
  ready = true;
  await waitFor(() => p2.last()?.phase === PHASE.CACHED, 'cached after resume');
  assert.equal(api.maxInFlightInfo, 1, 'never two step loops for one job');

  const p3 = fakePort();
  b.engine.handleConnect(p3);
  p3.send({ type: 'resume', jobId: 'nope' });
  await waitFor(() => p3.received.length, 'reply');
  assert.deepEqual(p3.received, [{ type: 'gone' }]);
  b.engine.shutdown();
});

test('worker died mid-download: the job goes back to waiting and downloads', async () => {
  const chrome = fakeChrome();
  const clock = { t: 1_000_000 };
  const now = clock.t;
  await chrome.storage.local.set({
    [KEYS.jobs]: {
      j1: { id: 'j1', magnet: MAGNET, hash: HASH, name: 'x', source: 'click', phase: PHASE.DOWNLOADING, torrentId: 'T9', keep: true, createdAt: now, updatedAt: now },
    },
  });
  const { engine, dl } = setup({ chrome, clock });
  await engine.resumeAll();
  await waitFor(() => storedJobs(chrome).j1?.phase === PHASE.DONE, 'done');
  assert.equal(dl.started.length, 1);
  engine.shutdown();
});

// ---------------------------------------------------------------- sweep

test('sweep: orphaned transient jobs deleted with their torrent, finished pruned, kept jobs untouched', async () => {
  const chrome = fakeChrome();
  const clock = { t: 1_000_000 };
  const old = clock.t - 5000;
  const base = { magnet: MAGNET, hash: HASH, name: 'x', source: 'click', createdAt: old };
  await chrome.storage.local.set({
    [KEYS.jobs]: {
      orphan: { ...base, id: 'orphan', phase: PHASE.CACHED, torrentId: 'TO', updatedAt: old },
      probing: { ...base, id: 'probing', phase: PHASE.UNCACHED, torrentId: 'TP', updatedAt: old },
      done: { ...base, id: 'done', phase: PHASE.DONE, torrentId: 'TD', keep: true, updatedAt: old - 11 * 60000 },
      err: { ...base, id: 'err', phase: PHASE.ERROR, torrentId: 'TE', error: { code: 'NETWORK', message: 'x' }, updatedAt: old - 11 * 60000 },
      recentErr: { ...base, id: 'recentErr', phase: PHASE.ERROR, torrentId: null, updatedAt: old },
      waiting: { ...base, id: 'waiting', phase: PHASE.WAITING, torrentId: 'TW', keep: true, updatedAt: old },
    },
  });
  const api = fakeApi(() => downloading());
  const { engine } = setup({ chrome, clock, api });

  // right after a worker start, pages get a grace period to resume
  await engine.sweep();
  assert.ok(storedJobs(chrome).orphan, 'grace period after boot');

  clock.t += 61000;
  await engine.sweep();
  const left = storedJobs(chrome);
  assert.deepEqual(Object.keys(left).sort(), ['recentErr', 'waiting']);
  assert.deepEqual(api.removed.sort(), ['TE', 'TO', 'TP']);
  assert.ok(!api.removed.includes('TD') && !api.removed.includes('TW'));
  assert.ok(chrome.alarms.map.has(ALARM.poll), 'poll alarm re-armed for the waiting job');
  engine.shutdown();
});

test('sweep clears its own alarm once no jobs remain', async () => {
  const { engine, chrome } = setup();
  await chrome.alarms.create(ALARM.sweep, { periodInMinutes: 1 });
  await engine.handleAlarm({ name: ALARM.sweep });
  assert.ok(!chrome.alarms.map.has(ALARM.sweep));
});

// ---------------------------------------------------------------- headless

test('headless cached → downloads immediately and notifies', async () => {
  const { engine, chrome, dl } = setup();
  const job = await engine.startHeadless(MAGNET, 'menu');
  assert.equal(job.headless, true);
  assert.equal(job.source, 'menu');
  await waitFor(() => storedJobs(chrome)[job.id]?.phase === PHASE.DONE, 'done');
  assert.equal(dl.started.length, 1);
  await waitFor(() => chrome.notifications.sent.length === 1, 'notification');
  assert.equal(chrome.notifications.sent[0].title, 'Download started');
  assert.ok(chrome.alarms.map.has(ALARM.sweep), 'sweep alarm armed while jobs exist');
  engine.shutdown();
});

test('headless uncached → waiting automatically, notifies, then downloads', async () => {
  let ready = false;
  const api = fakeApi((id, n) => (n === 1 ? wfs() : ready ? cachedInfo() : downloading()));
  const { engine, chrome, dl } = setup({ api });
  const job = await engine.startHeadless(MAGNET);
  await waitFor(() => storedJobs(chrome)[job.id]?.phase === PHASE.WAITING, 'waiting');
  assert.equal(storedJobs(chrome)[job.id].keep, true);
  await waitFor(() => chrome.notifications.sent.some((n) => n.title === 'Finishing on Real-Debrid'), 'notice');
  await waitFor(() => chrome.alarms.map.has(ALARM.poll), 'poll alarm');
  ready = true;
  await waitFor(() => storedJobs(chrome)[job.id]?.phase === PHASE.DONE, 'done');
  assert.equal(dl.started.length, 1);
  engine.shutdown();
});

test('headless dead magnet → error notification, torrent deleted', async () => {
  const api = fakeApi(() => ({ status: 'dead' }));
  const { engine, chrome } = setup({ api });
  const job = await engine.startHeadless(MAGNET);
  await waitFor(() => storedJobs(chrome)[job.id]?.phase === PHASE.ERROR, 'error');
  await waitFor(() => api.removed.includes('T1'), 'removed');
  await waitFor(() => chrome.notifications.sent.some((n) => n.title === 'Real-Debrid: download failed'), 'notification');
  engine.shutdown();
});

// ---------------------------------------------------------------- ports

test('ports from other extensions are refused', async () => {
  const { engine, api } = setup();
  const port = fakePort('evil');
  let disconnected = false;
  port.disconnect = () => (disconnected = true);
  engine.handleConnect(port);
  port.send({ type: 'capture', magnet: MAGNET, source: 'click' });
  await tick();
  assert.ok(disconnected);
  assert.equal(api.calls.length, 0);
});

// ---------------------------------------------------------------- downloads.js

test('downloadLinks: sequential, counts partial failures, stops unrestricting after auth failure', async () => {
  const order = [];
  const r = await downloadLinks(['a', 'b', 'c'], {
    unrestrict: async (l) => {
      order.push(l);
      if (l === 'b') throw new RdError(ERR.RD_ERROR, 'hoster down');
      return { download: `https://x/${l}` };
    },
    download: async (o) => (o.url.endsWith('c') ? 7 : 6),
  });
  assert.deepEqual(order, ['a', 'b', 'c']);
  assert.equal(r.started, 2);
  assert.equal(r.failed, 1);
  assert.deepEqual(r.downloadIds, [6, 7]);

  const calls = [];
  const r2 = await downloadLinks(['a', 'b'], {
    unrestrict: async (l) => {
      calls.push(l);
      throw new RdError(ERR.BAD_TOKEN);
    },
    download: async () => 1,
  });
  assert.deepEqual(calls, ['a']);
  assert.equal(r2.started, 0);
  assert.ok(r2.errors.every((e) => e.code === ERR.BAD_TOKEN));
});
