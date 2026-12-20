// Job card: the UI for one job, shared by the toast (content script, inside a
// closed shadow root) and the popup (inline). Classic script; attaches
//   RDS.ui.jobCardCSS                       string, needs RDS.ui.tokensCSS alongside
//   RDS.ui.createJobCard({ variant, onAction, onClose }) → { el, update(job), destroy() }
// Pure DOM: no storage, no chrome.*. Job data (filenames, error messages) is
// attacker-controlled and only ever reaches the DOM through textContent/attributes.
(() => {
  const RDS = (globalThis.RDS ||= {});
  RDS.ui ||= {};

  const PH = RDS.PHASE || {
    NEEDS_AUTH: 'needs_auth', PROBING: 'probing', CACHED: 'cached', UNCACHED: 'uncached', WAITING: 'waiting',
    DOWNLOADING: 'downloading', DONE: 'done', LOCAL: 'local', ERROR: 'error',
  };
  const ACT = RDS.ACTION || {
    DOWNLOAD: 'download', WAIT: 'wait', LOCAL: 'local', DISMISS: 'dismiss', LOGIN: 'login', RETRY: 'retry',
  };
  const HIDE = 'hide'; // UI-only: close the card without touching the job (onClose)

  // ---------------------------------------------------------------- styles

  RDS.ui.jobCardCSS = `
.rds-card {
  box-sizing: border-box;
  position: relative;
  display: block;
  margin: 0;
  font-family: var(--rds-font);
  font-size: 13px;
  line-height: 18px;
  font-weight: 400;
  letter-spacing: normal;
  text-align: left;
  color: var(--rds-text);
  background: var(--rds-bg);
  border: 1px solid var(--rds-border);
  border-radius: var(--rds-radius);
  padding: 11px 14px 14px;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  outline: none;
}
.rds-card *, .rds-card *::before, .rds-card *::after { box-sizing: border-box; }
.rds-card [hidden] { display: none !important; }
.rds-card--toast { width: 340px; max-width: calc(100vw - 32px); box-shadow: var(--rds-shadow); }
.rds-card--inline { width: 100%; }
.rds-card.rds-is-resizing { overflow: hidden; }
.rds-card:focus-visible { box-shadow: var(--rds-shadow), 0 0 0 2px var(--rds-accent); }

.rds-sr {
  position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; border: 0;
  overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap;
}

/* header: icon, status, badge, close */
.rds-head { display: flex; align-items: center; gap: 8px; min-height: 24px; }
.rds-icon {
  flex: none; width: 18px; height: 18px; display: grid; place-items: center;
  color: var(--rds-text-muted);
  transition: color var(--rds-dur) var(--rds-ease);
}
.rds-icon svg { display: block; width: 18px; height: 18px; overflow: visible; }
.rds-card[data-tone="ok"] .rds-icon { color: var(--rds-accent); }
.rds-card[data-tone="warn"] .rds-icon { color: var(--rds-warn); }
.rds-card[data-tone="danger"] .rds-icon { color: var(--rds-danger); }
.rds-title {
  flex: 1 1 auto; min-width: 0; margin: 0;
  font-size: 13px; line-height: 18px; font-weight: 600; color: var(--rds-text);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.rds-badge {
  flex: none; padding: 1px 7px; border-radius: 999px;
  font-size: 11px; line-height: 16px; font-weight: 600; white-space: nowrap;
  color: var(--rds-accent); background: var(--rds-accent-soft);
}
.rds-close {
  flex: none; margin: -3px -7px -3px 0; width: 26px; height: 26px; padding: 0;
  display: grid; place-items: center;
  border: 0; border-radius: 7px; background: transparent; color: var(--rds-text-faint);
  cursor: pointer; -webkit-appearance: none; appearance: none;
  transition: background-color 120ms var(--rds-ease), color 120ms var(--rds-ease);
}
.rds-close svg { width: 14px; height: 14px; display: block; }
.rds-close:hover { background: var(--rds-bg-hover); color: var(--rds-text); }

/* body */
.rds-body { display: flex; flex-direction: column; gap: 6px; margin-top: 7px; }
.rds-name {
  display: flex; min-width: 0; margin: 0;
  font-size: 13px; line-height: 18px; font-weight: 500; color: var(--rds-text);
}
.rds-name-a { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: pre; }
.rds-name-b { flex: none; white-space: pre; }
.rds-name.rds-is-hash { font-family: var(--rds-mono); font-size: 12px; color: var(--rds-text-muted); }
.rds-meta, .rds-stats {
  font-size: 12px; line-height: 16px; color: var(--rds-text-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.rds-msg { margin: 0; font-size: 12px; line-height: 17px; color: var(--rds-text-muted); }
.rds-detail {
  margin: 0; font-size: 12px; line-height: 16px; color: var(--rds-text-faint);
  overflow-wrap: anywhere;
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden;
}
.rds-notice {
  margin: 0; align-self: flex-start; max-width: 100%;
  padding: 2px 8px; border-radius: 6px;
  font-size: 12px; line-height: 16px; color: var(--rds-warn); background: var(--rds-warn-soft);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

/* progress */
.rds-progress { display: flex; flex-direction: column; gap: 6px; padding-top: 2px; }
.rds-track {
  position: relative; height: 4px; border-radius: 999px; overflow: hidden;
  background: var(--rds-bg-hover);
}
.rds-fill {
  position: absolute; top: 0; bottom: 0; left: 0; width: 100%;
  border-radius: inherit; background: var(--rds-accent);
  transform-origin: 0 50%; transform: scaleX(0);
  transition: transform 800ms var(--rds-ease);
}
.rds-track.rds-is-indeterminate .rds-fill {
  width: 40%; transition: none;
  animation: rds-indeterminate 1.5s var(--rds-ease) infinite;
}
.rds-stats { display: flex; justify-content: space-between; gap: 12px; }
.rds-stats > span:last-child { overflow: hidden; text-overflow: ellipsis; }

/* actions */
.rds-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }
.rds-btn {
  -webkit-appearance: none; appearance: none; margin: 0;
  font: inherit; font-size: 13px; line-height: 18px; font-weight: 600; letter-spacing: normal;
  padding: 7px 12px; min-height: 34px;
  border: 1px solid transparent; border-radius: var(--rds-radius-sm);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; text-align: center;
  cursor: pointer; user-select: none;
  transition: background-color 120ms var(--rds-ease), border-color 120ms var(--rds-ease),
    opacity 120ms var(--rds-ease), transform 120ms var(--rds-ease);
}
/* Primary takes the free space; a secondary that wraps onto its own row fills it. */
.rds-btn--primary { flex: 999 1 auto; color: var(--rds-accent-text); background: var(--rds-accent); }
.rds-btn--primary:hover { background: var(--rds-accent-hover); }
.rds-btn--secondary { flex: 1 1 auto; color: var(--rds-text); background: var(--rds-bg-raised); border-color: var(--rds-border); }
.rds-btn--secondary:hover { background: var(--rds-bg-hover); }
.rds-actions[data-solo] .rds-btn--secondary { flex: 0 0 auto; }
.rds-btn:active { transform: scale(0.98); }
.rds-btn[aria-disabled="true"] { opacity: 0.55; cursor: default; transform: none; }

.rds-btn:focus { outline: none; }
.rds-btn:focus-visible, .rds-close:focus-visible {
  outline: 2px solid var(--rds-accent); outline-offset: 2px;
}

/* icon animations */
.rds-spin { animation: rds-rotate 0.8s linear infinite; transform-origin: 12px 12px; transform-box: view-box; }
.rds-draw { stroke-dasharray: 20; stroke-dashoffset: 20; animation: rds-draw 420ms var(--rds-ease) 90ms forwards; }
.rds-pop { animation: rds-pop 320ms var(--rds-ease); transform-origin: 12px 12px; transform-box: view-box; }

@keyframes rds-rotate { to { transform: rotate(360deg); } }
@keyframes rds-draw { to { stroke-dashoffset: 0; } }
@keyframes rds-pop { from { transform: scale(0.6); opacity: 0; } to { transform: scale(1); opacity: 1; } }
@keyframes rds-indeterminate {
  from { transform: translateX(-100%); }
  to { transform: translateX(250%); }
}

@media (prefers-reduced-motion: reduce) {
  .rds-fill { transition: none; }
  .rds-track.rds-is-indeterminate .rds-fill { animation: none; width: 100%; opacity: 0.35; transform: none; }
  .rds-spin { animation-duration: 2.4s; }
  .rds-draw { animation: none; stroke-dashoffset: 0; }
  .rds-pop { animation: none; }
  .rds-btn, .rds-close, .rds-icon { transition: none; }
  .rds-btn:active { transform: none; }
}
`;

  // ---------------------------------------------------------------- icons

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const STROKE = { fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };

  // [tag, attrs] lists, 24×24 viewBox.
  const ICONS = {
    spin: [
      ['circle', { cx: 12, cy: 12, r: 8.5, opacity: 0.22 }],
      ['path', { d: 'M20.5 12A8.5 8.5 0 0 0 12 3.5', class: 'rds-spin' }],
    ],
    check: [
      ['circle', { cx: 12, cy: 12, r: 9, class: 'rds-pop' }],
      ['path', { d: 'M8 12.4l2.7 2.7L16.2 9.5', class: 'rds-draw' }],
    ],
    bolt: [['path', { d: 'M13.2 3L5.5 13.2h5.8L10.6 21l7.9-10.3h-5.8L13.2 3z', class: 'rds-pop' }]],
    cloud: [
      ['path', { d: 'M7.2 18.5a4.2 4.2 0 0 1-.5-8.4 5.6 5.6 0 0 1 10.8 1.2 3.6 3.6 0 0 1-.5 7.2H7.2z' }],
      ['path', { d: 'M12 11.2v4.6M9.9 13.8l2.1 2.1 2.1-2.1' }],
    ],
    alert: [
      ['circle', { cx: 12, cy: 12, r: 9, class: 'rds-pop' }],
      ['path', { d: 'M12 7.6v5.2' }],
      ['path', { d: 'M12 16.3h.01', 'stroke-width': '2.4' }],
    ],
    out: [
      ['path', { d: 'M13.5 4.5h6v6M19.5 4.5l-8.2 8.2' }],
      ['path', { d: 'M17.5 13.5v5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1h5' }],
    ],
    lock: [
      ['rect', { x: 5, y: 10.5, width: 14, height: 9.5, rx: 2.2 }],
      ['path', { d: 'M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5' }],
    ],
    close: [['path', { d: 'M6.5 6.5l11 11M17.5 6.5l-11 11' }]],
  };

  function svgIcon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    for (const [k, v] of Object.entries(STROKE)) svg.setAttribute(k, v);
    for (const [tag, attrs] of ICONS[name] || []) {
      const node = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      svg.appendChild(node);
    }
    return svg;
  }

  // ---------------------------------------------------------------- copy

  const bytes = (n) => (RDS.fmt?.bytes ? RDS.fmt.bytes(n) : '');
  const speed = (n) => (RDS.fmt?.speed ? RDS.fmt.speed(n) : '');
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const join = (...parts) => parts.filter(Boolean).join(' · ');

  const LOCAL_BTN = { label: 'Local Client', action: ACT.LOCAL };
  const LOCAL_PRIMARY = { label: 'Use Local Client', action: ACT.LOCAL };
  const RETRY_BTN = { label: 'Retry', action: ACT.RETRY };
  const CONNECT_BTN = { label: 'Connect Real-Debrid', action: ACT.LOGIN };
  const AUTH_CODES = new Set(['NO_AUTH', 'BAD_TOKEN']);

  // error.code → copy. `detail: true` also shows job.error.message (RD's own words).
  const ERRORS = {
    DEAD_MAGNET: {
      title: 'Real-Debrid can’t get this torrent',
      msg: 'The magnet looks dead or was rejected. Your torrent client may still find peers.',
      primary: LOCAL_PRIMARY,
    },
    RATE_LIMITED: {
      title: 'Real-Debrid is rate limiting',
      msg: 'Too many requests in a short time. Wait a few seconds, then retry.',
      primary: RETRY_BTN, secondary: LOCAL_BTN,
    },
    NOT_PREMIUM: {
      title: 'Premium account required',
      msg: 'Real-Debrid only serves torrents to premium accounts. Renew on real-debrid.com, or use your torrent client.',
      primary: LOCAL_PRIMARY, secondary: RETRY_BTN,
    },
    ACTIVE_LIMIT: {
      title: 'Too many active torrents',
      msg: 'Your Real-Debrid account reached its limit of active downloads. Remove some on real-debrid.com, then retry.',
      primary: RETRY_BTN, secondary: LOCAL_BTN,
    },
    INFRINGING: {
      title: 'Blocked by Real-Debrid',
      msg: 'Real-Debrid refuses to host this torrent.',
      primary: LOCAL_PRIMARY,
    },
    NETWORK: {
      title: 'Can’t reach Real-Debrid',
      msg: 'Check your connection, then retry.',
      primary: RETRY_BTN, secondary: LOCAL_BTN,
    },
    INVALID_MAGNET: {
      title: 'Not a valid magnet link',
      msg: 'This link has no BitTorrent info hash, so Real-Debrid can’t use it.',
      secondary: LOCAL_BTN,
    },
    DOWNLOAD_FAILED: {
      title: 'Download didn’t start',
      msg: 'The files are ready on Real-Debrid, but the browser download failed.',
      detail: true, primary: RETRY_BTN, secondary: LOCAL_BTN,
    },
    RD_ERROR: {
      title: 'Real-Debrid returned an error',
      msg: '',
      detail: true, primary: RETRY_BTN, secondary: LOCAL_BTN,
    },
    NO_AUTH: {
      title: 'Not signed in',
      msg: 'Connect your Real-Debrid account to continue.',
      primary: CONNECT_BTN, secondary: LOCAL_BTN,
    },
    BAD_TOKEN: {
      title: 'Session expired',
      msg: 'Reconnect your Real-Debrid account to continue.',
      primary: CONNECT_BTN, secondary: LOCAL_BTN,
    },
    // UI-side codes (content script / popup synthesise these; not in RDS.ERR).
    EXTENSION_GONE: {
      title: 'RD-Siphon was updated',
      msg: 'Reload this page to use it here, or open the magnet in your torrent client.',
      primary: LOCAL_PRIMARY,
    },
    JOB_GONE: {
      title: 'This request expired',
      msg: 'Real-Debrid lost track of it. Try again.',
      primary: RETRY_BTN, secondary: LOCAL_BTN,
    },
  };
  const ERROR_DEFAULT = {
    title: 'Something went wrong',
    msg: 'Try again, or use your torrent client.',
    detail: true, primary: RETRY_BTN, secondary: LOCAL_BTN,
  };

  function displayName(job) {
    const name = typeof job.name === 'string' ? job.name.trim() : '';
    if (name) return { text: name, hash: false };
    const hash = typeof job.hash === 'string' ? job.hash : '';
    return hash ? { text: hash, hash: true } : { text: '', hash: false };
  }

  function sizeMeta(job) {
    const files = Number.isFinite(job.fileCount) && job.fileCount > 1 ? plural(job.fileCount, 'file', 'files') : '';
    return join(bytes(job.bytes), files);
  }

  function progressOf(job) {
    const p = Number(job.progress);
    const seeders = Number.isFinite(job.seeders) && job.seeders > 0 ? plural(job.seeders, 'seeder', 'seeders') : '';
    if (job.status === 'magnet_conversion' || !Number.isFinite(p)) {
      return { value: null, left: 'Finding peers…', right: seeders };
    }
    const value = Math.max(0, Math.min(100, p));
    const pct = value > 0 && value < 1 ? '<1%' : `${Math.floor(value)}%`;
    return { value, left: pct, right: join(speed(job.speed), seeders) };
  }

  /** Everything the card shows for a job, as plain data. */
  function describe(job, ui) {
    const v = {
      phase: job.phase, tone: 'neutral', icon: 'spin', title: '', badge: '',
      meta: '', progress: null, msg: '', detail: '', primary: null, secondary: null,
    };
    const err = job.error && typeof job.error === 'object' ? job.error : null;
    const awaitingLogin = ui.loginRequested;

    switch (job.phase) {
      case PH.PROBING:
        v.title = 'Checking Real-Debrid…';
        v.meta = sizeMeta(job);
        break;

      case PH.NEEDS_AUTH: {
        const expired = err?.code === 'BAD_TOKEN';
        v.tone = 'warn';
        v.icon = awaitingLogin ? 'spin' : 'lock';
        v.title = awaitingLogin ? 'Waiting for approval…' : expired ? 'Session expired' : 'Sign in to Real-Debrid';
        v.msg = awaitingLogin
          ? 'Approve RD-Siphon in the new tab. This continues on its own.'
          : expired
            ? 'Reconnect your Real-Debrid account to check this torrent.'
            : 'Connect your Real-Debrid account to check this torrent.';
        v.primary = awaitingLogin ? { label: 'Reopen sign-in', action: ACT.LOGIN } : CONNECT_BTN;
        v.secondary = LOCAL_BTN;
        break;
      }

      case PH.CACHED:
        v.tone = 'ok';
        v.icon = 'bolt';
        v.title = 'Ready to download';
        v.badge = 'Cached on RD';
        v.meta = sizeMeta(job);
        v.primary = { label: 'Direct Download', action: ACT.DOWNLOAD };
        v.secondary = LOCAL_BTN;
        break;

      case PH.UNCACHED:
        v.tone = 'warn';
        v.icon = 'cloud';
        v.title = 'Not cached on Real-Debrid';
        v.meta = sizeMeta(job);
        v.progress = progressOf(job);
        v.primary = { label: 'Finish on RD & Auto-Download', action: ACT.WAIT };
        v.secondary = { label: 'Use Local Client', action: ACT.LOCAL };
        break;

      case PH.WAITING:
        v.tone = 'ok';
        v.icon = 'cloud';
        v.title = 'Finishing on Real-Debrid';
        v.meta = sizeMeta(job);
        v.progress = progressOf(job);
        v.msg = 'The download starts automatically.';
        if (ui.canHide) v.secondary = { label: 'Hide', action: HIDE };
        break;

      case PH.DOWNLOADING:
        v.title = 'Starting download…';
        v.meta = sizeMeta(job);
        break;

      case PH.DONE: {
        const n = Number.isFinite(job.linkCount) ? job.linkCount : job.fileCount;
        v.tone = 'ok';
        v.icon = 'check';
        v.title = 'Download started';
        v.meta = Number.isFinite(n) && n > 1 ? join(plural(n, 'file', 'files'), bytes(job.bytes)) : bytes(job.bytes);
        break;
      }

      case PH.LOCAL:
        v.tone = 'ok';
        v.icon = 'out';
        v.title = 'Sent to your torrent client';
        break;

      case PH.ERROR:
      default: {
        const code = err?.code || '';
        const copy = ERRORS[code] || ERROR_DEFAULT;
        const message = typeof err?.message === 'string' ? err.message.trim() : '';
        v.tone = 'danger';
        v.icon = 'alert';
        v.title = copy.title;
        v.msg = copy.msg;
        if (copy.detail && message && message !== copy.msg && message !== copy.title) v.detail = message;
        if (!v.msg && !v.detail) v.msg = 'Try again, or use your torrent client.';
        v.primary = copy.primary || null;
        v.secondary = copy.secondary || null;
        if (AUTH_CODES.has(code) && awaitingLogin) {
          v.tone = 'warn';
          v.icon = 'spin';
          v.title = 'Waiting for approval…';
          v.msg = 'Approve RD-Siphon in the new tab. This continues on its own.';
          v.primary = { label: 'Reopen sign-in', action: ACT.LOGIN };
        }
        if (job.phase !== PH.ERROR) {
          // Unknown phase from a newer background: say something neutral.
          v.tone = 'neutral';
          v.icon = 'spin';
          v.title = 'Working…';
          v.msg = '';
          v.detail = '';
          v.primary = null;
          v.secondary = null;
        }
        break;
      }
    }
    return v;
  }

  // ---------------------------------------------------------------- DOM

  function h(tag, className, attrs) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (attrs) for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    return node;
  }

  function setText(node, text) {
    const t = text || '';
    if (node.textContent !== t) node.textContent = t;
    node.hidden = !t;
  }

  // Split a long name so the CSS truncates its middle and keeps the end
  // (extension, episode number) visible: [shrinking head…][fixed tail].
  function splitName(text) {
    const chars = Array.from(text);
    if (chars.length <= 24) return [text, ''];
    const tail = Math.min(14, Math.floor(chars.length / 3));
    return [chars.slice(0, -tail).join(''), chars.slice(-tail).join('')];
  }

  function motion(node) {
    try {
      if (!node.isConnected) return null;
      if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return null;
      const cs = getComputedStyle(node);
      const dur = parseFloat(cs.getPropertyValue('--rds-dur')) || 220;
      if (dur < 20) return null;
      const easing = cs.getPropertyValue('--rds-ease').trim() || 'cubic-bezier(0.22, 1, 0.36, 1)';
      return { duration: dur, easing };
    } catch {
      return null;
    }
  }

  /**
   * @param {{ variant?: 'toast'|'inline', onAction?: (action: string) => void, onClose?: () => void }} opts
   */
  RDS.ui.createJobCard = function createJobCard({ variant = 'toast', onAction, onClose } = {}) {
    const isToast = variant !== 'inline';
    const canHide = typeof onClose === 'function';

    const el = h('div', `rds-card rds-card--${isToast ? 'toast' : 'inline'}`, {
      role: 'group',
      'aria-label': 'RD-Siphon',
      tabindex: '-1',
    });

    const live = h('div', 'rds-sr', { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });

    const head = h('div', 'rds-head');
    const icon = h('span', 'rds-icon');
    const title = h('p', 'rds-title');
    const badge = h('span', 'rds-badge');
    head.append(icon, title, badge);

    let closeBtn = null;
    if (isToast) {
      closeBtn = h('button', 'rds-close', { type: 'button', 'aria-label': 'Close', title: 'Close' });
      closeBtn.appendChild(svgIcon('close'));
      head.appendChild(closeBtn);
    }

    const body = h('div', 'rds-body');
    const name = h('p', 'rds-name');
    const nameA = h('span', 'rds-name-a');
    const nameB = h('span', 'rds-name-b');
    name.append(nameA, nameB);
    const meta = h('div', 'rds-meta');

    const progress = h('div', 'rds-progress');
    const track = h('div', 'rds-track', { role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-label': 'Progress on Real-Debrid' });
    const fill = h('div', 'rds-fill');
    track.appendChild(fill);
    const stats = h('div', 'rds-stats');
    const statsL = h('span');
    const statsR = h('span');
    stats.append(statsL, statsR);
    progress.append(track, stats);

    const notice = h('p', 'rds-notice');
    const msg = h('p', 'rds-msg');
    const detail = h('p', 'rds-detail');

    const actions = h('div', 'rds-actions');
    const primary = h('button', 'rds-btn rds-btn--primary', { type: 'button' });
    const secondary = h('button', 'rds-btn rds-btn--secondary', { type: 'button' });
    actions.append(primary, secondary);

    body.append(name, meta, progress, notice, msg, detail, actions);
    el.append(live, head, body);

    let job = null;
    let view = null;
    let iconKey = '';
    let loginRequested = false;
    let busy = false;
    let busyTimer = 0;
    let liveTimer = 0;
    let destroyed = false;

    function setBusy(on) {
      busy = on;
      clearTimeout(busyTimer);
      for (const b of [primary, secondary]) {
        if (on) b.setAttribute('aria-disabled', 'true');
        else b.removeAttribute('aria-disabled');
      }
      // Never leave the buttons dead if the background stays silent.
      if (on) busyTimer = setTimeout(() => setBusy(false), 6000);
    }

    function setButton(btn, spec) {
      if (!spec) {
        btn.hidden = true;
        btn._rdsAction = null;
        return;
      }
      btn.hidden = false;
      btn._rdsAction = spec.action;
      if (btn.textContent !== spec.label) btn.textContent = spec.label;
    }

    function onButton(event) {
      const action = event.currentTarget._rdsAction;
      if (!action || busy || destroyed) return;
      if (action === HIDE) {
        onClose?.();
        return;
      }
      if (action === ACT.LOGIN) {
        loginRequested = true;
        if (job) render(job);
      } else {
        setBusy(true);
      }
      try {
        onAction?.(action);
      } catch (e) {
        console.error('[RD-Siphon]', e);
      }
    }

    function onKey(event) {
      if (event.key === 'Escape' && isToast && canHide) {
        event.stopPropagation();
        event.preventDefault();
        onClose();
      }
    }

    primary.addEventListener('click', onButton);
    secondary.addEventListener('click', onButton);
    closeBtn?.addEventListener('click', () => {
      if (!destroyed) onClose?.();
    });
    el.addEventListener('keydown', onKey);

    function activeInside() {
      try {
        const root = el.getRootNode();
        const active = root && root.activeElement;
        return active && el.contains(active) ? active : null;
      } catch {
        return null;
      }
    }

    function render(j) {
      const v = describe(j, { loginRequested, canHide });
      const prev = view;
      view = v;

      el.dataset.phase = String(j.phase || '');
      el.dataset.tone = v.tone;

      if (v.icon !== iconKey) {
        iconKey = v.icon;
        icon.replaceChildren(svgIcon(v.icon));
      }
      setText(title, v.title);
      title.title = v.title;
      setText(badge, v.badge);

      const dn = displayName(j);
      const [a, b] = dn.hash ? [dn.text, ''] : splitName(dn.text);
      if (nameA.textContent !== a) nameA.textContent = a;
      if (nameB.textContent !== b) nameB.textContent = b;
      name.hidden = !dn.text;
      name.title = dn.text;
      name.classList.toggle('rds-is-hash', dn.hash);

      setText(meta, v.meta);

      if (v.progress) {
        progress.hidden = false;
        const indeterminate = v.progress.value == null;
        track.classList.toggle('rds-is-indeterminate', indeterminate);
        if (indeterminate) {
          fill.style.transform = '';
          track.removeAttribute('aria-valuenow');
          track.setAttribute('aria-valuetext', v.progress.left);
        } else {
          fill.style.transform = `scaleX(${(v.progress.value / 100).toFixed(4)})`;
          track.setAttribute('aria-valuenow', String(Math.floor(v.progress.value)));
          track.setAttribute('aria-valuetext', v.progress.left);
        }
        statsL.textContent = v.progress.left;
        statsR.textContent = v.progress.right;
      } else {
        progress.hidden = true;
      }

      setText(notice, typeof j.notice === 'string' ? j.notice : '');
      setText(msg, v.msg);
      setText(detail, v.detail);
      detail.title = v.detail;

      setButton(primary, v.primary);
      setButton(secondary, v.secondary);
      actions.hidden = !v.primary && !v.secondary;
      if (v.secondary && !v.primary) actions.dataset.solo = '';
      else delete actions.dataset.solo;

      // Announce state changes, not progress ticks. Deferred so the first
      // announcement lands after the card is in the document.
      const announce = [v.title, v.msg].filter(Boolean).join('. ');
      if (!prev || prev.title !== v.title || prev.msg !== v.msg) {
        clearTimeout(liveTimer);
        liveTimer = setTimeout(() => {
          if (!destroyed) live.textContent = announce;
        }, 120);
      }
      return prev;
    }

    function update(next) {
      if (destroyed || !next || typeof next !== 'object') return;
      if (next.phase !== PH.NEEDS_AUTH && !(next.phase === PH.ERROR && AUTH_CODES.has(next.error?.code))) {
        loginRequested = false;
      }
      const prevPhase = job?.phase;
      const hadView = !!view;
      const focused = activeInside();
      const before = hadView && el.isConnected ? el.getBoundingClientRect().height : 0;
      for (const anim of el.getAnimations?.() || []) anim.cancel();

      job = next;
      if (busy) setBusy(false);
      const prev = render(next);

      // Keep keyboard focus inside the card when the focused button disappears.
      if (focused && (focused.hidden || !focused.isConnected || (focused.closest && focused.closest('[hidden]')))) {
        const target = [primary, secondary].find((b) => !b.hidden) || closeBtn || el;
        try {
          target.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }

      if (!hadView) return;
      const m = motion(el);
      if (!m) return;
      const changed = prevPhase !== next.phase || prev?.title !== view.title;
      if (changed) {
        body.animate(
          [{ opacity: 0, transform: 'translateY(3px)' }, { opacity: 1, transform: 'none' }],
          { duration: m.duration, easing: m.easing },
        );
        title.animate([{ opacity: 0 }, { opacity: 1 }], { duration: m.duration, easing: m.easing });
      }
      const after = el.getBoundingClientRect().height;
      if (before && Math.abs(after - before) > 0.5) {
        el.classList.add('rds-is-resizing');
        const anim = el.animate(
          [{ height: `${before}px` }, { height: `${after}px` }],
          { duration: m.duration, easing: m.easing },
        );
        const done = () => el.classList.remove('rds-is-resizing');
        anim.onfinish = done;
        anim.oncancel = done;
      }
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      clearTimeout(busyTimer);
      clearTimeout(liveTimer);
      for (const anim of el.getAnimations?.({ subtree: true }) || []) anim.cancel();
      el.removeEventListener('keydown', onKey);
      el.remove();
    }

    return { el, update, destroy };
  };
})();
