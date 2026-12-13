// Bookie Health's arb share: the last 30 days at each bookie as its traders would see them.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { onRequestGet as bookieStats } from "../functions/api/wallets/bookie-stats.js";
import { ARB_SHARE_WARN, arbPatterns, loadBetLegs } from "../shared/arb-pattern.js";
import { ensureWallets } from "../shared/wallets.js";
import { createD1 } from "./helpers/fake-d1.js";

const leg = (bookie, kind, placed) => ({ bookie, kind, placed });

describe("arb patterns", () => {
  it("counts arbs, mug and free bets, and arb days with no mug bet", () => {
    const patterns = arbPatterns([
      leg("SportyBet", "arb", "2026-12-10T09:00:00.000Z"),
      leg("SportyBet", "arb", "2026-12-10T15:00:00.000Z"),
      leg("SportyBet", "muggy", "2026-12-10T16:00:00.000Z"),
      leg("SportyBet", "arb", "2026-12-11T12:00:00.000Z"), // no mug bet that day
      leg("SportyBet", "free", "2026-12-12T12:00:00.000Z"),
      leg("BetBoro", "arb", "2026-12-10T09:00:00.000Z"),
      leg("BetBoro", "muggy", "2026-12-10T20:00:00.000Z"),
      leg("BetBoro", "muggy", "2026-12-12T20:00:00.000Z"),
    ]);
    assert.deepEqual(patterns.get("SportyBet"), {
      arbBets: 3,
      mugBets: 1,
      freeBets: 1,
      arbShare: 60,
      uncoveredDays: 1,
      lastMugAt: "2026-12-10T16:00:00.000Z",
      warn: true,
    });
    assert.deepEqual(patterns.get("BetBoro"), {
      arbBets: 1,
      mugBets: 2,
      freeBets: 0,
      arbShare: 33,
      uncoveredDays: 0,
      lastMugAt: "2026-12-12T20:00:00.000Z",
      warn: false,
    });
  });

  it("is fine at the mug rule's normal 4 arbs and 1 mug a day, and warns past it", () => {
    const day = (bookie, date, arbs) => [
      ...Array.from({ length: arbs }, (_, i) => leg(bookie, "arb", `${date}T1${i}:00:00.000Z`)),
      leg(bookie, "muggy", `${date}T19:00:00.000Z`),
    ];
    const ok = arbPatterns(day("SportyBet", "2026-12-10", 4)).get("SportyBet");
    assert.equal(ok.arbShare, 80);
    assert.equal(ok.arbShare <= ARB_SHARE_WARN, true);
    assert.equal(ok.warn, false);
    assert.equal(arbPatterns(day("SportyBet", "2026-12-10", 5)).get("SportyBet").warn, true);
  });
});

describe("bet legs from the ledger", () => {
  let db;
  const NOW = Date.parse("2026-12-13T12:00:00Z");

  const history = (id, kind, a, aStake, b, bStake, loggedAt, type = "win") =>
    db.sqlite
      .prepare(
        `INSERT INTO history (id, event_name, winning_bookie, net_profit, is_simulation, settled_at,
                              bookie_a_name, bookie_a_stake, bookie_b_name, bookie_b_stake,
                              total_stake, settlement_type, kind, logged_at)
         VALUES (?, ?, NULL, 0, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, `Bet ${id}`, loggedAt, a, aStake, b, bStake, aStake + bStake, type, kind, loggedAt);
  const open = (id, kind, a, aStake, b, bStake, createdAt) =>
    db.sqlite
      .prepare(
        `INSERT INTO active_bets (id, event_name, bookie_a_name, bookie_a_odds, bookie_a_stake,
                                  bookie_b_name, bookie_b_odds, bookie_b_stake, is_simulation,
                                  created_at, kind)
         VALUES (?, ?, ?, 2, ?, ?, 2, ?, 1, ?, ?)`,
      )
      .run(id, `Bet ${id}`, a, aStake, b, bStake, createdAt, kind);

  beforeEach(async () => {
    db = createD1();
    await ensureWallets(db, true);
    mock.timers.enable({ apis: ["Date"], now: NOW });
  });

  afterEach(() => mock.timers.reset());

  it("counts both arb legs, only a mug bet's staked leg, and skips cancelled and old bets", async () => {
    history("h1", "arb", "SportyBet", 500, "BetBoro", 510, "2026-12-12T10:00:00.000Z");
    history("h2", "muggy", "SportyBet", 10, "SportyBet", 0, "2026-12-12T11:00:00.000Z");
    history("h3", "arb", "SportyBet", 500, "BetBoro", 510, "2026-12-12T12:00:00.000Z", "cancelled");
    history("h4", "arb", "SportyBet", 500, "BetBoro", 510, "2026-10-01T12:00:00.000Z");
    open("a1", "arb", "SportyBet", 400, "BetBoro", 410, "2026-12-13T09:00:00.000Z");

    const legs = await loadBetLegs(db, 1, NOW);
    const summary = legs.map((row) => `${row.bookie}:${row.kind}:${row.placed.slice(0, 10)}`).sort();
    assert.deepEqual(summary, [
      "BetBoro:arb:2026-12-12",
      "BetBoro:arb:2026-12-13",
      "SportyBet:arb:2026-12-12",
      "SportyBet:arb:2026-12-13",
      "SportyBet:muggy:2026-12-12",
    ]);

    const response = await bookieStats({
      request: new Request("https://oddtor.test/api/wallets/bookie-stats?simulation=1"),
      env: { DB: db },
    });
    const body = await response.json();
    const sporty = body.bookies.find((row) => row.bookie === "SportyBet");
    assert.equal(sporty.pattern.arbBets, 2);
    assert.equal(sporty.pattern.uncoveredDays, 1); // today: arb, no mug bet yet
    assert.equal(sporty.pattern.warn, true);
    assert.equal(body.totals.pattern, undefined);
  });
});
