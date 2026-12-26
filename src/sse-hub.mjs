import { DEFAULT_SYMBOL } from "./massive.mjs";

function serializeEvent(id, type, data) {
  return `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

// Only option trades are replayed after a reconnect: they are the events a gap would lose
// for good. Quotes, stock ticks and statuses are superseded by the next one, and storing them
// used to fill the whole replay buffer within about a second at the open, so every
// reconnect (one per SSE_MAX_CONNECTION_MS per client) fell back to "resync" and dropped
// the option prints sent while the browser was reconnecting.
const REPLAYED_EVENT_TYPES = new Set(["option_trade"]);

function audienceMatches(client, audience) {
  return (!audience?.symbol || audience.symbol === client.symbol)
    && (!audience?.expiry || audience.expiry === client.expiry);
}

export class SseHub {
  constructor(config) {
    this.config = config;
    this.clients = new Set();
    this.sequence = 0;
    // One replay window per symbol, so a busy symbol does not shorten the window of the other.
    // floor: id of the newest replayable event that has been evicted. A client whose Last-Event-ID
    // is older than this may have missed one, so it must resync instead of replaying.
    this.replays = new Map();
    this.changeHandler = null;
    this.heartbeat = setInterval(() => this.sendHeartbeats(), config.sseHeartbeatMs);
    this.heartbeat.unref?.();
  }

  /** Streams whose session has expired or been revoked are closed at the next heartbeat. */
  setSessionValidator(validator) {
    this.sessionValidator = validator;
  }

  onSubscriptionsChanged(handler) {
    this.changeHandler = handler;
  }

  getSubscriptions() {
    return [...this.clients].map(({ user, symbol, expiry, range }) => ({ userId: user.sub, symbol, expiry, range }));
  }

  countForUser(userId) {
    let count = 0;
    for (const client of this.clients) if (client.user.sub === userId) count++;
    return count;
  }

  assertCapacity(user) {
    if (this.clients.size >= this.config.maxSseClients) throw Object.assign(new Error("Stream capacity reached"), { status: 503 });
    if (this.countForUser(user.sub) >= this.config.maxSseClientsPerUser) throw Object.assign(new Error("Too many open streams"), { status: 429 });
  }

  add(request, response, user, subscription) {
    this.assertCapacity(user);

    const client = {
      request,
      response,
      user,
      symbol: subscription.symbol || DEFAULT_SYMBOL,
      expiry: subscription.expiry,
      range: subscription.range,
      blocked: false,
      queue: [],
      closed: false,
      timer: null
    };
    this.clients.add(client);

    response.on("drain", () => this.flush(client));
    const close = () => this.remove(client);
    request.on("close", close);
    response.on("close", close);
    client.timer = setTimeout(close, this.config.sseMaxConnectionMs);
    client.timer.unref?.();

    response.write(`retry: 3000\n: connected\n\n`);
    const lastId = Number(request.headers["last-event-id"] || 0);
    if (Number.isSafeInteger(lastId) && lastId > 0) this.replayFrom(client, lastId);
    this.sendDirect(client, "ready", {
      connectedAt: Date.now(),
      symbol: client.symbol,
      expiry: client.expiry,
      range: client.range
    });
    this.changeHandler?.();
    return client;
  }

  remove(client) {
    if (!client || client.closed) return;
    client.closed = true;
    clearTimeout(client.timer);
    this.clients.delete(client);
    try { client.response.end(); } catch {}
    this.changeHandler?.();
  }

  publish(type, data, audience = null) {
    const id = ++this.sequence;
    // Serialize once for every subscriber instead of once per client.
    const chunk = serializeEvent(id, type, data);
    if (REPLAYED_EVENT_TYPES.has(type)) {
      const replay = this.replayFor(audience?.symbol);
      replay.entries.push({ id, chunk, audience });
      if (replay.entries.length > this.config.sseReplaySize) replay.floor = replay.entries.shift().id;
    }
    for (const client of this.clients) {
      if (audienceMatches(client, audience)) this.enqueue(client, chunk);
    }
  }

  sendDirect(client, type, data) {
    this.enqueue(client, serializeEvent(++this.sequence, type, data));
  }

  replayFor(symbol = DEFAULT_SYMBOL) {
    if (!this.replays.has(symbol)) this.replays.set(symbol, { entries: [], floor: 0 });
    return this.replays.get(symbol);
  }

  replayFrom(client, lastId) {
    const replay = this.replayFor(client.symbol);
    if (lastId < replay.floor) {
      this.sendDirect(client, "resync", { reason: "replay-window-expired" });
      return;
    }
    for (const entry of replay.entries) {
      if (entry.id > lastId && audienceMatches(client, entry.audience)) this.enqueue(client, entry.chunk);
    }
  }

  enqueue(client, chunk) {
    if (client.closed) return;
    if (client.blocked) {
      if (client.queue.length >= this.config.maxSseQueue) {
        this.remove(client);
        return;
      }
      client.queue.push(chunk);
      return;
    }
    try {
      client.blocked = !client.response.write(chunk);
    } catch {
      this.remove(client);
    }
  }

  flush(client) {
    if (client.closed) return;
    client.blocked = false;
    while (client.queue.length && !client.blocked) {
      const chunk = client.queue.shift();
      try { client.blocked = !client.response.write(chunk); }
      catch { this.remove(client); return; }
    }
  }

  sendHeartbeats() {
    for (const client of [...this.clients]) {
      if (this.sessionValidator && !this.sessionValidator(client.user)) {
        this.remove(client);
        continue;
      }
      this.enqueue(client, `: heartbeat ${Date.now()}\n\n`);
    }
  }

  close() {
    clearInterval(this.heartbeat);
    for (const client of [...this.clients]) this.remove(client);
  }
}
