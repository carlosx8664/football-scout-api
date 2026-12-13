// One-click arb settling: each leg graded from the final score (or a count the user reads off the
// bookie), turned into the normal settle request, and only sent after the user confirms.
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { onRequestPost as logBet } from "../functions/api/active-bets.js";
import { onRequestPost as settleBet } from "../functions/api/active-bets/[id]/settle.js";
import { loadArbResults, onRequestGet as arbResults } from "../functions/api/arb-results.js";
import { arbSettlement, gradeArbLeg, parseArbSelection, statQuestion } from "../shared/arb-settle.js";
import { ensureWallets } from "../shared/wallets.js";
import { createD1 } from "./helpers/fake-d1.js";

const grade = (label, score, count = null) => gradeArbLeg(parseArbSelection(label), score, count);
const FT = (home, away, h1Home = null, h1Away = null) => ({ home, away, h1Home, h1Away });

describe("arb leg labels", () => {
  it("reads every label the arb finder writes that a score or a count can settle", () => {
    assert.deepEqual(parseArbSelection("Draw or Away (X2)"), { kind: "result", wins: ["D", "A"] });
    assert.deepEqual(parseArbSelection("Home (DNB)"), { kind: "result", wins: ["H"], voidOn: "D" });
    assert.deepEqual(parseArbSelection("BTTS No"), { kind: "btts", yes: false });
    assert.deepEqual(parseArbSelection("Under 4.5 Bookings"), {
      kind: "total", stat: "bookings", over: false, line: 4.5, period: "match", team: null,
    });
    assert.deepEqual(parseArbSelection("1st Half Away Team Over 0.5 Goals"), {
      kind: "total", stat: "goals", over: true, line: 0.5, period: "1st", team: "away",
    });
    assert.equal(parseArbSelection("Home Team Over 1.5 Shots on Target").stat, "shots on target");
  });

  it("leaves Asian handicap, whole and quarter lines, and unknown labels to the manual form", () => {
    for (const label of ["Home (-0.5)", "Away (+1)", "Over 2 Goals", "Over 2.25 Goals", "Correct score 1-0", "", null]) {
      assert.equal(parseArbSelection(label), null, String(label));
    }
  });

  it("asks for a count only on stat markets", () => {
    assert.equal(statQuestion(parseArbSelection("Over 9.5 Corners")), "Total corners");
    assert.equal(statQuestion(parseArbSelection("1st Half Home Team Under 1.5 Cards")), "Home team cards (1st half)");
    assert.equal(statQuestion(parseArbSelection("Over 2.5 Goals")), null);
  });
});

describe("grading a leg", () => {
  it("settles result markets, with draw no bet void on a draw", () => {
    assert.equal(grade("Home Win", FT(2, 1)), "won");
    assert.equal(grade("Draw or Away (X2)", FT(2, 1)), "lost");
    assert.equal(grade("Home or Away (12)", FT(0, 3)), "won");
    assert.equal(grade("Away (DNB)", FT(1, 1)), "void");
    assert.equal(grade("Away (DNB)", FT(0, 1)), "won");
  });

  it("settles goals totals for the match, a team and each half", () => {
    assert.equal(grade("BTTS Yes", FT(1, 3)), "won");
    assert.equal(grade("BTTS No", FT(1, 3)), "lost");
    assert.equal(grade("Over 3.5 Goals", FT(1, 3)), "won");
    assert.equal(grade("Away Team Under 2.5 Goals", FT(1, 3)), "lost");
    assert.equal(grade("1st Half Home Team Over 0.5 Goals", FT(1, 3, 0, 3)), "lost");
    assert.equal(grade("2nd Half Home Team Over 0.5 Goals", FT(1, 3, 0, 3)), "won");
    assert.equal(grade("1st Half Home Team Over 0.5 Goals", FT(1, 3)), null);
  });

  it("waits for the count on bookings and corners", () => {
    assert.equal(grade("Over 4.5 Bookings", FT(1, 1)), null);
    assert.equal(grade("Over 4.5 Bookings", FT(1, 1), 5), "won");
    assert.equal(grade("Under 4.5 Bookings", FT(1, 1), 4), "won");
    assert.equal(grade("Under 9.5 Corners", FT(1, 1), "11"), "lost");
  });
});

describe("the settle request", () => {
  const bet = {
    legA: { name: "SportyBet", odds: 2.1, stake: 500 },
    legB: { name: "BetBoro", odds: 2.05, stake: 512 },
  };

  it("pays the winning leg, refunds void legs, and records double losses", () => {
    assert.deepEqual(arbSettlement(bet, "won", "lost", true), {
      request: { simulation: true, outcome: "win", winner: "a" },
      summary: "SportyBet leg won · pays 1050.00",
    });
    assert.equal(arbSettlement(bet, "lost", "won", false).request.winner, "b");
    assert.deepEqual(arbSettlement(bet, "void", "won", false).request, {
      simulation: false, outcome: "void", voided: "a", remaining: "won",
    });
    assert.deepEqual(arbSettlement(bet, "lost", "void", false).request, {
      simulation: false, outcome: "void", voided: "b", remaining: "lost",
    });
    assert.deepEqual(arbSettlement(bet, "void", "void", false).request, {
      simulation: false, outcome: "void", voided: "both",
    });
    assert.deepEqual(arbSettlement(bet, "lost", "lost", false).request, { simulation: false, outcome: "loss" });
  });

  it("leaves both-won and ungraded legs to the manual form", () => {
    assert.equal(arbSettlement(bet, "won", "won", false).request, null);
    assert.deepEqual(arbSettlement(bet, "won", null, false), { request: null, summary: null });
  });
});

describe("arb results and the settle endpoint", () => {
  let db;
  const NOW = Date.parse("2026-12-13T18:00:00Z");
  const HOUR = 60 * 60 * 1000;

  const call = (handler, { body, query = "", params = {} } = {}) =>
    handler({
      request: new Request(`https://oddtor.test/api${query}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env: { DB: db },
      params,
    });
  const balance = (id) => db.sqlite.prepare("SELECT balance FROM wallets WHERE id = ?").get(id).balance;

  async function logArb(eventId, kickoff, legs) {
    const response = await call(logBet, {
      body: { kind: "arb", eventName: `Match ${eventId} — Over/Under 4.5 Bookings`, srEventId: eventId, kickoff, simulation: true, legs },
    });
    assert.equal(response.status, 201);
    return (await response.json()).id;
  }

  beforeEach(async () => {
    db = createD1();
    await ensureWallets(db, true);
    for (const id of ["sim-sportybet", "sim-betboro"]) {
      db.sqlite.prepare("UPDATE wallets SET balance = 1000 WHERE id = ?").run(id);
    }
  });

  it("reports finished, called-off and stale matches, and skips ones still to play", async () => {
    const legs = [
      { name: "SportyBet", selection: "Over 4.5 Bookings", odds: 2.1, stake: 100 },
      { name: "BetBoro", selection: "Under 4.5 Bookings", odds: 2.05, stake: 102 },
    ];
    const done = await logArb("sr:match:1", NOW - 3 * HOUR, legs);
    const off = await logArb("sr:match:2", NOW - 3 * HOUR, legs);
    const stale = await logArb("sr:match:3", NOW - 4 * 24 * HOUR, legs);
    await logArb("sr:match:4", NOW - HOUR, legs);

    const events = {
      "sr:match:1": { matchStatus: "Ended", status: 4, setScore: "2:1", gameScore: ["1:0", "1:1"] },
      "sr:match:2": { matchStatus: "Abandoned" },
    };
    const asked = [];
    const results = await loadArbResults(db, 1, {
      now: NOW,
      fetchEvent: async (id) => {
        asked.push(id);
        return events[id] ?? null;
      },
    });
    assert.deepEqual(asked.sort(), ["sr:match:1", "sr:match:2", "sr:match:3"]);
    const byId = Object.fromEntries(results.map((result) => [result.activeBetId, result]));
    assert.deepEqual(byId[done], { activeBetId: done, state: "final", home: 2, away: 1, h1Home: 1, h1Away: 0 });
    assert.equal(byId[off].state, "called-off");
    assert.equal(byId[stale].state, "no-result");
  });

  it("sends requests the settle endpoint accepts and pays as expected", async () => {
    const legs = [
      { name: "SportyBet", selection: "Over 4.5 Bookings", odds: 2.1, stake: 100 },
      { name: "BetBoro", selection: "Under 4.5 Bookings", odds: 2.05, stake: 102 },
    ];
    const id = await logArb("sr:match:5", NOW - 3 * HOUR, legs);
    const [a, b] = legs.map((leg) => gradeArbLeg(parseArbSelection(leg.selection), FT(1, 1), 6));
    const { request } = arbSettlement(
      { legA: { name: "SportyBet", odds: 2.1, stake: 100 }, legB: { name: "BetBoro", odds: 2.05, stake: 102 } },
      a,
      b,
      true,
    );
    const response = await call(settleBet, { params: { id }, body: request });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(balance("sim-sportybet"), 1110); // 900 + 100 × 2.1
    assert.equal(balance("sim-betboro"), 898);

    const dnb = await logArb("sr:match:6", NOW - 3 * HOUR, [
      { name: "SportyBet", selection: "Home (DNB)", odds: 1.9, stake: 100 },
      { name: "BetBoro", selection: "Draw or Away (X2)", odds: 2.2, stake: 90 },
    ]);
    const grades = ["Home (DNB)", "Draw or Away (X2)"].map((label) => grade(label, FT(0, 0)));
    assert.deepEqual(grades, ["void", "won"]);
    const voided = arbSettlement(
      { legA: { name: "SportyBet", odds: 1.9, stake: 100 }, legB: { name: "BetBoro", odds: 2.2, stake: 90 } },
      ...grades,
      true,
    );
    const second = await call(settleBet, { params: { id: dnb }, body: voided.request });
    assert.equal(second.status, 200, await second.clone().text());
    assert.equal(balance("sim-sportybet"), 1110); // 1010 + 100 back
    assert.equal(balance("sim-betboro"), 1006); // 808 + 90 × 2.2
  });

  it("answers the endpoint, or 503 without a database", async () => {
    const empty = await arbResults({ request: new Request("https://oddtor.test/api/arb-results?simulation=1"), env: {} });
    assert.equal(empty.status, 503);
    const response = await call(arbResults, { query: "/arb-results?simulation=1" });
    assert.deepEqual(await response.json(), { simulation: true, results: [] });
  });
});
