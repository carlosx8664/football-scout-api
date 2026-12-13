/**
 * End-to-end tests for the arb alert rules in scripts/find-arbs.js.
 *
 * Each test runs the real scanner in a temporary copy of the repo, with two tiny odds files that
 * produce one Over/Under 2.5 arb, and a stand-in for `fetch` so nothing reaches Telegram,
 * Cloudflare or a push service. The stand-in records every request and answers the ledger query
 * with whatever the test asks for. Run with `npm test`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EVENT_ID = "sr:match:900001";
const KICKOFF = Date.now() + 2 * 86_400_000;

const FAKE_FETCH = `
import fs from 'node:fs';
globalThis.fetch = async (input, init = {}) => {
  const url = String(input?.url ?? input);
  fs.appendFileSync(process.env.FAKE_FETCH_LOG, JSON.stringify({ url, body: init.body ?? null }) + '\\n');
  const json = (status, data) => new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json' },
  });
  if (url.startsWith('https://api.telegram.org/')) return json(200, { ok: true });
  if (url.includes('/d1/database/')) {
    if (process.env.FAKE_D1 === 'fail') return json(500, { success: false });
    return json(200, { success: true, result: [{ results: JSON.parse(process.env.FAKE_D1 || '[]'), success: true }] });
  }
  return json(404, { error: 'not stubbed' });
};
`;

/** SportyBet offers Over 2.5 and MSport Under 2.5; `overOdds` sets the arb's size. */
function writeOdds(dir, overOdds) {
  const market = (desc, odds, id) => ({
    id: "18",
    specifier: "total=2.5",
    status: 0,
    outcomes: [{ id, desc, description: desc, odds: String(odds), isActive: 1 }],
  });
  const sporty = {
    data: {
      tournaments: [{
        name: "Test League",
        events: [{
          eventId: EVENT_ID, homeTeamName: "Alpha FC", awayTeamName: "Beta United",
          estimateStartTime: KICKOFF, status: 0, markets: [market("Over 2.5", overOdds, "12")],
        }],
      }],
    },
  };
  const msport = {
    data: {
      tournaments: [{
        tournament: "Test League",
        events: [{
          eventId: EVENT_ID, homeTeam: "Alpha FC", awayTeam: "Beta United",
          startTime: KICKOFF, status: 0, markets: [market("Under 2.5", 2.06, "13")],
        }],
      }],
    },
  };
  fs.writeFileSync(path.join(dir, "data", "sportybet.json"), JSON.stringify(sporty));
  fs.writeFileSync(path.join(dir, "data", "msport.json"), JSON.stringify(msport));
}

function makeWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oddtor-alerts-"));
  for (const sub of ["scripts", "shared", "data", "public"]) fs.mkdirSync(path.join(dir, sub));
  for (const file of ["find-arbs.js", "push-notify.js"]) {
    fs.copyFileSync(path.join(ROOT, "scripts", file), path.join(dir, "scripts", file));
  }
  fs.cpSync(path.join(ROOT, "shared"), path.join(dir, "shared"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "package.json"), path.join(dir, "package.json"));
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"), "junction");
  fs.writeFileSync(path.join(dir, "fake-fetch.mjs"), FAKE_FETCH);
  // A stale BoltBet dump must be ignored now that BoltBet is opt-in.
  fs.writeFileSync(path.join(dir, "data", "boltbet.json"), JSON.stringify({ events: [] }));
  return dir;
}

/** Runs the scanner once; returns its output, the requests it made and the saved history. */
function scan(dir, { ledger = "[]", overOdds = 2.1 } = {}) {
  writeOdds(dir, overOdds);
  const log = path.join(dir, `fetch-${Date.now()}-${Math.random()}.log`);
  fs.writeFileSync(log, "");
  const env = {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT ?? "",
    TEMP: process.env.TEMP ?? os.tmpdir(),
    TMP: process.env.TMP ?? os.tmpdir(),
    TZ: "UTC",
    TELEGRAM_TOKEN: "test-token",
    TELEGRAM_CHAT_ID: "42",
    CF_ACCOUNT_ID: "acct",
    CF_API_TOKEN: "cf-test",
    CF_D1_DATABASE_ID: "00000000-0000-0000-0000-000000000000",
    FAKE_FETCH_LOG: log,
    FAKE_D1: ledger,
  };
  const run = spawnSync(
    process.execPath,
    ["--import", pathToFileURL(path.join(dir, "fake-fetch.mjs")).href, "scripts/find-arbs.js", "--alert-min=1.5"],
    { cwd: dir, env, encoding: "utf8" },
  );
  const output = `${run.stdout}${run.stderr}`;
  assert.equal(run.status, 0, output);
  const requests = fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const history = JSON.parse(fs.readFileSync(path.join(dir, "data", "arbs-history.json"), "utf8")).history;
  const feed = JSON.parse(fs.readFileSync(path.join(dir, "public", "arbs.json"), "utf8"));
  const telegram = requests
    .filter((request) => request.url.startsWith("https://api.telegram.org/"))
    .map((request) => JSON.parse(request.body).text);
  return { output, requests, history, feed, telegram };
}

/** Pretends the last alert went out `minutes` ago, as if the previous run was that long ago. */
function ageLastAlert(dir, minutes) {
  const file = path.join(dir, "data", "arbs-history.json");
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const row of data.history) {
    if (row.alertedAt) row.alertedAt = new Date(Date.parse(row.alertedAt) - minutes * 60_000).toISOString();
  }
  fs.writeFileSync(file, JSON.stringify(data));
}

test("a new arb alerts once and the alert is saved in the history", () => {
  const dir = makeWorkspace();
  const first = scan(dir);

  assert.equal(first.feed.arbs.length, 1, first.output);
  assert.ok(first.feed.arbs[0].profitPct > 3 && first.feed.arbs[0].profitPct < 5);
  assert.equal(first.telegram.length, 1);
  assert.match(first.telegram[0], /Found Arb: Alpha FC vs Beta United/);
  assert.doesNotMatch(first.telegram[0], /STILL OPEN/);

  const [row] = first.history;
  assert.ok(row.alertedAt, "alertedAt must reach data/arbs-history.json");
  assert.equal(row.firstAlertedAt, row.alertedAt);
  assert.equal(row.alertedProfitPct, first.feed.arbs[0].profitPct);
  assert.deepEqual(Object.keys(first.feed.stats.bookEvents), ["SportyBet", "MSport", "BetBoro", "1xBet"]);
});

test("an open arb that is not logged reminds on the next run and keeps its first alert time", () => {
  const dir = makeWorkspace();
  const first = scan(dir);
  const firstAlertedAt = first.history[0].firstAlertedAt;
  ageLastAlert(dir, 15);

  const second = scan(dir);
  assert.equal(second.telegram.length, 1);
  assert.match(second.telegram[0], /🔁 STILL OPEN — first alerted \d\d:\d\d\. Log it on Oddtor to stop reminders\./);
  assert.match(second.telegram[0], /Found Arb: Alpha FC vs Beta United/);
  assert.equal(second.history[0].firstAlertedAt, firstAlertedAt);
  assert.notEqual(second.history[0].alertedAt, first.history[0].alertedAt);
});

test("a manual re-run moments later does not send the same reminder twice", () => {
  const dir = makeWorkspace();
  scan(dir);
  const again = scan(dir);
  assert.equal(again.telegram.length, 0, again.output);
});

test("a profit jump of 2 points or more alerts at once as an urgent upgrade", () => {
  const dir = makeWorkspace();
  scan(dir);
  const jumped = scan(dir, { overOdds: 2.2 });
  assert.equal(jumped.telegram.length, 1, jumped.output);
  assert.match(jumped.telegram[0], /🔥 URGENT: profit is now/);
  assert.doesNotMatch(jumped.telegram[0], /STILL OPEN/);
});

test("a bet logged on the dashboard (REAL or SIMULATION) stops the reminders", () => {
  for (const ledger of [
    JSON.stringify([{ event_id: EVENT_ID, event_name: "alpha fc vs beta united — over/under 2.5 goals" }]),
    // An older bet without a match id is still recognised by its event name.
    JSON.stringify([{ event_id: null, event_name: "alpha fc vs beta united — over/under 2.5 goals" }]),
  ]) {
    const dir = makeWorkspace();
    scan(dir);
    ageLastAlert(dir, 15);
    const logged = scan(dir, { ledger });
    assert.equal(logged.telegram.length, 0, logged.output);
    assert.match(logged.output, /already logged on the dashboard/);
    // The arb is still shown on the dashboard; only the phone goes quiet.
    assert.equal(logged.feed.arbs.length, 1);
  }
});

test("a bet on a different match does not silence this one", () => {
  const dir = makeWorkspace();
  scan(dir);
  ageLastAlert(dir, 15);
  const other = scan(dir, {
    ledger: JSON.stringify([
      { event_id: "sr:match:1", event_name: "alpha fc vs beta united u21 — 1x2" },
    ]),
  });
  assert.equal(other.telegram.length, 1, other.output);
});

test("if the ledger cannot be read, reminders carry on", () => {
  const dir = makeWorkspace();
  scan(dir);
  ageLastAlert(dir, 15);
  const failed = scan(dir, { ledger: "fail" });
  assert.equal(failed.telegram.length, 1, failed.output);
  assert.match(failed.output, /could not read the ledger/);
});

test("the ledger query is read-only and covers both modes", () => {
  const dir = makeWorkspace();
  const run = scan(dir);
  const query = run.requests.find((request) => request.url.includes("/d1/database/"));
  assert.ok(query, "the ledger must be queried");
  const { sql } = JSON.parse(query.body);
  assert.match(sql, /^SELECT /);
  assert.doesNotMatch(sql, /is_simulation|INSERT|UPDATE|DELETE/i);
});
