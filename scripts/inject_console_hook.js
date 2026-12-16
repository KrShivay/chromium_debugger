// inject_console_hook.js - Runs in page context to capture console/error fallback events.

(function () {
  if (window.__NCC_PAGE_HOOK__) return;
  window.__NCC_PAGE_HOOK__ = true;

  const SOURCE = "__NCC_BRIDGE__";
  const methods = [
    "log",
    "info",
    "warn",
    "error",
    "debug",
    "trace",
    "table",
    "assert",
    "group",
    "groupCollapsed",
    "groupEnd",
  ];

  const original = {};
  methods.forEach((name) => {
    original[name] = console[name];
  });

  function safeSerialize(value) {
    if (value === null) return { type: "null", value: null };
    if (value === undefined) return { type: "undefined", value: "undefined" };

    const valueType = typeof value;
    if (valueType === "string" || valueType === "number" || valueType === "boolean") {
      return { type: valueType, value };
    }

    if (valueType === "function") {
      return { type: "function", value: value.toString() };
    }

    if (value instanceof Error) {
      return {
        type: "error",
        value: value.message,
        name: value.name,
        stack: value.stack,
      };
    }

    try {
      // Note: seen tracks all visited objects per serialize call.
      // Objects referenced in multiple sibling branches (shared refs) will also
      // be replaced with "[Circular]" — accepted tradeoff vs true infinite-loop prevention.
      const seen = new WeakSet();
      const json = JSON.stringify(value, function replacer(_key, nextValue) {
        if (nextValue && typeof nextValue === "object") {
          if (seen.has(nextValue)) {
            return "[Circular]";
          }
          seen.add(nextValue);
        }
        return nextValue;
      });
      return { type: "object", value: json };
    } catch (_error) {
      return { type: "object", value: "[Unserializable Object]" };
    }
  }

  function captureStack(skip = 2) {
    try {
      throw new Error("ncc-stack");
    } catch (err) {
      if (!err.stack) return "";
      return err.stack
        .split("\n")
        .slice(skip)
        .join("\n");
    }
  }

  function emit(type, payload) {
    window.postMessage(
      {
        source: SOURCE,
        type,
        payload,
      },
      "*"
    );
  }

  methods.forEach((name) => {
    const base = original[name];
    if (typeof base !== "function") return;

    console[name] = function patchedConsoleMethod(...args) {
      try {
        const serializedArgs = args.map((arg) => safeSerialize(arg));
        emit("console", {
          type: "console",
          level: name,
          args: serializedArgs,
          url: window.location.href,
          stackTrace: captureStack(name === "trace" ? 1 : 2),
          ts: Date.now(),
        });
      } catch (_error) {
        // Keep page behavior intact even if capture fails.
      }

      return base.apply(console, args);
    };
  });

  window.addEventListener(
    "error",
    (event) => {
      try {
        emit("exception", {
          type: "exception",
          message: event.message,
          filename: event.filename,
          lineno: event.lineno,
          colno: event.colno,
          stackTrace: event.error?.stack || "",
          url: window.location.href,
          ts: Date.now(),
        });
      } catch (_error) {
        // no-op
      }
    },
    true
  );

  window.addEventListener(
    "unhandledrejection",
    (event) => {
      try {
        const reason = event.reason;
        const message =
          typeof reason === "string"
            ? reason
            : reason?.message || "Unhandled promise rejection";
        const stackTrace = reason?.stack || "";

        emit("exception", {
          type: "exception",
          message,
          filename: window.location.href,
          lineno: null,
          colno: null,
          stackTrace,
          url: window.location.href,
          ts: Date.now(),
        });
      } catch (_error) {
        // no-op
      }
    },
    true
  );
})();
