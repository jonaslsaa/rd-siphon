<p align="center">
  <img src="extension/icons/icon.svg" width="88" height="88" alt="">
</p>
<h1 align="center">RD-Siphon</h1>
<p align="center">
  Click a magnet link, get a Real-Debrid direct download.<br>
  A small, fast Chrome extension with no build step, no dependencies and no tracking.
</p>
<p align="center">
  <a href="https://github.com/jonaslsaa/rd-siphon/releases/latest"><b>Download the latest release</b></a>
  &nbsp;·&nbsp; <a href="#install">Install</a>
  &nbsp;·&nbsp; <a href="store/PRIVACY.md">Privacy</a>
</p>

![Click a magnet link and RD-Siphon checks Real-Debrid for you](store/screenshot-1.png)

## What it does

Real-Debrid can turn a torrent into an ordinary HTTPS download, but getting a magnet link there normally means copying it, opening their site and pasting it in. RD-Siphon removes those steps.

Click a magnet link on any page and a toast in the corner checks your Real-Debrid account:

- **Already cached:** download it in your browser with one click. Turn on *Auto-download when cached* and you skip the click as well.
- **Not cached:** see live progress and seeders, then choose. *Finish on RD & Auto-Download* keeps going in the background and starts the download when it is ready, even if you close the tab. *Use Local Client* hands the link to your own torrent client.

![Not cached: watch progress, wait on Real-Debrid or use your own client](store/screenshot-2.png)

### Also

- **Shift+Click** a magnet link to skip RD-Siphon and open your torrent client as usual.
- **Right-click** a magnet link, or a selected info hash, and choose *Send to Real-Debrid*.
- **Check Clipboard** in the popup picks up a magnet link or bare info hash you copied.
- **One-click sign-in** through Real-Debrid's device authorisation. You never type a password into the extension. Pasting a private API token works too.
- **Leaves no mess.** Real-Debrid has no read-only cache check any more, so the extension has to add a magnet to learn its status. It removes that torrent again whenever you do not use it: closing the toast, choosing your local client, or a dead magnet.
- **Light and dark mode**, and a toast that page styles cannot break.

## Install

The Chrome Web Store listing is in review. Until it is live, install it by hand; it takes a minute.

1. Download `rd-siphon-<version>.zip` from the [latest release](https://github.com/jonaslsaa/rd-siphon/releases/latest) and unzip it. Keep the folder somewhere permanent, because Chrome loads the extension from it every time it starts.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the unzipped `rd-siphon` folder.
4. Click the RD-Siphon toolbar icon, then **Connect Real-Debrid**, and approve in the tab that opens.

To update, replace the folder's contents with a newer release and press the reload button on the extension's card. Works in Chrome 120 or later and other Chromium browsers (Edge, Brave, Vivaldi). A Real-Debrid premium account is required.

## Privacy

RD-Siphon talks to Real-Debrid and nothing else. Your sign-in tokens stay in your browser, there are no analytics, and the extension does not read the pages you visit; it only notices clicks on `magnet:` links. The full policy is in [store/PRIVACY.md](store/PRIVACY.md).

## Good to know

- Multi-file torrents that include non-video files arrive as a single archive. That is how Real-Debrid packages them when every file is selected.
- Real-Debrid's shared open-source sign-in is rate-limited across every app that uses it. If sign-in is refused, wait a minute and try again, or paste your private API token instead.

## Develop

There is nothing to build. Load `extension/` unpacked and edit the files.

```
npm test                      # unit tests (node:test, no dependencies)
open dev/toast-preview.html   # every toast state, light and dark
open dev/popup-preview.html   # every popup state
```

`dev/magnets.html` is a page of test links covering the awkward cases (shadow DOM, dynamically added links, nested elements). Serve it over http so the content script runs. The design is described in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Licence

[MIT](LICENSE). RD-Siphon is an independent project and is not affiliated with Real-Debrid.
