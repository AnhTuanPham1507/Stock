import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { createSecurityHeaders } from "./security.mjs";
import { isValidExpiry, isValidDate, UpstreamError } from "./massive.mjs";
import { errorDetails, log } from "./logger.mjs";

const LOGGED_ROUTES = new Set([
  "/", "/index.html", "/app.js", "/vendor/chart.umd.js", "/favicon.ico", "/healthz", "/readyz",
  "/auth/refresh", "/api/v1/session", "/api/v1/bootstrap", "/api/v1/candles", "/api/v1/stream"
]);

class FixedWindowLimiter {
  constructor(limit, windowMs) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.entries = new Map();
  }

  allow(key) {
    const now = Date.now();
    const current = this.entries.get(key);
    if (!current || current.resetAt <= now) {
      this.entries.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    current.count++;
    return current.count <= this.limit;
  }
}

const gzipAsync = promisify(zlib.gzip);
const GZIP_MIN_BYTES = 1024;

/**
 * Micro-cache for JSON bodies that are identical for every client (bootstrap, candles).
 * Every dashboard polls bootstrap every 3 s; without this each poll re-serializes (and the
 * proxy re-sends uncompressed) the full option chain. Concurrent misses share one build
 * (single-flight), failures are never cached, and the gzip copy is made once per entry.
 */
class SharedResponseCache {
  constructor(ttlMs, maxEntries = 32) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.entries = new Map();
    this.inflight = new Map();
  }

  /** Resolves to { entry, status } where status is HIT, MISS or BYPASS. */
  async get(key, build) {
    if (this.ttlMs <= 0) return { entry: this.createEntry(await build(), 0), status: "BYPASS" };
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > Date.now()) return { entry: hit, status: "HIT" };
    const waiting = this.inflight.get(key);
    if (waiting) return { entry: await waiting, status: "HIT" };
    const pending = build().then(payload => {
      const entry = this.createEntry(payload, this.ttlMs);
      this.store(key, entry);
      return entry;
    }).finally(() => this.inflight.delete(key));
    this.inflight.set(key, pending);
    return { entry: await pending, status: "MISS" };
  }

  createEntry(payload, ttlMs) {
    return { body: Buffer.from(JSON.stringify(payload)), expiresAt: Date.now() + ttlMs, gzip: null };
  }

  store(key, entry) {
    const now = Date.now();
    for (const [existingKey, existing] of this.entries) if (existing.expiresAt <= now) this.entries.delete(existingKey);
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
  }
}

function acceptsGzip(request) {
  return String(request.headers["accept-encoding"] || "").split(",").some(part => {
    const [coding, ...params] = part.trim().toLowerCase().split(";");
    if (coding !== "gzip") return false;
    const q = params.map(p => p.trim()).find(p => p.startsWith("q="));
    return !q || Number(q.slice(2)) > 0;
  });
}

async function sendCachedJson(request, response, config, { entry, status }) {
  let body = entry.body;
  const headers = {
    ...createSecurityHeaders(config, "application/json; charset=utf-8"),
    "Cache-Control": "no-store",
    "Vary": "Accept-Encoding",
    "X-App-Cache": status
  };
  if (body.length >= GZIP_MIN_BYTES && acceptsGzip(request)) {
    entry.gzip ??= gzipAsync(body, { level: 6 });
    body = await entry.gzip;
    headers["Content-Encoding"] = "gzip";
  }
  headers["Content-Length"] = body.length;
  response.writeHead(200, headers);
  response.end(body);
}

function clientAddress(request, config) {
  if (config.trustProxy) {
    // nginx appends $remote_addr last (proxy_add_x_forwarded_for), so the last entry is the real client.
    const forwarded = String(request.headers["x-forwarded-for"] || "").split(",").map(part => part.trim()).filter(Boolean);
    if (forwarded.length) return forwarded.at(-1);
    if (request.headers["x-real-ip"]) return String(request.headers["x-real-ip"]);
  }
  return request.socket.remoteAddress || "unknown";
}

function sendJson(response, config, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    ...createSecurityHeaders(config, "application/json; charset=utf-8"),
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders
  });
  response.end(body);
}

function sendText(response, config, status, text, contentType = "text/plain; charset=utf-8", extraHeaders = {}) {
  response.writeHead(status, {
    ...createSecurityHeaders(config, contentType),
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(text),
    ...extraHeaders
  });
  response.end(text);
}

async function readJson(request, maxBytes = 16_384) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error("Request body is too large"), { status: 413 });
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  throw Object.assign(new Error("Invalid JSON body"), { status: 400 });
}

function escapeAttribute(value) {
  return String(value).replace(/[&"<>]/g, char => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" })[char]);
}

// The page script reads the allowed website origins from this meta tag (inline scripts are blocked by CSP).
function serveIndex(response, config) {
  let html;
  try { html = fs.readFileSync(path.join(config.publicDir, "index.html"), "utf8"); }
  catch { sendText(response, config, 503, "Required frontend asset is not installed."); return; }
  const meta = `<meta name="phv-website-origins" content="${escapeAttribute((config.websiteOrigins || []).join(" "))}"/>`;
  html = html.replace(/<head>/i, match => `${match}\n${meta}`);
  sendText(response, config, 200, html, "text/html; charset=utf-8");
}

function hostIsAllowed(request, config) {
  if (!config.publicOrigin) return true;
  try {
    return request.headers.host === new URL(config.publicOrigin).host;
  } catch {
    return false;
  }
}

function serveFile(response, config, filePath, contentType, cacheControl) {
  let stat;
  try { stat = fs.statSync(filePath); }
  catch { sendText(response, config, 503, "Required frontend asset is not installed."); return; }
  if (!stat.isFile()) { sendText(response, config, 404, "Not found"); return; }
  response.writeHead(200, {
    ...createSecurityHeaders(config, contentType),
    "Cache-Control": cacheControl,
    "Content-Length": stat.size
  });
  fs.createReadStream(filePath).pipe(response);
}

/**
 * Section 4c: the terminal may only be viewed inside the website iframe (or a popup opened
 * from the terminal itself). Uses the browser-controlled Sec-Fetch-* headers, which page
 * JavaScript cannot forge. Browsers that send no Sec-Fetch-* headers are let through.
 * Returns "api" or "page" when the request must be refused with 403, otherwise null.
 */
function fetchMetadataViolation(request, pathname) {
  const site = request.headers["sec-fetch-site"];
  const dest = request.headers["sec-fetch-dest"];
  const mode = request.headers["sec-fetch-mode"];
  if (pathname.startsWith("/api/") || pathname === "/auth/refresh") {
    return site && site !== "same-origin" ? "api" : null;
  }
  if (mode !== "navigate" || !dest) return null;              // static files, or older browsers
  if (dest === "iframe") return null;                         // embedded in the website (frame-ancestors limits who)
  if (dest === "document" && site === "same-origin") return null; // popup opened from inside the terminal
  return "page";                                              // address bar, bookmark, new tab, link from another site
}

function outsideWebsite(response, config, kind) {
  if (kind === "api") {
    sendJson(response, config, 403, { error: "forbidden" });
    return;
  }
  const home = config.websiteOrigins?.[0];
  const link = home
    ? `<a href="${escapeAttribute(`${home}/dashboard`)}" target="_top">${escapeAttribute(new URL(home).host)}</a>`
    : "the website";
  sendText(response, config, 403, `<!doctype html><meta charset=utf-8><title>Open from the website</title><p style="font-family:sans-serif">Please open the terminal from ${link}.</p>`, "text/html; charset=utf-8");
}

function unauthorized(response, config, wantsHtml = false) {
  if (!wantsHtml) {
    sendJson(response, config, 401, { error: "authentication_required" });
    return;
  }
  sendText(response, config, 401, "<!doctype html><meta charset=utf-8><title>Sign in required</title><h1>Sign in required</h1><p>Your session has expired. Reload the dashboard on the website to continue.</p>", "text/html; charset=utf-8");
}

export function createRequestHandler({ config, auth, market, provider, hub }) {
  const tokenLimiter = new FixedWindowLimiter(30, 60_000);
  const responseCache = new SharedResponseCache(config.apiResponseCacheMs ?? 0);
  let nextRequestId = 0;

  return async function requestHandler(request, response) {
    const requestId = ++nextRequestId;
    const startedAt = performance.now();
    let route = "unmatched";
    let streamConnected = false;
    const logResponse = outcome => {
      const status = response.headersSent ? response.statusCode : undefined;
      if (outcome === "finished" && status < 400 && (route === "/healthz" || route === "/readyz")) return;
      const level = !streamConnected && (outcome === "disconnected" || status >= 400) ? "warn" : "info";
      log(level, streamConnected ? "sse.closed" : "http.request.completed", {
        requestId, method: request.method, route, status, outcome,
        durationMs: Math.round(performance.now() - startedAt)
      });
    };
    response.once("finish", () => logResponse("finished"));
    response.once("close", () => {
      if (!response.writableFinished) logResponse("disconnected");
    });

    try {
      if (!hostIsAllowed(request, config)) {
        sendJson(response, config, 421, { error: "invalid_host" });
        return;
      }
      const base = config.publicOrigin || `http://${request.headers.host || "localhost"}`;
      const url = new URL(request.url || "/", base);
      if (LOGGED_ROUTES.has(url.pathname)) route = url.pathname;

      if (request.method === "GET" && url.pathname === "/healthz") {
        sendJson(response, config, 200, { status: "ok" });
        return;
      }
      if (request.method === "GET" && url.pathname === "/readyz") {
        const ready = Boolean(config.optionsApiKey || config.stocksApiKey);
        sendJson(response, config, ready ? 200 : 503, { status: ready ? "ready" : "missing-provider-credentials" });
        return;
      }
      // Runs before any token / cookie check. Local development (auth "none") is not restricted.
      if (config.authMode === "sso") {
        const violation = fetchMetadataViolation(request, url.pathname);
        if (violation) {
          outsideWebsite(response, config, violation);
          return;
        }
      }

      if (request.method === "POST" && url.pathname === "/auth/refresh") {
        if (!tokenLimiter.allow(clientAddress(request, config))) {
          sendJson(response, config, 429, { error: "too_many_attempts" }, { "Retry-After": "60" });
          return;
        }
        // A JSON content type forces a CORS preflight, so other sites cannot post here from a browser.
        const type = String(request.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase();
        if (type !== "application/json") {
          sendJson(response, config, 415, { error: "json_required" });
          return;
        }
        const body = await readJson(request);
        const sessionId = auth.refresh(typeof body.token === "string" ? body.token : "", request);
        response.writeHead(204, {
          ...createSecurityHeaders(config),
          "Cache-Control": "no-store",
          "Set-Cookie": auth.cookie(sessionId)
        });
        response.end();
        return;
      }

      const wantsHtml = url.pathname === "/" || url.pathname === "/index.html";
      if (request.method === "GET" && url.searchParams.has("token") && config.authMode === "sso") {
        if (!tokenLimiter.allow(clientAddress(request, config))) {
          sendJson(response, config, 429, { error: "too_many_attempts" }, { "Retry-After": "60" });
          return;
        }
        let sessionId;
        try { sessionId = auth.login(url.searchParams.get("token") || ""); }
        catch (error) {
          if (error?.status === 401) { unauthorized(response, config, wantsHtml); return; }
          throw error;
        }
        // Drop the token from the address bar; keep every other parameter (e.g. chartWindow=1).
        url.searchParams.delete("token");
        response.writeHead(302, {
          ...createSecurityHeaders(config),
          "Cache-Control": "no-store",
          "Set-Cookie": auth.cookie(sessionId),
          "Location": `${url.pathname}${url.search}`
        });
        response.end();
        return;
      }

      const user = auth.authorize(request);
      if (!user) {
        unauthorized(response, config, wantsHtml);
        return;
      }

      if (request.method === "GET" && wantsHtml) {
        serveIndex(response, config);
        return;
      }
      if (request.method === "GET" && url.pathname === "/app.js") {
        serveFile(response, config, path.join(config.publicDir, "app.js"), "text/javascript; charset=utf-8", "no-cache");
        return;
      }
      if (request.method === "GET" && url.pathname === "/vendor/chart.umd.js") {
        serveFile(response, config, config.chartJsPath, "text/javascript; charset=utf-8", "public, max-age=31536000, immutable");
        return;
      }
      if (request.method === "GET" && url.pathname === "/favicon.ico") {
        response.writeHead(204, createSecurityHeaders(config));
        response.end();
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/v1/session") {
        sendJson(response, config, 200, { authenticated: true, user: { id: user.sub, roles: user.roles } });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/v1/bootstrap") {
        const expiry = url.searchParams.get("expiry") || "";
        if (!isValidExpiry(expiry)) {
          sendJson(response, config, 400, { error: "invalid_expiry" });
          return;
        }
        // Same body for every customer (no per-user fields); auth.authorize() above already ran.
        const cached = await responseCache.get(`bootstrap:${expiry}`, async () => {
          const payload = await market.getBootstrap(expiry);
          provider.syncSubscriptions();   // a freshly loaded chain may change the contracts to stream
          return payload;
        });
        await sendCachedJson(request, response, config, cached);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/v1/candles") {
        const from = url.searchParams.get("from") || "";
        const to = url.searchParams.get("to") || "";
        if (!isValidDate(from) || !isValidDate(to)) {
          sendJson(response, config, 400, { error: "invalid_date_range" });
          return;
        }
        const cached = await responseCache.get(`candles:${from}:${to}`, () => market.getCandles(from, to));
        await sendCachedJson(request, response, config, cached);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/v1/stream") {
        const expiry = url.searchParams.get("expiry") || "";
        const range = Number(url.searchParams.get("range") ?? 10);
        if (!isValidExpiry(expiry) || !Number.isFinite(range) || range < 0 || range > config.maxStrikeRange) {
          sendJson(response, config, 400, { error: "invalid_subscription" });
          return;
        }
        hub.assertCapacity(user);
        response.writeHead(200, {
          ...createSecurityHeaders(config, "text/event-stream; charset=utf-8"),
          "Cache-Control": "no-cache, no-store, no-transform",
          "Connection": "keep-alive",
          "X-Accel-Buffering": "no"
        });
        const client = hub.add(request, response, user, { expiry, range });
        streamConnected = true;
        log("info", "sse.connected", { requestId, route });
        hub.sendDirect(client, "feed_status", { ...provider.status, timestamp: Date.now() });
        provider.syncSubscriptions();
        return;
      }

      if (!['GET', 'POST'].includes(request.method || "")) {
        sendJson(response, config, 405, { error: "method_not_allowed" }, { "Allow": "GET, POST" });
        return;
      }
      sendJson(response, config, 404, { error: "not_found" });
    } catch (error) {
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
      if (status >= 500) {
        log("error", "http.request.failed", {
          requestId, route, status,
          error: error instanceof UpstreamError ? { name: error.name } : errorDetails(error, config)
        });
      }
      const safeMessage = status >= 500 && status !== 502 && status !== 503 && status !== 504
        ? "Internal server error"
        : String(error?.message || "Request failed").slice(0, 300);
      const headers = error?.retryAfter ? { "Retry-After": String(error.retryAfter).slice(0, 30) } : {};
      if (!response.headersSent) sendJson(response, config, status, { error: safeMessage }, headers);
      else { try { response.end(); } catch {} }
    }
  };
}
