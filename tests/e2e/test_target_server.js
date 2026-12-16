"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const http = require("node:http");
const https = require("node:https");
const { WebSocketServer } = require("ws");

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function createTestPageHtml() {
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>NCC E2E Target</title>
  </head>
  <body>
    <h1>NCC E2E Target</h1>
    <script>
      window.__NCC_TEST__ = {
        async runScenario(config) {
          const largeRequestBody = "x".repeat(config.largeRequestBytes || 70000);
          const mustFetch = async (url, init) => {
            try {
              return await fetch(url, init);
            } catch (error) {
              const message = error && error.message ? error.message : String(error);
              throw new Error("Failed to fetch " + url + " :: " + message);
            }
          };

          await mustFetch(\`\${config.httpBase}/api/get?alpha=1&alpha=2&beta=ncc\`, {
            method: "GET",
            headers: { "x-ncc-test": "get-flow" },
            credentials: "include",
          });

          await mustFetch(\`\${config.httpBase}/api/options-only\`, { method: "OPTIONS" });

          await mustFetch(\`\${config.httpBase}/api/post\`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-ncc-test": "post-flow"
            },
            body: JSON.stringify({ marker: "ncc-post-json", nested: { enabled: true } }),
            credentials: "include",
          });

          await mustFetch(\`\${config.httpBase}/api/set-cookie\`, { credentials: "include" });
          await mustFetch(\`\${config.httpBase}/api/echo-cookie\`, { credentials: "include" });

          await mustFetch(\`\${config.httpBase}/api/redirect?target=\${encodeURIComponent(config.crossDomainUrl)}\`, {
            redirect: "follow",
          });

          await mustFetch(\`\${config.httpsBase}/api/json?from=https\`, {
            method: "GET",
          });

          await mustFetch(\`\${config.httpBase}/api/post-large\`, {
            method: "POST",
            headers: { "content-type": "text/plain" },
            body: largeRequestBody,
          });

          await mustFetch(\`\${config.httpBase}/api/large-response\`);

          try {
            await fetch(config.badUrl, { mode: "cors" });
          } catch (_error) {
            // expected
          }

          console.log("ncc-log-marker", { kind: "object", ok: true });
          console.info("ncc-info-marker", 123);
          console.warn("ncc-warn-marker");
          console.error("ncc-error-marker");
          console.debug("ncc-debug-marker");
          console.trace("ncc-trace-marker");

          await this.runWebSocket(config.wsUrl);

          Promise.reject(new Error("ncc-unhandled-rejection-marker"));
          setTimeout(() => {
            throw new Error("ncc-runtime-error-marker");
          }, 0);
        },

        runWebSocket(wsUrl) {
          return new Promise((resolve, reject) => {
            const ws = new WebSocket(wsUrl);
            let settled = false;

            const complete = (value, isError) => {
              if (settled) return;
              settled = true;
              if (isError) {
                reject(value);
              } else {
                resolve(value);
              }
            };

            ws.addEventListener("open", () => {
              ws.send("ncc-ws-client-message");
            });

            ws.addEventListener("message", (event) => {
              if (String(event.data || "").includes("ncc-ws-echo")) {
                ws.close();
                complete(true, false);
              }
            });

            ws.addEventListener("error", (event) => {
              complete(new Error("WebSocket error: " + (event.message || "unknown")), true);
            });

            setTimeout(() => complete(new Error("WebSocket timeout"), true), 5000);
          });
        },
      };
    </script>
  </body>
</html>`;
}

function createRequestHandler(protocolLabel) {
  return async (req, res) => {
    const parsed = new URL(req.url, `${protocolLabel}://${req.headers.host}`);
    const pathname = parsed.pathname;

    const respondJson = (statusCode, payload, extraHeaders = {}) => {
      const body = JSON.stringify(payload);
      res.writeHead(statusCode, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
        "access-control-allow-headers": "*",
        ...extraHeaders,
      });
      res.end(body);
    };

    if (pathname === "/" || pathname === "/app") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(createTestPageHtml());
      return;
    }

    if (pathname === "/api/get") {
      respondJson(200, {
        method: req.method,
        marker: "ncc-get-marker",
        query: Object.fromEntries(parsed.searchParams.entries()),
        host: req.headers.host,
        cookie: req.headers.cookie || "",
      });
      return;
    }

    if (pathname === "/api/options-only") {
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          allow: "OPTIONS",
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "OPTIONS",
          "cache-control": "no-store",
        });
        res.end();
        return;
      }

      respondJson(405, { marker: "method-not-allowed" });
      return;
    }

    if (pathname === "/api/post" || pathname === "/api/post-large") {
      const body = await readBody(req);
      respondJson(200, {
        method: req.method,
        marker: pathname === "/api/post" ? "ncc-post-marker" : "ncc-post-large-marker",
        receivedBytes: Buffer.byteLength(body, "utf8"),
        sample: body.slice(0, 120),
      });
      return;
    }

    if (pathname === "/api/json") {
      respondJson(200, {
        marker: "ncc-json-marker",
        protocol: protocolLabel,
        now: Date.now(),
        nested: { level: 2, enabled: true },
      });
      return;
    }

    if (pathname === "/api/text") {
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end("ncc-text-marker");
      return;
    }

    if (pathname === "/api/set-cookie") {
      respondJson(
        200,
        { marker: "ncc-cookie-set" },
        {
          "set-cookie": [
            "ncc_cookie_a=alpha123; Path=/; SameSite=Lax",
            "ncc_cookie_b=beta456; Path=/; SameSite=Lax",
          ],
        }
      );
      return;
    }

    if (pathname === "/api/echo-cookie") {
      respondJson(200, {
        marker: "ncc-cookie-echo",
        cookie: req.headers.cookie || "",
      });
      return;
    }

    if (pathname === "/api/large-response") {
      const payload = "ncc-large-response-".repeat(6000);
      respondJson(200, {
        marker: "ncc-large-response-marker",
        payload,
      });
      return;
    }

    if (pathname === "/api/redirect") {
      const target = parsed.searchParams.get("target") || "/api/json";
      res.writeHead(301, {
        location: target,
        "cache-control": "no-store",
      });
      res.end();
      return;
    }

    if (pathname === "/api/error500") {
      respondJson(500, { marker: "ncc-500-marker" });
      return;
    }

    respondJson(404, { marker: "ncc-not-found", path: pathname });
  };
}

// Self-signed localhost cert for the HTTPS fixture. Generated per run outside the
// extension folder (Chrome warns about key files inside an unpacked extension).
function createLocalhostCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ncc-e2e-cert-"));
  try {
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyPath, "-out", certPath,
      "-days", "1", "-subj", "/CN=localhost",
    ], { stdio: "ignore" });
    return {
      key: fs.readFileSync(keyPath, "utf8"),
      cert: fs.readFileSync(certPath, "utf8"),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

class TestTargetServer {
  constructor() {
    this.httpServer = null;
    this.httpsServer = null;
    this.wsServer = null;
    this.httpPort = null;
    this.httpsPort = null;
  }

  async start() {
    const { key, cert } = createLocalhostCert();

    this.httpServer = http.createServer(createRequestHandler("http"));
    this.httpsServer = https.createServer({ key, cert }, createRequestHandler("https"));

    this.wsServer = new WebSocketServer({ noServer: true });
    this.wsServer.on("connection", (socket) => {
      socket.send("ncc-ws-welcome");
      socket.on("message", (msg) => {
        socket.send(`ncc-ws-echo:${String(msg)}`);
      });
    });

    this.httpServer.on("upgrade", (req, socket, head) => {
      const parsed = new URL(req.url, `http://${req.headers.host}`);
      if (parsed.pathname !== "/ws") {
        socket.destroy();
        return;
      }

      this.wsServer.handleUpgrade(req, socket, head, (client) => {
        this.wsServer.emit("connection", client, req);
      });
    });

    await new Promise((resolve) => this.httpServer.listen(0, "127.0.0.1", resolve));
    await new Promise((resolve) => this.httpsServer.listen(0, "127.0.0.1", resolve));

    this.httpPort = this.httpServer.address().port;
    this.httpsPort = this.httpsServer.address().port;

    return {
      httpBase: `http://localhost:${this.httpPort}`,
      httpBaseAlt: `http://127.0.0.1:${this.httpPort}`,
      httpsBase: `https://localhost:${this.httpsPort}`,
      wsUrl: `ws://localhost:${this.httpPort}/ws`,
      badUrl: "http://127.0.0.1:9/failure",
    };
  }

  async stop() {
    const closeServer = (server) =>
      server
        ? new Promise((resolve) => server.close(() => resolve()))
        : Promise.resolve();

    if (this.wsServer) {
      this.wsServer.clients.forEach((client) => {
        try {
          client.terminate();
        } catch (_error) {
          // no-op
        }
      });
      this.wsServer.close();
    }

    await Promise.all([closeServer(this.httpServer), closeServer(this.httpsServer)]);
  }
}

module.exports = {
  TestTargetServer,
};
