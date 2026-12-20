// Content script: intercepts magnet clicks and shows the job toast.
// Runs in every frame at document_start (classic script, isolated world).
// Must never throw into the page and must tolerate being injected twice.
(() => {
  const RDS = globalThis.RDS;
  if (!RDS?.magnet || !RDS.ui?.createJobCard || !RDS.connectJob) return;
  // Double-injection guard. A previous instance whose extension context died
  // (extension reloaded) steps aside instead of blocking us.
  const previous = globalThis.__rdsContentScript;
  if (previous && previous.alive()) return;
  try {
    previous?.teardown();
  } catch {
    /* ignore */
  }
  globalThis.__rdsContentScript = { alive: () => alive(), teardown: () => teardown() };

  const PH = RDS.PHASE;
  const ACT = RDS.ACTION;
  const AUTO_DISMISS_MS = 4000;
  const FINISHED = new Set([PH.DONE, PH.LOCAL]);
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const XLINK_NS = 'http://www.w3.org/1999/xlink';

  const isTop = (() => {
    try {
      return window.top === window;
    } catch {
      return false;
    }
  })();

  function alive() {
    try {
      return !!chrome.runtime?.id;
    } catch {
      return false;
    }
  }

  function safe(fn) {
    return function (...args) {
      try {
        return fn.apply(this, args);
      } catch (e) {
        try {
          console.debug('[RD-Siphon]', e);
        } catch {
          /* ignore */
        }
      }
    };
  }

  // ------------------------------------------------------------ interception

  /** Nearest <a>/<area> (HTML or SVG) on the event path, with its raw href. */
  function findLink(event) {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
    for (const node of path) {
      if (!node || node.nodeType !== 1) continue;
      const tag = node.localName;
      if (tag !== 'a' && tag !== 'area') continue;
      if (node.namespaceURI === SVG_NS) {
        const href = node.getAttribute('href') || node.getAttributeNS(XLINK_NS, 'href');
        if (href) return href;
      } else if (node.hasAttribute('href')) {
        return node.href || node.getAttribute('href');
      }
    }
    return null;
  }

  const onPointerActivate = safe((event) => {
    if (event.type === 'click' ? event.button !== 0 : event.button !== 1) return;
    if (event.shiftKey) return; // Shift+Click: let the browser hand it to the OS torrent client
    if (!alive()) return teardown(); // extension reloaded: fall through to the browser
    const href = findLink(event);
    if (!href) return;
    const parsed = RDS.magnet.parse(href);
    if (!parsed) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    openToast(parsed, 'click');
  });

  // Window capture runs before any page listener on document or below.
  window.addEventListener('click', onPointerActivate, true);
  window.addEventListener('auxclick', onPointerActivate, true);

  // ------------------------------------------------------------ messages

  const onMessage = safe((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return;
    if (sender && sender.id && sender.id !== chrome.runtime.id) return;
    if (msg.type === RDS.MSG.PING) {
      sendResponse({ ok: true, top: isTop });
      return;
    }
    if (msg.type === RDS.MSG.START_IN_TAB) {
      if (!isTop) return; // other frames stay silent so the top frame answers
      const parsed = RDS.magnet.parse(msg.magnet);
      if (!parsed) {
        sendResponse({ ok: false, error: { code: RDS.ERR.INVALID_MAGNET, message: 'Not a magnet link' } });
        return;
      }
      openToast(parsed, msg.source || 'menu');
      sendResponse({ ok: true });
    }
  });

  try {
    chrome.runtime.onMessage.addListener(onMessage);
  } catch {
    /* context already invalid */
  }

  let tornDown = false;
  function teardown() {
    if (tornDown) return;
    tornDown = true;
    window.removeEventListener('click', onPointerActivate, true);
    window.removeEventListener('auxclick', onPointerActivate, true);
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch {
      /* invalid context */
    }
  }

  // ------------------------------------------------------------ toast host

  const HOST_STYLE = [
    'all: initial',
    'display: block',
    'position: fixed',
    'inset: auto 16px 16px auto',
    'width: auto',
    'height: auto',
    'max-width: none',
    'max-height: none',
    'margin: 0',
    'padding: 0',
    'border: 0',
    'background: transparent',
    'overflow: visible',
    'z-index: 2147483647',
    'pointer-events: none',
    'transform: none',
    'filter: none',
    'opacity: 1',
    'visibility: visible',
  ]
    .map((d) => `${d} !important`)
    .join('; ');

  const LAYOUT_CSS = `
.rds-stack {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 10px;
  pointer-events: none;
  font-family: var(--rds-font);
}
.rds-toast { pointer-events: auto; max-width: calc(100vw - 32px); }
`;

  let host = null;
  let shadow = null;
  let stack = null;
  let observer = null;
  let reattachTimes = [];
  let styledWith = null;
  const toasts = new Map(); // hash → Toast

  function sheet(css) {
    const s = new CSSStyleSheet();
    s.replaceSync(css);
    return s;
  }

  function reducedMotion() {
    try {
      return !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    } catch {
      return false;
    }
  }

  function anim(node, frames, duration) {
    if (reducedMotion() || typeof node.animate !== 'function') return null;
    return node.animate(frames, { duration, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'both' });
  }

  function buildHost() {
    host = document.createElement('rds-siphon-toasts');
    host.setAttribute('style', HOST_STYLE);
    host.setAttribute('popover', 'manual');
    shadow = host.attachShadow({ mode: 'closed' });
    stack = document.createElement('div');
    stack.className = 'rds-stack';
    // Keep our clicks and keys from reaching page handlers (shortcuts, "click outside").
    for (const type of ['click', 'auxclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'keydown', 'keyup', 'keypress', 'focusin', 'focusout', 'wheel', 'touchstart']) {
      stack.addEventListener(type, (e) => e.stopPropagation());
    }
    shadow.appendChild(stack);
  }

  function raise() {
    if (!host?.isConnected || typeof host.showPopover !== 'function') return;
    try {
      const open = host.matches(':popover-open');
      if (open && shadow?.activeElement) return; // re-raising would yank focus out of a toast
      if (open) host.hidePopover();
      host.showPopover(); // re-entering the top layer puts us above anything opened since
    } catch {
      /* falls back to z-index */
    }
  }

  /** Attach the host (lazily). Returns false while the document has no root yet. */
  function attach() {
    const root = document.documentElement;
    if (!root) return false;
    if (!host) buildHost();
    if (styledWith !== RDS.ui.tokensCSS) {
      // (Re)built when the tokens change, which only the dev preview does.
      styledWith = RDS.ui.tokensCSS;
      shadow.adoptedStyleSheets = [sheet(styledWith || ''), sheet(RDS.ui.jobCardCSS || ''), sheet(LAYOUT_CSS)];
    }
    if (host.parentNode !== root) root.appendChild(host);
    raise();
    watch();
    return true;
  }

  // Pages sometimes remove nodes they do not know from <html>; put ours back.
  function watch() {
    if (!observer) {
      observer = new MutationObserver(
        safe(() => {
          if (!toasts.size || !host || host.isConnected) return;
          const now = Date.now();
          reattachTimes = reattachTimes.filter((t) => now - t < 10000);
          if (reattachTimes.length >= 20) return; // the page is fighting us; stop
          reattachTimes.push(now);
          attach();
        }),
      );
    }
    observer.disconnect();
    observer.observe(document, { childList: true });
    if (document.documentElement) observer.observe(document.documentElement, { childList: true });
  }

  function detachIfEmpty() {
    if (toasts.size || !host) return;
    observer?.disconnect();
    try {
      if (host.matches(':popover-open')) host.hidePopover();
    } catch {
      /* ignore */
    }
    host.remove();
  }

  function whenRootReady(fn) {
    if (document.documentElement) return fn();
    const mo = new MutationObserver(() => {
      if (!document.documentElement) return;
      mo.disconnect();
      safe(fn)();
    });
    mo.observe(document, { childList: true });
  }

  /** FLIP the stack's toasts across a layout change so nothing jumps. */
  function flip(mutate) {
    if (!stack || reducedMotion()) return mutate();
    const kids = [...stack.children];
    const first = new Map(kids.map((k) => [k, k.getBoundingClientRect().top]));
    mutate();
    for (const k of stack.children) {
      if (!first.has(k) || k._rdsLeaving) continue;
      const dy = first.get(k) - k.getBoundingClientRect().top;
      if (Math.abs(dy) > 0.5) anim(k, [{ transform: `translateY(${dy}px)` }, { transform: 'none' }], 240);
    }
  }

  // ------------------------------------------------------------ toasts

  function openToast(parsed, source) {
    const existing = toasts.get(parsed.hash);
    if (existing && !FINISHED.has(existing.job?.phase)) {
      existing.focus();
      return existing;
    }
    if (existing) existing.close({ immediate: true });

    const t = createToast(parsed, source);
    toasts.set(parsed.hash, t);
    whenRootReady(() => {
      if (t.closed) return;
      if (!attach()) return;
      flip(() => stack.appendChild(t.wrap));
      anim(t.wrap, [
        { opacity: 0, transform: 'translateY(14px) scale(0.97)' },
        { opacity: 1, transform: 'none' },
      ], 280);
    });
    return t;
  }

  function createToast(parsed, source) {
    const wrap = document.createElement('div');
    wrap.className = 'rds-toast';

    const t = {
      hash: parsed.hash,
      magnet: parsed.magnet,
      source,
      job: null,
      client: null,
      gone: false,
      closed: false,
      wrap,
      card: null,
      focus,
      close,
    };

    t.card = RDS.ui.createJobCard({
      variant: 'toast',
      onAction: safe((action) => onAction(t, action)),
      onClose: safe(() => close()),
    });
    wrap.appendChild(t.card.el);

    // Auto-dismiss of finished states, paused while hovered or focused.
    let timer = 0;
    let remaining = AUTO_DISMISS_MS;
    let startedAt = 0;
    let hovered = false;

    // Keyboard focus pauses the timer; focus left behind by a mouse click does not,
    // or a clicked "Direct Download" would keep its "Download started" toast forever.
    function keyboardFocused() {
      try {
        const active = shadow?.activeElement;
        return !!active && wrap.contains(active) && active.matches(':focus-visible');
      } catch {
        return false;
      }
    }

    function armTimer() {
      clearTimeout(timer);
      timer = 0;
      if (t.closed || !FINISHED.has(t.job?.phase) || hovered || keyboardFocused()) return;
      startedAt = Date.now();
      timer = setTimeout(() => close(), remaining);
    }
    function pauseTimer() {
      if (!timer) return;
      clearTimeout(timer);
      timer = 0;
      remaining = Math.max(1200, remaining - (Date.now() - startedAt));
    }
    wrap.addEventListener('pointerenter', () => {
      hovered = true;
      pauseTimer();
    });
    wrap.addEventListener('pointerleave', () => {
      hovered = false;
      armTimer();
    });
    wrap.addEventListener('focusin', () => {
      if (keyboardFocused()) pauseTimer();
    });
    wrap.addEventListener('focusout', (e) => {
      if (e.relatedTarget && wrap.contains(e.relatedTarget)) return;
      setTimeout(() => !timer && armTimer(), 0);
    });

    function show(job) {
      const wasFinished = FINISHED.has(t.job?.phase);
      t.job = job;
      t.card.update(job);
      if (FINISHED.has(job.phase) && !wasFinished) {
        remaining = AUTO_DISMISS_MS;
        armTimer();
      } else if (!FINISHED.has(job.phase)) {
        clearTimeout(timer);
        timer = 0;
      }
    }
    t.show = show;

    function focus() {
      raise();
      try {
        t.card.el.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
      anim(t.card.el, [{ transform: 'scale(1)' }, { transform: 'scale(1.025)' }, { transform: 'scale(1)' }], 300);
    }

    function close({ immediate = false } = {}) {
      if (t.closed) return;
      t.closed = true;
      clearTimeout(timer);
      const phase = t.job?.phase;
      try {
        // A job in `waiting`/`downloading` must survive its toast: just drop the port.
        if (t.client && !t.gone && t.job?.id && RDS.TRANSIENT_PHASES.includes(phase)) t.client.action(ACT.DISMISS);
      } catch {
        /* ignore */
      }
      try {
        t.client?.close();
      } catch {
        /* ignore */
      }
      if (toasts.get(t.hash) === t) toasts.delete(t.hash);

      const finish = () => {
        if (wrap.isConnected) flip(() => wrap.remove());
        t.card.destroy();
        detachIfEmpty();
      };
      if (immediate || !wrap.isConnected) return finish();
      wrap._rdsLeaving = true;
      wrap.style.pointerEvents = 'none';
      const a = anim(wrap, [
        { opacity: 1, transform: 'none' },
        { opacity: 0, transform: 'translateX(10px) scale(0.98)' },
      ], 180);
      if (a) a.finished.then(finish, finish);
      else finish();
    }

    // Instant feedback before the background answers, then connect.
    show({
      id: '',
      magnet: parsed.magnet,
      hash: parsed.hash,
      name: parsed.name,
      source,
      phase: PH.PROBING,
      torrentId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    connect(t);
    return t;
  }

  function connect(t) {
    t.gone = false;
    t.client = RDS.connectJob({
      onJob: safe((job) => {
        if (t.closed || !job) return;
        t.show(job);
      }),
      onGone: safe(() => {
        if (t.closed) return;
        t.gone = true;
        const phase = t.job?.phase;
        if (FINISHED.has(phase) || phase === PH.ERROR) return;
        const code = alive() ? 'JOB_GONE' : 'EXTENSION_GONE';
        t.show({ ...(t.job || {}), phase: PH.ERROR, error: { code, message: '' } });
      }),
    });
    t.client.capture(t.magnet, t.source);
  }

  function onAction(t, action) {
    if (t.closed) return;
    if (action === ACT.LOCAL) {
      const magnet = t.job?.magnet || t.magnet;
      if (!t.gone) t.client.action(ACT.LOCAL);
      // Programmatic navigation fires no click, so the interceptor is not re-entered.
      window.location.href = magnet;
      if (t.gone) t.show({ ...(t.job || {}), phase: PH.LOCAL, error: undefined });
      return;
    }
    if (t.gone) {
      if (action === ACT.RETRY && alive()) {
        t.show({ ...(t.job || {}), phase: PH.PROBING, error: undefined, notice: undefined });
        connect(t);
      }
      return;
    }
    t.client.action(action);
  }
})();
