---
layout: default
title: Troubleshooting
---

# Troubleshooting: Bookmark Enhanced

**Last updated:** 2026-12-26

## 1. Exporting non-secret diagnostics first

Before changing settings or reporting a bug, open **Settings > Data > Support Diagnostics** and click **Copy diagnostics**. The copied JSON (`schemaVersion: 1`) records extension version, browser locale, enabled feature flags, granted optional permissions, storage byte counts, IndexedDB record counts, offline queue status, and recent connection health without including API keys, tokens, account names, URLs, or page content.

## 2. Bookmark service connection (Pinboard, Karakeep, linkding)

- Paste your full **Pinboard** token (`username:HEXTOKEN`) from [pinboard.in/settings/password](https://pinboard.in/settings/password) into **Settings > Account** and click **Test connection**. On a new device, verify a synced or imported token this way or sign in through the popup.
- **Karakeep and linkding**: Self-hosted endpoints must use `https://`, except literal loopback addresses (`http://localhost`, `http://127.0.0.1`, `http://[::1]`). Plain HTTP on LAN IPs or public hosts is blocked to protect tokens. Clicking **Connect** prompts Chrome for host permission to that exact origin and runs a read-only check before switching your active service.
- **Selected vs. active service**: Chrome Sync and manual JSON backups carry your selected service, while each device keeps its own active service until the target service has both valid credentials and local host permission on that device.
- **Offline save queue paused or waiting**: Transient network errors and HTTP `429` responses retry automatically (honoring `Retry-After` up to 1 hour). Authentication failures (`401` or `403`), missing host permissions, or mismatched account bindings mark the queued item as needing attention in the popup so you can reconnect and retry manually without losing bookmark metadata.

### Saving from the reader

If a new bookmark has unexpected tags, check **Settings > Reader > Tags for new bookmarks in the reader**. When **Save bookmark** or **Read later** creates a bookmark, the reader adds those tags to your draft and skips duplicates. Changing the defaults leaves existing bookmarks alone. You can remove tags in the editor before saving.

The message **Bookmark saved. Couldn’t refresh its details.** means your bookmark service accepted the save. Check the bookmark in that service or reopen the reader to refresh the details. You don't need to save it again.

## 3. AI tags, summaries, translation, Ask, and dictionary entries

- If Chrome needs **site access**, click **Test connection** for your provider in **Settings > AI Providers** and grant access to its site. Chrome asks for access separately on each device.
- **HTTP 401 or 403**: Re-check the API key for the currently selected provider, confirm account quota/billing on the provider dashboard, and verify region selection where applicable (such as Qwen Beijing vs. Singapore/International, or Volcengine Ark).
- **HTTP 404 or model errors**: Provider model IDs retire periodically. Check the model ID field in **Settings > AI Service** or test with the provider's current default model.
- **Local Ollama returns HTTP 403**: Ollama rejects browser extension `chrome-extension://` origins by default. Start Ollama with `OLLAMA_ORIGINS="chrome-extension://*"` in its environment, keep the endpoint on `http://localhost:11434` or `http://127.0.0.1:11434`, and re-test.
- **Custom OpenAI-compatible or Anthropic-compatible endpoints**: Enter the base URL (https, or loopback http) and pick the matching protocol format. Do not embed `user:pass@` credentials in the URL.

## 4. Google Drive personal library sync

- To sync a device, click **Connect Google Drive** in **Settings > Data** or in the Library. Google Drive stores vocabulary, article highlights and notes, complete AI dictionary entries with supplements, and saved Ask conversations in its hidden `appDataFolder`.
- **OAuth or token errors on unpacked builds**: Chrome's `chrome.identity` Google OAuth client is bound to the Chrome Web Store extension ID. Unpacked checkouts without a matching OAuth client configuration cannot complete `getAuthToken`; install the Chrome Web Store build if you rely on Google Drive sync.
- **What Drive does not sync**: Extension settings, API keys, offline dictionary packs (`pbp-dict-packs`, `pbp-multidict`), AI response caches (`pbp-ai-cache`), and local restore points (`pbp-restore-points`) stay off Google Drive by design.

## 5. YouTube and bilibili subtitles and playback follow

- On first use, open the video in the reader and click **Enable subtitles & load video**. Chrome asks for access to `www.youtube.com` or to both `api.bilibili.com` and `player.bilibili.com`.
- If **YouTube** shows `LOGIN_REQUIRED` or no subtitles, keep the video open in a regular `www.youtube.com` tab so the reader can load subtitles from that tab. If the tab is closed, check **Send YouTube login cookies with subtitle requests** in **Settings > Reader**. This option applies only when the reader requests subtitles directly.
- Some **bilibili** videos require you to sign in to `bilibili.com` before you can see subtitles. Sign in and reload the reader. If you previously granted access only to the subtitles API, click **Enable playback sync** in the video toolbar to grant access to `player.bilibili.com`.

## 6. AnkiConnect and Eudic word export

- For **AnkiConnect**, check that Anki is running with add-on `2055492159` installed. Add your `chrome-extension://<extension-id>` origin to `webCorsOriginList` in AnkiConnect’s configuration and restart Anki. In **Settings > Vocabulary**, click **Test AnkiConnect** to grant access to `127.0.0.1` on the configured port (default `8765`) and check the deck and note type.
- For **Eudic**, paste the full authorization value from `my.eudic.net` into **Settings > Vocabulary > Eudic OpenAPI authorization**. Click **Test Eudic connection** and grant site access when prompted.

## 7. Unpacked ZIP upgrades and data recovery

Bookmark Enhanced requires Chrome 131 or later. If you use an older browser, update Chrome before installing the new ZIP.

- To upgrade an **unpacked installation**, extract the new release over the **same folder** you originally loaded. Open `chrome://extensions/` and click the reload icon on the extension card. Keep the existing installation to preserve your local data.
- To restore library data, open **Settings > Data** and review **Restore points** or import a JSON backup under **Backup & Restore**. The extension keeps up to five local restore points per library. It creates one before importing a backup, before deleting items in bulk or by article, and on the first startup after an update.

## 8. Reopening and printing articles

### The original tab is no longer available

For a regular web page opened with Defuddle, click **Retry** in the reader. If Chrome asks for access to the site, grant it to continue. The reader looks for the original URL in an open tab or opens it in the background and extracts the article again.

If you closed the reader too, click the arrow next to **Reader** in the popup or open **Recent previews** in the reader sidebar. Pick the article from the last 25 previews on this device. Incognito pages stay out of the list. If you restored an expired reader tab from browser history, click **Reopen in Reader** when available.

### A formula runs off the printed page

Check the right edge of long equations in print preview. Chrome 131 and 132 can cut off a wide expression such as a square root. Use Chrome 133 or later to print or save as PDF. If an equation still won't fit after line wrapping, the reader and exported HTML show its TeX source across multiple lines.

## Related documents

- [Data Formats and Storage Reference](./data-format.html)
- [Privacy Policy](./privacy.html)
- [Report an issue on GitHub](https://github.com/pine2D/Pinboard-Bookmark-Enhanced/issues)
