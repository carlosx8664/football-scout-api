// Stage 4: every ledger change applies once, even when the same request arrives twice.
//
// The handlers run against a real SQLite database built from migrations/ (tests/helpers/fake-d1.js).
// "At the same moment" cases use raceNextBatches(2): both requests finish their reads and checks
// before either one writes, which is exactly the double-click / two-tab / retry race.

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import { onRequestPost as logBet } from "../functions/api/active-bets.js";
import { onRequestDelete as cancelBet } from "../functions/api/active-bets/[id].js";
import { onRequestPost as settleBet } from "../functions/api/active-bets/[id]/settle.js";
import { onRequestPost as logMugBet } from "../functions/api/mug-bets.js";
import { onRequestPost as settleMugBet } from "../functions/api/mug-bets/[id]/settle.js";
import { onRequestDelete as reverseTransfer } from "../functions/api/transfers/[id].js";
import { onRequestPost as injectCapital } from "../functions/api/wallets/capital-injection.js";
import { onRequestPost as moveCash } from "../functions/api/wallets/[id]/transfers.js";
import { onRequestPost as recycle } from "../functions/api/wallets/recycle.js";
import { ensureWallets, walletPayload } from "../shared/wallets.js";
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

const balance = (walletId) =>
  db.sqlite.prepare("SELECT balance FROM wallets WHERE id = ?").get(walletId).balance;
const setBalance = (walletId, value) =>
  db.sqlite.prepare("UPDATE wallets SET balance = ? WHERE id = ?").run(value, walletId);
const count = (sql, ...params) => db.sqlite.prepare(sql).get(...params).n;
const reserve = (mode) =>
  db.sqlite.prepare("SELECT balance FROM cash_reserve WHERE is_simulation = ?").get(mode)?.balance ??
  0;

const ARB = {
  kind: "arb",
  eventName: "Cagliari vs Venezia FC",
  srEventId: "sr:match:71945468",
  legs: [
    { name: "SportyBet", selection: "Over 3.5", odds: 2.5, stake: 40 },
    { name: "BetBoro", selection: "Under 3.5", odds: 1.8, stake: 60 },
  ],
};

async function logArb({ simulation = true, ...overrides } = {}) {
  const { status, body } = await result(call(logBet, { body: { ...ARB, ...overrides, simulation } }));
  assert.equal(status, 201, JSON.stringify(body));
  return body.id;
}

const settle = (id, simulation = true) =>
  result(
    call(settleBet, {
      params: { id },
      body: { outcome: "win", winner: "a", simulation },
    }),
  );
const cancel = (id, simulation = true) =>
  result(call(cancelBet, { method: "DELETE", params: { id }, query: `?simulation=${simulation ? 1 : 0}` }));

beforeEach(async () => {
  db = createD1();
  await ensureWallets(db, true);
  await ensureWallets(db, false);
  for (const id of ["sim-sportybet", "sim-betboro", "real-sportybet", "real-betboro"]) {
    setBalance(id, 250);
  }
});

describe("settling an arb", () => {
  test("a repeated settle pays once and writes one history row", async () => {
    const id = await logArb();
    assert.equal(balance("sim-sportybet"), 210);

    const first = await settle(id);
    assert.equal(first.status, 200);
    assert.equal(balance("sim-sportybet"), 310); // 210 + 40 × 2.5

    const second = await settle(id);
    assert.equal(second.status, 404); // the bet is gone, so the repeat is refused
    assert.equal(balance("sim-sportybet"), 310);
    assert.equal(count("SELECT count(*) AS n FROM history"), 1);
  });

  test("two settles at the same moment pay once", async () => {
    const id = await logArb();
    db.raceNextBatches(2);
    const [a, b] = await Promise.all([settle(id), settle(id)]);

    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.match((a.status === 409 ? a : b).body.error, /already settled or cancelled/);
    assert.equal(balance("sim-sportybet"), 310);
    assert.equal(count("SELECT count(*) AS n FROM history"), 1);
    assert.equal(count("SELECT count(*) AS n FROM active_bets"), 0);
  });

  test("a settle and a cancel at the same moment apply only one of them", async () => {
    const id = await logArb();
    db.raceNextBatches(2);
    const [settled, cancelled] = await Promise.all([settle(id), cancel(id)]);

    assert.deepEqual([settled.status, cancelled.status].sort(), [200, 409]);
    assert.equal(count("SELECT count(*) AS n FROM history"), 1);
    // Either the win (SportyBet 210 + 100, BetBoro 190) or the refund (250 / 250); both
    // together would leave 350 / 250.
    const pair = `${balance("sim-sportybet")}/${balance("sim-betboro")}`;
    assert.ok(pair === "310/190" || pair === "250/250", `unexpected balances ${pair}`);
  });
});

describe("cancelling an arb", () => {
  test("two cancels at the same moment refund once", async () => {
    const id = await logArb();
    db.raceNextBatches(2);
    const [a, b] = await Promise.all([cancel(id), cancel(id)]);

    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal(balance("sim-sportybet"), 250);
    assert.equal(balance("sim-betboro"), 250);
    assert.equal(count("SELECT count(*) AS n FROM history WHERE settlement_type = 'cancelled'"), 1);
  });
});

describe("logging an arb", () => {
  test("the same arb logged twice at the same moment creates one bet and one debit", async () => {
    db.raceNextBatches(2);
    const [a, b] = await Promise.all([
      result(call(logBet, { body: { ...ARB, simulation: true } })),
      result(call(logBet, { body: { ...ARB, simulation: true } })),
    ]);

    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    assert.match((a.status === 409 ? a : b).body.error, /already have an active bet/);
    assert.equal(count("SELECT count(*) AS n FROM active_bets"), 1);
    assert.equal(balance("sim-sportybet"), 210);
    assert.equal(balance("sim-betboro"), 190);
  });

  test("a stake the wallet can no longer cover is refused cleanly and nothing applies", async () => {
    // Both bets pass the balance check (250 each side), but together they need 300 on SportyBet.
    db.raceNextBatches(2);
    const big = (eventName, srEventId) => ({
      ...ARB,
      eventName,
      srEventId,
      legs: [
        { ...ARB.legs[0], stake: 150 },
        { ...ARB.legs[1], stake: 10 },
      ],
      simulation: true,
    });
    const [a, b] = await Promise.all([
      result(call(logBet, { body: big("Match One", "sr:match:1") })),
      result(call(logBet, { body: big("Match Two", "sr:match:2") })),
    ]);

    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    assert.match((a.status === 409 ? a : b).body.error, /Not enough funds/);
    assert.equal(count("SELECT count(*) AS n FROM active_bets"), 1);
    assert.equal(balance("sim-sportybet"), 100);
    assert.equal(balance("sim-betboro"), 240); // the refused bet's BetBoro leg was rolled back
  });
});

describe("mug bets", () => {
  const logMug = (stake) =>
    result(
      call(logMugBet, {
        body: { bookie: "SportyBet", eventName: "Acca", stake, odds: 3, simulation: true },
      }),
    );

  test("two settles of the same mug bet at the same moment pay once", async () => {
    const logged = await logMug(20);
    assert.equal(logged.status, 201);
    const id = logged.body.mugBet.id;
    assert.equal(balance("sim-sportybet"), 230);

    db.raceNextBatches(2);
    const settleIt = () =>
      result(call(settleMugBet, { params: { id }, body: { won: true, simulation: true } }));
    const [a, b] = await Promise.all([settleIt(), settleIt()]);

    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal(balance("sim-sportybet"), 290); // 230 + 20 × 3, once
  });

  test("two mug bets that together overdraw the wallet: one goes through, one is refused", async () => {
    db.raceNextBatches(2);
    const [a, b] = await Promise.all([logMug(150), logMug(150)]);

    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    assert.equal(balance("sim-sportybet"), 100);
    assert.equal(count("SELECT count(*) AS n FROM mug_bets"), 1);
  });
});

describe("MOMO reserve", () => {
  const inject = (amount) =>
    result(call(injectCapital, { body: { amount, simulation: true } }));

  test("two capital injections at the same moment are both counted", async () => {
    db.raceNextBatches(2);
    const [a, b] = await Promise.all([inject(100), inject(100)]);

    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(reserve(1), 200);
  });

  test("two top-ups from MOMO at the same moment both come out of the reserve", async () => {
    await inject(500);
    db.raceNextBatches(2);
    const topUp = (walletId) =>
      result(
        call(moveCash, {
          params: { id: walletId },
          body: { kind: "deposit", amount: 100, simulation: true },
        }),
      );
    const [a, b] = await Promise.all([topUp("sim-sportybet"), topUp("sim-betboro")]);

    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(reserve(1), 300);
    assert.equal(balance("sim-sportybet"), 350);
    assert.equal(balance("sim-betboro"), 350);
  });

  test("a capital injection reversed twice at the same moment comes off MOMO once", async () => {
    await inject(300);
    const { id } = db.sqlite
      .prepare("SELECT id FROM wallet_transfers WHERE transfer_type = 'CAPITAL_INJECTION'")
      .get();

    db.raceNextBatches(2);
    const reverse = () =>
      result(call(reverseTransfer, { method: "DELETE", params: { id }, query: "?simulation=1" }));
    const [a, b] = await Promise.all([reverse(), reverse()]);

    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal(reserve(1), 0);
  });
});

describe("REAL and SIMULATION stay separate", () => {
  test("a simulation bet cannot be settled or cancelled from real mode", async () => {
    const id = await logArb({ simulation: true });
    const realBefore = [balance("real-sportybet"), balance("real-betboro")];

    assert.equal((await settle(id, false)).status, 404);
    assert.equal((await cancel(id, false)).status, 404);

    assert.deepEqual([balance("real-sportybet"), balance("real-betboro")], realBefore);
    assert.equal(count("SELECT count(*) AS n FROM active_bets WHERE is_simulation = 1"), 1);
  });

  test("settling a real bet credits only real wallets", async () => {
    const id = await logArb({ simulation: false });
    const simBefore = balance("sim-sportybet");

    assert.equal((await settle(id, false)).status, 200);
    assert.equal(balance("real-sportybet"), 310);
    assert.equal(balance("sim-sportybet"), simBefore);
  });
});

describe("Stage 5 server-side checks", () => {
  test("a top-up larger than the stored MOMO reserve is refused, whatever MOMO the request claims", async () => {
    await result(call(injectCapital, { body: { amount: 100, simulation: true } }));
    const topUp = await result(
      call(moveCash, {
        params: { id: "sim-sportybet" },
        body: { kind: "deposit", amount: 500, momo: 10_000, simulation: true },
      }),
    );

    assert.equal(topUp.status, 409);
    assert.match(topUp.body.error, /Momo holds 100/);
    assert.equal(balance("sim-sportybet"), 250);
    assert.equal(reserve(1), 100);
  });

  test("two top-ups that together exceed MOMO: one goes through, one is refused", async () => {
    await result(call(injectCapital, { body: { amount: 150, simulation: true } }));
    db.raceNextBatches(2);
    const topUp = (walletId) =>
      result(
        call(moveCash, {
          params: { id: walletId },
          body: { kind: "deposit", amount: 100, simulation: true },
        }),
      );
    const [a, b] = await Promise.all([topUp("sim-sportybet"), topUp("sim-betboro")]);

    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    assert.equal(reserve(1), 50);
    assert.equal(balance("sim-sportybet") + balance("sim-betboro"), 600);
  });

  test("a recycle between bookies does not count as new money deposited", async () => {
    const before = (await walletPayload(db, true)).cashFlow.deposited;
    const moved = await result(
      call(recycle, {
        body: {
          fromWalletId: "sim-sportybet",
          toWalletId: "sim-betboro",
          amount: 100,
          simulation: true,
        },
      }),
    );

    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.equal(balance("sim-sportybet"), 150);
    assert.equal(balance("sim-betboro"), 350);
    assert.equal((await walletPayload(db, true)).cashFlow.deposited, before);
  });

  test("a recycle has no upper cap, but stays round and within the source balance", async () => {
    setBalance("sim-betboro", 3000);
    const move = (amount) =>
      result(
        call(recycle, {
          body: { fromWalletId: "sim-betboro", toWalletId: "sim-sportybet", amount, simulation: true },
        }),
      );

    const big = await move(1000);
    assert.equal(big.status, 200, JSON.stringify(big.body));
    assert.equal(balance("sim-betboro"), 2000);
    assert.equal(balance("sim-sportybet"), 1250);

    assert.equal((await move(1025)).status, 400); // not a 50 step
    assert.equal((await move(25)).status, 400); // under GHS 50
    assert.equal((await move(2500)).status, 409); // more than BetBoro holds
    assert.equal(balance("sim-betboro"), 2000);
  });

  test("a settle that does not say how the bet ended pays nothing", async () => {
    const id = await logArb();
    const missing = await result(
      call(settleBet, { params: { id }, body: { winner: "a", simulation: true } }),
    );

    assert.equal(missing.status, 400);
    assert.match(missing.body.error, /outcome/);
    assert.equal(balance("sim-sportybet"), 210);
    assert.equal(count("SELECT count(*) AS n FROM active_bets"), 1);
    assert.equal(count("SELECT count(*) AS n FROM history"), 0);
  });
});

describe("bookies dropped from the list", () => {
  test("their empty wallets are hidden, but a wallet still holding money stays", async () => {
    // The early migrations created wallets for every bookie of the time, BoltBet and BetPawa too.
    for (const [name, money] of [
      ["BoltBet", 0],
      ["BetPawa", 40],
    ]) {
      db.sqlite
        .prepare(
          `INSERT INTO wallets (id, bookie_name, balance, is_simulation) VALUES (?, ?, ?, 1)
           ON CONFLICT (bookie_name, is_simulation) DO UPDATE SET balance = excluded.balance`,
        )
        .run(`sim-${name.toLowerCase()}`, name, money);
    }

    const names = (await walletPayload(db, true)).wallets.map((wallet) => wallet.name);
    assert.ok(!names.includes("BoltBet"));
    assert.ok(names.includes("BetPawa"), "money left in a dropped bookie must stay visible");
    for (const kept of ["SportyBet", "MSport", "BetBoro", "1xBet", "Betano"]) {
      assert.ok(names.includes(kept), kept);
    }
  });
});
