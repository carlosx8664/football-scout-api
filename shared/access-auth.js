/**
 * Cloudflare Access verification for the `/api/*` Pages Functions.
 *
 * Access sits in front of the whole site and already blocks unauthenticated requests at the edge.
 * This guard re-checks every API request inside the app, so a misconfigured or disabled Access
 * application can never leave the wallets and ledger open:
 *
 *   1. OPTIONS is answered here and never reaches a handler. A preflight is approved only for an
 *      allow-listed extension origin, method and header set; it carries no data, so it cannot
 *      act as an authentication bypass.
 *   2. Local dev may skip the check only with ACCESS_DEV_BYPASS=1 on a loopback host.
 *   3. Missing configuration fails closed (503).
 *   4. Every other request needs a valid `Cf-Access-Jwt-Assertion`: RS256 signature against the
 *      team's published keys, matching issuer and audience, and a live exp/nbf window.
 *
 * Environment:
 *   ACCESS_TEAM_DOMAIN       e.g. "myteam.cloudflareaccess.com"
 *   ACCESS_AUD               the Access application's AUD tag (comma-separated for several)
 *   ACCESS_ALLOWED_ORIGINS   comma-separated chrome-extension://<id> origins allowed by CORS
 *   ACCESS_DEV_BYPASS        "1" to skip the check, honoured on localhost only
 */

const JWT_HEADER = "Cf-Access-Jwt-Assertion";
/** Published keys are re-read at least this often. */
const KEY_TTL_MS = 60 * 60 * 1000;
/** An unfamiliar key id triggers a refetch, but never more than once per this window. */
const REFRESH_COOLDOWN_MS = 30 * 1000;
const CERTS_TIMEOUT_MS = 5000;
const CLOCK_LEEWAY_SECONDS = 60;
/** Access tokens are a few KB; anything far larger is not one. */
const MAX_TOKEN_LENGTH = 16 * 1024;

const PREFLIGHT_METHODS = new Set(["GET", "POST"]);
const PREFLIGHT_HEADERS = new Set(["content-type", "cf-access-client-id", "cf-access-client-secret"]);
const PREFLIGHT_MAX_AGE_SECONDS = 600;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Chrome extension ids are 32 characters from a-p. Anything else is never a CORS origin. */
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
const TEAM_DOMAIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

class KeysUnavailableError extends Error {}

function list(value) {
  return String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Reads and validates the guard's configuration; `null` fields mean "not configured". */
export function readConfig(env) {
  const team = String(env?.ACCESS_TEAM_DOMAIN ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");

  return {
    team: TEAM_DOMAIN.test(team) ? team : null,
    audiences: list(env?.ACCESS_AUD),
    allowedOrigins: new Set(list(env?.ACCESS_ALLOWED_ORIGINS).filter((origin) => EXTENSION_ORIGIN.test(origin))),
    devBypass: String(env?.ACCESS_DEV_BYPASS ?? "").trim() === "1",
  };
}

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** Adds the CORS headers for an allow-listed origin. Never `*`, never credentials. */
function withCors(response, origin) {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.append("Vary", "Origin");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function preflight(request, config) {
  const origin = request.headers.get("Origin");
  const method = (request.headers.get("Access-Control-Request-Method") ?? "").trim().toUpperCase();
  const requested = list(request.headers.get("Access-Control-Request-Headers")).map((name) =>
    name.toLowerCase(),
  );

  const allowed =
    origin !== null &&
    config.allowedOrigins.has(origin) &&
    PREFLIGHT_METHODS.has(method) &&
    requested.every((name) => PREFLIGHT_HEADERS.has(name));

  if (!allowed) return new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });

  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": [...PREFLIGHT_METHODS].join(", "),
      "Access-Control-Allow-Headers": [...PREFLIGHT_HEADERS].join(", "),
      "Access-Control-Max-Age": String(PREFLIGHT_MAX_AGE_SECONDS),
      Vary: "Origin",
    },
  });
}

function base64UrlBytes(segment) {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw new Error("bad base64url");
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function base64UrlJson(segment) {
  const value = JSON.parse(decoder.decode(base64UrlBytes(segment)));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
  return value;
}

async function importKeys(payload) {
  const keys = new Map();
  for (const jwk of Array.isArray(payload?.keys) ? payload.keys : []) {
    if (jwk?.kty !== "RSA" || typeof jwk.kid !== "string" || !jwk.kid) continue;
    if (jwk.alg !== undefined && jwk.alg !== "RS256") continue;
    try {
      const key = await crypto.subtle.importKey(
        "jwk",
        { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      keys.set(jwk.kid, key);
    } catch {
      // One malformed entry must not discard the rest of the key set.
    }
  }
  return keys;
}

/**
 * Builds the Pages `onRequest` handler. `fetchImpl` and `now` exist so tests can supply the
 * certs endpoint and the clock; production uses the globals.
 */
export function createAccessGuard({ fetchImpl = (...args) => fetch(...args), now = () => Date.now() } = {}) {
  /** team -> { keys: Map<kid, CryptoKey>, fetchedAt, attemptedAt } */
  const cache = new Map();
  /** team -> in-flight refresh, so concurrent requests share one fetch. */
  const inflight = new Map();

  async function refreshKeys(team) {
    const pending = inflight.get(team);
    if (pending) return pending;

    const run = (async () => {
      const previous = cache.get(team);
      const attemptedAt = now();
      try {
        const response = await fetchImpl(`https://${team}/cdn-cgi/access/certs`, {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(CERTS_TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`certs HTTP ${response.status}`);
        const keys = await importKeys(await response.json());
        if (keys.size === 0) throw new Error("certs response had no usable keys");
        const entry = { keys, fetchedAt: attemptedAt, attemptedAt };
        cache.set(team, entry);
        return entry;
      } catch {
        // Keep serving the last good key set through a transient failure; with none, fail closed.
        const entry = previous
          ? { ...previous, attemptedAt }
          : { keys: new Map(), fetchedAt: 0, attemptedAt };
        cache.set(team, entry);
        return entry;
      }
    })();

    inflight.set(team, run);
    try {
      return await run;
    } finally {
      inflight.delete(team);
    }
  }

  async function keyFor(team, kid) {
    let entry = cache.get(team);
    const time = now();
    const stale = !entry || time - entry.fetchedAt >= KEY_TTL_MS;
    const unknown = !entry || !entry.keys.has(kid);
    const coolingDown = entry && time - entry.attemptedAt < REFRESH_COOLDOWN_MS;

    // Rotation: an unfamiliar kid is usually a freshly published key, so refetch once — but the
    // cooldown stops a stream of random kids from turning into a stream of certs requests.
    if ((stale || unknown) && !coolingDown) entry = await refreshKeys(team);

    if (!entry || entry.keys.size === 0) throw new KeysUnavailableError();
    return entry.keys.get(kid) ?? null;
  }

  /** Returns null when the token is valid, otherwise a short reason code (never token content). */
  async function verify(token, config) {
    if (!token || token.length > MAX_TOKEN_LENGTH) return "missing-or-oversized";

    const parts = token.split(".");
    if (parts.length !== 3 || parts.some((part) => !part)) return "malformed";

    let header;
    let payload;
    let signature;
    try {
      header = base64UrlJson(parts[0]);
      payload = base64UrlJson(parts[1]);
      signature = base64UrlBytes(parts[2]);
    } catch {
      return "malformed";
    }

    if (header.alg !== "RS256") return "algorithm";
    if (typeof header.kid !== "string" || !header.kid) return "kid";

    const key = await keyFor(config.team, header.kid);
    if (!key) return "unknown-key";

    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      signature,
      encoder.encode(`${parts[0]}.${parts[1]}`),
    );
    if (!valid) return "signature";

    // A valid signature only proves Access issued the token, not that it was issued for this app.
    if (payload.iss !== `https://${config.team}`) return "issuer";

    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audiences.some((aud) => typeof aud === "string" && config.audiences.includes(aud))) {
      return "audience";
    }

    const seconds = now() / 1000;
    if (typeof payload.exp !== "number" || payload.exp + CLOCK_LEEWAY_SECONDS <= seconds) return "expired";
    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== "number" || payload.nbf - CLOCK_LEEWAY_SECONDS > seconds) {
        return "not-yet-valid";
      }
    }

    return null;
  }

  return async function onRequest(context) {
    const { request, env } = context;
    const config = readConfig(env);

    // 1. Preflight: answered here, never forwarded to a handler.
    if (request.method === "OPTIONS") return preflight(request, config);

    // 2. Local development only: the flag is ignored on any non-loopback host.
    if (config.devBypass && LOOPBACK_HOSTS.has(new URL(request.url).hostname)) {
      return context.next();
    }

    const origin = request.headers.get("Origin");
    const cors = origin !== null && config.allowedOrigins.has(origin) ? origin : null;
    const respond = (response) => (cors ? withCors(response, cors) : response);

    // 3. Fail closed when the guard cannot know what a valid token looks like.
    if (!config.team || config.audiences.length === 0) {
      console.error("[access] ACCESS_TEAM_DOMAIN or ACCESS_AUD is not configured; refusing /api.");
      return respond(jsonResponse({ error: "Authentication is not configured." }, 503));
    }

    // 4. The token.
    let reason;
    try {
      reason = await verify(request.headers.get(JWT_HEADER) ?? "", config);
    } catch (error) {
      if (error instanceof KeysUnavailableError) {
        console.error("[access] Could not load Access signing keys; refusing /api.");
        return respond(jsonResponse({ error: "Authentication is temporarily unavailable." }, 503));
      }
      reason = "verification-error";
    }

    if (reason) {
      console.warn(`[access] 401 ${request.method} ${new URL(request.url).pathname}: ${reason}`);
      return respond(jsonResponse({ error: "Unauthorized" }, 401));
    }

    return respond(await context.next());
  };
}
