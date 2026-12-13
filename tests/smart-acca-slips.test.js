// SmartACCA track record: slips are recorded against the muggy bet they were logged as, and their
// result is read from History when that bet is settled or cancelled. Real SQLite via fake-d1.
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import { onRequestPost as logBet } from "../functions/api/active-bets.js";
import { onRequestDelete as cancelBet } from "../functions/api/active-bets/[id].js";
import { onRequestPost as settleBet } from "../functions/api/active-bets/[id]/settle.js";
import { onRequestGet as readRecord, onRequestPost as recordSlip, summarize } from "../functions/api/smart-acca/slips.js";
import { ensureWallets } from "../shared/wallets.js";
import { createD1 } from "./helpers/fake-d1.js";

let db;

function call(handler, { body, method = "POST", query = "", params = {} } = {}) {
  const request = new Request(`https://oddtor.test/api${query}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return handler({ request, env: { DB: db }, params });
}

async function result(responsePromise) {
  const response = await responsePromise;
  return { status: response.status, body: await response.json() };
}

const LEGS = [
  { home: "Arsenal", away: "Brentford", market: "1X2", selection: "Home Win", odds: 1.4, probability: 68, booking: { eventId: "sr:match:1" } },
  { home: "Crystal Palace", away: "Everton", market: "Double Chance", selection: "Home or Draw", odds: 1.28, probability: 74 },
];

async function logMuggy({ bookie = "SportyBet", odds = 1.79, stake = 15, simulation = true, kind = "muggy" } = {}) {
  const { status, body } = await result(
    call(logBet, {
      body: {
        eventName: `SmartACCA - ${bookie}`,
        kind,
        sport: "football",
        simulation,
        legs: [
          { name: bookie, selection: "Arsenal Home Win · Crystal Palace Home or Draw", odds, stake },
          { name: bookie, selection: "", odds: 1.01, stake: kind === "arb" ? 10 : 0 },
        ],
      },
    }),
  );
  assert.equal(status, 201, JSON.stringify(body));
  return body.id;
}

const record = (activeBetId, extra = {}) =>
  result(
    call(recordSlip, {
      body: { activeBetId, simulation: true, accaProbability: 50.3, reviewed: true, legs: LEGS, ...extra },
    }),
  );

const read = (simulation = true) =>
  result(call(readRecord, { method: "GET", query: `/smart-acca/slips?simulation=${simulation ? 1 : 0}` }));

beforeEach(async () => {
  db = createD1();
  await ensureWallets(db, true);
  await ensureWallets(db, false);
  db.sqlite.prepare("UPDATE wallets SET balance = 250").run();
});

describe("SmartACCA track record", () => {
  test("a recorded slip is open until its bet is settled, then shows the ledger's result", async () => {
    const betId = await logMuggy();
    const saved = await record(betId);
    assert.equal(saved.status, 201);

    let { body } = await read();
    assert.equal(body.summary.open, 1);
    assert.equal(body.slips[0].result, "open");
    assert.equal(body.slips[0].stake, 15, "stake comes from the ledger row");
    assert.equal(body.slips[0].combinedOdds, 1.79);
    assert.equal(body.slips[0].accaProbability, 0.503);
    assert.equal(body.slips[0].legs[0].probability, 0.68);
    assert.equal(body.slips[0].legs[0].eventId, "sr:match:1");

    const settled = await result(
      call(settleBet, { params: { id: betId }, body: { outcome: "win", winner: "a", payoutAmount: 26.85, simulation: true } }),
    );
    assert.equal(settled.status, 200, JSON.stringify(settled.body));

    ({ body } = await read());
    assert.equal(body.slips[0].result, "win");
    assert.equal(body.slips[0].netProfit, 11.85);
    assert.deepEqual(
      {
        open: body.summary.open,
        decided: body.summary.decided,
        wins: body.summary.wins,
        expectedWins: body.summary.expectedWins,
        staked: body.summary.staked,
        netProfit: body.summary.netProfit,
      },
      { open: 0, decided: 1, wins: 1, expectedWins: 0.5, staked: 15, netProfit: 11.85 },
    );
  });

  test("losses count against the hit rate; cancelled slips count for nothing", async () => {
    const lost = await logMuggy({ bookie: "SportyBet" });
    await record(lost);
    const cancelled = await logMuggy({ bookie: "BetBoro", odds: 1.85 });
    await record(cancelled, { accaProbability: 48 });

    await result(call(settleBet, { params: { id: lost }, body: { outcome: "loss", simulation: true } }));
    await result(call(cancelBet, { method: "DELETE", params: { id: cancelled }, query: "?simulation=1" }));

    const { body } = await read();
    const byBookie = Object.fromEntries(body.slips.map((slip) => [slip.bookie, slip.result]));
    assert.deepEqual(byBookie, { SportyBet: "loss", BetBoro: "cancelled" });
    assert.equal(body.summary.decided, 1);
    assert.equal(body.summary.wins, 0);
    assert.equal(body.summary.hitRate, 0);
    assert.equal(body.summary.staked, 15);
    assert.equal(body.summary.netProfit, -15);
  });

  test("keeps real and simulation records apart", async () => {
    const real = await logMuggy({ simulation: false });
    assert.equal((await record(real, { simulation: false })).status, 201);
    assert.equal((await read(true)).body.summary.slips, 0);
    assert.equal((await read(false)).body.summary.slips, 1);
    // The real bet cannot be recorded as a simulation slip.
    assert.equal((await record(real, { simulation: true })).status, 404);
  });

  test("records a slip once and only for muggy accas", async () => {
    const betId = await logMuggy();
    assert.equal((await record(betId)).status, 201);
    const again = await record(betId);
    assert.equal(again.status, 200);
    assert.equal(again.body.recorded, false);
    assert.equal((await read()).body.summary.slips, 1);

    const arb = await logMuggy({ kind: "arb", bookie: "BetBoro" });
    assert.equal((await record(arb)).status, 400);
    assert.equal((await record(betId, { legs: [LEGS[0]] })).status, 400);
  });

  test("a 12-fold is recorded; 13 legs are refused", async () => {
    const legs = (count) =>
      Array.from({ length: count }, (_, i) => ({ ...LEGS[i % 2], home: `Home ${i}`, away: `Away ${i}` }));
    assert.equal((await record(await logMuggy(), { legs: legs(13) })).status, 400);
    assert.equal((await record(await logMuggy(), { legs: legs(12) })).status, 201);
  });

  test("summary compares wins with what the prices expected", () => {
    const summary = summarize([
      { result: "win", stake: 10, netProfit: 12, accaProbability: 0.45 },
      { result: "loss", stake: 10, netProfit: -10, accaProbability: 0.45 },
      { result: "loss", stake: 10, netProfit: -10, accaProbability: 0.5 },
      { result: "cashout", stake: 10, netProfit: 2, accaProbability: 0.4 },
      { result: "open", stake: 10, netProfit: null, accaProbability: 0.4 },
    ]);
    assert.equal(summary.wins, 1);
    assert.equal(summary.decided, 3);
    assert.equal(summary.expectedWins, 1.4);
    assert.equal(summary.expectedHitRate, 46.7);
    assert.equal(summary.staked, 40);
    assert.equal(summary.netProfit, -6);
    assert.equal(summary.open, 1);
  });
});
