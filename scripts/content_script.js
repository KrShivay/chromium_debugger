// content_script.js - Page bridge for console/exception fallback capture.

(function () {
  "use strict";

  if (window.__NCC_CONTENT_BRIDGE__) return;
  window.__NCC_CONTENT_BRIDGE__ = true;

  const PAGE_SOURCE = "__NCC_BRIDGE__";

  function injectPageHook() {
    try {
      const script = document.createElement("script");
      script.src = chrome.runtime.getURL("/scripts/inject_console_hook.js");
      script.type = "text/javascript";
      script.async = false;
      script.dataset.ncc = "page-hook";

      script.onload = () => {
        script.remove();
      };

      script.onerror = () => {
        console.warn("[NCC] Failed to inject console hook");
        script.remove();
      };

      (document.head || document.documentElement).appendChild(script);
    } catch (_error) {
      // no-op: debugger/CDP capture still works without fallback bridge
    }
  }

  function normalizePayload(payload) {
    if (!payload || typeof payload !== "object") {
      return null;
    }

    if (payload.type === "console") {
      return {
        type: "console",
        level: payload.level || "log",
        args: Array.isArray(payload.args) ? payload.args : [],
        stackTrace: payload.stackTrace || "",
        url: payload.url || window.location.href,
        ts: payload.ts || Date.now(),
      };
    }

    if (payload.type === "exception") {
      return {
        type: "exception",
        message: payload.message || "Unhandled exception",
        filename: payload.filename || payload.url || window.location.href,
        lineno: payload.lineno ?? null,
        colno: payload.colno ?? null,
        stackTrace: payload.stackTrace || "",
        url: payload.url || window.location.href,
        ts: payload.ts || Date.now(),
      };
    }

    return null;
  }

  window.addEventListener(
    "message",
    (event) => {
      if (event.source !== window) return;
      if (!event.data || event.data.source !== PAGE_SOURCE) return;

      const normalized = normalizePayload(event.data.payload);
      if (!normalized) return;

      chrome.runtime.sendMessage(
        { action: "ingestPageEvent", data: normalized },
        () => {
          // Suppress "message port closed" errors when background is unavailable
          void chrome.runtime.lastError;
        }
      );
    },
    true
  );

  injectPageHook();
})();
