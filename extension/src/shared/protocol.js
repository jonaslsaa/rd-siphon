// Shared constants. Classic script (content scripts, popup) that is also valid
// as a side-effect ES module import (service worker, node tests):
//   import '../shared/protocol.js'
// Everything hangs off globalThis.RDS. See docs/ARCHITECTURE.md.
(() => {
  const RDS = (globalThis.RDS ||= {});

  /** Name of the long-lived port a job UI (toast or popup card) opens. */
  RDS.PORT = 'rds-job';

  /** Real-Debrid's shared client id for open-source apps. */
  RDS.OPEN_SOURCE_CLIENT_ID = 'X245A4XAIBGVM';

  /** chrome.storage keys. `local` unless noted. */
  RDS.KEYS = Object.freeze({
    auth: 'rds.auth', // Auth
    user: 'rds.user', // User (cached GET /user)
    settings: 'rds.settings', // Settings
    jobs: 'rds.jobs', // { [jobId]: Job }
    login: 'rds.login', // storage.session: LoginState while a device flow is pending
    host: 'rds.host', // storage.session: index of the API host that last worked
  });

  RDS.DEFAULT_SETTINGS = Object.freeze({
    autoDownload: false, // start the download immediately when the magnet is cached
    closeAuthTab: true, // close the Real-Debrid approval tab once linked
  });

  /** Job.phase */
  RDS.PHASE = Object.freeze({
    NEEDS_AUTH: 'needs_auth', // not signed in (or token rejected); waits for login
    PROBING: 'probing', // addMagnet → select files → reading status
    CACHED: 'cached', // RD has it; waiting for the user to pick an action
    UNCACHED: 'uncached', // RD is downloading it; waiting for the user to pick
    WAITING: 'waiting', // user chose "Finish on RD"; background polls
    DOWNLOADING: 'downloading', // unrestricting links / handing them to chrome.downloads
    DONE: 'done', // browser downloads started
    LOCAL: 'local', // handed to the OS torrent client; probe deleted
    ERROR: 'error', // see job.error
  });

  /** Phases in which a job is still owned by its UI: losing the UI deletes the probe. */
  RDS.TRANSIENT_PHASES = Object.freeze(['needs_auth', 'probing', 'cached', 'uncached']);

  /** job.error.code / RdError.code */
  RDS.ERR = Object.freeze({
    NO_AUTH: 'NO_AUTH', // never signed in
    BAD_TOKEN: 'BAD_TOKEN', // token rejected and could not be refreshed
    INVALID_MAGNET: 'INVALID_MAGNET', // not a magnet / no btih hash
    DEAD_MAGNET: 'DEAD_MAGNET', // RD status magnet_error | error | virus | dead
    RATE_LIMITED: 'RATE_LIMITED', // HTTP 429 / error_code 5, 34 after retries
    NOT_PREMIUM: 'NOT_PREMIUM', // 403 / error_code 9, 14, 20
    ACTIVE_LIMIT: 'ACTIVE_LIMIT', // error_code 21: too many active downloads
    INFRINGING: 'INFRINGING', // error_code 35
    NETWORK: 'NETWORK', // both API hosts unreachable, or timeout
    RD_ERROR: 'RD_ERROR', // anything else Real-Debrid answered
    DOWNLOAD_FAILED: 'DOWNLOAD_FAILED', // unrestrict or chrome.downloads failed
  });

  /** Actions a job UI sends over the port: { type: 'action', action } */
  RDS.ACTION = Object.freeze({
    DOWNLOAD: 'download', // cached → unrestrict + chrome.downloads
    WAIT: 'wait', // uncached → finish on RD and auto-download
    LOCAL: 'local', // delete the probe; the UI itself opens the magnet
    DISMISS: 'dismiss', // UI closed
    LOGIN: 'login', // start the device flow
    RETRY: 'retry', // run the probe again
  });

  /** One-shot chrome.runtime.sendMessage commands: { type, ...args } → { ok, ... } */
  RDS.MSG = Object.freeze({
    LOGIN_START: 'auth.login', // → { ok, login: LoginState }
    LOGIN_CANCEL: 'auth.cancelLogin',
    SET_TOKEN: 'auth.setToken', // { token } → { ok, user } ; validates with GET /user
    LOGOUT: 'auth.logout',
    REFRESH_USER: 'auth.refreshUser', // → { ok, user }
    SET_SETTINGS: 'settings.set', // { patch }
    JOB_CANCEL: 'job.cancel', // { jobId } → deletes the RD torrent and the job
    OPEN_LOCAL: 'local.open', // { magnet } → navigates the active tab to the magnet
    // background → content script (chrome.tabs.sendMessage):
    START_IN_TAB: 'tab.start', // { magnet, source } → content script opens a toast
    PING: 'tab.ping', // → { ok: true } when the content script is alive
  });

  RDS.ALARM = Object.freeze({ login: 'rds.login', poll: 'rds.poll', sweep: 'rds.sweep' });

  /*
   * Shapes (JSDoc only).
   *
   * @typedef {Object} Auth
   * @property {'oauth'|'token'} kind
   * @property {string} access_token
   * @property {string} [client_id]      oauth only
   * @property {string} [client_secret]  oauth only
   * @property {string} [refresh_token]  oauth only
   * @property {number} [expires_at]     oauth only, epoch ms
   *
   * @typedef {Object} User
   * @property {string} username
   * @property {'premium'|'free'} type
   * @property {number} premium      seconds of premium left
   * @property {string} expiration   ISO date
   * @property {number} fetched_at   epoch ms
   *
   * @typedef {Object} LoginState
   * @property {'pending'|'error'} status
   * @property {string} user_code
   * @property {string} verification_url
   * @property {string} direct_verification_url
   * @property {string} device_code
   * @property {number} interval     seconds
   * @property {number} expires_at   epoch ms
   * @property {number} [tabId]
   * @property {string} [error]      human readable, when status === 'error'
   *
   * @typedef {Object} Job
   * @property {string} id           local id (crypto.randomUUID)
   * @property {string} magnet       original magnet URI
   * @property {string} hash         lowercase hex btih
   * @property {string} name         best known display name (dn → RD filename)
   * @property {'click'|'menu'|'clipboard'} source
   * @property {string} phase        RDS.PHASE
   * @property {string|null} torrentId  RD torrent id once added
   * @property {string} [status]     raw RD status
   * @property {number} [progress]   0..100
   * @property {number} [seeders]
   * @property {number} [speed]      bytes/s
   * @property {number} [bytes]      size of selected files
   * @property {number} [fileCount]  selected files
   * @property {number} [linkCount]  links being downloaded
   * @property {{code:string,message:string}} [error]
   * @property {string} [notice]     transient note, e.g. "Rate limited, retrying…"
   * @property {boolean} [auto]      cached download was started by the auto-download setting
   * @property {boolean} [keep]      user chose to wait or a download started: never auto-delete the RD torrent
   * @property {boolean} [headless]  no UI attached (context menu on a page we cannot script)
   * @property {number} createdAt
   * @property {number} updatedAt
   */
})();
