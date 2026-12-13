// SmartACCA: chances come from bookmaker prices (margin removed), the acca is built by rule,
// and Groq only reviews the shortlist. Network calls (SportyTrader, SportyBet, Groq) are stubbed.
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";

import { onRequestPost } from "../functions/api/smart-acca.js";
import { snapshot } from "../workers/smart-acca-daily/src/index.js";
import { loadLegs } from "../shared/smart-acca-legs.js";
import { createD1 } from "./helpers/fake-d1.js";
import {
  buildAcca,
  consensus1x2,
  fairFromMarket,
  isEligible,
  shortlist,
} from "../shared/smart-acca-score.js";

const NOW = Date.parse("2026-12-12T10:00:00Z");
const DAY = "2026-12-12";
const HOUR = 60 * 60 * 1000;

describe("scoring", () => {
  it("removes each book's margin and averages the books", () => {
    const result = consensus1x2({
      home: { books: { A: 2.0, B: 1.9 } },
      draw: { books: { A: 3.5, B: 3.6 } },
      away: { books: { A: 4.0, B: 4.2 } },
    });
    const fair = (prices) => {
      const implied = prices.map((price) => 1 / price);
      const sum = implied.reduce((a, b) => a + b, 0);
      return implied.map((value) => value / sum);
    };
    const a = fair([2.0, 3.5, 4.0]);
    const b = fair([1.9, 3.6, 4.2]);
    assert.deepEqual(result.books, ["A", "B"]);
    assert.ok(Math.abs(result.home - (a[0] + b[0]) / 2) < 1e-12);
    assert.ok(Math.abs(result.home + result.draw + result.away - 1) < 1e-12);
  });

  it("ignores a book that does not quote all three outcomes", () => {
    const result = consensus1x2({
      home: { books: { A: 2.0, B: 1.9 } },
      draw: { books: { A: 3.5 } },
      away: { books: { A: 4.0, B: 4.2 } },
    });
    assert.deepEqual(result.books, ["A"]);
  });

  it("reads a two-way market and a double-chance market from one book", () => {
    const prices = { "18|12|total=2.5": 1.8, "18|13|total=2.5": 2.0, "18|12|total=3.5": 3.0 };
    const over = fairFromMarket(prices, "18", "12", "total=2.5");
    const expected = (1 / 1.8) / (1 / 1.8 + 1 / 2.0);
    assert.ok(Math.abs(over - expected) < 1e-12, "other lines must not leak into the market");

    const dc = { "10|9|": 1.25, "10|10|": 1.3, "10|11|": 1.8 };
    const sum = 1 / 1.25 + 1 / 1.3 + 1 / 1.8;
    assert.ok(Math.abs(fairFromMarket(dc, "10", "9") - ((1 / 1.25) / sum) * 2) < 1e-12);
  });

  it("refuses a market with a missing outcome", () => {
    assert.equal(fairFromMarket({ "18|12|total=2.5": 1.8 }, "18", "12", "total=2.5"), null);
  });

  it("keeps only strong, fairly priced legs and one per fixture in the slip", () => {
    const legs = [
      { fixtureKey: "a", probability: 0.8, odds: 1.2 }, // too short
      { fixtureKey: "b", probability: 0.5, odds: 1.9 }, // too unlikely
      { fixtureKey: "c", probability: 0.7, odds: 1.25 }, // 12.5% under fair
      { fixtureKey: "d", probability: 0.7, odds: 1.36 },
      { fixtureKey: "d", probability: 0.75, odds: 1.3 },
      { fixtureKey: "e", probability: 0.6, odds: 1.6 },
    ];
    assert.deepEqual(
      legs.filter(isEligible).map((leg) => leg.fixtureKey),
      ["d", "d", "e"],
    );
    const acca = buildAcca(shortlist(legs), 2);
    assert.deepEqual(acca.map((leg) => [leg.fixtureKey, leg.probability]), [["d", 0.75], ["e", 0.6]]);
  });
});

/* ------------------------------------------------------------------ handler */

function fixture(id, home, away, [h, d, a], kickoffOffsetHours, leagueId = 39) {
  const books = (price) => ({ SportyBet: price, MSport: price, BetBoro: price });
  return {
    fixture: { id, date: new Date(NOW + kickoffOffsetHours * HOUR).toISOString() },
    sr_id: `sr:match:${id}`,
    // Aston Villa (7) has no BetBoro listing, so its leg cannot be filled there.
    book_ids:
      id === 7 ? null : { betboro: { regionId: "45", competitionId: "228", betBoroId: String(9000 + id) } },
    league: { id: leagueId, name: "Premier League" },
    teams: { home: { name: home }, away: { name: away } },
    odds: [
      { value: "Home", odd: String(h) },
      { value: "Draw", odd: String(d) },
      { value: "Away", odd: String(a) },
    ],
    book_odds: {
      home: { best: h, bookmaker: "SportyBet", books: books(h) },
      draw: { best: d, bookmaker: "SportyBet", books: books(d) },
      away: { best: a, bookmaker: "SportyBet", books: books(a) },
    },
  };
}

// Fair chances (identical books): A home .682, B away .571, C home-or-draw .737,
// D home-or-draw .773 but priced 1.22, G home .599; E has kicked off, F is 30 hours away.
const FIXTURES = [
  fixture(1, "Arsenal", "Brentford", [1.4, 4.8, 8.0], 3),
  fixture(2, "Burnley", "Chelsea", [5.0, 3.9, 1.65], 4),
  fixture(3, "Crystal Palace", "Everton", [2.1, 3.3, 3.6], 5),
  fixture(4, "Fulham", "Wolves", [1.9, 3.5, 4.2], 6),
  fixture(5, "Leeds", "Ipswich", [1.3, 5.5, 9.0], -1),
  fixture(6, "Newcastle", "Luton", [1.3, 5.5, 9.0], 30),
  fixture(7, "Aston Villa", "Southampton", [1.55, 4.0, 5.5], 7),
];

const DOUBLE_CHANCE = {
  "sr:match:1": [1.07, 1.15, 3.0],
  "sr:match:2": [2.6, 1.2, 1.18],
  "sr:match:3": [1.28, 1.35, 1.75],
  "sr:match:4": [1.22, 1.3, 1.9],
  "sr:match:7": [1.12, 1.2, 2.4],
};

let kvPuts;
let kvStore;
let groq;
let groqPayloads;
let sportyTraderHtml;
let eventRequests;

function makeKv() {
  return {
    get: async (key) => kvStore[key] ?? null,
    put: async (key, value) => {
      kvPuts.push(key);
      kvStore[key] = value;
    },
    delete: async (key) => {
      delete kvStore[key];
    },
  };
}

function keepAll(candidates) {
  return { reviews: candidates.map((c) => ({ id: c.id, keep: true, reason: `${c.home} looks fine` })) };
}

beforeEach(() => {
  mock.timers.enable({ apis: ["Date"], now: NOW });
  kvPuts = [];
  kvStore = { "feed-matches": JSON.stringify({ matches: FIXTURES }) };
  groq = keepAll;
  groqPayloads = [];
  sportyTraderHtml = null;
  eventRequests = [];

  mock.method(globalThis, "fetch", async (url, init) => {
    const href = String(url);
    if (href.includes("sportytrader.com")) {
      return sportyTraderHtml === null
        ? new Response("blocked", { status: 403 })
        : new Response(sportyTraderHtml, { status: 200 });
    }
    if (href.includes("factsCenter/event")) {
      const eventId = new URL(href).searchParams.get("eventId");
      eventRequests.push(eventId);
      const dc = DOUBLE_CHANCE[eventId];
      const markets = dc
        ? [{ id: "10", specifier: "", outcomes: dc.map((odds, i) => ({ id: String(9 + i), odds: String(odds) })) }]
        : [];
      return Response.json({ data: { markets } });
    }
    if (href.includes("api.groq.com")) {
      const content = JSON.parse(init.body).messages[0].content;
      const marker = "Candidates (JSON array):\n";
      const candidates = JSON.parse(content.slice(content.indexOf(marker) + marker.length));
      groqPayloads.push(candidates);
      const answer = groq(candidates);
      if (answer instanceof Response) return answer;
      return Response.json({ choices: [{ message: { content: JSON.stringify(answer) } }] });
    }
    throw new Error(`unexpected fetch ${href}`);
  });
});

afterEach(() => {
  mock.restoreAll();
  mock.timers.reset();
});

async function refresh(body = {}) {
  const request = new Request("https://oddtor.test/api/smart-acca", {
    method: "POST",
    body: JSON.stringify({ day: DAY, legs: 4, ...body }),
  });
  const response = await onRequestPost({
    request,
    env: { SMART_ACCA_GROQ_API_KEY: "test-key", FOOTBALL_DATA: makeKv() },
  });
  return { status: response.status, body: await response.json() };
}

const describeLeg = (leg) => `${leg.home}: ${leg.selection}`;

describe("SmartACCA endpoint", () => {
  it("builds the most likely acca from bookmaker prices when SportyTrader is blocked", async () => {
    const { status, body } = await refresh();
    assert.equal(status, 200);
    assert.match(body.tipsError, /403/);
    // Burnley's double chance is priced 1.18, too short, so its leg is the away win.
    assert.deepEqual(body.matches.map(describeLeg), [
      "Crystal Palace: Home or Draw",
      "Arsenal: Home Win",
      "Aston Villa: Home Win",
      "Burnley: Away Win",
    ]);

    const arsenal = body.matches[1];
    const fair = consensus1x2(FIXTURES[0].book_odds);
    assert.equal(arsenal.probability, Math.round(fair.home * 100));
    assert.equal(arsenal.odds, 1.4);
    assert.equal(arsenal.books, 3);
    assert.equal(arsenal.reason, "Arsenal looks fine");
    assert.deepEqual(arsenal.booking, { eventId: "sr:match:1", marketId: "1", outcomeId: "1", specifier: "" });

    const palace = body.matches[0];
    assert.equal(palace.odds, 1.28);
    assert.equal(palace.booking.marketId, "10");

    const product = body.matches.reduce((p, m) => p * (1 / m.fairOdds), 1);
    assert.ok(Math.abs(body.accaProbability - product * 100) < 1, "acca chance is the product of the legs");
    assert.equal(body.reviewed, true);
  });

  it("never offers a fixture that has kicked off or is more than 24 hours away", async () => {
    const { body } = await refresh();
    const groqTeams = groqPayloads[0].map((c) => c.home);
    for (const team of ["Leeds", "Newcastle"]) {
      assert.ok(!groqTeams.includes(team), `${team} reached the shortlist`);
      assert.ok(!body.matches.some((m) => m.home === team));
    }
    assert.ok(!eventRequests.includes("sr:match:5") && !eventRequests.includes("sr:match:6"));
  });

  it("gives Groq the market numbers and lets it veto a leg", async () => {
    groq = (candidates) => ({
      reviews: candidates.map((c) => ({
        id: c.id,
        keep: c.home !== "Arsenal",
        reason: c.home === "Arsenal" ? "Brentford's form contradicts the price" : "ok",
      })),
    });
    const { status, body } = await refresh({ legs: 3 });
    assert.equal(status, 200);
    assert.deepEqual(body.matches.map(describeLeg), [
      "Crystal Palace: Home or Draw",
      "Aston Villa: Home Win",
      "Burnley: Away Win",
    ]);
    const sent = groqPayloads[0].find((c) => c.home === "Arsenal");
    assert.equal(sent.sportyBetOdds, 1.4);
    assert.equal(sent.books, 3);
    assert.ok(sent.fairChancePercent > 68 && sent.fairChancePercent < 69);
  });

  it("explains when Groq rules out too many legs", async () => {
    groq = (candidates) => ({
      reviews: candidates.map((c) => ({ id: c.id, keep: c.home === "Arsenal", reason: "no" })),
    });
    const { status, body } = await refresh({ legs: 2 });
    assert.equal(status, 422);
    assert.match(body.error, /Groq ruled out/);
    assert.ok(body.rejected.length > 0);
  });

  it("still builds the slip from prices when Groq is down", async () => {
    groq = () => new Response("quota", { status: 429 });
    const { status, body } = await refresh({ legs: 2 });
    assert.equal(status, 200);
    assert.equal(body.reviewed, false);
    assert.match(body.reviewError, /429/);
    assert.deepEqual(body.matches.map(describeLeg), ["Crystal Palace: Home or Draw", "Arsenal: Home Win"]);
    assert.equal(body.matches[0].reason, null);
  });

  it("skips every market of a fixture already slipped or logged today", async () => {
    // The panel's key is home|away|market; a logged Arsenal 1X2 also rules out other Arsenal legs.
    kvStore[`smart-acca-used-${DAY}`] = JSON.stringify({ keys: ["Arsenal|Brentford|Double Chance"] });
    const { status, body } = await refresh({ legs: 2, exclude: ["Crystal Palace|Everton|1X2"] });
    assert.equal(status, 200);
    assert.deepEqual(body.matches.map(describeLeg), ["Aston Villa: Home Win", "Burnley: Away Win"]);

    const more = await refresh({ legs: 3, exclude: ["Crystal Palace|Everton|1X2"] });
    assert.equal(more.status, 409);
    assert.equal(more.body.exhausted, true);
  });

  it("reports when too few fixtures are strong enough", async () => {
    kvStore["feed-matches"] = JSON.stringify({ matches: FIXTURES.slice(0, 3) });
    const { status, body } = await refresh({ legs: 4 });
    assert.equal(status, 422);
    assert.match(body.error, /Only 3 fixture\(s\)/);
  });

  it("accepts a 12-fold, and says when there are not 12 strong fixtures", async () => {
    const { status, body } = await refresh({ legs: 12 });
    assert.equal(status, 422);
    assert.match(body.error, /a 12-leg slip needs 12/);
  });

  it("marks a leg SportyTrader also tips and passes the tip to Groq", async () => {
    sportyTraderHtml =
      '<div id="auto-predictions"><div class="row border-primary-grayborder">' +
      '<img alt="Arsenal"><img alt="Brentford">' +
      '<span class="text-sm">Premier League</span><span class="text-xs">12 Dec 2026, 13:00</span>' +
      '<span class="bg-primary-green">1</span><p>Probability of 71%</p></div></div>';
    const { body } = await refresh();
    const arsenal = body.matches.find((m) => m.home === "Arsenal");
    assert.match(arsenal.sourceTip, /SportyTrader 1X2 model/);
    assert.equal(body.scrapedCount, 1);
    assert.equal(body.tipsError, null);
    const sent = groqPayloads[0].find((c) => c.home === "Arsenal" && c.market === "1X2");
    assert.deepEqual(sent.sportyTraderTips, ["1X2: Home Win (71%)"]);
  });

  it("gives each leg the BetBoro fixture link and outcome to click, when BetBoro lists it", async () => {
    const { body } = await refresh();
    const byTeam = Object.fromEntries(body.matches.map((m) => [m.home, m.betboro]));
    assert.deepEqual(byTeam.Arsenal, {
      url: "https://betboro.com.gh/pre-sports/1/region/45/competition/228/fixture/9001",
      market: "Match Result",
      outcome: "Home",
      label: "Arsenal: Home Win",
    });
    assert.equal(byTeam["Crystal Palace"].market, "Double Chance");
    assert.equal(byTeam["Crystal Palace"].outcome, "Home or Draw");
    assert.equal(byTeam.Burnley.outcome, "Away");
    assert.equal(byTeam["Aston Villa"], null);
  });

  it("writes nothing to KV while building a slip", async () => {
    await refresh();
    assert.deepEqual(kvPuts, []);
  });
});

describe("daily Past picks snapshot", () => {
  it("returns the whole shortlist with each pick's place in the slip", async () => {
    const { body } = await refresh();
    assert.ok(body.shortlist.length >= body.matches.length);
    const picks = body.shortlist.filter((leg) => leg.pickRank !== null).sort((a, b) => a.pickRank - b.pickRank);
    assert.deepEqual(
      picks.map((leg) => leg.booking),
      body.matches.map((match) => match.booking),
      "pickRank follows the slip's order",
    );
    const arsenal = body.shortlist.find((leg) => leg.home === "Arsenal" && leg.booking.marketId === "1");
    assert.equal(arsenal.label, "Arsenal to win");
    assert.ok(arsenal.chance > 0.68 && arsenal.chance < 0.69, "unrounded 0-1 chance");
    assert.equal(arsenal.keep, true);
    assert.equal(arsenal.reason, "Arsenal looks fine");
  });

  it("the Worker saves the morning's shortlist to D1 without touching KV", async () => {
    const db = createD1();
    const env = { SMART_ACCA_GROQ_API_KEY: "test-key", FOOTBALL_DATA: makeKv(), DB: db };
    const result = await snapshot(env, DAY);
    assert.equal(result.legs, 4);
    assert.ok(result.stored >= 4);

    const rows = await loadLegs(db, DAY);
    assert.equal(rows.length, result.stored);
    assert.deepEqual(
      rows.filter((row) => row.pick_rank !== null).map((row) => row.pick_rank).sort(),
      [1, 2, 3, 4],
    );
    assert.ok(rows.every((row) => row.result === null), "nothing graded before kickoff");
    assert.deepEqual(kvPuts, []);

    // A second run the same morning updates the rows instead of duplicating them.
    await snapshot(env, DAY);
    assert.equal((await loadLegs(db, DAY)).length, result.stored);
  });

  it("falls back to a shorter slip when too few fixtures are left", async () => {
    kvStore[`smart-acca-used-${DAY}`] = JSON.stringify({ keys: ["Arsenal|Brentford|1X2"] });
    const db = createD1();
    const result = await snapshot(
      { SMART_ACCA_GROQ_API_KEY: "test-key", FOOTBALL_DATA: makeKv(), DB: db },
      DAY,
    );
    assert.equal(result.legs, 3);
  });
});
