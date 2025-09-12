// popup.js - Popup UI controller

let autoRefreshInterval;

document.addEventListener("DOMContentLoaded", () => {
  initializePopup();
  setupEventListeners();
  startAutoRefresh();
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

    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    const response = await chrome.runtime.sendMessage({
      action: "startCapture",
      tabId: tab.id,
    });

    if (response.success) {
      showSuccessMessage("Capture started successfully");
      await updateStatus();
    } else {
      showErrorMessage(response.error || "Failed to start capture");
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

    const response = await chrome.runtime.sendMessage({
      action: "stopCapture",
    });

    if (response.success) {
      showSuccessMessage("Capture stopped successfully");
      await updateStatus();
    } else {
      showErrorMessage(response.error || "Failed to stop capture");
    }
  } catch (error) {
    showErrorMessage(error.message);
  } finally {
    setLoading(false);
  }
}

async function updateStatus() {
  try {
    const response = await chrome.runtime.sendMessage({
      action: "getStatus",
    });

    const isCapturing = response.isCapturing;
    const attachedTabs = response.attachedTabs || [];

    // Update UI elements
    const statusIndicator = document.getElementById("statusIndicator");
    const statusText = document.getElementById("statusText");
    const startBtn = document.getElementById("startBtn");
    const stopBtn = document.getElementById("stopBtn");
    const attachedTabsCount = document.getElementById("attachedTabsCount");

    if (isCapturing) {
      statusIndicator.classList.add("active");
      statusText.textContent = "Active";
      startBtn.disabled = true;
      stopBtn.disabled = false;
    } else {
      statusIndicator.classList.remove("active");
      statusText.textContent = "Inactive";
      startBtn.disabled = false;
      stopBtn.disabled = true;
    }

    attachedTabsCount.textContent = attachedTabs.length;
  } catch (error) {
    console.error("Failed to update status:", error);
  }
}

async function updateLogs() {
  try {
    const response = await chrome.runtime.sendMessage({
      action: "getLogs",
      limit: 10,
    });

    const logs = response || [];
    const logPreview = document.getElementById("logPreview");
    const totalLogsCount = document.getElementById("totalLogsCount");

    // Get total count from storage
    const storage = await chrome.storage.local.get("logs");
    const totalLogs = storage.logs || [];
    totalLogsCount.textContent = totalLogs.length;

    if (logs.length === 0) {
      logPreview.innerHTML = '<div class="no-logs">No logs captured yet</div>';
      return;
    }

    logPreview.innerHTML = logs.map((log) => renderLogEntry(log)).join("");
  } catch (error) {
    console.error("Failed to update logs:", error);
    document.getElementById("logPreview").innerHTML =
      '<div class="no-logs">Error loading logs</div>';
  }
}

function renderLogEntry(log) {
  const time = new Date(log.timestamp).toLocaleTimeString();

  switch (log.type) {
    case "network_request":
      return `
        <div class="log-entry">
          <div class="log-header">
            <div class="log-type">
              <span class="type-badge type-network">Network</span>
              <span class="method-badge method-${log.method.toLowerCase()}">${
        log.method
      }</span>
            </div>
            <span class="log-time">${time}</span>
          </div>
          <div class="log-content">
            <a href="${log.url}" class="log-url" target="_blank">${truncateUrl(
        log.url
      )}</a>
          </div>
        </div>
      `;

    case "network_response":
      const statusClass = getStatusClass(log.status);
      return `
        <div class="log-entry">
          <div class="log-header">
            <div class="log-type">
              <span class="type-badge type-network">Response</span>
              <span class="status-badge status-${statusClass}">${
        log.status
      }</span>
            </div>
            <span class="log-time">${time}</span>
          </div>
          <div class="log-content">
            <a href="${log.url}" class="log-url" target="_blank">${truncateUrl(
        log.url
      )}</a>
            ${log.mimeType ? `<br><small>Type: ${log.mimeType}</small>` : ""}
          </div>
        </div>
      `;

    case "console_log":
      return `
        <div class="log-entry">
          <div class="log-header">
            <div class="log-type">
              <span class="type-badge type-console">Console ${log.level}</span>
            </div>
            <span class="log-time">${time}</span>
          </div>
          <div class="log-content">
            ${formatConsoleArgs(log.args)}
          </div>
        </div>
      `;

    case "exception":
      return `
        <div class="log-entry">
          <div class="log-header">
            <div class="log-type">
              <span class="type-badge type-exception">Exception</span>
            </div>
            <span class="log-time">${time}</span>
          </div>
          <div class="log-content">
            ${escapeHtml(log.text)}
            ${log.url ? `<br><small>${log.url}:${log.lineNumber}</small>` : ""}
          </div>
        </div>
      `;

    case "websocket_created":
      return `
        <div class="log-entry">
          <div class="log-header">
            <div class="log-type">
              <span class="type-badge type-websocket">WebSocket</span>
            </div>
            <span class="log-time">${time}</span>
          </div>
          <div class="log-content">
            <a href="${log.url}" class="log-url" target="_blank">${truncateUrl(
        log.url
      )}</a>
          </div>
        </div>
      `;

    case "websocket_frame_sent":
    case "websocket_frame_received":
      const direction = log.type.includes("sent") ? "Sent" : "Received";
      return `
        <div class="log-entry">
          <div class="log-header">
            <div class="log-type">
              <span class="type-badge type-websocket">WS ${direction}</span>
            </div>
            <span class="log-time">${time}</span>
          </div>
          <div class="log-content">
            ${
              log.payloadData
                ? escapeHtml(log.payloadData.substring(0, 100))
                : "No payload"
            }
            ${log.payloadData && log.payloadData.length > 100 ? "..." : ""}
          </div>
        </div>
      `;

    default:
      return `
        <div class="log-entry">
          <div class="log-header">
            <span class="log-time">${time}</span>
          </div>
          <div class="log-content">Unknown log type: ${log.type}</div>
        </div>
      `;
  }
}

function getStatusClass(status) {
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 300 && status < 400) return "3xx";
  if (status >= 400 && status < 500) return "4xx";
  if (status >= 500) return "5xx";
  return "unknown";
}

function truncateUrl(url) {
  if (url.length <= 50) return url;
  try {
    const urlObj = new URL(url);
    const path = urlObj.pathname + urlObj.search;
    if (path.length <= 30) {
      return urlObj.hostname + path;
    }
    return urlObj.hostname + path.substring(0, 27) + "...";
  } catch {
    return url.substring(0, 47) + "...";
  }
}

function formatConsoleArgs(args) {
  if (!args || args.length === 0) return "";

  return args
    .map((arg) => {
      if (arg.type === "string") {
        return escapeHtml(arg.value);
      } else if (arg.type === "object") {
        return `<em>${arg.value || "[Object]"}</em>`;
      } else {
        return escapeHtml(String(arg.value));
      }
    })
    .join(" ");
}

function escapeHtml(text) {
  if (!text) return "";
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

async function exportLogs() {
  try {
    setLoading(true);
    hideMessages();

    const response = await chrome.runtime.sendMessage({
      action: "exportLogs",
    });

    if (response.success) {
      showSuccessMessage(`Logs exported as ${response.filename}`);
    } else {
      showErrorMessage(response.error || "Failed to export logs");
    }
  } catch (error) {
    showErrorMessage(error.message);
  } finally {
    setLoading(false);
  }
}

async function clearLogs() {
  if (
    !confirm(
      "Are you sure you want to clear all logs? This action cannot be undone."
    )
  ) {
    return;
  }

  try {
    setLoading(true);
    hideMessages();

    const response = await chrome.runtime.sendMessage({
      action: "clearLogs",
    });

    if (response.success) {
      showSuccessMessage("All logs cleared successfully");
      await updateLogs();
    } else {
      showErrorMessage(response.error || "Failed to clear logs");
    }
  } catch (error) {
    showErrorMessage(error.message);
  } finally {
    setLoading(false);
  }
}

function openViewer() {
  chrome.tabs.create({
    url: chrome.runtime.getURL("viewer.html"),
  });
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
  setTimeout(hideMessages, 5000);
}

function showSuccessMessage(message) {
  const successDiv = document.getElementById("successMessage");
  successDiv.textContent = message;
  successDiv.style.display = "block";
  setTimeout(hideMessages, 3000);
}

function hideMessages() {
  document.getElementById("errorMessage").style.display = "none";
  document.getElementById("successMessage").style.display = "none";
}

function startAutoRefresh() {
  autoRefreshInterval = setInterval(async () => {
    await updateLogs();
  }, 2000); // Refresh every 2 seconds
}

// Cleanup on popup close
window.addEventListener("beforeunload", () => {
  if (autoRefreshInterval) {
    clearInterval(autoRefreshInterval);
  }
});
