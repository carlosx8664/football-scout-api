// BetBoro betslip check: a filled leg must show BetBoro's market name and its selection name for
// that row's teams. Row texts below are the slip from the 12 Dec SmartACCA run and the names
// BetBoro's own odds API returns.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const context = vm.createContext({});
vm.runInContext(
  readFileSync(new URL("../extension/shared/betboro-markets.js", import.meta.url), "utf8"),
  context,
);
const M = context.__betboroMarkets;

const row = (selection, market, fixture) => {
  const { home, away } = M.parseFixtureLine(fixture);
  return { home, away, texts: [`${selection} ${market} ${fixture}`, selection, market, "England - Championship", fixture] };
};

const spec = (market, outcome) => M.resolveBetboroMarket(market, outcome);

test("reads the fixture line on a slip row", () => {
  assert.deepEqual({ ...M.parseFixtureLine("Sheffield United V Burnley FC") }, { home: "Sheffield United", away: "Burnley FC" });
  assert.equal(M.parseFixtureLine("Sheffield United"), null);
  assert.equal(M.parseFixtureLine("Liverpool FC or Leeds United"), null);
});

test("names selections the way BetBoro does", () => {
  assert.equal(M.slipSelectionName("Home", "Liverpool FC", "Leeds United"), "Liverpool FC");
  assert.equal(M.slipSelectionName("Home or Draw", "Liverpool FC", "Leeds United"), "Liverpool FC or Draw");
  assert.equal(M.slipSelectionName("Draw or Away", "Liverpool FC", "Leeds United"), "Draw or Leeds United");
  assert.equal(M.slipSelectionName("Home or Away", "Liverpool FC", "Leeds United"), "Liverpool FC or Leeds United");
  assert.equal(M.slipSelectionName("Over 2.5", "A", "B"), "Over 2.5");
});

test("rejects the match-result row a double-chance leg landed on", () => {
  const wrong = row("Sheffield United", "Match Result 2UP", "Sheffield United V Burnley FC");
  const doubleChance = spec("Double Chance", "Home or Draw");
  assert.equal(doubleChance.slipMarket, "Double Chance");
  assert.equal(M.slipRowMatches(wrong, doubleChance), false);

  const right = row("Sheffield United or Draw", "Double Chance", "Sheffield United V Burnley FC");
  assert.equal(M.slipRowMatches(right, doubleChance), true);
});

test("accepts a correct match-result row, badge and all", () => {
  const stuttgart = row("VfB Stuttgart", "Match Result 2UP", "VfB Stuttgart V 1. FC Union Berlin");
  assert.equal(M.slipRowMatches(stuttgart, spec("Match Result", "Home")), true);
  assert.equal(M.slipRowMatches(stuttgart, spec("Match Result", "Away")), false);
});

test("tells goal lines and goal, corner and card markets apart", () => {
  const goals = row("Over 2.5", "Total Goals Over/Under", "Liverpool FC V Leeds United");
  assert.equal(M.slipRowMatches(goals, spec("Over/Under 2.5 Goals", "Over 2.5")), true);
  assert.equal(M.slipRowMatches(goals, spec("Over/Under 1.5 Goals", "Over 1.5")), false);
  assert.equal(M.slipRowMatches(goals, spec("Over/Under 2.5 Goals", "Under 2.5")), false);
  assert.equal(M.slipRowMatches(goals, spec("Over/Under 2.5 Corners", "Over 2.5")), false);
  assert.equal(M.slipRowMatches(goals, spec("Over/Under 2.5 Bookings", "Over 2.5")), false);

  const btts = row("Yes", "Both Teams to Score", "Liverpool FC V Leeds United");
  assert.equal(M.slipRowMatches(btts, spec("Both Teams to Score", "Yes")), true);
  assert.equal(M.slipRowMatches(btts, spec("Both Teams to Score", "No")), false);
});

test("leaves markets with unconfirmed slip wording on the old check", () => {
  assert.equal(spec("Draw No Bet: Home vs Away", "Home (DNB)").slipMarket, null);
});

test("matches the job's team names to BetBoro's loosely", () => {
  const liverpool = row("Liverpool FC", "Match Result", "Liverpool FC V Leeds United");
  assert.equal(M.sameFixture(liverpool, "Liverpool", "Leeds United"), true);
  assert.equal(M.sameFixture(liverpool, "Everton", "Leeds United"), false);
  assert.equal(M.sameFixture(liverpool, "", ""), false);
});
