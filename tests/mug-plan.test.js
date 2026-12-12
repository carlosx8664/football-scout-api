// Mug-bet rule: one mug bet per bookie on each day you arb, at 25% of that day's locked-in arb
// profit there, rounded down to 5 (10 from GHS 50), at least GHS 5.
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { onRequestGet } from "../functions/api/mug-bets/plan.js";
import { MUG_MIN_STAKE, mugStakeForProfit } from "../shared/mug-plan.js";
import { createD1 } from "./helpers/fake-d1.js";

describe("mug stake from arb profit", () => {
  it("takes 25%, rounded down to 5 below GHS 50 and to 10 from there", () => {
    const cases = [
      [90, 20], // the 2,000 arb at 4.5%: 22.50 -> 20
      [180, 45], // two of them in a day
      [16, 5], // 4.00 -> the GHS 5 minimum
      [55, 10], // 13.75 -> 10
      [110, 25], // 27.50 -> 25
      [200, 50], // exactly 50
      [230, 50], // 57.50 -> 50 (steps of 10 now)
      [300, 70], // 75 -> 70
    ];
    for (const [profit, stake] of cases) assert.equal(mugStakeForProfit(profit), stake, `profit ${profit}`);
  });

  it("asks for no mug bet without arb profit", () => {
    for (const profit of [0, -12, Number.NaN, null, undefined]) {
      assert.equal(mugStakeForProfit(profit), null);
    }
  });

  it("never lets both mug bets lose more than the day's arb profit, from GHS 20 of profit", () => {
    for (let profit = 20; profit <= 2000; profit += 1) {
      assert.ok(2 * mugStakeForProfit(profit) <= profit, `profit ${profit}`);
      assert.ok(mugStakeForProfit(profit) >= MUG_MIN_STAKE);
    }
  });
});

describe("today's plan endpoint", () => {
  const FROM = "2026-12-12T00:00:00.000Z";
  const TO = "2026-12-13T00:00:00.000Z";
  let db;

  const openBet = (id, kind, a, stakeA, b, stakeB, profitPercent, createdAt, sim = 0) =>
    db
      .prepare(
        `INSERT INTO active_bets (id, event_name, bookie_a_name, bookie_a_odds, bookie_a_stake,
                                  bookie_b_name, bookie_b_odds, bookie_b_stake, profit_percent,
                                  is_simulation, created_at, kind)
         VALUES (?, ?, ?, 2.09, ?, ?, 2.09, ?, ?, ?, ?, ?)`,
      )
      .bind(id, `Bet ${id}`, a, stakeA, b, stakeB, profitPercent, sim, createdAt, kind)
      .run();

  const settled = (id, kind, a, b, profit, loggedAt, type = "win") =>
    db
      .prepare(
        `INSERT INTO history (id, event_name, net_profit, is_simulation, settled_at, settlement_type,
                              kind, logged_at, bookie_a_name, bookie_a_stake, bookie_b_name, bookie_b_stake)
         VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, 10, ?, ?)`,
      )
      .bind(id, `Settled ${id}`, profit, loggedAt, type, kind, loggedAt, a, b, b ? 10 : 0)
      .run();

  const plan = async (query = `?simulation=0&from=${FROM}&to=${TO}`) => {
    const response = await onRequestGet({
      request: new Request(`https://oddtor.test/api/mug-bets/plan${query}`),
      env: { DB: db },
    });
    return { status: response.status, body: await response.json() };
  };

  beforeEach(async () => {
    db = createD1();
    // Morning: a GHS 2,000 arb at 4.5%, still open (match in two days): GHS 90 locked in.
    await openBet("a1", "arb", "SportyBet", 1000, "BetBoro", 1000, 4.5, "2026-12-12T09:00:00.000Z");
    // Afternoon: an arb on SportyBet + MSport placed and settled today: GHS 30.
    await settled("a2", "arb", "SportyBet", "MSport", 30, "2026-12-12T13:00:00.000Z");
    // Not today, cancelled, or simulation: never counted.
    await openBet("a3", "arb", "SportyBet", 500, "BetBoro", 500, 5, "2026-12-11T20:00:00.000Z");
    await settled("a4", "arb", "SportyBet", "BetBoro", 0, "2026-12-12T10:00:00.000Z", "cancelled");
    await openBet("a5", "arb", "SportyBet", 500, "BetBoro", 500, 9, "2026-12-12T10:00:00.000Z", 1);
    // Today's mug bets so far: one open on SportyBet, one settled on BetBoro; a cancelled one
    // on MSport does not count.
    await openBet("m1", "muggy", "SportyBet", 20, "SportyBet", 0, 0, "2026-12-12T09:30:00.000Z");
    await settled("m2", "muggy", "BetBoro", null, -20, "2026-12-12T09:40:00.000Z", "loss");
    await settled("m3", "muggy", "MSport", null, 0, "2026-12-12T14:00:00.000Z", "cancelled");
  });

  it("works out each bookie's locked-in arb profit and mug stake for the day", async () => {
    const { status, body } = await plan();
    assert.equal(status, 200);
    assert.equal(body.sharePct, 25);
    const byBookie = Object.fromEntries(body.bookies.map((row) => [row.bookie, row]));

    assert.deepEqual(byBookie.SportyBet, { bookie: "SportyBet", arbs: 2, arbProfit: 120, mugsToday: 1, stake: 30 });
    assert.deepEqual(byBookie.BetBoro, { bookie: "BetBoro", arbs: 1, arbProfit: 90, mugsToday: 1, stake: 20 });
    assert.deepEqual(byBookie.MSport, { bookie: "MSport", arbs: 1, arbProfit: 30, mugsToday: 0, stake: 5 });
  });

  it("uses the caller's local day, so yesterday's arbs drop out", async () => {
    const { body } = await plan(
      "?simulation=0&from=2026-12-11T00:00:00.000Z&to=2026-12-12T00:00:00.000Z",
    );
    assert.deepEqual(body.bookies.map((row) => [row.bookie, row.arbProfit, row.stake]), [
      ["BetBoro", 50, 10],
      ["SportyBet", 50, 10],
    ]);
  });

  it("keeps simulation separate", async () => {
    const { body } = await plan(`?simulation=1&from=${FROM}&to=${TO}`);
    assert.deepEqual(body.bookies.map((row) => [row.bookie, row.arbProfit, row.stake]), [
      ["BetBoro", 90, 20],
      ["SportyBet", 90, 20],
    ]);
  });

  it("falls back to the UTC day when the window is missing or too long", async () => {
    const { status } = await plan("?simulation=0&from=2026-12-01T00:00:00Z&to=2026-12-12T00:00:00Z");
    assert.equal(status, 200);
  });
});
