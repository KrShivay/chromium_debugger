// background.js - Capture + normalization + IndexedDB storage pipeline

const DB_NAME = "ncc_logs";
const DB_VERSION = 2;
const SCHEMA_VERSION = 3;

const STORE_RAW = "raw_events";
const STORE_NETWORK = "network_transactions";
const STORE_CONSOLE = "console_events";
const STORE_WS = "ws_events";
const STORE_EXCEPTION = "exception_events";
const STORE_SESSIONS = "meta_sessions";

const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const DEDUPE_WINDOW_MS = 120;

const DEFAULT_CONFIG = {
  maxLogs: 5000,
  retentionHours: 24,
  maxBodySizeBytes: 50 * 1024,
  batchDelay: 1000,
  maxBatchSize: 300,
  maxQueueSize: 5000,
  pendingNetworkLimit: 8000,
  whitelistDomains: [],
  blacklistDomains: [],
  redactHeaders: [],
  redactCookies: true,
  redactAuth: true,
  redactApiKeys: true,
  // Bumped when redaction defaults change so older saved configs pick them up.
  redactionVersion: 1,
  captureRequestBodies: true,
  captureResponseBodies: true,
  captureWebSockets: true,
  captureConsole: true,
  captureExceptions: true,
  exportFormat: "json",
  includeTimestamps: true,
  includeTabInfo: true,
  compressExports: false,
};

let isCapturing = false;
let currentSessionId = null;
let attachedTabs = new Set();

let flushTimer = null;
let cleanupTimer = null;

let cachedConfig = null;
let configCacheAt = 0;

const pendingNetworkByKey = new Map();
const networkFlowByRequest = new Map();
const queue = {
  raw: [],
  network: [],
  console: [],
  ws: [],
  exception: [],
};
const dedupeMap = new Map();
let lastDetachInfo = null;
let initPromise = null;
let captureOperation = Promise.resolve();
const pendingAttachments = new Map();
const consoleHealth = {
  lastConsoleEventAt: null,
  lastConsoleSource: null,
  droppedCount: 0,
};

function sharedEnvelope({ id, type, sessionId, tabId, tsWall, searchText, filterKeys = {} }) {
  return {
    id,
    type,
    sessionId,
    tabId,
    tsWall,
    searchText: String(searchText || "").toLowerCase(),
    filterKeys,
    schemaVersion: SCHEMA_VERSION,
  };
}

ensureWorkerInitialized().catch((error) => {
  console.warn("Worker initialization failed:", error?.message || error);
});

chrome.runtime.onInstalled.addListener(async () => {
  await ensureWorkerInitialized({ force: true, includeRestore: false });
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureWorkerInitialized({ force: true, includeRestore: true });
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  ensureWorkerInitialized()
    .then(() => handleRuntimeMessage(request, sender))
    .then(sendResponse)
    .catch((error) => {
      console.error("Runtime message failed:", error);
      sendResponse({ success: false, error: error.message });
    });
  return true;
});

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  await ensureWorkerInitialized();
  if (!isCapturing || !source.tabId) return;

  const tabId = source.tabId;
  const config = await getConfig();
  const now = Date.now();

  try {
    switch (method) {
      case "Network.requestWillBeSent":
        await onNetworkRequest(tabId, params, now, config);
        break;
      case "Network.responseReceived":
        await onNetworkResponse(tabId, params, now, config);
        break;
      case "Network.requestWillBeSentExtraInfo":
        await onNetworkRequestExtraInfo(tabId, params, now, config);
        break;
      case "Network.responseReceivedExtraInfo":
        await onNetworkResponseExtraInfo(tabId, params, now, config);
        break;
      case "Network.loadingFinished":
        await onNetworkLoadingFinished(tabId, params, now, config);
        break;
      case "Network.loadingFailed":
        await onNetworkLoadingFailed(tabId, params, now, config);
        break;
      case "Network.webSocketCreated":
        if (config.captureWebSockets) {
          await onWebSocketCreated(tabId, params, now, config);
        }
        break;
      case "Network.webSocketFrameSent":
        if (config.captureWebSockets) {
          await onWebSocketFrame(tabId, params, now, config, "sent");
        }
        break;
      case "Network.webSocketFrameReceived":
        if (config.captureWebSockets) {
          await onWebSocketFrame(tabId, params, now, config, "received");
        }
        break;
      case "Runtime.consoleAPICalled":
        if (config.captureConsole) {
          await onConsoleFromCdp(tabId, params, now);
        }
        break;
      case "Runtime.exceptionThrown":
        if (config.captureExceptions) {
          await onExceptionFromCdp(tabId, params, now);
        }
        break;
      default:
        break;
    }
  } catch (error) {
    console.error(`Failed handling ${method}:`, error);
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (!source.tabId) return;
  const detachReason = String(reason || "unknown");
  finalizePendingForTab(source.tabId, `debugger_detach:${detachReason}`).catch(
    (_error) => {
      // no-op
    }
  );
  lastDetachInfo = {
    tabId: source.tabId,
    reason: detachReason,
    at: Date.now(),
  };
  attachedTabs.delete(source.tabId);

  // The user dismissed Chrome's "is debugging this browser" bar: stop instead of re-attaching.
  if (detachReason === "canceled_by_user") {
    isCapturing = false;
  }

  chrome.storage.local
    .set({
      captureActive: isCapturing,
      attachedTabs: Array.from(attachedTabs),
      lastDetachInfo,
    })
    .catch((error) => {
      console.warn("Failed to save state after debugger detach:", error?.message || error);
    });

  if (isCapturing) {
    setTimeout(() => {
      if (!isCapturing) return;
      attachDebuggerQuietly(source.tabId, "Re-attach after detach");
    }, 250);
  }
  console.log(`Debugger detached from tab ${source.tabId}, reason=${detachReason}`);
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await ensureWorkerInitialized();
  if (!isCapturing) return;
  if (changeInfo.status !== "loading" && changeInfo.status !== "complete") return;
  if (!isCapturableUrl(tab?.url)) return;
  await attachDebuggerQuietly(tabId, "Attach on tab update");
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  await ensureWorkerInitialized();
  if (!isCapturing || !tabId) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!isCapturableUrl(tab?.url)) return;
    await attachDebuggerQuietly(tabId, "Attach on tab activate");
  } catch (_error) {
    // no-op
  }
});

chrome.tabs.onCreated.addListener((tab) => {
  ensureWorkerInitialized()
    .then(() => {
      if (!isCapturing || !isCapturableUrl(tab.url)) return;
      setTimeout(() => {
        // Capture may have stopped while this attach was waiting.
        if (!isCapturing) return;
        attachDebuggerQuietly(tab.id, "Attach on tab create");
      }, 300);
    })
    .catch((_error) => {
      // no-op
    });
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (!attachedTabs.has(tabId)) return;
  attachedTabs.delete(tabId);
  await persistAttachedTabs();
});

async function ensureWorkerInitialized(options = {}) {
  const { force = false, includeRestore = true } = options;
  if (!force && initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    await ensureConfig();
    if (includeRestore) {
      await restoreCaptureState();
    }
    scheduleCleanup();
    try {
      await migrateLegacyLogsReadThrough();
    } catch (error) {
      console.warn("Legacy migration skipped:", error?.message || error);
    }
  })().catch((error) => {
    initPromise = null;
    throw error;
  });

  return initPromise;
}

// Start/stop run one at a time so a stop can never interleave with a half-finished start.
function queueCaptureOperation(operation) {
  const pending = captureOperation.then(operation);
  captureOperation = pending.catch(() => {});
  return pending;
}

async function handleRuntimeMessage(request, sender) {
  if (!request || typeof request !== "object") {
    return { success: false, error: "Invalid request" };
  }
  switch (request.action) {
    case "startCapture":
      return queueCaptureOperation(() => startCapture(request.tabId));
    case "stopCapture":
      return queueCaptureOperation(stopCapture);
    case "getStatus":
      {
        await captureOperation;
        const config = await getConfig();
        return {
          isCapturing,
          attachedTabs: Array.from(attachedTabs),
          currentSessionId,
          lastDetachInfo,
          consoleCaptureEnabled: Boolean(config.captureConsole),
          consoleLastEventAt: consoleHealth.lastConsoleEventAt,
          consoleLastSource: consoleHealth.lastConsoleSource,
          consoleDroppedCount: consoleHealth.droppedCount,
        };
      }
    case "getLogs":
      return getRecentActivity(request.limit || 10);
    case "getViewerData":
      return getViewerData(request || {});
    case "getCounts":
      return getCounts();
    case "getNetworkTransaction":
      return getNetworkTransaction(request.transactionId);
    case "exportLogs":
      return exportLogs(request || {});
    case "clearLogs":
      return clearLogs();
    case "ingestPageEvent":
      return ingestPageEvent(sender, request.data);
    default:
      return { success: false, error: `Unsupported action: ${request.action}` };
  }
}

async function startCapture(tabId) {
  const wasCapturing = isCapturing;
  const previousSessionId = currentSessionId;
  const previousTabs = new Set(attachedTabs);

  try {
    isCapturing = true;
    currentSessionId = generateSessionId();
    consoleHealth.lastConsoleEventAt = null;
    consoleHealth.lastConsoleSource = null;
    consoleHealth.droppedCount = 0;

    if (tabId !== undefined && tabId !== null) {
      await attachDebugger(tabId);
    } else {
      const tabs = await chrome.tabs.query({});
      for (const tab of tabs) {
        if (isCapturableUrl(tab.url)) {
          await attachDebuggerQuietly(tab.id, "Attach on start");
        }
      }
    }

    if (attachedTabs.size === 0) {
      throw new Error("Could not attach to any browser tabs");
    }

    await chrome.storage.local.set({
      captureActive: true,
      attachedTabs: Array.from(attachedTabs),
      currentSessionId,
    });

    try {
      await putSessionMeta({
        sessionId: currentSessionId,
        startedAt: Date.now(),
        endedAt: null,
      });
    } catch (error) {
      console.warn("Failed to save session metadata:", error?.message || error);
    }

    return { success: true, sessionId: currentSessionId };
  } catch (error) {
    console.error("Failed to start capture:", error);
    // Roll back debuggers attached by this start so a failed start leaves no tabs held.
    for (const attachedTabId of Array.from(attachedTabs)) {
      if (!previousTabs.has(attachedTabId)) await detachDebugger(attachedTabId);
    }
    isCapturing = wasCapturing && attachedTabs.size > 0;
    if (!isCapturing || wasCapturing) currentSessionId = previousSessionId;
    try {
      await chrome.storage.local.set({
        captureActive: isCapturing,
        attachedTabs: Array.from(attachedTabs),
        currentSessionId,
      });
    } catch (storageError) {
      console.error("Failed to save capture state after start failure:", storageError);
    }
    return { success: false, error: errorText(error) };
  }
}

async function stopCapture() {
  isCapturing = false;
  // Let in-flight attaches finish so their debuggers get detached below.
  await Promise.allSettled(Array.from(pendingAttachments.values()));

  let detachFailed = false;
  for (const tabId of Array.from(attachedTabs)) {
    if (!(await detachDebugger(tabId))) detachFailed = true;
  }

  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }

  let flushError = null;
  try {
    await flushQueue();
  } catch (error) {
    flushError = error;
    console.error("Failed to flush pending logs on stop:", error);
  }

  if (currentSessionId) {
    try {
      const existing = await getSessionMeta(currentSessionId);
      await putSessionMeta({
        sessionId: currentSessionId,
        startedAt: existing?.startedAt || Date.now(),
        endedAt: Date.now(),
      });
    } catch (error) {
      console.warn("Failed to save session end:", error?.message || error);
    }
  }

  try {
    await chrome.storage.local.set({
      captureActive: false,
      attachedTabs: Array.from(attachedTabs),
      currentSessionId,
    });
  } catch (error) {
    console.error("Failed to save stopped capture state:", error);
    return {
      success: false,
      error: `Capture stopped, but failed to save capture state: ${errorText(error)}`,
    };
  }

  if (detachFailed) {
    return {
      success: false,
      error: "Capture stopped, but some debuggers could not be detached. Try Stop Capture again.",
    };
  }
  if (flushError) {
    return { success: false, error: "Capture stopped, but pending logs could not be saved." };
  }

  return { success: true };
}

async function restoreCaptureState() {
  const state = await chrome.storage.local.get([
    "captureActive",
    "attachedTabs",
    "currentSessionId",
    "lastDetachInfo",
  ]);

  if (!state.captureActive) {
    isCapturing = false;
    return;
  }

  isCapturing = true;
  currentSessionId = state.currentSessionId || generateSessionId();
  lastDetachInfo = state.lastDetachInfo || null;

  const candidateTabIds = new Set(
    Array.isArray(state.attachedTabs) ? state.attachedTabs.filter(Boolean) : []
  );
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (tab?.id && isCapturableUrl(tab.url)) {
      candidateTabIds.add(tab.id);
    }
  }

  for (const tabId of candidateTabIds) {
    await attachDebuggerQuietly(tabId, "Restore attach");
  }
}

// Concurrent requests for the same tab share one attach.
async function attachDebugger(tabId) {
  if (!tabId) return false;
  if (pendingAttachments.has(tabId)) return pendingAttachments.get(tabId);
  const pending = attachDebuggerToTab(tabId);
  pendingAttachments.set(tabId, pending);
  try {
    return await pending;
  } finally {
    pendingAttachments.delete(tabId);
  }
}

async function attachDebuggerQuietly(tabId, label) {
  try {
    return await attachDebugger(tabId);
  } catch (error) {
    console.warn(`${label} failed for tab ${tabId}:`, errorText(error));
    return false;
  }
}

async function attachDebuggerToTab(tabId) {
  if (attachedTabs.has(tabId)) {
    try {
      await enableCaptureDomains(tabId);
    } catch (_error) {
      // no-op: onDetach clears state if the session is really gone
    }
    return true;
  }

  let didAttach = false;
  try {
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
      didAttach = true;
    } catch (error) {
      // After a worker restart this extension may still own the session.
      if (!errorText(error).includes("Another debugger is already attached")) throw error;
    }
    await enableCaptureDomains(tabId);
    attachedTabs.add(tabId);
    await persistAttachedTabs();
    return true;
  } catch (error) {
    const tabClosed = errorText(error).startsWith("No tab with given id");
    attachedTabs.delete(tabId);
    if (didAttach) {
      try {
        await chrome.debugger.detach({ tabId });
      } catch (_detachError) {
        // no-op: the tab may already be gone
      }
    }
    await persistAttachedTabs();
    if (tabClosed) return false;
    throw error;
  }
}

async function enableCaptureDomains(tabId) {
  await chrome.debugger.sendCommand({ tabId }, "Network.enable");
  await chrome.debugger.sendCommand({ tabId }, "Runtime.enable");
}

// Returns false when the debugger is still attached, so the tab stays tracked for a retry.
async function detachDebugger(tabId) {
  if (!attachedTabs.has(tabId)) return true;

  try {
    await chrome.debugger.detach({ tabId });
  } catch (error) {
    const message = errorText(error);
    if (!message.startsWith("No tab with given id") && !message.includes("not attached")) {
      console.warn(`Detach debugger failed for tab ${tabId}:`, message);
      return false;
    }
  }

  attachedTabs.delete(tabId);
  await persistAttachedTabs();
  return true;
}

async function persistAttachedTabs() {
  try {
    await chrome.storage.local.set({ attachedTabs: Array.from(attachedTabs) });
  } catch (error) {
    console.warn("Failed to save attached tabs:", errorText(error));
  }
}

function errorText(error) {
  return error?.message || chrome.runtime.lastError?.message || String(error || "");
}

async function onNetworkRequest(tabId, params, now, config) {
  const request = params.request || {};
  if (!request.url) return;

  if (params.redirectResponse) {
    finalizeRedirectTransaction(tabId, params.requestId, params.redirectResponse, request.url, now, config);
    advanceRedirectTransaction(tabId, params.requestId);
  }

  const parsed = safeUrl(request.url);
  if (!parsed || !shouldCaptureUrl(parsed.hostname, config)) {
    clearRequestFlow(tabId, params.requestId);
    return;
  }
  const queryParams = parseQueryParams(parsed.searchParams);

  const transactionId = getActiveTransactionId(tabId, params.requestId);
  const requestBody = config.captureRequestBodies
    ? truncateText(request.postData || null, config.maxBodySizeBytes)
    : createOmittedBody("request body capture disabled");

  const requestHeaders = redactHeadersObject(request.headers || {}, config);
  const requestCookies = config.redactCookies
    ? []
    : parseCookieHeader(request.headers?.Cookie || request.headers?.cookie || "");

  const txn = ensurePendingTransaction(transactionId, {
    transactionId,
    requestId: params.requestId,
    tabId,
    sessionId: currentSessionId,
    method: request.method || "GET",
    url: request.url,
    domain: parsed.hostname,
    path: parsed.pathname,
    queryParams,
    requestHeaders,
    requestCookies,
    requestBody,
    initiator: params.initiator || null,
    requestTimestamp: now,
    responseTimestamp: null,
    endTimestamp: null,
    status: null,
    statusText: "",
    mimeType: "",
    responseHeaders: {},
    responseCookies: [],
    responseBody: createPendingBody(),
    encodedDataLength: null,
    requestSize: estimateHeadersAndBodySize(requestHeaders, requestBody.value),
    responseSize: null,
    totalSize: null,
    durationMs: null,
    startTimeFormatted: formatTimestamp(now),
    statusCategory: "pending",
    transferSize: null,
    protocol: null,
    remoteIp: null,
    remotePort: null,
    connectionId: null,
    connectionReused: null,
    timing: createTimingDetails(),
    lastUpdated: now,
  });

  // Request data is authoritative. If the transaction was created from response-first events,
  // backfill method/url/request metadata here so non-GET methods (e.g. OPTIONS) are retained.
  txn.method = request.method || txn.method || "GET";
  txn.url = request.url || txn.url || "";
  txn.domain = parsed.hostname || txn.domain || "";
  txn.path = parsed.pathname || txn.path || "";
  txn.queryParams = queryParams;
  txn.requestHeaders = requestHeaders;
  txn.requestCookies = requestCookies;
  txn.requestBody = requestBody;
  txn.initiator = params.initiator || txn.initiator || null;
  txn.requestTimestamp = txn.requestTimestamp || now;
  txn.lastUpdated = now;

  enqueueRaw(
    createRawEnvelope({
      tabId,
      kind: "network_request",
      requestId: params.requestId,
      payload: {
        method: txn.method,
        url: request.url,
        headers: requestHeaders,
        body: requestBody,
        initiator: params.initiator || null,
      },
      captureSource: "cdp",
    })
  );

  enqueueNetwork(finalizeNetworkMetrics(txn));
  scheduleFlush(config.batchDelay);

  if (config.captureRequestBodies && request.postData == null && request.hasPostData) {
    // Fetched after the record exists so later lifecycle events are never blocked on it.
    const postData = await getRequestPostData(tabId, params);
    if (postData != null) {
      txn.requestBody = truncateText(postData, config.maxBodySizeBytes);
      enqueueNetwork(finalizeNetworkMetrics(txn));
      scheduleFlush(config.batchDelay);
    }
  }
}

// CDP omits inline postData for multipart and large bodies; fetch it, else decode postDataEntries.
async function getRequestPostData(tabId, params) {
  const request = params.request || {};
  if (request.postData != null || !request.hasPostData) return request.postData ?? undefined;
  try {
    const result = await chrome.debugger.sendCommand({ tabId }, "Network.getRequestPostData", {
      requestId: params.requestId,
    });
    if (result && typeof result.postData === "string") return result.postData;
  } catch (_error) {
    // Body may be unavailable (e.g. file blobs); try the entries below.
  }
  if (!Array.isArray(request.postDataEntries)) return undefined;
  try {
    const binary = request.postDataEntries
      .map((entry) => (entry.bytes ? atob(entry.bytes) : ""))
      .join("");
    return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  } catch (_error) {
    return undefined;
  }
}

async function onNetworkResponse(tabId, params, now, config) {
  const response = params.response || {};
  if (!response.url) return;

  const parsed = safeUrl(response.url);
  if (!parsed || !shouldCaptureUrl(parsed.hostname, config)) return;

  const transactionId = getActiveTransactionId(tabId, params.requestId);
  const existing = ensurePendingTransaction(transactionId, {
    transactionId,
    requestId: params.requestId,
    tabId,
    sessionId: currentSessionId,
    method: "UNKNOWN",
    url: response.url,
    domain: parsed.hostname,
    path: parsed.pathname,
    queryParams: parseQueryParams(parsed.searchParams),
    requestHeaders: {},
    requestCookies: [],
    requestBody: createPendingBody(),
    initiator: null,
    requestTimestamp: now,
    responseTimestamp: now,
    endTimestamp: null,
    status: response.status || null,
    statusText: response.statusText || "",
    mimeType: response.mimeType || "",
    responseHeaders: redactHeadersObject(response.headers || {}, config),
    responseCookies: config.redactCookies
      ? []
      : parseSetCookieHeader(response.headers?.["set-cookie"] || response.headers?.["Set-Cookie"]),
    responseBody: createPendingBody(),
    encodedDataLength: null,
    requestSize: null,
    responseSize: null,
    totalSize: null,
    durationMs: null,
    startTimeFormatted: formatTimestamp(now),
    statusCategory: statusToCategory(response.status),
    transferSize: null,
    protocol: response.protocol || null,
    remoteIp: response.remoteIPAddress || null,
    remotePort: numberOrNull(response.remotePort),
    connectionId: response.connectionId ?? null,
    connectionReused:
      typeof response.connectionReused === "boolean" ? response.connectionReused : null,
    timing: normalizeResponseTiming(response.timing),
    lastUpdated: now,
  });

  existing.status = response.status ?? existing.status;
  existing.statusText = response.statusText || existing.statusText;
  existing.mimeType = response.mimeType || existing.mimeType;
  existing.responseHeaders = redactHeadersObject(response.headers || {}, config);
  existing.responseCookies = config.redactCookies
    ? []
    : parseSetCookieHeader(response.headers?.["set-cookie"] || response.headers?.["Set-Cookie"]);
  existing.responseTimestamp = now;
  existing.statusCategory = statusToCategory(existing.status);
  existing.protocol = response.protocol || existing.protocol;
  existing.remoteIp = response.remoteIPAddress || existing.remoteIp;
  existing.remotePort = numberOrNull(response.remotePort) ?? existing.remotePort;
  existing.connectionId = response.connectionId ?? existing.connectionId;
  if (typeof response.connectionReused === "boolean") {
    existing.connectionReused = response.connectionReused;
  }
  existing.timing = mergeTiming(existing.timing, normalizeResponseTiming(response.timing));
  existing.lastUpdated = now;

  enqueueRaw(
    createRawEnvelope({
      tabId,
      kind: "network_response",
      requestId: params.requestId,
      payload: {
        status: existing.status,
        statusText: existing.statusText,
        mimeType: existing.mimeType,
        headers: existing.responseHeaders,
        url: response.url,
      },
      captureSource: "cdp",
    })
  );

  enqueueNetwork(finalizeNetworkMetrics(existing));
  scheduleFlush(config.batchDelay);
}

async function onNetworkRequestExtraInfo(tabId, params, now, config) {
  const transactionId = getActiveTransactionId(tabId, params.requestId);
  const txn = ensurePendingTransaction(transactionId, {
    transactionId,
    requestId: params.requestId,
    tabId,
    sessionId: currentSessionId,
    method: "UNKNOWN",
    url: "",
    domain: "",
    path: "",
    queryParams: {},
    requestHeaders: {},
    requestCookies: [],
    requestBody: createPendingBody(),
    initiator: null,
    requestTimestamp: now,
    responseTimestamp: null,
    endTimestamp: null,
    status: null,
    statusText: "",
    mimeType: "",
    responseHeaders: {},
    responseCookies: [],
    responseBody: createPendingBody(),
    encodedDataLength: null,
    requestSize: null,
    responseSize: null,
    totalSize: null,
    durationMs: null,
    startTimeFormatted: formatTimestamp(now),
    statusCategory: "pending",
    transferSize: null,
    protocol: null,
    remoteIp: null,
    remotePort: null,
    connectionId: null,
    connectionReused: null,
    timing: createTimingDetails(),
    lastUpdated: now,
  });

  const headers = redactHeadersObject(params.headers || {}, config);
  txn.requestHeaders = headers;

  if (config.redactCookies) {
    txn.requestCookies = [];
  } else {
    const cookieHeader = headers.Cookie || headers.cookie || "";
    const parsedFromHeader = parseCookieHeader(cookieHeader);
    const parsedFromAssociation = Array.isArray(params.associatedCookies)
      ? params.associatedCookies
          .map((entry) => entry?.cookie)
          .filter(Boolean)
          .map((cookie) => ({
            name: String(cookie.name || ""),
            value: String(cookie.value || ""),
          }))
          .filter((cookie) => cookie.name)
      : [];

    txn.requestCookies = parsedFromHeader.length ? parsedFromHeader : parsedFromAssociation;
  }

  txn.lastUpdated = now;

  enqueueNetwork(finalizeNetworkMetrics(txn));
  scheduleFlush(config.batchDelay);
}

async function onNetworkResponseExtraInfo(tabId, params, now, config) {
  const transactionId = getActiveTransactionId(tabId, params.requestId);
  const txn = ensurePendingTransaction(transactionId, {
    transactionId,
    requestId: params.requestId,
    tabId,
    sessionId: currentSessionId,
    method: "UNKNOWN",
    url: "",
    domain: "",
    path: "",
    queryParams: {},
    requestHeaders: {},
    requestCookies: [],
    requestBody: createPendingBody(),
    initiator: null,
    requestTimestamp: now,
    responseTimestamp: now,
    endTimestamp: null,
    status: null,
    statusText: "",
    mimeType: "",
    responseHeaders: {},
    responseCookies: [],
    responseBody: createPendingBody(),
    encodedDataLength: null,
    requestSize: null,
    responseSize: null,
    totalSize: null,
    durationMs: null,
    startTimeFormatted: formatTimestamp(now),
    statusCategory: "pending",
    transferSize: null,
    protocol: null,
    remoteIp: null,
    remotePort: null,
    connectionId: null,
    connectionReused: null,
    timing: createTimingDetails(),
    lastUpdated: now,
  });

  const headers = redactHeadersObject(params.headers || {}, config);
  txn.responseHeaders = headers;
  if (!txn.status && params.statusCode) {
    txn.status = params.statusCode;
    txn.statusCategory = statusToCategory(txn.status);
  }

  txn.responseCookies = config.redactCookies
    ? []
    : parseSetCookieHeader(headers["set-cookie"] || headers["Set-Cookie"]);
  txn.lastUpdated = now;

  enqueueNetwork(finalizeNetworkMetrics(txn));
  scheduleFlush(config.batchDelay);
}

async function onNetworkLoadingFinished(tabId, params, now, config) {
  const transactionId = getActiveTransactionId(tabId, params.requestId);
  const existing = pendingNetworkByKey.get(transactionId);
  if (!existing) return;

  existing.endTimestamp = now;
  existing.encodedDataLength =
    typeof params.encodedDataLength === "number" ? params.encodedDataLength : null;
  existing.transferSize = existing.encodedDataLength;
  existing.timing = mergeTiming(existing.timing, {
    startTime: existing.requestTimestamp || null,
    responseReceivedTime: existing.responseTimestamp || null,
    endTime: existing.endTimestamp || null,
  });

  if (config.captureResponseBodies && !existing.responseBody?.value) {
    try {
      const bodyResult = await chrome.debugger.sendCommand(
        { tabId },
        "Network.getResponseBody",
        { requestId: params.requestId }
      );

      const normalizedBody = bodyResult?.base64Encoded
        ? truncateText(bodyResult.body || "", config.maxBodySizeBytes, true)
        : truncateText(bodyResult.body || "", config.maxBodySizeBytes);

      existing.responseBody = normalizedBody;
    } catch (_error) {
      existing.responseBody = createUnavailableBody("response body unavailable");
    }
  } else if (!config.captureResponseBodies) {
    existing.responseBody = createOmittedBody("response body capture disabled");
  }

  enqueueRaw(
    createRawEnvelope({
      tabId,
      kind: "network_loading_finished",
      requestId: params.requestId,
      payload: {
        encodedDataLength: existing.encodedDataLength,
      },
      captureSource: "cdp",
    })
  );

  enqueueNetwork(finalizeNetworkMetrics(existing));
  pendingNetworkByKey.delete(transactionId);
  clearRequestFlow(tabId, params.requestId, transactionId);
  scheduleFlush(config.batchDelay);
}

async function onNetworkLoadingFailed(tabId, params, now, config) {
  const transactionId = getActiveTransactionId(tabId, params.requestId);
  const existing = pendingNetworkByKey.get(transactionId);
  if (!existing) return;

  existing.endTimestamp = now;
  existing.errorText = params.errorText || "Network loading failed";
  existing.canceled = Boolean(params.canceled);
  existing.transferSize = existing.transferSize ?? existing.encodedDataLength ?? null;
  existing.timing = mergeTiming(existing.timing, {
    startTime: existing.requestTimestamp || null,
    responseReceivedTime: existing.responseTimestamp || null,
    endTime: existing.endTimestamp || null,
  });

  enqueueRaw(
    createRawEnvelope({
      tabId,
      kind: "network_loading_failed",
      requestId: params.requestId,
      payload: {
        errorText: existing.errorText,
        canceled: existing.canceled,
      },
      captureSource: "cdp",
    })
  );

  enqueueNetwork(finalizeNetworkMetrics(existing));
  pendingNetworkByKey.delete(transactionId);
  clearRequestFlow(tabId, params.requestId, transactionId);
  scheduleFlush(config.batchDelay);
}

async function onWebSocketCreated(tabId, params, now, config) {
  const parsed = safeUrl(params.url || "");
  if (parsed && !shouldCaptureUrl(parsed.hostname, config)) return;

  const eventId = generateId();
  const event = {
    ...sharedEnvelope({
      id: eventId,
      type: "websocket",
      sessionId: currentSessionId,
      tabId,
      tsWall: now,
      searchText: `${params.url || ""}`,
      filterKeys: {
        type: "websocket",
        domain: parsed?.hostname || "",
      },
    }),
    eventId,
    kind: "websocket_created",
    requestId: params.requestId || null,
    url: params.url || "",
    domain: parsed?.hostname || "",
    initiator: params.initiator || null,
    metadata: {},
  };

  enqueueRaw(
    createRawEnvelope({
      tabId,
      kind: "websocket_created",
      requestId: params.requestId,
      payload: event,
      captureSource: "cdp",
    })
  );

  enqueueWs(event);
  scheduleFlush(config.batchDelay);
}

async function onWebSocketFrame(tabId, params, now, config, direction) {
  const payload = params.response || {};
  const payloadData = truncateText(payload.payloadData || "", config.maxBodySizeBytes);

  const eventId = generateId();
  const event = {
    ...sharedEnvelope({
      id: eventId,
      type: "websocket",
      sessionId: currentSessionId,
      tabId,
      tsWall: now,
      searchText: `${direction} ${payloadData.value || ""}`,
      filterKeys: {
        type: "websocket",
        direction,
      },
    }),
    eventId,
    kind: "websocket_frame",
    direction,
    requestId: params.requestId || null,
    opcode: payload.opcode,
    mask: payload.mask,
    payload: payloadData,
    metadata: {
      opcodeName: websocketOpcodeName(payload.opcode),
    },
  };

  enqueueRaw(
    createRawEnvelope({
      tabId,
      kind: `websocket_frame_${direction}`,
      requestId: params.requestId,
      payload: {
        direction,
        opcode: payload.opcode,
        payload: payloadData,
      },
      captureSource: "cdp",
      truncated: Boolean(payloadData.truncated),
    })
  );

  enqueueWs(event);
  scheduleFlush(config.batchDelay);
}

async function onConsoleFromCdp(tabId, params, now) {
  const level = params.type || "log";
  const args = await Promise.all(
    (params.args || []).map((arg) => serializeConsoleArg(tabId, arg))
  );
  const sourceUrl = extractSourceUrlFromStack(params.stackTrace);
  const stack = stackTraceToString(params.stackTrace);

  const dedupeKey = computeConsoleDedupeKey(tabId, now, level, args, sourceUrl, stack);
  if (!shouldAcceptDedupe(dedupeKey, now)) {
    consoleHealth.droppedCount += 1;
    return;
  }

  const eventId = generateId();
  const event = {
    ...sharedEnvelope({
      id: eventId,
      type: "console",
      sessionId: currentSessionId,
      tabId,
      tsWall: now,
      searchText: buildConsoleSearchText(level, args, sourceUrl, stack),
      filterKeys: {
        type: "console",
        level,
      },
    }),
    eventId,
    kind: "console",
    level,
    args,
    stackTrace: stack,
    sourceUrl,
    captureSource: "cdp",
  };

  enqueueRaw(
    createRawEnvelope({
      tabId,
      kind: "console",
      payload: event,
      captureSource: "cdp",
    })
  );

  enqueueConsole(event);
  noteConsoleHealth(now, "cdp");
  scheduleFlush((await getConfig()).batchDelay);
}

async function onExceptionFromCdp(tabId, params, now) {
  const details = params.exceptionDetails || {};
  const exceptionObject = details.exception || {};

  const eventId = generateId();
  const message =
    exceptionObject.description || exceptionObject.value || details.text || "Runtime exception";
  const stackTrace = stackTraceToString(details.stackTrace);
  const event = {
    ...sharedEnvelope({
      id: eventId,
      type: "exception",
      sessionId: currentSessionId,
      tabId,
      tsWall: now,
      searchText: `${message} ${details.url || ""} ${stackTrace || ""}`,
      filterKeys: {
        type: "exception",
      },
    }),
    eventId,
    kind: "exception",
    message:
      message,
    file: details.url || "",
    line: numberOrNull(details.lineNumber),
    column: numberOrNull(details.columnNumber),
    stackTrace,
    captureSource: "cdp",
  };

  enqueueRaw(
    createRawEnvelope({
      tabId,
      kind: "exception",
      payload: event,
      captureSource: "cdp",
    })
  );

  enqueueException(event);
  scheduleFlush((await getConfig()).batchDelay);
}

async function ingestPageEvent(sender, data) {
  if (!isCapturing) {
    return { success: true, ignored: true };
  }

  const config = await getConfig();
  const tabId = sender?.tab?.id;

  if (!tabId || !data || typeof data !== "object") {
    return { success: false, error: "Invalid page event" };
  }

  const now = Date.now();
  const pageType = data.type || "";

  if (pageType === "console" && config.captureConsole) {
    const args = Array.isArray(data.args) ? data.args : [];
    const level = data.level || "log";
    const sourceUrl = data.url || "";
    const stack = typeof data.stackTrace === "string" ? data.stackTrace : "";

    const dedupeKey = computeConsoleDedupeKey(tabId, now, level, args, sourceUrl, stack);
    if (!shouldAcceptDedupe(dedupeKey, now)) {
      consoleHealth.droppedCount += 1;
      return { success: true, deduped: true };
    }

    const eventId = generateId();
    const event = {
      ...sharedEnvelope({
        id: eventId,
        type: "console",
        sessionId: currentSessionId,
        tabId,
        tsWall: now,
        searchText: buildConsoleSearchText(level, args, sourceUrl, stack),
        filterKeys: {
          type: "console",
          level,
        },
      }),
      eventId,
      kind: "console",
      level,
      args,
      stackTrace: stack,
      sourceUrl,
      captureSource: "page_fallback",
    };

    enqueueRaw(
      createRawEnvelope({
        tabId,
        kind: "console",
        payload: event,
        captureSource: "page_fallback",
      })
    );
    enqueueConsole(event);
    noteConsoleHealth(now, "page_fallback");
    scheduleFlush(config.batchDelay);
    return { success: true };
  }

  if (pageType === "exception" && config.captureExceptions) {
    const eventId = generateId();
    const message = data.message || "Unhandled exception";
    const event = {
      ...sharedEnvelope({
        id: eventId,
        type: "exception",
        sessionId: currentSessionId,
        tabId,
        tsWall: now,
        searchText: `${message} ${data.filename || ""} ${data.stackTrace || ""}`,
        filterKeys: {
          type: "exception",
        },
      }),
      eventId,
      kind: "exception",
      message,
      file: data.filename || data.url || "",
      line: numberOrNull(data.lineno),
      column: numberOrNull(data.colno),
      stackTrace: data.stackTrace || data.stack || "",
      captureSource: "page_fallback",
    };

    enqueueRaw(
      createRawEnvelope({
        tabId,
        kind: "exception",
        payload: event,
        captureSource: "page_fallback",
      })
    );
    enqueueException(event);
    scheduleFlush(config.batchDelay);
    return { success: true };
  }

  return { success: true, ignored: true };
}

function enqueueRaw(item) {
  boundedPush(queue.raw, item);
}

function enqueueNetwork(item) {
  boundedPush(queue.network, item);
}

function enqueueConsole(item) {
  boundedPush(queue.console, item);
}

function enqueueWs(item) {
  boundedPush(queue.ws, item);
}

function enqueueException(item) {
  boundedPush(queue.exception, item);
}

function boundedPush(targetQueue, item) {
  targetQueue.push(item);
  const softLimit = Math.max(
    200,
    Number(cachedConfig?.maxQueueSize || DEFAULT_CONFIG.maxQueueSize)
  );
  while (targetQueue.length > softLimit) {
    targetQueue.shift();
  }
}

function scheduleFlush(delayMs) {
  if (flushTimer) return;
  flushTimer = setTimeout(async () => {
    flushTimer = null;
    try {
      await flushQueue();
    } catch (error) {
      // flushQueue keeps unsaved items queued; try again on the next tick.
      console.warn("Flush failed, will retry:", errorText(error));
      scheduleFlush(delayMs);
    }
  }, Math.max(100, delayMs || DEFAULT_CONFIG.batchDelay));
}

async function flushQueue() {
  const config = await getConfig();

  enforceQueueLimits(config.maxQueueSize);
  cleanupPendingNetwork(config.pendingNetworkLimit, config.retentionHours);
  cleanupDedupeMap();

  const batches = [
    [STORE_RAW, queue.raw],
    [STORE_NETWORK, queue.network],
    [STORE_CONSOLE, queue.console],
    [STORE_WS, queue.ws],
    [STORE_EXCEPTION, queue.exception],
  ].map(([storeName, values]) => [storeName, values, values.splice(0, config.maxBatchSize)]);

  try {
    const db = await openDb();
    const tx = db.transaction(
      [STORE_RAW, STORE_NETWORK, STORE_CONSOLE, STORE_WS, STORE_EXCEPTION],
      "readwrite"
    );
    for (const [storeName, , slice] of batches) {
      const store = tx.objectStore(storeName);
      for (const value of slice) {
        store.put(value);
      }
    }
    await txDone(tx);
  } catch (error) {
    // Put the unsaved slice back at the front so nothing is lost.
    for (const [, values, slice] of batches) {
      values.unshift(...slice);
    }
    throw error;
  }

  if (
    queue.raw.length ||
    queue.network.length ||
    queue.console.length ||
    queue.ws.length ||
    queue.exception.length
  ) {
    scheduleFlush(config.batchDelay);
  }
}

function enforceQueueLimits(maxQueueSize) {
  const limit = Math.max(200, maxQueueSize || DEFAULT_CONFIG.maxQueueSize);
  [queue.raw, queue.network, queue.console, queue.ws, queue.exception].forEach(
    (list) => {
      while (list.length > limit) {
        list.shift();
      }
    }
  );
}

function cleanupPendingNetwork(limit, retentionHours) {
  const maxEntries = Math.max(1000, limit || DEFAULT_CONFIG.pendingNetworkLimit);
  const ttlMs = Math.max(5 * 60 * 1000, (retentionHours || 24) * 60 * 60 * 1000);
  const finalizeStaleMs = 4000;
  const now = Date.now();

  for (const [key, txn] of pendingNetworkByKey.entries()) {
    const ageMs = now - (txn.lastUpdated || txn.responseTimestamp || txn.requestTimestamp || now);
    const hasResponseLifecycle = Boolean(txn.responseTimestamp || txn.status != null);

    if (!txn.endTimestamp && hasResponseLifecycle && ageMs > finalizeStaleMs) {
      txn.endTimestamp = now;
      txn.errorText = txn.errorText || "pending_transaction_auto_finalized";
      enqueueNetwork(finalizeNetworkMetrics(txn));
      clearRequestFlow(txn.tabId, txn.requestId, key);
      pendingNetworkByKey.delete(key);
      continue;
    }

    if (now - (txn.lastUpdated || txn.requestTimestamp || now) > ttlMs) {
      if (!txn.endTimestamp) {
        txn.endTimestamp = now;
      }
      txn.errorText = txn.errorText || "pending_transaction_timeout";
      enqueueNetwork(finalizeNetworkMetrics(txn));
      clearRequestFlow(txn.tabId, txn.requestId, key);
      pendingNetworkByKey.delete(key);
    }
  }

  while (pendingNetworkByKey.size > maxEntries) {
    const firstKey = pendingNetworkByKey.keys().next().value;
    if (!firstKey) break;
    const txn = pendingNetworkByKey.get(firstKey);
    if (txn) {
      if (!txn.endTimestamp) {
        txn.endTimestamp = now;
      }
      txn.errorText = txn.errorText || "pending_transaction_evicted";
      enqueueNetwork(finalizeNetworkMetrics(txn));
      clearRequestFlow(txn.tabId, txn.requestId, firstKey);
    }
    pendingNetworkByKey.delete(firstKey);
  }
}

async function finalizePendingForTab(tabId, reason) {
  const now = Date.now();
  let finalized = 0;

  for (const [key, txn] of pendingNetworkByKey.entries()) {
    if (txn.tabId !== tabId) continue;

    txn.endTimestamp = txn.endTimestamp || now;
    txn.errorText = txn.errorText || reason || "tab_detached";
    txn.canceled = txn.canceled ?? true;

    if (txn.responseBody?.state === "pending" && txn.responseBody?.value == null) {
      txn.responseBody = createUnavailableBody("response body unavailable after detach");
    }

    enqueueNetwork(finalizeNetworkMetrics(txn));
    clearRequestFlow(txn.tabId, txn.requestId, key);
    pendingNetworkByKey.delete(key);
    finalized += 1;
  }

  if (finalized > 0) {
    const config = await getConfig();
    scheduleFlush(config.batchDelay);
  }
}

function cleanupDedupeMap() {
  const now = Date.now();
  for (const [key, ts] of dedupeMap.entries()) {
    if (now - ts > DEDUPE_WINDOW_MS * 4) {
      dedupeMap.delete(key);
    }
  }
}

async function getRecentActivity(limit) {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 10));
  const [network, consoleEvents, ws, exceptions] = await Promise.all([
    getRecentFromStore(STORE_NETWORK, "startTs", safeLimit),
    getRecentFromStore(STORE_CONSOLE, "tsWall", safeLimit),
    getRecentFromStore(STORE_WS, "tsWall", safeLimit),
    getRecentFromStore(STORE_EXCEPTION, "tsWall", safeLimit),
  ]);

  const mixed = [
    ...network.map((item) => ({ ...item, previewKind: "network_transaction" })),
    ...consoleEvents,
    ...ws,
    ...exceptions,
  ];

  mixed.sort((a, b) => (b.tsWall || b.startTs || 0) - (a.tsWall || a.startTs || 0));
  return mixed.slice(0, safeLimit);
}

async function getViewerData(options) {
  const limit = Math.max(100, Math.min(20000, Number(options.limit) || 5000));
  const page = Math.max(1, Number(options.page) || 1);
  const pageSize = Math.max(50, Math.min(5000, Number(options.pageSize) || limit));
  const filter = normalizeViewerFilter(options.filter || {});
  const includePendingQueue = Boolean(options.includePendingQueue);
  const config = await getConfig();

  const [network, consoleEvents, wsEvents, exceptions, sessions] = await Promise.all([
    getRecentFromStore(STORE_NETWORK, "startTs", limit),
    getRecentFromStore(STORE_CONSOLE, "tsWall", limit),
    getRecentFromStore(STORE_WS, "tsWall", limit),
    getRecentFromStore(STORE_EXCEPTION, "tsWall", limit),
    getAllFromStore(STORE_SESSIONS),
  ]);

  const merged = includePendingQueue
    ? mergePendingWithStored({ network, consoleEvents, wsEvents, exceptions })
    : { network, consoleEvents, wsEvents, exceptions };

  const normalizedNetwork = merged.network.map((item) => normalizeNetworkRecord(item));
  const normalizedConsole = merged.consoleEvents.map((item) => normalizeConsoleRecord(item));
  const normalizedWs = merged.wsEvents.map((item) => normalizeWsRecord(item));
  const normalizedExceptions = merged.exceptions.map((item) => normalizeExceptionRecord(item));

  const filteredNetwork = applyServerFilters(normalizedNetwork, filter);
  const filteredConsole = applyServerFilters(normalizedConsole, filter);
  const filteredWs = applyServerFilters(normalizedWs, filter);
  const filteredExceptions = applyServerFilters(normalizedExceptions, filter);

  const paginate = (items) => {
    const safePage = Math.max(1, page);
    const start = (safePage - 1) * pageSize;
    return items.slice(start, start + pageSize);
  };

  return {
    success: true,
    schemaVersion: SCHEMA_VERSION,
    fetchedAt: Date.now(),
    paging: {
      page,
      pageSize,
    },
    filter,
    network: paginate(filteredNetwork),
    console: paginate(filteredConsole),
    websocket: paginate(filteredWs),
    exceptions: paginate(filteredExceptions),
    totals: {
      network: filteredNetwork.length,
      console: filteredConsole.length,
      websocket: filteredWs.length,
      exceptions: filteredExceptions.length,
    },
    diagnostics: {
      includePendingQueue,
      pendingNetworkCount: pendingNetworkByKey.size,
      queueCounts: {
        network: queue.network.length,
        console: queue.console.length,
        websocket: queue.ws.length,
        exceptions: queue.exception.length,
      },
      lastDetachInfo,
      consoleCaptureEnabled: Boolean(config.captureConsole),
      consoleLastEventAt: consoleHealth.lastConsoleEventAt,
      consoleLastSource: consoleHealth.lastConsoleSource,
      consoleDroppedCount: consoleHealth.droppedCount,
    },
    sessions,
  };
}

async function getCounts() {
  const [network, consoleEvents, websocket, exceptions, raw] = await Promise.all([
    countStore(STORE_NETWORK),
    countStore(STORE_CONSOLE),
    countStore(STORE_WS),
    countStore(STORE_EXCEPTION),
    countStore(STORE_RAW),
  ]);

  return {
    success: true,
    counts: {
      network,
      console: consoleEvents,
      websocket,
      exceptions,
      raw,
      total: network + consoleEvents + websocket + exceptions,
    },
  };
}

async function getNetworkTransaction(transactionId) {
  if (!transactionId) return { success: false, error: "Missing transactionId" };
  const db = await openDb();
  const tx = db.transaction(STORE_NETWORK, "readonly");
  const store = tx.objectStore(STORE_NETWORK);
  const result = await requestToPromise(store.get(transactionId));
  return { success: true, transaction: result || null };
}

async function exportLogs(request = {}) {
  const [viewerData, rawEvents] = await Promise.all([
    getViewerData({ limit: 10000 }),
    getRecentFromStore(STORE_RAW, "tsWall", 20000),
  ]);
  const config = await getConfig();
  const format = String(request.format || config.exportFormat || "json").toLowerCase();
  const safeFormat = format === "har" ? "har" : "json";
  const previewOnly = Boolean(request.previewOnly);
  const saveAs = typeof request.saveAs === "boolean" ? request.saveAs : true;

  const exportData =
    safeFormat === "har"
      ? buildHarExport(viewerData.network || [])
      : {
          exportedAt: new Date().toISOString(),
          schemaVersion: SCHEMA_VERSION,
          sessionId: currentSessionId,
          normalized: {
            network: viewerData.network,
            console: viewerData.console,
            websocket: viewerData.websocket,
            exceptions: viewerData.exceptions,
            sessions: viewerData.sessions,
          },
          raw: rawEvents,
        };

  if (previewOnly) {
    return {
      success: true,
      format: safeFormat,
      data: exportData,
    };
  }

  const blob = new Blob([JSON.stringify(exportData, null, 2)], {
    type: "application/json",
  });

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const extension = safeFormat === "har" ? "har" : "json";
      const filename = `network-console-capture-${new Date()
        .toISOString()
        .replace(/[:.]/g, "-")}.${extension}`;
      chrome.downloads.download(
        {
          url: reader.result,
          filename,
          saveAs,
        },
        () => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else {
            resolve({ success: true, filename });
          }
        }
      );
    };
    reader.onerror = () => reject(new Error("Failed to prepare export file"));
    reader.readAsDataURL(blob);
  }).catch((error) => ({ success: false, error: error.message }));
}

let clearLogsInProgress = false;

async function clearLogs() {
  if (clearLogsInProgress) return { success: false, error: "Clear already in progress" };
  clearLogsInProgress = true;
  try {
    const db = await openDb();
    const tx = db.transaction(
      [STORE_RAW, STORE_NETWORK, STORE_CONSOLE, STORE_WS, STORE_EXCEPTION],
      "readwrite"
    );

    tx.objectStore(STORE_RAW).clear();
    tx.objectStore(STORE_NETWORK).clear();
    tx.objectStore(STORE_CONSOLE).clear();
    tx.objectStore(STORE_WS).clear();
    tx.objectStore(STORE_EXCEPTION).clear();
    await txDone(tx);

    queue.raw = [];
    queue.network = [];
    queue.console = [];
    queue.ws = [];
    queue.exception = [];
    pendingNetworkByKey.clear();
    networkFlowByRequest.clear();
    dedupeMap.clear();
    consoleHealth.lastConsoleEventAt = null;
    consoleHealth.lastConsoleSource = null;
    consoleHealth.droppedCount = 0;

    return { success: true };
  } finally {
    clearLogsInProgress = false;
  }
}

async function ensureConfig() {
  const result = await chrome.storage.local.get("config");
  if (!result.config) {
    await chrome.storage.local.set({ config: DEFAULT_CONFIG });
    return;
  }

  const normalized = normalizeConfig(result.config);
  await chrome.storage.local.set({ config: normalized });
}

async function getConfig() {
  const now = Date.now();
  if (cachedConfig && now - configCacheAt < 1500) {
    return cachedConfig;
  }

  const result = await chrome.storage.local.get("config");
  cachedConfig = normalizeConfig(result.config || {});
  configCacheAt = now;
  return cachedConfig;
}

function normalizeConfig(config) {
  const migratedBodyBytes =
    typeof config.maxBodySizeBytes === "number"
      ? config.maxBodySizeBytes
      : typeof config.maxBodySize === "number"
      ? config.maxBodySize > 1024
        ? config.maxBodySize
        : config.maxBodySize * 1024
      : DEFAULT_CONFIG.maxBodySizeBytes;

  const exportFormat = String(config.exportFormat || DEFAULT_CONFIG.exportFormat).toLowerCase();

  // Configs saved before redactionVersion 1 had redaction forced off; reset them to defaults.
  const redactionSaved = Number(config.redactionVersion) >= DEFAULT_CONFIG.redactionVersion;
  const redactFlag = (key) =>
    redactionSaved && typeof config[key] === "boolean" ? config[key] : DEFAULT_CONFIG[key];
  const { cookieRedactionUserSet: _legacyCookieFlag, ...rest } = config;

  return {
    ...DEFAULT_CONFIG,
    ...rest,
    redactHeaders: Array.isArray(config.redactHeaders)
      ? config.redactHeaders.map((h) => String(h || "").trim()).filter(Boolean)
      : [],
    redactCookies: redactFlag("redactCookies"),
    redactAuth: redactFlag("redactAuth"),
    redactApiKeys: redactFlag("redactApiKeys"),
    redactionVersion: DEFAULT_CONFIG.redactionVersion,
    exportFormat: exportFormat === "har" ? "har" : "json",
    maxBodySizeBytes: Math.max(1024, Math.min(10 * 1024 * 1024, migratedBodyBytes)),
  };
}

function shouldCaptureUrl(hostname, config) {
  const host = String(hostname || "").trim().toLowerCase();
  if (!host) return false;

  const blacklist = normalizeDomainRules(config.blacklistDomains || []);
  const whitelist = normalizeDomainRules(config.whitelistDomains || []);

  if (blacklist.some((rule) => hostMatchesRule(host, rule))) {
    return false;
  }

  if (whitelist.length > 0) {
    return whitelist.some((rule) => hostMatchesRule(host, rule));
  }

  return true;
}

function normalizeDomainRules(rules) {
  return rules
    .map((raw) => String(raw || "").trim().toLowerCase())
    .filter(Boolean)
    .map((rule) => {
      let value = rule;
      value = value.replace(/^\*\./, "");
      value = value.replace(/^https?:\/\//, "");
      value = value.split("/")[0];
      return value.replace(/:\d+$/, "");
    })
    .filter(Boolean);
}

function hostMatchesRule(host, rule) {
  if (!rule) return false;
  return host === rule || host.endsWith(`.${rule}`);
}

function redactHeadersObject(headers, config) {
  const source = headers && typeof headers === "object" ? headers : {};
  const redacted = {};

  const redactSet = new Set((config.redactHeaders || []).map((h) => String(h).toLowerCase()));
  if (config.redactCookies) {
    redactSet.add("cookie");
    redactSet.add("set-cookie");
  }
  if (config.redactAuth) redactSet.add("authorization");
  if (config.redactApiKeys) {
    ["x-api-key", "api-key", "x-auth-token", "auth-token"].forEach((h) =>
      redactSet.add(h)
    );
  }

  Object.entries(source).forEach(([key, value]) => {
    if (redactSet.has(key.toLowerCase())) {
      redacted[key] = "[REDACTED]";
    } else {
      redacted[key] = value;
    }
  });

  return redacted;
}

function truncateText(text, maxBytes, isBase64 = false) {
  if (text == null) {
    return { value: null, truncated: false, sizeBytes: 0, isBase64 };
  }

  const str = String(text);
  const encoder = new TextEncoder();
  const bytes = encoder.encode(str);

  if (bytes.length <= maxBytes) {
    return { value: str, truncated: false, sizeBytes: bytes.length, isBase64 };
  }

  const clipped = bytes.slice(0, maxBytes);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const clippedString = decoder.decode(clipped);

  return {
    value: `${clippedString}...[TRUNCATED]`,
    truncated: true,
    sizeBytes: bytes.length,
    isBase64,
  };
}

function createPendingBody() {
  return {
    value: null,
    truncated: false,
    sizeBytes: 0,
    state: "pending",
  };
}

function createOmittedBody(reason) {
  return {
    value: null,
    truncated: false,
    sizeBytes: 0,
    state: "omitted",
    reason,
  };
}

function createUnavailableBody(reason) {
  return {
    value: null,
    truncated: false,
    sizeBytes: 0,
    state: "unavailable",
    reason,
  };
}

function parseQueryParams(searchParams) {
  const out = {};
  if (!searchParams) return out;
  for (const [key, value] of searchParams.entries()) {
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      if (Array.isArray(out[key])) {
        out[key].push(value);
      } else {
        out[key] = [out[key], value];
      }
    } else {
      out[key] = value;
    }
  }
  return out;
}

function parseQueryParamsFromUrl(url) {
  const parsed = safeUrl(url);
  return parsed ? parseQueryParams(parsed.searchParams) : {};
}

function queryParamsSearchText(params) {
  if (!params || typeof params !== "object") return "";
  return Object.entries(params)
    .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join(",") : value}`)
    .join(" ");
}

function createTimingDetails() {
  return {
    startTime: null,
    responseReceivedTime: null,
    endTime: null,
    dnsMs: null,
    tcpMs: null,
    sslMs: null,
    ttfbMs: null,
    downloadMs: null,
    totalDurationMs: null,
  };
}

function normalizeResponseTiming(timing) {
  if (!timing || typeof timing !== "object") {
    return createTimingDetails();
  }

  const dnsMs =
    numberOrNull(timing.dnsEnd) != null && numberOrNull(timing.dnsStart) != null
      ? Math.max(0, timing.dnsEnd - timing.dnsStart)
      : null;
  const tcpMs =
    numberOrNull(timing.connectEnd) != null && numberOrNull(timing.connectStart) != null
      ? Math.max(0, timing.connectEnd - timing.connectStart)
      : null;
  const sslMs =
    numberOrNull(timing.sslEnd) != null && numberOrNull(timing.sslStart) != null
      ? Math.max(0, timing.sslEnd - timing.sslStart)
      : null;
  const ttfbMs =
    numberOrNull(timing.receiveHeadersEnd) != null
      ? Math.max(0, Number(timing.receiveHeadersEnd))
      : null;

  return {
    ...createTimingDetails(),
    dnsMs,
    tcpMs,
    sslMs,
    ttfbMs,
  };
}

function mergeTiming(base, next) {
  return {
    ...createTimingDetails(),
    ...(base || {}),
    ...(next || {}),
  };
}

function transactionKey(tabId, requestId) {
  return `${tabId}:${requestId || "unknown"}`;
}

function ensureRequestFlow(tabId, requestId) {
  const key = transactionKey(tabId, requestId);
  if (!networkFlowByRequest.has(key)) {
    networkFlowByRequest.set(key, {
      redirectSeq: 0,
      activeTransactionId: key,
    });
  }
  return networkFlowByRequest.get(key);
}

function getActiveTransactionId(tabId, requestId) {
  return ensureRequestFlow(tabId, requestId).activeTransactionId;
}

function advanceRedirectTransaction(tabId, requestId) {
  const flow = ensureRequestFlow(tabId, requestId);
  flow.redirectSeq += 1;
  flow.activeTransactionId = `${transactionKey(tabId, requestId)}:r${flow.redirectSeq}`;
  return flow.activeTransactionId;
}

function clearRequestFlow(tabId, requestId, activeTransactionId = null) {
  const key = transactionKey(tabId, requestId);
  const flow = networkFlowByRequest.get(key);
  if (!flow) return;
  if (activeTransactionId && flow.activeTransactionId !== activeTransactionId) return;
  networkFlowByRequest.delete(key);
}

function finalizeRedirectTransaction(
  tabId,
  requestId,
  redirectResponse,
  nextUrl,
  now,
  config
) {
  const activeTransactionId = getActiveTransactionId(tabId, requestId);
  const existing = pendingNetworkByKey.get(activeTransactionId);
  if (!existing) return;

  const headers = redactHeadersObject(redirectResponse?.headers || {}, config);
  existing.status = redirectResponse?.status ?? existing.status ?? 301;
  existing.statusText = redirectResponse?.statusText || existing.statusText || "";
  existing.mimeType = redirectResponse?.mimeType || existing.mimeType || "";
  existing.protocol = redirectResponse?.protocol || existing.protocol || null;
  existing.remoteIp = redirectResponse?.remoteIPAddress || existing.remoteIp || null;
  existing.remotePort = numberOrNull(redirectResponse?.remotePort) ?? existing.remotePort;
  existing.connectionId = redirectResponse?.connectionId ?? existing.connectionId;
  if (typeof redirectResponse?.connectionReused === "boolean") {
    existing.connectionReused = redirectResponse.connectionReused;
  }
  existing.responseHeaders = headers;
  existing.responseCookies = config.redactCookies
    ? []
    : parseSetCookieHeader(headers["set-cookie"] || headers["Set-Cookie"]);
  existing.responseTimestamp = now;
  existing.endTimestamp = now;
  existing.statusCategory = statusToCategory(existing.status);
  existing.redirectTarget = nextUrl || "";
  existing.timing = mergeTiming(existing.timing, {
    startTime: existing.requestTimestamp || null,
    responseReceivedTime: existing.responseTimestamp || null,
    endTime: existing.endTimestamp || null,
  });

  if (existing.responseBody?.state === "pending" && existing.responseBody?.value == null) {
    existing.responseBody = createOmittedBody("redirect response body not captured");
  }

  enqueueRaw(
    createRawEnvelope({
      tabId,
      kind: "network_redirect",
      requestId,
      payload: {
        status: existing.status,
        statusText: existing.statusText,
        fromUrl: existing.url || "",
        toUrl: nextUrl || "",
        headers,
      },
      captureSource: "cdp",
    })
  );

  enqueueNetwork(finalizeNetworkMetrics(existing));
  pendingNetworkByKey.delete(activeTransactionId);
}

function ensurePendingTransaction(key, fallback) {
  if (pendingNetworkByKey.has(key)) {
    return pendingNetworkByKey.get(key);
  }

  const next = { ...fallback };
  pendingNetworkByKey.set(key, next);
  return next;
}

function finalizeNetworkMetrics(txn) {
  const requestBodySize = txn.requestBody?.sizeBytes || 0;
  const responseBodySize = txn.responseBody?.sizeBytes || 0;

  txn.requestSize = estimateHeadersAndBodySize(txn.requestHeaders, txn.requestBody?.value, requestBodySize);
  txn.responseSize = estimateHeadersAndBodySize(
    txn.responseHeaders,
    txn.responseBody?.value,
    responseBodySize
  );
  txn.totalSize = (txn.requestSize || 0) + (txn.responseSize || 0);

  if (txn.requestTimestamp && txn.endTimestamp) {
    const duration = txn.endTimestamp - txn.requestTimestamp;
    txn.durationMs = duration >= 0 ? duration : null;
  }

  txn.startTimeFormatted = formatTimestamp(txn.requestTimestamp);
  txn.statusCategory = statusToCategory(txn.status);
  txn.lastUpdated = Date.now();
  txn.startTs = txn.requestTimestamp || txn.responseTimestamp || txn.lastUpdated;
  txn.tsWall = txn.startTs;
  txn.responseEndTimestamp = txn.endTimestamp || null;
  txn.timing = mergeTiming(txn.timing, {
    startTime: txn.requestTimestamp || null,
    responseReceivedTime: txn.responseTimestamp || null,
    endTime: txn.endTimestamp || null,
  });
  txn.timing.totalDurationMs = txn.durationMs ?? null;
  txn.timing.downloadMs =
    txn.responseTimestamp && txn.endTimestamp ? Math.max(0, txn.endTimestamp - txn.responseTimestamp) : null;
  txn.timing.ttfbMs =
    txn.requestTimestamp && txn.responseTimestamp
      ? Math.max(0, txn.responseTimestamp - txn.requestTimestamp)
      : null;
  txn.transferSize = txn.transferSize ?? txn.encodedDataLength ?? null;
  txn.totalSizeFormatted = formatBytes(txn.totalSize || 0);
  txn.queryParams = txn.queryParams || parseQueryParamsFromUrl(txn.url);
  txn.filterKeys = {
    type: "network",
    method: txn.method || "",
    statusCategory: txn.statusCategory || "pending",
    domain: txn.domain || "",
    startTs: txn.startTs || 0,
  };

  txn.searchText = [
    txn.method,
    txn.url,
    txn.domain,
    txn.path,
    queryParamsSearchText(txn.queryParams),
    txn.status,
    txn.statusText,
    headerSearchText(txn.requestHeaders),
    headerSearchText(txn.responseHeaders),
    JSON.stringify(txn.requestCookies || []),
    JSON.stringify(txn.responseCookies || []),
    txn.requestBody?.value,
    txn.responseBody?.value,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  const normalized = {
    ...sharedEnvelope({
      id: txn.transactionId,
      type: "network",
      sessionId: txn.sessionId,
      tabId: txn.tabId,
      tsWall: txn.tsWall,
      searchText: txn.searchText,
      filterKeys: txn.filterKeys,
    }),
    ...txn,
    kind: "network_transaction",
  };

  return normalized;
}

function estimateHeadersAndBodySize(headers, body, precomputedBodySize) {
  let size = 0;
  const encoder = new TextEncoder();

  if (headers && typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      size += encoder.encode(`${k}: ${String(v)}\r\n`).length;
    }
  }

  if (typeof precomputedBodySize === "number") {
    size += precomputedBodySize;
  } else if (body) {
    size += encoder.encode(String(body)).length;
  }

  return size;
}

function statusToCategory(status) {
  const code = Number(status);
  if (!Number.isFinite(code)) return "pending";
  if (code >= 100 && code < 200) return "1xx";
  if (code >= 200 && code < 300) return "2xx";
  if (code >= 300 && code < 400) return "3xx";
  if (code >= 400 && code < 500) return "4xx";
  if (code >= 500) return "5xx";
  return "pending";
}

function websocketOpcodeName(opcode) {
  switch (opcode) {
    case 0:
      return "Continuation";
    case 1:
      return "Text";
    case 2:
      return "Binary";
    case 8:
      return "Close";
    case 9:
      return "Ping";
    case 10:
      return "Pong";
    default:
      return "Unknown";
  }
}

function serializeCdpRemoteObject(arg) {
  if (!arg || typeof arg !== "object") {
    return { type: typeof arg, value: arg };
  }

  if (arg.type === "undefined") {
    return { type: "undefined", value: "undefined" };
  }

  if (arg.value !== undefined) {
    return { type: arg.type || typeof arg.value, value: arg.value };
  }

  return {
    type: arg.type || "object",
    subtype: arg.subtype,
    description: arg.description,
    value: arg.description || null,
  };
}

// Runs in the page: JSON-serializes an object, guarding circular refs and size.
const SERIALIZE_OBJECT_FN = `function () {
  const seen = new WeakSet();
  const text = JSON.stringify(this, function (key, val) {
    if (typeof val === "bigint") return val.toString() + "n";
    if (typeof val === "function") return "[Function " + (val.name || "anonymous") + "]";
    if (typeof val === "symbol") return val.toString();
    if (val instanceof Map) return { "[Map]": Array.from(val.entries()) };
    if (val instanceof Set) return { "[Set]": Array.from(val.values()) };
    if (val instanceof Error) return val.stack || String(val);
    if (val && typeof val === "object") {
      if (seen.has(val)) return "[Circular]";
      seen.add(val);
    }
    return val;
  });
  return text === undefined ? undefined : text.slice(0, 200000);
}`;

// CDP gives no value for objects; fetch it by value, else rebuild from preview, else keep description.
async function serializeConsoleArg(tabId, arg) {
  const base = serializeCdpRemoteObject(arg);
  if (!arg || arg.type !== "object" || arg.subtype === "null" || !arg.objectId) return base;
  try {
    const result = await chrome.debugger.sendCommand({ tabId }, "Runtime.callFunctionOn", {
      objectId: arg.objectId,
      functionDeclaration: SERIALIZE_OBJECT_FN,
      returnByValue: true,
    });
    const text = result?.result?.value;
    if (typeof text === "string") {
      try {
        return { ...base, value: JSON.parse(text) };
      } catch (_error) {
        return { ...base, value: text }; // truncated JSON
      }
    }
  } catch (_error) {
    // Object may be released or the page navigated; fall back to preview.
  }
  if (Array.isArray(arg.preview?.properties)) {
    const isArray = arg.subtype === "array";
    const out = isArray ? [] : {};
    for (const prop of arg.preview.properties) {
      let v = prop.value;
      if (prop.type === "number") v = Number(v);
      else if (prop.type === "boolean") v = v === "true";
      if (isArray) out.push(v);
      else out[prop.name] = v;
    }
    if (arg.preview.overflow) {
      if (isArray) out.push("…");
      else out["…"] = "[preview truncated]";
    }
    return { ...base, value: out };
  }
  return base;
}

function consoleArgText(arg) {
  if (arg?.value != null) {
    return typeof arg.value === "object" ? JSON.stringify(arg.value) : String(arg.value);
  }
  if (arg?.description != null) return String(arg.description);
  return "";
}

function extractSourceUrlFromStack(stackTrace) {
  const frames = stackTrace?.callFrames || [];
  const frame = frames.find((f) => f.url) || frames[0];
  return frame?.url || "";
}

function stackTraceToString(stackTrace) {
  if (!stackTrace?.callFrames || !Array.isArray(stackTrace.callFrames)) {
    return "";
  }

  return stackTrace.callFrames
    .map((frame) => {
      const fn = frame.functionName || "(anonymous)";
      return `at ${fn} (${frame.url || ""}:${frame.lineNumber || 0}:${
        frame.columnNumber || 0
      })`;
    })
    .join("\n");
}

function buildConsoleSearchText(level, args, sourceUrl, stack) {
  const argString = (args || []).map(consoleArgText).join(" ");

  return `${level || ""} ${argString} ${sourceUrl || ""} ${stack || ""}`.toLowerCase();
}

function computeConsoleDedupeKey(tabId, ts, level, args, sourceUrl, stack) {
  const hashSource = `${level}|${JSON.stringify(args)}|${sourceUrl || ""}|${stack || ""}`;
  return `${tabId}|${simpleHash(hashSource)}`;
}

function shouldAcceptDedupe(key, now) {
  const existing = dedupeMap.get(key);
  dedupeMap.set(key, now);
  return !existing || now - existing > DEDUPE_WINDOW_MS;
}

function noteConsoleHealth(ts, source) {
  consoleHealth.lastConsoleEventAt = Number(ts) || Date.now();
  consoleHealth.lastConsoleSource = source || "unknown";
}

function simpleHash(value) {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash << 5) - hash + value.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash).toString(16);
}

function createRawEnvelope({ tabId, kind, requestId = null, payload, captureSource, truncated = false }) {
  return {
    eventId: generateId(),
    sessionId: currentSessionId,
    tabId,
    kind,
    requestId,
    tsWall: Date.now(),
    tsMono: null,
    payload,
    captureSource,
    truncated,
  };
}

function headerSearchText(headers) {
  if (!headers || typeof headers !== "object") return "";
  return Object.entries(headers)
    .map(([key, value]) => `${key}:${String(value)}`)
    .join(" ");
}

function formatTimestamp(ts) {
  if (!ts) return "";
  return new Date(ts).toLocaleTimeString();
}

function numberOrNull(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function formatBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function safeUrl(rawUrl) {
  try {
    return new URL(rawUrl);
  } catch (_error) {
    return null;
  }
}

function normalizeViewerFilter(filter) {
  const now = Date.now();
  const relative = String(filter.relative || "all");
  let startTs = numberOrNull(filter.startTs);
  let endTs = numberOrNull(filter.endTs);

  if ((!startTs || !endTs) && relative !== "all") {
    const map = {
      "5m": 5 * 60 * 1000,
      "15m": 15 * 60 * 1000,
      "1h": 60 * 60 * 1000,
      "24h": 24 * 60 * 60 * 1000,
    };
    if (map[relative]) {
      startTs = now - map[relative];
      endTs = now;
    }
  }

  return {
    type: String(filter.type || "").toLowerCase(),
    method: String(filter.method || "").toUpperCase(),
    statusCategory: String(filter.statusCategory || "").toLowerCase(),
    domain: normalizeDomainRules([filter.domain || ""])[0] || "",
    search: String(filter.search || "").trim().toLowerCase(),
    relative,
    startTs,
    endTs,
  };
}

function applyServerFilters(records, filter) {
  const domainRule = filter.domain ? normalizeDomainRules([filter.domain])[0] : "";
  return (records || []).filter((record) => {
    const filterKeys = record.filterKeys || {};
    const recordType = String(record.type || filterKeys.type || "").toLowerCase();
    if (filter.type && recordType !== filter.type) return false;

    if (filter.method && String(record.method || filterKeys.method || "").toUpperCase() !== filter.method) {
      return false;
    }

    if (
      filter.statusCategory &&
      String(record.statusCategory || filterKeys.statusCategory || "").toLowerCase() !==
        filter.statusCategory
    ) {
      return false;
    }

    if (domainRule) {
      const host = String(record.domain || filterKeys.domain || "").toLowerCase();
      if (!hostMatchesRule(host, domainRule)) {
        return false;
      }
    }

    const ts = Number(record.tsWall || record.startTs || 0);
    if (filter.startTs && ts < filter.startTs) return false;
    if (filter.endTs && ts > filter.endTs) return false;

    if (filter.search) {
      const text = String(record.searchText || "").toLowerCase();
      if (!text.includes(filter.search)) return false;
    }

    return true;
  });
}

function normalizeNetworkRecord(record) {
  if (!record || record.schemaVersion === SCHEMA_VERSION) return record;
  const copy = { ...record };
  copy.queryParams = copy.queryParams || parseQueryParamsFromUrl(copy.url);
  copy.timing = mergeTiming(createTimingDetails(), copy.timing || {});
  copy.filterKeys = copy.filterKeys || {
    type: "network",
    method: copy.method || "",
    statusCategory: copy.statusCategory || statusToCategory(copy.status),
    domain: copy.domain || "",
    startTs: copy.startTs || copy.tsWall || 0,
  };
  copy.type = copy.type || "network";
  copy.id = copy.id || copy.transactionId;
  copy.searchText = copy.searchText || buildSearchTextFromRecord(copy);
  copy.schemaVersion = SCHEMA_VERSION;
  return copy;
}

function normalizeConsoleRecord(record) {
  if (!record || record.schemaVersion === SCHEMA_VERSION) return record;
  const copy = { ...record };
  copy.type = "console";
  copy.id = copy.id || copy.eventId;
  copy.filterKeys = copy.filterKeys || { type: "console", level: copy.level || "log" };
  copy.searchText =
    copy.searchText || buildConsoleSearchText(copy.level, copy.args, copy.sourceUrl, copy.stackTrace);
  copy.schemaVersion = SCHEMA_VERSION;
  return copy;
}

function normalizeWsRecord(record) {
  if (!record || record.schemaVersion === SCHEMA_VERSION) return record;
  const copy = { ...record };
  copy.type = "websocket";
  copy.id = copy.id || copy.eventId;
  copy.filterKeys = copy.filterKeys || {
    type: "websocket",
    direction: copy.direction || "",
    domain: copy.domain || "",
  };
  copy.searchText =
    copy.searchText || `${copy.url || ""} ${copy.payload?.value || ""} ${copy.direction || ""}`.toLowerCase();
  copy.schemaVersion = SCHEMA_VERSION;
  return copy;
}

function normalizeExceptionRecord(record) {
  if (!record || record.schemaVersion === SCHEMA_VERSION) return record;
  const copy = { ...record };
  copy.type = "exception";
  copy.id = copy.id || copy.eventId;
  copy.filterKeys = copy.filterKeys || { type: "exception" };
  copy.searchText =
    copy.searchText || `${copy.message || ""} ${copy.file || ""} ${copy.stackTrace || ""}`.toLowerCase();
  copy.schemaVersion = SCHEMA_VERSION;
  return copy;
}

function buildSearchTextFromRecord(record) {
  return [
    record.method,
    record.url,
    record.domain,
    headerSearchText(record.requestHeaders),
    headerSearchText(record.responseHeaders),
    record.requestBody?.value,
    record.responseBody?.value,
    record.message,
    record.stackTrace,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function mergePendingWithStored({ network, consoleEvents, wsEvents, exceptions }) {
  const mergedNetworkMap = new Map((network || []).map((item) => [item.transactionId, item]));
  const mergedConsoleMap = new Map((consoleEvents || []).map((item) => [item.eventId, item]));
  const mergedWsMap = new Map((wsEvents || []).map((item) => [item.eventId, item]));
  const mergedExceptionMap = new Map((exceptions || []).map((item) => [item.eventId, item]));

  for (const item of queue.network) {
    if (item?.transactionId) mergedNetworkMap.set(item.transactionId, item);
  }
  for (const item of pendingNetworkByKey.values()) {
    if (item?.transactionId) mergedNetworkMap.set(item.transactionId, finalizeNetworkMetrics({ ...item }));
  }
  for (const item of queue.console) {
    if (item?.eventId) mergedConsoleMap.set(item.eventId, item);
  }
  for (const item of queue.ws) {
    if (item?.eventId) mergedWsMap.set(item.eventId, item);
  }
  for (const item of queue.exception) {
    if (item?.eventId) mergedExceptionMap.set(item.eventId, item);
  }

  return {
    network: Array.from(mergedNetworkMap.values()),
    consoleEvents: Array.from(mergedConsoleMap.values()),
    wsEvents: Array.from(mergedWsMap.values()),
    exceptions: Array.from(mergedExceptionMap.values()),
  };
}

function isCapturableUrl(url) {
  if (!url) return false;
  return !url.startsWith("chrome://") && !url.startsWith("chrome-extension://");
}

function buildHarExport(networkTransactions) {
  const entries = (networkTransactions || []).map((txn) => {
    const startedDateTime = new Date(txn.requestTimestamp || txn.startTs || txn.tsWall || Date.now()).toISOString();
    const totalTime = numberOrNull(txn.durationMs) ?? -1;
    const reqBody = txn.requestBody?.value == null ? "" : String(txn.requestBody.value);
    const resBody = txn.responseBody?.value == null ? "" : String(txn.responseBody.value);
    const queryString = objectToHarQuery(txn.queryParams || parseQueryParamsFromUrl(txn.url));

    return {
      startedDateTime,
      time: totalTime,
      request: {
        method: txn.method || "GET",
        url: txn.url || "",
        httpVersion: txn.protocol || "unknown",
        headers: objectToHarHeaders(txn.requestHeaders),
        queryString,
        cookies: [],
        headersSize: txn.requestSize ?? -1,
        bodySize: txn.requestBody?.sizeBytes ?? -1,
        postData: reqBody
          ? {
              mimeType: contentTypeFromHeaders(txn.requestHeaders) || "text/plain",
              text: reqBody,
            }
          : undefined,
      },
      response: {
        status: numberOrNull(txn.status) ?? 0,
        statusText: txn.statusText || "",
        httpVersion: txn.protocol || "unknown",
        headers: objectToHarHeaders(txn.responseHeaders),
        cookies: [],
        content: {
          size: txn.responseBody?.sizeBytes ?? txn.responseSize ?? -1,
          mimeType: txn.mimeType || contentTypeFromHeaders(txn.responseHeaders) || "text/plain",
          text: resBody || "",
          encoding: txn.responseBody?.isBase64 ? "base64" : undefined,
        },
        redirectURL: "",
        headersSize: txn.responseSize ?? -1,
        bodySize: txn.responseBody?.sizeBytes ?? -1,
      },
      cache: {},
      timings: {
        blocked: -1,
        dns: numberOrNull(txn.timing?.dnsMs) ?? -1,
        connect: numberOrNull(txn.timing?.tcpMs) ?? -1,
        ssl: numberOrNull(txn.timing?.sslMs) ?? -1,
        send: -1,
        wait: numberOrNull(txn.timing?.ttfbMs) ?? -1,
        receive: numberOrNull(txn.timing?.downloadMs) ?? -1,
      },
      serverIPAddress: txn.remoteIp || "",
      connection: txn.connectionId != null ? String(txn.connectionId) : "",
    };
  });

  return {
    log: {
      version: "1.2",
      creator: {
        name: "Network & Console Capture",
        version: "1.0.0",
      },
      pages: [],
      entries,
    },
  };
}

function objectToHarHeaders(headersObj) {
  return Object.entries(headersObj || {}).map(([name, value]) => ({
    name,
    value: String(value),
  }));
}

function objectToHarQuery(queryObj) {
  const rows = [];
  Object.entries(queryObj || {}).forEach(([name, raw]) => {
    if (Array.isArray(raw)) {
      raw.forEach((value) => rows.push({ name, value: String(value) }));
    } else {
      rows.push({ name, value: String(raw) });
    }
  });
  return rows;
}

function contentTypeFromHeaders(headersObj) {
  const entries = Object.entries(headersObj || {});
  const match = entries.find(([name]) => name.toLowerCase() === "content-type");
  return match ? String(match[1]) : "";
}

function parseCookieHeader(rawCookie) {
  if (!rawCookie) return [];
  return String(rawCookie)
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((pair) => {
      const idx = pair.indexOf("=");
      if (idx === -1) return { name: pair, value: "" };
      return {
        name: pair.slice(0, idx).trim(),
        value: pair.slice(idx + 1).trim(),
      };
    });
}

function parseSetCookieHeader(rawSetCookie) {
  if (!rawSetCookie) return [];
  const values = Array.isArray(rawSetCookie) ? rawSetCookie : [rawSetCookie];
  return values
    .map((line) => String(line).split(";")[0])
    .filter(Boolean)
    .map((pair) => {
      const idx = pair.indexOf("=");
      if (idx === -1) return { name: pair.trim(), value: "" };
      return {
        name: pair.slice(0, idx).trim(),
        value: pair.slice(idx + 1).trim(),
      };
    });
}

function generateId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function generateSessionId() {
  return `session-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function openDb() {
  if (openDb.cached) return openDb.cached;

  openDb.cached = await new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      const ensureIndex = (store, name, keyPath) => {
        if (!store.indexNames.contains(name)) {
          store.createIndex(name, keyPath);
        }
      };

      if (!db.objectStoreNames.contains(STORE_RAW)) {
        const store = db.createObjectStore(STORE_RAW, { keyPath: "eventId" });
        ensureIndex(store, "tsWall", "tsWall");
        ensureIndex(store, "kind", "kind");
        ensureIndex(store, "tabId", "tabId");
        ensureIndex(store, "requestId", "requestId");
      } else {
        const store = request.transaction.objectStore(STORE_RAW);
        ensureIndex(store, "tsWall", "tsWall");
        ensureIndex(store, "kind", "kind");
        ensureIndex(store, "tabId", "tabId");
        ensureIndex(store, "requestId", "requestId");
      }

      if (!db.objectStoreNames.contains(STORE_NETWORK)) {
        const store = db.createObjectStore(STORE_NETWORK, {
          keyPath: "transactionId",
        });
        ensureIndex(store, "startTs", "startTs");
        ensureIndex(store, "domain", "domain");
        ensureIndex(store, "statusCategory", "statusCategory");
        ensureIndex(store, "method", "method");
        ensureIndex(store, "tabId", "tabId");
        ensureIndex(store, "requestId", "requestId");
        ensureIndex(store, "type", "type");
      } else {
        const store = request.transaction.objectStore(STORE_NETWORK);
        ensureIndex(store, "startTs", "startTs");
        ensureIndex(store, "domain", "domain");
        ensureIndex(store, "statusCategory", "statusCategory");
        ensureIndex(store, "method", "method");
        ensureIndex(store, "tabId", "tabId");
        ensureIndex(store, "requestId", "requestId");
        ensureIndex(store, "type", "type");
      }

      if (!db.objectStoreNames.contains(STORE_CONSOLE)) {
        const store = db.createObjectStore(STORE_CONSOLE, { keyPath: "eventId" });
        ensureIndex(store, "tsWall", "tsWall");
        ensureIndex(store, "level", "level");
        ensureIndex(store, "tabId", "tabId");
        ensureIndex(store, "type", "type");
      } else {
        const store = request.transaction.objectStore(STORE_CONSOLE);
        ensureIndex(store, "tsWall", "tsWall");
        ensureIndex(store, "level", "level");
        ensureIndex(store, "tabId", "tabId");
        ensureIndex(store, "type", "type");
      }

      if (!db.objectStoreNames.contains(STORE_WS)) {
        const store = db.createObjectStore(STORE_WS, { keyPath: "eventId" });
        ensureIndex(store, "tsWall", "tsWall");
        ensureIndex(store, "requestId", "requestId");
        ensureIndex(store, "tabId", "tabId");
        ensureIndex(store, "type", "type");
      } else {
        const store = request.transaction.objectStore(STORE_WS);
        ensureIndex(store, "tsWall", "tsWall");
        ensureIndex(store, "requestId", "requestId");
        ensureIndex(store, "tabId", "tabId");
        ensureIndex(store, "type", "type");
      }

      if (!db.objectStoreNames.contains(STORE_EXCEPTION)) {
        const store = db.createObjectStore(STORE_EXCEPTION, { keyPath: "eventId" });
        ensureIndex(store, "tsWall", "tsWall");
        ensureIndex(store, "tabId", "tabId");
        ensureIndex(store, "type", "type");
      } else {
        const store = request.transaction.objectStore(STORE_EXCEPTION);
        ensureIndex(store, "tsWall", "tsWall");
        ensureIndex(store, "tabId", "tabId");
        ensureIndex(store, "type", "type");
      }

      if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
        const store = db.createObjectStore(STORE_SESSIONS, { keyPath: "sessionId" });
        store.createIndex("startedAt", "startedAt");
        store.createIndex("endedAt", "endedAt");
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Failed opening DB"));
  });

  return openDb.cached;
}

async function getRecentFromStore(storeName, indexName, limit) {
  const db = await openDb();
  const tx = db.transaction(storeName, "readonly");
  const store = tx.objectStore(storeName);
  const index = indexName ? store.index(indexName) : store;

  return new Promise((resolve, reject) => {
    const results = [];
    const request = index.openCursor(null, "prev");

    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor || results.length >= limit) {
        resolve(results);
        return;
      }
      results.push(cursor.value);
      cursor.continue();
    };

    request.onerror = () => reject(request.error);
  });
}

async function getAllFromStore(storeName) {
  const db = await openDb();
  const tx = db.transaction(storeName, "readonly");
  const store = tx.objectStore(storeName);
  return requestToPromise(store.getAll());
}

async function countStore(storeName) {
  const db = await openDb();
  const tx = db.transaction(storeName, "readonly");
  const store = tx.objectStore(storeName);
  return requestToPromise(store.count());
}

async function getSessionMeta(sessionId) {
  const db = await openDb();
  const tx = db.transaction(STORE_SESSIONS, "readonly");
  const store = tx.objectStore(STORE_SESSIONS);
  return requestToPromise(store.get(sessionId));
}

async function putSessionMeta(session) {
  const db = await openDb();
  const tx = db.transaction(STORE_SESSIONS, "readwrite");
  tx.objectStore(STORE_SESSIONS).put(session);
  await txDone(tx);
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Request failed"));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error("Transaction aborted"));
    tx.onerror = () => reject(tx.error || new Error("Transaction failed"));
  });
}

function scheduleCleanup() {
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
  }

  cleanupTimer = setInterval(() => {
    cleanupOldData().catch((error) => {
      console.warn("Cleanup failed:", error?.message || error);
    });
    cleanupDedupeMap();
  }, CLEANUP_INTERVAL_MS);

  cleanupOldData().catch(() => {});
}

async function cleanupOldData() {
  const config = await getConfig();
  const cutoff = Date.now() - config.retentionHours * 60 * 60 * 1000;

  await Promise.all([
    deleteOlderThan(STORE_RAW, "tsWall", cutoff),
    deleteOlderThan(STORE_NETWORK, "startTs", cutoff),
    deleteOlderThan(STORE_CONSOLE, "tsWall", cutoff),
    deleteOlderThan(STORE_WS, "tsWall", cutoff),
    deleteOlderThan(STORE_EXCEPTION, "tsWall", cutoff),
  ]);

  await enforceRecordCap(STORE_NETWORK, "startTs", config.maxLogs);
  await enforceRecordCap(STORE_CONSOLE, "tsWall", config.maxLogs);
  await enforceRecordCap(STORE_WS, "tsWall", config.maxLogs);
  await enforceRecordCap(STORE_EXCEPTION, "tsWall", config.maxLogs);
}

async function deleteOlderThan(storeName, indexName, cutoff) {
  const db = await openDb();
  const tx = db.transaction(storeName, "readwrite");
  const index = tx.objectStore(storeName).index(indexName);

  await new Promise((resolve, reject) => {
    const req = index.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        resolve();
        return;
      }
      if ((cursor.value?.[indexName] || 0) < cutoff) {
        cursor.delete();
      }
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });

  await txDone(tx);
}

async function enforceRecordCap(storeName, indexName, cap) {
  const maxRecords = Math.max(100, cap || DEFAULT_CONFIG.maxLogs);
  const db = await openDb();
  const tx = db.transaction(storeName, "readwrite");
  const index = tx.objectStore(storeName).index(indexName);

  let count = 0;
  await new Promise((resolve, reject) => {
    const req = index.openCursor(null, "prev");
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        resolve();
        return;
      }
      count += 1;
      if (count > maxRecords) {
        cursor.delete();
      }
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });

  await txDone(tx);
}

async function migrateLegacyLogsReadThrough() {
  const state = await chrome.storage.local.get(["logs", "legacyLogsMigratedAt"]);
  if (state.legacyLogsMigratedAt || !Array.isArray(state.logs) || !state.logs.length) {
    return;
  }

  const logs = state.logs;
  const chunkSize = 200;

  for (let i = 0; i < logs.length; i += chunkSize) {
    const chunk = logs.slice(i, i + chunkSize);
    for (const legacy of chunk) {
      await ingestLegacyLog(legacy);
    }

    await flushQueue();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  await chrome.storage.local.set({
    legacyLogsMigratedAt: Date.now(),
  });
}

async function ingestLegacyLog(log) {
  if (!log || typeof log !== "object") return;
  const tabId = log.tabId || -1;
  const timestamp = log.timestamp || Date.now();

  if (log.type === "network_request") {
    const config = await getConfig();
    await onNetworkRequest(
      tabId,
      {
        requestId: log.requestId || generateId(),
        request: {
          method: log.method || "GET",
          url: log.url,
          headers: log.headers || {},
          postData: log.body || null,
        },
        initiator: log.initiator || null,
      },
      timestamp,
      config
    );
    return;
  }

  if (log.type === "network_response") {
    const config = await getConfig();
    await onNetworkResponse(
      tabId,
      {
        requestId: log.requestId || generateId(),
        response: {
          url: log.url,
          status: log.status,
          statusText: log.statusText,
          mimeType: log.mimeType,
          headers: log.headers || {},
        },
      },
      timestamp,
      config
    );

    const key = getActiveTransactionId(tabId, log.requestId || generateId());
    const existing = pendingNetworkByKey.get(key);
    if (existing) {
      existing.responseBody = truncateText(
        log.body || "",
        (await getConfig()).maxBodySizeBytes
      );
      existing.endTimestamp = timestamp;
      enqueueNetwork(finalizeNetworkMetrics(existing));
    }
    return;
  }

  if (log.type === "console_log") {
    await onConsoleFromCdp(
      tabId,
      {
        type: log.level || "log",
        args: (log.args || []).map((arg) => ({
          type: arg.type,
          value: arg.value,
          description: arg.value,
        })),
        stackTrace: log.stackTrace || null,
      },
      timestamp
    );
    return;
  }

  if (String(log.type || "").startsWith("websocket")) {
    const config = await getConfig();
    if (log.type === "websocket_created") {
      await onWebSocketCreated(
        tabId,
        {
          requestId: log.requestId,
          url: log.url,
          initiator: log.initiator,
        },
        timestamp,
        config
      );
      return;
    }

    await onWebSocketFrame(
      tabId,
      {
        requestId: log.requestId,
        response: {
          opcode: log.opcode,
          mask: log.mask,
          payloadData: log.payloadData,
        },
      },
      timestamp,
      config,
      log.type.includes("sent") ? "sent" : "received"
    );
    return;
  }

  if (log.type === "exception" || log.type === "unhandled_error") {
    await onExceptionFromCdp(
      tabId,
      {
        exceptionDetails: {
          text: log.text || log.message,
          url: log.url || log.filename,
          lineNumber: log.lineNumber || log.lineno,
          columnNumber: log.columnNumber || log.colno,
          stackTrace: log.stackTrace || null,
          exception: {
            description: log.message || log.text,
          },
        },
      },
      timestamp
    );
  }
}
