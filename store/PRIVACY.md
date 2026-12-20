# RD-Siphon privacy policy

Last updated: 21 December 2026

RD-Siphon is a browser extension that sends magnet links you choose to your own Real-Debrid account.

## What the extension stores
Stored only in your browser (`chrome.storage`), never on a server run by the developer:
- Your Real-Debrid sign-in tokens (or the API token you paste), used to talk to Real-Debrid on your behalf.
- Your Real-Debrid username and premium status, to show in the popup.
- Your settings and the magnet links you are currently checking or waiting on.

## What leaves your browser
The extension talks to Real-Debrid only (`real-debrid.com` and its subdomains). It sends:
- The magnet links you click, right-click, or check from the clipboard, so Real-Debrid can report whether they are available and prepare a download.
- Your Real-Debrid tokens, to authenticate those requests.

Nothing is sent to the developer or to any other third party. The extension has no analytics, no advertising and no tracking.

## What the extension does not do
- It does not read or collect the pages you visit. It runs on web pages only to notice clicks on `magnet:` links and show its notification.
- It reads the clipboard only when you press **Check Clipboard**, and only to look for a magnet link.
- It does not sell or share any data.

## Removing your data
Click **Disconnect** in the popup to delete the stored tokens, or remove the extension to delete everything it stored. You can also revoke the extension's access from your Real-Debrid account under "My devices".

## Contact
Open an issue on the project's GitHub page.
