// Service worker entry. Every chrome.* listener is registered synchronously at
// the top level so events that wake the worker are delivered.
import '../shared/protocol.js';
import '../shared/util.js';
import * as auth from './auth.js';
import { api } from './api.js';
import { createJobEngine } from './jobs.js';
import { downloadLinks } from './downloads.js';
import { setupMenus, handleMenuClick } from './menus.js';

const RDS = globalThis.RDS;
const { MSG, KEYS, ERR } = RDS;

const jobs = createJobEngine({ api, auth, downloadLinks });

async function notify(title, message) {
  try {
    await chrome.notifications.create({
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
      title,
      message: message || '',
    });
  } catch {
    /* notifications are a nicety */
  }
}

// ------------------------------------------------------------------ messages

/** Only this extension's own pages (popup, options) may send commands. */
function trustedSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  const origin = chrome.runtime.getURL('');
  return typeof sender.url === 'string' ? sender.url.startsWith(origin) : !sender.tab;
}

async function setSettings(patch) {
  const r = await chrome.storage.local.get(KEYS.settings);
  const current = { ...RDS.DEFAULT_SETTINGS, ...(r?.[KEYS.settings] || {}) };
  const next = { ...current };
  if (patch && typeof patch === 'object') {
    for (const [k, v] of Object.entries(patch)) {
      if (k in RDS.DEFAULT_SETTINGS && typeof v === typeof RDS.DEFAULT_SETTINGS[k]) next[k] = v;
    }
  }
  await chrome.storage.local.set({ [KEYS.settings]: next });
  return next;
}

async function openLocal(magnet) {
  const parsed = RDS.magnet.parse(magnet);
  if (!parsed) throw Object.assign(new Error('Not a valid magnet link'), { code: ERR.INVALID_MAGNET });
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.id != null) await chrome.tabs.update(tab.id, { url: parsed.magnet });
  else await chrome.tabs.update({ url: parsed.magnet });
}

const handlers = {
  [MSG.LOGIN_START]: async () => ({ login: await auth.startLogin() }),
  [MSG.LOGIN_CANCEL]: async () => {
    await auth.cancelLogin();
    return {};
  },
  [MSG.SET_TOKEN]: async (msg) => ({ user: await auth.setPrivateToken(msg.token) }),
  [MSG.LOGOUT]: async () => {
    await auth.logout();
    return {};
  },
  [MSG.REFRESH_USER]: async () => ({ user: await auth.refreshUser() }),
  [MSG.SET_SETTINGS]: async (msg) => ({ settings: await setSettings(msg.patch) }),
  [MSG.JOB_CANCEL]: async (msg) => jobs.cancel(msg.jobId),
  [MSG.OPEN_LOCAL]: async (msg) => {
    await openLocal(msg.magnet);
    return {};
  },
};

function errorReply(e, fallback = 'INTERNAL') {
  return {
    ok: false,
    error: {
      code: typeof e?.code === 'string' ? e.code : fallback,
      message: (typeof e?.message === 'string' && e.message) || 'Something went wrong',
    },
  };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const type = msg?.type;
  // background → content messages are not ours to answer.
  if (type === MSG.START_IN_TAB || type === MSG.PING) return false;
  if (!trustedSender(sender)) {
    sendResponse(errorReply({ code: 'FORBIDDEN', message: 'Sender not allowed' }));
    return false;
  }
  const handler = Object.hasOwn(handlers, type) ? handlers[type] : null;
  if (!handler) {
    sendResponse(errorReply({ code: 'UNKNOWN_MESSAGE', message: `Unknown message: ${type}` }));
    return false;
  }
  Promise.resolve()
    .then(() => handler(msg, sender))
    .then(
      (res) => sendResponse({ ok: true, ...(res || {}) }),
      (e) => sendResponse(errorReply(e)),
    );
  return true;
});

// ------------------------------------------------------------------ ports, alarms, menus

chrome.runtime.onConnect.addListener((port) => jobs.handleConnect(port));

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RDS.ALARM.login) void auth.handleAlarm(alarm).catch(() => {});
  else void jobs.handleAlarm(alarm).catch(() => {});
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  void handleMenuClick(info, tab, { startHeadless: jobs.startHeadless, notify }).catch(() => {});
});

function onBrowserStart() {
  void setupMenus().catch(() => {});
  void startup();
}
chrome.runtime.onInstalled.addListener(onBrowserStart);
chrome.runtime.onStartup.addListener(onBrowserStart);

auth.onAuthChanged((a) => void jobs.onAuthChanged(a).catch(() => {}));

// ------------------------------------------------------------------ every worker start

async function startup() {
  try {
    await auth.resumeLogin();
  } catch {}
  try {
    await jobs.resumeAll(); // re-arms RDS.ALARM.poll / sweep and resumes waiting jobs
  } catch {}
}

try {
  void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })?.catch?.(() => {});
} catch {}
void startup();
