// Job state machine: ports, probing, polling, cleanup. See docs/ARCHITECTURE.md
// "jobs.js — the state machine".
//
// Storage (chrome.storage.local[RDS.KEYS.jobs]) is the source of truth. The
// service worker is the only writer, so an in-memory copy is kept while the
// worker lives and every change is written through one promise chain.
//
// Dependencies are injected so the engine can be tested without the network
// layer; sw.js wires the real modules:
//   createJobEngine({ api, auth, downloadLinks })
import '../shared/protocol.js';
import '../shared/util.js';

const RDS = globalThis.RDS;
const { PHASE, ERR } = RDS;

const DEFAULT_TIMINGS = Object.freeze({
  probeIntervalMs: 1000, // probing poll cadence
  probeUncachedAfterMs: 12000, // magnet_conversion longer than this → uncached
  probeLagReads: 3, // reads of an active status before deciding "uncached"
  probeLagMs: 700, // gap between those reads
  uncachedPollMs: 2000, // uncached with a UI attached
  waitingPollMs: 5000, // waiting (background)
  maxBackoffMs: 60000, // cap for transient-error backoff while polling
  localRemoveMs: 5000, // a `local` job is removed this long after the action
  orphanMs: 60000, // transient job with no port for this long → cleaned up
  finishedPruneMs: 10 * 60000, // done/local/error jobs are pruned after this
  keptAuthPruneMs: 24 * 3600000, // a kept job stuck in needs_auth is forgotten after this
  pollAlarmMinutes: 0.5,
  sweepAlarmMinutes: 1,
});

const DEAD_STATUSES = new Set(['magnet_error', 'error', 'virus', 'dead']);
const AUTH_CODES = new Set([ERR.BAD_TOKEN, ERR.NO_AUTH]);
const TRANSIENT_ERRORS = new Set([ERR.RATE_LIMITED, ERR.NETWORK]);
const POLL_PHASES = new Set([PHASE.PROBING, PHASE.UNCACHED, PHASE.WAITING]);
const DOWNLOADABLE = new Set([PHASE.PROBING, PHASE.UNCACHED, PHASE.CACHED, PHASE.WAITING]);
const FINISHED = new Set([PHASE.DONE, PHASE.LOCAL, PHASE.ERROR]);

const MESSAGES = {
  [ERR.NO_AUTH]: 'Sign in to Real-Debrid',
  [ERR.BAD_TOKEN]: 'Real-Debrid session expired',
  [ERR.INVALID_MAGNET]: 'Not a valid magnet link',
  [ERR.DEAD_MAGNET]: 'Real-Debrid could not download this torrent',
  [ERR.DOWNLOAD_FAILED]: 'Could not start the download',
};

/** True when the job's RD torrent belongs to the user now (chose wait, or a download started). */
const isKept = (job) => !!job?.keep;

/** A job that must outlive its UI: never cleaned up by dismissal/disconnect/orphan sweep. */
const survivesUi = (job) =>
  job.phase === PHASE.WAITING || job.phase === PHASE.DOWNLOADING || (isKept(job) && job.phase === PHASE.NEEDS_AUTH);

function toErrorObject(err, fallbackCode = ERR.RD_ERROR) {
  const code = typeof err?.code === 'string' && ERR[err.code] ? err.code : fallbackCode;
  const message = (typeof err?.message === 'string' && err.message) || MESSAGES[code] || 'Something went wrong';
  return { code, message };
}

/** Fields of a job derived from a GET /torrents/info answer. */
function infoPatch(job, info) {
  const patch = { status: info.status };
  if (Number.isFinite(info.progress)) patch.progress = Math.max(0, Math.min(100, info.progress));
  if (Number.isFinite(info.seeders)) patch.seeders = info.seeders;
  if (Number.isFinite(info.speed)) patch.speed = info.speed;
  const files = Array.isArray(info.files) ? info.files.filter((f) => f && f.selected) : [];
  if (files.length) {
    patch.fileCount = files.length;
    patch.bytes = files.reduce((n, f) => n + (Number(f.bytes) || 0), 0);
  } else if (Number.isFinite(info.bytes) && info.bytes > 0) {
    patch.bytes = info.bytes;
  }
  // dn → RD filename once RD knows the real torrent name.
  if (typeof info.filename === 'string' && info.filename && info.status !== 'magnet_conversion') {
    patch.name = info.filename;
  } else if (!job.name && typeof info.filename === 'string' && info.filename) {
    patch.name = info.filename;
  }
  return patch;
}

/**
 * The step table, as a pure function: what to do with one GET /torrents/info
 * answer in the job's current phase.
 * @returns {{kind:'dead'|'select'|'ready'|'uncached'|'poll', patch:object, delay?:number, lagReads?:number}}
 */
export function step(job, info, { now, startedAt, lagReads = 0, timings = DEFAULT_TIMINGS }) {
  const status = info?.status;
  const patch = infoPatch(job, info || {});
  const links = Array.isArray(info?.links) ? info.links.filter(Boolean) : [];
  const phaseDelay = job.phase === PHASE.WAITING ? timings.waitingPollMs : timings.uncachedPollMs;

  if (DEAD_STATUSES.has(status)) return { kind: 'dead', patch };
  if (status === 'waiting_files_selection') return { kind: 'select', patch };
  if (status === 'downloaded' && links.length > 0) return { kind: 'ready', patch };

  if (status === 'magnet_conversion') {
    if (job.phase !== PHASE.PROBING) return { kind: 'poll', patch, delay: phaseDelay };
    if (now - startedAt > timings.probeUncachedAfterMs) return { kind: 'uncached', patch };
    return { kind: 'poll', patch, delay: timings.probeIntervalMs };
  }

  // queued / downloading / compressing / uploading, `downloaded` without links
  // yet, or a status RD added later: RD is working on it.
  if (job.phase !== PHASE.PROBING) return { kind: 'poll', patch, delay: phaseDelay };
  const reads = lagReads + 1;
  if (reads >= timings.probeLagReads) return { kind: 'uncached', patch };
  return { kind: 'poll', patch, delay: timings.probeLagMs, lagReads: reads };
}

function clean(obj) {
  for (const k of Object.keys(obj)) if (obj[k] === undefined) delete obj[k];
  return obj;
}

function sameJob(a, b) {
  const { updatedAt: _a, ...ra } = a;
  const { updatedAt: _b, ...rb } = b;
  return JSON.stringify(ra) === JSON.stringify(rb);
}

/**
 * @param {object} deps
 * @param {object} deps.api            { addMagnet, info, selectFiles, remove, unrestrict }
 * @param {object} deps.auth           { getAuth, startLogin }
 * @param {Function} deps.downloadLinks (links, { unrestrict }) → { total, started, failed, errors }
 * @param {object} [deps.chrome]
 * @param {() => number} [deps.now]
 * @param {(ms:number) => Promise<void>} [deps.sleep]
 * @param {() => string} [deps.uuid]
 * @param {object} [deps.timings]      overrides for DEFAULT_TIMINGS
 * @param {Function} [deps.log]
 */
export function createJobEngine({
  api,
  auth,
  downloadLinks,
  chrome = globalThis.chrome,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  uuid = () => crypto.randomUUID(),
  timings: timingOverrides = {},
  log = (...a) => console.warn('[rd-siphon]', ...a),
}) {
  const T = { ...DEFAULT_TIMINGS, ...timingOverrides };
  const bootAt = now();

  /** jobId → Port of the UI showing it. */
  const ports = new Map();
  /** jobId → token of the one loop (probe/poll/download) allowed to write for it. */
  const runs = new Map();
  let stopped = false;

  // ---------------------------------------------------------------- storage

  let cache = null;
  let loading = null;
  let chain = Promise.resolve();

  function loadAll() {
    if (cache) return Promise.resolve(cache);
    loading ||= (async () => {
      try {
        const r = await chrome.storage.local.get(RDS.KEYS.jobs);
        const v = r?.[RDS.KEYS.jobs];
        cache = v && typeof v === 'object' ? v : {};
      } catch (e) {
        log('loading jobs failed', e);
        cache = {};
      }
      loading = null;
      return cache;
    })();
    return loading;
  }

  async function persist(all) {
    try {
      await chrome.storage.local.set({ [RDS.KEYS.jobs]: all });
    } catch (e) {
      log('saving jobs failed', e); // memory copy stays authoritative while the worker lives
    }
  }

  async function getJob(id) {
    const all = await loadAll();
    return all[id] ? structuredClone(all[id]) : null;
  }

  async function listJobs() {
    const all = await loadAll();
    return Object.values(all).map((j) => structuredClone(j));
  }

  /**
   * Serialised read-modify-write of one job. `fn(job|null)` returns the new
   * job, `null` to delete it, or `undefined` to leave it alone. It runs inside
   * the chain, so checks it makes are atomic with the write.
   * @returns {Promise<{prev: object|null, job: object|null, changed: boolean}>}
   */
  function mutate(id, fn) {
    const run = chain.then(async () => {
      const all = await loadAll();
      const prev = all[id] ? structuredClone(all[id]) : null;
      const res = fn(prev ? structuredClone(prev) : null);
      if (res === undefined) return { prev, job: prev, changed: false };
      if (res === null) {
        if (!prev) return { prev, job: null, changed: false };
        delete all[id];
        await persist(all);
        ports.delete(id);
        if (prev.phase === PHASE.WAITING) void syncPollAlarm();
        return { prev, job: null, changed: true };
      }
      const job = clean({ ...res, id, updatedAt: now() });
      if (prev && sameJob(prev, job)) return { prev, job: prev, changed: false };
      all[id] = job;
      await persist(all);
      post(id, { type: 'job', job });
      if ((prev?.phase === PHASE.WAITING) !== (job.phase === PHASE.WAITING)) void syncPollAlarm();
      return { prev, job: structuredClone(job), changed: true };
    });
    chain = run.catch((e) => log('job update failed', e));
    return run;
  }

  function post(id, msg) {
    const port = ports.get(id);
    if (!port) return;
    try {
      port.postMessage(msg);
    } catch {
      ports.delete(id);
    }
  }

  // ---------------------------------------------------------------- runs

  function claim(id) {
    const token = {};
    runs.set(id, token);
    return token;
  }
  const alive = (id, token) => !stopped && runs.get(id) === token;
  function release(id, token) {
    if (runs.get(id) === token) runs.delete(id);
  }
  function cancelRun(id) {
    runs.delete(id);
  }

  // ---------------------------------------------------------------- side effects

  /** Best-effort DELETE; never throws. */
  async function safeRemove(torrentId) {
    if (!torrentId) return true;
    try {
      await api.remove(torrentId);
      return true;
    } catch (e) {
      log('could not delete torrent', torrentId, e?.code || e);
      return false;
    }
  }

  /** Delete the job's torrent and forget its id if that worked. */
  async function dropTorrent(id, torrentId) {
    if (await safeRemove(torrentId)) {
      await mutate(id, (j) => (j && j.torrentId === torrentId && !isKept(j) ? { ...j, torrentId: null } : undefined));
    }
  }

  async function notify(title, message) {
    try {
      await chrome.notifications.create({
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
        title,
        message: message || '',
      });
    } catch (e) {
      log('notification failed', e);
    }
  }

  /** Tell the user about outcomes nobody is watching (headless or kept jobs without a UI). */
  function notifyOutcome(job) {
    if (!job || ports.has(job.id) || !(job.headless || isKept(job))) return;
    const name = job.name || 'Torrent';
    switch (job.phase) {
      case PHASE.DONE:
        return notify('Download started', job.linkCount > 1 ? `${name} (${job.linkCount} files)` : name);
      case PHASE.ERROR:
        return notify('Real-Debrid: download failed', `${name}: ${job.error?.message || 'error'}`);
      case PHASE.NEEDS_AUTH:
        return notify('Sign in to Real-Debrid', `Connect Real-Debrid from the toolbar button to finish ${name}.`);
      case PHASE.WAITING:
        return notify('Finishing on Real-Debrid', `${name} is not cached yet. The download starts automatically when it is ready.`);
    }
  }

  async function getSettings() {
    try {
      const r = await chrome.storage.local.get(RDS.KEYS.settings);
      return { ...RDS.DEFAULT_SETTINGS, ...(r?.[RDS.KEYS.settings] || {}) };
    } catch {
      return { ...RDS.DEFAULT_SETTINGS };
    }
  }

  let alarmChain = Promise.resolve();
  /** RDS.ALARM.poll exists exactly while some job is waiting. */
  function syncPollAlarm() {
    alarmChain = alarmChain
      .then(async () => {
        const all = await loadAll();
        const anyWaiting = Object.values(all).some((j) => j.phase === PHASE.WAITING);
        const existing = await chrome.alarms.get(RDS.ALARM.poll);
        if (anyWaiting && !existing) {
          await chrome.alarms.create(RDS.ALARM.poll, { periodInMinutes: T.pollAlarmMinutes });
        } else if (!anyWaiting && existing) {
          await chrome.alarms.clear(RDS.ALARM.poll);
        }
      })
      .catch((e) => log('poll alarm', e));
    return alarmChain;
  }

  async function ensureSweepAlarm() {
    try {
      if (!(await chrome.alarms.get(RDS.ALARM.sweep))) {
        await chrome.alarms.create(RDS.ALARM.sweep, { periodInMinutes: T.sweepAlarmMinutes });
      }
    } catch (e) {
      log('sweep alarm', e);
    }
  }

  const retryNotice = (id, token) => () => {
    void mutate(id, (j) => (j && alive(id, token) ? { ...j, notice: 'Rate limited, retrying…' } : undefined));
  };

  // ---------------------------------------------------------------- transitions

  async function toNeedsAuth(id, token, err) {
    const r = await mutate(id, (j) =>
      j && (token == null || alive(id, token))
        ? { ...j, phase: PHASE.NEEDS_AUTH, error: toErrorObject(err, ERR.NO_AUTH), notice: undefined }
        : undefined,
    );
    if (r.changed) notifyOutcome(r.job);
  }

  async function toError(id, token, err, fallbackCode) {
    const r = await mutate(id, (j) =>
      j && (token == null || alive(id, token))
        ? { ...j, phase: PHASE.ERROR, error: toErrorObject(err, fallbackCode), notice: undefined }
        : undefined,
    );
    if (!r.changed) return;
    // A probe that failed is not the user's torrent: do not leave it on RD.
    if (!isKept(r.job) && r.job.torrentId) void dropTorrent(id, r.job.torrentId);
    notifyOutcome(r.job);
  }

  function failWith(id, token, err) {
    return AUTH_CODES.has(err?.code) ? toNeedsAuth(id, token, err) : toError(id, token, err);
  }

  // ---------------------------------------------------------------- probe + poll

  /** addMagnet and probe. Supersedes any loop already running for the job. */
  async function runProbe(id) {
    const token = claim(id);
    try {
      const r = await mutate(id, (j) =>
        j && alive(id, token)
          ? {
              ...j,
              phase: PHASE.PROBING,
              torrentId: isKept(j) ? j.torrentId : null,
              error: undefined,
              notice: undefined,
              status: undefined,
              progress: undefined,
              seeders: undefined,
              speed: undefined,
              linkCount: undefined,
              auto: undefined,
            }
          : undefined,
      );
      const job = r.job;
      if (!job || !alive(id, token)) return;
      // Left over from an earlier attempt (retry, auth restored).
      if (r.prev?.torrentId && !isKept(r.prev)) void safeRemove(r.prev.torrentId);

      if (!RDS.magnet.parse(job.magnet)) {
        await toError(id, token, { code: ERR.INVALID_MAGNET });
        return;
      }
      const authState = await auth.getAuth();
      if (!alive(id, token)) return;
      if (!authState) {
        await toNeedsAuth(id, token, { code: ERR.NO_AUTH, message: MESSAGES[ERR.NO_AUTH] });
        return;
      }

      const added = await api.addMagnet(job.magnet, { onRetry: retryNotice(id, token) });
      const torrentId = added?.id;
      if (!torrentId) throw Object.assign(new Error('Real-Debrid did not return a torrent id'), { code: ERR.RD_ERROR });
      const w = await mutate(id, (j) =>
        j && alive(id, token) && j.phase === PHASE.PROBING ? { ...j, torrentId, notice: undefined } : undefined,
      );
      if (!w.changed) {
        // Dismissed, sent to the local client or superseded while adding.
        await safeRemove(torrentId);
        return;
      }
      await pollLoop(id, token, { startedAt: now(), lagReads: 0, failures: 0 });
    } catch (err) {
      if (alive(id, token)) await failWith(id, token, err);
    } finally {
      release(id, token);
    }
  }

  /** Start a poll loop for a job that already has a torrent, unless one runs. */
  function ensureLoop(id) {
    if (runs.has(id) || stopped) return;
    const token = claim(id);
    void pollLoop(id, token, { startedAt: now(), lagReads: 0, failures: 0 })
      .catch((e) => log('poll loop', e))
      .finally(() => release(id, token));
  }

  async function pollLoop(id, token, st) {
    while (alive(id, token)) {
      const job = await getJob(id);
      if (!job || !alive(id, token)) return;
      if (!POLL_PHASES.has(job.phase) || !job.torrentId) return;
      // Nobody is watching an uncached job: stop; `resume` or the sweep takes over.
      if (job.phase === PHASE.UNCACHED && !ports.has(id) && !job.headless) return;

      let delay;
      try {
        const info = await api.info(job.torrentId, { onRetry: retryNotice(id, token) });
        if (!alive(id, token)) return;
        delay = await applyStep(id, token, info, st);
        st.failures = 0;
      } catch (err) {
        if (!alive(id, token)) return;
        delay = await onPollError(id, token, err, st);
      }
      if (delay == null || !alive(id, token)) return;
      if (delay > 0) await sleep(delay);
    }
  }

  /** @returns {Promise<number|null>} delay before the next read, null to stop */
  async function applyStep(id, token, info, st) {
    const job = await getJob(id);
    if (!job || !alive(id, token) || !POLL_PHASES.has(job.phase)) return null;
    const d = step(job, info, { now: now(), startedAt: st.startedAt, lagReads: st.lagReads, timings: T });
    const write = (extra = {}, phases = [job.phase]) =>
      mutate(id, (j) =>
        j && alive(id, token) && phases.includes(j.phase) ? { ...j, ...d.patch, notice: undefined, ...extra } : undefined,
      );

    switch (d.kind) {
      case 'dead': {
        const r = await write({ phase: PHASE.ERROR, error: toErrorObject({ code: ERR.DEAD_MAGNET }) });
        if (!r.changed) return null;
        await dropTorrent(id, job.torrentId);
        notifyOutcome(r.job);
        return null;
      }
      case 'select': {
        await write();
        await api.selectFiles(job.torrentId, 'all', { onRetry: retryNotice(id, token) });
        st.lagReads = 0;
        return 0;
      }
      case 'ready': {
        if (job.phase === PHASE.WAITING) {
          await write();
          await startDownload(id, token, info);
          return null;
        }
        const settings = await getSettings();
        if (!alive(id, token)) return null;
        if (settings.autoDownload || job.headless) {
          await write();
          await startDownload(id, token, info, { auto: !!settings.autoDownload && !job.headless });
          return null;
        }
        await write({ phase: PHASE.CACHED });
        return null;
      }
      case 'uncached': {
        if (job.phase !== PHASE.PROBING) return T.uncachedPollMs;
        if (job.headless) {
          const r = await write({ phase: PHASE.WAITING, keep: true });
          if (r.changed) notifyOutcome(r.job);
          return T.waitingPollMs;
        }
        await write({ phase: PHASE.UNCACHED });
        return T.uncachedPollMs;
      }
      case 'poll':
      default: {
        if (d.lagReads != null) st.lagReads = d.lagReads;
        await write();
        return d.delay;
      }
    }
  }

  async function onPollError(id, token, err, st) {
    if (AUTH_CODES.has(err?.code)) {
      await toNeedsAuth(id, token, err);
      return null;
    }
    const job = await getJob(id);
    if (!job || !alive(id, token)) return null;
    if (TRANSIENT_ERRORS.has(err?.code) && (job.phase === PHASE.WAITING || job.phase === PHASE.UNCACHED)) {
      st.failures = (st.failures || 0) + 1;
      const base = job.phase === PHASE.WAITING ? T.waitingPollMs : T.uncachedPollMs;
      const delay = Math.min(base * 2 ** (st.failures - 1), T.maxBackoffMs);
      const notice = err.code === ERR.RATE_LIMITED ? 'Rate limited, retrying…' : 'Connection problem, retrying…';
      await mutate(id, (j) => (j && alive(id, token) ? { ...j, notice } : undefined));
      return delay;
    }
    await toError(id, token, err);
    return null;
  }

  // ---------------------------------------------------------------- download

  async function startDownload(id, token, info, { auto = false } = {}) {
    const ok = (j) => j && (token == null || alive(id, token));
    const r = await mutate(id, (j) =>
      ok(j) && DOWNLOADABLE.has(j.phase)
        ? { ...j, phase: PHASE.DOWNLOADING, keep: true, auto: auto || j.auto || undefined, notice: undefined, error: undefined }
        : undefined,
    );
    if (!r.changed) return;
    const job = r.job;
    const stillDownloading = (j) => j && j.phase === PHASE.DOWNLOADING;

    let links = Array.isArray(info?.links) ? info.links.filter(Boolean) : [];
    try {
      if (!links.length) {
        const fresh = await api.info(job.torrentId);
        links = Array.isArray(fresh?.links) ? fresh.links.filter(Boolean) : [];
      }
    } catch (err) {
      if (AUTH_CODES.has(err?.code)) await toNeedsAuth(id, null, err);
      else await failDownload(id, err?.message);
      return;
    }
    if (!links.length) {
      await failDownload(id, 'Real-Debrid has no links for this torrent');
      return;
    }

    let result;
    try {
      result = await downloadLinks(links, { unrestrict: (link) => api.unrestrict(link) });
    } catch (err) {
      result = { total: links.length, started: 0, failed: links.length, errors: [toErrorObject(err)] };
    }

    if (result.started > 0) {
      const w = await mutate(id, (j) =>
        stillDownloading(j)
          ? {
              ...j,
              phase: PHASE.DONE,
              linkCount: result.started,
              notice: result.failed > 0 ? `${result.failed} of ${result.total} links failed` : undefined,
            }
          : undefined,
      );
      if (w.changed) notifyOutcome(w.job);
      return;
    }
    const errors = result.errors || [];
    if (errors.length && errors.every((e) => AUTH_CODES.has(e?.code))) {
      await toNeedsAuth(id, null, errors[0]);
      return;
    }
    await failDownload(id, errors[0]?.message);
  }

  async function failDownload(id, message) {
    const r = await mutate(id, (j) =>
      j && j.phase === PHASE.DOWNLOADING
        ? {
            ...j,
            phase: PHASE.ERROR,
            error: { code: ERR.DOWNLOAD_FAILED, message: message || MESSAGES[ERR.DOWNLOAD_FAILED] },
          }
        : undefined,
    );
    if (r.changed) notifyOutcome(r.job); // the torrent stays on RD (keep)
  }

  // ---------------------------------------------------------------- lifecycle helpers

  /** Retry / auth restored: kept jobs resume as waiting, the rest probe again. */
  async function restart(id) {
    const job = await getJob(id);
    if (!job) return;
    if (isKept(job) && job.torrentId) {
      cancelRun(id);
      const r = await mutate(id, (j) =>
        j ? { ...j, phase: PHASE.WAITING, error: undefined, notice: undefined } : undefined,
      );
      if (r.job) ensureLoop(id);
      return;
    }
    void runProbe(id); // not awaited: the probe's poll loop can run for a long time
  }

  /** Bring a job's background work back after a worker restart or a resume. */
  async function revive(job) {
    if (runs.has(job.id)) return;
    switch (job.phase) {
      case PHASE.PROBING:
        if (job.torrentId) ensureLoop(job.id);
        else void runProbe(job.id); // died mid-add; the old add (if it landed) cannot be found
        return;
      case PHASE.UNCACHED:
      case PHASE.WAITING:
        ensureLoop(job.id);
        return;
      case PHASE.DOWNLOADING: {
        // Worker died mid-download: go back to waiting, which downloads again once it reads `downloaded`.
        const r = await mutate(job.id, (j) =>
          j && j.phase === PHASE.DOWNLOADING && !runs.has(j.id) ? { ...j, phase: PHASE.WAITING } : undefined,
        );
        if (r.changed) ensureLoop(job.id);
        return;
      }
    }
  }

  /** UI gone (dismiss action, port disconnect, orphan). Never throws. */
  async function dismiss(id) {
    try {
      const r = await mutate(id, (j) => {
        if (!j || survivesUi(j)) return undefined;
        cancelRun(id);
        return null;
      });
      if (r.changed && r.prev?.torrentId && !isKept(r.prev)) await safeRemove(r.prev.torrentId);
    } catch (e) {
      log('dismiss failed', e);
    }
  }

  async function toLocal(id) {
    const r = await mutate(id, (j) => {
      if (!j || !(RDS.TRANSIENT_PHASES.includes(j.phase) || j.phase === PHASE.ERROR)) return undefined;
      cancelRun(id);
      return { ...j, phase: PHASE.LOCAL, torrentId: null, notice: undefined };
    });
    if (!r.changed) return;
    // Explicit user choice: the RD copy is abandoned.
    if (r.prev?.torrentId) await safeRemove(r.prev.torrentId);
    void sleep(T.localRemoveMs).then(() => mutate(id, (j) => (j?.phase === PHASE.LOCAL ? null : undefined)));
  }

  async function createJob({ magnet, source, headless = false }) {
    const parsed = RDS.magnet.parse(magnet);
    const t = now();
    const job = clean({
      id: uuid(),
      magnet: parsed?.magnet || String(magnet ?? ''),
      hash: parsed?.hash || '',
      name: parsed?.name || '',
      source: ['click', 'menu', 'clipboard'].includes(source) ? source : 'click',
      phase: PHASE.PROBING,
      torrentId: null,
      headless: headless || undefined,
      createdAt: t,
      updatedAt: t,
    });
    await mutate(job.id, () => job);
    void ensureSweepAlarm();
    return job;
  }

  // ---------------------------------------------------------------- ports

  function handleConnect(port) {
    if (port?.name !== RDS.PORT) return;
    if (port.sender?.id && port.sender.id !== chrome.runtime.id) {
      try {
        port.disconnect();
      } catch {}
      return;
    }
    const ctx = { jobId: null, chain: Promise.resolve() };
    const enqueue = (fn) => {
      ctx.chain = ctx.chain.then(fn).catch((e) => log('port handler', e));
    };
    port.onMessage.addListener((msg) => enqueue(() => onPortMessage(port, ctx, msg)));
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      enqueue(async () => {
        const id = ctx.jobId;
        if (!id || ports.get(id) !== port) return;
        ports.delete(id);
        await dismiss(id);
      });
    });
  }

  function bind(port, ctx, id) {
    ctx.jobId = id;
    ports.set(id, port);
  }

  async function onPortMessage(port, ctx, msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'capture': {
        if (ctx.jobId) return; // one job per port
        const job = await createJob({ magnet: msg.magnet, source: msg.source });
        bind(port, ctx, job.id);
        try {
          port.postMessage({ type: 'job', job });
        } catch {}
        void runProbe(job.id);
        return;
      }
      case 'resume': {
        const job = typeof msg.jobId === 'string' ? await getJob(msg.jobId) : null;
        if (!job) {
          try {
            port.postMessage({ type: 'gone' });
          } catch {}
          return;
        }
        bind(port, ctx, job.id);
        try {
          port.postMessage({ type: 'job', job });
        } catch {}
        await revive(job);
        return;
      }
      case 'action':
        if (ctx.jobId) await doAction(ctx.jobId, msg.action, port, ctx);
        return;
    }
  }

  async function doAction(id, action, port, ctx) {
    const job = await getJob(id);
    if (!job) {
      try {
        port?.postMessage({ type: 'gone' });
      } catch {}
      return;
    }
    switch (action) {
      case RDS.ACTION.DOWNLOAD: {
        if (job.phase !== PHASE.CACHED) return;
        const token = claim(id);
        // Not awaited, so the port keeps handling messages while links are unrestricted.
        void startDownload(id, token, null)
          .catch((e) => log('download', e))
          .finally(() => release(id, token));
        return;
      }
      case RDS.ACTION.WAIT: {
        const r = await mutate(id, (j) =>
          j && (j.phase === PHASE.UNCACHED || j.phase === PHASE.PROBING) && j.torrentId
            ? { ...j, phase: PHASE.WAITING, keep: true, notice: undefined }
            : undefined,
        );
        if (r.changed) {
          await syncPollAlarm();
          ensureLoop(id); // the uncached loop, if still running, simply carries on at the waiting cadence
        }
        return;
      }
      case RDS.ACTION.LOCAL:
        await toLocal(id);
        return;
      case RDS.ACTION.DISMISS:
        if (ctx && ports.get(id) === port) ports.delete(id);
        await dismiss(id);
        return;
      case RDS.ACTION.LOGIN:
        try {
          await auth.startLogin();
        } catch (e) {
          await mutate(id, (j) => (j ? { ...j, notice: toErrorObject(e).message } : undefined));
        }
        return;
      case RDS.ACTION.RETRY:
        if (job.phase === PHASE.ERROR || job.phase === PHASE.NEEDS_AUTH) await restart(id);
        return;
    }
  }

  // ---------------------------------------------------------------- public entry points

  /** Context-menu job with no UI. Returns the job. */
  async function startHeadless(magnet, source = 'menu') {
    const job = await createJob({ magnet, source, headless: true });
    void runProbe(job.id);
    return job;
  }

  /** MSG.JOB_CANCEL: explicit user cancel; deletes the RD torrent even for kept jobs. */
  async function cancel(jobId) {
    let port = null;
    const r = await mutate(jobId, (j) => {
      if (!j) return undefined;
      cancelRun(jobId);
      port = ports.get(jobId) || null;
      return null;
    });
    if (!r.prev) return { removed: false };
    if (port) {
      try {
        port.postMessage({ type: 'gone' });
      } catch {}
    }
    if (r.prev.torrentId) await safeRemove(r.prev.torrentId);
    return { removed: true };
  }

  /** auth.onAuthChanged: restart everything that was waiting for a login. */
  async function onAuthChanged(authState) {
    if (!authState) return;
    const jobs = await listJobs();
    await Promise.all(jobs.filter((j) => j.phase === PHASE.NEEDS_AUTH).map((j) => restart(j.id)));
  }

  /** Worker start, onStartup/onInstalled, poll alarm: re-arm alarms and resume background jobs. */
  async function resumeAll() {
    const jobs = await listJobs();
    for (const job of jobs) {
      if (job.phase === PHASE.WAITING || job.phase === PHASE.DOWNLOADING) await revive(job);
    }
    await syncPollAlarm();
    if (jobs.length) await ensureSweepAlarm();
  }

  async function sweep() {
    const t = now();
    const jobs = await listJobs();
    for (const job of jobs) {
      if (runs.has(job.id)) continue;
      const age = t - Math.max(job.updatedAt || 0, bootAt);
      const rawAge = t - (job.updatedAt || 0);
      const hasPort = ports.has(job.id);
      if (RDS.TRANSIENT_PHASES.includes(job.phase)) {
        if (hasPort) continue;
        if (isKept(job)) {
          if (rawAge > T.keptAuthPruneMs) await mutate(job.id, (j) => (j && !ports.has(j.id) ? null : undefined));
          continue;
        }
        const limit = job.headless ? T.finishedPruneMs : T.orphanMs;
        if (age > limit) await dismiss(job.id);
      } else if (FINISHED.has(job.phase)) {
        if (hasPort || rawAge <= T.finishedPruneMs) continue;
        const r = await mutate(job.id, (j) => (j && FINISHED.has(j.phase) && !ports.has(j.id) ? null : undefined));
        if (r.changed && r.prev.torrentId && !isKept(r.prev)) await safeRemove(r.prev.torrentId);
      } else if (job.phase === PHASE.WAITING || job.phase === PHASE.DOWNLOADING) {
        await revive(job);
      }
    }
    await syncPollAlarm();
    const left = await listJobs();
    if (!left.length) {
      try {
        await chrome.alarms.clear(RDS.ALARM.sweep);
      } catch {}
    }
  }

  async function handleAlarm(alarm) {
    if (alarm?.name === RDS.ALARM.poll) await resumeAll();
    else if (alarm?.name === RDS.ALARM.sweep) await sweep();
  }

  /** Tests: simulate the worker being killed (drop every loop; memory is gone). */
  function shutdown() {
    stopped = true;
    runs.clear();
    ports.clear();
  }

  return {
    handleConnect,
    handleAlarm,
    onAuthChanged,
    startHeadless,
    cancel,
    resumeAll,
    sweep,
    getJob,
    listJobs,
    shutdown,
    /** settle pending writes (tests) */
    idle: () => chain,
  };
}
