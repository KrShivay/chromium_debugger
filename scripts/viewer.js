// viewer.js - DevTools-like viewer for normalized capture data

const MAX_PRETTY_JSON_BYTES = 200 * 1024;
const PAGE_CHUNK = 250;
const FILTERS_OPEN_KEY = "nccViewerFiltersOpen";

const state = {
  activeTab: "network",
  data: {
    network: [],
    console: [],
    websocket: [],
    exceptions: [],
    sessions: [],
  },
  filtered: [],
  visibleCount: PAGE_CHUNK,
  selected: null,
  selectedIndex: -1,
  activeDetailTab: "request",
  toastTimer: null,
};

document.addEventListener("DOMContentLoaded", () => {
  setupEventListeners();
  refreshAll();
});

function setupEventListeners() {
  document.getElementById("refreshBtn").addEventListener("click", refreshAll);
  document.getElementById("exportBtn").addEventListener("click", exportLogs);
  document.getElementById("clearBtn").addEventListener("click", clearLogs);

  const debouncedApply = debounce(applyFilters, 180);
  ["searchInput", "domainFilter", "startTimeFilter", "endTimeFilter"].forEach((id) => {
    document.getElementById(id).addEventListener("input", debouncedApply);
  });

  ["typeFilter", "methodFilter", "statusFilter", "timePresetFilter"].forEach((id) => {
    document.getElementById(id).addEventListener("change", applyFilters);
  });

  document.getElementById("moreFiltersBtn").addEventListener("click", toggleAdvancedFilters);
  document.getElementById("toggleFiltersBtn").addEventListener("click", toggleFilterAccordion);

  document.getElementById("dataTabStrip").addEventListener("click", onDataTabClick);
  document.getElementById("networkRows").addEventListener("click", onRowClick);
  document.getElementById("eventRows").addEventListener("click", onRowClick);

  document.getElementById("tableScrollWrap").addEventListener("scroll", onTableScroll);
  document.getElementById("loadMoreBtn").addEventListener("click", () => {
    state.visibleCount += PAGE_CHUNK;
    renderRows();
  });

  document.getElementById("copyActions").addEventListener("click", async (event) => {
    const btn = event.target.closest("button[data-copy]");
    if (!btn || !state.selected) return;
    await handleCopy(btn.dataset.copy, state.selected);
  });

  document.getElementById("detailTabs").addEventListener("click", (event) => {
    const tab = event.target.closest("button[data-detail-tab]");
    if (!tab) return;
    state.activeDetailTab = tab.dataset.detailTab;
    renderDetails();
  });

  document.addEventListener("keydown", handleKeyboard);

  const savedOpen = localStorage.getItem(FILTERS_OPEN_KEY) === "true";
  setFilterAccordionOpen(savedOpen);
}

// Ctrl/Cmd+R refresh, +F search, +E export; arrows move the selection; Escape closes details.
function handleKeyboard(event) {
  const target = event.target;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
    const key = event.key.toLowerCase();
    if (key === "r") {
      event.preventDefault();
      refreshAll();
      return;
    }
    if (key === "f") {
      event.preventDefault();
      document.getElementById("searchInput").focus();
      return;
    }
    if (key === "e") {
      event.preventDefault();
      exportLogs();
      return;
    }
  }

  const editing =
    target instanceof HTMLElement &&
    (target.matches("input, select, textarea") || target.isContentEditable);
  if (editing) return;

  if (event.key === "Escape" && state.selected) {
    state.selected = null;
    state.selectedIndex = -1;
    renderRows();
    hideDetailsIfNeeded();
    return;
  }

  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
  if (target instanceof Element && target.closest("#detailsPanel")) return;
  if (!state.filtered.length) return;
  event.preventDefault();

  const step = event.key === "ArrowDown" ? 1 : -1;
  const next =
    state.selectedIndex < 0
      ? 0
      : Math.max(0, Math.min(state.filtered.length - 1, state.selectedIndex + step));
  if (next >= state.visibleCount) state.visibleCount = next + 1;
  selectRow(next);
  document.querySelector(`tr[data-index="${next}"]`)?.scrollIntoView({ block: "nearest" });
}

async function refreshAll() {
  await Promise.all([loadCaptureStatus(), loadData()]);
  applyFilters();
}

async function loadCaptureStatus() {
  try {
    const status = await chrome.runtime.sendMessage({ action: "getStatus" });
    document.getElementById("captureStatus").classList.toggle("active", Boolean(status?.isCapturing));

    const detached = status?.lastDetachInfo;
    const detachText = detached
      ? ` | Last detach: tab ${detached.tabId}, ${detached.reason}`
      : "";

    const consoleStatus = status?.consoleCaptureEnabled ? "on" : "off";
    const consoleLastAt = status?.consoleLastEventAt
      ? new Date(status.consoleLastEventAt).toLocaleTimeString()
      : "-";
    const consoleSource = status?.consoleLastSource || "-";
    const consoleDropped = Number(status?.consoleDroppedCount || 0);
    const consoleText = ` | Console: ${consoleStatus}, last ${consoleLastAt} (${consoleSource}), dropped ${consoleDropped}`;

    document.getElementById("sessionMeta").textContent = `Session: ${
      status?.currentSessionId || "-"
    }${detachText}${consoleText}`;
  } catch (_error) {
    // no-op
  }
}

async function loadData() {
  const response = await chrome.runtime.sendMessage({
    action: "getViewerData",
    limit: 20000,
    page: 1,
    pageSize: 20000,
    includePendingQueue: true,
  });

  if (!response?.success) {
    throw new Error(response?.error || "Failed to load viewer data");
  }

  state.data.network = Array.isArray(response.network) ? response.network : [];
  state.data.console = Array.isArray(response.console) ? response.console : [];
  state.data.websocket = Array.isArray(response.websocket) ? response.websocket : [];
  state.data.exceptions = Array.isArray(response.exceptions) ? response.exceptions : [];
  state.data.sessions = Array.isArray(response.sessions) ? response.sessions : [];
}

function onDataTabClick(event) {
  const tab = event.target.closest("button[data-tab]");
  if (!tab) return;

  const selectedTab = tab.dataset.tab;
  if (selectedTab === state.activeTab) return;

  state.activeTab = selectedTab;
  state.visibleCount = PAGE_CHUNK;
  state.selected = null;
  state.selectedIndex = -1;

  document.querySelectorAll("#dataTabStrip .tab-btn").forEach((button) => {
    button.classList.toggle("active", button.dataset.tab === selectedTab);
  });

  applyFilters();
}

function getActiveList() {
  switch (state.activeTab) {
    case "network":
      return state.data.network;
    case "console":
      return state.data.console;
    case "websocket":
      return state.data.websocket;
    case "exceptions":
      return state.data.exceptions;
    default:
      return [];
  }
}

function applyFilters() {
  const filter = readFilters();
  const source = getActiveList();

  state.filtered = source
    .filter((record) => matchesFilter(record, filter))
    .sort((a, b) => (b.tsWall || b.startTs || 0) - (a.tsWall || a.startTs || 0));

  state.visibleCount = state.filtered.length > 0
    ? Math.max(PAGE_CHUNK, Math.min(state.visibleCount, state.filtered.length))
    : PAGE_CHUNK;

  updateStatsLine(source.length);
  updateFilterSummary(filter);
  renderRows();
  hideDetailsIfNeeded();
}

function toggleFilterAccordion() {
  const panel = document.getElementById("filterAccordion");
  const nextOpen = panel.classList.contains("hidden");
  setFilterAccordionOpen(nextOpen);
}

function setFilterAccordionOpen(isOpen) {
  const panel = document.getElementById("filterAccordion");
  const btn = document.getElementById("toggleFiltersBtn");
  panel.classList.toggle("hidden", !isOpen);
  btn.setAttribute("aria-expanded", String(isOpen));
  localStorage.setItem(FILTERS_OPEN_KEY, isOpen ? "true" : "false");
}

function updateFilterSummary(filter) {
  const active = [];
  if (filter.type) active.push(`type:${filter.type}`);
  if (filter.method) active.push(`method:${filter.method}`);
  if (filter.status) active.push(`status:${filter.status}`);
  if (filter.domainRule) active.push(`domain:${filter.domainRule}`);
  if (filter.startTs || filter.endTs) active.push("time");
  const search = document.getElementById("searchInput").value.trim();
  if (search) active.push("search");

  document.getElementById("filterSummary").textContent = active.length
    ? `${active.length} active (${active.join(", ")})`
    : "No filters";
}

function toggleAdvancedFilters() {
  const panel = document.getElementById("advancedFilters");
  const button = document.getElementById("moreFiltersBtn");
  const nextHidden = !panel.classList.contains("hidden");
  panel.classList.toggle("hidden", nextHidden);
  button.setAttribute("aria-expanded", String(!nextHidden));
}

function readFilters() {
  const preset = document.getElementById("timePresetFilter").value;
  const startInput = document.getElementById("startTimeFilter").value;
  const endInput = document.getElementById("endTimeFilter").value;

  const customRange = preset === "custom";
  document.getElementById("startTimeFilter").disabled = !customRange;
  document.getElementById("endTimeFilter").disabled = !customRange;

  let startTs = startInput ? Date.parse(startInput) : null;
  let endTs = endInput ? Date.parse(endInput) : null;
  if (isNaN(startTs)) startTs = null;
  if (isNaN(endTs)) endTs = null;

  if (preset !== "all" && preset !== "custom") {
    const map = {
      "5m": 5 * 60 * 1000,
      "15m": 15 * 60 * 1000,
      "1h": 60 * 60 * 1000,
      "24h": 24 * 60 * 60 * 1000,
    };
    if (map[preset]) {
      endTs = Date.now();
      startTs = endTs - map[preset];
    }
  }

  return {
    search: document.getElementById("searchInput").value.trim().toLowerCase(),
    type: document.getElementById("typeFilter").value,
    method: document.getElementById("methodFilter").value,
    status: document.getElementById("statusFilter").value,
    domainRule: normalizeDomainRule(document.getElementById("domainFilter").value),
    startTs,
    endTs,
  };
}

function matchesFilter(record, filter) {
  const recordType = String(record.type || inferType(record));
  if (filter.type && recordType !== filter.type) return false;

  if (state.activeTab === "network") {
    if (filter.method && String(record.method || "").toUpperCase() !== filter.method) return false;
    if (filter.status && String(record.statusCategory || "pending") !== filter.status) return false;
    if (filter.domainRule) {
      const host = String(record.domain || "").toLowerCase();
      if (!hostMatchesRule(host, filter.domainRule)) return false;
    }
  }

  if (filter.startTs || filter.endTs) {
    const ts = Number(record.tsWall || record.startTs || 0);
    if (filter.startTs && ts < filter.startTs) return false;
    if (filter.endTs && ts > filter.endTs) return false;
  }

  if (filter.search) {
    const text = buildSearchText(record);
    if (!text.includes(filter.search)) return false;
  }

  return true;
}

function inferType(record) {
  if (record.method || record.transactionId) return "network";
  if (record.level) return "console";
  if (record.kind && String(record.kind).includes("websocket")) return "websocket";
  return "exception";
}

function buildSearchText(record) {
  return String(
    record.searchText ||
      [
        record.url,
        record.domain,
        record.method,
        record.status,
        record.statusText,
        record.message,
        record.sourceUrl,
        record.file,
        record.stackTrace,
        record.requestBody?.value,
        record.responseBody?.value,
        record.payload?.value,
      ]
        .filter(Boolean)
        .join(" ")
  ).toLowerCase();
}

function normalizeDomainRule(rawRule) {
  const text = String(rawRule || "").trim().toLowerCase();
  if (!text) return "";

  let candidate = text;
  if (!candidate.startsWith("http://") && !candidate.startsWith("https://")) {
    candidate = `https://${candidate}`;
  }

  try {
    const parsed = new URL(candidate);
    return parsed.hostname.replace(/^\*\./, "").replace(/:\d+$/, "").trim();
  } catch (_error) {
    return text
      .replace(/^\*\./, "")
      .replace(/^https?:\/\//, "")
      .split("/")[0]
      .replace(/:\d+$/, "")
      .trim();
  }
}

function hostMatchesRule(host, rule) {
  if (!rule) return true;
  return host === rule || host.endsWith(`.${rule}`);
}

function updateStatsLine(total) {
  document.getElementById("statsLine").textContent = `Tab: ${state.activeTab} | Total: ${total} | Showing: ${state.filtered.length}`;
}

function onTableScroll() {
  const wrap = document.getElementById("tableScrollWrap");
  const threshold = wrap.scrollHeight - wrap.clientHeight - 140;
  if (wrap.scrollTop >= threshold && state.visibleCount < state.filtered.length) {
    state.visibleCount += PAGE_CHUNK;
    renderRows();
  }
}

function renderRows() {
  const networkTable = document.getElementById("networkTable");
  const eventTable = document.getElementById("eventTable");
  const emptyState = document.getElementById("emptyState");
  const loadMoreWrap = document.getElementById("loadMoreWrap");

  if (!state.filtered.length) {
    emptyState.classList.remove("hidden");
    networkTable.classList.add("hidden");
    eventTable.classList.add("hidden");
    loadMoreWrap.classList.add("hidden");
    return;
  }

  emptyState.classList.add("hidden");

  if (state.activeTab === "network") {
    networkTable.classList.remove("hidden");
    eventTable.classList.add("hidden");
    renderNetworkRows();
  } else {
    networkTable.classList.add("hidden");
    eventTable.classList.remove("hidden");
    renderEventRows();
  }

  loadMoreWrap.classList.toggle("hidden", state.visibleCount >= state.filtered.length);
}

function renderNetworkRows() {
  const visible = state.filtered.slice(0, state.visibleCount);
  document.getElementById("networkRows").innerHTML = visible
    .map((item, index) => {
      const statusClass = statusClassName(item.statusCategory);
      const duration = item.durationMs == null ? "-" : `${item.durationMs} ms`;
      const size = formatBytes(item.totalSize || item.transferSize || 0);
      const selected = index === state.selectedIndex ? "selected" : "";

      return `
        <tr class="${selected}" data-index="${index}">
          <td><span class="method-pill">${escapeHtml(item.method || "-")}</span></td>
          <td><span class="status-pill ${statusClass}">${escapeHtml(
        formatStatus(item.status, item.statusText)
      )}</span></td>
          <td class="url-cell"><a class="url-link" href="${escapeAttr(
            item.url || ""
          )}" target="_blank">${escapeHtml(item.url || "")}</a></td>
          <td>${escapeHtml(item.domain || "-")}</td>
          <td>${escapeHtml(item.mimeType || "-")}</td>
          <td>${escapeHtml(duration)}</td>
          <td>${escapeHtml(size)}</td>
          <td>${escapeHtml(item.startTimeFormatted || formatClock(item.startTs))}</td>
        </tr>
      `;
    })
    .join("");
}

function renderEventRows() {
  const visible = state.filtered.slice(0, state.visibleCount);
  document.getElementById("eventRows").innerHTML = visible
    .map((item, index) => {
      const selected = index === state.selectedIndex ? "selected" : "";

      if (state.activeTab === "console") {
        return `
          <tr class="${selected}" data-index="${index}">
            <td>Console</td>
            <td>${escapeHtml(item.level || "log")}</td>
            <td>${escapeHtml(formatConsoleArgs(item.args || []))}</td>
            <td>${escapeHtml(item.sourceUrl || "-")}</td>
            <td>${escapeHtml(formatClock(item.tsWall))}</td>
          </tr>
        `;
      }

      if (state.activeTab === "websocket") {
        return `
          <tr class="${selected}" data-index="${index}">
            <td>${escapeHtml(item.kind || "websocket")}</td>
            <td>${escapeHtml(item.direction || "-")}</td>
            <td>${escapeHtml(item.payload?.value || item.url || "-")}</td>
            <td>${escapeHtml(item.requestId || "-")}</td>
            <td>${escapeHtml(formatClock(item.tsWall))}</td>
          </tr>
        `;
      }

      return `
        <tr class="${selected}" data-index="${index}">
          <td>Exception</td>
          <td>${escapeHtml(item.file || "-")}</td>
          <td>${escapeHtml(item.message || "Runtime exception")}</td>
          <td>${escapeHtml(item.captureSource || "-")}</td>
          <td>${escapeHtml(formatClock(item.tsWall))}</td>
        </tr>
      `;
    })
    .join("");
}

function onRowClick(event) {
  const row = event.target.closest("tr[data-index]");
  if (!row) return;

  selectRow(Number(row.dataset.index));
}

function selectRow(index) {
  const record = state.filtered[index];
  if (!record) return;

  state.selected = record;
  state.selectedIndex = index;
  state.activeDetailTab = state.activeTab === "network" ? "request" : "overview";

  renderRows();
  renderDetails();
}

function renderDetails() {
  if (!state.selected) return;

  const panel = document.getElementById("detailsPanel");
  panel.classList.remove("hidden");

  document.getElementById("detailTitle").textContent = detailTitle(state.selected);
  document.getElementById("detailMeta").textContent = `Time: ${formatDateTime(
    state.selected.tsWall || state.selected.startTs
  )} | Tab: ${state.selected.tabId || "-"}`;

  renderDetailTabs();
  renderDetailContent();

  const showCopy = state.activeTab === "network";
  document.getElementById("copyActions").classList.toggle("hidden", !showCopy);
}

function renderDetailTabs() {
  const tabs = state.activeTab === "network" ? ["request", "response", "timing", "size", "raw"] : ["overview", "raw"];

  document.getElementById("detailTabs").innerHTML = tabs
    .map(
      (tab) =>
        `<button class="detail-tab ${tab === state.activeDetailTab ? "active" : ""}" data-detail-tab="${tab}">${tab}</button>`
    )
    .join("");
}

function renderDetailContent() {
  const record = state.selected;
  const tab = state.activeDetailTab;
  const node = document.getElementById("detailContent");

  if (state.activeTab !== "network") {
    if (tab === "raw") {
      node.innerHTML = `<pre class="code">${escapeHtml(JSON.stringify(record, null, 2))}</pre>`;
      return;
    }

    node.innerHTML = renderEventOverview(record);
    return;
  }

  if (tab === "request") {
    node.innerHTML = `
      ${renderKvTable([
        ["Method", record.method || "-"],
        ["URL", linkHtml(record.url)],
        ["Domain", record.domain || "-"],
        ["Path", record.path || "-"],
        ["Query", formatJsonInline(record.queryParams || {})],
        ["Initiator", formatJsonInline(record.initiator)],
      ])}
      <h3>Headers</h3>
      ${renderHeaders(record.requestHeaders)}
      <h3>Cookies</h3>
      ${renderCookieList(record.requestCookies)}
      <h3>Body</h3>
      ${renderBody(record.requestBody)}
    `;
    return;
  }

  if (tab === "response") {
    node.innerHTML = `
      ${renderKvTable([
        ["Status", formatStatus(record.status, record.statusText)],
        ["MIME Type", record.mimeType || "-"],
        ["Protocol", record.protocol || "-"],
        ["Remote IP", record.remoteIp || "-"],
        ["Connection Reused", String(record.connectionReused ?? "-")],
      ])}
      <h3>Headers</h3>
      ${renderHeaders(record.responseHeaders)}
      <h3>Cookies</h3>
      ${renderCookieList(record.responseCookies)}
      <h3>Body</h3>
      ${renderBody(record.responseBody)}
    `;
    return;
  }

  if (tab === "timing") {
    node.innerHTML = renderKvTable([
      ["Start", formatDateTime(record.requestTimestamp)],
      ["Response", formatDateTime(record.responseTimestamp)],
      ["End", formatDateTime(record.endTimestamp)],
      ["Duration", record.durationMs == null ? "-" : `${record.durationMs} ms`],
      ["DNS", formatOptionalMs(record.timing?.dnsMs)],
      ["TCP", formatOptionalMs(record.timing?.tcpMs)],
      ["SSL", formatOptionalMs(record.timing?.sslMs)],
      ["TTFB", formatOptionalMs(record.timing?.ttfbMs)],
      ["Download", formatOptionalMs(record.timing?.downloadMs)],
    ]);
    return;
  }

  if (tab === "size") {
    node.innerHTML = renderKvTable([
      ["Request", formatBytes(record.requestSize || 0)],
      ["Response", formatBytes(record.responseSize || 0)],
      ["Transfer", formatBytes(record.transferSize || 0)],
      ["Total", formatBytes(record.totalSize || 0)],
    ]);
    return;
  }

  node.innerHTML = `<pre class="code">${escapeHtml(JSON.stringify(record, null, 2))}</pre>`;
}

function renderEventOverview(record) {
  if (state.activeTab === "console") {
    return `
      ${renderKvTable([
        ["Level", record.level || "-"],
        ["Source", record.sourceUrl || "-"],
        ["Capture", record.captureSource || "-"],
      ])}
      <h3>Arguments</h3>
      <pre class="code">${escapeHtml(JSON.stringify(record.args || [], null, 2))}</pre>
      <h3>Stack</h3>
      <pre class="code">${escapeHtml(record.stackTrace || "-")}</pre>
    `;
  }

  if (state.activeTab === "websocket") {
    return `
      ${renderKvTable([
        ["Kind", record.kind || "-"],
        ["Direction", record.direction || "-"],
        ["Request ID", record.requestId || "-"],
        ["Opcode", `${record.opcode ?? "-"} ${record.metadata?.opcodeName ? `(${record.metadata.opcodeName})` : ""}`],
      ])}
      <h3>Payload</h3>
      ${renderBody(record.payload)}
    `;
  }

  return `
    ${renderKvTable([
      ["Message", record.message || "-"],
      ["File", record.file || "-"],
      ["Line", record.line ?? "-"],
      ["Column", record.column ?? "-"],
      ["Capture", record.captureSource || "-"],
    ])}
    <h3>Stack</h3>
    <pre class="code">${escapeHtml(record.stackTrace || "-")}</pre>
  `;
}

function renderKvTable(rows) {
  const content = rows.map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${v || "-"}</td></tr>`).join("");
  return `<table class="kv">${content}</table>`;
}

function renderHeaders(headers) {
  const entries = Object.entries(headers || {});
  if (!entries.length) return "<div class='subtle'>No headers.</div>";

  return `<table class="kv">${entries
    .map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(String(v))}</td></tr>`)
    .join("")}</table>`;
}

function renderCookieList(cookies) {
  const list = Array.isArray(cookies) ? cookies : [];
  if (!list.length) return "<div class='subtle'>No cookies.</div>";
  return `<table class="kv">${list
    .map((cookie) => `<tr><td>${escapeHtml(cookie.name || "-")}</td><td>${escapeHtml(cookie.value || "")}</td></tr>`)
    .join("")}</table>`;
}

function renderBody(body) {
  if (!body) return "<div class='subtle'>No body.</div>";

  if (body.state && body.state !== "pending" && body.value == null) {
    return `<div class="subtle">Body ${escapeHtml(body.state)}${
      body.reason ? `: ${escapeHtml(body.reason)}` : ""
    }</div>`;
  }

  const text = body.value == null ? "" : String(body.value);
  const truncatedWarning = body.truncated ? `<div class="truncated">Body truncated at capture limit.</div>` : "";

  const encoder = new TextEncoder();
  const byteLength = encoder.encode(text).length;
  const prettyJson = byteLength <= MAX_PRETTY_JSON_BYTES ? tryPrettyJson(text) : null;
  if (prettyJson) {
    return `
      ${truncatedWarning}
      <details open>
        <summary>Pretty JSON</summary>
        <pre class="code">${escapeHtml(prettyJson)}</pre>
      </details>
      <details>
        <summary>Raw</summary>
        <pre class="code">${escapeHtml(text)}</pre>
      </details>
    `;
  }

  return `${truncatedWarning}<pre class="code">${escapeHtml(text || "")}</pre>`;
}

async function handleCopy(type, record) {
  let payload = "";

  if (type === "url") {
    payload = record.url || "";
  } else if (type === "request") {
    payload = JSON.stringify(
      {
        method: record.method,
        url: record.url,
        headers: record.requestHeaders,
        body: record.requestBody,
      },
      null,
      2
    );
  } else if (type === "response") {
    payload = JSON.stringify(
      {
        status: record.status,
        statusText: record.statusText,
        headers: record.responseHeaders,
        body: record.responseBody,
      },
      null,
      2
    );
  } else if (type === "curl") {
    payload = buildCurl(record);
  } else if (type === "fetch") {
    payload = buildFetch(record);
  } else {
    payload = JSON.stringify(record, null, 2);
  }

  try {
    await navigator.clipboard.writeText(payload);
    showToast(`Copied ${type === "full" ? "log" : type}`);
  } catch (_error) {
    showToast("Copy failed", true);
  }
}

function showToast(message, isError = false) {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.style.background = isError ? "#b42318" : "#111827";
  toast.classList.remove("hidden");

  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    toast.classList.add("hidden");
  }, 1800);
}

// Mirrors Chrome DevTools "Copy as cURL (bash)": raw body via --data-raw, original headers kept.
function buildCurl(record) {
  const escapeString = (value) => {
    const str = String(value);
    if (!/[\0-\x1F\x7F-\x9F!]|'/.test(str)) return `'${str}'`;
    // ANSI-C quoting keeps CRLF multipart boundaries and quotes intact.
    return `$'${str
      .replace(/\\/g, "\\\\")
      .replace(/'/g, "\\'")
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/[\0-\x1F\x7F-\x9F!]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)}'`;
  };
  const toText = (value) =>
    value == null ? "" : typeof value === "string" ? value : JSON.stringify(value);
  const ignoredHeaders = new Set(["accept-encoding", "host", "method", "path", "scheme", "version", "authority", "protocol"]);
  const command = [escapeString(record.url || "").replace(/[[{}\]]/g, "\\$&")];
  const rawBody = record.requestBody && typeof record.requestBody === "object" && "value" in record.requestBody
    ? record.requestBody.value
    : record.requestBody;
  const body = rawBody == null ? null : toText(rawBody);
  if (body) ignoredHeaders.add("content-length");
  const inferredMethod = body ? "POST" : "GET";
  const method = record.method || "GET";
  if (method !== inferredMethod) command.push(`-X ${escapeString(method)}`);
  const headers = record.requestHeaders && typeof record.requestHeaders === "object" ? record.requestHeaders : {};
  const entries = Array.isArray(headers) ? headers.map((header) => [header.name, header.value]) : Object.entries(headers);
  entries.forEach(([rawName, rawValue]) => {
    const name = String(rawName).replace(/^:/, "");
    const value = toText(rawValue);
    if (ignoredHeaders.has(name.toLowerCase())) return;
    if (name.toLowerCase() === "cookie" && value.includes("=")) command.push(`-b ${escapeString(value)}`);
    // cURL drops a header given with an empty value; "name;" sends it empty.
    else command.push(`-H ${escapeString(value.trim() ? `${name}: ${value}` : `${name};`)}`);
  });
  if (body) command.push(`--data-raw ${escapeString(body)}`);
  return `curl ${command.join(command.length >= 3 ? " \\\n  " : " ")}`;
}

function buildFetch(record) {
  const method = record.method || "GET";
  const headers = record.requestHeaders || {};
  const body = record.requestBody?.value;

  const init = { method, headers };
  if (body != null && body !== "") init.body = String(body);

  return `fetch(${JSON.stringify(record.url || "")}, ${JSON.stringify(init, null, 2)});`;
}

function hideDetailsIfNeeded() {
  if (!state.selected) {
    document.getElementById("detailsPanel").classList.add("hidden");
    return;
  }

  if (!state.filtered.includes(state.selected)) {
    state.selected = null;
    state.selectedIndex = -1;
    document.getElementById("detailsPanel").classList.add("hidden");
  }
}

async function exportLogs() {
  const response = await chrome.runtime.sendMessage({ action: "exportLogs" });
  if (!response?.success) {
    alert(response?.error || "Failed to export logs");
  }
}

async function clearLogs() {
  if (!confirm("Clear all captured data?")) return;

  const response = await chrome.runtime.sendMessage({ action: "clearLogs" });
  if (!response?.success) {
    alert(response?.error || "Failed to clear logs");
    return;
  }

  await refreshAll();
}

function detailTitle(record) {
  if (state.activeTab === "network") return `${record.method || "-"} ${record.status || ""}`.trim();
  if (state.activeTab === "console") return `Console ${record.level || "log"}`;
  if (state.activeTab === "websocket") return `WebSocket ${record.direction || record.kind || "event"}`;
  return "Exception";
}

function formatConsoleArgs(args) {
  return args
    .map((arg) => {
      if (arg == null) return "";
      if (typeof arg === "string") return arg;
      if (arg.value != null) {
        return typeof arg.value === "object" ? JSON.stringify(arg.value) : String(arg.value);
      }
      if (arg.description != null) return String(arg.description);
      return JSON.stringify(arg);
    })
    .filter(Boolean)
    .join(" ");
}

function formatStatus(status, statusText) {
  if (status == null) return "pending";
  return statusText ? `${status} ${statusText}` : String(status);
}

function statusClassName(category) {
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

function formatBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatClock(ts) {
  if (!ts) return "-";
  return new Date(ts).toLocaleTimeString();
}

function formatDateTime(ts) {
  if (!ts) return "-";
  return new Date(ts).toLocaleString();
}

function formatOptionalMs(value) {
  return value == null ? "-" : `${value} ms`;
}

function tryPrettyJson(text) {
  if (!text) return null;
  const trimmed = text.trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return null;

  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch (_error) {
    return null;
  }
}

function linkHtml(url) {
  if (!url) return "-";
  return `<a class="url-link" href="${escapeAttr(url)}" target="_blank">${escapeHtml(url)}</a>`;
}

function formatJsonInline(value) {
  if (value == null) return "-";
  if (typeof value === "string") return escapeHtml(value);
  return `<code>${escapeHtml(JSON.stringify(value))}</code>`;
}

function escapeHtml(text) {
  if (text == null) return "";
  const div = document.createElement("div");
  div.textContent = String(text);
  return div.innerHTML;
}

function escapeAttr(text) {
  return escapeHtml(text).replace(/"/g, "&quot;");
}

function debounce(fn, wait) {
  let timer = null;
  return (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}
