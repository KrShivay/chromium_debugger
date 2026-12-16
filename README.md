# Network & Console Capture (Chrome Extension)

Capture network traffic, console logs, WebSocket frames, and runtime exceptions without keeping DevTools open.

## What it captures

- Network lifecycle events (`requestWillBeSent`, `responseReceived`, `loadingFinished`, `loadingFailed`)
- Request/response merge into one transaction record
- HTTP methods including `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`, `HEAD`
- Console events (`log`, `info`, `warn`, `error`, `debug`, `trace`, etc.)
- Runtime exceptions and unhandled promise rejections
- WebSocket create/send/receive frames
- Request/response headers and cookies (sensitive ones redacted by default, configurable)

## Key features

- Persistent local storage (IndexedDB)
- Batched writes and queue limits for performance
- Domain whitelist/blacklist capture controls
- Header redaction (cookies, `Authorization`, API keys, custom list) on by default; each rule can be turned off in Options
- DevTools-style viewer with:
  - Network/Console/WebSocket/Exceptions tabs
  - Search + filters (method/status/domain/type/time)
  - Expandable detail panes (request/response/timing/size/raw)
  - Copy actions (`URL`, `request`, `response`, `cURL`, `fetch`, full log); **Copy cURL** matches Chrome DevTools "Copy as cURL (bash)", including multipart bodies. Redacted headers and truncated bodies stay as captured.
  - Keyboard shortcuts: Ctrl/Cmd+R refresh, Ctrl/Cmd+F search, Ctrl/Cmd+E export, ↑/↓ move between rows, Esc closes details
- Console objects captured by value (not just `Object`), with a preview fallback
- Multipart and large request bodies fetched even when Chrome omits them from the request event
- Export as JSON and HAR

## Installation

1. Clone/download this repository.
2. Open `chrome://extensions`.
3. Enable **Developer mode**.
4. Click **Load unpacked** and select this folder.

## Quick start

1. Open extension popup.
2. Click **Start Capture**.
3. Browse and interact with target pages.
4. Open **Full Viewer** from popup.
5. Use filters/search and inspect details.

For complete walkthroughs and validation scenarios, see [USAGE.md](./USAGE.md).

## Unit regression checks

Fast checks with mocked Chrome APIs (Node.js only, no packages):

```bash
node --test tests/extension.test.cjs
```

They cover start/stop/attach edge cases, redaction defaults, request body fetching, console serialization, cURL output and popup/options behavior.

## Automated E2E Verification

This repo includes a Playwright-based E2E harness with a local deterministic target server.

1. Install dependencies:
   - `npm install`
2. Run automated suite:
   - `npm run test:e2e`
3. Optional explicit extension ID override:
   - `EXTENSION_ID=<your_extension_id> npm run test:e2e`
4. Optional browser override (Google Chrome 137+ ignores `--load-extension`; use Chrome for Testing / Chromium):
   - `CHROME_EXECUTABLE="<path to Chrome for Testing>" npm run test:e2e`

Automated suite validates:

- Network lifecycle merge + field completeness
- Console/WebSocket/exception capture
- Normalized filters/search behavior
- Viewer row/details behavior + copy toast feedback
- Navigation/reload persistence
- Dynamic config usage (body truncation)
- JSON/HAR export structure via preview mode

Manual follow-up checklist:

- [tests/e2e/MANUAL_CHECKLIST.md](./tests/e2e/MANUAL_CHECKLIST.md)

## Configuration

Open **Options** from popup to configure:

- Storage limits (`maxLogs`, retention, body size)
- Capture toggles (console/ws/exceptions/request/response bodies)
- Domain filtering (whitelist/blacklist)
- Redaction of cookies, authorization and API key headers, plus a custom header list

## Architecture overview

- `scripts/background.js`: capture + normalize + persist + export
- `scripts/content_script.js` + `scripts/inject_console_hook.js`: page bridge fallback for console/exception
- `scripts/viewer.js` + `html/viewer.html`: full viewer UX and filtering
- `scripts/popup.js` + `html/popup.html`: capture control and preview
- `scripts/options.js` + `html/options.html`: settings

## Troubleshooting

- **Only GET/POST visible**
  - Ensure capture is active and page activity includes other methods.
  - Verify method filter is `All Methods`.

- **No console logs**
  - Ensure `Capture console logs` is enabled in Options.
  - Reload target page after enabling capture.

- **Cookies not visible**
  - Confirm the request actually included `Cookie` or `Set-Cookie` headers.
  - Reproduce request after capture is active.

- **Logs missing after redirect/domain navigation**
  - Keep capture active during navigation.
  - Verify attached tabs count in popup and refresh viewer.

- **Domain filter mismatch**
  - Use host/domain input (full URL also supported; host is extracted).

- **Automated E2E cannot open extension page**
  - Run with explicit ID override:
    - `EXTENSION_ID=<id> npm run test:e2e`
  - Ensure Chrome allows loading unpacked extensions from command line in your environment.

## Privacy

- Data is stored locally in browser storage.
- Sensitive headers are redacted by default; turning redaction off records them as sent.
- You can clear all logs anytime.

## License

MIT
