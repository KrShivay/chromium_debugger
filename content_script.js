// content_script.js - Enhanced console capture

(function () {
  "use strict";

  // Avoid injecting multiple times
  if (window.networkConsoleCapture) {
    return;
  }

  window.networkConsoleCapture = true;

  // Store original console methods
  const originalConsole = {
    log: console.log,
    warn: console.warn,
    error: console.error,
    info: console.info,
    debug: console.debug,
    assert: console.assert,
    trace: console.trace,
    group: console.group,
    groupEnd: console.groupEnd,
    groupCollapsed: console.groupCollapsed,
    table: console.table,
    time: console.time,
    timeEnd: console.timeEnd,
    count: console.count,
    clear: console.clear,
  };

  // Function to send console data to background script
  function sendConsoleData(type, args, stackTrace = null) {
    try {
      // Create a more detailed log entry
      const logEntry = {
        type: "console_enhanced",
        level: type,
        timestamp: Date.now(),
        url: window.location.href,
        args: serializeArgs(args),
        stackTrace: stackTrace || getStackTrace(),
      };

      // Send to background script via window messaging
      window.postMessage(
        {
          source: "network-console-capture",
          data: logEntry,
        },
        "*"
      );
    } catch (error) {
      // Fail silently to avoid breaking the page
    }
  }

  // Serialize console arguments safely
  function serializeArgs(args) {
    return Array.from(args).map((arg) => {
      try {
        if (arg === null) return { type: "null", value: "null" };
        if (arg === undefined) return { type: "undefined", value: "undefined" };

        const type = typeof arg;

        switch (type) {
          case "string":
          case "number":
          case "boolean":
            return { type, value: arg };

          case "function":
            return { type, value: arg.toString() };

          case "object":
            if (arg instanceof Error) {
              return {
                type: "error",
                value: arg.toString(),
                name: arg.name,
                message: arg.message,
                stack: arg.stack,
              };
            }

            try {
              // Try to stringify, with circular reference handling
              const seen = new WeakSet();
              const value = JSON.stringify(arg, (key, val) => {
                if (val != null && typeof val === "object") {
                  if (seen.has(val)) {
                    return "[Circular Reference]";
                  }
                  seen.add(val);
                }
                return val;
              });
              return { type: "object", value };
            } catch {
              return { type: "object", value: "[Object (non-serializable)]" };
            }

          default:
            return { type: "unknown", value: String(arg) };
        }
      } catch {
        return { type: "unknown", value: "[Unserializable]" };
      }
    });
  }

  // Get current stack trace
  function getStackTrace() {
    try {
      throw new Error();
    } catch (e) {
      const stack = e.stack;
      if (stack) {
        // Remove this function and the console wrapper from stack
        const lines = stack.split("\n").slice(3);
        return lines.join("\n");
      }
      return null;
    }
  }

  // Override console methods
  console.log = function (...args) {
    sendConsoleData("log", args);
    return originalConsole.log.apply(console, args);
  };

  console.warn = function (...args) {
    sendConsoleData("warn", args);
    return originalConsole.warn.apply(console, args);
  };

  console.error = function (...args) {
    sendConsoleData("error", args);
    return originalConsole.error.apply(console, args);
  };

  console.info = function (...args) {
    sendConsoleData("info", args);
    return originalConsole.info.apply(console, args);
  };

  console.debug = function (...args) {
    sendConsoleData("debug", args);
    return originalConsole.debug.apply(console, args);
  };

  console.assert = function (condition, ...args) {
    if (!condition) {
      sendConsoleData("assert", args);
    }
    return originalConsole.assert.apply(console, [condition, ...args]);
  };

  console.trace = function (...args) {
    sendConsoleData("trace", args, getStackTrace());
    return originalConsole.trace.apply(console, args);
  };

  console.group = function (...args) {
    sendConsoleData("group", args);
    return originalConsole.group.apply(console, args);
  };

  console.groupEnd = function (...args) {
    sendConsoleData("groupEnd", args);
    return originalConsole.groupEnd.apply(console, args);
  };

  console.groupCollapsed = function (...args) {
    sendConsoleData("groupCollapsed", args);
    return originalConsole.groupCollapsed.apply(console, args);
  };

  console.table = function (...args) {
    sendConsoleData("table", args);
    return originalConsole.table.apply(console, args);
  };

  console.time = function (...args) {
    sendConsoleData("time", args);
    return originalConsole.time.apply(console, args);
  };

  console.timeEnd = function (...args) {
    sendConsoleData("timeEnd", args);
    return originalConsole.timeEnd.apply(console, args);
  };

  console.count = function (...args) {
    sendConsoleData("count", args);
    return originalConsole.count.apply(console, args);
  };

  console.clear = function (...args) {
    sendConsoleData("clear", args);
    return originalConsole.clear.apply(console, args);
  };

  // Capture unhandled errors
  window.addEventListener("error", (event) => {
    try {
      const errorData = {
        type: "unhandled_error",
        timestamp: Date.now(),
        url: window.location.href,
        message: event.message,
        filename: event.filename,
        lineno: event.lineno,
        colno: event.colno,
        error: event.error
          ? {
              name: event.error.name,
              message: event.error.message,
              stack: event.error.stack,
            }
          : null,
      };

      window.postMessage(
        {
          source: "network-console-capture",
          data: errorData,
        },
        "*"
      );
    } catch (error) {
      // Fail silently
    }
  });

  // Capture unhandled promise rejections
  window.addEventListener("unhandledrejection", (event) => {
    try {
      const rejectionData = {
        type: "unhandled_rejection",
        timestamp: Date.now(),
        url: window.location.href,
        reason: event.reason,
        promise: "[Promise]",
      };

      window.postMessage(
        {
          source: "network-console-capture",
          data: rejectionData,
        },
        "*"
      );
    } catch (error) {
      // Fail silently
    }
  });

  // Listen for messages from content script injections
  window.addEventListener("message", (event) => {
    if (
      event.source !== window ||
      event.data.source !== "network-console-capture"
    ) {
      return;
    }

    // Forward enhanced console data to background script if needed
    // This can be extended to communicate with the background script directly
  });
})();
