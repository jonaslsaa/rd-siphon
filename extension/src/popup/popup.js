// RD-Siphon popup. Renders from chrome.storage (local: auth, user, settings,
// jobs; session: login) and re-renders on chrome.storage.onChanged. Every
// command goes to the background as an RDS.MSG message; the popup never talks
// to Real-Debrid itself. See docs/ARCHITECTURE.md, "Popup".
//
// Anything containing job or user data is built with createElement/textContent.
(() => {
  'use strict';

  const RDS = globalThis.RDS;
  const { KEYS, MSG, PHASE, ACTION } = RDS;

  const USER_MAX_AGE_MS = 10 * 60 * 1000; // refresh the cached GET /user after this
  const NOTE_MS = 4000; // inline "No magnet link…" notes fade after this
  const FINISHED_CARD_MS = 2600; // done/local cards linger this long
  const WARN_DAYS = 7;
  const TOKEN_URL = 'https://real-debrid.com/apitoken';

  /** Everything the popup renders. The auth object (tokens) is never kept: only whether it exists. */
  const state = {
    signedIn: false,
    user: null,
    settings: { ...RDS.DEFAULT_SETTINGS },
    jobs: {},
    login: null,
  };

  const app = document.getElementById('app');
  const ui = {}; // long-lived nodes
  let firstRender = true;

  // ---------------------------------------------------------------- helpers --

  /**
   * h('div', { class, text, on: { click }, hidden, ...attributes }, ...children)
   * Children that are strings become text nodes.
   */
  function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'hidden') el.hidden = true;
      else if (k === 'on') for (const [type, fn] of Object.entries(v)) el.addEventListener(type, fn);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat()) if (c != null && c !== false) el.append(c);
    return el;
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICONS = {
    clipboard:
      'M9 4.5h6M9 4.5A1.5 1.5 0 0 0 7.5 6v.5h9V6A1.5 1.5 0 0 0 15 4.5M7.5 5.5H6.5A1.5 1.5 0 0 0 5 7v12a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 19V7a1.5 1.5 0 0 0-1.5-1.5h-1',
    copy: 'M9.5 9h9A1.5 1.5 0 0 1 20 10.5v9a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 8 19.5v-9A1.5 1.5 0 0 1 9.5 9ZM5 15h-.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5',
    check: 'M5 12.5l4.5 4.5L19 7.5',
    x: 'M7 7l10 10M17 7L7 17',
    external: 'M14 4h6v6M20 4l-8.5 8.5M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10',
  };

  function icon(name, size = 16) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    for (const [k, v] of Object.entries({
      viewBox: '0 0 24 24',
      width: size,
      height: size,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.9,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
      focusable: 'false',
      class: 'pp-icon',
    }))
      svg.setAttribute(k, String(v));
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', ICONS[name]);
    svg.append(path);
    return svg;
  }

  function button(label, { kind = 'secondary', block = false, iconName, action, on, ...attrs } = {}) {
    return h(
      'button',
      {
        type: 'button',
        class: `pp-btn pp-btn--${kind}${block ? ' pp-btn--block' : ''}`,
        'data-action': action,
        on,
        ...attrs,
      },
      iconName ? icon(iconName) : null,
      h('span', { class: 'pp-btn-label', text: label }),
    );
  }

  function setLabel(btn, text) {
    btn.querySelector('.pp-btn-label').textContent = text;
  }

  /** Play the enter animation once (skipped on the very first frame). */
  function enter(el) {
    if (firstRender) return;
    el.classList.remove('pp-enter');
    void el.offsetWidth;
    el.classList.add('pp-enter');
    el.addEventListener('animationend', () => el.classList.remove('pp-enter'), { once: true });
  }

  /** Animate out, then remove. */
  function leave(el, done) {
    el.classList.add('pp-leave');
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      el.remove();
      done?.();
    };
    el.addEventListener('animationend', finish, { once: true });
    setTimeout(finish, 400); // reduced motion / hidden popup: animationend may never come
  }

  /** Visible, polite, self-clearing note. */
  function note(el, text, tone = 'muted', ms = NOTE_MS) {
    clearTimeout(el._timer);
    el.textContent = text;
    el.dataset.tone = tone;
    el.hidden = !text;
    if (text && ms) el._timer = setTimeout(() => (el.hidden = true), ms);
  }

  function plural(n, one, many) {
    return `${n} ${n === 1 ? one : many}`;
  }

  // -------------------------------------------------------------- messaging --

  async function send(type, args = {}) {
    try {
      const res = await chrome.runtime.sendMessage({ type, ...args });
      if (res && typeof res === 'object' && 'ok' in res) return res;
    } catch {
      /* worker unavailable; fall through */
    }
    return { ok: false, error: { code: 'NO_RESPONSE', message: 'RD-Siphon did not answer. Try again.' } };
  }

  const errorText = (res, fallback) => res?.error?.message || fallback;

  // ---------------------------------------------------------------- storage --

  function applyLocal(get) {
    if (get(KEYS.auth) !== undefined) state.signedIn = Boolean(get(KEYS.auth).value);
    if (get(KEYS.user) !== undefined) state.user = get(KEYS.user).value || null;
    if (get(KEYS.settings) !== undefined) state.settings = { ...RDS.DEFAULT_SETTINGS, ...(get(KEYS.settings).value || {}) };
    if (get(KEYS.jobs) !== undefined) state.jobs = get(KEYS.jobs).value || {};
  }

  async function loadState() {
    const [local, session] = await Promise.all([
      chrome.storage.local.get([KEYS.auth, KEYS.user, KEYS.settings, KEYS.jobs]).catch(() => ({})),
      chrome.storage.session.get(KEYS.login).catch(() => ({})),
    ]);
    applyLocal((key) => ({ value: local[key] }));
    state.login = session[KEYS.login] || null;
  }

  function onStorageChanged(changes, area) {
    let touched = false;
    if (area === 'local') {
      applyLocal((key) => {
        if (!(key in changes)) return undefined;
        touched = true;
        return { value: changes[key].newValue };
      });
    } else if (area === 'session' && KEYS.login in changes) {
      state.login = changes[KEYS.login].newValue || null;
      touched = true;
    }
    if (touched) render();
  }

  function maybeRefreshUser() {
    if (!state.signedIn) return;
    const age = Date.now() - (state.user?.fetched_at || 0);
    if (!state.user || age > USER_MAX_AGE_MS) void send(MSG.REFRESH_USER); // result arrives via storage
  }

  // ---------------------------------------------------------------- account --

  let account = null; // { key, el, update(), destroy?(), focus? }

  function accountKey() {
    if (state.signedIn) return 'in';
    if (state.login?.status === 'pending') return 'pending';
    return 'out';
  }

  function renderAccount() {
    const key = accountKey();
    if (account?.key !== key) {
      const hadFocus = ui.account.contains(document.activeElement);
      account?.destroy?.();
      account = { key, ...VIEWS[key]() };
      ui.account.replaceChildren(account.el);
      enter(account.el);
      if (hadFocus) account.focus?.focus();
    }
    account.update();
  }

  const VIEWS = {
    out: signedOutView,
    pending: pendingView,
    in: signedInView,
  };

  function signedOutView() {
    let localError = '';

    const connect = button('Connect Real-Debrid', {
      kind: 'primary',
      block: true,
      action: 'login',
      on: { click: onConnect },
    });
    const alert = h('p', { class: 'pp-alert', role: 'alert', hidden: true });

    // Private API token, collapsed.
    const input = h('input', {
      class: 'pp-input',
      type: 'password',
      id: 'pp-token',
      name: 'token',
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: 'Paste token',
      'aria-label': 'Private API token',
      'aria-describedby': 'pp-token-hint',
    });
    const save = h('button', { type: 'submit', class: 'pp-btn pp-btn--secondary', 'data-action': 'save-token' }, h('span', { class: 'pp-btn-label', text: 'Save' }));
    const tokenError = h('p', { class: 'pp-field-error', id: 'pp-token-error', role: 'alert', hidden: true });
    const form = h(
      'form',
      { class: 'pp-token-form', on: { submit: onSaveToken } },
      h('div', { class: 'pp-field-row' }, input, save),
      tokenError,
      h(
        'p',
        { class: 'pp-hint', id: 'pp-token-hint' },
        'Find it at ',
        h('a', { href: TOKEN_URL, target: '_blank', rel: 'noreferrer' }, 'real-debrid.com/apitoken'),
        '. It stays in this browser.',
      ),
    );
    const details = h(
      'details',
      { class: 'pp-details' },
      h('summary', { class: 'pp-summary' }, 'Or paste private API token'),
      form,
    );
    input.addEventListener('input', () => showTokenError(''));

    const el = h(
      'div',
      { class: 'pp-view pp-view--out' },
      h('h2', { class: 'pp-heading', text: 'Connect your account' }),
      h('p', {
        class: 'pp-lede',
        text: 'Sign in once and every magnet link you click goes to Real-Debrid first.',
      }),
      connect,
      alert,
      details,
    );

    function showTokenError(text) {
      tokenError.textContent = text;
      tokenError.hidden = !text;
      if (text) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
      input.setAttribute('aria-describedby', text ? 'pp-token-error pp-token-hint' : 'pp-token-hint');
    }

    async function onConnect() {
      localError = '';
      connect.disabled = true;
      setLabel(connect, 'Opening Real-Debrid…');
      const res = await send(MSG.LOGIN_START);
      connect.disabled = false;
      setLabel(connect, 'Connect Real-Debrid');
      if (!res.ok) {
        localError = errorText(res, 'Could not start the sign-in. Try again.');
        update();
        return;
      }
      // The session-storage change does this too; this avoids waiting for it.
      if (res.login) {
        state.login = res.login;
        render();
      }
    }

    async function onSaveToken(event) {
      event.preventDefault();
      const token = input.value.trim();
      if (!token) {
        showTokenError('Paste your token first.');
        input.focus();
        return;
      }
      showTokenError('');
      input.disabled = save.disabled = true;
      setLabel(save, 'Checking…');
      const res = await send(MSG.SET_TOKEN, { token });
      input.disabled = save.disabled = false;
      setLabel(save, 'Save');
      if (!res.ok) {
        showTokenError(errorText(res, 'That token was not accepted.'));
        input.focus();
        input.select();
        return;
      }
      input.value = '';
      // storage.onChanged switches to the signed-in view.
    }

    function update() {
      const loginError = state.login?.status === 'error' ? state.login.error || 'Sign-in failed. Try again.' : '';
      const text = localError || loginError;
      alert.textContent = text;
      alert.hidden = !text;
    }

    return { el, update, focus: connect };
  }

  function pendingView() {
    let timer = 0;
    let copiedTimer = 0;

    const codeText = h('span', { class: 'pp-code-text' });
    const codeHint = h('span', { class: 'pp-code-hint' }, icon('copy'), h('span', { text: 'Copy' }));
    const code = h(
      'button',
      { type: 'button', class: 'pp-code', 'data-action': 'copy-code', title: 'Click to copy', on: { click: onCopy } },
      codeText,
      codeHint,
    );
    const link = h('a', { class: 'pp-link', target: '_blank', rel: 'noreferrer' });
    const countdown = h('span', { class: 'pp-countdown' });
    const cancel = button('Cancel', { kind: 'ghost', action: 'cancel-login', on: { click: onCancel } });
    const alert = h('p', { class: 'pp-alert', role: 'alert', hidden: true });

    const el = h(
      'div',
      { class: 'pp-view pp-view--pending' },
      h('h2', { class: 'pp-heading', text: 'Approve in the Real-Debrid tab' }),
      h('p', { class: 'pp-lede' }, 'If it asks for a code, enter this one at ', link, '.'),
      code,
      h('div', { class: 'pp-row pp-row--between' }, countdown, cancel),
      alert,
    );

    function expired() {
      return !(state.login?.expires_at > Date.now());
    }

    function tick() {
      const left = Math.max(0, Math.round(((state.login?.expires_at || 0) - Date.now()) / 1000));
      if (left > 0) {
        const m = Math.floor(left / 60);
        const s = String(left % 60).padStart(2, '0');
        countdown.textContent = `Expires in ${m}:${s}`;
        countdown.dataset.tone = left <= 60 ? 'warn' : 'muted';
      } else {
        countdown.textContent = 'Code expired';
        countdown.dataset.tone = 'warn';
        clearInterval(timer);
        timer = 0;
      }
      setLabel(cancel, left > 0 ? 'Cancel' : 'Start again');
      code.disabled = left <= 0;
    }

    async function onCopy() {
      const value = state.login?.user_code;
      if (!value) return;
      try {
        await navigator.clipboard.writeText(value);
      } catch {
        return;
      }
      code.classList.add('is-copied');
      codeHint.replaceChildren(icon('check'), h('span', { text: 'Copied' }));
      clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        code.classList.remove('is-copied');
        codeHint.replaceChildren(icon('copy'), h('span', { text: 'Copy' }));
      }, 1600);
    }

    async function onCancel() {
      cancel.disabled = true;
      const restart = expired();
      const res = await send(restart ? MSG.LOGIN_START : MSG.LOGIN_CANCEL);
      cancel.disabled = false;
      if (!res.ok) {
        alert.textContent = errorText(res, restart ? 'Could not start the sign-in. Try again.' : 'Could not cancel. Try again.');
        alert.hidden = false;
        return;
      }
      state.login = restart ? res.login || state.login : null;
      render();
    }

    function update() {
      const login = state.login || {};
      codeText.textContent = login.user_code || '';
      code.setAttribute('aria-label', `Copy code ${(login.user_code || '').split('').join(' ')}`);
      const url = typeof login.verification_url === 'string' && /^https:\/\//i.test(login.verification_url) ? login.verification_url : 'https://real-debrid.com/device';
      link.href = url;
      link.textContent = url.replace(/^https:\/\//i, '').replace(/\/$/, '');
      tick();
      if (!timer && !expired()) timer = setInterval(tick, 1000);
    }

    return {
      el,
      update,
      focus: code,
      destroy() {
        clearInterval(timer);
        clearTimeout(copiedTimer);
      },
    };
  }

  function accountLine(user) {
    if (!user) return { text: 'Loading account…', tone: 'muted' };
    if (user.type === 'premium') {
      const days = RDS.fmt.days(user.premium);
      if (days >= 1) return { text: `Premium · ${plural(days, 'day', 'days')} left`, tone: days < WARN_DAYS ? 'warn' : 'ok' };
      if (user.premium > 0) return { text: 'Premium · less than a day left', tone: 'warn' };
      return { text: 'Premium expired', tone: 'warn' };
    }
    // RD reports type 'free' both for never-premium accounts and lapsed ones;
    // a past expiration date tells them apart.
    const exp = Date.parse(user.expiration);
    if (Number.isFinite(exp) && exp > Date.UTC(2005, 0, 1) && exp < Date.now()) return { text: 'Premium expired', tone: 'warn' };
    return { text: 'Free account', tone: 'warn' };
  }

  function signedInView() {
    const avatar = h('span', { class: 'pp-avatar', 'aria-hidden': 'true' });
    const name = h('p', { class: 'pp-username' });
    const line = h('p', { class: 'pp-plan' });
    const hint = h('p', { class: 'pp-hint', text: 'Torrents on Real-Debrid need a premium account.', hidden: true });
    const disconnect = button('Disconnect', { kind: 'ghost', action: 'logout', on: { click: onDisconnect } });
    const alert = h('p', { class: 'pp-alert', role: 'alert', hidden: true });

    const el = h(
      'div',
      { class: 'pp-view pp-view--in' },
      h('div', { class: 'pp-row' }, avatar, h('div', { class: 'pp-who' }, name, line), disconnect),
      hint,
      alert,
    );

    async function onDisconnect() {
      disconnect.disabled = true;
      const res = await send(MSG.LOGOUT);
      disconnect.disabled = false;
      if (!res.ok) {
        alert.textContent = errorText(res, 'Could not disconnect. Try again.');
        alert.hidden = false;
      }
    }

    function update() {
      const user = state.user;
      const username = user?.username || 'Connected';
      name.textContent = username;
      name.title = username;
      avatar.textContent = (user?.username || '✓').slice(0, 1).toUpperCase();
      const { text, tone } = accountLine(user);
      line.textContent = text;
      line.dataset.tone = tone;
      hint.hidden = !(user && user.type !== 'premium');
    }

    return { el, update, focus: disconnect };
  }

  // --------------------------------------------------------------- settings --

  function buildSettings() {
    const input = h('input', {
      type: 'checkbox',
      role: 'switch',
      class: 'pp-switch',
      id: 'pp-auto',
      'aria-describedby': 'pp-auto-desc',
    });
    input.addEventListener('change', async () => {
      const autoDownload = input.checked;
      state.settings = { ...state.settings, autoDownload };
      const res = await send(MSG.SET_SETTINGS, { patch: { autoDownload } });
      if (!res.ok) {
        state.settings = { ...state.settings, autoDownload: !autoDownload };
        input.checked = !autoDownload;
        note(ui.settingsNote, errorText(res, 'Could not save the setting.'), 'danger');
      }
    });
    ui.autoDownload = input;
    ui.settingsNote = h('p', { class: 'pp-note', role: 'status', hidden: true });
    return h(
      'section',
      { class: 'pp-card pp-settings', 'aria-label': 'Settings' },
      h(
        'div',
        { class: 'pp-row pp-row--between' },
        h('label', { class: 'pp-label', for: 'pp-auto', text: 'Auto-download when cached' }),
        input,
      ),
      h('p', {
        class: 'pp-hint',
        id: 'pp-auto-desc',
        text: 'Starts the download at once when Real-Debrid already has the file.',
      }),
      ui.settingsNote,
    );
  }

  function renderSettings() {
    ui.autoDownload.checked = Boolean(state.settings.autoDownload);
  }

  // -------------------------------------------------------------- clipboard --

  let card = null; // { view, client, hash, magnet, jobId, timer, el }

  function buildClipboard() {
    ui.clipboardBtn = button('Check Clipboard', {
      kind: 'secondary',
      block: true,
      iconName: 'clipboard',
      action: 'check-clipboard',
      on: { click: onCheckClipboard },
    });
    ui.clipboardNote = h('p', { class: 'pp-note', role: 'status', hidden: true });
    ui.cardSlot = h('div', { class: 'pp-card-slot' });
    return h('section', { class: 'pp-clipboard', 'aria-label': 'Clipboard' }, ui.clipboardBtn, ui.clipboardNote, ui.cardSlot);
  }

  async function readClipboard() {
    try {
      if (navigator.clipboard?.readText) return await navigator.clipboard.readText();
    } catch {
      /* fall back below */
    }
    // Fallback: paste into a hidden textarea (works with the clipboardRead permission).
    const previous = document.activeElement;
    const ta = h('textarea', { class: 'pp-offscreen', 'aria-hidden': 'true', tabindex: '-1' });
    document.body.append(ta);
    ta.focus();
    let ok = false;
    try {
      ok = document.execCommand('paste');
    } catch {
      ok = false;
    }
    const text = ta.value;
    ta.remove();
    previous?.focus?.();
    if (!ok) throw new Error('clipboard unavailable');
    return text;
  }

  async function onCheckClipboard() {
    let text;
    try {
      text = await readClipboard();
    } catch {
      note(ui.clipboardNote, 'Could not read the clipboard.', 'danger');
      return;
    }
    const found = RDS.magnet.find(text);
    if (!found) {
      note(ui.clipboardNote, 'No magnet link in the clipboard', 'muted');
      return;
    }
    note(ui.clipboardNote, '');
    showCard(found);
  }

  function isLive(job) {
    return job && job.phase !== PHASE.DONE && job.phase !== PHASE.LOCAL && job.phase !== PHASE.ERROR;
  }

  function showCard(found) {
    // Same magnet already on screen and still going: just draw attention to it.
    if (card && card.hash === found.hash && isLive(card.job)) {
      enter(card.el);
      return;
    }
    closeCard();

    const current = { hash: found.hash, magnet: found.magnet, jobId: null, job: null, timer: 0, gone: false };
    current.view = RDS.ui.createJobCard({
      variant: 'inline',
      onAction: (action) => onCardAction(current, action),
      onClose: () => dismissCard(current),
    });
    current.el = h('div', { class: 'pp-card-wrap' }, current.view.el);
    current.client = RDS.connectJob({
      onJob(job) {
        if (card !== current) return;
        current.job = job;
        current.jobId = job.id;
        current.view.update(job);
        clearTimeout(current.timer);
        if (job.phase === PHASE.DONE || job.phase === PHASE.LOCAL) {
          current.timer = setTimeout(() => card === current && closeCard(), FINISHED_CARD_MS);
        }
        renderWaiting(); // the card's own job is not listed twice
      },
      onGone() {
        if (card !== current) return;
        current.gone = true;
        if (isLive(current.job) && current.job.phase !== PHASE.WAITING) {
          current.view.update({
            ...current.job,
            phase: PHASE.ERROR,
            error: { code: RDS.ERR.NETWORK, message: 'Lost contact with RD-Siphon. Try again.' },
          });
        } else {
          closeCard();
        }
      },
    });
    card = current;

    // Render something at once; the background's first update replaces it.
    const now = Date.now();
    current.job = {
      id: '',
      magnet: found.magnet,
      hash: found.hash,
      name: found.name || found.hash,
      source: 'clipboard',
      phase: PHASE.PROBING,
      torrentId: null,
      createdAt: now,
      updatedAt: now,
    };
    current.view.update(current.job);
    ui.cardSlot.replaceChildren(current.el);
    enter(current.el);
    current.client.capture(found.magnet, 'clipboard');
  }

  function onCardAction(current, action) {
    if (card !== current) return;
    if (action === ACTION.DISMISS) return dismissCard(current);
    if (action === ACTION.RETRY && current.gone) {
      // The port is gone for good (extension reloaded, job unknown): start over.
      closeCard();
      showCard({ hash: current.hash, magnet: current.magnet, name: current.job?.name });
      return;
    }
    current.client.action(action);
    if (action === ACTION.LOCAL) void send(MSG.OPEN_LOCAL, { magnet: current.magnet });
  }

  function dismissCard(current) {
    if (card !== current) return;
    current.client.action(ACTION.DISMISS);
    closeCard();
  }

  /** Remove the card. Closing the port dismisses a job still in a transient phase. */
  function closeCard() {
    if (!card) return;
    const current = card;
    card = null;
    clearTimeout(current.timer);
    current.client.close();
    leave(current.el, () => current.view.destroy());
    renderWaiting();
  }

  // ---------------------------------------------------------------- waiting --

  const rows = new Map(); // jobId → { el, name, bar, fill, meta, pct, cancel }

  function buildWaiting() {
    ui.waitingCount = h('span', { class: 'pp-count' });
    ui.waitingList = h('ul', { class: 'pp-jobs', role: 'list' });
    ui.waiting = h(
      'section',
      { class: 'pp-card pp-waiting', 'aria-labelledby': 'pp-waiting-title', hidden: true },
      h('h2', { class: 'pp-section-title', id: 'pp-waiting-title' }, 'Waiting on Real-Debrid', ui.waitingCount),
      ui.waitingList,
    );
    return ui.waiting;
  }

  function jobName(job) {
    return job.name || job.hash || 'Unnamed torrent';
  }

  function createRow(job) {
    const row = {};
    row.name = h('span', { class: 'pp-job-name' });
    row.cancel = h(
      'button',
      { type: 'button', class: 'pp-icon-btn', 'data-action': 'cancel-job', on: { click: () => cancelJob(job.id, row) } },
      icon('x', 15),
    );
    row.fill = h('span', { class: 'pp-bar-fill' });
    row.bar = h('span', { class: 'pp-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100' }, row.fill);
    row.meta = h('span', { class: 'pp-job-meta' });
    row.pct = h('span', { class: 'pp-job-pct' });
    row.el = h(
      'li',
      { class: 'pp-job', 'data-job-id': job.id },
      h('div', { class: 'pp-job-top' }, row.name, row.cancel),
      row.bar,
      h('div', { class: 'pp-job-bottom' }, row.meta, row.pct),
    );
    return row;
  }

  function updateRow(row, job) {
    const name = jobName(job);
    if (row.name.textContent !== name) {
      row.name.textContent = name;
      row.name.title = name;
      row.cancel.setAttribute('aria-label', `Cancel ${name}`);
      row.cancel.title = 'Cancel and remove from Real-Debrid';
      row.bar.setAttribute('aria-label', `Progress of ${name}`);
    }
    const progress = Math.max(0, Math.min(100, Number(job.progress) || 0));
    row.fill.style.transform = `scaleX(${progress / 100})`;
    row.bar.setAttribute('aria-valuenow', String(Math.round(progress)));

    const parts = [];
    if (job.notice) parts.push(job.notice);
    else if (job.status === 'magnet_conversion') parts.push('Finding peers…');
    else if (job.status === 'queued') parts.push('Queued');
    const speed = RDS.fmt.speed(job.speed);
    if (speed) parts.push(speed);
    if (Number.isFinite(job.seeders)) parts.push(plural(job.seeders, 'seeder', 'seeders'));
    row.meta.textContent = parts.join(' · ');
    row.pct.textContent = `${Math.floor(progress)}%`;
  }

  async function cancelJob(jobId, row) {
    row.cancel.disabled = true;
    row.el.classList.add('is-busy');
    const res = await send(MSG.JOB_CANCEL, { jobId });
    if (!res.ok) {
      row.cancel.disabled = false;
      row.el.classList.remove('is-busy');
      row.meta.textContent = errorText(res, 'Could not cancel. Try again.');
    }
    // On success the job disappears from storage and renderWaiting removes the row.
  }

  function renderWaiting() {
    const jobs = Object.values(state.jobs || {})
      .filter((j) => j && j.phase === PHASE.WAITING && j.id !== card?.jobId)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

    const keep = new Set(jobs.map((j) => j.id));
    for (const [id, row] of rows) {
      if (keep.has(id)) continue;
      rows.delete(id);
      if (firstRender || ui.waiting.hidden) row.el.remove();
      else leave(row.el);
    }

    let prev = null;
    for (const job of jobs) {
      let row = rows.get(job.id);
      if (!row) {
        row = createRow(job);
        rows.set(job.id, row);
        enter(row.el);
      }
      updateRow(row, job);
      // Keep DOM order without re-inserting nodes that are already in place.
      const want = prev ? prev.nextElementSibling : ui.waitingList.firstElementChild;
      if (want !== row.el) {
        if (prev) prev.after(row.el);
        else ui.waitingList.prepend(row.el);
      }
      prev = row.el;
    }

    const wasHidden = ui.waiting.hidden;
    ui.waiting.hidden = jobs.length === 0;
    ui.waitingCount.textContent = jobs.length > 1 ? String(jobs.length) : '';
    if (wasHidden && !ui.waiting.hidden) enter(ui.waiting);
  }

  // ------------------------------------------------------------------ shell --

  function adoptStyles() {
    const sheets = [];
    for (const css of [RDS.ui?.tokensCSS, RDS.ui?.jobCardCSS]) {
      if (typeof css !== 'string' || !css) continue;
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      sheets.push(sheet);
    }
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, ...sheets];
  }

  function build() {
    ui.account = h('section', { class: 'pp-card pp-account', 'aria-label': 'Account' });
    app.replaceChildren(
      h(
        'header',
        { class: 'pp-header' },
        h('img', { class: 'pp-logo', src: chrome.runtime.getURL('icons/icon.svg'), alt: '', width: '22', height: '22' }),
        h('h1', { class: 'pp-title', text: 'RD-Siphon' }),
      ),
      ui.account,
      buildSettings(),
      buildClipboard(),
      buildWaiting(),
    );
  }

  function render() {
    renderAccount();
    renderSettings();
    renderWaiting();
  }

  async function boot() {
    adoptStyles();
    build();
    chrome.storage.onChanged.addListener(onStorageChanged);
    try {
      await loadState();
    } catch {
      /* render the defaults */
    }
    // First frame comes from storage, then the content is revealed.
    render();
    firstRender = false;
    app.removeAttribute('aria-busy');
    requestAnimationFrame(() => app.classList.add('is-ready'));
    maybeRefreshUser();
  }

  boot();
})();
