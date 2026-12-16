# Extension Usage Guide

## 1. Start capturing

1. Open popup from extension icon.
2. Click **Start Capture**.
3. Confirm popup status shows `Active` and attached tabs count > 0.

## 2. Generate test activity

Use a target page and trigger:

- Normal API calls (`GET`, `POST`, etc.)
- CORS preflight (`OPTIONS`)
- Console output (`log`, `warn`, `error`, `trace`)
- JS exception / unhandled promise rejection
- WebSocket traffic (if applicable)

## 3. Inspect in Full Viewer

1. Click **Full Viewer** in popup.
2. Use tabs:
   - `Network`
   - `Console`
   - `WebSocket`
   - `Exceptions`
3. Click rows to inspect details in right panel.

## 4. Filtering

Core filters (always visible):

- Search
- Type
- Method
- Status
- Domain

Advanced time filters:

1. Click **More Filters**.
2. Choose preset (`5m`, `15m`, `1h`, `24h`) or `custom`.
3. For custom mode, set start/end datetime.

Domain input supports:

- `api.example.com`
- `example.com`
- `https://api.example.com/v1/path?q=1`
- `example.com:8443`

## 5. Cookies and privacy

- Cookies, auth headers, and API-key headers are captured as raw values.
- Redaction is disabled in this build.

## 6. Copy actions

From network details panel, use:

- Copy URL
- Copy Request
- Copy Response
- Copy cURL
- Copy fetch
- Copy Full

A toast confirms copy success/failure.

## 7. Export and clear

- **Export** from popup/viewer to download JSON/HAR.
- **Clear** removes all captured records.

## 8. Persistence behavior

- Logs are stored locally and persist across viewer close/open.
- During redirects/domain changes, capture should continue if status remains active.
- Viewer merges persisted + pending queue records for near-real-time visibility.

## 9. Verification checklist

Use this quick pass after changes:

1. `OPTIONS` appears in network table.
2. Console tab shows logs with source/stack.
3. Cookies visible in request/response details.
4. Logs continue after redirect/cross-domain navigation.
5. Domain filter matches host/full-url inputs correctly.
6. More Filters toggle works and keeps selected time range.
7. Copy buttons show toast feedback.
8. Export and clear still function.

## 10. Automated E2E run

Run deterministic end-to-end checks:

1. `npm install`
2. `npm run test:e2e`

If extension ID discovery fails in your environment:

1. Get the unpacked extension ID from `chrome://extensions`
2. Re-run with override:
   - `EXTENSION_ID=<id> npm run test:e2e`

Manual UX verification checklist:

- [tests/e2e/MANUAL_CHECKLIST.md](./tests/e2e/MANUAL_CHECKLIST.md)

## 11. If something is missing

- Verify capture is active.
- Check Options toggles (`captureConsole`, body capture).
- Refresh viewer.
- Stop/start capture once.
