// Bet Builder matching: simulated (SRL), virtual, women's, youth and reserve fixtures reuse real
// club names, and once made every leg of a slip come back "Several fixtures fit".
import assert from "node:assert/strict";
import { test } from "node:test";

import { fixtureVariant, isVirtualFixture, matchBetslipLegs } from "../shared/betslip-match.js";

const fixture = (id, home, away, league) => ({
  fixture: { id, date: "2026-12-12T15:00:00.000Z" },
  sr_id: `sr:match:${id}`,
  league: { name: league },
  teams: { home: { name: home }, away: { name: away } },
  odds: null,
  book_odds: null,
});

// The pairs found in the live feed and Bet Builder pool on 12 Dec 2026.
const FIXTURES = [
  fixture(1, "Liverpool FC", "Leeds United", "Premier League"),
  fixture(2, "Liverpool FC SRL", "Leeds United SRL", "simulated reality league premier league srl"),
  fixture(3, "Borussia Dortmund", "FC Augsburg", "Bundesliga"),
  fixture(4, "Borussia Dortmund SRL", "FC Augsburg SRL", "simulated reality league bundesliga srl"),
  fixture(5, "Arsenal FC", "Chelsea FC", "Premier League"),
  fixture(6, "Arsenal (W)", "Chelsea (W)", "england wsl women"),
  fixture(7, "Aston Villa U21", "Manchester United FC U21", "england amateur u21 premier league 2"),
  fixture(8, "Aston Villa", "Manchester United", "Premier League"),
  fixture(9, "Sunderland AFC", "Nottingham Forest", "Premier League"),
  fixture(10, "Nottingham Forest Lfc", "Sunderland AFC", "england amateur fa cup women"),
];

const leg = (home, away) => ({ home, away, market: "1X2", selection: "Home" });
const matchedTo = (legs) =>
  matchBetslipLegs(legs, FIXTURES).matched.map((entry) => entry.match.fixture.id);

test("a real match is no longer shadowed by its SRL copy", () => {
  const { matched, unresolved } = matchBetslipLegs(
    [leg("Liverpool", "Leeds"), leg("Dortmund", "Augsburg")],
    FIXTURES,
  );
  assert.equal(unresolved.length, 0);
  assert.deepEqual(matched.map((entry) => entry.match.fixture.id), [1, 3]);
});

test("women's and youth fixtures only match legs that name them", () => {
  assert.deepEqual(matchedTo([leg("Arsenal", "Chelsea")]), [5]);
  assert.deepEqual(matchedTo([leg("Arsenal Women", "Chelsea Women")]), [6]);
  assert.deepEqual(matchedTo([leg("Arsenal (W)", "Chelsea (W)")]), [6]);
  assert.deepEqual(matchedTo([leg("Aston Villa", "Man United")]), [8]);
  assert.deepEqual(matchedTo([leg("Aston Villa U21", "Man United U21")]), [7]);
  // "LFC" (Ladies FC) marks a women's side: Forest Lfc v Sunderland is not the Premier League game.
  assert.deepEqual(matchedTo([leg("Sunderland", "Nottingham Forest")]), [9]);
  assert.deepEqual(matchedTo([leg("Nottingham Forest Lfc", "Sunderland AFC")]), [10]);
});

test("reads variant markers from team and league names", () => {
  assert.equal(fixtureVariant("Liverpool FC", "Leeds United"), "");
  assert.equal(fixtureVariant("Liverpool FC SRL", "Leeds United Srl"), "srl");
  assert.equal(fixtureVariant("Valkyrie", "Hang Yuen", "chinese taipei mulan football league women"), "women");
  assert.equal(fixtureVariant("Levante UD (W)", "Athletic Bilbao II (W)"), "reserves|women");
  assert.equal(fixtureVariant("Kew Association", "Kew FC"), "", "a name ending in w is not a women's marker");
  assert.equal(isVirtualFixture(FIXTURES[1]), true);
  assert.equal(isVirtualFixture(FIXTURES[0]), false);
  assert.equal(isVirtualFixture(fixture(11, "Man City (e)", "Arsenal (e)", "Esoccer Battle")), true);
});
