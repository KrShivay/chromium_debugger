// popup.js - Popup UI controller (normalized data aware)

let autoRefreshInterval = null;
let statusRequest = null;

// A stalled service worker must not leave the popup waiting forever.
async function sendBackgroundMessage(message) {
  let timeout;
  try {
    return await Promise.race([
      chrome.runtime.sendMessage(message),
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("The capture service did not respond. Try Refresh.")),
          10000
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  setupEventListeners();
  // Paint the popup shell first, then load data.
  requestAnimationFrame(() => {
    initializePopup();
    startAutoRefresh();
  });
});

async function initializePopup() {
  await updateStatus();
  await updateLogs();
}

function setupEventListeners() {
  document.getElementById("startBtn").addEventListener("click", startCapture);
  document.getElementById("stopBtn").addEventListener("click", stopCapture);
  document.getElementById("refreshBtn").addEventListener("click", updateLogs);
  document.getElementById("exportBtn").addEventListener("click", exportLogs);
  document.getElementById("clearBtn").addEventListener("click", clearLogs);
  document.getElementById("viewerBtn").addEventListener("click", openViewer);
  document.getElementById("optionsBtn").addEventListener("click", openOptions);
}

async function startCapture() {
  try {
    setLoading(true);
    hideMessages();

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !Number.isInteger(tab.id)) {
      throw new Error("No active tab is available to capture");
    }
    if (!tab.url || /^(chrome|chrome-extension|edge|devtools):/i.test(tab.url)) {
      throw new Error("Browser pages cannot be captured. Open a web page and try again.");
    }
    const response = await sendBackgroundMessage({
      action: "startCapture",
      tabId: tab.id,
    });

    if (response?.success) {
      showSuccessMessage("Capture started successfully");
      await updateStatus();
      await updateLogs();
    } else {
      showErrorMessage(response?.error || "Failed to start capture");
    }
  } catch (error) {
    showErrorMessage(error.message);
  } finally {
    setLoading(false);
  }
}

async function stopCapture() {
  try {
    setLoading(true);
    hideMessages();

    const response = await sendBackgroundMessage({ action: "stopCapture" });
    if (response?.success) {
      showSuccessMessage("Capture stopped successfully");
    } else {
      showErrorMessage(response?.error || "Failed to stop capture");
    }
    await updateStatus();
  } catch (error) {
    showErrorMessage(error.message);
  } finally {
    setLoading(false);
  }
}

async function updateStatus() {
  if (statusRequest) return statusRequest;
  statusRequest = (async () => {
    const statusIndicator = document.getElementById("statusIndicator");
    const statusText = document.getElementById("statusText");
    const startBtn = document.getElementById("startBtn");
    const stopBtn = document.getElementById("stopBtn");
    const attachedTabsCount = document.getElementById("attachedTabsCount");

    try {
      const response = await sendBackgroundMessage({ action: "getStatus" });
      if (!response || typeof response.isCapturing !== "boolean") {
        throw new Error(response?.error || "Invalid status response");
      }
      const attachedTabs = Array.isArray(response.attachedTabs) ? response.attachedTabs : [];

      statusIndicator.classList.toggle("active", response.isCapturing);
      statusText.textContent = response.isCapturing ? "Active" : "Inactive";
      startBtn.disabled = response.isCapturing;
      // Keep Stop usable while debuggers are still attached so a failed detach can be retried.
      stopBtn.disabled = !response.isCapturing && attachedTabs.length === 0;
      attachedTabsCount.textContent = attachedTabs.length;
      return true;
    } catch (error) {
      console.warn("Failed to update status:", error);
      statusIndicator.classList.remove("active");
      statusText.textContent = "Status unavailable";
      attachedTabsCount.textContent = "—";
      startBtn.disabled = false;
      stopBtn.disabled = false;
      return false;
    }
  })().finally(() => {
    statusRequest = null;
  });
  return statusRequest;
}

async function updateLogs() {
  try {
    const [logs, countResponse] = await Promise.all([
      sendBackgroundMessage({ action: "getLogs", limit: 10 }),
      sendBackgroundMessage({ action: "getCounts" }),
    ]);
    const list = Array.isArray(logs) ? logs : [];

    const total = countResponse?.counts?.total ?? list.length;
    document.getElementById("totalLogsCount").textContent = String(total);

    const preview = document.getElementById("logPreview");
    if (!list.length) {
      preview.innerHTML = '<div class="no-logs">No logs captured yet</div>';
      return;
    }

    preview.innerHTML = list.map((entry) => renderLogEntry(entry)).join("");
  } catch (error) {
    console.warn("Failed to update logs:", error);
    document.getElementById("logPreview").innerHTML =
      '<div class="no-logs">Error loading logs</div>';
  }
}

function renderLogEntry(entry) {
  const ts = entry.tsWall || entry.startTs || Date.now();
  const time = new Date(ts).toLocaleTimeString();

  if (entry.previewKind === "network_transaction" || entry.transactionId) {
    const method = entry.method || "-";
    const status = entry.status || "-";
    const statusClass = getStatusClass(entry.statusCategory || statusToCategory(entry.status));

    return `
      <div class="log-entry">
        <div class="log-header">
          <div class="log-type">
            <span class="type-badge type-network">Network</span>
            <span class="method-badge method-${method.toLowerCase()}">${escapeHtml(method)}</span>
            <span class="status-badge ${statusClass}">${escapeHtml(String(status))}</span>
          </div>
          <span class="log-time">${time}</span>
        </div>
        <div class="log-content">
          <a href="${escapeHtml(entry.url || "")}" class="log-url" target="_blank">${escapeHtml(
      truncateUrl(entry.url || "")
    )}</a>
        </div>
      </div>
    `;
  }

  if (entry.kind === "console") {
    return `
      <div class="log-entry">
        <div class="log-header">
          <div class="log-type">
            <span class="type-badge type-console">Console ${escapeHtml(entry.level || "log")}</span>
          </div>
          <span class="log-time">${time}</span>
        </div>
        <div class="log-content">${escapeHtml(formatConsoleArgs(entry.args || []))}</div>
      </div>
    `;
  }

  if (entry.kind === "exception") {
    return `
      <div class="log-entry">
        <div class="log-header">
          <div class="log-type">
            <span class="type-badge type-exception">Exception</span>
          </div>
          <span class="log-time">${time}</span>
        </div>
        <div class="log-content">${escapeHtml(entry.message || "Runtime exception")}</div>
      </div>
    `;
  }

  if (String(entry.kind || "").startsWith("websocket")) {
    const direction = entry.direction ? ` ${entry.direction}` : "";
    return `
      <div class="log-entry">
        <div class="log-header">
          <div class="log-type">
            <span class="type-badge type-websocket">WebSocket${escapeHtml(direction)}</span>
          </div>
          <span class="log-time">${time}</span>
        </div>
        <div class="log-content">${escapeHtml(
          entry.url || entry.payload?.value || entry.searchText || "WebSocket event"
        )}</div>
      </div>
    `;
  }

  return `
    <div class="log-entry">
      <div class="log-header"><span class="log-time">${time}</span></div>
      <div class="log-content">Unknown event</div>
    </div>
  `;
}

function formatConsoleArgs(args) {
  return args
    .map((arg) => {
      if (arg?.value == null) return "";
      if (typeof arg.value === "string") return arg.value;
      if (typeof arg.value === "object") return JSON.stringify(arg.value);
      return String(arg.value);
    })
    .filter(Boolean)
    .join(" ")
    .slice(0, 120);
}

function statusToCategory(status) {
  const code = Number(status);
  if (!Number.isFinite(code)) return "pending";
  if (code >= 200 && code < 300) return "2xx";
  if (code >= 300 && code < 400) return "3xx";
  if (code >= 400 && code < 500) return "4xx";
  if (code >= 500) return "5xx";
  return "pending";
}

function getStatusClass(category) {
  switch (category) {
    case "2xx":
      return "status-2xx";
    case "3xx":
      return "status-3xx";
    case "4xx":
      return "status-4xx";
    case "5xx":
      return "status-5xx";
    default:
      return "status-pending";
  }
}

function truncateUrl(url) {
  if (!url) return "";
  if (url.length <= 58) return url;
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}${parsed.pathname}${parsed.search}`.slice(0, 58) + "...";
  } catch (_error) {
    return url.slice(0, 58) + "...";
  }
}

function escapeHtml(text) {
  if (text == null) return "";
  const div = document.createElement("div");
  div.textContent = String(text);
  return div.innerHTML;
}

async function exportLogs() {
  try {
    setLoading(true);
    hideMessages();

    const response = await chrome.runtime.sendMessage({ action: "exportLogs" });
    if (response?.success) {
      showSuccessMessage(`Logs exported as ${response.filename}`);
    } else {
      showErrorMessage(response?.error || "Failed to export logs");
    }
  } catch (error) {
    showErrorMessage(error.message);
  } finally {
    setLoading(false);
  }
}

async function clearLogs() {
  if (!confirm("Are you sure you want to clear all logs? This action cannot be undone.")) {
    return;
  }

  try {
    setLoading(true);
    hideMessages();

    const response = await chrome.runtime.sendMessage({ action: "clearLogs" });
    if (response?.success) {
      showSuccessMessage("All logs cleared successfully");
      await updateLogs();
    } else {
      showErrorMessage(response?.error || "Failed to clear logs");
    }
  } catch (error) {
    showErrorMessage(error.message);
  } finally {
    setLoading(false);
  }
}

function openViewer() {
  chrome.tabs.create({ url: chrome.runtime.getURL("/html/viewer.html") });
}

function openOptions() {
  chrome.runtime.openOptionsPage();
}

function setLoading(loading) {
  document.body.classList.toggle("loading", loading);
}

function showErrorMessage(message) {
  const errorDiv = document.getElementById("errorMessage");
  errorDiv.textContent = message;
  errorDiv.style.display = "block";
  setTimeout(hideMessages, 4500);
}

function showSuccessMessage(message) {
  const successDiv = document.getElementById("successMessage");
  successDiv.textContent = message;
  successDiv.style.display = "block";
  setTimeout(hideMessages, 2500);
}

function hideMessages() {
  document.getElementById("errorMessage").style.display = "none";
  document.getElementById("successMessage").style.display = "none";
}

function startAutoRefresh() {
  autoRefreshInterval = setInterval(async () => {
    await updateStatus();
    await updateLogs();
  }, 2500);
}

window.addEventListener("beforeunload", () => {
  if (autoRefreshInterval) {
    clearInterval(autoRefreshInterval);
  }
});
