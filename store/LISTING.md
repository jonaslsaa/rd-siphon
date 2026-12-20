# Chrome Web Store listing

**Name:** RD-Siphon

**Summary (132 max):** Click a magnet link and get a Real-Debrid direct download. Checks the cache first and falls back to your torrent client.

**Category:** Workflow & Planning (Productivity)   **Language:** English

## Description
RD-Siphon connects magnet links to your Real-Debrid account.

Click any magnet link and a small notification in the corner of the page checks Real-Debrid for you:

• Already cached: download it directly in your browser with one click, or turn on auto-download to skip the click.
• Not cached: watch live progress and seeders, then either let Real-Debrid finish in the background (the download starts by itself when it is ready) or hand the link to your own torrent client.

Other ways in:
• Right-click a magnet link or a selected info hash and choose "Send to Real-Debrid".
• Copy a magnet link and press "Check Clipboard" in the popup.
• Shift+Click a magnet link to skip RD-Siphon and open your torrent client as usual.

Details:
• One-click sign-in with Real-Debrid's device authorisation; no password is ever typed into the extension. A private API token also works.
• Checks that you do not use are removed from your Real-Debrid account again, so your torrent list stays clean.
• Light and dark mode.
• No analytics, no ads, no tracking. The extension talks to Real-Debrid only.

Requires a Real-Debrid account. RD-Siphon is an independent project and is not affiliated with Real-Debrid.

## Single purpose
Send magnet links the user clicks to the user's Real-Debrid account and download the resulting files.

## Permission justifications
- **storage:** keeps the Real-Debrid sign-in tokens, settings and in-progress transfers in the browser.
- **alarms:** checks in the background whether a transfer the user chose to wait for has finished on Real-Debrid.
- **contextMenus:** adds "Send to Real-Debrid" for magnet links and selected info hashes.
- **downloads:** starts the browser download of the files Real-Debrid prepared.
- **notifications:** tells the user when a background transfer finished or failed.
- **clipboardRead:** reads the clipboard only when the user presses "Check Clipboard", to find a magnet link.
- **activeTab / scripting:** shows the notification in the current tab after the user picks the context-menu item, on tabs opened before the extension was installed.
- **Host permission real-debrid.com:** all Real-Debrid API requests.
- **Content script on all sites:** magnet links can appear on any website; the script only listens for clicks on `magnet:` links and displays the notification. It does not read page content.
- **Remote code:** none.

## Data usage disclosure
Collects: authentication information (Real-Debrid tokens, stored locally and sent only to Real-Debrid). Not sold, not used for unrelated purposes, not used for creditworthiness.
