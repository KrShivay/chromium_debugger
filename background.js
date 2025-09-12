// background.js - Service Worker for Network & Console Capture

let isCapturing = false;
let attachedTabs = new Set();
let logBuffer = [];
let batchTimer = null;

const DEFAULT_CONFIG = {
  maxLogs: 5000,
  retentionHours: 24,
  maxBodySize: 50 * 1024, // 50KB
  batchDelay: 1000, // 1 second
  whitelistDomains: [],
  blacklistDomains: [],
  redactHeaders: ["authorization", "cookie", "x-api-key"],
};

// Initialize extension
chrome.runtime.onStartup.addListener(async () => {
  const state = await chrome.storage.local.get([
    "captureActive",
    "attachedTabs",
  ]);
  if (state.captureActive) {
    isCapturing = true;
    if (state.attachedTabs) {
      for (const tabId of state.attachedTabs) {
        await attachDebugger(tabId);
      }
    }
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  // Initialize default config
  const existing = await chrome.storage.local.get("config");
  if (!existing.config) {
    await chrome.storage.local.set({ config: DEFAULT_CONFIG });
  }

  // Clean up old logs on install
  cleanupOldLogs();
});

// Handle messages from popup
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  switch (request.action) {
    case "startCapture":
      startCapture(request.tabId).then(sendResponse);
      return true;

    case "stopCapture":
      stopCapture().then(sendResponse);
      return true;

    case "getStatus":
      sendResponse({
        isCapturing,
        attachedTabs: Array.from(attachedTabs),
      });
      return false;

    case "getLogs":
      getLogs(request.limit || 10).then(sendResponse);
      return true;

    case "exportLogs":
      exportLogs().then(sendResponse);
      return true;

    case "clearLogs":
      clearLogs().then(sendResponse);
      return true;
  }
});

async function startCapture(tabId) {
  try {
    isCapturing = true;
    await chrome.storage.local.set({ captureActive: true });

    if (tabId) {
      await attachDebugger(tabId);
    } else {
      // Attach to all existing tabs
      const tabs = await chrome.tabs.query({});
      for (const tab of tabs) {
        if (
          tab.url &&
          !tab.url.startsWith("chrome://") &&
          !tab.url.startsWith("chrome-extension://")
        ) {
          await attachDebugger(tab.id);
        }
      }
    }

    return { success: true };
  } catch (error) {
    console.error("Failed to start capture:", error);
    return { success: false, error: error.message };
  }
}

async function stopCapture() {
  try {
    isCapturing = false;
    await chrome.storage.local.set({ captureActive: false, attachedTabs: [] });

    // Detach from all tabs
    for (const tabId of attachedTabs) {
      await detachDebugger(tabId);
    }
    attachedTabs.clear();

    // Flush any pending logs
    if (batchTimer) {
      clearTimeout(batchTimer);
      await flushLogBuffer();
    }

    return { success: true };
  } catch (error) {
    console.error("Failed to stop capture:", error);
    return { success: false, error: error.message };
  }
}

async function attachDebugger(tabId) {
  try {
    // Check if already attached
    if (attachedTabs.has(tabId)) {
      return;
    }

    await chrome.debugger.attach({ tabId }, "1.3");
    attachedTabs.add(tabId);

    // Update stored attached tabs
    await chrome.storage.local.set({ attachedTabs: Array.from(attachedTabs) });

    // Enable required domains
    await chrome.debugger.sendCommand({ tabId }, "Network.enable");
    await chrome.debugger.sendCommand({ tabId }, "Runtime.enable");

    console.log(`Debugger attached to tab ${tabId}`);
  } catch (error) {
    console.error(`Failed to attach debugger to tab ${tabId}:`, error);
    if (chrome.runtime.lastError) {
      console.error(chrome.runtime.lastError);
    }
  }
}

async function detachDebugger(tabId) {
  try {
    if (attachedTabs.has(tabId)) {
      await chrome.debugger.detach({ tabId });
      attachedTabs.delete(tabId);
      console.log(`Debugger detached from tab ${tabId}`);
    }
  } catch (error) {
    console.error(`Failed to detach debugger from tab ${tabId}:`, error);
  }
}

// Handle debugger events
chrome.debugger.onEvent.addListener(async (source, method, params) => {
  if (!isCapturing) return;

  const tabId = source.tabId;
  const timestamp = Date.now();

  try {
    switch (method) {
      case "Network.requestWillBeSent":
        await handleNetworkRequest(tabId, timestamp, params);
        break;

      case "Network.responseReceived":
        await handleNetworkResponse(tabId, timestamp, params);
        break;

      case "Network.webSocketCreated":
        await handleWebSocketCreated(tabId, timestamp, params);
        break;

      case "Network.webSocketFrameSent":
        await handleWebSocketFrame(tabId, timestamp, params, "sent");
        break;

      case "Network.webSocketFrameReceived":
        await handleWebSocketFrame(tabId, timestamp, params, "received");
        break;

      case "Runtime.consoleAPICalled":
        await handleConsoleLog(tabId, timestamp, params);
        break;

      case "Runtime.exceptionThrown":
        await handleException(tabId, timestamp, params);
        break;
    }
  } catch (error) {
    console.error("Error handling debugger event:", error);
  }
});

// Handle debugger detach
chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId;
  attachedTabs.delete(tabId);
  console.log(`Debugger detached from tab ${tabId}, reason: ${reason}`);

  // Update stored attached tabs
  chrome.storage.local.set({ attachedTabs: Array.from(attachedTabs) });
});

// Handle new tabs
chrome.tabs.onCreated.addListener(async (tab) => {
  if (
    isCapturing &&
    tab.url &&
    !tab.url.startsWith("chrome://") &&
    !tab.url.startsWith("chrome-extension://")
  ) {
    // Small delay to ensure tab is ready
    setTimeout(() => attachDebugger(tab.id), 500);
  }
});

// Handle tab updates
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (
    isCapturing &&
    changeInfo.status === "loading" &&
    tab.url &&
    !tab.url.startsWith("chrome://") &&
    !tab.url.startsWith("chrome-extension://")
  ) {
    await attachDebugger(tabId);
  }
});

// Handle tab removal
chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (attachedTabs.has(tabId)) {
    attachedTabs.delete(tabId);
    await chrome.storage.local.set({ attachedTabs: Array.from(attachedTabs) });
  }
});

async function handleNetworkRequest(tabId, timestamp, params) {
  const config = await getConfig();
  const request = params.request;

  // Apply domain filtering
  const url = new URL(request.url);
  if (!shouldCaptureUrl(url, config)) return;

  const logEntry = {
    id: generateId(),
    type: "network_request",
    tabId,
    timestamp,
    requestId: params.requestId,
    method: request.method,
    url: request.url,
    headers: redactHeaders(request.headers, config.redactHeaders),
    body: truncateBody(request.postData, config.maxBodySize),
    initiator: params.initiator,
  };

  addToBuffer(logEntry);
}

async function handleNetworkResponse(tabId, timestamp, params) {
  const config = await getConfig();
  const response = params.response;

  // Apply domain filtering
  const url = new URL(response.url);
  if (!shouldCaptureUrl(url, config)) return;

  let responseBody = null;
  try {
    // Try to get response body
    const bodyResult = await chrome.debugger.sendCommand(
      { tabId },
      "Network.getResponseBody",
      { requestId: params.requestId }
    );
    responseBody = truncateBody(bodyResult.body, config.maxBodySize);
  } catch (error) {
    // Response body might not be available
  }

  const logEntry = {
    id: generateId(),
    type: "network_response",
    tabId,
    timestamp,
    requestId: params.requestId,
    url: response.url,
    status: response.status,
    statusText: response.statusText,
    mimeType: response.mimeType,
    headers: redactHeaders(response.headers, config.redactHeaders),
    body: responseBody,
  };

  addToBuffer(logEntry);
}

async function handleWebSocketCreated(tabId, timestamp, params) {
  const logEntry = {
    id: generateId(),
    type: "websocket_created",
    tabId,
    timestamp,
    requestId: params.requestId,
    url: params.url,
    initiator: params.initiator,
  };

  addToBuffer(logEntry);
}

async function handleWebSocketFrame(tabId, timestamp, params, direction) {
  const config = await getConfig();

  const logEntry = {
    id: generateId(),
    type: `websocket_frame_${direction}`,
    tabId,
    timestamp,
    requestId: params.requestId,
    opcode: params.response.opcode,
    mask: params.response.mask,
    payloadData: truncateBody(params.response.payloadData, config.maxBodySize),
  };

  addToBuffer(logEntry);
}

async function handleConsoleLog(tabId, timestamp, params) {
  const logEntry = {
    id: generateId(),
    type: "console_log",
    tabId,
    timestamp,
    level: params.type,
    args: params.args.map((arg) => ({
      type: arg.type,
      value: arg.value !== undefined ? arg.value : arg.description,
    })),
    stackTrace: params.stackTrace,
  };

  addToBuffer(logEntry);
}

async function handleException(tabId, timestamp, params) {
  const logEntry = {
    id: generateId(),
    type: "exception",
    tabId,
    timestamp,
    text: params.exceptionDetails.text,
    url: params.exceptionDetails.url,
    lineNumber: params.exceptionDetails.lineNumber,
    columnNumber: params.exceptionDetails.columnNumber,
    stackTrace: params.exceptionDetails.stackTrace,
  };

  addToBuffer(logEntry);
}

function addToBuffer(logEntry) {
  logBuffer.push(logEntry);

  // Schedule batch write
  if (!batchTimer) {
    batchTimer = setTimeout(async () => {
      await flushLogBuffer();
    }, DEFAULT_CONFIG.batchDelay);
  }
}

async function flushLogBuffer() {
  if (logBuffer.length === 0) return;

  try {
    const config = await getConfig();
    const existing = await chrome.storage.local.get("logs");
    let logs = existing.logs || [];

    // Add new logs
    logs.push(...logBuffer);

    // Apply size limit (FIFO)
    if (logs.length > config.maxLogs) {
      logs = logs.slice(-config.maxLogs);
    }

    await chrome.storage.local.set({ logs, lastUpdated: Date.now() });

    logBuffer = [];
    batchTimer = null;

    console.log(`Flushed ${logBuffer.length} logs to storage`);
  } catch (error) {
    console.error("Failed to flush log buffer:", error);

    // Handle storage quota exceeded
    if (error.message.includes("QUOTA_EXCEEDED")) {
      await handleStorageQuotaExceeded();
    }
  }
}

async function handleStorageQuotaExceeded() {
  try {
    const existing = await chrome.storage.local.get("logs");
    let logs = existing.logs || [];

    // Remove oldest 25% of logs
    const removeCount = Math.floor(logs.length * 0.25);
    logs = logs.slice(removeCount);

    await chrome.storage.local.set({ logs });
    console.log(`Removed ${removeCount} old logs due to quota exceeded`);
  } catch (error) {
    console.error("Failed to handle storage quota exceeded:", error);
  }
}

async function getLogs(limit = 10) {
  try {
    const existing = await chrome.storage.local.get("logs");
    const logs = existing.logs || [];
    return logs.slice(-limit).reverse(); // Most recent first
  } catch (error) {
    console.error("Failed to get logs:", error);
    return [];
  }
}

async function exportLogs() {
  try {
    const existing = await chrome.storage.local.get("logs");
    const logs = existing.logs || [];

    const exportData = {
      exportTime: new Date().toISOString(),
      totalLogs: logs.length,
      logs: logs,
    };

    const jsonString = JSON.stringify(exportData, null, 2);

    // Convert to base64 data URL
    const blob = new Blob([jsonString], { type: "application/json" });

    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = function () {
        const dataUrl = reader.result;

        const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
        const filename = `network-console-capture-${timestamp}.json`;

        chrome.downloads.download(
          {
            url: dataUrl,
            filename: filename,
            saveAs: true,
          },
          (downloadId) => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
            } else {
              resolve({ success: true, filename });
            }
          }
        );
      };
      reader.onerror = () => reject(new Error("Failed to read blob"));
      reader.readAsDataURL(blob);
    });
  } catch (error) {
    console.error("Failed to export logs:", error);
    return { success: false, error: error.message };
  }
}

async function clearLogs() {
  try {
    await chrome.storage.local.remove("logs");
    logBuffer = [];
    return { success: true };
  } catch (error) {
    console.error("Failed to clear logs:", error);
    return { success: false, error: error.message };
  }
}

async function cleanupOldLogs() {
  try {
    const config = await getConfig();
    const existing = await chrome.storage.local.get("logs");
    const logs = existing.logs || [];

    const cutoffTime = Date.now() - config.retentionHours * 60 * 60 * 1000;
    const filteredLogs = logs.filter((log) => log.timestamp > cutoffTime);

    if (filteredLogs.length !== logs.length) {
      await chrome.storage.local.set({ logs: filteredLogs });
      console.log(`Cleaned up ${logs.length - filteredLogs.length} old logs`);
    }
  } catch (error) {
    console.error("Failed to cleanup old logs:", error);
  }
}

// Run cleanup periodically
setInterval(cleanupOldLogs, 60 * 60 * 1000); // Every hour

async function getConfig() {
  const result = await chrome.storage.local.get("config");
  return { ...DEFAULT_CONFIG, ...result.config };
}

function shouldCaptureUrl(url, config) {
  const hostname = url.hostname;

  // Check blacklist first
  if (config.blacklistDomains.some((domain) => hostname.includes(domain))) {
    return false;
  }

  // Check whitelist (if not empty, only capture whitelisted domains)
  if (config.whitelistDomains.length > 0) {
    return config.whitelistDomains.some((domain) => hostname.includes(domain));
  }

  return true;
}

function redactHeaders(headers, redactList) {
  const redacted = { ...headers };

  for (const key of redactList) {
    for (const headerName of Object.keys(redacted)) {
      if (headerName.toLowerCase() === key.toLowerCase()) {
        redacted[headerName] = "[REDACTED]";
      }
    }
  }

  return redacted;
}

function truncateBody(body, maxSize) {
  if (!body) return null;

  if (typeof body === "string") {
    return body.length > maxSize
      ? body.substring(0, maxSize) + "...[TRUNCATED]"
      : body;
  }

  return body;
}

function generateId() {
  return Date.now().toString(36) + Math.random().toString(36).substr(2);
}
