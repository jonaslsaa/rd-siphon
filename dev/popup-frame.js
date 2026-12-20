// Boots the real popup (extension/src/popup/popup.js) outside the extension:
// a stubbed `chrome` (storage with onChanged, runtime messages, a fake job
// port) seeded from dev/popup-fixtures.js. Loaded by dev/popup-frame.html after
// the shared/ui scripts and before popup.js.
//
// Query: ?state=<fixture id>&theme=light|dark|system
(() => {
  const RDS = globalThis.RDS;
  const K = RDS.KEYS;
  const params = new URLSearchParams(location.search);
  const stateId = params.get('state') || 'signed-out';
  const theme = params.get('theme') || 'system';
  const fixtureDef = RDS_PREVIEW.STATES.find((s) => s.id === stateId) || RDS_PREVIEW.STATES[0];
  const fixture = fixtureDef.build(K, Date.now());
  const log = (...a) => console.log('[preview]', ...a);

  // ------------------------------------------------------ job card fallback --
  // ui/jobcard.js is written separately; if it is missing, show a tiny stub.
  RDS.ui ||= {};
  if (typeof RDS.ui.createJobCard !== 'function') {
    log('ui/jobcard.js not loaded; using a stub card');
    const LABELS = { download: 'Direct Download', wait: 'Finish on RD', local: 'Local Client', login: 'Connect Real-Debrid', retry: 'Retry', dismiss: 'Hide' };
    const ACTIONS = {
      needs_auth: ['login', 'local'],
      cached: ['download', 'local'],
      uncached: ['wait', 'local'],
      waiting: ['dismiss'],
      error: ['retry', 'local'],
    };
    RDS.ui.jobCardCSS = `
.rds-stub { padding: 12px; border: 1px dashed var(--rds-border); border-radius: var(--rds-radius); background: var(--rds-bg-raised); font: 12px/1.4 var(--rds-font); color: var(--rds-text); }
.rds-stub b { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rds-stub small { color: var(--rds-text-muted); }
.rds-stub-actions { display: flex; gap: 6px; margin-top: 8px; }
.rds-stub button { font: 600 12px var(--rds-font); height: 28px; padding: 0 10px; border-radius: var(--rds-radius-sm); border: 1px solid var(--rds-border); background: var(--rds-bg); color: var(--rds-text); cursor: pointer; }
.rds-stub button:first-child { background: var(--rds-accent); color: var(--rds-accent-text); border-color: transparent; }`;
    RDS.ui.createJobCard = ({ onAction }) => {
      const el = document.createElement('div');
      el.className = 'rds-stub';
      return {
        el,
        update(job) {
          el.replaceChildren();
          const b = document.createElement('b');
          b.textContent = job.name;
          const s = document.createElement('small');
          s.textContent = `stub card · ${job.phase}${job.progress != null ? ` · ${Math.round(job.progress)}%` : ''}${job.error ? ` · ${job.error.message}` : ''}`;
          const row = document.createElement('div');
          row.className = 'rds-stub-actions';
          for (const a of ACTIONS[job.phase] || []) {
            const btn = document.createElement('button');
            btn.textContent = LABELS[a];
            btn.addEventListener('click', () => onAction(a));
            row.append(btn);
          }
          el.append(b, s, row);
        },
        destroy() {},
      };
    };
  }

  // ------------------------------------------------------------- theme ------
  // The tokens switch on prefers-color-scheme; force one side when asked.
  function force(css) {
    if (theme === 'system' || typeof css !== 'string') return css;
    return css
      .replace(/@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)/g, theme === 'dark' ? '@media all' : '@media not all')
      .replace(/@media\s*\(\s*prefers-color-scheme\s*:\s*light\s*\)/g, theme === 'light' ? '@media all' : '@media not all')
      .replace(/color-scheme:\s*light dark/g, `color-scheme: ${theme}`);
  }
  RDS.ui.tokensCSS = force(RDS.ui.tokensCSS);
  RDS.ui.jobCardCSS = force(RDS.ui.jobCardCSS);
  if (theme !== 'system') document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', theme);

  // ----------------------------------------------------------- storage ------
  const listeners = [];
  const clone = (v) => (v === undefined ? undefined : structuredClone(v));

  function emit(changes, areaName) {
    setTimeout(() => listeners.forEach((fn) => fn(clone(changes), areaName)), 0);
  }

  function makeArea(areaName, seed = {}) {
    const data = clone(seed);
    return {
      _data: data,
      async get(keys) {
        if (keys == null) return clone(data);
        const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
        const out = {};
        for (const k of list) if (k in data) out[k] = clone(data[k]);
        return out;
      },
      async set(items) {
        const changes = {};
        for (const [k, v] of Object.entries(items)) {
          changes[k] = { oldValue: clone(data[k]), newValue: clone(v) };
          data[k] = clone(v);
        }
        emit(changes, areaName);
      },
      async remove(keys) {
        const changes = {};
        for (const k of [].concat(keys)) {
          if (!(k in data)) continue;
          changes[k] = { oldValue: data[k] };
          delete data[k];
        }
        if (Object.keys(changes).length) emit(changes, areaName);
      },
    };
  }

  const local = makeArea('local', fixture.local);
  const session = makeArea('session', fixture.session);
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const signedIn = () => Boolean(local._data[K.auth]);
  const fail = (code, message) => ({ ok: false, error: { code, message } });

  async function updateJobs(fn) {
    const jobs = clone(local._data[K.jobs] || {});
    fn(jobs);
    await local.set({ [K.jobs]: jobs });
  }

  // ------------------------------------------- simulated background --------
  async function handleMessage(msg) {
    log('sendMessage', msg.type, msg.type === RDS.MSG.SET_TOKEN ? '(token hidden)' : msg);
    await delay(msg.type === RDS.MSG.SET_TOKEN ? 700 : 250);
    switch (msg.type) {
      case RDS.MSG.LOGIN_START: {
        const login = RDS_PREVIEW.pending(Date.now());
        await session.set({ [K.login]: login });
        return { ok: true, login };
      }
      case RDS.MSG.LOGIN_CANCEL:
        await session.remove(K.login);
        return { ok: true };
      case RDS.MSG.SET_TOKEN:
        if (!msg.token || msg.token.length < 20 || /bad/i.test(msg.token)) return fail('BAD_TOKEN', 'Real-Debrid did not accept this token (bad_token).');
        await local.set({ [K.auth]: { kind: 'token', access_token: 'x' }, [K.user]: RDS_PREVIEW.user(Date.now()) });
        return { ok: true, user: local._data[K.user] };
      case RDS.MSG.LOGOUT:
        await local.remove([K.auth, K.user]);
        return { ok: true };
      case RDS.MSG.REFRESH_USER: {
        if (!signedIn()) return fail('NO_AUTH', 'Not signed in.');
        const u = { ...(local._data[K.user] || RDS_PREVIEW.user(Date.now())), fetched_at: Date.now() };
        await local.set({ [K.user]: u });
        return { ok: true, user: u };
      }
      case RDS.MSG.SET_SETTINGS:
        await local.set({ [K.settings]: { ...RDS.DEFAULT_SETTINGS, ...local._data[K.settings], ...msg.patch } });
        return { ok: true };
      case RDS.MSG.JOB_CANCEL:
        await updateJobs((jobs) => delete jobs[msg.jobId]);
        return { ok: true };
      case RDS.MSG.OPEN_LOCAL:
        return { ok: true };
      default:
        return fail('UNKNOWN', `Unknown message ${msg.type}`);
    }
  }

  // Waiting jobs make progress, so live row updates can be reviewed.
  setInterval(() => {
    const jobs = local._data[K.jobs];
    if (!jobs || !Object.values(jobs).some((j) => j.phase === 'waiting')) return;
    updateJobs((all) => {
      for (const j of Object.values(all)) {
        if (j.phase !== 'waiting' || j.status === 'magnet_conversion') continue;
        j.progress = Math.min(99.5, (j.progress || 0) + 0.4 + Math.random() * 1.2);
        j.speed = Math.max(200_000, (j.speed || 1e6) * (0.9 + Math.random() * 0.2));
        j.updatedAt = Date.now();
      }
    });
  }, 1500);

  function connect({ name } = {}) {
    const onMsg = [];
    const onDisc = [];
    const timers = new Set();
    let job = null;
    let connected = true;

    const later = (ms, fn) => {
      const t = setTimeout(() => {
        timers.delete(t);
        if (connected) fn();
      }, ms);
      timers.add(t);
    };
    const post = (m) => later(0, () => onMsg.forEach((fn) => fn(clone(m))));
    const emitJob = (patch) => {
      job = { ...job, ...patch, updatedAt: Date.now() };
      post({ type: 'job', job });
    };

    function probe() {
      emitJob({ phase: 'probing', error: undefined });
      if (!signedIn()) return later(700, () => emitJob({ phase: 'needs_auth', error: { code: 'NO_AUTH', message: 'Sign in to Real-Debrid' } }));
      later(1100, () => {
        if (fixture.port === 'uncached') {
          emitJob({ phase: 'uncached', status: 'downloading', torrentId: 'RDX', progress: 12.4, speed: 2_400_000, seeders: 31 });
          const tick = () =>
            later(1500, () => {
              if (job.phase !== 'uncached' && job.phase !== 'waiting') return;
              emitJob({ progress: Math.min(99, job.progress + 1.5), speed: 2_000_000 + Math.random() * 1e6 });
              if (job.phase === 'waiting') updateJobs((all) => (all[job.id] = job));
              tick();
            });
          tick();
        } else {
          emitJob({ phase: 'cached', status: 'downloaded', torrentId: 'RDX', name: 'Big Buck Bunny (2008) 1080p', bytes: 4_513_000_000, fileCount: 3, progress: 100 });
        }
      });
    }

    function onPortMessage(m) {
      log('port ←', m);
      if (m.type === 'capture') {
        const p = RDS.magnet.parse(m.magnet);
        const now = Date.now();
        job = { id: `job-${Math.random().toString(36).slice(2, 8)}`, magnet: m.magnet, hash: p.hash, name: p.name || p.hash, source: m.source, phase: 'probing', torrentId: null, createdAt: now, updatedAt: now };
        probe();
      } else if (m.type === 'action') {
        switch (m.action) {
          case 'download':
            emitJob({ phase: 'downloading' });
            later(900, () => emitJob({ phase: 'done', linkCount: job.fileCount || 1 }));
            break;
          case 'wait':
            emitJob({ phase: 'waiting' });
            updateJobs((all) => (all[job.id] = job));
            break;
          case 'local':
            emitJob({ phase: 'local' });
            break;
          case 'login':
            handleMessage({ type: RDS.MSG.LOGIN_START });
            break;
          case 'retry':
            probe();
            break;
          case 'dismiss':
            break;
        }
      }
    }

    return {
      name,
      onMessage: { addListener: (fn) => onMsg.push(fn), removeListener() {} },
      onDisconnect: { addListener: (fn) => onDisc.push(fn), removeListener() {} },
      postMessage: (m) => later(0, () => onPortMessage(clone(m))),
      disconnect() {
        connected = false;
        timers.forEach(clearTimeout);
        log('port disconnected', job?.phase);
      },
    };
  }

  const chromeStub = {
    storage: { local, session, onChanged: { addListener: (fn) => listeners.push(fn), removeListener() {} } },
    runtime: {
      id: 'rds-preview',
      lastError: undefined,
      getURL: (p) => `../extension/${p.replace(/^\//, '')}`,
      sendMessage: (msg) => handleMessage(msg),
      connect,
    },
  };
  Object.defineProperty(globalThis, 'chrome', { value: chromeStub, configurable: true, writable: true });

  // ------------------------------------------------------------ clipboard ---
  let clipboardText = fixture.clipboard ?? '';
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      readText: async () => clipboardText,
      writeText: async (t) => {
        clipboardText = String(t);
        log('clipboard ←', clipboardText);
      },
    },
  });

  // -------------------------------------------------- scripted interactions -
  function whenReady(fn) {
    const app = document.getElementById('app');
    const check = () => (app?.classList.contains('is-ready') ? setTimeout(fn, 60) : setTimeout(check, 30));
    check();
  }

  whenReady(() => {
    if (fixture.script === 'clipboard') {
      document.querySelector('[data-action="check-clipboard"]')?.click();
    } else if (fixture.script === 'token-error') {
      const details = document.querySelector('details');
      if (details) details.open = true;
      const input = document.getElementById('pp-token');
      if (input) input.value = 'bad-token-0000000000000000';
      document.querySelector('[data-action="save-token"]')?.click();
    }
  });

  // ---------------------------------------------------- size → parent page -
  if (window.parent !== window) {
    let last = 0;
    const report = () => {
      const height = Math.ceil(document.getElementById('app')?.getBoundingClientRect().height || 0);
      if (height === last) return;
      last = height;
      window.parent.postMessage({ type: 'rds-preview-size', state: stateId, height }, '*');
    };
    const app = document.getElementById('app');
    if (app) new ResizeObserver(report).observe(app);
    setInterval(report, 250); // belt and braces: RO can be throttled in background frames
  }
})();
