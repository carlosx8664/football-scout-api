// Bet Builder: tip sheets write picks as sentences ("Dortmund to beat Augsburg"). They used to
// be skipped, and "PSG to beat Paris FC" was booked on Paris FC.
import assert from "node:assert/strict";
import { test } from "node:test";

import { selectionSide, toSportyBetSelections } from "../shared/betslip-match.js";

const match = (home, away) => ({ sr_id: "sr:match:1", teams: { home: { name: home }, away: { name: away } } });

const book = (selection, home, away, market = "Pick") => {
  const { bookings } = toSportyBetSelections([
    { leg: { home, away, market, selection }, match: match(home, away) },
  ]);
  const booking = bookings[0];
  return booking ? `${booking.marketId}/${booking.outcomeId}` : null;
};

// The 12 picks from the tip sheet of 12 Dec 2026, with the feed's own team names.
const TIP_SHEET = [
  ["Dortmund to beat Augsburg", "Borussia Dortmund", "FC Augsburg", "home"],
  ["Stuttgart to beat Union Berlin", "VfB Stuttgart", "1. FC Union Berlin", "home"],
  ["Leipzig to win at Köln", "1. FC Köln", "RB Leipzig", "away"],
  ["Liverpool to beat Leeds", "Liverpool FC", "Leeds United", "home"],
  ["Villarreal to beat Rayo", "Villarreal CF", "Rayo Vallecano", "home"],
  ["PSG to beat Paris FC", "Paris Saint-Germain", "Paris FC", "home"],
  ["Man City to beat Chelsea", "Manchester City", "Chelsea FC", "home"],
  ["Barcelona to win at Málaga", "Malaga CF", "FC Barcelona", "away"],
  ["Como to beat Bologna", "Como 1907", "Bologna FC", "home"],
  ["Brest to beat Troyes", "Stade Brestois 29", "ES Troyes AC", "home"],
  ["Strasbourg to win at Angers", "Angers SCO", "RC Strasbourg", "away"],
  ["Betis to beat Racing Santander", "Real Betis Balompie", "Racing Santander", "home"],
];

test("sentence picks book the named team", () => {
  for (const [selection, home, away, side] of TIP_SHEET) {
    const expected = side === "home" ? "1/1" : "1/3";
    assert.equal(book(selection, home, away), expected, selection);
    assert.equal(book(selection, home, away, "Match Result"), expected, selection);
    assert.equal(selectionSide({ market: "Pick", selection }, match(home, away)), side, selection);
  }
});

test("a team named after 'to beat' is never booked as the pick", () => {
  assert.equal(book("PSG to beat Paris FC", "Paris Saint-Germain", "Paris FC"), "1/1");
  assert.equal(book("Betis to beat Racing Santander", "Real Betis Balompie", "Racing Santander"), "1/1");
  // Any other sentence is skipped rather than matched on a name inside it.
  assert.equal(book("Paris FC upset vs PSG", "Paris Saint-Germain", "Paris FC"), null);
  // Opponent resolving to the same side as the pick: unreadable, so skipped.
  assert.equal(book("Dortmund to beat Borussia Dortmund", "Borussia Dortmund", "FC Augsburg"), null);
});

test("'to win' with another market attached is not booked as a match result", () => {
  for (const selection of [
    "Dortmund to win to nil",
    "Dortmund to win either half",
    "Dortmund to win both halves",
    "Dortmund to win & over 2.5",
    "Dortmund to win and both teams to score",
    "Dortmund to win by 2 goals",
  ]) {
    assert.equal(book(selection, "Borussia Dortmund", "FC Augsburg"), null, selection);
  }
});

test("double chance and draw no bet written into the pick", () => {
  assert.equal(book("Dortmund or Draw", "Borussia Dortmund", "FC Augsburg"), "10/9");
  assert.equal(book("Draw or Leipzig", "1. FC Köln", "RB Leipzig"), "10/11");
  assert.equal(book("Dortmund Draw No Bet", "Borussia Dortmund", "FC Augsburg"), "11/4");
  assert.equal(book("Leipzig (DNB)", "1. FC Köln", "RB Leipzig"), "11/5");
  // A handicap market keeps its own rules and is not turned into double chance.
  assert.equal(book("Dortmund or Draw", "Borussia Dortmund", "FC Augsburg", "Asian Handicap"), null);
});

test("plain picks still book as before", () => {
  assert.equal(book("Home", "Liverpool FC", "Leeds United", "1X2"), "1/1");
  assert.equal(book("Draw", "Liverpool FC", "Leeds United", "1X2"), "1/2");
  assert.equal(book("2", "Liverpool FC", "Leeds United", "1X2"), "1/3");
  assert.equal(book("Liverpool", "Liverpool FC", "Leeds United", "1X2"), "1/1");
  assert.equal(book("PSG", "Paris Saint-Germain", "Paris FC", "1X2"), "1/1");
  assert.equal(book("Over 2.5", "Liverpool FC", "Leeds United", "Over/Under"), "18/12");
});

test("'<team> win' picks book the match result for that team", () => {
  // From the tip table of 13 Dec 2026: the model reads the market as "win".
  assert.equal(book("Atlético win", "Atletico Madrid", "Valencia CF", "win"), "1/1");
  assert.equal(book("Fiorentina win", "Parma Calcio 1913", "AC Fiorentina", "win"), "1/3");
  assert.equal(book("Real Madrid wins", "Real Madrid", "CA Osasuna"), "1/1");
  // A team that is not playing, or a longer phrase, is never guessed.
  assert.equal(book("Chelsea win", "Arsenal FC", "AFC Bournemouth", "win"), null);
  assert.equal(selectionSide({ market: "Pick", selection: "Arsenal win to nil" }, match("Arsenal FC", "AFC Bournemouth")), null);
});

test("BetBoro books 'team or draw' even when the market field repeats the pick", async () => {
  const { toBetBoroSelections } = await import("../shared/betslip-betboro.js");
  const entry = (selection, home, away) => ({
    leg: { home, away, market: selection, selection },
    match: match(home, away),
    links: { betboro: "https://betboro.com.gh/x" },
  });
  const { legs, skipped } = toBetBoroSelections([
    entry("Forest or draw", "Sunderland AFC", "Nottingham Forest"),
    entry("Athletic or draw", "RC Deportivo de A Coruna", "Athletic Bilbao"),
  ]);
  assert.equal(skipped.length, 0);
  assert.deepEqual(legs.map((leg) => `${leg.market}/${leg.outcome}`), ["Double Chance/Draw or Away", "Double Chance/Draw or Away"]);
});
