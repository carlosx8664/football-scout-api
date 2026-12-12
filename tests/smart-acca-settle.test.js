// One-click settling: open SmartACCA slips and fan bets graded from SportyBet's final scores.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { onRequestPost as recordSlip } from "../functions/api/smart-acca/slips.js";
import { fanLeg, legBooking, loadSlipResults, slipVerdict } from "../shared/smart-acca-settle.js";
import { createD1 } from "./helpers/fake-d1.js";

const NOW = Date.parse("2026-12-13T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const ended = (home, away) => ({ matchStatus: "Ended", status: 4, setScore: `${home}:${away}` });

describe("slip verdict", () => {
  const leg = (result, odds = 1.5) => ({ result, odds });

  it("is lost as soon as one leg loses, even with matches still to play", () => {
    assert.deepEqual(slipVerdict([leg("won"), leg("lost"), leg(null)], 10, 3.4), { verdict: "lost", payout: 0 });
  });

  it("waits for every leg, and leaves corners/bookings to the manual form", () => {
    assert.equal(slipVerdict([leg("won"), leg(null)], 10, 2.25).verdict, "pending");
    assert.equal(slipVerdict([leg("won"), leg("ungraded")], 10, 2.25).verdict, "unknown");
    assert.equal(slipVerdict([leg("won"), leg("unknown")], 10, 2.25).verdict, "unknown");
  });

  it("pays stake × logged odds, with void legs at 1.00", () => {
    assert.deepEqual(slipVerdict([leg("won", 1.5), leg("won", 1.5)], 10, 2.25), { verdict: "won", payout: 22.5 });
    assert.deepEqual(slipVerdict([leg("won", 1.5), leg("void", 2)], 10, 3), { verdict: "won", payout: 15 });
    assert.deepEqual(slipVerdict([leg("void"), leg("void")], 10, 2.25), { verdict: "void", payout: 10 });
  });
});

describe("leg bookings", () => {
  it("uses the saved booking", () => {
    assert.deepEqual(legBooking({ booking: { marketId: "18", outcomeId: "12", specifier: "total=2.5" } }), {
      marketId: "18",
      outcomeId: "12",
      specifier: "total=2.5",
    });
  });

  it("rebuilds an older slip's booking from its market and selection", () => {
    const booking = legBooking({
      home: "Hamburger SV",
      away: "Schalke 04",
      market: "1X2",
      selection: "Schalke 04",
      eventId: "sr:match:1",
    });
    assert.deepEqual(booking, { marketId: "1", outcomeId: "3", specifier: "" });
    assert.equal(legBooking({ home: "A", away: "B", selection: "A" }), null);
  });

  it("reads a fan bet's side from its logged label", () => {
    const row = (selection) => ({
      event_name: "Fan bet - FC Barcelona vs Real Sociedad",
      selection,
      odds: 1.45,
      kickoff: NOW,
      sr_event_id: "sr:match:5",
    });
    assert.deepEqual(fanLeg(row("FC Barcelona to win")).booking, { marketId: "1", outcomeId: "1", specifier: "" });
    assert.deepEqual(fanLeg(row("Real Sociedad to win")).booking, { marketId: "1", outcomeId: "3", specifier: "" });
    assert.equal(fanLeg(row("Draw")).booking, null);
    assert.equal(fanLeg({ event_name: "SmartACCA - Double" }), null);
  });
});

describe("open slip results", () => {
  async function openBet(db, id, eventName, { odds = 2.25, stake = 10, selection = "", kickoff = null, srEventId = null, sim = 0 } = {}) {
    await db
      .prepare(
        `INSERT INTO active_bets (id, event_name, bookie_a_name, bookie_a_odds, bookie_a_stake,
                                  bookie_b_name, bookie_b_odds, bookie_b_stake, profit_percent,
                                  is_simulation, kind, bookie_a_selection, kickoff, sr_event_id)
         VALUES (?, ?, 'SportyBet', ?, ?, 'SportyBet', 1.01, 0, 0, ?, 'muggy', ?, ?, ?)`,
      )
      .bind(id, eventName, odds, stake, sim, selection, kickoff, srEventId)
      .run();
  }

  const slipLeg = (eventId, home, away, selection, kickoffAt, booking) => ({
    home,
    away,
    market: "1X2",
    selection,
    odds: 1.5,
    probability: 60,
    kickoffAt,
    booking: { eventId, ...booking },
  });

  async function track(db, activeBetId, legs) {
    const request = new Request("https://oddtor.test/api/smart-acca/slips", {
      method: "POST",
      body: JSON.stringify({ activeBetId, simulation: false, legs }),
    });
    const response = await recordSlip({ request, env: { DB: db } });
    assert.equal(response.status, 201, await response.clone().text());
  }

  it("grades slips and fan bets, and only looks up matches that should be over", async () => {
    const db = createD1();
    const done = NOW - 4 * HOUR;
    const later = NOW + 4 * HOUR;
    const home = { marketId: "1", outcomeId: "1", specifier: "" };

    await openBet(db, "won-slip", "SmartACCA - Double");
    await track(db, "won-slip", [
      slipLeg("sr:match:1", "A", "B", "A", done, home),
      slipLeg("sr:match:2", "C", "D", "C", done, home),
    ]);
    await openBet(db, "lost-slip", "SmartACCA - Double #2");
    await track(db, "lost-slip", [
      slipLeg("sr:match:3", "E", "F", "E", done, home),
      slipLeg("sr:match:9", "G", "H", "G", later, home),
    ]);
    await openBet(db, "fan", "Fan bet - FC Barcelona vs Real Sociedad", {
      odds: 1.45,
      selection: "FC Barcelona to win",
      kickoff: done,
      srEventId: "sr:match:4",
    });
    await openBet(db, "other-mug", "Some acca");
    await openBet(db, "sim-fan", "Fan bet - X vs Y", { selection: "X to win", kickoff: done, srEventId: "sr:match:8", sim: 1 });

    const scores = { "sr:match:1": ended(2, 0), "sr:match:2": ended(1, 0), "sr:match:3": ended(0, 2), "sr:match:4": ended(3, 1) };
    const asked = [];
    const results = await loadSlipResults(db, 0, {
      now: NOW,
      fetchEvent: async (eventId) => {
        asked.push(eventId);
        return scores[eventId] ?? null;
      },
    });

    assert.deepEqual(asked.sort(), ["sr:match:1", "sr:match:2", "sr:match:3", "sr:match:4"]);
    const byId = Object.fromEntries(results.map((slip) => [slip.activeBetId, slip]));
    assert.deepEqual(Object.keys(byId).sort(), ["fan", "lost-slip", "won-slip"]);

    assert.equal(byId["won-slip"].verdict, "won");
    assert.equal(byId["won-slip"].payout, 22.5);
    assert.equal(byId["won-slip"].fan, false);
    assert.deepEqual(byId["won-slip"].legs.map((leg) => leg.score), ["2-0", "1-0"]);

    assert.equal(byId["lost-slip"].verdict, "lost");
    assert.deepEqual(byId["lost-slip"].legs.map((leg) => leg.result), ["lost", null]);

    assert.equal(byId.fan.verdict, "won");
    assert.equal(byId.fan.fan, true);
    assert.equal(byId.fan.payout, 14.5);
  });

  it("caps SportyBet lookups per request", async () => {
    const db = createD1();
    const done = NOW - 4 * HOUR;
    const home = { marketId: "1", outcomeId: "1", specifier: "" };
    await openBet(db, "slip", "SmartACCA - Treble");
    await track(db, "slip", [1, 2, 3].map((n) => slipLeg(`sr:match:${n}`, `H${n}`, `A${n}`, `H${n}`, done, home)));

    let calls = 0;
    const [slip] = await loadSlipResults(db, 0, {
      now: NOW,
      maxEvents: 2,
      fetchEvent: async () => {
        calls += 1;
        return ended(1, 0);
      },
    });
    assert.equal(calls, 2);
    assert.equal(slip.verdict, "pending");
  });
});

describe("results endpoint", () => {
  it("answers with the mode's open slips, or 503 without a database", async () => {
    const { onRequestGet } = await import("../functions/api/smart-acca/results.js");
    const request = new Request("https://oddtor.test/api/smart-acca/results?simulation=1");
    assert.equal((await onRequestGet({ request, env: {} })).status, 503);

    const response = await onRequestGet({ request, env: { DB: createD1() } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { simulation: true, slips: [] });
  });
});
