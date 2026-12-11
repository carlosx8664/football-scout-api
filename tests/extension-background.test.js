/**
 * Loads extension/background.js against a fake `chrome` object and checks the message gate:
 * untrusted senders are refused before any tab opens, the side panel still works, and off-domain
 * leg links never reach chrome.tabs.create. Run with `npm test`.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";

const ID = "abcdefghijklmnopabcdefghijklmnop";
const PANEL = { id: ID, url: `chrome-extension://${ID}/panel/panel.html`, origin: `chrome-extension://${ID}` };

const event = () => {
  const listeners = [];
  return { listeners, addListener: (fn) => listeners.push(fn) };
};
const area = () => {
  const data = {};
  return {
    data,
    async get(keys) {
      if (typeof keys === "string") return keys in data ? { [keys]: data[keys] } : {};
      if (keys && typeof keys === "object" && !Array.isArray(keys)) {
        return Object.fromEntries(Object.keys(keys).map((key) => [key, key in data ? data[key] : keys[key]]));
      }
      return { ...data };
    },
    async set(values) {
      Object.assign(data, values);
    },
    async remove(keys) {
      for (const key of [].concat(keys)) delete data[key];
    },
  };
};

const created = [];
const chrome = {
  runtime: {
    id: ID,
    onInstalled: event(),
    onStartup: event(),
    onMessage: event(),
    onConnect: event(),
    getManifest: () => ({ version: "test" }),
    getURL: (path) => `chrome-extension://${ID}/${path}`,
    sendMessage: async () => undefined,
  },
  sidePanel: { setPanelBehavior: async () => undefined },
  alarms: { create: () => undefined, onAlarm: event() },
  action: { setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined },
  storage: { local: area(), session: area() },
  tabs: {
    // Record the URL, then fail: no real browser, and the job should simply end as failed.
    create: async (props) => {
      created.push(props.url);
      throw new Error("stub: no browser");
    },
    get: async () => {
      throw new Error("stub: no tab");
    },
    update: async () => undefined,
    move: async () => undefined,
    sendMessage: async () => undefined,
  },
  windows: {
    create: async () => {
      throw new Error("stub: no window");
    },
    get: async () => ({ id: 1 }),
    getLastFocused: async () => ({ id: 1 }),
  },
  scripting: { executeScript: async () => [] },
};

globalThis.chrome = chrome;
// The badge refresh would otherwise try the network; no dashboard URL means it stops early.
globalThis.fetch = async () => {
  throw new Error("stub: no network");
};

const send = (message, sender) =>
  new Promise((resolve) => {
    const [listener] = chrome.runtime.onMessage.listeners;
    let replied = false;
    const keepOpen = listener(message, sender, (reply) => {
      replied = true;
      resolve(reply);
    });
    if (!keepOpen && !replied) resolve(undefined);
  });

const ARB = {
  home: "Home FC",
  away: "Away FC",
  market: "1X2",
  legs: [
    { bookmaker: "SportyBet", url: "https://www.sportybet.com/gh/sport/football/sr:match:1", outcome: "Home", odds: 2.1, stake: 50 },
    { bookmaker: "BetBoro", url: "https://betboro.com.gh/sports/pre-match/1/2/3", outcome: "Away", odds: 2.2, stake: 50 },
  ],
};

async function waitForJobEnd() {
  for (let i = 0; i < 200; i++) {
    const job = chrome.storage.session.data.job;
    if (!job || job.status !== "running") return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("job did not finish");
}

before(async () => {
  await import("../extension/background.js");
});

test("a web page (content-script sender) cannot start Autobet", async () => {
  created.length = 0;
  const reply = await send(
    { type: "AUTOBET_START", arb: ARB, totalStake: 100 },
    { id: ID, tab: { id: 3, url: "https://evil.pages.dev/" }, url: "https://evil.pages.dev/", origin: "https://evil.pages.dev" },
  );
  assert.deepEqual(reply, { ok: false, error: "Untrusted sender" });
  assert.deepEqual(created, []);
  assert.equal(chrome.storage.session.data.job, undefined);
});

test("another extension cannot fill a slip", async () => {
  created.length = 0;
  const other = "ponmlkjihgfedcbaponmlkjihgfedcba";
  const reply = await send(
    { type: "AUTOBET_SLIP", legs: [{ bookmaker: "BetBoro", url: ARB.legs[1].url, market: "1X2", outcome: "Away" }] },
    { id: other, url: `chrome-extension://${other}/x.html` },
  );
  assert.deepEqual(reply, { ok: false, error: "Untrusted sender" });
  assert.deepEqual(created, []);
});

test("the side panel still answers AUTOBET_PING", async () => {
  assert.deepEqual(await send({ type: "AUTOBET_PING" }, PANEL), { ok: true, version: "test" });
});

test("the side panel can start a job on the real bookmaker links", async () => {
  created.length = 0;
  const reply = await send({ type: "AUTOBET_START", arb: ARB, totalStake: 100 }, PANEL);
  assert.equal(reply.ok, true, reply.error);
  assert.equal(reply.job.legs.length, 2);
  await waitForJobEnd();
  assert.deepEqual(created, [ARB.legs[0].url, ARB.legs[1].url]);
});

test("off-domain leg links from the panel open nothing", async () => {
  await send({ type: "AUTOBET_CLEAR" }, PANEL);
  created.length = 0;
  const arb = {
    ...ARB,
    legs: [
      { ...ARB.legs[0], url: "https://sportybet.com.evil.com/x" },
      { ...ARB.legs[1], url: "http://betboro.com.gh/x" },
    ],
  };
  const reply = await send({ type: "AUTOBET_START", arb, totalStake: 100 }, PANEL);
  assert.equal(reply.ok, false);
  assert.match(reply.error, /HTTPS link on that bookmaker/);

  const slip = await send(
    { type: "AUTOBET_SLIP", legs: [{ bookmaker: "BetBoro", url: "https://www.sportybet.com/gh/", market: "1X2", outcome: "Away" }] },
    PANEL,
  );
  assert.equal(slip.ok, false);
  assert.match(slip.results[0].message, /No HTTPS BetBoro fixture link/);
  assert.deepEqual(created, []);
});

test("retry refuses a stored leg that points off its bookmaker", async () => {
  created.length = 0;
  chrome.storage.session.data.job = {
    id: "1",
    status: "failed",
    totalStake: 100,
    roundStep: 1,
    legs: [
      { id: "0-sportybet", bookmaker: "SportyBet", url: "https://evil.example/", status: "failed", stake: 50, odds: 2 },
      { id: "1-betboro", bookmaker: "BetBoro", url: ARB.legs[1].url, status: "failed", stake: 50, odds: 2 },
    ],
  };
  const reply = await send({ type: "AUTOBET_RETRY" }, PANEL);
  assert.equal(reply.ok, false);
  assert.match(reply.error, /Cannot retry: SportyBet/);
  assert.deepEqual(created, []);
});

test("ports from anything but the side panel are disconnected", () => {
  const [onConnect] = chrome.runtime.onConnect.listeners;
  let disconnected = 0;
  const port = (name, sender) => ({
    name,
    sender,
    disconnect: () => disconnected++,
    postMessage: () => undefined,
  });
  onConnect(port("autobet-panel", { id: ID, tab: { id: 4 }, url: "https://evil.pages.dev/" }));
  onConnect(port("autobet-panel", { id: "ponmlkjihgfedcbaponmlkjihgfedcba", url: "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba/x.html" }));
  onConnect(port("other", PANEL));
  assert.equal(disconnected, 3);
  onConnect(port("autobet-panel", PANEL));
  assert.equal(disconnected, 3);
});
