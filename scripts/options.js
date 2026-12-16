// options.js - Options page controller (normalized config units)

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

document.addEventListener("DOMContentLoaded", () => {
  loadSettings();
  setupEventListeners();
});

function setupEventListeners() {
  document.getElementById("saveBtn").addEventListener("click", saveSettings);
  document.getElementById("resetBtn").addEventListener("click", resetSettings);
  document.getElementById("importBtn").addEventListener("click", importSettings);
  document.getElementById("exportBtn").addEventListener("click", exportSettings);
}

function normalizeConfig(config) {
  const bodyBytes =
    typeof config.maxBodySizeBytes === "number"
      ? config.maxBodySizeBytes
      : typeof config.maxBodySize === "number"
      ? config.maxBodySize > 1024
        ? config.maxBodySize
        : config.maxBodySize * 1024
      : DEFAULT_CONFIG.maxBodySizeBytes;

  const exportFormat = String(config.exportFormat || DEFAULT_CONFIG.exportFormat).toLowerCase();

  // Keep in sync with background.js normalizeConfig(): configs saved before
  // redactionVersion 1 had redaction forced off, so they fall back to defaults.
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
    maxBodySizeBytes: Math.max(1024, Math.min(10 * 1024 * 1024, bodyBytes)),
  };
}

async function loadSettings() {
  try {
    const result = await chrome.storage.local.get("config");
    const config = normalizeConfig(result.config || {});

    document.getElementById("maxLogs").value = config.maxLogs;
    document.getElementById("retentionHours").value = config.retentionHours;
    document.getElementById("maxBodySize").value = Math.round(
      config.maxBodySizeBytes / 1024
    );
    document.getElementById("batchDelay").value = config.batchDelay;

    document.getElementById("whitelistDomains").value = config.whitelistDomains.join("\n");
    document.getElementById("blacklistDomains").value = config.blacklistDomains.join("\n");
    document.getElementById("redactHeaders").value = config.redactHeaders.join("\n");
    document.getElementById("redactCookies").checked = config.redactCookies;
    document.getElementById("redactAuth").checked = config.redactAuth;
    document.getElementById("redactApiKeys").checked = config.redactApiKeys;
    document.getElementById("captureRequestBodies").checked = config.captureRequestBodies;
    document.getElementById("captureResponseBodies").checked = config.captureResponseBodies;
    document.getElementById("captureWebSockets").checked = config.captureWebSockets;
    document.getElementById("captureConsole").checked = config.captureConsole;
    document.getElementById("captureExceptions").checked = config.captureExceptions;
    document.getElementById("includeTimestamps").checked = config.includeTimestamps;
    document.getElementById("includeTabInfo").checked = config.includeTabInfo;
    document.getElementById("compressExports").checked = config.compressExports;
    document.getElementById("exportFormat").value = config.exportFormat;
  } catch (error) {
    showErrorMessage("Failed to load settings: " + error.message);
  }
}

async function saveSettings() {
  try {
    const maxBodySizeKb = parseInt(document.getElementById("maxBodySize").value, 10);

    const config = {
      maxLogs: parseInt(document.getElementById("maxLogs").value, 10),
      retentionHours: parseInt(document.getElementById("retentionHours").value, 10),
      maxBodySizeBytes: maxBodySizeKb * 1024,
      batchDelay: parseInt(document.getElementById("batchDelay").value, 10),
      whitelistDomains: parseAndValidateDomains("whitelistDomains"),
      blacklistDomains: parseAndValidateDomains("blacklistDomains"),
      redactHeaders: parseTextareaLines("redactHeaders"),
      redactCookies: document.getElementById("redactCookies").checked,
      redactionVersion: DEFAULT_CONFIG.redactionVersion,
      redactAuth: document.getElementById("redactAuth").checked,
      redactApiKeys: document.getElementById("redactApiKeys").checked,
      captureRequestBodies: document.getElementById("captureRequestBodies").checked,
      captureResponseBodies: document.getElementById("captureResponseBodies").checked,
      captureWebSockets: document.getElementById("captureWebSockets").checked,
      captureConsole: document.getElementById("captureConsole").checked,
      captureExceptions: document.getElementById("captureExceptions").checked,
      exportFormat: document.getElementById("exportFormat").value,
      includeTimestamps: document.getElementById("includeTimestamps").checked,
      includeTabInfo: document.getElementById("includeTabInfo").checked,
      compressExports: document.getElementById("compressExports").checked,
    };

    if (config.maxLogs < 100 || config.maxLogs > 50000) {
      throw new Error("Maximum log records must be between 100 and 50,000");
    }

    if (config.retentionHours < 1 || config.retentionHours > 168) {
      throw new Error("Log retention must be between 1 and 168 hours");
    }

    if (maxBodySizeKb < 1 || maxBodySizeKb > 10240) {
      throw new Error("Maximum body size must be between 1 and 10,240 KB");
    }

    if (config.batchDelay < 100 || config.batchDelay > 10000) {
      throw new Error("Batch delay must be between 100 and 10,000 ms");
    }

    await chrome.storage.local.set({ config: normalizeConfig(config) });
    showSuccessMessage("Settings saved successfully!");
  } catch (error) {
    showErrorMessage("Failed to save settings: " + error.message);
  }
}

async function resetSettings() {
  if (
    !confirm(
      "Are you sure you want to reset all settings to defaults? This cannot be undone."
    )
  ) {
    return;
  }

  try {
    await chrome.storage.local.set({ config: DEFAULT_CONFIG });
    await loadSettings();
    showSuccessMessage("Settings reset to defaults successfully!");
  } catch (error) {
    showErrorMessage("Failed to reset settings: " + error.message);
  }
}

function importSettings() {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".json";

  input.onchange = (event) => {
    const file = event.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const imported = JSON.parse(e.target.result);
        const fromExport = imported.config ? imported.config : imported;
        const normalized = normalizeConfig(fromExport);

        await chrome.storage.local.set({ config: normalized });
        await loadSettings();
        showSuccessMessage("Settings imported successfully!");
      } catch (error) {
        showErrorMessage("Failed to import settings: " + error.message);
      }
    };

    reader.readAsText(file);
  };

  input.click();
}

async function exportSettings() {
  try {
    const result = await chrome.storage.local.get("config");
    const config = normalizeConfig(result.config || {});

    const exportData = {
      extensionName: "Network & Console Capture",
      version: "2.0.0",
      exportedAt: new Date().toISOString(),
      config,
    };

    const blob = new Blob([JSON.stringify(exportData, null, 2)], {
      type: "application/json",
    });

    const reader = new FileReader();
    reader.onload = function () {
      chrome.downloads.download(
        {
          url: reader.result,
          filename: `network-console-capture-settings-${
            new Date().toISOString().split("T")[0]
          }.json`,
          saveAs: true,
        },
        () => {
          if (chrome.runtime.lastError) {
            showErrorMessage(
              "Failed to export settings: " + chrome.runtime.lastError.message
            );
          } else {
            showSuccessMessage("Settings exported successfully!");
          }
        }
      );
    };

    reader.readAsDataURL(blob);
  } catch (error) {
    showErrorMessage("Failed to export settings: " + error.message);
  }
}

function parseTextareaLines(elementId) {
  const text = document.getElementById(elementId).value;
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function isValidDomain(domain) {
  // Allow: example.com, *.example.com, sub.example.com
  return /^(\*\.)?([a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}$/.test(domain);
}

function parseAndValidateDomains(elementId) {
  const lines = parseTextareaLines(elementId);
  const invalid = lines.filter((d) => !isValidDomain(d));
  if (invalid.length > 0) {
    throw new Error(`Invalid domain format: ${invalid.join(", ")}`);
  }
  return lines;
}

function showSuccessMessage(message) {
  const successDiv = document.getElementById("successMessage");
  successDiv.textContent = message;
  successDiv.style.display = "block";

  hideErrorMessage();
  setTimeout(() => {
    successDiv.style.display = "none";
  }, 5000);
}

function showErrorMessage(message) {
  const errorDiv = document.getElementById("errorMessage");
  errorDiv.textContent = message;
  errorDiv.style.display = "block";

  hideSuccessMessage();
}

function hideSuccessMessage() {
  document.getElementById("successMessage").style.display = "none";
}

function hideErrorMessage() {
  document.getElementById("errorMessage").style.display = "none";
}
