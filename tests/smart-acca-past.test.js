// SmartACCA "Past picks": grading from SportyBet's final score, the what-if slips, the honesty
// table, and the panel endpoint against a real (in-memory) D1.
import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

import { onRequestGet } from "../functions/api/smart-acca/past.js";
import {
  VOID_AFTER_MS,
  calibrationBands,
  finalScore,
  gradeBooking,
  gradeLeg,
  summarizePast,
  whatIfSlip,
} from "../shared/smart-acca-grade.js";
import { gradePending, loadLegs, recordSnapshot } from "../shared/smart-acca-legs.js";
import { createD1 } from "./helpers/fake-d1.js";

const booking = (marketId, outcomeId, specifier = "") => ({ marketId, outcomeId, specifier });
const ended = (gameScore, setScore) => ({ matchStatus: "Ended", status: 4, gameScore, setScore });

describe("final score", () => {
  it("reads the 90-minute score from the two halves, as SportyBet returned it on 12 Dec", () => {
    assert.deepEqual(finalScore(ended(["0:3", "1:0"], "1:3")), { state: "final", home: 1, away: 3 });
  });

  it("leaves extra time out of a cup tie", () => {
    const event = { matchStatus: "AET", gameScore: ["1:0", "0:1", "1:0", "0:0"], setScore: "2:1" };
    assert.deepEqual(finalScore(event), { state: "final", home: 1, away: 1 });
  });

  it("falls back to the full score, and waits for a match not yet ended", () => {
    assert.deepEqual(finalScore(ended([], "2:2")), { state: "final", home: 2, away: 2 });
    assert.deepEqual(finalScore({ matchStatus: "2nd half", status: 1, setScore: "1:0" }), { state: "pending" });
    assert.deepEqual(finalScore(null), { state: "pending" });
    assert.deepEqual(finalScore({ matchStatus: "Cancelled" }), { state: "called-off" });
  });
});

describe("grading a leg", () => {
  const score = (home, away) => ({ home, away });

  it("settles every market the panel books", () => {
    assert.equal(gradeBooking(booking("1", "1"), score(2, 1)), "won");
    assert.equal(gradeBooking(booking("1", "1"), score(1, 1)), "lost");
    assert.equal(gradeBooking(booking("1", "2"), score(1, 1)), "won");
    assert.equal(gradeBooking(booking("1", "3"), score(0, 2)), "won");
    assert.equal(gradeBooking(booking("10", "9"), score(1, 1)), "won", "home or draw");
    assert.equal(gradeBooking(booking("10", "9"), score(0, 1)), "lost");
    assert.equal(gradeBooking(booking("10", "10"), score(1, 1)), "lost", "home or away");
    assert.equal(gradeBooking(booking("10", "11"), score(0, 0)), "won", "draw or away");
    assert.equal(gradeBooking(booking("11", "4"), score(1, 1)), "void", "draw no bet refunds a draw");
    assert.equal(gradeBooking(booking("11", "5"), score(0, 1)), "won");
    assert.equal(gradeBooking(booking("18", "12", "total=2.5"), score(2, 1)), "won");
    assert.equal(gradeBooking(booking("18", "13", "total=2.5"), score(2, 1)), "lost");
    assert.equal(gradeBooking(booking("18", "12", "total=2"), score(1, 1)), "void", "whole line pushes");
    assert.equal(gradeBooking(booking("29", "74"), score(1, 1)), "won");
    assert.equal(gradeBooking(booking("29", "76"), score(1, 0)), "won");
  });

  it("leaves corners and bookings out: the score cannot settle them", () => {
    assert.equal(gradeBooking(booking("166", "12", "total=9.5"), score(1, 0)), null);
    assert.equal(gradeLeg(booking("139", "13", "total=4.5"), ended(["1:0", "0:0"]), 0, 1).result, "ungraded");
  });

  it("voids a match with no result three days after kickoff, and waits before that", () => {
    const kickoff = Date.UTC(2026, 11, 12, 15);
    const pending = { matchStatus: "Not start", status: 0 };
    assert.equal(gradeLeg(booking("1", "1"), pending, kickoff, kickoff + 4 * 3600_000), null);
    assert.deepEqual(gradeLeg(booking("1", "1"), pending, kickoff, kickoff + VOID_AFTER_MS + 1), {
      result: "void",
      score: null,
    });
    assert.deepEqual(gradeLeg(booking("1", "1"), ended(["1:0", "1:0"]), kickoff, kickoff + 1), {
      result: "won",
      score: "2-0",
    });
  });
});

describe("what-if slips and totals", () => {
  const leg = (rank, odds, result) => ({ pick_rank: rank, odds, result, probability: 0.75 });

  it("builds the double, treble and 4-fold from the day's top legs", () => {
    const picks = [leg(1, 1.25, "won"), leg(2, 1.28, "won"), leg(3, 1.27, "lost"), leg(4, 1.27, "won")];
    assert.deepEqual(whatIfSlip(picks, 2, 15), { size: 2, odds: 1.6, result: "won", profit: 9 });
    assert.deepEqual(whatIfSlip(picks, 3, 15), { size: 3, odds: 2.03, result: "lost", profit: -15 });
    assert.equal(whatIfSlip(picks.slice(0, 3), 4, 15), null, "no 4-fold on a 3-leg day");
  });

  it("drops a void leg at odds 1.00 and waits on a leg still to play", () => {
    const voided = [leg(1, 1.5, "won"), leg(2, 1.4, "void")];
    assert.deepEqual(whatIfSlip(voided, 2, 10), { size: 2, odds: 2.1, result: "won", profit: 5 });
    const playing = [leg(1, 1.5, "won"), leg(2, 1.4, null)];
    assert.equal(whatIfSlip(playing, 2, 10).result, "pending");
    assert.equal(whatIfSlip([leg(1, 1.5, null), leg(2, 1.4, "lost")], 2, 10).result, "lost", "one loss decides it");
  });

  it("adds the days up per slip size, newest day first", () => {
    const rows = [
      { day: "2026-12-12", ...leg(1, 1.5, "won") },
      { day: "2026-12-12", ...leg(2, 1.4, "won") },
      { day: "2026-12-13", ...leg(1, 1.3, "lost") },
      { day: "2026-12-13", ...leg(2, 1.3, "won") },
      { day: "2026-12-13", day_extra: true, pick_rank: null, odds: 1.9, result: "won", probability: 0.6 },
    ];
    const past = summarizePast(rows, 10);
    assert.deepEqual(past.days.map((day) => day.day), ["2026-12-13", "2026-12-12"]);
    assert.equal(past.days[0].picks.length, 2, "shortlisted legs outside the slip are not picks");
    const double = past.totals.find((total) => total.size === 2);
    assert.deepEqual(double, { size: 2, won: 1, lost: 1, pending: 0, profit: 1 }, "won 2.10 (+11) and lost 10");
  });

  it("the honesty table counts every graded leg in its band", () => {
    const rows = [
      { probability: 0.77, result: "won" },
      { probability: 0.75, result: "lost" },
      { probability: 0.72, result: "won" },
      { probability: 0.72, result: "void" },
      { probability: 0.58, result: null },
    ];
    const band = calibrationBands(rows).find((entry) => entry.label === "70–80%");
    assert.deepEqual(band, { label: "70–80%", legs: 3, won: 2, predicted: 75, actual: 67 });
    assert.equal(calibrationBands(rows).find((entry) => entry.label === "55–60%").legs, 0);
  });
});

describe("Past picks endpoint", () => {
  afterEach(() => mock.restoreAll());

  const NOW = Date.UTC(2026, 11, 13, 9);
  const DAY = "2026-12-12";
  const shortlist = [
    ["sr:match:1", "1", "1", "", "Arsenal", "Arsenal to win", 0.77, 1.25, 1],
    ["sr:match:2", "10", "9", "", "Inter", "Inter or draw", 0.76, 1.28, 2],
    ["sr:match:3", "18", "12", "total=1.5", "Lazio", "Over 1.5 goals", 0.7, 1.3, null],
    ["sr:match:4", "1", "1", "", "Lens", "Lens to win", 0.6, 1.6, null],
  ].map(([eventId, marketId, outcomeId, specifier, home, label, chance, odds, pickRank], index) => ({
    rank: index + 1,
    pickRank,
    booking: { eventId, marketId, outcomeId, specifier },
    home,
    away: "Opponent",
    league: "League",
    label,
    chance,
    odds,
    // Match 4 kicked off an hour ago: too soon to look up.
    kickoffAt: eventId === "sr:match:4" ? NOW - 3600_000 : Date.UTC(2026, 11, 12, 15),
    keep: true,
    reason: "ok",
  }));

  const SCORES = {
    "sr:match:1": ended(["1:0", "1:0"], "2:0"),
    "sr:match:2": ended(["0:1", "0:0"], "0:1"),
    "sr:match:3": ended(["1:0", "1:1"], "2:1"),
  };

  it("grades finished legs on open and returns the day's cards, totals and honesty table", async () => {
    const db = createD1();
    assert.equal(await recordSnapshot(db, DAY, shortlist), 4);

    const looked = [];
    mock.method(Date, "now", () => NOW);
    mock.method(globalThis, "fetch", async (url) => {
      const eventId = new URL(String(url)).searchParams.get("eventId");
      looked.push(eventId);
      return Response.json({ bizCode: 10000, data: SCORES[eventId] ?? { matchStatus: "1st half" } });
    });

    const response = await onRequestGet({
      request: new Request("https://oddtor.test/api/smart-acca/past?stake=15&days=7"),
      env: { DB: db },
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(looked.sort(), ["sr:match:1", "sr:match:2", "sr:match:3"], "match 4 is too fresh to look up");
    assert.equal(body.graded, 3);

    const [card] = body.cards;
    assert.equal(card.day, DAY);
    assert.deepEqual(
      card.picks.map((pick) => [pick.label, pick.probability, pick.result, pick.score]),
      [
        ["Arsenal to win", 77, "won", "2-0"],
        ["Inter or draw", 76, "lost", "0-1"],
      ],
    );
    assert.deepEqual(card.slips, [{ size: 2, odds: 1.6, result: "lost", profit: -15 }]);
    const band = body.bands.find((entry) => entry.label === "70–80%");
    assert.deepEqual(band, { label: "70–80%", legs: 3, won: 2, predicted: 74, actual: 67 });

    // Opening again looks up only what is still ungraded, and a re-run of the morning snapshot
    // never overwrites a graded leg.
    looked.length = 0;
    await recordSnapshot(db, DAY, shortlist.map((leg) => ({ ...leg, odds: 9 })));
    await onRequestGet({ request: new Request("https://oddtor.test/api/smart-acca/past"), env: { DB: db } });
    assert.deepEqual(looked, []);
    const rows = await loadLegs(db, DAY);
    assert.equal(rows.find((row) => row.label === "Arsenal to win").odds, 1.25);
    assert.equal(rows.find((row) => row.label === "Lens to win").odds, 9, "ungraded legs still refresh");
  });

  it("caps SportyBet lookups per run", async () => {
    const db = createD1();
    await recordSnapshot(db, DAY, shortlist);
    const looked = [];
    const result = await gradePending(db, {
      now: NOW,
      maxEvents: 2,
      fetchEvent: async (eventId) => {
        looked.push(eventId);
        return SCORES[eventId];
      },
    });
    assert.equal(looked.length, 2);
    assert.equal(result.graded, 2);
  });

  it("rejects a malformed shortlist entry rather than storing it", async () => {
    const db = createD1();
    const bad = [
      { ...shortlist[0], chance: 1.4 },
      { ...shortlist[1], booking: { ...shortlist[1].booking, eventId: "x'; DROP TABLE" } },
      shortlist[2],
    ];
    assert.equal(await recordSnapshot(db, DAY, bad), 1);
  });

  it("says what is missing when migration 0020 is not applied", async () => {
    const db = createD1();
    await db.prepare("DROP TABLE smart_acca_legs").run();
    const response = await onRequestGet({
      request: new Request("https://oddtor.test/api/smart-acca/past"),
      env: { DB: db },
    });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /0020/);
  });
});
