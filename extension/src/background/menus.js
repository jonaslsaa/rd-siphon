// Context menus: "Send to Real-Debrid" on magnet links and on selected text.
import '../shared/protocol.js';
import '../shared/util.js';

const RDS = globalThis.RDS;

export const MENU_LINK = 'rds-send-link';
export const MENU_SELECTION = 'rds-send-selection';
const TITLE = 'Send to Real-Debrid';

function createItem(c, props) {
  return new Promise((resolve) => {
    try {
      c.contextMenus.create(props, () => {
        const err = c.runtime.lastError; // reading it also silences "Unchecked runtime.lastError"
        resolve(err ? err.message || String(err) : null);
      });
    } catch (e) {
      resolve(e?.message || String(e));
    }
  });
}

/**
 * Idempotent: removeAll, then create both items. The link item is limited to
 * magnet targets with `targetUrlPatterns: ['magnet:*']`; if Chrome rejects the
 * pattern it is recreated unfiltered and the click handler validates the URL.
 * @returns {Promise<{ filtered: boolean }>}
 */
export async function setupMenus(c = globalThis.chrome) {
  await new Promise((resolve) => {
    try {
      c.contextMenus.removeAll(() => {
        void c.runtime.lastError;
        resolve();
      });
    } catch {
      resolve();
    }
  });
  let filtered = true;
  const err = await createItem(c, { id: MENU_LINK, title: TITLE, contexts: ['link'], targetUrlPatterns: ['magnet:*'] });
  if (err) {
    filtered = false;
    const err2 = await createItem(c, { id: MENU_LINK, title: TITLE, contexts: ['link'] });
    if (err2) console.warn('[rd-siphon] link menu', err2);
  }
  const err3 = await createItem(c, { id: MENU_SELECTION, title: TITLE, contexts: ['selection'] });
  if (err3) console.warn('[rd-siphon] selection menu', err3);
  return { filtered };
}

/** Magnet for a menu click, or null. */
export function magnetFromClick(info) {
  if (info?.menuItemId === MENU_LINK) return RDS.magnet.parse(info.linkUrl)?.magnet || null;
  if (info?.menuItemId === MENU_SELECTION) return RDS.magnet.find(info.selectionText)?.magnet || null;
  return null;
}

async function ping(c, tabId) {
  try {
    const res = await c.tabs.sendMessage(tabId, { type: RDS.MSG.PING }, { frameId: 0 });
    return !!res?.ok;
  } catch {
    return false;
  }
}

/**
 * contextMenus.onClicked handler. Opens the toast in the tab's top frame,
 * injecting the content scripts if needed; otherwise runs a headless job.
 * @param {{ startHeadless: (magnet: string, source: string) => Promise<any>, notify?: Function }} deps
 * @returns {Promise<'tab'|'injected'|'headless'|'ignored'>}
 */
export async function handleMenuClick(info, tab, { startHeadless, notify, chrome: c = globalThis.chrome }) {
  if (info?.menuItemId !== MENU_LINK && info?.menuItemId !== MENU_SELECTION) return 'ignored';
  const magnet = magnetFromClick(info);
  if (!magnet) {
    await notify?.(
      'Not a magnet link',
      info.menuItemId === MENU_SELECTION ? 'The selected text contains no magnet link or info hash.' : 'Only magnet: links can be sent to Real-Debrid.',
    );
    return 'ignored';
  }
  const msg = { type: RDS.MSG.START_IN_TAB, magnet, source: 'menu' };
  const tabId = tab?.id;
  if (Number.isInteger(tabId) && tabId >= 0) {
    if (await ping(c, tabId)) {
      if (await sendStart(c, tabId, msg)) return 'tab';
    } else {
      try {
        const files = c.runtime.getManifest().content_scripts?.[0]?.js || [];
        await c.scripting.executeScript({ target: { tabId, frameIds: [0] }, files });
        if ((await ping(c, tabId)) && (await sendStart(c, tabId, msg))) return 'injected';
      } catch {
        /* chrome:// pages, the Web Store, PDF viewer, … */
      }
    }
  }
  await startHeadless(magnet, 'menu');
  return 'headless';
}

async function sendStart(c, tabId, msg) {
  try {
    await c.tabs.sendMessage(tabId, msg, { frameId: 0 });
    return true;
  } catch (e) {
    // A live content script that simply did not answer still opened its toast.
    return /message port closed|before a response/i.test(e?.message || '');
  }
}
