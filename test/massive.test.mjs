import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { isValidDate, isValidExpiry, MarketDataService, MassiveProvider, parseOptionSymbol, UpstreamError } from "../src/massive.mjs";

test("expiration and option symbols are strictly validated", () => {
  assert.equal(isValidExpiry("2030-01-04"), true);
  assert.equal(isValidExpiry("2030-01-05"), false);
  assert.equal(isValidDate("2030-02-29"), false);
  assert.deepEqual(parseOptionSymbol("O:SPY300104C00500000"), {
    underlying: "SPY", expiry: "2030-01-04", side: "call", strike: 500
  });
  assert.equal(parseOptionSymbol("O:QQQ300104P00400000").underlying, "QQQ");
  assert.equal(parseOptionSymbol("O:OTHER300104C00500000"), null);
});

test("desired option subscriptions are range-filtered and capped", () => {
  const config = { maxOptionContracts: 2 };
  const market = new MarketDataService(config);
  market.updateStock("SPY", 500, "ws");
  market.chains.set("SPY:2030-01-04", { results: [499, 500, 501].flatMap(strike => [
    { details: { ticker: `O:SPY300104C${String(strike * 1000).padStart(8, "0")}`, strike_price: strike, contract_type: "call" } }
  ]) });
  assert.deepEqual(market.desiredOptionContracts([{ expiry: "2030-01-04", range: 2 }]), [
    "O:SPY300104C00500000", "O:SPY300104C00499000"
  ]);
});

test("an Options access denial preserves a working Stocks bootstrap", async () => {
  const market = new MarketDataService({});
  market.getStockSnapshot = async () => { market.updateStock("SPY", 500, "rest"); return market.stocks.get("SPY"); };
  market.getOptionChain = async () => { throw new UpstreamError("Options snapshot is not entitled", 403); };
  const result = await market.getBootstrap("2030-01-04");
  assert.equal(result.stock.price, 500);
  assert.deepEqual(result.chain, []);
  assert.equal(result.optionsError.status, 403);
});

test("a zeroed pre-market / holiday day bar falls back to the previous close", async () => {
  const market = new MarketDataService({ restCacheMs: 2500 });
  market.requestJson = async () => ({ ticker: { day: { c: 0 }, lastTrade: { p: 0 }, min: { c: 0 }, prevDay: { c: 598.12 } } });
  const stock = await market.getStockSnapshot();
  assert.equal(stock.price, 598.12);
  assert.equal(stock.previousClose, 598.12);
});

test("simultaneous Stocks and Options failures remain visible", async () => {
  const market = new MarketDataService({});
  market.getStockSnapshot = async () => { throw new UpstreamError("Stocks connection failed", 502); };
  market.getOptionChain = async () => { throw new UpstreamError("Options denied", 403); };
  await assert.rejects(market.getBootstrap("2030-01-04"), /Stocks connection failed/);
});

test("Options permissions are retried at most once a minute after a denial", async () => {
  const market = new MarketDataService({restCacheMs:2500,maxOptionChainPages:1});
  let requests=0;
  market.requestJson=async()=>{requests++;throw new UpstreamError("Not entitled",403);};
  await assert.rejects(market.getOptionChain("2030-01-04"), /Not entitled/);
  await assert.rejects(market.getOptionChain("2030-01-07"), /Not entitled/);
  assert.equal(requests,1);
  market.optionsDenied.clear();
  await assert.rejects(market.getOptionChain("2030-01-04"), /Not entitled/);
  assert.equal(requests,2);
});

test("a failed WebSocket handshake is silent by default and schedules one reconnect", t => {
  const WebSocket = globalThis.WebSocket;
  const socketError = message => Object.assign(new Event("error"), { error: new Error(message) });
  globalThis.WebSocket = class extends EventTarget {
    readyState = 0;
    closeCalls = 0;

    close() {
      if (++this.closeCalls === 1) this.dispatchEvent(socketError("Connection was closed before it was established."));
    }
  };
  t.after(() => { globalThis.WebSocket = WebSocket; });

  const warnings = t.mock.method(console, "warn", () => {});
  const info = t.mock.method(console, "info", () => {});
  const config = loadConfig({ MASSIVE_STOCKS_API_KEY: "test-key" });
  const provider = new MassiveProvider(config, { publish() {} }, new MarketDataService(config));
  t.after(() => provider.stop());
  provider.connect("stocks");
  const socket = provider.sockets.stocks;

  socket.dispatchEvent(socketError("Received network error or non-101 status code."));
  const retry = provider.reconnectTimers.stocks;
  socket.dispatchEvent(new Event("close"));

  assert.ok(retry);
  assert.equal(provider.reconnectTimers.stocks, retry);
  assert.equal(socket.closeCalls, 0);
  assert.equal(provider.sockets.stocks, null);
  assert.equal(provider.status.stocks, "reconnecting");
  assert.equal(warnings.mock.callCount(), 0);
  assert.equal(info.mock.callCount(), 0);
});

test("each option trade carries the NBBO prevailing when it printed", t => {
  const published = [];
  const config = loadConfig({});
  const provider = new MassiveProvider(config, { publish: (type, data) => published.push({ type, data }) }, new MarketDataService(config));
  t.after(() => provider.stop());
  const sym = "O:SPY300104C00500000";
  provider.handleOption({ ev: "Q", sym, bp: 1.00, ap: 1.10, t: 1000 });
  provider.handleOption({ ev: "Q", sym, bp: 1.20, ap: 1.30, t: 1050 });
  // Both quotes are still waiting in the 100 ms batch when the trade arrives.
  provider.handleOption({ ev: "T", sym, p: 1.30, s: 10, t: 1060, q: 1 });
  provider.handleOption({ ev: "T", sym, p: 1.10, s: 10, t: 1020, q: 2 }); // printed before the second quote
  provider.handleOption({ ev: "T", sym: "O:SPY300104P00500000", p: 1, s: 1, t: 1060, q: 3 });
  const trades = published.filter(event => event.type === "option_trade").map(event => event.data);
  assert.deepEqual([trades[0].bp, trades[0].ap, trades[0].qt], [1.20, 1.30, 1050]);
  assert.deepEqual([trades[1].bp, trades[1].ap, trades[1].qt], [1.00, 1.10, 1000]);
  assert.equal(trades[2].bp, undefined, "no quote seen for this contract yet");
  assert.equal(published.some(event => event.type === "option_quote_batch"), false, "quotes are still batched");
});

test("SPY quotes are coalesced to the latest one per flush window", async t => {
  const published = [];
  const config = loadConfig({});
  const provider = new MassiveProvider(config, { publish: (type, data) => published.push({ type, data }) }, new MarketDataService(config));
  t.after(() => provider.stop());
  for (let i = 0; i < 50; i++) provider.handleStock({ ev: "Q", sym: "SPY", bp: 500 + i / 100, ap: 500.02 + i / 100, t: i });
  assert.equal(published.length, 0);
  await new Promise(resolve => setTimeout(resolve, 300));
  const quotes = published.filter(event => event.type === "stock_quote");
  assert.equal(quotes.length, 1);
  assert.equal(quotes[0].data.bid, 500.49);
});

const contract = (symbol, strike) => ({ details: {
  ticker: `O:${symbol}300104C${String(strike * 1000).padStart(8, "0")}`, strike_price: strike, contract_type: "call"
} });

test("each symbol filters around its own price and gets a fair share of the contract cap", () => {
  const market = new MarketDataService({ maxOptionContracts: 4 });
  market.updateStock("SPY", 700, "ws");
  market.updateStock("QQQ", 600, "ws");
  market.chains.set("SPY:2030-01-04", { results: [698, 699, 700, 701, 702].map(strike => contract("SPY", strike)) });
  market.chains.set("QQQ:2030-01-04", { results: [600, 601, 650].map(strike => contract("QQQ", strike)) });
  const desired = market.desiredOptionContracts([
    { symbol: "SPY", expiry: "2030-01-04", range: 0 }, { symbol: "QQQ", expiry: "2030-01-04", range: 10 }
  ]);
  assert.equal(desired.length, 4);
  assert.deepEqual(desired.filter(symbol => symbol.startsWith("O:QQQ")), ["O:QQQ300104C00600000", "O:QQQ300104C00601000"]);
});

test("QQQ requests never reuse SPY data, and a QQQ denial leaves SPY working", async () => {
  const market = new MarketDataService({ restCacheMs: 2500, maxOptionChainPages: 1, maxOptionChainResults: 100, restBaseUrl: "https://api.massive.com" });
  const paths = [];
  market.requestJson = async path => {
    paths.push(path);
    if (path.includes("/snapshot/options/QQQ")) throw new UpstreamError("QQQ not entitled", 403);
    if (path.includes("/snapshot/options/SPY")) return { results: [contract("SPY", 700), contract("QQQ", 600)] };
    if (path.includes("/aggs/")) return { results: [] };
    return { ticker: { day: { c: path.endsWith("QQQ") ? 600 : 700 } } };
  };
  const qqq = await market.getBootstrap("2030-01-04", "QQQ");
  assert.deepEqual([qqq.symbol, qqq.stock.price, qqq.optionsError.status], ["QQQ", 600, 403]);
  const spy = await market.getBootstrap("2030-01-04", "SPY");
  assert.deepEqual([spy.symbol, spy.stock.price, spy.optionsError], ["SPY", 700, null]);
  assert.ok(spy.chain.every(item => item.details.ticker.startsWith("O:SPY")));
  await market.getCandles("2030-01-02", "2030-01-04", "SPY");
  await market.getCandles("2030-01-02", "2030-01-04", "QQQ");
  assert.equal(paths.filter(path => path.includes("/aggs/ticker/QQQ/")).length, 1);
});

test("live stock and option events are addressed to viewers of that symbol", async t => {
  const published = [];
  const config = loadConfig({});
  const provider = new MassiveProvider(config, { publish: (type, data, audience) => published.push({ type, data, audience }) }, new MarketDataService(config));
  t.after(() => provider.stop());
  provider.handleStock({ ev: "T", sym: "QQQ", p: 600, t: 1 });
  provider.handleStock({ ev: "T", sym: "IWM", p: 200, t: 1 });
  provider.handleStock({ ev: "Q", sym: "SPY", bp: 700, ap: 700.02, t: 1 });
  provider.handleStock({ ev: "Q", sym: "QQQ", bp: 600, ap: 600.02, t: 1 });
  provider.handleOption({ ev: "Q", sym: "O:SPY300104C00700000", bp: 1, ap: 1.1, t: 1 });
  provider.handleOption({ ev: "Q", sym: "O:QQQ300104C00600000", bp: 2, ap: 2.1, t: 1 });
  provider.handleOption({ ev: "T", sym: "O:QQQ300104C00600000", p: 2.1, s: 5, t: 2, q: 1 });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(provider.market.stocks.get("QQQ").price, 600);
  assert.equal(provider.market.stocks.has("SPY"), false);
  assert.deepEqual(published.filter(event => event.type === "stock_tick").map(event => event.audience), [{ symbol: "QQQ" }]);
  const quotes = published.filter(event => event.type === "stock_quote");
  assert.deepEqual(quotes.map(event => [event.audience.symbol, event.data.bid]), [["SPY", 700], ["QQQ", 600]]);
  for (const event of published.filter(item => item.type === "option_quote_batch"))
    assert.ok(event.data.every(quote => quote.sym.startsWith(`O:${event.audience.symbol}`)));
  assert.deepEqual(published.find(event => event.type === "option_trade").audience, { symbol: "QQQ", expiry: "2030-01-04" });
});
