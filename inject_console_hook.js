// This script runs in page context (not content script's isolated world)
// It overrides console methods to post messages to window so content_script can pick them up
(function () {
  const methods = ["log", "info", "warn", "error", "debug", "table", "trace"];
  methods.forEach((m) => {
    const orig = window.console[m];
    try {
      window.console[m] = function (...args) {
        try {
          window.postMessage({ __NCC__: true, method: m, args }, "*");
        } catch (e) {}
        if (orig && orig.apply) orig.apply(window.console, args);
      };
    } catch (e) {}
  });

  window.addEventListener("error", (ev) => {
    window.postMessage(
      {
        __NCC_ERROR__: true,
        message: ev.message,
        filename: ev.filename,
        lineno: ev.lineno,
        colno: ev.colno,
        error: ev.error,
      },
      "*"
    );
  });
})();
