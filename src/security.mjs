import crypto from "node:crypto";

export const SESSION_COOKIE = "ot_session";
const CLOCK_TOLERANCE_SECONDS = 30;
// Website tokens default to iat + 120 s; anything far longer is rejected so the jti store stays bounded.
const MAX_TOKEN_LIFETIME_SECONDS = 600;

function authError(message, status = 401) {
  return Object.assign(new Error(message), { status });
}

function hmac(data, secret) {
  return crypto.createHmac("sha256", secret).update(data).digest("base64url");
}

function constantTimeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function decodeJson(segment) {
  try {
    const value = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Signs an HS256 JWT. Used by tests and local tooling; the website signs real tokens. */
export function signJwt(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.${hmac(`${header}.${body}`, secret)}`;
}

/** Verifies the signature and algorithm of an HS256 JWT and returns its payload. */
export function verifyJwt(token, secret) {
  if (typeof token !== "string" || token.length > 8192) throw authError("Invalid token");
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some(part => !part)) throw authError("Invalid token");
  const [encodedHeader, encodedPayload, supplied] = parts;
  const header = decodeJson(encodedHeader);
  // Only HS256 is accepted: "none" and every other algorithm are rejected before the signature check.
  if (!header || header.alg !== "HS256") throw authError("Invalid token");
  if (!constantTimeEqual(supplied, hmac(`${encodedHeader}.${encodedPayload}`, secret))) throw authError("Invalid token");
  const payload = decodeJson(encodedPayload);
  if (!payload) throw authError("Invalid token");
  return payload;
}

export function parseCookies(header = "") {
  const cookies = Object.create(null);
  for (const item of String(header).split(";")) {
    const index = item.indexOf("=");
    if (index < 1) continue;
    const name = item.slice(0, index).trim();
    try {
      cookies[name] = decodeURIComponent(item.slice(index + 1).trim());
    } catch {
      // Ignore malformed cookies.
    }
  }
  return cookies;
}

function audienceMatches(aud, expected) {
  return Array.isArray(aud) ? aud.includes(expected) : aud === expected;
}

export class AuthService {
  constructor(config) {
    this.config = config;
    this.usedJtis = new Map();
    // Sessions live only in this process. A restart signs everyone out; the website
    // re-issues a token within 5 minutes (or on the next dashboard load).
    this.sessions = new Map();
    this.lastPrune = 0;
  }

  get ttlMs() {
    return this.config.sessionTtlSeconds * 1000;
  }

  /** Validates a website token (section 3) and consumes its jti. Returns { sub }. */
  consumeToken(token) {
    if (this.config.authMode !== "sso") throw authError("Token login is disabled", 404);
    const claims = verifyJwt(token, this.config.ssoSecret);
    const now = Math.floor(Date.now() / 1000);
    if (!audienceMatches(claims.aud, this.config.ssoAudience)) throw authError("Invalid token");
    if (this.config.ssoIssuer && claims.iss !== this.config.ssoIssuer) throw authError("Invalid token");
    if (typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 200) throw authError("Invalid token");
    if (!Number.isInteger(claims.exp) || claims.exp + CLOCK_TOLERANCE_SECONDS <= now) throw authError("Expired token");
    if (claims.exp > now + MAX_TOKEN_LIFETIME_SECONDS) throw authError("Invalid token");
    if (claims.iat != null && (!Number.isInteger(claims.iat) || claims.iat > now + CLOCK_TOLERANCE_SECONDS)) throw authError("Invalid token");
    if (typeof claims.jti !== "string" || claims.jti.length < 8 || claims.jti.length > 200) throw authError("Invalid token");
    this.prune();
    if (this.usedJtis.has(claims.jti)) throw authError("Token has already been used");
    this.usedJtis.set(claims.jti, (claims.exp + CLOCK_TOLERANCE_SECONDS) * 1000);
    return { sub: claims.sub };
  }

  createSession(sub) {
    const id = crypto.randomBytes(32).toString("base64url");
    this.sessions.set(id, { sub, expiresAt: Date.now() + this.ttlMs });
    return id;
  }

  /** GET ?token=… : validates the token and opens a new 15-minute session. */
  login(token) {
    const { sub } = this.consumeToken(token);
    return this.createSession(sub);
  }

  /**
   * POST /auth/refresh: validates the token, then extends the current session if it
   * belongs to the same customer (403 otherwise) or creates a new one if it has expired.
   */
  refresh(token, request) {
    const { sub } = this.consumeToken(token);
    const id = this.sessionIdFrom(request);
    const session = id ? this.activeSession(id) : null;
    if (session) {
      if (session.sub !== sub) throw authError("Token belongs to a different customer", 403);
      session.expiresAt = Date.now() + this.ttlMs;
      return id;
    }
    return this.createSession(sub);
  }

  sessionIdFrom(request) {
    const id = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    return typeof id === "string" && id.length > 0 && id.length <= 200 ? id : null;
  }

  activeSession(id) {
    const session = this.sessions.get(id);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(id);
      return null;
    }
    return session;
  }

  /** True while the session behind an authorized user is still valid (used to close SSE streams). */
  isActive(user) {
    if (this.config.authMode === "none") return true;
    return Boolean(user?.sessionId && this.activeSession(user.sessionId));
  }

  authorize(request) {
    if (this.config.authMode === "none") return { sub: "local-development", roles: ["developer"] };
    const id = this.sessionIdFrom(request);
    const session = id ? this.activeSession(id) : null;
    return session ? { sub: session.sub, roles: [], sessionId: id } : null;
  }

  cookie(id) {
    const secure = this.config.secureCookies ? "; Secure" : "";
    return `${SESSION_COOKIE}=${encodeURIComponent(id)}; Path=/; HttpOnly${secure}; SameSite=Lax; Max-Age=${this.config.sessionTtlSeconds}`;
  }

  prune() {
    const now = Date.now();
    if (now - this.lastPrune < 30_000) return;
    this.lastPrune = now;
    for (const [jti, expiry] of this.usedJtis) if (expiry <= now) this.usedJtis.delete(jti);
    for (const [id, session] of this.sessions) if (session.expiresAt <= now) this.sessions.delete(id);
  }
}

export function createSecurityHeaders(config, contentType = "") {
  const origins = config.websiteOrigins || [];
  const frameAncestors = origins.length ? `'self' ${origins.join(" ")}` : "'none'";
  const headers = {
    "Content-Security-Policy": `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors ${frameAncestors}`,
    // Must stay unsafe-none: the Chart popup is a top-level terminal page whose opener lives inside
    // the website's iframe. Any stricter value puts the popup in a new browsing-context group, so
    // window.opener becomes null and the popup runs a second, independent chart (double load, lag).
    "Cross-Origin-Opener-Policy": "unsafe-none",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff"
  };
  if (config.production) headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains";
  if (contentType) headers["Content-Type"] = contentType;
  return headers;
}
