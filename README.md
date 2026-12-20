<img src="extension/icons/icon.svg" width="64" height="64" alt="">

# RD-Siphon

A lightweight Chrome extension (Manifest V3) that sends `magnet:` links to Real-Debrid. Click a magnet and a small toast tells you whether Real-Debrid already has it; if it does, you get a direct download, and if not, you choose between letting Real-Debrid fetch it or handing it to your torrent client.

No build step and no dependencies.

## Install

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick the `extension/` folder.
3. Click the toolbar icon, then **Connect Real-Debrid**, and approve in the tab that opens.

## Use

- **Click a magnet link.** A toast in the bottom-right corner checks Real-Debrid.
  - **Cached:** *Direct Download* or *Local Client*. With *Auto-download when cached* on, the download starts at once.
  - **Not cached:** live progress and seeders, with *Finish on RD & Auto-Download* (keeps going in the background and downloads when ready) or *Use Local Client*.
- **Shift+Click** skips the extension and opens the magnet in your torrent client.
- **Right-click** a magnet link, or a selected info hash, and choose *Send to Real-Debrid*.
- **Check Clipboard** in the popup picks up a magnet link or bare info hash you copied.
- The popup lists transfers waiting on Real-Debrid, with progress and cancel.

Real-Debrid has no read-only cache check any more, so the extension adds the magnet to learn its status. It removes that torrent again whenever you do not use it: closing the toast, choosing the local client, or a dead magnet.

## Develop

```
npm test                      # unit tests (node:test, no dependencies)
open dev/toast-preview.html   # every toast state, light and dark
open dev/popup-preview.html   # every popup state
```

`dev/magnets.html` is a page of test links (serve it over http so the content script runs). The design is described in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
