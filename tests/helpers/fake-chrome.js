/**
 * Test fakes for the chrome.* extension APIs, fetch and timers (node:test).
 *
 *   import { installFakeChrome, installFakeFetch, installFakeClock, routes, flush } from './helpers/fake-chrome.js';
 *
 * ── installFakeChrome(options?) → handles ─────────────────────────────────────
 * Sets a fresh globalThis.chrome (all state is new on every call) and returns
 * handles for driving and asserting. Every API is promise-based like MV3.
 *   options.extensionId      runtime.id (default 'fake-extension-id')
 *   options.promiseResponses allow runtime.onMessage listeners to answer by
 *                            returning a Promise (default false: only
 *                            `return true` + sendResponse keeps the channel
 *                            open, which is what Chrome guarantees).
 *
 * Covered: storage.{local,session,sync} (get/set/remove/clear/getKeys/
 * setAccessLevel, per-area onChanged + storage.onChanged, values JSON-cloned,
 * change events delivered on a microtask), alarms, tabs, windows, runtime
 * (id, getURL, getManifest reads extension/manifest.json, sendMessage,
 * onMessage/onConnect/onInstalled/onStartup/onSuspend), notifications,
 * downloads, contextMenus, scripting, action, permissions.
 *
 * handles:
 *   chrome                     the fake itself
 *   log                        [{ api: 'tabs.create', args: [...] }, …] every recorded call
 *   callsTo(api)               log entries for one api, e.g. callsTo('alarms.create')
 *   storage.local / .session   the areas; area.dump() → plain-object snapshot
 *   fireAlarm(name)            dispatch alarms.onAlarm; resolves when listeners settle
 *   sendMessage(msg, sender?)  deliver to runtime.onMessage like another extension page;
 *                              resolves with the response (undefined if none)
 *   connect(name?, sender?)    open a port to runtime.onConnect; returns the client end:
 *                              { name, messages[], onMessage, onDisconnect, postMessage(),
 *                                disconnect(), connected }. Worker posts land in
 *                              `messages` synchronously; listeners run on a microtask.
 *   tabs                       { all(), get(id), add(props) → tab, onSendMessage: fn|null }
 *                              tabs.sendMessage rejects ("Receiving end does not exist")
 *                              unless onSendMessage(tabId, msg, opts) is set.
 *   downloads                  { all(), fail: Error|fn(opts)→Error|null }
 *   notifications              { all() }  (Map id → options)
 *   contextMenus               { items: Map id → props }
 *   scripting                  { onExecute: fn(injection) → result array | throws }
 *   uninstall()                delete globalThis.chrome
 *
 * ── installFakeFetch(handler) → { calls, unhandled, setHandler, restore, last } ──
 * Replaces globalThis.fetch. handler(req) receives
 *   { url, method, headers (lower-case keys), body (string|null), form
 *     (URLSearchParams when the body is form-encoded), query (URLSearchParams),
 *     host ('https://api.real-debrid.com'), path ('/rest/1.0/user'), signal }
 * and may return (or resolve to):
 *   - a Response
 *   - { status = 200, json?, body?, headers? }   (json is stringified)
 *   - HANG                                      never answers (until aborted)
 *   - throw / reject                            network failure (use networkError())
 *   - undefined                                 501 + recorded in `unhandled`
 * Aborting the request's signal rejects with an AbortError, like real fetch.
 *
 * routes(table, fallback?) builds a handler from { 'GET /rest/1.0/user': value|fn(req) }.
 * Method may be '*'; '*' in the path matches one segment. Unmatched → fallback(req)
 * or RD-style 404 { error: 'unknown_ressource', error_code: 7 }.
 *
 * ── installFakeClock(target, startMs?) → fake clock ───────────────────────────
 * Patches target.{now,setTimeout,clearTimeout,sleep} (target = the `clock`
 * exported by extension/src/background/net.js). Methods on the result:
 *   now(), advance(ms) (async: fires due timers in order, flushing between),
 *   pending() (number of timers), dropTimers() (simulate the worker dying),
 *   restore().
 *
 * flush() waits until all queued promise callbacks have run (one macrotask).
 * until(fn, tries?) flushes until fn() is truthy, else throws.
 */
import { readFileSync } from 'node:fs';

// ---- generic helpers ---------------------------------------------------------

export function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

export async function until(fn, tries = 50) {
  for (let i = 0; i < tries; i++) {
    if (await fn()) return;
    await flush();
  }
  throw new Error('until(): condition never became true');
}

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** A chrome.events.Event lookalike with dispatch(). */
export function createEvent() {
  const listeners = [];
  return {
    addListener(fn) {
      if (!listeners.includes(fn)) listeners.push(fn);
    },
    removeListener(fn) {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    hasListener: (fn) => listeners.includes(fn),
    hasListeners: () => listeners.length > 0,
    get listeners() {
      return [...listeners];
    },
    /** Call every listener; returns their return values. */
    dispatch(...args) {
      return listeners.slice().map((fn) => fn(...args));
    },
  };
}

// ---- chrome ------------------------------------------------------------------

function createStorageArea(name, record, globalOnChanged, accessLevel) {
  const data = new Map();
  const onChanged = createEvent();

  function notify(changes) {
    if (!Object.keys(changes).length) return;
    queueMicrotask(() => {
      onChanged.dispatch(clone(changes));
      globalOnChanged.dispatch(clone(changes), name);
    });
  }

  function keysOf(keys) {
    if (keys == null) return null;
    if (typeof keys === 'string') return [keys];
    if (Array.isArray(keys)) return keys;
    return Object.keys(keys);
  }

  const area = {
    accessLevel,
    onChanged,
    async get(keys) {
      record(`storage.${name}.get`, [keys]);
      const out = {};
      const list = keysOf(keys);
      if (list === null) {
        for (const [k, v] of data) out[k] = clone(v);
        return out;
      }
      if (keys && typeof keys === 'object' && !Array.isArray(keys)) {
        for (const [k, def] of Object.entries(keys)) out[k] = data.has(k) ? clone(data.get(k)) : clone(def);
        return out;
      }
      for (const k of list) if (data.has(k)) out[k] = clone(data.get(k));
      return out;
    },
    async set(items) {
      record(`storage.${name}.set`, [clone(items)]);
      const changes = {};
      for (const [k, v] of Object.entries(items)) {
        if (v === undefined) continue;
        const c = {};
        if (data.has(k)) c.oldValue = clone(data.get(k));
        c.newValue = clone(v);
        data.set(k, clone(v));
        changes[k] = c;
      }
      notify(changes);
    },
    async remove(keys) {
      record(`storage.${name}.remove`, [keys]);
      const changes = {};
      for (const k of typeof keys === 'string' ? [keys] : keys) {
        if (!data.has(k)) continue;
        changes[k] = { oldValue: clone(data.get(k)) };
        data.delete(k);
      }
      notify(changes);
    },
    async clear() {
      record(`storage.${name}.clear`, []);
      const changes = {};
      for (const [k, v] of data) changes[k] = { oldValue: clone(v) };
      data.clear();
      notify(changes);
    },
    async getKeys() {
      return [...data.keys()];
    },
    async getBytesInUse() {
      return JSON.stringify(Object.fromEntries(data)).length;
    },
    async setAccessLevel(opts) {
      record(`storage.${name}.setAccessLevel`, [opts]);
      area.accessLevel = opts?.accessLevel;
    },
    /** Test helper: plain-object snapshot of the area. */
    dump() {
      return clone(Object.fromEntries(data));
    },
  };
  return area;
}

let manifestCache = null;
function loadManifest() {
  manifestCache ??= JSON.parse(readFileSync(new URL('../../extension/manifest.json', import.meta.url), 'utf8'));
  return clone(manifestCache);
}

export function installFakeChrome({ extensionId = 'fake-extension-id', promiseResponses = false } = {}) {
  const log = [];
  const record = (api, args) => log.push({ api, args });
  const disconnectedPort = () => new Error('Attempting to use a disconnected port object');

  // storage
  const storageOnChanged = createEvent();
  const local = createStorageArea('local', record, storageOnChanged, 'TRUSTED_AND_UNTRUSTED_CONTEXTS');
  const session = createStorageArea('session', record, storageOnChanged, 'TRUSTED_CONTEXTS');
  const sync = createStorageArea('sync', record, storageOnChanged, 'TRUSTED_AND_UNTRUSTED_CONTEXTS');

  // alarms
  const alarmMap = new Map();
  const onAlarm = createEvent();
  const alarms = {
    async create(name, info) {
      if (name && typeof name === 'object') [name, info] = ['', name];
      info = info || {};
      record('alarms.create', [name, clone(info)]);
      const delay = info.delayInMinutes ?? info.periodInMinutes ?? 0;
      alarmMap.set(name, {
        name,
        scheduledTime: info.when ?? Date.now() + delay * 60000,
        ...(info.periodInMinutes ? { periodInMinutes: info.periodInMinutes } : {}),
      });
    },
    async get(name = '') {
      return clone(alarmMap.get(name));
    },
    async getAll() {
      return [...alarmMap.values()].map(clone);
    },
    async clear(name = '') {
      record('alarms.clear', [name]);
      return alarmMap.delete(name);
    },
    async clearAll() {
      record('alarms.clearAll', []);
      const had = alarmMap.size > 0;
      alarmMap.clear();
      return had;
    },
    onAlarm,
  };

  // tabs + windows
  const tabMap = new Map();
  let nextTabId = 100;
  const tabsHandles = { onSendMessage: null };
  const tabEvents = { onRemoved: createEvent(), onUpdated: createEvent(), onActivated: createEvent(), onCreated: createEvent() };
  function addTab(props = {}) {
    const tab = { id: nextTabId++, windowId: 1, index: tabMap.size, active: false, url: '', status: 'complete', ...props };
    if (tab.active) for (const t of tabMap.values()) if (t.windowId === tab.windowId) t.active = false;
    tabMap.set(tab.id, tab);
    return tab;
  }
  const noTab = (id) => new Error(`No tab with id: ${id}.`);
  const tabs = {
    async create(props = {}) {
      record('tabs.create', [clone(props)]);
      const tab = addTab({ active: props.active ?? true, url: props.url || 'chrome://newtab/', windowId: props.windowId ?? 1 });
      tabEvents.onCreated.dispatch(clone(tab));
      return clone(tab);
    },
    async get(id) {
      record('tabs.get', [id]);
      if (!tabMap.has(id)) throw noTab(id);
      return clone(tabMap.get(id));
    },
    async update(id, props) {
      if (id && typeof id === 'object') [id, props] = [undefined, id];
      record('tabs.update', [id, clone(props)]);
      if (id === undefined) id = [...tabMap.values()].find((t) => t.active)?.id;
      const tab = tabMap.get(id);
      if (!tab) throw noTab(id);
      if (props.active) for (const t of tabMap.values()) if (t.windowId === tab.windowId) t.active = false;
      Object.assign(tab, props);
      tabEvents.onUpdated.dispatch(id, clone(props), clone(tab));
      return clone(tab);
    },
    async remove(ids) {
      record('tabs.remove', [ids]);
      for (const id of Array.isArray(ids) ? ids : [ids]) {
        const tab = tabMap.get(id);
        if (!tab) throw noTab(id);
        tabMap.delete(id);
        tabEvents.onRemoved.dispatch(id, { windowId: tab.windowId, isWindowClosing: false });
      }
    },
    async query(q = {}) {
      record('tabs.query', [clone(q)]);
      return [...tabMap.values()]
        .filter((t) => (q.active === undefined || t.active === q.active) && (q.windowId === undefined || t.windowId === q.windowId) && (q.url === undefined || t.url === q.url))
        .map(clone);
    },
    async sendMessage(tabId, msg, opts) {
      record('tabs.sendMessage', [tabId, clone(msg), clone(opts)]);
      if (!tabsHandles.onSendMessage) throw new Error('Could not establish connection. Receiving end does not exist.');
      return tabsHandles.onSendMessage(tabId, clone(msg), opts);
    },
    ...tabEvents,
  };
  const windows = {
    WINDOW_ID_CURRENT: -2,
    async update(id, props) {
      record('windows.update', [id, clone(props)]);
      return { id, ...props };
    },
    async get(id) {
      return { id, focused: true };
    },
    async getCurrent() {
      return { id: 1, focused: true };
    },
    async getLastFocused() {
      return { id: 1, focused: true };
    },
  };

  // runtime
  const runtimeEvents = {
    onMessage: createEvent(),
    onConnect: createEvent(),
    onInstalled: createEvent(),
    onStartup: createEvent(),
    onSuspend: createEvent(),
  };
  const runtime = {
    id: extensionId,
    lastError: undefined,
    getURL: (p = '') => `chrome-extension://${extensionId}/${String(p).replace(/^\//, '')}`,
    getManifest: () => loadManifest(),
    async sendMessage(msg) {
      record('runtime.sendMessage', [clone(msg)]);
      return undefined;
    },
    ...runtimeEvents,
  };

  function deliverMessage(msg, sender = { id: extensionId }) {
    return new Promise((resolve, reject) => {
      let done = false;
      let open = false;
      const sendResponse = (r) => {
        if (!done) {
          done = true;
          resolve(clone(r));
        }
      };
      try {
        for (const fn of runtimeEvents.onMessage.listeners) {
          const ret = fn(clone(msg), sender, sendResponse);
          if (ret === true) open = true;
          else if (promiseResponses && ret && typeof ret.then === 'function') {
            open = true;
            ret.then(sendResponse, reject);
          }
        }
      } catch (e) {
        reject(e);
        return;
      }
      if (!open && !done) resolve(undefined);
    });
  }

  const ports = [];
  function connect(name = globalThis.RDS?.PORT ?? 'port', sender = { id: extensionId, tab: { id: 1 }, frameId: 0 }) {
    const worker = { name, sender, onMessage: createEvent(), onDisconnect: createEvent() };
    const client = { name, messages: [], onMessage: createEvent(), onDisconnect: createEvent(), connected: true };
    worker.postMessage = (msg) => {
      if (!client.connected) throw disconnectedPort();
      const m = clone(msg);
      client.messages.push(m);
      queueMicrotask(() => client.onMessage.dispatch(m, client));
    };
    worker.disconnect = () => {
      if (!client.connected) return;
      client.connected = false;
      queueMicrotask(() => client.onDisconnect.dispatch(client));
    };
    client.postMessage = (msg) => {
      if (!client.connected) throw disconnectedPort();
      const m = clone(msg);
      queueMicrotask(() => worker.onMessage.dispatch(m, worker));
    };
    client.disconnect = () => {
      if (!client.connected) return;
      client.connected = false;
      queueMicrotask(() => worker.onDisconnect.dispatch(worker));
    };
    client.workerPort = worker;
    ports.push(client);
    runtimeEvents.onConnect.dispatch(worker);
    return client;
  }

  // notifications
  const notificationMap = new Map();
  let nextNotification = 1;
  const notifications = {
    async create(id, options) {
      if (id && typeof id === 'object') [id, options] = [undefined, id];
      id = id || `notification-${nextNotification++}`;
      record('notifications.create', [id, clone(options)]);
      notificationMap.set(id, clone(options));
      return id;
    },
    async clear(id) {
      record('notifications.clear', [id]);
      return notificationMap.delete(id);
    },
    async getAll() {
      return Object.fromEntries([...notificationMap.keys()].map((k) => [k, true]));
    },
    onClicked: createEvent(),
    onClosed: createEvent(),
    onButtonClicked: createEvent(),
  };

  // downloads
  const downloadList = [];
  let nextDownload = 1;
  const downloadsHandles = { fail: null, all: () => downloadList.map(clone) };
  const downloads = {
    async download(opts) {
      record('downloads.download', [clone(opts)]);
      const f = typeof downloadsHandles.fail === 'function' ? downloadsHandles.fail(opts) : downloadsHandles.fail;
      if (f) throw f instanceof Error ? f : new Error(String(f));
      const item = { id: nextDownload++, ...clone(opts), state: 'in_progress' };
      downloadList.push(item);
      return item.id;
    },
    async search(q = {}) {
      return downloadList.filter((d) => q.id === undefined || d.id === q.id).map(clone);
    },
    async cancel(id) {
      record('downloads.cancel', [id]);
    },
    onChanged: createEvent(),
    onCreated: createEvent(),
  };

  // contextMenus
  const menuItems = new Map();
  let nextMenu = 1;
  const contextMenus = {
    create(props, cb) {
      record('contextMenus.create', [clone(props)]);
      const id = props.id ?? nextMenu++;
      if (menuItems.has(id)) {
        runtime.lastError = { message: `Cannot create item with duplicate id ${id}` };
      } else {
        menuItems.set(id, clone(props));
      }
      if (cb) cb();
      runtime.lastError = undefined;
      return id;
    },
    async update(id, props) {
      record('contextMenus.update', [id, clone(props)]);
      if (!menuItems.has(id)) throw new Error(`Cannot find menu item with id ${id}`);
      Object.assign(menuItems.get(id), clone(props));
    },
    async remove(id) {
      record('contextMenus.remove', [id]);
      menuItems.delete(id);
    },
    removeAll(cb) {
      record('contextMenus.removeAll', []);
      menuItems.clear();
      if (cb) cb();
      return Promise.resolve();
    },
    onClicked: createEvent(),
  };

  // scripting
  const scriptingHandles = { onExecute: null };
  const scripting = {
    async executeScript(injection) {
      record('scripting.executeScript', [{ ...injection, func: injection.func ? '[function]' : undefined }]);
      if (scriptingHandles.onExecute) return scriptingHandles.onExecute(injection);
      return [{ frameId: 0, documentId: 'fake-document', result: undefined }];
    },
    async insertCSS(injection) {
      record('scripting.insertCSS', [clone(injection)]);
    },
  };

  // action
  const action = {};
  for (const m of ['setBadgeText', 'setBadgeBackgroundColor', 'setBadgeTextColor', 'setTitle', 'setIcon', 'setPopup']) {
    action[m] = async (details) => {
      record(`action.${m}`, [clone(details)]);
    };
  }

  const chrome = {
    storage: { local, session, sync, onChanged: storageOnChanged },
    alarms,
    tabs,
    windows,
    runtime,
    notifications,
    downloads,
    contextMenus,
    scripting,
    action,
    permissions: { contains: async () => true, request: async () => true },
  };
  globalThis.chrome = chrome;

  return {
    chrome,
    log,
    callsTo: (api) => log.filter((e) => e.api === api),
    storage: { local, session, sync },
    async fireAlarm(name) {
      const alarm = alarmMap.get(name) ? clone(alarmMap.get(name)) : { name, scheduledTime: Date.now() };
      await Promise.all(onAlarm.dispatch(alarm));
    },
    sendMessage: deliverMessage,
    connect,
    ports,
    tabs: { ...tabsHandles, all: () => [...tabMap.values()].map(clone), get: (id) => clone(tabMap.get(id)), add: (p) => clone(addTab(p)), set onSendMessage(fn) { tabsHandles.onSendMessage = fn; }, get onSendMessage() { return tabsHandles.onSendMessage; } },
    downloads: downloadsHandles,
    notifications: { all: () => new Map(notificationMap) },
    contextMenus: { items: menuItems },
    scripting: scriptingHandles,
    uninstall() {
      if (globalThis.chrome === chrome) delete globalThis.chrome;
    },
  };
}

// ---- fetch -------------------------------------------------------------------

/** Return from a fetch handler to never answer (until the request is aborted). */
export const HANG = Symbol('HANG');

/** The error real fetch throws for DNS/connection failures. */
export function networkError(message = 'fetch failed') {
  return new TypeError(message);
}

function abortError(signal) {
  const r = signal?.reason;
  return r instanceof Error ? r : new DOMException('This operation was aborted', 'AbortError');
}

function toResponse(r, req, unhandled) {
  if (r instanceof Response) return r;
  if (r === undefined) {
    unhandled.push(req);
    return new Response(`fake fetch: unhandled ${req.method} ${req.url}`, { status: 501 });
  }
  const status = r.status ?? 200;
  const headers = new Headers(r.headers || {});
  let body = r.body ?? null;
  if (r.json !== undefined) {
    body = JSON.stringify(r.json);
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  }
  if ([101, 204, 205, 304].includes(status)) body = null;
  return new Response(body, { status, headers });
}

export function installFakeFetch(handler) {
  const calls = [];
  const unhandled = [];
  let current = handler;
  const original = globalThis.fetch;

  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const u = new URL(url);
    const headers = {};
    new Headers(init.headers || {}).forEach((v, k) => {
      headers[k] = v;
    });
    const body = init.body == null ? null : String(init.body);
    const req = {
      url,
      method: String(init.method || 'GET').toUpperCase(),
      headers,
      body,
      form: body !== null && /x-www-form-urlencoded/.test(headers['content-type'] || '') ? new URLSearchParams(body) : null,
      query: u.searchParams,
      host: u.origin,
      path: u.pathname,
      signal: init.signal,
    };
    calls.push(req);
    const signal = init.signal;
    if (signal?.aborted) throw abortError(signal);
    const answer = (async () => {
      const r = await current(req);
      if (r === HANG) return new Promise(() => {});
      return toResponse(r, req, unhandled);
    })();
    if (!signal) return answer;
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(abortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
      answer.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  };

  return {
    calls,
    unhandled,
    setHandler(h) {
      current = h;
    },
    get last() {
      return calls[calls.length - 1];
    },
    restore() {
      globalThis.fetch = original;
    },
  };
}

/** Build a fetch handler from a route table (see header). */
export function routes(table, fallback) {
  const compiled = Object.entries(table).map(([key, value]) => {
    const [method, pattern] = key.trim().split(/\s+/);
    const rx = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]+')}$`);
    return { method: method.toUpperCase(), rx, value };
  });
  return (req) => {
    for (const r of compiled) {
      if ((r.method === '*' || r.method === req.method) && r.rx.test(req.path)) {
        return typeof r.value === 'function' ? r.value(req) : r.value;
      }
    }
    return fallback ? fallback(req) : { status: 404, json: { error: 'unknown_ressource', error_code: 7 } };
  };
}

// ---- clock -------------------------------------------------------------------

export function createFakeClock(start = Date.UTC(2026, 11, 20, 12, 0, 0)) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  const fake = {
    now: () => now,
    setTimeout(fn, ms = 0) {
      const id = ++seq;
      timers.set(id, { id, at: now + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    sleep: (ms) => new Promise((resolve) => fake.setTimeout(resolve, ms)),
    /** Move time forward, firing due timers in order and flushing promises between them. */
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        await flush();
        let next = null;
        for (const t of timers.values()) if (t.at <= target && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t;
        if (!next) break;
        timers.delete(next.id);
        now = next.at;
        next.fn();
      }
      now = target;
      await flush();
    },
    /** Set the time without firing timers (e.g. to age a token). */
    set(ms) {
      now = ms;
    },
    pending: () => timers.size,
    /** Forget every timer, as when the service worker is killed. */
    dropTimers() {
      timers.clear();
    },
  };
  return fake;
}

export function installFakeClock(target, start) {
  const fake = createFakeClock(start);
  const saved = { now: target.now, setTimeout: target.setTimeout, clearTimeout: target.clearTimeout, sleep: target.sleep };
  Object.assign(target, { now: fake.now, setTimeout: fake.setTimeout, clearTimeout: fake.clearTimeout, sleep: fake.sleep });
  fake.restore = () => Object.assign(target, saved);
  return fake;
}
