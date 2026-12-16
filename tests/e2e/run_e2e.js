"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");
const { TestTargetServer } = require("./test_target_server");

// background.js caches config for 1500ms; tests must wait longer after chrome.storage writes
const CONFIG_CACHE_WAIT_MS = 1600;

const CHROME_EXECUTABLE =
  process.env.CHROME_EXECUTABLE ||
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const EXTENSION_PATH = path.resolve(__dirname, "..", "..");
const EXTENSION_ID_OVERRIDE = process.env.EXTENSION_ID || "";

function logStep(label) {
  process.stdout.write(`\n[STEP] ${label}\n`);
}

async function waitFor(predicate, { timeoutMs = 20000, intervalMs = 250, message = "Condition timed out" } = {}) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const result = await predicate();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(message);
}

async function sendRuntimeMessage(extensionPage, payload) {
  return extensionPage.evaluate(
    (message) =>
      new Promise((resolve, reject) => {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve(response);
        });
      }),
    payload
  );
}

function getHeaderValue(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const target = String(name || "").toLowerCase();
  const match = Object.entries(headers).find(([key]) => key.toLowerCase() === target);
  return match ? String(match[1]) : "";
}

function recordByRoute(records, route, method = "") {
  const upperMethod = String(method || "").toUpperCase();
  return records.find((item) => {
    if (!item || typeof item !== "object") return false;
    if (!String(item.url || "").includes(route)) return false;
    if (!upperMethod) return true;
    return String(item.method || "").toUpperCase() === upperMethod;
  });
}

function assertTruthy(value, message) {
  assert.ok(value, message);
}

async function discoverExtensionId(context) {
  const directWorker = context.serviceWorkers()[0];
  if (directWorker) {
    return new URL(directWorker.url()).host;
  }

  try {
    const worker = await context.waitForEvent("serviceworker", { timeout: 5000 });
    if (worker) {
      return new URL(worker.url()).host;
    }
  } catch (_error) {
    // continue with other discovery paths
  }

  const probePage = await context.newPage();
  const cdp = await context.newCDPSession(probePage);
  try {
    const fromTargets = await waitFor(
      async () => {
        const result = await cdp.send("Target.getTargets");
        const targetInfos = Array.isArray(result?.targetInfos) ? result.targetInfos : [];
        for (const info of targetInfos) {
          const url = String(info?.url || "");
          const match = url.match(/^chrome-extension:\/\/([a-p]{32})\//);
          if (match?.[1]) {
            return match[1];
          }
        }
        return "";
      },
      {
        timeoutMs: 10000,
        intervalMs: 300,
        message: "No chrome-extension targets found",
      }
    );
    if (fromTargets) {
      await probePage.close();
      return fromTargets;
    }
  } catch (_error) {
    // continue with chrome://extensions fallback
  }
  await probePage.close();

  const page = await context.newPage();
  await page.goto("chrome://extensions/", { waitUntil: "domcontentloaded" });

  const extensionId = await waitFor(
    async () => {
      return page.evaluate(() => {
        const collectAll = (root, output = []) => {
          if (!root) return output;

          const nodes = root.querySelectorAll ? root.querySelectorAll("*") : [];
          for (const node of nodes) {
            output.push(node);
            if (node.shadowRoot) {
              collectAll(node.shadowRoot, output);
            }
          }
          return output;
        };

        const allNodes = collectAll(document, []);
        const extensionItems = allNodes.filter(
          (node) => node.tagName && node.tagName.toLowerCase() === "extensions-item"
        );

        const candidates = [];
        for (const item of extensionItems) {
          const root = item.shadowRoot;
          const name = String(root?.querySelector("#name")?.textContent || "").trim();
          const idText = String(root?.querySelector("#extension-id")?.textContent || "").trim();
          const fullText = `${idText}\n${String(root?.textContent || "")}\n${String(
            item.textContent || ""
          )}`;
          const textMatch = fullText.match(/[a-p]{32}/);
          const attrValues = Array.from(item.attributes || [])
            .map((attr) => String(attr.value || ""))
            .join(" ");
          const attrMatch = attrValues.match(/[a-p]{32}/);
          const attrId = String(item.getAttribute("id") || "").trim();
          const candidateId =
            textMatch?.[0] ||
            attrMatch?.[0] ||
            (/^[a-p]{32}$/.test(attrId) ? attrId : "");

          if (candidateId) {
            candidates.push({ name, id: candidateId });
          }
        }

        const named = candidates.find((item) =>
          /network\s*&\s*console\s*capture/i.test(item.name)
        );
        if (named) {
          return named.id;
        }

        if (candidates.length === 1) {
          return candidates[0].id;
        }

        const unpackedHeuristic = candidates.find(
          (item) => item.name && !/chrome|docs|web store|pdf|google/i.test(item.name)
        );
        if (unpackedHeuristic) {
          return unpackedHeuristic.id;
        }

        if (candidates[0]?.id) {
          return candidates[0].id;
        }

        const pageMatch = String(document.body?.innerText || "").match(/[a-p]{32}/);
        if (pageMatch) {
          return pageMatch[0];
          }

        return "";
      });
    },
    {
      timeoutMs: 20000,
      intervalMs: 400,
      message: "Failed to discover extension id from chrome://extensions",
    }
  );

  await page.close();
  return extensionId;
}

async function launchContext(profileDir) {
  const baseOptions = {
    headless: false,
    ignoreHTTPSErrors: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    viewport: { width: 1600, height: 1000 },
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
      "--no-first-run",
      "--no-default-browser-check",
    ],
  };

  const attempts = [
    {
      label: "playwright-chromium",
      options: {
        ...baseOptions,
        channel: "chromium",
      },
    },
    {
      label: "system-chrome",
      options: {
        ...baseOptions,
        executablePath: CHROME_EXECUTABLE,
      },
    },
  ];

  const errors = [];
  for (const attempt of attempts) {
    try {
      const ctx = await chromium.launchPersistentContext(profileDir, attempt.options);
      return ctx;
    } catch (error) {
      errors.push(`${attempt.label}: ${error?.message || error}`);
    }
  }

  throw new Error(`Unable to launch extension browser.\n${errors.join("\n")}`);
}

async function main() {
  const server = new TestTargetServer();
  let context = null;
  let profileDir = null;

  try {
    logStep("Starting local test target server");
    const endpoints = await server.start();

    profileDir = await fs.mkdtemp(path.join(os.tmpdir(), "ncc-e2e-profile-"));

    logStep("Launching Chrome with extension in isolated profile");
    context = await launchContext(profileDir);

    const extensionId = EXTENSION_ID_OVERRIDE || (await discoverExtensionId(context));
    assertTruthy(extensionId, "Extension id not found");

    const viewer = await context.newPage();
    await viewer.goto(`chrome-extension://${extensionId}/html/viewer.html`, {
      waitUntil: "domcontentloaded",
    });

    logStep("Resetting logs and capture config");
    await sendRuntimeMessage(viewer, { action: "clearLogs" });
    await viewer.evaluate(async () => {
      const result = await chrome.storage.local.get("config");
      const config = {
        ...(result.config || {}),
        maxBodySizeBytes: 50 * 1024,
        whitelistDomains: [],
        blacklistDomains: [],
        // Cookie checks below need raw values; redactionVersion marks this as a deliberate choice.
        redactCookies: false,
        redactionVersion: 1,
        captureRequestBodies: true,
        captureResponseBodies: true,
        captureWebSockets: true,
        captureConsole: true,
        captureExceptions: true,
        exportFormat: "json",
      };
      await chrome.storage.local.set({ config });
    });
    await new Promise((resolve) => setTimeout(resolve, CONFIG_CACHE_WAIT_MS));

    logStep("Starting capture");
    const start = await sendRuntimeMessage(viewer, { action: "startCapture" });
    assert.equal(start?.success, true, "startCapture failed");

    const target = await context.newPage();
    await target.goto(`${endpoints.httpBase}/app`, { waitUntil: "domcontentloaded" });

    logStep("Generating network/console/ws/exception scenarios");
    await target.evaluate((config) => window.__NCC_TEST__.runScenario(config), {
      httpBase: endpoints.httpBase,
      httpBaseAlt: endpoints.httpBaseAlt,
      httpsBase: endpoints.httpsBase,
      crossDomainUrl: `${endpoints.httpBaseAlt}/api/json?from=redirect`,
      wsUrl: endpoints.wsUrl,
      badUrl: endpoints.badUrl,
      largeRequestBytes: 70000,
    });

    await waitFor(
      async () => {
        const data = await sendRuntimeMessage(viewer, {
          action: "getViewerData",
          limit: 20000,
          page: 1,
          pageSize: 20000,
          includePendingQueue: true,
        });
        if (!data?.success) return false;
        const requiredRoutes = ["/api/get", "/api/options-only", "/api/post", "/api/redirect"];
        const capturedRoutes = requiredRoutes.every((route) =>
          data.network.some((n) => String(n.url || "").includes(route))
        );
        const hasConsole = data.console.some((c) =>
          Array.isArray(c.args) && c.args.some((a) => String(a?.value ?? a).includes("ncc-log-marker"))
        );
        const hasWebSocket = data.websocket.some((w) => w.kind === "websocket_created");
        const hasException = data.exceptions.length >= 1;
        return capturedRoutes && hasConsole && hasWebSocket && hasException;
      },
      { timeoutMs: 30000, message: "Expected captured events were not observed" }
    );

    logStep("Verifying data integrity and merged lifecycle");
    const allData = await sendRuntimeMessage(viewer, {
      action: "getViewerData",
      limit: 20000,
      page: 1,
      pageSize: 20000,
      includePendingQueue: true,
    });
    assert.equal(allData.success, true, "getViewerData failed");

    const network = allData.network || [];
    const consoleEvents = allData.console || [];
    const wsEvents = allData.websocket || [];
    const exceptions = allData.exceptions || [];

    const txIds = network.map((item) => item.transactionId).filter(Boolean);
    assert.equal(txIds.length, network.length, "Some network records missing transactionId");
    assert.equal(new Set(txIds).size, txIds.length, "Duplicate network transaction ids detected");

    const optionsRecord = recordByRoute(network, "/api/options-only", "OPTIONS");
    assertTruthy(optionsRecord, "OPTIONS request not captured");
    assert.equal(optionsRecord.status, 204, "OPTIONS status mismatch");

    const redirect301Record = recordByRoute(network, "/api/redirect", "GET");
    assertTruthy(redirect301Record, "301 redirect request not captured");
    assert.equal(redirect301Record.status, 301, "Redirect status should be 301");
    assert.equal(redirect301Record.statusCategory, "3xx", "Redirect status category mismatch");
    assert.match(
      String(redirect301Record.redirectTarget || ""),
      /127\.0\.0\.1/,
      "Redirect target not retained"
    );

    const postRecord = recordByRoute(network, "/api/post", "POST");
    assertTruthy(postRecord, "POST request not captured");
    assert.equal(postRecord.statusCategory, "2xx", "POST status category mismatch");
    assertTruthy(postRecord.requestTimestamp, "POST missing requestTimestamp");
    assertTruthy(postRecord.responseTimestamp, "POST missing responseTimestamp");
    if (postRecord.endTimestamp) {
      assert.ok(postRecord.durationMs >= 0, "POST duration should be non-negative");
    }
    assert.ok(postRecord.totalSize >= 0, "POST totalSize should be non-negative");
    assert.ok(postRecord.requestSize >= 0, "POST requestSize should be non-negative");
    assert.ok(postRecord.responseSize >= 0, "POST responseSize should be non-negative");
    assert.equal(postRecord.domain, "localhost", "POST domain mismatch");
    assert.equal(postRecord.path, "/api/post", "POST path mismatch");
    assert.equal(postRecord.queryParams.marker, undefined, "POST query parsing mismatch");
    assert.ok(postRecord.requestBody, "POST requestBody missing — body capture failed");
    assert.match(
      String(postRecord.requestBody?.value || ""),
      /ncc-post-json/,
      "POST request body marker missing"
    );
    assert.match(
      getHeaderValue(postRecord.requestHeaders, "x-ncc-test"),
      /post-flow/i,
      "POST header not captured"
    );

    const mergedLifecycleRecord = network.find(
      (item) =>
        item.requestTimestamp &&
        item.responseTimestamp &&
        item.endTimestamp &&
        typeof item.durationMs === "number"
    );
    assertTruthy(mergedLifecycleRecord, "No network transaction contains full request/response/loadingFinished lifecycle");

    const cookieRecord = recordByRoute(network, "/api/echo-cookie", "GET");
    assertTruthy(cookieRecord, "Cookie echo request not captured");
    assert.ok(Array.isArray(cookieRecord.requestCookies), "requestCookies should be an array");
    assert.ok(cookieRecord.requestCookies.length > 0, "Request cookies should be visible when cookie redaction is off");
    const cookieA = cookieRecord.requestCookies.find((c) => c.name === "ncc_cookie_a");
    assert.ok(cookieA, "Expected ncc_cookie_a cookie not found in requestCookies");
    assert.equal(cookieA.value, "alpha123", "ncc_cookie_a value mismatch");

    const largeResponseRecord = recordByRoute(network, "/api/large-response", "GET");
    assertTruthy(largeResponseRecord, "Large response request missing");
    assertTruthy(largeResponseRecord.responseBody, "Large response body metadata missing");
    const largeBodyState = String(largeResponseRecord.responseBody?.state || "");
    assert.ok(
      ["", "pending", "unavailable", "omitted"].includes(largeBodyState),
      `Unexpected large response body state: ${largeBodyState}`
    );
    if (largeBodyState === "") {
      assert.equal(Boolean(largeResponseRecord.responseBody?.truncated), true, "Large response was not truncated");
    }

    const failedRecord = network.find((item) => String(item.url || "").includes("/failure"));
    assertTruthy(failedRecord, "loadingFailed transaction missing");
    assert.ok(
      String(failedRecord.errorText || "").length > 0 ||
        String(failedRecord.statusCategory || "") === "pending" ||
        Boolean(failedRecord.endTimestamp),
      "loadingFailed transaction missing expected failure markers"
    );

    const levelSet = new Set(consoleEvents.map((item) => item.level));
    ["log", "info", "warn", "error", "debug", "trace"].forEach((level) => {
      assert.ok(levelSet.has(level), `Missing console level: ${level}`);
    });
    const consoleWithStack = consoleEvents.find((item) => String(item.stackTrace || "").length > 0);
    assertTruthy(consoleWithStack, "Console stack trace missing");
    assertTruthy(consoleWithStack.sourceUrl, "Console source URL missing");

    assert.ok(wsEvents.some((item) => item.kind === "websocket_created"), "WebSocket create event missing");
    assert.ok(
      wsEvents.some((item) => item.kind === "websocket_frame" && item.direction === "sent"),
      "WebSocket sent frame missing"
    );
    assert.ok(
      wsEvents.some((item) => item.kind === "websocket_frame" && item.direction === "received"),
      "WebSocket received frame missing"
    );

    assert.ok(
      exceptions.some((item) => String(item.message || "").includes("ncc-runtime-error-marker")),
      "Runtime exception marker missing"
    );
    assert.ok(
      exceptions.some((item) => String(item.message || "").includes("ncc-unhandled-rejection-marker")),
      "Unhandled rejection marker missing"
    );

    const statusWithConsoleDiagnostics = await sendRuntimeMessage(viewer, { action: "getStatus" });
    assert.equal(
      statusWithConsoleDiagnostics?.consoleCaptureEnabled,
      true,
      "consoleCaptureEnabled should be true"
    );
    assert.ok(
      Number(statusWithConsoleDiagnostics?.consoleLastEventAt || 0) > 0,
      "consoleLastEventAt should be populated"
    );
    assert.ok(
      ["cdp", "page_fallback"].includes(String(statusWithConsoleDiagnostics?.consoleLastSource || "")),
      "consoleLastSource should be cdp or page_fallback"
    );

    logStep("Verifying normalized filter/search behavior (server-side)");
    const optionsFilterData = await sendRuntimeMessage(viewer, {
      action: "getViewerData",
      limit: 20000,
      page: 1,
      pageSize: 20000,
      includePendingQueue: true,
      filter: {
        type: "network",
        method: "OPTIONS",
      },
    });
    assert.ok(optionsFilterData.network.length >= 1, "OPTIONS filter should return at least one row");
    assert.ok(
      optionsFilterData.network.every((item) => String(item.method).toUpperCase() === "OPTIONS"),
      "Method filter returned non-OPTIONS rows"
    );

    const domainFilterData = await sendRuntimeMessage(viewer, {
      action: "getViewerData",
      limit: 20000,
      page: 1,
      pageSize: 20000,
      includePendingQueue: true,
      filter: {
        type: "network",
        domain: `${endpoints.httpBase}/api/get`,
      },
    });
    assert.ok(domainFilterData.network.length >= 1, "Domain filter should return rows");
    assert.ok(
      domainFilterData.network.every((item) => item.domain === "localhost"),
      "Domain filter returned unexpected host"
    );

    const searchData = await sendRuntimeMessage(viewer, {
      action: "getViewerData",
      limit: 20000,
      page: 1,
      pageSize: 20000,
      includePendingQueue: true,
      filter: {
        search: "ncc-post-json",
      },
    });
    assert.ok(searchData.network.length >= 1, "Search should match request body marker");

    const noFilterData = await sendRuntimeMessage(viewer, {
      action: "getViewerData",
      limit: 20000,
      page: 1,
      pageSize: 20000,
      includePendingQueue: true,
      filter: {},
    });
    assert.ok(
      noFilterData.network.length > searchData.network.length,
      "Clearing search filter should return more records than filtered search"
    );

    logStep("Validating viewer behavior and details panel rendering");
    await viewer.bringToFront();
    await viewer.click("button[data-tab='network']");
    await viewer.click("#refreshBtn");
    await viewer.waitForFunction(() => document.querySelectorAll("#networkRows tr").length > 0, null, {
      timeout: 20000,
    });

    await viewer.click("#networkRows tr:first-child");
    await viewer.waitForSelector("#detailsPanel:not(.hidden)");
    const detailTabs = await viewer.$$eval("#detailTabs .detail-tab", (nodes) =>
      nodes.map((node) => node.textContent.trim().toLowerCase())
    );
    ["request", "response", "timing", "size", "raw"].forEach((tabName) => {
      assert.ok(detailTabs.includes(tabName), `Missing detail tab: ${tabName}`);
    });

    const filterAccordionInitiallyHidden = await viewer.$eval("#filterAccordion", (node) =>
      node.classList.contains("hidden")
    );
    assert.equal(filterAccordionInitiallyHidden, true, "Filters accordion should be collapsed by default");
    await viewer.click("#toggleFiltersBtn");
    const filterAccordionVisible = await viewer.$eval("#filterAccordion", (node) =>
      !node.classList.contains("hidden")
    );
    assert.equal(filterAccordionVisible, true, "Filters accordion should open on click");

    const moreFiltersInitiallyHidden = await viewer.$eval("#advancedFilters", (node) =>
      node.classList.contains("hidden")
    );
    assert.equal(moreFiltersInitiallyHidden, true, "More Filters should be collapsed by default");
    await viewer.click("#moreFiltersBtn");
    const moreFiltersVisible = await viewer.$eval("#advancedFilters", (node) =>
      !node.classList.contains("hidden")
    );
    assert.equal(moreFiltersVisible, true, "More Filters should open on click");

    const layoutSplitOk = await viewer.evaluate(() => {
      const layout = document.querySelector(".layout");
      const table = document.getElementById("tableScrollWrap");
      const details = document.getElementById("detailsPanel");
      if (!layout || !table || !details) return false;
      const layoutRect = layout.getBoundingClientRect();
      const tableRect = table.getBoundingClientRect();
      const detailsRect = details.getBoundingClientRect();
      const tableRatio = tableRect.width / Math.max(layoutRect.width, 1);
      const detailsRatio = detailsRect.width / Math.max(layoutRect.width, 1);
      return tableRatio > 0.58 && tableRatio < 0.75 && detailsRatio > 0.25 && detailsRatio < 0.42;
    });
    assert.equal(layoutSplitOk, true, "Desktop layout must use 2fr/1fr split");

    const copyToastResult = await viewer.evaluate(async () => {
      try {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async () => undefined,
          },
        });
      } catch (_error) {
        // no-op
      }
      document.querySelector("#copyActions button[data-copy='url']").click();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const text = document.getElementById("toast").textContent || "";
      return text;
    });
    assert.match(copyToastResult, /copied|copy failed/i, "Copy action toast missing");

    logStep("Verifying persistence across reload and cross-domain navigation");
    const countBeforeNav = network.length;
    await target.goto(`${endpoints.httpBaseAlt}/app`, { waitUntil: "domcontentloaded" });
    await target.evaluate(
      async (base) => {
        await fetch(`${base}/api/get?marker=after-nav-domain`);
      },
      endpoints.httpBaseAlt
    );
    await target.reload({ waitUntil: "domcontentloaded" });
    await target.evaluate(
      async (base) => {
        await fetch(`${base}/api/get?marker=after-reload`);
        console.warn("ncc-console-after-reload-marker");
      },
      endpoints.httpBaseAlt
    );

    await waitFor(
      async () => {
        const data = await sendRuntimeMessage(viewer, {
          action: "getViewerData",
          limit: 20000,
          page: 1,
          pageSize: 20000,
          includePendingQueue: true,
        });
        return data.network.length > countBeforeNav ? data : false;
      },
      { timeoutMs: 25000, message: "Counts did not increase after navigation/reload" }
    );

    const afterNavData = await sendRuntimeMessage(viewer, {
      action: "getViewerData",
      limit: 20000,
      page: 1,
      pageSize: 20000,
      includePendingQueue: true,
    });
    assert.ok(afterNavData.network.length > countBeforeNav, "Network logs not preserved across navigation");
    assert.ok(
      afterNavData.network.some((item) => String(item.domain) === "127.0.0.1"),
      "Cross-domain logs were not captured"
    );
    assertTruthy(
      recordByRoute(afterNavData.network, "/api/post", "POST"),
      "Earlier logs missing after navigation"
    );
    assert.ok(
      (afterNavData.console || []).some((item) =>
        String(item.searchText || "").includes("ncc-console-after-reload-marker")
      ),
      "Console logs should persist and continue after reload/navigation"
    );

    logStep("Validating dynamic config usage (maxBodySizeBytes)");
    await viewer.evaluate(async () => {
      const result = await chrome.storage.local.get("config");
      const config = {
        ...(result.config || {}),
        maxBodySizeBytes: 1024,
        captureRequestBodies: true,
        captureResponseBodies: true,
      };
      await chrome.storage.local.set({ config });
    });
    await new Promise((resolve) => setTimeout(resolve, CONFIG_CACHE_WAIT_MS));

    await target.evaluate(
      async (base) => {
        await fetch(`${base}/api/post-large`, {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "y".repeat(8000),
        });
      },
      endpoints.httpBaseAlt
    );

    await waitFor(
      async () => {
        const data = await sendRuntimeMessage(viewer, {
          action: "getViewerData",
          limit: 20000,
          page: 1,
          pageSize: 20000,
          includePendingQueue: true,
          filter: { type: "network", method: "POST" },
        });
        const recentLarge = (data.network || [])
          .filter((item) => String(item.url || "").includes("/api/post-large"))
          .sort((a, b) => Number(b.startTs || 0) - Number(a.startTs || 0))[0];
        if (!recentLarge) return false;
        return recentLarge.requestBody?.truncated ? recentLarge : false;
      },
      { timeoutMs: 20000, message: "Body truncation did not follow updated config" }
    );

    logStep("Validating large dataset rendering path");
    await target.evaluate(
      async (base) => {
        for (let batch = 0; batch < 10; batch += 1) {
          const requests = [];
          for (let i = 0; i < 40; i += 1) {
            requests.push(fetch(`${base}/api/get?bulk=${batch}-${i}`));
          }
          await Promise.all(requests);
        }
      },
      endpoints.httpBaseAlt
    );

    await viewer.click("#refreshBtn");
    await viewer.waitForTimeout(600);
    const renderCheck = await viewer.evaluate(async () => {
      const start = performance.now();
      const loadMoreButton = document.getElementById("loadMoreBtn");
      const loadMoreWrap = document.getElementById("loadMoreWrap");

      let guard = 0;
      while (!loadMoreWrap.classList.contains("hidden") && guard < 60) {
        loadMoreButton.click();
        await new Promise((resolve) => setTimeout(resolve, 20));
        guard += 1;
      }

      const rows = document.querySelectorAll("#networkRows tr");
      const wrap = document.getElementById("tableScrollWrap");
      wrap.scrollTop = wrap.scrollHeight;
      const lastRowText = rows.length ? rows[rows.length - 1].textContent : "";
      return {
        rows: rows.length,
        elapsedMs: performance.now() - start,
        lastRowText,
      };
    });
    assert.ok(renderCheck.rows > 300, "Expected large row set to render");
    assert.ok(renderCheck.elapsedMs < 10000, "Large render path appears blocked");
    assert.ok(renderCheck.lastRowText.trim().length > 0, "Bottom row text missing after scroll");

    logStep("Validating export data structures (JSON + HAR)");
    const jsonExport = await sendRuntimeMessage(viewer, {
      action: "exportLogs",
      format: "json",
      previewOnly: true,
    });
    assert.equal(jsonExport?.success, true, "JSON export preview failed");
    assertTruthy(jsonExport.data?.normalized?.network, "JSON export missing normalized network data");

    const harExport = await sendRuntimeMessage(viewer, {
      action: "exportLogs",
      format: "har",
      previewOnly: true,
    });
    assert.equal(harExport?.success, true, "HAR export preview failed");
    assert.equal(harExport.data?.log?.version, "1.2", "HAR version mismatch");
    assert.ok(Array.isArray(harExport.data?.log?.entries), "HAR entries should be an array");
    assert.ok(harExport.data.log.entries.length > 0, "HAR export should contain entries");
    const firstEntry = harExport.data.log.entries[0];
    assertTruthy(firstEntry.request?.method, "HAR entry request method missing");
    assertTruthy(firstEntry.response, "HAR entry response missing");
    assertTruthy(firstEntry.timings, "HAR entry timings missing");

    logStep("Stopping capture and final status checks");
    const stop = await sendRuntimeMessage(viewer, { action: "stopCapture" });
    assert.equal(stop?.success, true, "stopCapture failed");

    const counts = await sendRuntimeMessage(viewer, { action: "getCounts" });
    assert.equal(counts?.success, true, "getCounts failed");
    assert.ok(counts.counts.total > 0, "Expected non-zero captured totals");

    process.stdout.write("\n[E2E PASS] All automated checks completed successfully.\n");
  } finally {
    if (context) {
      await context.close();
    }
    await server.stop();
    if (profileDir) {
      await fs.rm(profileDir, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  process.stderr.write(`\n[E2E FAIL] ${error.stack || error.message}\n`);
  process.exitCode = 1;
});
