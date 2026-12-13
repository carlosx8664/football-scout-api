import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { BOOKMAKERS, ONEXBET, buildUrl } from "../shared/deeplinks.js";
import {
  flattenGroups,
  keepPrices,
  matchSportyEvent,
  oneXBetMatchUrl,
  oneXBetSelections,
  skipOneXBetLeague,
  teamsMatch,
} from "../shared/onexbet.js";

const KICKOFF = Date.UTC(2026, 11, 13, 14, 0);

describe("1xBet team names", () => {
  it("matches the usual spellings of the same club", () => {
    assert.ok(teamsMatch("Brighton & Hove Albion", "Brighton"));
    assert.ok(teamsMatch("Tottenham Hotspur", "Tottenham"));
    assert.ok(teamsMatch("Manchester United", "Man Utd"));
    assert.ok(teamsMatch("Wolverhampton Wanderers", "Wolves"));
    assert.ok(teamsMatch("Atlético Madrid", "Atletico Madrid"));
    assert.ok(teamsMatch("Heart of Midlothian", "Heart of Midlothian FC"));
  });

  it("keeps different clubs and youth sides apart", () => {
    assert.equal(teamsMatch("Arsenal", "Chelsea"), false);
    assert.equal(teamsMatch("Malaga U19", "Malaga CF"), false);
    assert.equal(teamsMatch("", "Arsenal"), false);
  });

  it("ties a game to SportyBet only on kickoff plus both teams, and never guesses", () => {
    const sporty = [
      { eventId: "sr:match:1", home: "Arsenal", away: "Bournemouth", kickoff: KICKOFF },
      { eventId: "sr:match:2", home: "Brighton", away: "Everton", kickoff: KICKOFF },
    ];
    const game = { home: "Brighton & Hove Albion", away: "Everton", kickoff: KICKOFF + 5 * 60_000 };
    assert.equal(matchSportyEvent(game, sporty), "sr:match:2");

    // An hour out is a different match.
    assert.equal(matchSportyEvent({ ...game, kickoff: KICKOFF + 3_600_000 }, sporty), null);
    // Only one team agreeing is not enough.
    assert.equal(matchSportyEvent({ ...game, away: "Fulham" }, sporty), null);
    // Two candidates: ambiguous, so dropped.
    const twice = [...sporty, { eventId: "sr:match:3", home: "Brighton", away: "Everton", kickoff: KICKOFF }];
    assert.equal(matchSportyEvent(game, twice), null);
  });

  it("skips specials, props and youth leagues", () => {
    assert.ok(skipOneXBetLeague("Enhanced Daily Specials"));
    assert.ok(skipOneXBetLeague("Spain. La Liga. Team vs Player"));
    assert.ok(skipOneXBetLeague("England. Premier League U21"));
    assert.equal(skipOneXBetLeague("England. Premier League"), false);
  });
});

describe("1xBet prices", () => {
  it("reads 1X2, double chance, goals, BTTS, Cards and Corners into arb keys", () => {
    const event = {
      markets: [
        { G: 1, T: 1, C: 1.677 },
        { G: 1, T: 2, C: 4.165 },
        { G: 1, T: 3, C: 5.59 },
        { G: 8, T: 4, C: 1.181 },
        { G: 8, T: 5, C: 1.273 },
        { G: 8, T: 6, C: 2.329 },
        { G: 17, T: 9, P: 2.5, C: 1.877 },
        { G: 17, T: 10, P: 2.5, C: 2.073 },
        { G: 17, T: 9, P: 2, C: 1.5 }, // whole line: never read
        { G: 19, T: 180, C: 1.79 },
        { G: 19, T: 181, C: 1.937 },
      ],
      cards: [
        { G: 17, T: 9, P: 3.5, C: 1.667 },
        { G: 17, T: 10, P: 3.5, C: 2.1 },
      ],
      corners: [
        { G: 17, T: 9, P: 9.5, C: 1.72 },
        { G: 17, T: 10, P: 9.5, C: 1.96 },
      ],
    };

    assert.deepEqual(oneXBetSelections(event), {
      "1X2:H": 1.677,
      "1X2:D": 4.165,
      "1X2:A": 5.59,
      "DC:1X": 1.181,
      "DC:12": 1.273,
      "DC:X2": 2.329,
      "BTTS:Y": 1.79,
      "BTTS:N": 1.937,
      "OU:2.5:O": 1.877,
      "OU:2.5:U": 2.073,
      "BOOK:3.5:O": 1.667,
      "BOOK:3.5:U": 2.1,
      "CORN:9.5:O": 1.72,
      "CORN:9.5:U": 1.96,
    });
  });

  it("flattens a match page and keeps only the codes it reads", () => {
    const groups = [
      { G: 1, E: [[{ T: 1, C: 1.6 }], [{ T: 2, C: 4 }]] },
      { G: 62, E: [[{ T: 13, P: 0.5, C: 1.55 }]] },
      { G: 17, E: [[{ T: 9, P: 3.5, C: 2.4 }, { T: 9, P: 4.5, C: 3.9 }]] },
    ];
    assert.deepEqual(keepPrices(flattenGroups(groups)), [
      { G: 1, T: 1, C: 1.6 },
      { G: 1, T: 2, C: 4 },
      { G: 17, T: 9, P: 3.5, C: 2.4 },
      { G: 17, T: 9, P: 4.5, C: 3.9 },
    ]);
  });
});

describe("1xBet links and wallet", () => {
  it("links the exact match page, or falls back to a search", () => {
    const page = {
      champId: 88637,
      league: "England. Premier League",
      gameId: 397893595,
      home: "Arsenal",
      away: "Bournemouth",
    };
    assert.equal(
      oneXBetMatchUrl(page),
      "https://1xbet.com.gh/en/line/football/88637-england-premier-league/397893595-arsenal-bournemouth",
    );
    assert.equal(
      buildUrl(ONEXBET, "sr:match:1", "Arsenal", "Bournemouth", {
        oneXChampId: 88637,
        oneXLeague: "England. Premier League",
        oneXPageId: 397893595,
      }),
      oneXBetMatchUrl(page),
    );
    assert.match(buildUrl(ONEXBET, "sr:match:1", "Arsenal", "Bournemouth"), /google\.com\/search.*1xbet\.com\.gh/);
  });

  it("is in the bookie list, so the Wallets page gets a 1xBet wallet", () => {
    assert.ok(BOOKMAKERS.includes("1xBet"));
  });
});
