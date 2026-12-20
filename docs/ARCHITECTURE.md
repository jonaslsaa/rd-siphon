# RD-Siphon architecture

Manifest V3 Chrome extension. No build step, no dependencies: `extension/` is loaded unpacked as is. Plain modern JavaScript (Chrome 120+).

## Layout

```
extension/
  manifest.json
  icons/icon-{16,32,48,128}.png
  src/
    shared/protocol.js   constants + JSDoc shapes (RDS.KEYS, PHASE, ERR, ACTION, MSG, ALARM)
    shared/util.js       RDS.magnet.{parse,find,fromHash}, RDS.fmt.{bytes,speed,days}
    shared/client.js     RDS.connectJob() — port client with reconnect/resume
    ui/tokens.js         RDS.ui.tokensCSS — colour/space tokens, light + dark
    ui/jobcard.js        RDS.ui.createJobCard() + RDS.ui.jobCardCSS — the job UI, used by toast and popup
    content/content.js   click interception + Shadow DOM toast
    popup/popup.{html,css,js}
    background/
      sw.js              entry; registers every listener synchronously
      net.js             host fallback + timeout fetch
      auth.js            device flow, token storage, refresh, user
      api.js             REST client (auth header, 401 refresh, 429 backoff, errors)
      jobs.js            job state machine, ports, polling, cleanup
      downloads.js       unrestrict + chrome.downloads
      menus.js           context menus
tests/                   node:test, fakes for chrome.* and fetch
```

`shared/*` and `ui/*` are **classic scripts** that attach to `globalThis.RDS`. Content scripts get them through the manifest `js` list, the popup through `<script>` tags, and the service worker (an ES module) through side-effect imports: `import '../shared/protocol.js'`. Background files are ES modules. Never add `export` to a shared/ui file.

## Real-Debrid facts (verified live, December 2026)

- REST base `https://api.real-debrid.com/rest/1.0`, OAuth base `https://api.real-debrid.com/oauth/v2`. `https://app.real-debrid.com` serves the same paths and is the fallback when an ISP blocks `api.`.
- RD sends no CORS headers; the `host_permissions` on `*.real-debrid.com` are what let the service worker fetch it. All RD traffic happens in the service worker, never in a content script or the popup.
- Auth: `Authorization: Bearer <token>`. Bodies are `application/x-www-form-urlencoded`.
- Errors: `{ "error": "bad_token", "error_code": 8 }`. Bodies may be non-JSON (proxies): parse defensively.
- `GET /oauth/v2/device/code?client_id=X245A4XAIBGVM&new_credentials=yes` → `{ device_code, user_code, interval: 5, expires_in: 900, verification_url, direct_verification_url }`.
- `GET /oauth/v2/device/credentials?client_id=X245A4XAIBGVM&code={device_code}` → **HTTP 403** `{ "error": null, "error_code": null }` while pending; 200 `{ client_id, client_secret }` once approved.
- `POST /oauth/v2/token` form `client_id, client_secret, code, grant_type=http://oauth.net/grant_type/device/1.0` → `{ access_token, expires_in (seconds), token_type, refresh_token }`. Refresh is the same call with `code=<refresh_token>`; it returns a new `refresh_token` that must be stored.
- `GET /user` → `{ id, username, email, type: 'premium'|'free', premium (seconds left), expiration }`.
- `POST /torrents/addMagnet` form `magnet` → 201 `{ id, uri }`.
- `GET /torrents/info/{id}` → `{ id, filename, original_filename, hash, bytes, original_bytes, progress, status, files[{id,path,bytes,selected}], links[], speed?, seeders? }`.
  Statuses: `magnet_error, magnet_conversion, waiting_files_selection, queued, downloading, downloaded, error, virus, compressing, uploading, dead`.
- `POST /torrents/selectFiles/{id}` form `files=all` → 204 (202 = already done). `DELETE /torrents/delete/{id}` → 204 (404 = already gone; treat as success).
- `POST /unrestrict/link` form `link` → `{ filename, filesize, download, ... }`.
- `/torrents/instantAvailability` is disabled (error 37). Cache status is learned only by adding the magnet.
- Rate limit 250 requests/minute; refused requests answer 429 and still count. error_code 5 and 34 also mean slow down.
- Unauthenticated/invalid token: HTTP 401, error_code 8.

## Background modules

### net.js
`rdFetch(path, init, { timeoutMs = 15000 })` where `path` starts with `/rest/1.0/…` or `/oauth/v2/…`.
Hosts `['https://api.real-debrid.com', 'https://app.real-debrid.com']`. On a network failure (fetch rejects, not an HTTP status) try the other host and remember the working index in `chrome.storage.session[RDS.KEYS.host]` (and in memory). An HTTP response of any status is an answer and never switches hosts. Each attempt has an AbortController timeout; a timed-out **non-GET** is not replayed on the other host (it may have been delivered). When everything fails throw `RdError` with `code: NETWORK`.

### auth.js
```
export async function getAuth()                    // Auth | null
export async function getAccessToken({ forceRefresh } = {})  // string; throws RdError NO_AUTH / BAD_TOKEN
export async function startLogin()                 // LoginState; opens direct_verification_url in a new tab
export async function cancelLogin()
export async function resumeLogin()                // continue polling after a worker restart (called on startup + alarm)
export async function setPrivateToken(token)       // validates with GET /user, stores { kind:'token' } → User
export async function logout()                     // clears auth, user; oauth: best-effort GET /rest/1.0/disable_access_token
export async function refreshUser()                // GET /user → stores RDS.KEYS.user → User
export function onAuthChanged(cb)                  // cb(auth|null) after login, logout, token rejection
export async function handleAlarm(alarm)           // RDS.ALARM.login
```
- Login state lives in `chrome.storage.session[RDS.KEYS.login]`. Poll `device/credentials` every `interval` seconds until `expires_at`; 403 = pending, 429/5xx/network = transient (keep polling), 200 = exchange for tokens at once, then store `Auth` in `chrome.storage.local[RDS.KEYS.auth]`, call `refreshUser()`, clear the login state, close the approval tab if `settings.closeAuthTab`, fire `onAuthChanged`.
- The poll loop is a `setTimeout` chain while the worker lives, plus a 30-second `RDS.ALARM.login` alarm that calls `resumeLogin()` so a killed worker picks the flow back up. Only one loop may run at a time. On expiry store `{ status: 'error', error }` in the login state so the popup can show it.
- `getAccessToken` refreshes when `expires_at - 5 min` has passed or when `forceRefresh` is set. Concurrent callers share one in-flight refresh promise. Refresh answered 400/401/403 → clear auth, fire `onAuthChanged(null)`, throw `BAD_TOKEN`; 429/5xx/network → throw without clearing. `kind: 'token'` has no refresh: `forceRefresh` clears auth and throws `BAD_TOKEN`.
- At worker start call `chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })` so content scripts cannot read tokens (do this in sw.js).

### api.js
```
export class RdError extends Error { code /* RDS.ERR */; status; rdCode; }
export const api = {
  user(), addMagnet(magnet) → { id }, info(id), selectFiles(id, files = 'all'),
  remove(id) /* 404 ok */, unrestrict(link) → { download, filename, filesize }
}
```
Every call: `getAccessToken()` → fetch → on 401 one `getAccessToken({ forceRefresh: true })` and one replay → on 429 (or error_code 5/34) wait `Retry-After` (seconds or HTTP date) else 1s, 2s, 4s, max 3 retries, then throw `RATE_LIMITED`. An optional `onRetry(waitMs)` callback lets jobs.js show "Rate limited, retrying…". 204/202 → `null`. Map errors: 401/8 → `BAD_TOKEN`; 403/9/14/20 → `NOT_PREMIUM`; 21 → `ACTIVE_LIMIT`; 35 → `INFRINGING`; 429/5/34 → `RATE_LIMITED`; otherwise `RD_ERROR` with a readable message (a small error_code → text table; fall back to RD's `error` string).

### jobs.js — the state machine
Jobs persist in `chrome.storage.local[RDS.KEYS.jobs]` (`{ [id]: Job }`, shape in protocol.js). Storage is the source of truth: load on demand, write on every change (serialise writes through one promise chain so concurrent updates do not clobber each other), and after each write post `{ type: 'job', job }` to the job's port if one is attached. Ports are held in an in-memory `Map<jobId, Port>`.

Port protocol (`chrome.runtime.onConnect`, `port.name === RDS.PORT`):
- client → `{ type: 'capture', magnet, source }` creates a job bound to the port and runs the probe.
- client → `{ type: 'resume', jobId }` rebinds after a worker restart; reply with the current job and restart its polling, or `{ type: 'gone' }` if unknown.
- client → `{ type: 'action', action }` with `RDS.ACTION`.
- worker → `{ type: 'job', job }` on every change.
- port disconnect while the job is in a `RDS.TRANSIENT_PHASES` phase = dismissal: delete the RD torrent (if any) and remove the job.

One `step(job)` function reads `GET /torrents/info/{id}` and drives every phase:

| RD status | effect |
|---|---|
| `magnet_conversion` | keep polling. `probing` for more than 12 s → `uncached` (toast shows "Finding peers", seeders) |
| `waiting_files_selection` | `selectFiles(id, 'all')`, then poll again at once. Valid in every phase (a slow magnet reaches it late) |
| `queued`, `downloading`, `compressing`, `uploading` | `probing`: allow up to 3 reads ~700 ms apart after selecting files (RD can lag a beat before flipping to `downloaded`), then → `uncached`. Update progress/seeders/speed |
| `downloaded` with `links.length > 0` | `probing` or `uncached` → `cached` (or straight to download when `settings.autoDownload`, setting `job.auto`). `waiting` → download |
| `magnet_error`, `error`, `virus`, `dead` | delete the torrent, → `error` with `DEAD_MAGNET` |

Probe: validate with `RDS.magnet.parse` (`INVALID_MAGNET`), no auth → `needs_auth`, `addMagnet`, then loop `step` every ~1 s while `probing`.
Polling cadence: `uncached` with a port attached every 2 s; `waiting` every 5 s.
`BAD_TOKEN`/`NO_AUTH` at any point → `needs_auth`. When `onAuthChanged` fires with a valid auth, restart the probe of every `needs_auth` job.

Actions:
- `download` (cached): → `downloading`, unrestrict every `info.links` entry and call `chrome.downloads.download` (downloads.js), → `done` with `linkCount`. Failure → `error` `DOWNLOAD_FAILED` (the torrent stays on RD).
- `wait` (uncached): → `waiting`. The job now survives its UI. Ensure the poll alarm exists.
- `local` (any transient phase): delete the RD torrent, → `local`, remove the job shortly after. The UI opens the magnet itself.
- `dismiss`: same as port disconnect.
- `login`: `auth.startLogin()`.
- `retry` (error/needs_auth): run the probe again.

MV3 lifetime:
- Never rely on in-memory state surviving. Timers are a convenience on top of alarms.
- `RDS.ALARM.poll` (`periodInMinutes: 0.5`) exists while any job is `waiting`. Its handler polls every waiting job, then keeps a 5-second loop going for ~25 s so the worker stays alive until the next alarm; the download starts within seconds of `downloaded`. Clear the alarm when no job is waiting. Re-create it on `onStartup`/`onInstalled` if needed.
- `RDS.ALARM.sweep`: jobs in a transient phase with no port for more than 60 s (worker died and the page never resumed) are cleaned up like a dismissal. Finished jobs (`done`, `local`, `error`) are pruned after 10 minutes.
- When a `waiting` job finishes with no port attached, show a `chrome.notifications` toast ("Download started: <name>"); likewise on failure.

Headless jobs (context menu on a page that cannot be scripted): no port; `cached` → download immediately; `uncached` → `waiting` automatically; a notification reports the outcome.

### sw.js
Registers synchronously at top level: `runtime.onConnect`, `runtime.onMessage` (router for `RDS.MSG`, always answers `{ ok: true, … }` or `{ ok: false, error: { code, message } }`), `alarms.onAlarm`, `runtime.onInstalled`, `runtime.onStartup`, `contextMenus.onClicked`. Message senders must be this extension (`sender.id === chrome.runtime.id`).

`MSG.OPEN_LOCAL` → `chrome.tabs.update({ url: magnet })` on the active tab (launches the OS handler without leaving the page).

### menus.js
One item "Send to Real-Debrid" for magnet links (`contexts: ['link']`, limited to magnet targets if Chrome accepts the pattern, otherwise validated on click) and one for selections (`contexts: ['selection']`, uses `RDS.magnet.find(info.selectionText)`). On click: `chrome.tabs.sendMessage(tab.id, { type: MSG.START_IN_TAB, magnet, source: 'menu' }, { frameId: 0 })`. If no content script answers, inject the manifest's content-script files with `chrome.scripting.executeScript` (activeTab grants access after the menu click) and retry; if that fails too, run a headless job. Creation is idempotent (`removeAll` first) and runs on `onInstalled` and `onStartup`.

## Content script (content.js)
- `document.addEventListener('click', …, true)` (capture). Find the anchor with `event.composedPath()` so links inside open shadow roots work. Intercept when `button === 0`, no `shiftKey`, and `RDS.magnet.parse(anchor.href)` succeeds; then `preventDefault()` + `stopImmediatePropagation()`. **Shift+Click is left alone** so the browser hands the link to the OS torrent client. Unparseable magnets are left alone too.
- Toast host: a custom element appended to `document.documentElement`, **closed** shadow root, styles via `adoptedStyleSheets` (page CSP cannot block it), `all: initial` on the host, shown in the top layer with `popover="manual"` + `showPopover()` when available (falls back to max z-index). Bottom-right, stacked when several are open. The same magnet clicked twice focuses the existing toast.
- Each toast owns one `RDS.connectJob()` client and one `RDS.ui.createJobCard()`.
- `local` action: `client.action('local')` then `window.location.href = magnet` (programmatic navigation fires no click event, so the interceptor is not re-entered).
- Closing the toast (✕, Escape while focused, or auto-dismiss of finished states) sends `dismiss` and closes the client.
- Listens for `MSG.START_IN_TAB` (top frame only) and `MSG.PING`.
- Runs in every frame at `document_start`; must never throw into the page, and must be safe to inject twice (guard with a flag on `globalThis`).
- Content scripts never touch `chrome.storage` or Real-Debrid.

## Job card (ui/jobcard.js)
```
RDS.ui.jobCardCSS                         // string; does not include tokensCSS
RDS.ui.createJobCard({ variant, onAction, onClose })
  // variant: 'toast' | 'inline'. onAction(RDS.ACTION.*). onClose() for the ✕ button (toast only).
  → { el: HTMLElement, update(job), destroy() }
```
Pure DOM, no storage, no chrome.* calls. All class names prefixed `rds-`. Styles use only the `--rds-*` tokens. Renders every phase:

| phase | content | actions |
|---|---|---|
| `probing` | spinner, "Checking Real-Debrid…", name | — |
| `needs_auth` | "Sign in to Real-Debrid" (or "Session expired") ; after `login` is clicked: "Waiting for approval in the new tab…" | **Connect Real-Debrid**, Local Client |
| `cached` | filename, size, "Cached on RD" badge | **Direct Download**, Local Client |
| `uncached` | name, "Not cached", live progress bar, %, speed, seeders (or "Finding peers…" for `magnet_conversion`) | **Finish on RD & Auto-Download**, Use Local Client |
| `waiting` | progress, "Finishing on Real-Debrid. The download starts automatically." | Hide |
| `downloading` | spinner, "Starting download…" | — |
| `done` | check, "Download started" (+ "N files"); brief, auto-dismisses | — |
| `local` | "Sent to your torrent client"; brief | — |
| `error` | message by `error.code` (dead magnet, rate limit, not premium, active limit, network, …) | Retry where it makes sense, Local Client |

## Popup
Reads state straight from storage (`RDS.KEYS.auth|user|settings|jobs` in `local`, `RDS.KEYS.login` in `session`) and re-renders on `chrome.storage.onChanged`; sends `RDS.MSG` commands for everything else.
- Signed out: **Connect Real-Debrid** (→ `LOGIN_START`); while a login is pending show `user_code`, a link to `verification_url`, a countdown and Cancel. A collapsed "Or paste private API token" `<details>` with an input (→ `SET_TOKEN`).
- Signed in: username, premium days remaining (`RDS.fmt.days(user.premium)`), **Disconnect**.
- "Auto-download when cached" toggle (→ `SET_SETTINGS`).
- **Check Clipboard**: read the clipboard, `RDS.magnet.find`, then show an inline job card (`variant: 'inline'`) driven by `RDS.connectJob`. Local Client from the popup → `OPEN_LOCAL`.
- Compact list of jobs in phase `waiting`: name, progress bar, %, cancel (→ `JOB_CANCEL`).
