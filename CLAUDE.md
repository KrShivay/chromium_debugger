# Chromium Logger

Chrome extension (MV3) that captures network requests, console logs, WebSocket frames, and exceptions via Chrome Debugger Protocol.

## Architecture

```
manifest.json
scripts/
  background.js          # Service worker — CDP events, IndexedDB, message routing
  content_script.js      # Injected into each tab — bridges page ↔ background
  inject_console_hook.js # Runs in page context — patches console.*, captures errors
  popup.js               # Extension popup UI — start/stop, recent logs, export
  viewer.js              # DevTools-style full viewer — filter, search, pagination
  options.js             # Settings page — storage limits, domain filters, redaction
html/
  popup.html / viewer.html / options.html
styles/
  popup_styles.css / viewer_styles.css
tests/e2e/
  run_e2e.js             # Playwright E2E suite
  test_target_server.js  # Local HTTP server for test fixtures
```

## Key Concepts

- **CDP capture**: `chrome.debugger` attaches to tabs; `Network.*` events populate `pendingNetworkByKey` map; finalized on `loadingFinished` or cleanup.
- **Queue/flush**: All events batched in `queue.raw[]`, flushed to IndexedDB via `flushQueue()` on interval and before reads.
- **Deduplication**: `dedupeMap` (Map<key, timestamp>) prevents duplicate events within `DEDUPE_WINDOW_MS` (120ms).
- **Config cache**: `getConfig()` caches for 1500ms — callers may see slightly stale values after settings change.
- **Content bridge**: `inject_console_hook.js` → `window.postMessage` → `content_script.js` → `chrome.runtime.sendMessage` → `background.js`.

## Running Tests

```bash
npm install
npm test           # runs Playwright E2E suite; requires Chromium
```

Tests launch a real Chromium instance with the extension loaded. A local HTTP/HTTPS/WS test server starts automatically. Fast unit checks: `node --test tests/extension.test.cjs`.

## Patterns & Conventions

- All async functions use `async/await`; errors caught at message-handler boundary in `background.js`.
- `normalizeConfig()` exists in both `background.js` and `options.js` — keep in sync if modifying config shape.
- `escapeHtml()` must be called before any user-controlled string is inserted into `innerHTML`.
- IndexedDB accessed only through `openDb()` helper — never call `indexedDB.open()` directly.
- New event types in `inject_console_hook.js` must be handled in `content_script.js:normalizePayload()` and `background.js:ingestPageEvent()`.
- Store names: `STORE_RAW`, `STORE_NETWORK`, `STORE_CONSOLE`, `STORE_WS`, `STORE_EXCEPTION`, `STORE_SESSIONS`.

## Known Limitations

- Redaction (cookies/auth/API keys/custom headers) is on by default via `redactHeadersObject()`. `redactionVersion` in config marks saved choices; configs without it fall back to defaults.
- Unit checks: `node --test tests/extension.test.cjs` (mocked Chrome APIs). E2E via Playwright.
- Config cache (1500ms) means settings changes may not reflect immediately in active captures.
- `dedupeMap` cleanup only runs during `flushQueue` — entries accumulate unbounded during idle periods.
- No retry limit on debugger re-attach: if a tab keeps detaching, re-attach retries indefinitely.

<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **chromium_debugger** (3304 symbols, 8271 relationships, 147 execution flows).

> Index stale? Run `node .gitnexus/run.cjs analyze --index-only` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? Bootstrap with `npx`, `bunx`, or `pnpm dlx` — e.g. `bunx gitnexus@latest analyze` (npm 11 npx crash; #1939).

## Always Do

- **MUST run impact before editing.** Use `impact({target: "symbolName", direction: "upstream"})` or `node .gitnexus/run.cjs impact "symbolName" --direction upstream --repo .`; report callers, processes, and risk. Never substitute grep for graph analysis. For unified PDG impact, add `mode: "pdg"` with optional `line: <N>` — it returns statement-level `affectedStatements` over CDG + REACHING_DEF and inter-procedural symbols in `interproceduralByDepth`/`byDepth`; no-layer/degraded PDG results are UNKNOWN-risk notes (`--pdg` layer). CLI equivalent: `node .gitnexus/run.cjs impact "symbolName" --direction upstream --mode pdg --line <N> --repo .`.
- **MUST analyze graph changes before committing.** Use `detect_changes({scope: "all"})` (MCP) or `node .gitnexus/run.cjs detect-changes --scope all --repo .` (CLI fallback). `partial: true` or `truncated: true` is not a clean check — a zero means unseen, not unaffected; re-run it. For regression review: `detect_changes({scope: "compare", base_ref: "main"})` or `node .gitnexus/run.cjs detect-changes --scope compare --base-ref "main" --repo .`.
- MUST warn on HIGH/CRITICAL `risk` pre-edit; never use `riskSharedAxes` to waive a HIGH/CRITICAL `risk` warning. Compare File/symbol: MCP File omits axes; Graph-RAG expands File.
- **MUST treat `risk: UNKNOWN` as unresolved, not as low.** An empty caller set is not evidence the symbol is unused — it can also mean the callers are not resolvable by the index (plain-object property access, dynamic dispatch, cross-language calls). `impact` pairs `UNKNOWN` with a `riskNote` saying so. Confirm with a text search before treating the symbol as safe to change or delete; do not proceed on the strength of a zero.
- **MUST use `query({search_query: "concept"})` for concepts/flows, `context({name: "symbolName"})` for a named symbol, or `impact` for blast radius, on read-only callers, dependencies, imports, or execution flow.** Graph first; text search only for empty/`UNKNOWN`/literals.
- For security review, `explain({target: "fileOrSymbol"})` lists taint findings (source→sink flows; needs `analyze --pdg`).
- For control/data dependence, `pdg_query({mode: "controls", target: "fileOrSymbol"})` answers "under what condition does X run?" (CDG, incl. guard clauses) and `pdg_query({mode: "flows", target, variable})` traces "where does variable Y flow?" (REACHING_DEF). `--pdg` layer.

## Never Do

- NEVER edit a function, class, or method before MCP/CLI impact analysis.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis, and never read `UNKNOWN` as an all-clear — it means the walk could not answer, which is the one verdict that requires confirming by other means.
- NEVER rename symbols with find-and-replace — use `rename` which understands the call graph.
- NEVER commit before MCP/CLI graph change analysis.

## Resources

| Resource | Use for |
| --- | --- |
| `gitnexus://repo/chromium_debugger/context` | Codebase overview, check index freshness |
| `gitnexus://repo/chromium_debugger/clusters` | All functional areas |
| `gitnexus://repo/chromium_debugger/processes` | All execution flows |
| `gitnexus://repo/chromium_debugger/process/{name}` | Step-by-step execution trace |

## CLI

| Task | Read this skill file |
| --- | --- |
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus-exploring/SKILL.md` |
| Blast radius / "What breaks if I change X?" | `.claude/skills/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?" | `.claude/skills/gitnexus-debugging/SKILL.md` |
| Rename / extract / split / refactor | `.claude/skills/gitnexus-refactoring/SKILL.md` |
| Tools, resources, schema reference | `.claude/skills/gitnexus-guide/SKILL.md` |
| Index, status, clean, wiki CLI commands | `.claude/skills/gitnexus-cli/SKILL.md` |

<!-- gitnexus:end -->
