import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { AuthService, signJwt, createSecurityHeaders } from "../src/security.mjs";
import { createRequestHandler } from "../src/app.mjs";

const SECRET = "test-secret-with-at-least-thirty-two-bytes";

function ssoConfig() {
  return loadConfig({
    NODE_ENV: "development",
    FLOW_AUTH_MODE: "sso",
    TERMINAL_SHARED_SECRET: SECRET,
    WEBSITE_ORIGINS: "https://phohoaviet.com https://www.phohoaviet.com",
    FLOW_SECURE_COOKIES: "true"
  });
}

function token(overrides = {}, secret = SECRET) {
  const now = Math.floor(Date.now() / 1000);
  return signJwt({
    iss: "https://phohoaviet.com", aud: "options-terminal", sub: "42",
    iat: now, exp: now + 120, jti: crypto.randomUUID(), ...overrides
  }, secret);
}

function cookieRequest(id) {
  return { headers: { cookie: id ? `ot_session=${encodeURIComponent(id)}` : "" } };
}

test("login creates a 15-minute session and rejects replayed jti", () => {
  const auth = new AuthService(ssoConfig());
  const jwt = token();
  const id = auth.login(jwt);
  assert.equal(auth.authorize(cookieRequest(id)).sub, "42");
  assert.match(auth.cookie(id), /^ot_session=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=900$/);
  assert.throws(() => auth.login(jwt), /already been used/);
});

test("rejects wrong algorithm, signature, audience and expired tokens", () => {
  const auth = new AuthService(ssoConfig());
  const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url")}.${token().split(".")[1]}.`;
  assert.throws(() => auth.login(none), /Invalid token/);
  const [h, p, s] = token().split(".");
  const hs512Header = Buffer.from('{"alg":"HS512","typ":"JWT"}').toString("base64url");
  assert.throws(() => auth.login(`${hs512Header}.${p}.${s}`), /Invalid token/);
  assert.throws(() => auth.login(token({}, "another-secret-with-at-least-thirty-two-bytes")), /Invalid token/);
  assert.throws(() => auth.login(token({ aud: "other" })), /Invalid token/);
  const now = Math.floor(Date.now() / 1000);
  assert.throws(() => auth.login(token({ iat: now - 300, exp: now - 60 })), /Expired/);
  // Within the 30 s clock tolerance.
  assert.ok(auth.login(token({ iat: now - 130, exp: now - 10 })));
  assert.ok(h);
});

test("refresh extends the same customer's session, rejects another customer, recreates expired sessions", () => {
  const auth = new AuthService(ssoConfig());
  const id = auth.login(token());
  const session = auth.sessions.get(id);
  session.expiresAt = Date.now() + 1000;
  assert.equal(auth.refresh(token(), cookieRequest(id)), id);
  assert.ok(session.expiresAt > Date.now() + 899_000);

  assert.throws(() => auth.refresh(token({ sub: "99" }), cookieRequest(id)), error => error.status === 403);
  const used = token();
  auth.refresh(used, cookieRequest(id));
  assert.throws(() => auth.refresh(used, cookieRequest(id)), error => error.status === 401);

  session.expiresAt = Date.now() - 1;
  assert.equal(auth.authorize(cookieRequest(id)), null);
  assert.equal(auth.isActive({ sessionId: id }), false);
  const fresh = auth.refresh(token(), cookieRequest(id));
  assert.notEqual(fresh, id);
  assert.equal(auth.authorize(cookieRequest(fresh)).sub, "42");
});

test("frame-ancestors lists the website origins", () => {
  assert.match(createSecurityHeaders(ssoConfig())["Content-Security-Policy"],
    /frame-ancestors 'self' https:\/\/phohoaviet\.com https:\/\/www\.phohoaviet\.com$/);
});

async function withServer(run) {
  const config = ssoConfig();
  const auth = new AuthService(config);
  const market = { getBootstrap: async expiry => ({ expiry, chain: [] }), getCandles: async () => ({ results: [] }) };
  const provider = { status: {}, syncSubscriptions() {} };
  const server = http.createServer(createRequestHandler({ config, auth, market, provider, hub: {} }));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try { await run(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test("HTTP: token login redirects without token, cookie unlocks the page, refresh returns 204", () => withServer(async base => {
  assert.equal((await fetch(`${base}/`)).status, 401);
  assert.equal((await fetch(`${base}/app.js`)).status, 401);

  const jwt = token();
  const login = await fetch(`${base}/?chartWindow=1&token=${jwt}`, { redirect: "manual" });
  assert.equal(login.status, 302);
  assert.equal(login.headers.get("location"), "/?chartWindow=1");
  const cookie = login.headers.get("set-cookie").split(";", 1)[0];
  assert.match(login.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Lax; Max-Age=900/);

  const replay = await fetch(`${base}/?token=${jwt}`, { redirect: "manual" });
  assert.equal(replay.status, 401);

  const page = await fetch(`${base}/`, { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<meta name="phv-website-origins" content="https:\/\/phohoaviet\.com https:\/\/www\.phohoaviet\.com"\/>/);

  const refresh = await fetch(`${base}/auth/refresh`, {
    method: "POST", headers: { cookie, "Content-Type": "application/json" }, body: JSON.stringify({ token: token() })
  });
  assert.equal(refresh.status, 204);
  assert.match(refresh.headers.get("set-cookie"), /^ot_session=/);

  const other = await fetch(`${base}/auth/refresh`, {
    method: "POST", headers: { cookie, "Content-Type": "application/json" }, body: JSON.stringify({ token: token({ sub: "7" }) })
  });
  assert.equal(other.status, 403);

  const bad = await fetch(`${base}/auth/refresh`, {
    method: "POST", headers: { cookie, "Content-Type": "application/json" }, body: JSON.stringify({ token: "garbage" })
  });
  assert.equal(bad.status, 401);
  assert.equal((await fetch(`${base}/`, { headers: { cookie } })).status, 200);
}));

const navigate = (dest, site) => ({ "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": dest, "Sec-Fetch-Site": site });

// Node's fetch() overwrites Sec-Fetch-Mode, so this test sends raw requests.
function raw(base, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(`${base}${path}`, { method, headers }, response => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, text }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

test("HTTP: terminal pages open only inside the website iframe or a same-origin popup (4c)", () => withServer(async base => {
  const login = await raw(base, `/?token=${token()}`, { headers: navigate("iframe", "cross-site") });
  assert.equal(login.status, 302);
  const cookie = login.headers["set-cookie"][0].split(";", 1)[0];

  assert.equal((await raw(base, "/", { headers: { cookie, ...navigate("iframe", "cross-site") } })).status, 200);
  assert.equal((await raw(base, "/?chartWindow=1", { headers: { cookie, ...navigate("document", "same-origin") } })).status, 200);
  // Old browsers without Sec-Fetch-* are allowed.
  assert.equal((await raw(base, "/", { headers: { cookie } })).status, 200);

  for (const site of ["none", "cross-site", "same-site"]) {
    const blocked = await raw(base, "/", { headers: { cookie, ...navigate("document", site) } });
    assert.equal(blocked.status, 403, site);
    assert.match(blocked.text, /href="https:\/\/phohoaviet\.com\/dashboard" target="_top"/);
  }
  // Pasting a token link in a new tab is refused before the token is consumed.
  assert.equal((await raw(base, `/?token=${token()}`, { headers: navigate("document", "none") })).status, 403);

  assert.equal((await raw(base, "/api/v1/session", { headers: { cookie, "Sec-Fetch-Site": "same-origin" } })).status, 200);
  assert.equal((await raw(base, "/api/v1/session", { headers: { cookie, "Sec-Fetch-Site": "same-site" } })).status, 403);
  const refresh = await raw(base, "/auth/refresh", {
    method: "POST", headers: { cookie, "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
    body: JSON.stringify({ token: token() })
  });
  assert.equal(refresh.status, 403);
  // Static assets are not navigations and keep working.
  const script = await raw(base, "/app.js", { headers: { cookie, "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "script", "Sec-Fetch-Site": "same-origin" } });
  assert.equal(script.status, 200);
}));
