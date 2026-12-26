import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { SseHub } from "../src/sse-hub.mjs";

function fakeStream(lastEventId) {
  const request = new EventEmitter();
  request.headers = lastEventId ? { "last-event-id": String(lastEventId) } : {};
  const response = new EventEmitter();
  response.chunks = [];
  response.write = chunk => { response.chunks.push(chunk); return true; };
  response.end = () => {};
  return { request, response };
}
const events = response => response.chunks.join("").split("\n\n")
  .map(block => ({ id: Number(/^id: (\d+)$/m.exec(block)?.[1]), type: /^event: (.+)$/m.exec(block)?.[1] }))
  .filter(event => event.type);
function hub(replaySize = 3) {
  const instance = new SseHub({ sseHeartbeatMs: 60_000, sseMaxConnectionMs: 60_000, sseReplaySize: replaySize, maxSseQueue: 200, maxSseClients: 10, maxSseClientsPerUser: 5 });
  return instance;
}
const user = { sub: "customer-1" };

test("a reconnect replays missed option trades even after many quotes and ticks", t => {
  const sse = hub();
  t.after(() => sse.close());
  const first = fakeStream();
  sse.add(first.request, first.response, user, { expiry: "2030-01-04", range: 10 });
  sse.publish("option_trade", { n: 1 }, { expiry: "2030-01-04" });
  const lastSeen = Math.max(...events(first.response).map(event => event.id));
  sse.remove([...sse.clients][0]);
  for (let i = 0; i < 50; i++) sse.publish("stock_tick", { price: i });
  sse.publish("option_trade", { n: 2 }, { expiry: "2030-01-04" });
  sse.publish("option_trade", { n: 3 }, { expiry: "2030-01-05" }); // other expiry: not for this client
  const again = fakeStream(lastSeen);
  sse.add(again.request, again.response, user, { expiry: "2030-01-04", range: 10 });
  const types = events(again.response).map(event => event.type);
  assert.deepEqual(types.filter(type => type !== "ready"), ["option_trade"]);
  assert.ok(again.response.chunks.join("").includes('"n":2'));
});

test("a reconnect older than the replay window asks the client to resync", t => {
  const sse = hub(2);
  t.after(() => sse.close());
  for (let i = 0; i < 5; i++) sse.publish("option_trade", { n: i }, { expiry: "2030-01-04" });
  const late = fakeStream(1);
  sse.add(late.request, late.response, user, { expiry: "2030-01-04", range: 10 });
  assert.deepEqual(events(late.response).map(event => event.type), ["resync", "ready"]);
});

test("an event is serialized once and shared by every subscriber", t => {
  const sse = hub();
  t.after(() => sse.close());
  const a = fakeStream(), b = fakeStream();
  sse.add(a.request, a.response, user, { expiry: "2030-01-04", range: 10 });
  sse.add(b.request, b.response, { sub: "customer-2" }, { expiry: "2030-01-04", range: 10 });
  sse.publish("stock_tick", { price: 1 });
  assert.equal(a.response.chunks.at(-1), b.response.chunks.at(-1));
  assert.match(a.response.chunks.at(-1), /^id: \d+\nevent: stock_tick\ndata: \{"price":1\}\n\n$/);
});

test("a viewer receives and replays only the symbol being watched", t => {
  const sse = hub(2);
  t.after(() => sse.close());
  const expiry = "2030-01-04";
  const old = fakeStream(), qqq = fakeStream();
  sse.add(old.request, old.response, user, { expiry, range: 10 }); // no symbol: page loaded before the update
  sse.add(qqq.request, qqq.response, user, { symbol: "QQQ", expiry, range: 10 });
  sse.publish("option_trade", { n: "q1" }, { symbol: "QQQ", expiry });
  const lastSeen = Math.max(...events(qqq.response).map(event => event.id));
  sse.remove([...sse.clients][1]);
  sse.publish("option_trade", { n: "q2" }, { symbol: "QQQ", expiry });
  for (let i = 0; i < 10; i++) sse.publish("option_trade", { n: `s${i}` }, { symbol: "SPY", expiry });
  assert.equal(old.response.chunks.join("").includes('"n":"q'), false);
  assert.ok(old.response.chunks.join("").includes('"n":"s9"'));
  const again = fakeStream(lastSeen);
  sse.add(again.request, again.response, user, { symbol: "QQQ", expiry, range: 10 });
  const text = again.response.chunks.join("");
  assert.ok(text.includes('"n":"q2"') && !text.includes('"n":"s') && !text.includes("resync"));
});
