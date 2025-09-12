// viewer.js - Full log viewer with filtering and pagination

let allLogs = [];
let filteredLogs = [];
let currentPage = 1;
let logsPerPage = 100;
let selectedLogIndex = -1;

document.addEventListener("DOMContentLoaded", () => {
  initializeViewer();
  setupEventListeners();
  loadLogs();
});

function setupEventListeners() {
  // Header controls
  document.getElementById("refreshBtn").addEventListener("click", loadLogs);
  document.getElementById("exportBtn").addEventListener("click", exportLogs);
  document.getElementById("clearBtn").addEventListener("click", clearLogs);

  // Filters
  document
    .getElementById("searchInput")
    .addEventListener("input", debounce(applyFilters, 300));
  document
    .getElementById("typeFilter")
    .addEventListener("change", applyFilters);
  document
    .getElementById("methodFilter")
    .addEventListener("change", applyFilters);
  document
    .getElementById("statusFilter")
    .addEventListener("change", applyFilters);
  document
    .getElementById("timeFilter")
    .addEventListener("change", applyFilters);

  // Pagination
  document
    .getElementById("prevPageBtn")
    .addEventListener("click", () => changePage(-1));
  document
    .getElementById("nextPageBtn")
    .addEventListener("click", () => changePage(1));

  // Table row clicks
  document
    .getElementById("logsTableBody")
    .addEventListener("click", handleRowClick);

  // Keyboard shortcuts
  document.addEventListener("keydown", handleKeyboard);
}

async function initializeViewer() {
  // Check capture status
  try {
    const response = await chrome.runtime.sendMessage({ action: "getStatus" });
    const statusIndicator = document.getElementById("captureStatus");

    if (response.isCapturing) {
      statusIndicator.style.color = "#28a745";
      statusIndicator.title = "Capture is active";
    } else {
      statusIndicator.style.color = "#dc3545";
      statusIndicator.title = "Capture is inactive";
    }
  } catch (error) {
    console.error("Failed to get capture status:", error);
  }
}

async function loadLogs() {
  try {
    showLoading(true);

    const storage = await chrome.storage.local.get("logs");
    allLogs = storage.logs || [];

    console.log("DEBUG: Loaded logs from storage:", allLogs);
    console.log("DEBUG: Number of logs:", allLogs.length);

    if (allLogs.length > 0) {
      console.log("DEBUG: First log sample:", allLogs[0]);
    }

    updateStats();
    applyFilters();
  } catch (error) {
    console.error("Failed to load logs:", error);
    showError("Failed to load logs: " + error.message);
  } finally {
    showLoading(false);
  }
}

function applyFilters() {
  const searchTerm = document.getElementById("searchInput").value.toLowerCase();
  const typeFilter = document.getElementById("typeFilter").value;
  const methodFilter = document.getElementById("methodFilter").value;
  const statusFilter = document.getElementById("statusFilter").value;
  const timeFilter = parseInt(document.getElementById("timeFilter").value) || 0;

  const now = Date.now();
  const timeThreshold = timeFilter > 0 ? now - timeFilter * 60 * 1000 : 0;

  filteredLogs = allLogs.filter((log) => {
    // Time filter
    if (timeThreshold > 0 && log.timestamp < timeThreshold) {
      return false;
    }

    // Type filter
    if (typeFilter && !log.type.includes(typeFilter)) {
      return false;
    }
    // Method filter
    if (methodFilter && log.method !== methodFilter) {
      return false;
    }

    // Status filter
    if (statusFilter && log.status) {
      const statusRange = parseInt(statusFilter);
      const logStatus = parseInt(log.status);
      if (Math.floor(logStatus / 100) !== statusRange) {
        return false;
      }
    }

    // Search filter
    if (searchTerm) {
      const searchableText = [
        log.url || "",
        log.method || "",
        log.status || "",
        log.text || "",
        log.level || "",
        ...(log.args || []).map((arg) => arg.value || ""),
      ]
        .join(" ")
        .toLowerCase();

      if (!searchableText.includes(searchTerm)) {
        return false;
      }
    }

    return true;
  });

  // Sort by timestamp (newest first)
  filteredLogs.sort((a, b) => b.timestamp - a.timestamp);

  currentPage = 1;
  selectedLogIndex = -1;

  updateFilteredStats();
  renderTable();
  updatePagination();
  hideDetailsPanel();
}

function renderTable() {
  const tbody = document.getElementById("logsTableBody");
  const table = document.getElementById("logsTable");
  const noDataIndicator = document.getElementById("noDataIndicator");

  if (filteredLogs.length === 0) {
    table.style.display = "none";
    noDataIndicator.style.display = "block";
    return;
  }

  table.style.display = "table";
  noDataIndicator.style.display = "none";

  const startIndex = (currentPage - 1) * logsPerPage;
  const endIndex = Math.min(startIndex + logsPerPage, filteredLogs.length);
  const pageLogs = filteredLogs.slice(startIndex, endIndex);

  tbody.innerHTML = pageLogs
    .map((log, index) => {
      const globalIndex = startIndex + index;
      return renderTableRow(log, globalIndex);
    })
    .join("");
}

function renderTableRow(log, index) {
  const time = new Date(log.timestamp).toLocaleTimeString();
  const selected = index === selectedLogIndex ? "selected" : "";

  switch (log.type) {
    case "network_request":
      return `
        <tr class="${selected}" data-index="${index}">
          <td><span class="type-badge type-network">Network</span></td>
          <td class="time-cell">${time}</td>
          <td><span class="method-badge method-${log.method.toLowerCase()}">${
        log.method
      }</span></td>
          <td>-</td>
          <td class="url-cell">
            <a href="${
              log.url
            }" class="url-link" target="_blank" onclick="event.stopPropagation()">${truncateUrl(
        log.url
      )}</a>
          </td>
        </tr>
      `;

    case "network_response":
      const statusClass = getStatusClass(log.status);
      return `
        <tr class="${selected}" data-index="${index}">
          <td><span class="type-badge type-network">Response</span></td>
          <td class="time-cell">${time}</td>
          <td>-</td>
          <td><span class="status-badge status-${statusClass}">${
        log.status
      }</span></td>
          <td class="url-cell">
            <a href="${
              log.url
            }" class="url-link" target="_blank" onclick="event.stopPropagation()">${truncateUrl(
        log.url
      )}</a>
          </td>
        </tr>
      `;

    case "console_log":
      return `
        <tr class="${selected}" data-index="${index}">
          <td><span class="type-badge type-console">Console</span></td>
          <td class="time-cell">${time}</td>
          <td>${log.level}</td>
          <td>-</td>
          <td>${formatConsoleMessage(log.args)}</td>
        </tr>
      `;

    case "exception":
      return `
        <tr class="${selected}" data-index="${index}">
          <td><span class="type-badge type-exception">Exception</span></td>
          <td class="time-cell">${time}</td>
          <td>Error</td>
          <td>-</td>
          <td>${escapeHtml(log.text)}</td>
        </tr>
      `;

    case "websocket_created":
      return `
        <tr class="${selected}" data-index="${index}">
          <td><span class="type-badge type-websocket">WebSocket</span></td>
          <td class="time-cell">${time}</td>
          <td>Created</td>
          <td>-</td>
          <td class="url-cell">
            <a href="${
              log.url
            }" class="url-link" target="_blank" onclick="event.stopPropagation()">${truncateUrl(
        log.url
      )}</a>
          </td>
        </tr>
      `;

    case "websocket_frame_sent":
    case "websocket_frame_received":
      const direction = log.type.includes("sent") ? "Sent" : "Received";
      return `
        <tr class="${selected}" data-index="${index}">
          <td><span class="type-badge type-websocket">WS Frame</span></td>
          <td class="time-cell">${time}</td>
          <td>${direction}</td>
          <td>-</td>
          <td>${
            log.payloadData
              ? escapeHtml(log.payloadData.substring(0, 50)) + "..."
              : "No payload"
          }</td>
        </tr>
      `;

    default:
      return `
        <tr class="${selected}" data-index="${index}">
          <td>Unknown</td>
          <td class="time-cell">${time}</td>
          <td>-</td>
          <td>-</td>
          <td>${log.type}</td>
        </tr>
      `;
  }
}

function handleRowClick(event) {
  const row = event.target.closest("tr");
  if (!row) return;

  const index = parseInt(row.dataset.index);
  const globalIndex =
    (currentPage - 1) * logsPerPage + (index - (currentPage - 1) * logsPerPage);

  selectLog(globalIndex);
}

function selectLog(index) {
  selectedLogIndex = index;

  // Update table selection
  const rows = document.querySelectorAll("#logsTableBody tr");
  rows.forEach((row, i) => {
    const globalIndex = (currentPage - 1) * logsPerPage + i;
    row.classList.toggle("selected", globalIndex === index);
  });

  // Show details
  if (index >= 0 && index < filteredLogs.length) {
    showLogDetails(filteredLogs[index]);
  }
}

function showLogDetails(log) {
  const panel = document.getElementById("detailsPanel");
  const title = document.getElementById("detailsTitle");
  const meta = document.getElementById("detailsMeta");
  const content = document.getElementById("detailsContent");

  panel.classList.remove("hidden");

  const time = new Date(log.timestamp).toLocaleString();
  title.textContent = getLogTitle(log);
  meta.textContent = `${time} • Tab ${log.tabId}`;

  content.innerHTML = renderLogDetails(log);
}

function getLogTitle(log) {
  switch (log.type) {
    case "network_request":
      return `${log.method} Request`;
    case "network_response":
      return `HTTP ${log.status} Response`;
    case "console_log":
      return `Console ${log.level}`;
    case "exception":
      return "Runtime Exception";
    case "websocket_created":
      return "WebSocket Connection";
    case "websocket_frame_sent":
      return "WebSocket Frame Sent";
    case "websocket_frame_received":
      return "WebSocket Frame Received";
    default:
      return log.type;
  }
}

function renderLogDetails(log) {
  let html = "";

  // Basic info section
  html += '<div class="detail-section">';
  html += "<h4>Basic Information</h4>";
  html += '<table class="detail-table">';
  html += `<tr><td>Type</td><td>${log.type}</td></tr>`;
  html += `<tr><td>Timestamp</td><td>${new Date(
    log.timestamp
  ).toISOString()}</td></tr>`;
  html += `<tr><td>Tab ID</td><td>${log.tabId}</td></tr>`;

  if (log.url) {
    html += `<tr><td>URL</td><td><a href="${log.url}" target="_blank">${log.url}</a></td></tr>`;
  }

  if (log.method) {
    html += `<tr><td>Method</td><td>${log.method}</td></tr>`;
  }

  if (log.status) {
    html += `<tr><td>Status</td><td>${log.status} ${
      log.statusText || ""
    }</td></tr>`;
  }

  if (log.mimeType) {
    html += `<tr><td>MIME Type</td><td>${log.mimeType}</td></tr>`;
  }

  html += "</table>";
  html += "</div>";

  // Headers section
  if (log.headers && Object.keys(log.headers).length > 0) {
    html += '<div class="detail-section">';
    html += "<h4>Headers</h4>";
    html += '<table class="detail-table">';

    Object.entries(log.headers).forEach(([key, value]) => {
      html += `<tr><td>${escapeHtml(key)}</td><td>${escapeHtml(
        value
      )}</td></tr>`;
    });

    html += "</table>";
    html += "</div>";
  }

  // Body section
  if (log.body) {
    html += '<div class="detail-section">';
    html += "<h4>Body</h4>";
    html += `<div class="code-block">${escapeHtml(log.body)}</div>`;
    html += "</div>";
  }

  // Console arguments section
  if (log.args && log.args.length > 0) {
    html += '<div class="detail-section">';
    html += "<h4>Console Arguments</h4>";

    log.args.forEach((arg, index) => {
      html += `<p><strong>Arg ${index + 1} (${arg.type}):</strong></p>`;
      html += `<div class="code-block">${escapeHtml(String(arg.value))}</div>`;
    });

    html += "</div>";
  }

  // Stack trace section
  if (log.stackTrace) {
    html += '<div class="detail-section">';
    html += "<h4>Stack Trace</h4>";
    html += `<div class="code-block">${escapeHtml(log.stackTrace)}</div>`;
    html += "</div>";
  }

  // WebSocket frame data
  if (log.payloadData) {
    html += '<div class="detail-section">';
    html += "<h4>Payload Data</h4>";
    html += `<div class="code-block">${escapeHtml(log.payloadData)}</div>`;
    html += "</div>";
  }

  // Exception details
  if (log.text) {
    html += '<div class="detail-section">';
    html += "<h4>Error Details</h4>";
    html += `<div class="code-block">${escapeHtml(log.text)}</div>`;
    html += "</div>";
  }

  return html;
}

function hideDetailsPanel() {
  document.getElementById("detailsPanel").classList.add("hidden");
}

function changePage(delta) {
  const totalPages = Math.ceil(filteredLogs.length / logsPerPage);
  const newPage = Math.max(1, Math.min(currentPage + delta, totalPages));

  if (newPage !== currentPage) {
    currentPage = newPage;
    selectedLogIndex = -1;
    renderTable();
    updatePagination();
    hideDetailsPanel();
  }
}

function updatePagination() {
  const totalPages = Math.ceil(filteredLogs.length / logsPerPage);
  const pagination = document.getElementById("pagination");
  const prevBtn = document.getElementById("prevPageBtn");
  const nextBtn = document.getElementById("nextPageBtn");
  const pageInfo = document.getElementById("pageInfo");

  if (totalPages <= 1) {
    pagination.style.display = "none";
    return;
  }

  pagination.style.display = "flex";
  prevBtn.disabled = currentPage === 1;
  nextBtn.disabled = currentPage === totalPages;
  pageInfo.textContent = `Page ${currentPage} of ${totalPages}`;
}

function updateStats() {
  const statsText = document.getElementById("statsText");
  statsText.textContent = `Total: ${allLogs.length} logs`;
}

function updateFilteredStats() {
  const filteredText = document.getElementById("filteredText");
  filteredText.textContent = `Showing: ${filteredLogs.length} logs`;
}

function showLoading(show) {
  const loading = document.getElementById("loadingIndicator");
  loading.style.display = show ? "block" : "none";
}

function showError(message) {
  // You could implement a toast notification here
  console.error(message);
}

async function exportLogs() {
  try {
    const response = await chrome.runtime.sendMessage({ action: "exportLogs" });

    if (response.success) {
      // Show success message
    } else {
      showError(response.error || "Failed to export logs");
    }
  } catch (error) {
    showError(error.message);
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
    const response = await chrome.runtime.sendMessage({ action: "clearLogs" });

    if (response.success) {
      await loadLogs();
    } else {
      showError(response.error || "Failed to clear logs");
    }
  } catch (error) {
    showError(error.message);
  }
}

function handleKeyboard(event) {
  if (event.ctrlKey || event.metaKey) {
    switch (event.key) {
      case "r":
        event.preventDefault();
        loadLogs();
        break;
      case "e":
        event.preventDefault();
        exportLogs();
        break;
      case "f":
        event.preventDefault();
        document.getElementById("searchInput").focus();
        break;
    }
  }

  // Navigation keys
  if (filteredLogs.length > 0) {
    switch (event.key) {
      case "ArrowUp":
        event.preventDefault();
        if (selectedLogIndex > 0) {
          selectLog(selectedLogIndex - 1);
        }
        break;
      case "ArrowDown":
        event.preventDefault();
        if (selectedLogIndex < filteredLogs.length - 1) {
          selectLog(selectedLogIndex + 1);
        }
        break;
      case "Escape":
        selectedLogIndex = -1;
        renderTable();
        hideDetailsPanel();
        break;
    }
  }
}

// Utility functions
function debounce(func, wait) {
  let timeout;
  return function executedFunction(...args) {
    const later = () => {
      clearTimeout(timeout);
      func(...args);
    };
    clearTimeout(timeout);
    timeout = setTimeout(later, wait);
  };
}

function getStatusClass(status) {
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 300 && status < 400) return "3xx";
  if (status >= 400 && status < 500) return "4xx";
  if (status >= 500) return "5xx";
  return "unknown";
}

function truncateUrl(url) {
  if (url.length <= 60) return url;
  try {
    const urlObj = new URL(url);
    const path = urlObj.pathname + urlObj.search;
    if (path.length <= 40) {
      return urlObj.hostname + path;
    }
    return urlObj.hostname + path.substring(0, 37) + "...";
  } catch {
    return url.substring(0, 57) + "...";
  }
}

function formatConsoleMessage(args) {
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

// Auto-refresh every 5 seconds if capture is active
setInterval(async () => {
  try {
    const response = await chrome.runtime.sendMessage({ action: "getStatus" });
    if (response.isCapturing) {
      const currentLength = allLogs.length;
      await loadLogs();

      // If new logs were added, stay on current page if possible
      if (allLogs.length > currentLength && selectedLogIndex >= 0) {
        // Adjust selected index if needed
        renderTable();
      }
    }
  } catch (error) {
    // Ignore errors during auto-refresh
  }
}, 5000);
