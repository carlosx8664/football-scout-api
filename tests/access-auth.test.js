/**
 * Tests for the Cloudflare Access guard in shared/access-auth.js (functions/api/_middleware.js).
 * Run with `npm test` (Node's built-in runner; no dependencies).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAccessGuard, readConfig } from "../shared/access-auth.js";

const TEAM = "oddtor-test.cloudflareaccess.com";
const ISSUER = `https://${TEAM}`;
const AUD = "aud-main-0123456789";
const EXTENSION = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const OTHER_EXTENSION = "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba";
const API_URL = "https://oddtor.pages.dev/api/wallets?simulation=1";
const START = 1_800_000_000_000;

const ENV = {
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: AUD,
  ACCESS_ALLOWED_ORIGINS: EXTENSION,
};

const encoder = new TextEncoder();

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const jsonSegment = (value) => base64Url(encoder.encode(JSON.stringify(value)));

async function makeKey(kid) {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { kid, privateKey: pair.privateKey, jwk: { kid, kty: "RSA", alg: "RS256", use: "sig", e: jwk.e, n: jwk.n } };
}

async function sign(key, claims, headerOverrides = {}) {
  const header = jsonSegment({ alg: "RS256", kid: key.kid, typ: "JWT", ...headerOverrides });
  const payload = jsonSegment(claims);
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key.privateKey,
    encoder.encode(`${header}.${payload}`),
  );
  return `${header}.${payload}.${base64Url(new Uint8Array(signature))}`;
}

/** Claims of a live human-login token at the given clock. */
function claims(clock, extra = {}) {
  const seconds = Math.floor(clock.now() / 1000);
  return {
    aud: [AUD],
    email: "owner@example.com",
    exp: seconds + 3600,
    iat: seconds,
    nbf: seconds,
    iss: ISSUER,
    sub: "user-id",
    type: "app",
    ...extra,
  };
}

/** A fake certs endpoint whose key set and availability the test controls. */
function certsEndpoint(keys) {
  const endpoint = {
    keys,
    calls: 0,
    fail: false,
    async fetch(url) {
      endpoint.calls += 1;
      assert.equal(url, `${ISSUER}/cdn-cgi/access/certs`);
      if (endpoint.fail) throw new Error("network down");
      return Response.json({
        keys: endpoint.keys.map((key) => key.jwk),
        public_cert: { kid: endpoint.keys[0]?.kid, cert: "-----BEGIN CERTIFICATE-----" },
        public_certs: [],
      });
    },
  };
  return endpoint;
}

function makeClock() {
  const clock = { time: START, now: () => clock.time, advance: (ms) => (clock.time += ms) };
  return clock;
}

function setup(keys) {
  const clock = makeClock();
  const certs = certsEndpoint(keys);
  const guard = createAccessGuard({ fetchImpl: certs.fetch, now: clock.now });
  return { clock, certs, guard };
}

/** Runs the guard once; `nextCalls` tells whether the request reached the endpoint. */
async function run(guard, { method = "GET", url = API_URL, headers = {}, env = ENV } = {}) {
  let nextCalls = 0;
  const context = {
    request: new Request(url, { method, headers }),
    env,
    data: {},
    next: async () => {
      nextCalls += 1;
      return Response.json({ wallets: [] }, { headers: { "X-Handler": "reached" } });
    },
  };
  const response = await guard(context);
  return { response, nextCalls };
}

// Keep expected 401/503 log lines out of the test output.
console.warn = () => {};
console.error = () => {};

const keyA = await makeKey("kid-a");
const keyB = await makeKey("kid-b");
const keyC = await makeKey("kid-c");

/* ------------------------------------------------------------------ *
 * Valid tokens
 * ------------------------------------------------------------------ */

test("valid human token reaches the endpoint", async () => {
  const { clock, guard } = setup([keyA]);
  const token = await sign(keyA, claims(clock));
  const { response, nextCalls } = await run(guard, { headers: { "Cf-Access-Jwt-Assertion": token } });
  assert.equal(response.status, 200);
  assert.equal(nextCalls, 1);
  assert.equal(response.headers.get("X-Handler"), "reached");
});

test("valid service-token JWT (common_name, no email) reaches the endpoint", async () => {
  const { clock, guard } = setup([keyA]);
  const token = await sign(keyA, claims(clock, { email: "", sub: "", common_name: "client-id.access" }));
  const { response, nextCalls } = await run(guard, { headers: { "Cf-Access-Jwt-Assertion": token } });
  assert.equal(response.status, 200);
  assert.equal(nextCalls, 1);
});

test("aud may be a plain string", async () => {
  const { clock, guard } = setup([keyA]);
  const token = await sign(keyA, claims(clock, { aud: AUD }));
  const { response } = await run(guard, { headers: { "Cf-Access-Jwt-Assertion": token } });
  assert.equal(response.status, 200);
});

test("several configured audiences: any one matches", async () => {
  const { clock, guard } = setup([keyA]);
  const token = await sign(keyA, claims(clock, { aud: ["aud-preview"] }));
  const env = { ...ENV, ACCESS_AUD: `${AUD}, aud-preview` };
  const { response } = await run(guard, { env, headers: { "Cf-Access-Jwt-Assertion": token } });
  assert.equal(response.status, 200);
});

test("team domain given as a URL is normalised", async () => {
  const { clock, guard } = setup([keyA]);
  const token = await sign(keyA, claims(clock));
  const env = { ...ENV, ACCESS_TEAM_DOMAIN: `${ISSUER}/` };
  const { response } = await run(guard, { env, headers: { "Cf-Access-Jwt-Assertion": token } });
  assert.equal(response.status, 200);
});

/* ------------------------------------------------------------------ *
 * Signature and format
 * ------------------------------------------------------------------ */

async function expect401(guard, token) {
  const headers = token === undefined ? {} : { "Cf-Access-Jwt-Assertion": token };
  const { response, nextCalls } = await run(guard, { headers });
  assert.equal(response.status, 401);
  assert.equal(nextCalls, 0, "a rejected request must never reach the endpoint");
  assert.deepEqual(await response.json(), { error: "Unauthorized" });
  return response;
}

test("missing token header is rejected", async () => {
  const { guard } = setup([keyA]);
  await expect401(guard, undefined);
});

test("tampered payload fails the signature check", async () => {
  const { clock, guard } = setup([keyA]);
  const token = await sign(keyA, claims(clock));
  const [header, , signature] = token.split(".");
  const forged = jsonSegment(claims(clock, { email: "attacker@example.com" }));
  await expect401(guard, `${header}.${forged}.${signature}`);
});

test("token signed by a key Access never published is rejected", async () => {
  const { clock, guard } = setup([keyA]);
  const rogue = await makeKey("kid-a"); // same kid, different key material
  await expect401(guard, await sign(rogue, claims(clock)));
});

test("alg none / HS256 are rejected", async () => {
  const { clock, guard } = setup([keyA]);
  const payload = jsonSegment(claims(clock));
  await expect401(guard, `${jsonSegment({ alg: "none", kid: "kid-a" })}.${payload}.x`);
  await expect401(guard, await sign(keyA, claims(clock), { alg: "HS256" }));
});

test("missing kid is rejected", async () => {
  const { clock, guard } = setup([keyA]);
  await expect401(guard, await sign(keyA, claims(clock), { kid: undefined }));
});

test("malformed tokens are rejected", async () => {
  const { guard } = setup([keyA]);
  for (const token of ["garbage", "a.b", "a..c", "!!!.###.$$$", `${"a".repeat(20_000)}.b.c`]) {
    await expect401(guard, token);
  }
});

/* ------------------------------------------------------------------ *
 * Claims
 * ------------------------------------------------------------------ */

test("expired token is rejected; leeway is 60 s", async () => {
  const { clock, guard } = setup([keyA]);
  const seconds = Math.floor(clock.now() / 1000);
  await expect401(guard, await sign(keyA, claims(clock, { exp: seconds - 61 })));

  const withinLeeway = await sign(keyA, claims(clock, { exp: seconds - 30 }));
  const { response } = await run(guard, { headers: { "Cf-Access-Jwt-Assertion": withinLeeway } });
  assert.equal(response.status, 200);
});

test("token without exp is rejected", async () => {
  const { clock, guard } = setup([keyA]);
  await expect401(guard, await sign(keyA, claims(clock, { exp: undefined })));
});

test("token that is not valid yet (nbf) is rejected", async () => {
  const { clock, guard } = setup([keyA]);
  const seconds = Math.floor(clock.now() / 1000);
  await expect401(guard, await sign(keyA, claims(clock, { nbf: seconds + 120 })));
  await expect401(guard, await sign(keyA, claims(clock, { nbf: "soon" })));
});

test("wrong audience is rejected", async () => {
  const { clock, guard } = setup([keyA]);
  await expect401(guard, await sign(keyA, claims(clock, { aud: ["another-app"] })));
  await expect401(guard, await sign(keyA, claims(clock, { aud: undefined })));
});

test("wrong issuer is rejected", async () => {
  const { clock, guard } = setup([keyA]);
  await expect401(guard, await sign(keyA, claims(clock, { iss: "https://evil.cloudflareaccess.com" })));
});

/* ------------------------------------------------------------------ *
 * Configuration
 * ------------------------------------------------------------------ */

test("missing team domain fails closed with 503", async () => {
  const { clock, guard } = setup([keyA]);
  const token = await sign(keyA, claims(clock));
  const env = { ...ENV, ACCESS_TEAM_DOMAIN: "" };
  const { response, nextCalls } = await run(guard, { env, headers: { "Cf-Access-Jwt-Assertion": token } });
  assert.equal(response.status, 503);
  assert.equal(nextCalls, 0);
});

test("missing AUD fails closed with 503", async () => {
  const { clock, guard } = setup([keyA]);
  const token = await sign(keyA, claims(clock));
  const env = { ...ENV, ACCESS_AUD: " , " };
  const { response, nextCalls } = await run(guard, { env, headers: { "Cf-Access-Jwt-Assertion": token } });
  assert.equal(response.status, 503);
  assert.equal(nextCalls, 0);
});

test("no environment at all fails closed with 503", async () => {
  const { guard } = setup([keyA]);
  const { response, nextCalls } = await run(guard, { env: {} });
  assert.equal(response.status, 503);
  assert.equal(nextCalls, 0);
});

test("certs endpoint unreachable on first use fails closed with 503", async () => {
  const { clock, certs, guard } = setup([keyA]);
  certs.fail = true;
  const token = await sign(keyA, claims(clock));
  const { response, nextCalls } = await run(guard, { headers: { "Cf-Access-Jwt-Assertion": token } });
  assert.equal(response.status, 503);
  assert.equal(nextCalls, 0);
});

test("readConfig drops malformed values", () => {
  const config = readConfig({
    ACCESS_TEAM_DOMAIN: "not a domain/../x",
    ACCESS_ALLOWED_ORIGINS: `*, https://evil.example, ${EXTENSION}, chrome-extension://short`,
  });
  assert.equal(config.team, null);
  assert.deepEqual([...config.allowedOrigins], [EXTENSION]);
});

/* ------------------------------------------------------------------ *
 * Local development bypass
 * ------------------------------------------------------------------ */

test("dev bypass works on loopback hosts with the flag", async () => {
  const { guard } = setup([keyA]);
  const env = { ACCESS_DEV_BYPASS: "1" };
  for (const host of ["http://localhost:8788", "http://127.0.0.1:8788", "http://[::1]:8788"]) {
    const { response, nextCalls } = await run(guard, { env, url: `${host}/api/wallets` });
    assert.equal(response.status, 200, host);
    assert.equal(nextCalls, 1, host);
  }
});

test("loopback host without the flag still needs a token", async () => {
  const { guard } = setup([keyA]);
  const { response, nextCalls } = await run(guard, { url: "http://localhost:8788/api/wallets" });
  assert.equal(response.status, 401);
  assert.equal(nextCalls, 0);
});

test("the flag is ignored on a non-loopback host", async () => {
  const { guard } = setup([keyA]);
  const env = { ...ENV, ACCESS_DEV_BYPASS: "1" };
  for (const url of [API_URL, "https://localhost.evil.example/api/wallets", "https://127.0.0.1.nip.io/api/wallets"]) {
    const { response, nextCalls } = await run(guard, { env, url });
    assert.equal(response.status, 401, url);
    assert.equal(nextCalls, 0, url);
  }
});

test("a spoofed Host header does not enable the bypass", async () => {
  const { guard } = setup([keyA]);
  const env = { ...ENV, ACCESS_DEV_BYPASS: "1" };
  const { response, nextCalls } = await run(guard, { env, headers: { Host: "localhost" } });
  assert.equal(response.status, 401);
  assert.equal(nextCalls, 0);
});

test("flag values other than exactly 1 do not enable the bypass", async () => {
  const { guard } = setup([keyA]);
  for (const flag of ["true", "yes", "01", ""]) {
    const env = { ...ENV, ACCESS_DEV_BYPASS: flag };
    const { response } = await run(guard, { env, url: "http://localhost:8788/api/wallets" });
    assert.equal(response.status, 401, flag);
  }
});

/* ------------------------------------------------------------------ *
 * CORS
 * ------------------------------------------------------------------ */

function preflightHeaders(overrides = {}) {
  return {
    Origin: EXTENSION,
    "Access-Control-Request-Method": "POST",
    "Access-Control-Request-Headers": "content-type, cf-access-client-id, cf-access-client-secret",
    ...overrides,
  };
}

test("valid preflight from the allowed extension origin gets 204 and never reaches the endpoint", async () => {
  const { guard, certs } = setup([keyA]);
  const { response, nextCalls } = await run(guard, { method: "OPTIONS", headers: preflightHeaders() });
  assert.equal(response.status, 204);
  assert.equal(nextCalls, 0);
  assert.equal(certs.calls, 0);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), EXTENSION);
  assert.equal(response.headers.get("Access-Control-Allow-Methods"), "GET, POST");
  assert.equal(response.headers.get("Access-Control-Allow-Credentials"), null);
  assert.equal(response.headers.get("Vary"), "Origin");
  assert.equal(await response.text(), "");
});

test("preflight is refused for other origins, methods or headers", async () => {
  const { guard } = setup([keyA]);
  const cases = [
    preflightHeaders({ Origin: OTHER_EXTENSION }),
    preflightHeaders({ Origin: "https://evil.pages.dev" }),
    preflightHeaders({ Origin: "null" }),
    preflightHeaders({ "Access-Control-Request-Method": "DELETE" }),
    preflightHeaders({ "Access-Control-Request-Method": "PATCH" }),
    preflightHeaders({ "Access-Control-Request-Headers": "content-type, x-evil" }),
    preflightHeaders({ "Access-Control-Request-Headers": "cf-access-jwt-assertion" }),
    preflightHeaders({ "Access-Control-Request-Method": "" }),
    { "Access-Control-Request-Method": "GET" }, // no Origin
  ];
  for (const headers of cases) {
    const { response, nextCalls } = await run(guard, { method: "OPTIONS", headers });
    assert.equal(response.status, 403, JSON.stringify(headers));
    assert.equal(nextCalls, 0);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
  }
});

test("preflight is refused when no extension origin is configured", async () => {
  const { guard } = setup([keyA]);
  const env = { ...ENV, ACCESS_ALLOWED_ORIGINS: "" };
  const { response, nextCalls } = await run(guard, { method: "OPTIONS", env, headers: preflightHeaders() });
  assert.equal(response.status, 403);
  assert.equal(nextCalls, 0);
});

test("OPTIONS is never an authentication bypass, even on localhost with the dev flag", async () => {
  const { guard } = setup([keyA]);
  const env = { ...ENV, ACCESS_DEV_BYPASS: "1" };
  const { response, nextCalls } = await run(guard, {
    method: "OPTIONS",
    env,
    url: "http://localhost:8788/api/wallets",
    headers: preflightHeaders(),
  });
  assert.equal(response.status, 204);
  assert.equal(nextCalls, 0);
});

test("authenticated request from the allowed origin gets the CORS header", async () => {
  const { clock, guard } = setup([keyA]);
  const token = await sign(keyA, claims(clock));
  const { response } = await run(guard, {
    method: "POST",
    headers: { Origin: EXTENSION, "Cf-Access-Jwt-Assertion": token },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), EXTENSION);
  assert.equal(response.headers.get("Access-Control-Allow-Credentials"), null);
  assert.equal(response.headers.get("X-Handler"), "reached");
});

test("authenticated request from another origin gets no CORS header", async () => {
  const { clock, guard } = setup([keyA]);
  const token = await sign(keyA, claims(clock));
  const { response } = await run(guard, {
    headers: { Origin: "https://evil.pages.dev", "Cf-Access-Jwt-Assertion": token },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
});

test("allowed origin without a token is still rejected", async () => {
  const { guard } = setup([keyA]);
  const { response, nextCalls } = await run(guard, { method: "POST", headers: { Origin: EXTENSION } });
  assert.equal(response.status, 401);
  assert.equal(nextCalls, 0);
});

/* ------------------------------------------------------------------ *
 * Signing-key rotation
 * ------------------------------------------------------------------ */

test("keys are cached between requests", async () => {
  const { clock, certs, guard } = setup([keyA]);
  const token = await sign(keyA, claims(clock));
  for (let index = 0; index < 5; index += 1) {
    const { response } = await run(guard, { headers: { "Cf-Access-Jwt-Assertion": token } });
    assert.equal(response.status, 200);
  }
  assert.equal(certs.calls, 1);
});

test("an unfamiliar kid triggers a refetch and the rotated key is accepted", async () => {
  const { clock, certs, guard } = setup([keyA]);
  await run(guard, { headers: { "Cf-Access-Jwt-Assertion": await sign(keyA, claims(clock)) } });
  assert.equal(certs.calls, 1);

  // Access rotates: kid-b is published alongside the previous key.
  certs.keys = [keyB, keyA];
  clock.advance(31_000);
  const { response } = await run(guard, {
    headers: { "Cf-Access-Jwt-Assertion": await sign(keyB, claims(clock)) },
  });
  assert.equal(response.status, 200);
  assert.equal(certs.calls, 2);
});

test("unknown kids cannot force repeated certs fetches inside the cooldown", async () => {
  const { clock, certs, guard } = setup([keyA]);
  await run(guard, { headers: { "Cf-Access-Jwt-Assertion": await sign(keyA, claims(clock)) } });
  clock.advance(31_000);

  const rogue = await makeKey("kid-x");
  for (let index = 0; index < 10; index += 1) {
    const forged = await sign({ ...rogue, kid: `kid-random-${index}` }, claims(clock));
    const { response } = await run(guard, { headers: { "Cf-Access-Jwt-Assertion": forged } });
    assert.equal(response.status, 401);
  }
  assert.equal(certs.calls, 2, "one refetch for the first unknown kid, then the cooldown holds");
});

test("a key withdrawn from the published set stops validating after the cache expires", async () => {
  const { clock, certs, guard } = setup([keyA, keyB]);
  const tokenFor = async (key) => sign(key, claims(clock));
  assert.equal((await run(guard, { headers: { "Cf-Access-Jwt-Assertion": await tokenFor(keyA) } })).response.status, 200);

  certs.keys = [keyB];
  clock.advance(60 * 60 * 1000 + 1);
  const { response } = await run(guard, { headers: { "Cf-Access-Jwt-Assertion": await tokenFor(keyA) } });
  assert.equal(response.status, 401);
  assert.equal((await run(guard, { headers: { "Cf-Access-Jwt-Assertion": await tokenFor(keyB) } })).response.status, 200);
});

test("a failed refresh keeps the last good keys instead of locking everyone out", async () => {
  const { clock, certs, guard } = setup([keyA]);
  await run(guard, { headers: { "Cf-Access-Jwt-Assertion": await sign(keyA, claims(clock)) } });

  certs.fail = true;
  clock.advance(60 * 60 * 1000 + 1);
  const { response } = await run(guard, {
    headers: { "Cf-Access-Jwt-Assertion": await sign(keyA, claims(clock)) },
  });
  assert.equal(response.status, 200);
  assert.equal(certs.calls, 2);
});

test("concurrent requests with a new kid share one certs fetch", async () => {
  const { clock, certs, guard } = setup([keyA, keyC]);
  const tokens = await Promise.all([keyA, keyC, keyA, keyC].map((key) => sign(key, claims(clock))));
  const results = await Promise.all(
    tokens.map((token) => run(guard, { headers: { "Cf-Access-Jwt-Assertion": token } })),
  );
  assert.deepEqual(results.map((result) => result.response.status), [200, 200, 200, 200]);
  assert.equal(certs.calls, 1);
});
