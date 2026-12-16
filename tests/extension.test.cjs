// Fast regression checks with mocked Chrome APIs (no packages, no browser).
// Run: node --test tests/extension.test.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const copy = (value) => JSON.parse(JSON.stringify(value));
const settle = () => new Promise(setImmediate);

// Minimal IndexedDB stand-in for the background's openDb() helper.
function fakeDb(options) {
  const stores = new Map();
  const storeFor = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name);
  };
  const keyOf = (value) => value.eventId ?? value.transactionId ?? value.sessionId ?? value.id;
  const request = (result) => {
    const req = { result };
    setImmediate(() => req.onsuccess?.());
    return req;
  };
  return {
    stores,
    transaction() {
      const tx = {
        objectStore: (name) => ({
          put(value) { storeFor(name).set(keyOf(value), copy(value)); },
          get(key) { return request(storeFor(name).get(key)); },
          getAll() { return request(Array.from(storeFor(name).values())); },
          count() { return request(storeFor(name).size); },
        }),
      };
      setImmediate(() => {
        if (options.failTx?.()) tx.onerror?.();
        else tx.oncomplete?.();
      });
      return tx;
    },
  };
}

function background(options = {}) {
  const listeners = {};
  const calls = { attach: [], detach: [], writes: [], errors: [], warnings: [], timers: [], commands: [] };
  const saved = copy(options.saved || {});
  const event = (name) => ({ addListener(fn) { listeners[name] = fn; } });
  const tabs = options.tabs || [{ id: 11, url: "https://example.com/" }];
  const context = vm.createContext({
    URL, URLSearchParams, structuredClone, atob, TextEncoder, TextDecoder,
    console: {
      log() {},
      warn(...args) { calls.warnings.push(args); },
      error(...args) { calls.errors.push(args); },
    },
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout(fn, delay) { calls.timers.push({ fn, delay }); return calls.timers.length; },
    clearTimeout(id) { if (calls.timers[id - 1]) calls.timers[id - 1].cancelled = true; },
    chrome: {
      runtime: { onStartup: event("startup"), onInstalled: event("installed"), onMessage: event("message") },
      tabs: {
        onCreated: event("created"), onUpdated: event("updated"), onRemoved: event("removed"), onActivated: event("activated"),
        async query() { return tabs; },
        async get(tabId) { return tabs.find((tab) => tab.id === tabId); },
      },
      debugger: {
        onEvent: event("debuggerEvent"), onDetach: event("detach"),
        async attach({ tabId }) {
          calls.attach.push(tabId);
          if (options.attachGate) await options.attachGate;
          if (!tabs.some((tab) => tab.id === tabId)) throw new Error(`No tab with given id ${tabId}.`);
          if (options.attachError) throw new Error(options.attachError);
        },
        async sendCommand(target, method, params) {
          calls.commands.push(method);
          return options.sendCommand ? options.sendCommand(target, method, params) : {};
        },
        async detach({ tabId }) {
          calls.detach.push(tabId);
          if (options.detachError) throw new Error(options.detachError);
          listeners.detach({ tabId }, "target_closed");
        },
      },
      storage: { local: {
        async get(keys) {
          const result = {};
          for (const key of Array.isArray(keys) ? keys : [keys]) {
            if (key in saved) result[key] = copy(saved[key]);
          }
          return result;
        },
        async set(value) {
          calls.writes.push(copy(value));
          if (options.failSet?.(value)) throw new Error("Storage write failed");
          Object.assign(saved, copy(value));
        },
      } },
    },
  });
  vm.runInContext(read("scripts/background.js"), context);
  const db = fakeDb(options);
  context.__db = db;
  vm.runInContext("openDb = async () => __db;", context);
  const run = (code) => vm.runInContext(code, context);
  const request = (message, sender = {}) => new Promise((resolve) => {
    assert.equal(listeners.message(message, sender, resolve), true);
  });
  return { context, calls, saved, listeners, run, request, db };
}

function page(name, chrome) {
  const elements = new Map();
  const listeners = {};
  const frames = [];
  const timers = [];
  const errors = [];
  const element = () => {
    const classes = new Set();
    return {
      value: "", textContent: "", innerHTML: "", disabled: false, hidden: false,
      checked: false, style: {}, dataset: {}, listeners: {},
      addEventListener(type, fn) { this.listeners[type] = fn; },
      classList: {
        add(...values) { values.forEach((value) => classes.add(value)); },
        remove(...values) { values.forEach((value) => classes.delete(value)); },
        contains(value) { return classes.has(value); },
        toggle(value, force) {
          if (force ?? !classes.has(value)) classes.add(value);
          else classes.delete(value);
        },
      },
    };
  };
  for (const match of read(`html/${name}.html`).matchAll(/\bid="([^"]+)"/g)) {
    elements.set(match[1], element());
  }
  const document = {
    body: element(), visibilityState: "visible",
    getElementById(id) { return elements.get(id) || null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(type, fn) { listeners[type] = fn; },
  };
  const context = vm.createContext({
    document, chrome, URL, URLSearchParams, structuredClone,
    console: { log() {}, warn() {}, error(...args) { errors.push(args); } },
    requestAnimationFrame(fn) { frames.push(fn); },
    setTimeout(fn, delay) { timers.push({ fn, delay }); return timers.length; },
    clearTimeout(id) { if (timers[id - 1]) timers[id - 1].cancelled = true; },
    setInterval() { return 1; }, clearInterval() {},
    localStorage: { getItem() { return null; }, setItem() {} },
    window: { addEventListener() {} },
  });
  vm.runInContext(read(`scripts/${name}.js`), context);
  return { context, elements, listeners, frames, timers, errors };
}

test("all manifest and page resources exist, and scripts parse", () => {
  const manifest = JSON.parse(read("manifest.json"));
  const resources = [manifest.background.service_worker, manifest.action.default_popup,
    manifest.options_page, ...Object.values(manifest.icons),
    ...manifest.content_scripts.flatMap((entry) => entry.js),
    ...manifest.web_accessible_resources.flatMap((entry) => entry.resources)];
  for (const resource of resources) {
    assert.equal(resource.startsWith("/"), false, resource);
    assert.ok(fs.existsSync(path.join(root, resource)), resource);
  }
  for (const name of ["popup", "options", "viewer"]) {
    const html = read(`html/${name}.html`);
    for (const match of html.matchAll(/(?:src|href)="\/?((?:scripts|styles)\/[^"]+)"/g)) {
      assert.ok(fs.existsSync(path.join(root, match[1])), match[1]);
    }
  }
  for (const file of fs.readdirSync(path.join(root, "scripts"))) {
    if (file.endsWith(".js")) new vm.Script(read(`scripts/${file}`));
  }
});

test("cold worker restores capture and skips closed tabs quietly", async () => {
  const b = background({ saved: { captureActive: true, attachedTabs: [11, 999] } });
  const status = await b.request({ action: "getStatus" });
  assert.equal(status.isCapturing, true);
  assert.deepEqual(Array.from(status.attachedTabs), [11]);
  assert.deepEqual(b.saved.attachedTabs, [11]);
  assert.equal(b.calls.errors.length, 0);
});

test("closed tabs during attachment are cleaned up", async () => {
  const b = background({ tabs: [] });
  assert.equal(await b.run("attachDebugger(11)"), false);
  assert.equal(b.run("attachedTabs.size"), 0);
});

test("concurrent attachment requests share one debugger attachment", async () => {
  let release;
  const b = background({ attachGate: new Promise((resolve) => { release = resolve; }) });
  const first = b.run("attachDebugger(11)");
  const second = b.run("attachDebugger(11)");
  release();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.deepEqual(b.calls.attach, [11]);
});

test("stop waits for an in-flight attachment before detaching", async () => {
  let release;
  const b = background({ attachGate: new Promise((resolve) => { release = resolve; }) });
  await b.request({ action: "getStatus" });
  b.run("isCapturing = true");
  const attaching = b.run("attachDebugger(11)");
  const stopping = b.request({ action: "stopCapture" });
  await settle();
  release();
  await attaching;
  assert.equal((await stopping).success, true);
  assert.deepEqual(b.calls.detach, [11]);
  assert.equal(b.run("attachedTabs.size"), 0);
});

test("stop reports a failed log write and keeps pending logs queued", async () => {
  let failing = false;
  const b = background({ failTx: () => failing });
  assert.equal((await b.request({ action: "startCapture", tabId: 11 })).success, true);
  b.run('queue.console.push({ eventId: "pending" });');
  failing = true;
  const result = await b.request({ action: "stopCapture" });
  assert.equal(result.success, false);
  assert.match(result.error, /pending logs could not be saved/);
  assert.equal(b.run("queue.console.length"), 1);
  assert.deepEqual(b.calls.detach, [11]);
});

test("a delayed new-tab attachment cannot run after stop", async () => {
  const b = background({ tabs: [{ id: 11, url: "https://example.com/" }, { id: 12, url: "https://example.com/" }] });
  assert.equal((await b.request({ action: "startCapture", tabId: 11 })).success, true);
  b.listeners.created({ id: 12, url: "https://example.com/" });
  await settle();
  assert.equal((await b.request({ action: "stopCapture" })).success, true);
  b.calls.timers.find((timer) => timer.delay === 300).fn();
  await settle();
  assert.deepEqual(b.calls.attach, [11]);
});

test("failed detach stays tracked for retry", async () => {
  const b = background({ detachError: "Debugger detach failed" });
  await b.request({ action: "startCapture", tabId: 11 });
  const result = await b.request({ action: "stopCapture" });
  assert.equal(result.success, false);
  assert.match(result.error, /could not be detached/);
  assert.deepEqual(b.saved.attachedTabs, [11]);
});

test("failed start rolls back newly attached debuggers", async () => {
  const b = background({ failSet: (value) => value.captureActive === true });
  const result = await b.request({ action: "startCapture", tabId: 11 });
  assert.equal(result.success, false);
  assert.deepEqual(b.calls.detach, [11]);
  assert.equal(b.run("attachedTabs.size"), 0);
  assert.equal(b.run("isCapturing"), false);
});

test("dismissing Chrome's debugging bar stops capture instead of re-attaching", async () => {
  const b = background();
  await b.request({ action: "startCapture", tabId: 11 });
  b.listeners.detach({ tabId: 11 }, "canceled_by_user");
  const status = await b.request({ action: "getStatus" });
  assert.equal(status.isCapturing, false);
  assert.equal(b.saved.captureActive, false);
  assert.equal(b.calls.timers.some((timer) => timer.delay === 250), false);
});

test("redaction is on by default, configurable, and applied to headers", () => {
  const b = background();
  const config = (value) => { b.context.value = value; return copy(b.run("normalizeConfig(value)")); };
  const defaults = config({});
  assert.equal(defaults.redactAuth, true);
  assert.equal(defaults.redactCookies, true);
  assert.equal(defaults.redactApiKeys, true);
  // Older builds forced these off without a redactionVersion; they get the new defaults.
  assert.equal(config({ redactAuth: false, cookieRedactionUserSet: true }).redactAuth, true);
  const userChoice = config({ redactAuth: false, redactionVersion: 1, redactHeaders: ["X-Secret"] });
  assert.equal(userChoice.redactAuth, false);
  assert.deepEqual(userChoice.redactHeaders, ["X-Secret"]);

  b.context.headers = { Authorization: "Bearer t", Cookie: "a=1", "set-cookie": "b=2", "X-Api-Key": "k", Accept: "*/*" };
  assert.deepEqual(copy(b.run("redactHeadersObject(headers, normalizeConfig({}))")), {
    Authorization: "[REDACTED]", Cookie: "[REDACTED]", "set-cookie": "[REDACTED]", "X-Api-Key": "[REDACTED]", Accept: "*/*",
  });
});

test("multipart request bodies are fetched when CDP omits postData", async () => {
  const b = background({ sendCommand: async (target, method, params) => {
    if (method !== "Network.getRequestPostData") return {};
    if (params.requestId === "gone") throw new Error("No post data");
    return { postData: "--b\r\nfetched\r\n--b--" };
  } });
  const get = (params) => { b.context.params = params; return b.run("getRequestPostData(11, params)"); };
  assert.equal(await get({ requestId: "r", request: { postData: "inline", hasPostData: true } }), "inline");
  assert.equal(await get({ requestId: "r", request: { hasPostData: true } }), "--b\r\nfetched\r\n--b--");
  assert.equal(await get({ requestId: "gone", request: { hasPostData: true, postDataEntries: [{ bytes: Buffer.from("héllo ").toString("base64") }, { bytes: Buffer.from("world").toString("base64") }] } }), "héllo world");
  assert.equal(await get({ requestId: "r", request: {} }), undefined);

  await b.request({ action: "startCapture", tabId: 11 });
  b.context.params = { requestId: "m1", request: { url: "https://example.com/upload", method: "POST", headers: {}, hasPostData: true } };
  await b.run("getConfig().then((config) => onNetworkRequest(11, params, Date.now(), config))");
  const txn = b.run("Array.from(pendingNetworkByKey.values()).find((t) => t.requestId === 'm1')");
  assert.equal(txn.requestBody.value, "--b\r\nfetched\r\n--b--");
});

test("console object args are captured by value, with preview fallback", async () => {
  const b = background({ sendCommand: async (target, method, params) => {
    if (params.objectId === "gone") throw new Error("released");
    return { result: { value: JSON.stringify({ a: 1, b: { c: 2 } }) } };
  } });
  const ser = async (arg) => { b.context.arg = arg; return copy(await b.run("serializeConsoleArg(11, arg)")); };
  assert.deepEqual(await ser({ type: "string", value: "hi" }), { type: "string", value: "hi" });
  assert.deepEqual((await ser({ type: "object", description: "Object", objectId: "1" })).value, { a: 1, b: { c: 2 } });
  assert.deepEqual((await ser({
    type: "object", subtype: "array", description: "Array(2)", objectId: "gone",
    preview: { overflow: false, properties: [{ name: "0", type: "number", value: "1" }, { name: "1", type: "string", value: "x" }] },
  })).value, [1, "x"]);
  assert.equal((await ser({ type: "object", description: "Object", objectId: "gone" })).value, "Object");
  b.context.args = [{ value: { a: 1 } }, { value: "text" }];
  assert.match(b.run("buildConsoleSearchText('log', args, '', '')"), /\{"a":1\} text/);
});

// Runs a copied command with cURL replaced by an argument printer: no network request is sent.
function curlArgs(command) {
  const result = spawnSync("/bin/zsh", ["-fc", `curl() { printf '%s\\0' "$@"; }\n${command}`], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.split("\0").slice(0, -1);
}

test("viewer cURL matches Chrome DevTools output format", () => {
  const p = page("viewer", {});
  const curl = (record) => { p.context.record = record; return vm.runInContext("buildCurl(record)", p.context); };
  const record = {
    method: "POST",
    url: "https://example.com/items?q=1&values[]={1}",
    requestHeaders: { "Content-Type": "application/json", "X-Test": "it's $(echo unsafe) `echo unsafe`", "Content-Length": "999", ":authority": "example.com", "Accept-Encoding": "gzip", Cookie: "a=1; b=2", "X-Empty": " ", Authorization: "[REDACTED]" },
    requestBody: { value: "@file\n{\"message\":\"it's $HOME <tag>!\"}", truncated: false },
  };
  assert.deepEqual(curlArgs(curl(record)), [
    "https://example.com/items?q=1&values\\[\\]=\\{1\\}",
    "-H", "Content-Type: application/json", "-H", `X-Test: ${record.requestHeaders["X-Test"]}`,
    "-b", "a=1; b=2", "-H", "X-Empty;", "-H", "Authorization: [REDACTED]", "--data-raw", record.requestBody.value,
  ]);
  assert.equal(curl({ method: "GET", url: "https://example.com/" }), "curl 'https://example.com/'");
  assert.equal(curl({ method: "PUT", url: "https://example.com/", requestBody: { value: "x" } }), "curl 'https://example.com/' \\\n  -X 'PUT' \\\n  --data-raw 'x'");
  assert.equal(curl({ method: "DELETE", url: "https://example.com/", requestBody: { value: null } }), "curl 'https://example.com/' -X 'DELETE'");
});

test("viewer cURL keeps CRLF and multipart bodies intact", () => {
  const p = page("viewer", {});
  const curl = (record) => { p.context.record = record; return vm.runInContext("buildCurl(record)", p.context); };
  const crlf = "line1\r\nit's\\ok\r\n\ttab";
  const command = curl({ method: "POST", url: "https://example.com/", requestHeaders: { "Content-Type": "text/plain" }, requestBody: { value: crlf } });
  assert.match(command, /--data-raw \$'line1\\r\\nit\\'s\\\\ok\\r\\n\\u0009tab'$/);
  assert.equal(curlArgs(command).at(-1), crlf);

  const body = [
    "------WebKitFormBoundaryX", 'Content-Disposition: form-data; name="note"', "", "it's\r\nmulti",
    "------WebKitFormBoundaryX--", "",
  ].join("\r\n");
  const contentType = "multipart/form-data; boundary=----WebKitFormBoundaryX";
  const multipart = curl({ method: "POST", url: "https://example.com/upload", requestHeaders: { "content-type": contentType, "content-length": "300" }, requestBody: { value: body } });
  assert.doesNotMatch(multipart, /--form|-X/);
  assert.deepEqual(curlArgs(multipart), ["https://example.com/upload", "-H", `content-type: ${contentType}`, "--data-raw", body]);
});

test("viewer shows console objects as JSON", () => {
  const p = page("viewer", {});
  assert.equal(vm.runInContext("formatConsoleArgs([{ value: 'a' }, { value: { b: 1 } }])", p.context), 'a {"b":1}');
});

test("popup releases a stalled status request and can retry", async () => {
  let stalled = true;
  const p = page("popup", { runtime: { sendMessage() {
    return stalled ? new Promise(() => {}) : Promise.resolve({ isCapturing: false, attachedTabs: [] });
  } } });
  const first = vm.runInContext("updateStatus()", p.context);
  p.timers.find((timer) => timer.delay === 10000).fn();
  assert.equal(await first, false);
  assert.equal(p.elements.get("statusText").textContent, "Status unavailable");
  stalled = false;
  assert.equal(await vm.runInContext("updateStatus()", p.context), true);
  assert.equal(p.elements.get("startBtn").disabled, false);
  assert.equal(p.elements.get("stopBtn").disabled, true);
});

test("popup allows retrying debugger cleanup after capture stopped", async () => {
  const p = page("popup", { runtime: { async sendMessage() {
    return { isCapturing: false, attachedTabs: [11] };
  } } });
  await vm.runInContext("updateStatus()", p.context);
  assert.equal(p.elements.get("stopBtn").disabled, false);
});

test("options page shows redaction on by default", async () => {
  const p = page("options", { storage: { local: { async get() { return {}; } } } });
  p.listeners.DOMContentLoaded();
  await settle();
  assert.equal(p.errors.length, 0);
  assert.equal(p.elements.get("maxBodySize").value, 50);
  assert.equal(p.elements.get("redactAuth").checked, true);
  assert.equal(p.elements.get("redactCookies").checked, true);
});
