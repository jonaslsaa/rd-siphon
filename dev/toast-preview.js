// Dev-only preview for the job card and the toast. Not shipped in the extension.
// 1) Installs a fake chrome.runtime (a scripted service worker) so the real
//    content.js can run on a plain file:// page.
// 2) Renders one card per phase/variant from fixture jobs.
(() => {
  const RDS = globalThis.RDS;
  const PH = RDS.PHASE;
  const ACT = RDS.ACTION;
  const ERR = RDS.ERR;

  const GB = 1024 ** 3;
  const MB = 1024 ** 2;

  // Blender open movies (CC-BY), the classic WebTorrent fixtures.
  const HASH = {
    bbb: 'dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c',
    sintel: '08ada5a7a6183aae1e09d831df6748d566095a10',
    tears: '209c8226b299b308beaf2b9cd3fb49212dbd13ec',
    cosmos: 'c9e15763f722f23e98a29decdfae341b98d53056',
  };

  const LONG_NAME = 'The.Extremely.Long.Release.Name.Of.A.Public.Domain.Documentary.Series.S01E07.Part.Two.2160p.WEB-DL.DDP5.1.Atmos.HDR10.HEVC-GROUP.mkv';
  const NO_SPACES = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.iso';

  // ------------------------------------------------------------------ fake background

  const SCENARIOS = {
    cached: { name: 'Big Buck Bunny (2008) [1080p].mp4', bytes: 276.1 * MB, fileCount: 1 },
    uncached: { name: 'Sintel.2010.4K.Open-Movie.Collection', bytes: 6.42 * GB, fileCount: 7 },
    auth: { name: 'Tears of Steel (2012) 1080p.mkv', bytes: 1.14 * GB, fileCount: 1 },
    dead: { name: 'Cosmos Laundromat - First Cycle (2015).mkv', bytes: 2.2 * GB, fileCount: 1 },
    rate: { name: 'Big Buck Bunny 60fps 4K.mp4', bytes: 836 * MB, fileCount: 1 },
    network: { name: 'Sintel.2010.1080p.mkv', bytes: 1.02 * GB, fileCount: 1 },
    gone: { name: 'Tears of Steel 4K.mov', bytes: 12.8 * GB, fileCount: 1 },
  };
  const LINK_SCENARIO = { [HASH.bbb]: 'cached', [HASH.sintel]: 'uncached', [HASH.tears]: 'auth', [HASH.cosmos]: 'dead' };
  const log = (...a) => {
    const el = document.getElementById('log');
    if (!el) return;
    el.textContent = `${new Date().toLocaleTimeString()}  ${a.join(' ')}\n${el.textContent}`.slice(0, 4000);
  };

  function fakeJob(port, magnet, source) {
    const parsed = RDS.magnet.parse(magnet) || { hash: '0'.repeat(40), name: '' };
    const kind = LINK_SCENARIO[parsed.hash] || 'cached';
    const sc = SCENARIOS[kind];
    const timers = new Set();
    let job = {
      id: crypto.randomUUID(), magnet, hash: parsed.hash, name: parsed.name || sc.name, source,
      phase: PH.PROBING, torrentId: null, createdAt: Date.now(), updatedAt: Date.now(),
    };
    let stopped = false;
    const later = (ms, fn) => {
      const t = setTimeout(() => {
        timers.delete(t);
        if (!stopped) fn();
      }, ms);
      timers.add(t);
    };
    const set = (patch) => {
      job = { ...job, ...patch, updatedAt: Date.now() };
      if ('error' in patch && patch.error === undefined) delete job.error;
      port._emit({ type: 'job', job: structuredClone(job) });
    };
    const stop = () => {
      stopped = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
    };

    let progress = 0;
    function tick(fast) {
      if (job.phase !== PH.UNCACHED && job.phase !== PH.WAITING) return;
      progress = Math.min(100, progress + (fast ? 9 : 3) + Math.random() * (fast ? 8 : 4));
      if (progress >= 100) {
        if (job.phase === PH.WAITING) {
          set({ status: 'downloaded', progress: 100, speed: 0 });
          later(500, () => set({ phase: PH.DOWNLOADING }));
          later(1600, () => set({ phase: PH.DONE, linkCount: sc.fileCount }));
          return;
        }
        progress = 96;
      }
      set({ status: 'downloading', progress, speed: (2 + Math.random() * 9) * MB, seeders: 8 + Math.floor(Math.random() * 30) });
      later(1000, () => tick(job.phase === PH.WAITING));
    }

    function probe() {
      set({ phase: PH.PROBING, error: undefined, notice: undefined, status: undefined });
      if (kind === 'auth' && !job._authed) return later(700, () => set({ phase: PH.NEEDS_AUTH }));
      if (kind === 'rate' && !job._retried) {
        later(800, () => set({ notice: 'Rate limited, retrying…' }));
        return later(3200, () => set({ phase: PH.ERROR, notice: undefined, error: { code: ERR.RATE_LIMITED, message: 'Too many requests' } }));
      }
      if (kind === 'network') return later(1500, () => set({ phase: PH.ERROR, error: { code: ERR.NETWORK, message: 'Failed to fetch' } }));
      if (kind === 'dead') return later(1800, () => set({ phase: PH.ERROR, status: 'magnet_error', error: { code: ERR.DEAD_MAGNET, message: 'magnet_error' } }));
      if (kind === 'gone') return later(1200, () => port._emit({ type: 'gone' }));
      later(400, () => set({ name: sc.name, bytes: sc.bytes, fileCount: sc.fileCount, torrentId: 'ABCDEF123' }));
      if (kind === 'uncached') {
        later(1800, () => set({ phase: PH.UNCACHED, status: 'magnet_conversion', seeders: 0 }));
        later(4200, () => tick(false));
        return;
      }
      later(1100, () => set({ phase: PH.CACHED, status: 'downloaded', progress: 100 }));
    }

    function action(a) {
      log('bg ← action', a);
      if (a === ACT.DOWNLOAD) {
        set({ phase: PH.DOWNLOADING });
        later(1100, () => set({ phase: PH.DONE, linkCount: sc.fileCount }));
      } else if (a === ACT.WAIT) {
        set({ phase: PH.WAITING });
        later(800, () => tick(true));
      } else if (a === ACT.LOCAL) {
        stop();
        stopped = false;
        set({ phase: PH.LOCAL });
      } else if (a === ACT.LOGIN) {
        later(2600, () => {
          job._authed = true;
          probe();
        });
      } else if (a === ACT.RETRY) {
        job._retried = true;
        probe();
      } else if (a === ACT.DISMISS) {
        stop();
      }
    }

    probe();
    return { action, stop };
  }

  function fakePort(name) {
    const msgListeners = new Set();
    const discListeners = new Set();
    let bg = null;
    let connected = true;
    const port = {
      name,
      onMessage: { addListener: (f) => msgListeners.add(f), removeListener: (f) => msgListeners.delete(f) },
      onDisconnect: { addListener: (f) => discListeners.add(f), removeListener: (f) => discListeners.delete(f) },
      postMessage(msg) {
        if (!connected) throw new Error('Attempting to use a disconnected port object');
        // Like a real port, a message posted before disconnect() is still delivered.
        setTimeout(() => {
          if (msg.type === 'capture') bg = fakeJob(port, msg.magnet, msg.source);
          else if (msg.type === 'action') bg?.action(msg.action);
          else if (msg.type === 'resume') port._emit({ type: 'gone' });
        }, 30);
      },
      disconnect() {
        if (!connected) return;
        connected = false;
        log('bg ← disconnect');
        bg?.stop();
      },
      _emit(msg) {
        if (!connected) return;
        setTimeout(() => connected && msgListeners.forEach((f) => f(msg)), 0);
      },
    };
    return port;
  }

  const messageListeners = new Set();
  const fakeRuntime = {
    id: 'rd-siphon-preview',
    lastError: undefined,
    connect: ({ name } = {}) => fakePort(name),
    onMessage: { addListener: (f) => messageListeners.add(f), removeListener: (f) => messageListeners.delete(f) },
    sendMessage: () => Promise.resolve({ ok: true }),
  };
  try {
    const c = globalThis.chrome && typeof globalThis.chrome === 'object' ? globalThis.chrome : {};
    Object.defineProperty(c, 'runtime', { value: fakeRuntime, configurable: true, writable: true });
    if (globalThis.chrome !== c) Object.defineProperty(globalThis, 'chrome', { value: c, configurable: true, writable: true });
  } catch {
    globalThis.chrome = { runtime: fakeRuntime };
  }

  /** What the background's menus.js does: ask the top frame to open a toast. */
  function startInTab(magnet) {
    for (const f of messageListeners) f({ type: RDS.MSG.START_IN_TAB, magnet, source: 'menu' }, { id: fakeRuntime.id }, (r) => log('START_IN_TAB →', JSON.stringify(r)));
  }

  const randomHash = () => Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) => b.toString(16).padStart(2, '0')).join('');

  // ------------------------------------------------------------------ fixtures

  let seq = 0;
  const base = (over) => ({
    id: `fixture-${++seq}`,
    magnet: RDS.magnet.fromHash(HASH.bbb, 'Big Buck Bunny'),
    hash: HASH.bbb,
    name: 'Big Buck Bunny (2008) [1080p].mp4',
    source: 'click',
    phase: PH.PROBING,
    torrentId: 'XYZ',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  });
  const err = (code, message = '') => ({ phase: PH.ERROR, error: { code, message } });

  const FIXTURES = [
    ['probing', base({ phase: PH.PROBING })],
    ['probing · notice', base({ phase: PH.PROBING, notice: 'Rate limited, retrying…' })],
    ['probing · bare hash, no name', base({ phase: PH.PROBING, name: '', hash: HASH.cosmos })],
    ['needs_auth', base({ phase: PH.NEEDS_AUTH })],
    ['needs_auth · BAD_TOKEN', base({ phase: PH.NEEDS_AUTH, error: { code: ERR.BAD_TOKEN, message: 'bad_token' } })],
    ['needs_auth · after Connect clicked', base({ phase: PH.NEEDS_AUTH }), (card) => card.el.querySelector('.rds-btn--primary')?.click()],
    ['cached · single file', base({ phase: PH.CACHED, bytes: 276.1 * MB, fileCount: 1, status: 'downloaded' })],
    ['cached · multi-file, long name', base({ phase: PH.CACHED, name: LONG_NAME, bytes: 48.2 * GB, fileCount: 24 })],
    ['cached · unbroken name', base({ phase: PH.CACHED, name: NO_SPACES, bytes: 4.7 * GB, fileCount: 1 })],
    ['cached · markup in name (must render as text)', base({ phase: PH.CACHED, name: '<img src=x onerror=alert(1)><b>bold</b>.mkv', bytes: 700 * MB })],
    ['uncached · magnet_conversion', base({ phase: PH.UNCACHED, status: 'magnet_conversion', seeders: 0, name: 'Sintel.2010.4K.Open-Movie.Collection' })],
    ['uncached · magnet_conversion, seeders', base({ phase: PH.UNCACHED, status: 'magnet_conversion', seeders: 3 })],
    ['uncached · 0%', base({ phase: PH.UNCACHED, status: 'queued', progress: 0, bytes: 6.42 * GB, fileCount: 7 })],
    ['uncached · 37%', base({ phase: PH.UNCACHED, status: 'downloading', progress: 37.4, speed: 4.2 * MB, seeders: 41, bytes: 6.42 * GB, fileCount: 7 })],
    ['uncached · 0.4%, long name', base({ phase: PH.UNCACHED, status: 'downloading', progress: 0.4, speed: 96 * 1024, seeders: 1, name: LONG_NAME, bytes: 61 * GB, fileCount: 12 })],
    ['waiting · 64%', base({ phase: PH.WAITING, status: 'downloading', progress: 64, speed: 11.8 * MB, seeders: 17, bytes: 1.14 * GB })],
    ['waiting · magnet_conversion', base({ phase: PH.WAITING, status: 'magnet_conversion', seeders: 0 })],
    ['downloading', base({ phase: PH.DOWNLOADING, bytes: 276.1 * MB, fileCount: 1 })],
    ['done · one file', base({ phase: PH.DONE, linkCount: 1, bytes: 276.1 * MB })],
    ['done · 12 files', base({ phase: PH.DONE, linkCount: 12, bytes: 48.2 * GB, name: LONG_NAME })],
    ['local', base({ phase: PH.LOCAL })],
    ['error · DEAD_MAGNET', base(err(ERR.DEAD_MAGNET, 'magnet_error'))],
    ['error · RATE_LIMITED', base(err(ERR.RATE_LIMITED, 'Too many requests'))],
    ['error · NOT_PREMIUM', base(err(ERR.NOT_PREMIUM, 'Account not premium'))],
    ['error · ACTIVE_LIMIT', base(err(ERR.ACTIVE_LIMIT, 'Too many active downloads'))],
    ['error · INFRINGING', base(err(ERR.INFRINGING, 'Infringing file'))],
    ['error · NETWORK', base(err(ERR.NETWORK, 'Failed to fetch'))],
    ['error · INVALID_MAGNET', base({ ...err(ERR.INVALID_MAGNET), name: '' })],
    ['error · DOWNLOAD_FAILED', base(err(ERR.DOWNLOAD_FAILED, 'Hoster unavailable (error 19)'))],
    ['error · RD_ERROR', base(err(ERR.RD_ERROR, 'Unknown resource (error 7)'))],
    ['error · BAD_TOKEN', base(err(ERR.BAD_TOKEN, 'bad_token'))],
    ['error · EXTENSION_GONE (UI)', base(err('EXTENSION_GONE'))],
    ['error · JOB_GONE (UI)', base(err('JOB_GONE'))],
    ['error · unknown code, long message', base({ ...err('SOMETHING_NEW', 'An unexpected answer came back from the server: ' + 'x'.repeat(240)), name: LONG_NAME })],
  ];

  const INLINE = [
    ['inline · cached', base({ phase: PH.CACHED, bytes: 1.37 * GB, fileCount: 3 })],
    ['inline · uncached 37%', base({ phase: PH.UNCACHED, status: 'downloading', progress: 37, speed: 3.1 * MB, seeders: 12 })],
    ['inline · waiting (no onClose → no Hide)', base({ phase: PH.WAITING, progress: 80, speed: 9 * MB, seeders: 22 }), null, { noClose: true }],
    ['inline · error', base(err(ERR.ACTIVE_LIMIT))],
  ];

  function mountCard(parent, label, job, after, { variant = 'toast', noClose = false } = {}) {
    const fig = document.createElement('figure');
    const cap = document.createElement('figcaption');
    cap.textContent = label;
    const card = RDS.ui.createJobCard({
      variant,
      onAction: (a) => log(label, '→ onAction', a),
      onClose: noClose ? undefined : () => log(label, '→ onClose'),
    });
    card.update(job);
    fig.append(cap, card.el);
    parent.appendChild(fig);
    if (after) after(card);
    return card;
  }

  // ------------------------------------------------------------------ transitions loop

  function startCycle(mount) {
    const card = RDS.ui.createJobCard({ variant: 'toast', onAction: (a) => log('cycle → onAction', a), onClose: () => log('cycle → onClose') });
    mount.appendChild(card.el);
    const steps = [
      { phase: PH.PROBING, name: 'Sintel.2010.4K.Open-Movie.Collection' },
      { phase: PH.PROBING, notice: 'Rate limited, retrying…' },
      { phase: PH.UNCACHED, status: 'magnet_conversion', seeders: 0, bytes: 6.42 * GB, fileCount: 7, notice: undefined },
      { phase: PH.UNCACHED, status: 'magnet_conversion', seeders: 4 },
      { phase: PH.UNCACHED, status: 'downloading', progress: 3, speed: 1.2 * MB, seeders: 9 },
      { phase: PH.UNCACHED, status: 'downloading', progress: 18, speed: 5.6 * MB, seeders: 21 },
      { phase: PH.WAITING, status: 'downloading', progress: 41, speed: 9.9 * MB, seeders: 25 },
      { phase: PH.WAITING, status: 'downloading', progress: 77, speed: 12.3 * MB, seeders: 25 },
      { phase: PH.WAITING, status: 'downloaded', progress: 100, speed: 0 },
      { phase: PH.DOWNLOADING },
      { phase: PH.DONE, linkCount: 7 },
      { phase: PH.ERROR, error: { code: ERR.DEAD_MAGNET, message: '' } },
      { phase: PH.CACHED, error: undefined, status: 'downloaded' },
      { phase: PH.LOCAL },
    ];
    let i = 0;
    let job = base({});
    let timer = 0;
    let playing = true;
    const step = () => {
      job = { ...job, ...steps[i % steps.length] };
      if (job.error === undefined) delete job.error;
      if (job.notice === undefined) delete job.notice;
      card.update(job);
      i++;
    };
    const loop = () => {
      step();
      timer = setTimeout(loop, 1700);
    };
    loop();
    const toggle = document.getElementById('cycle-toggle');
    toggle.addEventListener('click', () => {
      playing = !playing;
      toggle.textContent = playing ? 'Pause' : 'Play';
      clearTimeout(timer);
      if (playing) loop();
    });
    document.getElementById('cycle-step').addEventListener('click', () => {
      playing = false;
      toggle.textContent = 'Play';
      clearTimeout(timer);
      step();
    });
  }

  // ------------------------------------------------------------------ theme

  const ORIGINAL_TOKENS = RDS.ui.tokensCSS;
  const tokenSheet = new CSSStyleSheet();
  const cardSheet = new CSSStyleSheet();
  cardSheet.replaceSync(RDS.ui.jobCardCSS);

  function themed(mode) {
    const media = '@media (prefers-color-scheme: dark)';
    if (mode === 'dark') return ORIGINAL_TOKENS.replace(media, '@media all').replace('color-scheme: light dark;', 'color-scheme: dark;');
    if (mode === 'light') return ORIGINAL_TOKENS.replace(media, '@media not all').replace('color-scheme: light dark;', 'color-scheme: light;');
    return ORIGINAL_TOKENS;
  }

  function setTheme(mode) {
    const css = themed(mode);
    tokenSheet.replaceSync(css);
    RDS.ui.tokensCSS = css; // content.js restyles its shadow root on the next toast
    document.documentElement.style.colorScheme = mode === 'auto' ? 'light dark' : mode;
    for (const b of document.querySelectorAll('#theme button')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
    try {
      localStorage.setItem('rds-preview-theme', mode);
    } catch {
      /* file:// may deny storage */
    }
  }

  // ------------------------------------------------------------------ boot

  document.addEventListener('DOMContentLoaded', () => {
    document.adoptedStyleSheets = [tokenSheet, cardSheet];
    let saved = 'auto';
    try {
      saved = localStorage.getItem('rds-preview-theme') || 'auto';
    } catch {
      /* ignore */
    }
    setTheme(saved);
    document.getElementById('theme').addEventListener('click', (e) => {
      const mode = e.target.closest('button')?.dataset.mode;
      if (mode) setTheme(mode);
    });

    const grid = document.getElementById('toasts');
    for (const [label, job, after] of FIXTURES) mountCard(grid, label, job, after);
    const inline = document.getElementById('inline');
    for (const [label, job, after, opts] of INLINE) {
      const box = document.createElement('div');
      box.className = 'popup';
      inline.appendChild(box);
      mountCard(box, label, job, after, { variant: 'inline', ...opts });
    }
    startCycle(document.getElementById('cycle'));

    const select = document.getElementById('scenario');
    const openScenario = (kind) => {
      const hash = randomHash();
      LINK_SCENARIO[hash] = kind;
      startInTab(RDS.magnet.fromHash(hash, SCENARIOS[kind].name));
    };
    document.getElementById('open').addEventListener('click', () => openScenario(select.value));
    document.getElementById('open-all').addEventListener('click', () => {
      Object.keys(SCENARIOS).forEach((kind, i) => setTimeout(() => openScenario(kind), i * 180));
    });

    const links = document.getElementById('links');
    const sample = [
      ['Big Buck Bunny (cached)', HASH.bbb, 'Big Buck Bunny'],
      ['Sintel (uncached)', HASH.sintel, 'Sintel'],
      ['Tears of Steel (signed out)', HASH.tears, 'Tears of Steel'],
      ['Cosmos Laundromat (dead)', HASH.cosmos, 'Cosmos Laundromat'],
    ];
    for (const [label, hash, dn] of sample) {
      const a = document.createElement('a');
      a.href = RDS.magnet.fromHash(hash, dn);
      a.textContent = label;
      links.appendChild(a);
    }
    log('ready');
  });
})();
