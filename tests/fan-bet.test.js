// Weekend fan bet: your team's next weekend match, matched by exact name, with the SportyBet booking.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { fanKey, isWeekend, nextFixture, onRequestGet, teamSuggestions } from "../functions/api/fan-bet.js";

const WEDNESDAY = Date.parse("2026-12-16T10:00:00Z");

const fixture = (id, home, away, date, extra = {}) => ({
  fixture: { id, date },
  sr_id: `sr:match:${id}`,
  league: { name: extra.league ?? "La Liga" },
  teams: { home: { name: home }, away: { name: away } },
  book_odds: extra.book_odds ?? null,
});

describe("fan team matching", () => {
  it("drops only club words, so look-alike clubs never match", () => {
    assert.equal(fanKey("FC Barcelona"), "barcelona");
    assert.equal(fanKey("Barcelona"), "barcelona");
    assert.equal(fanKey("Liverpool FC"), "liverpool");
    assert.notEqual(fanKey("Barcelona Guayaquil"), "barcelona");
    assert.notEqual(fanKey("FC Barcelona Atletic"), "barcelona");
    assert.notEqual(fanKey("RCD Espanyol Barcelona"), "barcelona");
    assert.notEqual(fanKey("Manchester United"), fanKey("Manchester City"));
    assert.equal(fanKey("Atlético Madrid"), "atletico madrid");
  });

  it("calls Friday from 17:00 to Sunday the weekend (UTC, Ghana time)", () => {
    assert.equal(isWeekend(Date.parse("2026-12-18T16:59:00Z")), false);
    assert.equal(isWeekend(Date.parse("2026-12-18T19:00:00Z")), true);
    assert.equal(isWeekend(Date.parse("2026-12-19T20:00:00Z")), true);
    assert.equal(isWeekend(Date.parse("2026-12-20T15:00:00Z")), true);
    assert.equal(isWeekend(Date.parse("2026-12-21T19:00:00Z")), false);
  });

  it("prefers the weekend league match over an earlier midweek cup tie", () => {
    const fixtures = [
      fixture(1, "Barcelona Guayaquil", "Emelec", "2026-12-17T01:00:00Z"),
      fixture(2, "Real Betis", "FC Barcelona", "2026-12-17T20:00:00Z", { league: "Copa del Rey" }),
      fixture(3, "FC Barcelona", "Real Sociedad", "2026-12-19T20:00:00Z"),
      fixture(4, "FC Barcelona Atletic", "Girona B", "2026-12-19T11:00:00Z"),
    ];
    const found = nextFixture("FC Barcelona", fixtures, WEDNESDAY);
    assert.equal(found.match.fixture.id, 3);
    assert.equal(found.side, "home");
  });

  it("falls back to the next midweek match, and ignores matches past 8 days or already started", () => {
    const fixtures = [
      fixture(5, "Liverpool", "Arsenal", "2026-12-16T09:00:00Z"), // kicked off
      fixture(6, "Tottenham", "Liverpool", "2026-12-22T20:00:00Z"), // Tuesday
      fixture(7, "Liverpool", "Everton", "2026-12-26T15:00:00Z"), // past 8 days
    ];
    const found = nextFixture("Liverpool FC", fixtures, WEDNESDAY);
    assert.equal(found.match.fixture.id, 6);
    assert.equal(found.side, "away");
    assert.equal(nextFixture("Chelsea", fixtures, WEDNESDAY), null);
  });

  it("suggests real names for a nickname, without women's sides", () => {
    const fixtures = [
      fixture(8, "Manchester City", "Fulham", "2026-12-19T15:00:00Z"),
      fixture(9, "Manchester City (W)", "Arsenal (W)", "2026-12-20T12:00:00Z"),
      fixture(10, "Manchester United", "Wolves", "2026-12-20T14:00:00Z"),
    ];
    assert.equal(nextFixture("Man City", fixtures, WEDNESDAY), null);
    const names = teamSuggestions("Man City", fixtures);
    assert.ok(names.includes("Manchester City"), names.join(", "));
    assert.ok(!names.includes("Manchester City (W)"));
  });
});

describe("fan bet endpoint", () => {
  let fetched;

  beforeEach(() => {
    mock.timers.enable({ apis: ["Date"], now: WEDNESDAY });
    fetched = [];
    mock.method(globalThis, "fetch", async (url) => {
      fetched.push(String(url));
      return new Response(
        JSON.stringify({
          data: { markets: [{ id: 1, specifier: "", outcomes: [{ id: "1", odds: "1.45" }, { id: "3", odds: "6.20" }] }] },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
  });

  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  const kv = (feed, pool) => ({
    async get(key) {
      if (key === "feed-matches") return JSON.stringify({ matches: feed });
      if (key === "feed-matches-pool") return pool ? JSON.stringify({ fixtures: pool }) : null;
      return null;
    },
  });

  const call = async (team, env) => {
    const request = new Request(`https://oddtor.test/api/fan-bet?team=${encodeURIComponent(team)}`);
    const response = await onRequestGet({ request, env });
    return { status: response.status, body: await response.json() };
  };

  it("books the team to win with SportyBet's price", async () => {
    const env = { FOOTBALL_DATA: kv([fixture(72000003, "FC Barcelona", "Real Sociedad", "2026-12-19T20:00:00Z")]) };
    const { status, body } = await call("FC Barcelona", env);
    assert.equal(status, 200);
    assert.equal(body.match.home, "FC Barcelona");
    assert.equal(body.match.weekend, true);
    assert.equal(body.side, "home");
    assert.equal(body.label, "FC Barcelona to win");
    assert.deepEqual(body.booking, { eventId: "sr:match:72000003", marketId: "1", outcomeId: "1", specifier: "" });
    assert.equal(body.odds, 1.45);
    assert.equal(fetched.length, 1);
  });

  it("finds away matches in the wider pool, and backs the away side", async () => {
    const pool = [{ id: 72000004, sr_id: "sr:match:72000004", kickoff: "2026-12-19T17:30:00Z", league: "Premier League", home: "Tottenham", away: "Liverpool" }];
    const feed = [fixture(72000009, "Everton", "Chelsea", "2026-12-19T15:00:00Z")];
    const { body } = await call("Liverpool FC", { FOOTBALL_DATA: kv(feed, pool) });
    assert.equal(body.match.away, "Liverpool");
    assert.equal(body.label, "Liverpool to win");
    assert.equal(body.booking.outcomeId, "3");
    assert.equal(body.odds, 6.2);
  });

  it("offers suggestions instead of guessing a team", async () => {
    const env = { FOOTBALL_DATA: kv([fixture(72000005, "Manchester City", "Fulham", "2026-12-19T15:00:00Z")]) };
    const { status, body } = await call("Man City", env);
    assert.equal(status, 200);
    assert.equal(body.match, null);
    assert.deepEqual(body.suggestions, ["Manchester City"]);
    assert.equal(fetched.length, 0);
  });

  it("asks for a team name", async () => {
    const { status } = await call("", { FOOTBALL_DATA: kv([]) });
    assert.equal(fetched.length, 0);
    assert.equal(status, 400);
  });
});
