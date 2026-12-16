# Manual Validation Checklist

Use this after `npm run test:e2e` to confirm viewer UX and interaction details.

## Capture + Tabs

1. Start capture from popup and verify status becomes `Active`.
2. Open target pages, reload, and navigate across domains.
3. Confirm counts keep increasing and earlier logs are still visible.

## Viewer UX

1. Open `Network`, `Console`, `WebSocket`, and `Exceptions` tabs.
2. Confirm no bottom clipping in table pane and details pane.
3. Expand a network row and verify tabs: `Request`, `Response`, `Timing`, `Size`, `Raw`.
4. Check status pill colors:
   - `2xx` green
   - `3xx` blue
   - `4xx` yellow
   - `5xx` red
5. Validate large JSON/body rendering with truncation warning where applicable.

## Filters + Search

1. Validate domain filter with:
   - `api.example.com` style host
   - root domain (`example.com`) matching subdomains
   - full URL input
   - host + port input
2. Confirm `More Filters` expands and preserves time values.
3. Verify search hits URL, headers, bodies, console text, and exception messages.

## Copy + Export

1. Use copy buttons in network details and verify toast feedback.
2. Trigger a clipboard failure case and verify error toast.
3. Export JSON and HAR and verify files download successfully.

## Privacy + Config

1. Confirm cookies are visible by default.
2. Enable cookie redaction in options and verify cookies/headers redact.
3. Change max body size and verify truncation changes accordingly.
