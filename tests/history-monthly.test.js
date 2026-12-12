// Monthly mug-tax scoreboard: months follow History's own day rule, cancelled bets count as
// nothing, modes never mix, and a month's total equals what History shows for that month.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { onRequestGet as historyGet } from "../functions/api/history.js";
import { buildMonths, monthKey, onRequestGet } from "../functions/api/history/monthly.js";
import { createD1 } from "./helpers/fake-d1.js";

const NOW = Date.UTC(2026, 11, 12, 12);
let db;

async function addHistory(row) {
  const {
    id,
    kind = null,
    profit,
    type = "win",
    sim = 0,
    loggedAt = null,
    settledAt,
    kickoff = null,
    stake = 10,
    free = 0,
  } = row;
  await db
    .prepare(
      `INSERT INTO history (id, event_name, net_profit, is_simulation, settled_at, settlement_type,
                            kind, logged_at, kickoff, total_stake, is_free_bet)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, `Event ${id}`, profit, sim, settledAt, type, kind, loggedAt, kickoff, stake, free)
    .run();
}

async function addOpen(id, kind, stake, sim = 0) {
  await db
    .prepare(
      `INSERT INTO active_bets (id, event_name, bookie_a_name, bookie_a_odds, bookie_a_stake,
                                bookie_b_name, bookie_b_odds, bookie_b_stake, is_simulation, kind)
       VALUES (?, ?, 'SportyBet', 2.5, ?, 'BetBoro', 1, 0, ?, ?)`,
    )
    .bind(id, `Open ${id}`, stake, sim, kind)
    .run();
}

async function scoreboard(query = "") {
  const response = await onRequestGet({
    request: new Request(`https://oddtor.test/api/history/monthly?simulation=0${query}`),
    env: { DB: db },
  });
  return { status: response.status, body: await response.json() };
}

beforeEach(async () => {
  mock.timers.enable({ apis: ["Date"], now: NOW });
  db = createD1();

  // November: arbs, a free bet and mug bets, including the edge cases.
  await addHistory({ id: "a1", kind: "arb", profit: 40, settledAt: "2026-11-10T20:00:00Z", kickoff: Date.UTC(2026, 10, 10, 15) });
  // Played 30 Nov, settled 2 Dec: an arb belongs to its match day.
  await addHistory({ id: "a2", kind: "arb", profit: 37.1, settledAt: "2026-12-02T09:00:00Z", kickoff: Date.UTC(2026, 10, 30, 19) });
  await addHistory({ id: "f1", kind: "free", free: 1, profit: 33.3, settledAt: "2026-11-20T20:00:00Z", loggedAt: "2026-11-20T10:00:00Z" });
  await addHistory({ id: "m1", kind: "muggy", profit: -15, type: "loss", settledAt: "2026-11-05T20:00:00Z", loggedAt: "2026-11-05T10:00:00Z" });
  await addHistory({ id: "m2", kind: "muggy", profit: 10.87, settledAt: "2026-11-06T20:00:00Z", loggedAt: "2026-11-06T10:00:00Z" });
  // Placed 30 Nov, settled 1 Dec: a mug bet belongs to the day it was placed.
  await addHistory({ id: "m3", kind: "muggy", profit: -15, type: "loss", settledAt: "2026-12-01T08:00:00Z", loggedAt: "2026-11-30T21:00:00Z" });
  await addHistory({ id: "m4", kind: "muggy", profit: 0, type: "cancelled", settledAt: "2026-11-07T20:00:00Z", loggedAt: "2026-11-07T10:00:00Z" });

  // December so far: one mug loss, no arbs yet.
  await addHistory({ id: "m5", kind: "muggy", profit: -20, type: "loss", settledAt: "2026-12-10T20:00:00Z", loggedAt: "2026-12-10T10:00:00Z" });

  // Simulation rows never reach the real scoreboard.
  await addHistory({ id: "s1", kind: "arb", sim: 1, profit: 239.1, settledAt: "2026-12-05T20:00:00Z", kickoff: Date.UTC(2026, 11, 5, 15) });

  await addOpen("o1", "muggy", 15);
  await addOpen("o2", "muggy", 15);
  await addOpen("o3", "arb", 100);
  await addOpen("o4", "muggy", 50, 1);
});

afterEach(() => mock.timers.reset());

describe("monthly scoreboard", () => {
  it("adds up each month by History's day rule", async () => {
    const { status, body } = await scoreboard();
    assert.equal(status, 200);
    assert.equal(body.months.length, 6);
    assert.deepEqual(body.months.map((row) => row.month), ["2026-12", "2026-11", "2026-10", "2026-09", "2026-08", "2026-07"]);

    const [december, november] = body.months;
    assert.equal(december.current, true);
    assert.equal(november.current, false);

    assert.deepEqual(november.arb, { bets: 2, won: 2, lost: 0, staked: 20, profit: 77.1 });
    assert.equal(november.free.profit, 33.3);
    assert.deepEqual(
      november.mug,
      { bets: 3, won: 1, lost: 2, staked: 30, profit: -19.13 },
      "the cancelled mug bet counts as nothing",
    );
    assert.equal(november.left, 91.27);
    assert.equal(november.mugCover, 25, "19.13 of 77.10 arb profit, as Bookie Health's Cover");

    assert.deepEqual(december.arb, { bets: 0, won: 0, lost: 0, staked: 0, profit: 0 });
    assert.equal(december.mug.profit, -20);
    assert.equal(december.mugCover, null, "no arb profit to measure against");
    assert.equal(december.left, -20);

    assert.deepEqual(body.months[2].mug, { bets: 0, won: 0, lost: 0, staked: 0, profit: 0 });
  });

  it("reports open mug bets for the mode only, and never open arbs", async () => {
    const { body } = await scoreboard();
    assert.deepEqual(body.openMugBets, { bets: 2, staked: 30 });
  });

  it("keeps simulation separate", async () => {
    const response = await onRequestGet({
      request: new Request("https://oddtor.test/api/history/monthly?simulation=1&months=2"),
      env: { DB: db },
    });
    const body = await response.json();
    assert.equal(body.months.length, 2);
    assert.equal(body.months[0].arb.profit, 239.1);
    assert.equal(body.months[1].arb.profit, 0);
    assert.deepEqual(body.openMugBets, { bets: 1, staked: 50 });
  });

  it("each month's total equals what History lists for that month", async () => {
    const { body } = await scoreboard();
    for (const row of body.months.slice(0, 2)) {
      const from = `${row.month}-01`;
      const last = new Date(Date.UTC(Number(row.month.slice(0, 4)), Number(row.month.slice(5)), 0));
      const to = last.toISOString().slice(0, 10);
      const response = await historyGet({
        request: new Request(`https://oddtor.test/api/history?simulation=0&from=${from}&to=${to}`),
        env: { DB: db },
      });
      const history = await response.json();
      const listed = history.entries.reduce((sum, entry) => sum + entry.netProfit, 0);
      assert.equal(Math.round(listed * 100) / 100, row.left, row.month);
    }
  });

  it("caps the number of months", async () => {
    assert.equal((await scoreboard("&months=99")).body.months.length, 24);
    assert.equal((await scoreboard("&months=abc")).body.months.length, 6);
  });
});

describe("month helpers", () => {
  it("steps back across a year boundary", () => {
    const now = new Date(Date.UTC(2026, 0, 15));
    assert.equal(monthKey(now, 0), "2026-01");
    assert.equal(monthKey(now, 1), "2025-12");
  });

  it("ignores rows outside the window and unknown columns", () => {
    const months = buildMonths(
      [
        { month: "2020-01", bucket: "arb", bets: 1, won: 1, lost: 0, staked: 5, profit: 5 },
        { month: "2026-12", bucket: "other", bets: 1, won: 1, lost: 0, staked: 5, profit: 5 },
      ],
      new Date(NOW),
      1,
    );
    assert.equal(months.length, 1);
    assert.equal(months[0].left, 0);
  });
});
