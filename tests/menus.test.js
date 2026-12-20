// Context menus + a smoke test of the sw.js router, with in-file chrome fakes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/src/shared/protocol.js';
import '../extension/src/shared/util.js';
import { setupMenus, handleMenuClick, MENU_LINK, MENU_SELECTION } from '../extension/src/background/menus.js';

const RDS = globalThis.RDS;
const MAGNET = `magnet:?xt=urn:btih:${'b'.repeat(40)}&dn=X`;

function menuChrome({ rejectPattern = false, tabs } = {}) {
  const c = {
    created: [],
    removed: 0,
    runtime: {
      lastError: undefined,
      getManifest: () => ({ content_scripts: [{ js: ['src/shared/protocol.js', 'src/content/content.js'] }] }),
    },
    contextMenus: {
      removeAll(cb) {
        c.removed++;
        c.created = [];
        cb?.();
      },
      create(props, cb) {
        if (rejectPattern && props.targetUrlPatterns) {
          c.runtime.lastError = { message: `Invalid url pattern '${props.targetUrlPatterns[0]}'` };
          cb?.();
          c.runtime.lastError = undefined;
          return props.id;
        }
        c.created.push(props);
        cb?.();
        return props.id;
      },
    },
    tabs: tabs || { sendMessage: async () => ({ ok: true }) },
    scripting: { executeScript: async () => [] },
  };
  return c;
}

test('setupMenus: removeAll, filtered link item + selection item', async () => {
  const c = menuChrome();
  const r = await setupMenus(c);
  assert.deepEqual(r, { filtered: true });
  assert.equal(c.removed, 1);
  assert.deepEqual(
    c.created.map((p) => [p.id, p.contexts[0], p.targetUrlPatterns?.[0]]),
    [
      [MENU_LINK, 'link', 'magnet:*'],
      [MENU_SELECTION, 'selection', undefined],
    ],
  );
  await setupMenus(c); // idempotent
  assert.equal(c.created.length, 2);
});

test('setupMenus falls back to an unfiltered link item when the pattern is rejected', async () => {
  const c = menuChrome({ rejectPattern: true });
  const r = await setupMenus(c);
  assert.deepEqual(r, { filtered: false });
  assert.deepEqual(
    c.created.map((p) => [p.id, p.targetUrlPatterns]),
    [
      [MENU_LINK, undefined],
      [MENU_SELECTION, undefined],
    ],
  );
});

test('click on a magnet link with a live content script → START_IN_TAB to frame 0', async () => {
  const sent = [];
  const c = menuChrome({
    tabs: {
      async sendMessage(tabId, msg, opts) {
        sent.push([tabId, msg, opts]);
        return msg.type === RDS.MSG.PING ? { ok: true } : undefined;
      },
    },
  });
  const headless = [];
  const r = await handleMenuClick({ menuItemId: MENU_LINK, linkUrl: MAGNET }, { id: 7 }, { chrome: c, startHeadless: async (m) => headless.push(m) });
  assert.equal(r, 'tab');
  assert.deepEqual(sent[1], [7, { type: RDS.MSG.START_IN_TAB, magnet: MAGNET, source: 'menu' }, { frameId: 0 }]);
  assert.equal(headless.length, 0);
});

test('no content script → inject manifest files, then START_IN_TAB', async () => {
  let injected = null;
  const c = menuChrome({
    tabs: {
      async sendMessage(tabId, msg) {
        if (!injected) throw new Error('Could not establish connection. Receiving end does not exist.');
        return { ok: true };
      },
    },
  });
  c.scripting.executeScript = async (opts) => {
    injected = opts;
    return [];
  };
  const r = await handleMenuClick({ menuItemId: MENU_SELECTION, selectionText: `look ${MAGNET} here` }, { id: 3 }, { chrome: c, startHeadless: async () => {} });
  assert.equal(r, 'injected');
  assert.deepEqual(injected.target, { tabId: 3, frameIds: [0] });
  assert.deepEqual(injected.files, ['src/shared/protocol.js', 'src/content/content.js']);
});

test('unscriptable page → headless job', async () => {
  const c = menuChrome({
    tabs: {
      async sendMessage() {
        throw new Error('Receiving end does not exist.');
      },
    },
  });
  c.scripting.executeScript = async () => {
    throw new Error('Cannot access a chrome:// URL');
  };
  const headless = [];
  const r = await handleMenuClick({ menuItemId: MENU_LINK, linkUrl: MAGNET }, { id: 1 }, { chrome: c, startHeadless: async (m, s) => headless.push([m, s]) });
  assert.equal(r, 'headless');
  assert.deepEqual(headless, [[MAGNET, 'menu']]);
  // no tab at all
  const r2 = await handleMenuClick({ menuItemId: MENU_LINK, linkUrl: MAGNET }, undefined, { chrome: c, startHeadless: async (m, s) => headless.push([m, s]) });
  assert.equal(r2, 'headless');
});

test('unfiltered link item validates on click', async () => {
  const notes = [];
  const c = menuChrome();
  const r = await handleMenuClick(
    { menuItemId: MENU_LINK, linkUrl: 'https://example.com/file.torrent' },
    { id: 1 },
    { chrome: c, startHeadless: async () => assert.fail('no job'), notify: async (t) => notes.push(t) },
  );
  assert.equal(r, 'ignored');
  assert.deepEqual(notes, ['Not a magnet link']);
  assert.equal(await handleMenuClick({ menuItemId: 'other' }, { id: 1 }, { chrome: c, startHeadless: async () => {} }), 'ignored');
});

// ---------------------------------------------------------------- sw.js smoke test

function swChrome() {
  const listeners = {};
  const ev = (name) => ({ addListener: (f) => (listeners[name] ||= []).push(f) });
  const area = () => {
    const data = {};
    return {
      data,
      async get(k) {
        if (k == null) return structuredClone(data);
        const out = {};
        for (const key of [].concat(k)) if (key in data) out[key] = structuredClone(data[key]);
        return out;
      },
      async set(o) {
        Object.assign(data, structuredClone(o));
      },
      async remove(k) {
        for (const key of [].concat(k)) delete data[key];
      },
      setAccessLevel: async (o) => (listeners.accessLevel = o),
      onChanged: ev('storage.onChanged'),
    };
  };
  const alarms = new Map();
  const tabsUpdated = [];
  const c = {
    listeners,
    tabsUpdated,
    runtime: {
      id: 'ext',
      getURL: (p) => `chrome-extension://ext/${p}`,
      getManifest: () => ({ content_scripts: [{ js: [] }] }),
      onConnect: ev('onConnect'),
      onMessage: ev('onMessage'),
      onInstalled: ev('onInstalled'),
      onStartup: ev('onStartup'),
    },
    storage: { local: area(), session: area(), onChanged: ev('storage.onChanged') },
    alarms: {
      onAlarm: ev('onAlarm'),
      create: async (n, i) => alarms.set(n, i),
      get: async (n) => alarms.get(n),
      clear: async (n) => alarms.delete(n),
    },
    contextMenus: { onClicked: ev('contextMenus.onClicked'), removeAll: (cb) => cb?.(), create: (p, cb) => cb?.() },
    tabs: {
      query: async () => [{ id: 5 }],
      update: async (id, props) => tabsUpdated.push([id, props]),
      onRemoved: ev('tabs.onRemoved'),
    },
    notifications: { create: async () => 'n' },
    downloads: { download: async () => 1 },
    scripting: { executeScript: async () => [] },
  };
  return c;
}

function send(c, msg, sender = { id: 'ext', url: 'chrome-extension://ext/src/popup/popup.html' }) {
  return new Promise((resolve) => {
    let sync = false;
    const ret = c.listeners.onMessage[0](msg, sender, (r) => resolve(r));
    sync = ret !== true;
    if (sync && ret === false) setTimeout(() => resolve(undefined), 10);
  });
}

test('sw.js registers listeners synchronously and routes messages', async () => {
  const c = swChrome();
  const prev = globalThis.chrome;
  globalThis.chrome = c;
  try {
    await import('../extension/src/background/sw.js');
    for (const name of ['onConnect', 'onMessage', 'onAlarm', 'onInstalled', 'onStartup', 'contextMenus.onClicked']) {
      assert.equal(c.listeners[name]?.length, 1, `${name} registered`);
    }
    assert.deepEqual(c.listeners.accessLevel, { accessLevel: 'TRUSTED_CONTEXTS' });

    const s = await send(c, { type: RDS.MSG.SET_SETTINGS, patch: { autoDownload: true, bogus: 1, closeAuthTab: 'no' } });
    assert.deepEqual(s, { ok: true, settings: { autoDownload: true, closeAuthTab: true } });
    assert.deepEqual(c.storage.local.data[RDS.KEYS.settings], { autoDownload: true, closeAuthTab: true });

    const s2 = await send(c, { type: RDS.MSG.SET_SETTINGS, patch: { closeAuthTab: false } });
    assert.deepEqual(s2.settings, { autoDownload: true, closeAuthTab: false });

    const bad = await send(c, { type: RDS.MSG.SET_SETTINGS, patch: {} }, { id: 'other-ext' });
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'FORBIDDEN');

    const cs = await send(c, { type: RDS.MSG.LOGOUT }, { id: 'ext', url: 'https://evil.example/', tab: { id: 1 } });
    assert.equal(cs.ok, false, 'content scripts cannot send commands');

    const unknown = await send(c, { type: 'nope' });
    assert.equal(unknown.error.code, 'UNKNOWN_MESSAGE');

    const local = await send(c, { type: RDS.MSG.OPEN_LOCAL, magnet: MAGNET });
    assert.deepEqual(local, { ok: true });
    assert.deepEqual(c.tabsUpdated, [[5, { url: MAGNET }]]);

    const badLocal = await send(c, { type: RDS.MSG.OPEN_LOCAL, magnet: 'javascript:alert(1)' });
    assert.deepEqual(badLocal.error.code, 'INVALID_MAGNET');

    const cancel = await send(c, { type: RDS.MSG.JOB_CANCEL, jobId: 'missing' });
    assert.deepEqual(cancel, { ok: true, removed: false });

    const user = await send(c, { type: RDS.MSG.REFRESH_USER });
    assert.equal(user.ok, false);
    assert.equal(user.error.code, RDS.ERR.NO_AUTH);
  } finally {
    globalThis.chrome = prev;
  }
});
