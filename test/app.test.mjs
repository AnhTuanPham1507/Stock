import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { AuthService } from "../src/security.mjs";
import { createRequestHandler } from "../src/app.mjs";

async function withServer(run) {
  const config = loadConfig({ NODE_ENV: "development", FLOW_AUTH_MODE: "none" });
  const auth = new AuthService(config);
  const market = {
    getBootstrap: async expiry => ({ schemaVersion: 1, expiry, stock: { price: 500 }, chain: [] }),
    getCandles: async () => ({ results: [] })
  };
  const provider = { status: { stocks: "live", options: "live" }, syncSubscriptions() {} };
  const hub = { add() {}, sendDirect() {} };
  const server = http.createServer(createRequestHandler({ config, auth, market, provider, hub }));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try { await run(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test("serves the migrated dashboard with security headers", () => withServer(async base => {
  const response = await fetch(`${base}/`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-security-policy"), /connect-src 'self'/);
  assert.match(await response.text(), /\/app\.js/);
}));

test("validates bootstrap expiration", () => withServer(async base => {
  const invalid = await fetch(`${base}/api/v1/bootstrap?expiry=not-a-date`);
  assert.equal(invalid.status, 400);
  const valid = await fetch(`${base}/api/v1/bootstrap?expiry=2030-01-04`);
  assert.equal(valid.status, 200);
}));

async function withHandler({ env = {}, market }, run) {
  const config = loadConfig({ NODE_ENV: "development", FLOW_AUTH_MODE: "none", ...env });
  const auth = new AuthService(config);
  const provider = { status: { stocks: "live", options: "live" }, syncs: 0, syncSubscriptions() { this.syncs++; } };
  const hub = { add() {}, sendDirect() {} };
  const server = http.createServer(createRequestHandler({ config, auth, market, provider, hub }));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try { await run(`http://127.0.0.1:${server.address().port}`, provider); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test("keeps window.opener for the Chart popup (COOP unsafe-none)", () => withServer(async base => {
  const response = await fetch(`${base}/`);
  assert.equal(response.headers.get("cross-origin-opener-policy"), "unsafe-none");
}));

test("shares one bootstrap build across concurrent and repeated polls", async () => {
  let builds = 0;
  const market = {
    getBootstrap: async expiry => {
      builds++;
      await new Promise(resolve => setTimeout(resolve, 30));
      return { schemaVersion: 1, expiry, chain: Array.from({ length: 200 }, (_, i) => ({ strike: i })) };
    },
    getCandles: async () => ({ results: [] })
  };
  await withHandler({ market }, async (base, provider) => {
    const url = `${base}/api/v1/bootstrap?expiry=2030-01-04`;
    const responses = await Promise.all(Array.from({ length: 20 }, () => fetch(url)));
    assert.equal(builds, 1);
    assert.equal(provider.syncs, 1);
    const statuses = responses.map(r => r.headers.get("x-app-cache"));
    assert.equal(statuses.filter(s => s === "MISS").length, 1);
    for (const r of responses) assert.equal((await r.json()).chain.length, 200);
    const again = await fetch(url);
    assert.equal(again.headers.get("x-app-cache"), "HIT");
    assert.equal(again.headers.get("content-encoding"), "gzip");   // fetch sends Accept-Encoding: gzip
    assert.equal(again.headers.get("cache-control"), "no-store");
    assert.equal((await again.json()).expiry, "2030-01-04");
    const other = await fetch(`${base}/api/v1/bootstrap?expiry=2030-01-11`);
    assert.equal(other.headers.get("x-app-cache"), "MISS");
    assert.equal(builds, 2);
  });
});

test("does not cache failed bootstrap builds", async () => {
  let builds = 0;
  const market = {
    getBootstrap: async expiry => {
      if (++builds === 1) throw Object.assign(new Error("upstream down"), { status: 502 });
      return { schemaVersion: 1, expiry, chain: [] };
    },
    getCandles: async () => ({ results: [] })
  };
  await withHandler({ market }, async base => {
    const url = `${base}/api/v1/bootstrap?expiry=2030-01-04`;
    assert.equal((await fetch(url)).status, 502);
    assert.equal((await fetch(url)).status, 200);
  });
});

test("API_RESPONSE_CACHE_MS=0 disables the shared cache", async () => {
  let builds = 0;
  const market = { getBootstrap: async expiry => { builds++; return { expiry }; }, getCandles: async () => ({ results: [] }) };
  await withHandler({ env: { API_RESPONSE_CACHE_MS: "0" }, market }, async base => {
    const url = `${base}/api/v1/bootstrap?expiry=2030-01-04`;
    assert.equal((await fetch(url)).headers.get("x-app-cache"), "BYPASS");
    await fetch(url);
    assert.equal(builds, 2);
  });
});

test("cached API still requires a session for every client", async () => {
  let builds = 0;
  const market = { getBootstrap: async expiry => { builds++; return { expiry }; }, getCandles: async () => ({ results: [] }) };
  const env = { FLOW_AUTH_MODE: "sso", TERMINAL_SHARED_SECRET: "x".repeat(32) };
  await withHandler({ env, market }, async base => {
    const bootstrap = await fetch(`${base}/api/v1/bootstrap?expiry=2030-01-04`);
    assert.equal(bootstrap.status, 401);
    const candles = await fetch(`${base}/api/v1/candles?from=2030-01-01&to=2030-01-04`);
    assert.equal(candles.status, 401);
    assert.equal(builds, 0);
  });
});
