/**
 * GET /api/fan-bet?team=Barcelona
 *
 * The weekend fan bet: your team's next match in the tracked feed (within 8 days), with the
 * "<team> to win" SportyBet booking, SportyBet's price and BetBoro's match page. A fan backing
 * their team every weekend is one of the most ordinary patterns a bookie sees. Read-only: the
 * extension places and logs the bet.
 */

import { bookingPrice, buildLinks, describeBooking, fixtureVariant, teamSimilarity } from "../../shared/betslip-match.js";
import { loadFeedFixtures } from "../../shared/feed-fixtures.js";
import { loadEventOdds } from "../../shared/sportybet-prices.js";
import { json } from "../../shared/wallets.js";

const LOOKAHEAD_MS = 8 * 24 * 60 * 60 * 1000;
/** How close a name must look to be offered as a suggestion. */
const MIN_SIMILARITY = 0.8;
const POOL_KEY = "feed-matches-pool";

/** Friday evening to Sunday (UTC, which is Ghana time). */
export function isWeekend(timestamp) {
  const date = new Date(timestamp);
  const day = date.getUTCDay();
  return day === 6 || day === 0 || (day === 5 && date.getUTCHours() >= 17);
}

/** Club-type words a name may carry or drop: "FC Barcelona" and "Barcelona" are one team. */
const CLUB_WORDS = new Set(["fc", "cf", "afc", "sc", "ac", "cd", "club", "the"]);

/**
 * A strict team key: lower case, no accents or punctuation, club-type words dropped. Unlike the
 * Bet Builder's fuzzy matching it keeps every other word, so "FC Barcelona" never matches
 * "Barcelona Guayaquil" or "FC Barcelona Atletic", Manchester City never matches Manchester
 * United, and "Liverpool FC (W)" keeps its "w".
 */
export function fanKey(name) {
  return String(name ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((word) => word && !CLUB_WORDS.has(word))
    .join(" ");
}

/**
 * The team's next weekend fixture within 8 days (by exact team key) and which side it is on;
 * the next midweek one only when there is no weekend match in that window.
 *
 * @returns {{ match: object, side: "home" | "away", kickoffAt: number } | null}
 */
export function nextFixture(team, fixtures, now) {
  const key = fanKey(team);
  if (!key) return null;
  let weekend = null;
  let any = null;
  for (const match of fixtures) {
    const kickoffAt = Date.parse(match?.fixture?.date ?? "");
    if (!Number.isFinite(kickoffAt) || kickoffAt <= now || kickoffAt > now + LOOKAHEAD_MS) continue;
    const homeHit = fanKey(match?.teams?.home?.name) === key;
    const awayHit = fanKey(match?.teams?.away?.name) === key;
    if (homeHit === awayHit) continue;
    const found = { match, side: homeHit ? "home" : "away", kickoffAt };
    if (!any || kickoffAt < any.kickoffAt) any = found;
    if (isWeekend(kickoffAt) && (!weekend || kickoffAt < weekend.kickoffAt)) weekend = found;
  }
  return weekend ?? any;
}

/**
 * Team names that look like what was typed, for the user to pick one exactly: tracked-feed names
 * first (the leagues the app follows), then the wider pool.
 */
export function teamSuggestions(team, fixtures, limit = 6) {
  const names = [];
  const seen = new Set();
  for (const match of fixtures) {
    for (const name of [match?.teams?.home?.name, match?.teams?.away?.name]) {
      const key = fanKey(name);
      if (!key || seen.has(key)) continue;
      const fits =
        teamSimilarity(team, name) >= MIN_SIMILARITY || key.includes(fanKey(team)) || fanKey(team).includes(key);
      // Women's, youth and reserve sides only when that is what was typed.
      if (!fits || fixtureVariant(name) !== fixtureVariant(team)) continue;
      seen.add(key);
      names.push(name);
      if (names.length >= limit) return names;
    }
  }
  return names;
}

function betboroUrl(match) {
  const url = buildLinks(match).betboro;
  try {
    const host = new URL(url ?? "").hostname;
    // Without BetBoro's own ids the link helper falls back to a web search.
    return host === "betboro.com.gh" || host.endsWith(".betboro.com.gh") ? url : null;
  } catch {
    return null;
  }
}

/** Bet Builder's wider pool (cups and leagues the app does not track); its rows carry no odds. */
async function loadPoolFixtures(env) {
  try {
    const raw = await env?.FOOTBALL_DATA?.get(POOL_KEY);
    const pool = raw ? JSON.parse(raw) : null;
    return (Array.isArray(pool?.fixtures) ? pool.fixtures : []).map((row) => ({
      fixture: { id: Number(row.id), date: row.kickoff ?? null },
      sr_id: row.sr_id ?? null,
      book_ids: row.betboro ? { betboro: row.betboro } : null,
      league: { name: row.league ?? "" },
      teams: { home: { name: row.home }, away: { name: row.away } },
      book_odds: null,
    }));
  } catch {
    return [];
  }
}

export async function onRequestGet({ request, env }) {
  const team = String(new URL(request.url).searchParams.get("team") ?? "").trim().slice(0, 60);
  if (team.length < 2) return json({ error: "Name your team, e.g. ?team=FC Barcelona." }, 400);

  let fixtures;
  try {
    // The tracked feed first: it has prices, and it wins when a match is in both.
    const [feed, pool] = await Promise.all([loadFeedFixtures({ request, env }), loadPoolFixtures(env)]);
    const seen = new Set(feed.map((match) => match?.sr_id).filter(Boolean));
    fixtures = feed.concat(pool.filter((match) => match.sr_id && !seen.has(match.sr_id)));
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 502);
  }

  const now = Date.now();
  const found = nextFixture(team, fixtures, now);
  if (!found) {
    // Not an exact name, or no match in the next 8 days: offer the names that look like it.
    return json({ team, match: null, suggestions: teamSuggestions(team, fixtures) });
  }

  const { match, side, kickoffAt } = found;
  const booking = {
    eventId: String(match.sr_id ?? ""),
    marketId: "1",
    outcomeId: side === "home" ? "1" : "3",
    specifier: "",
  };
  const booked = /^sr:match:\d+$/.test(booking.eventId);
  const prices = booked ? await loadEventOdds([booking.eventId]) : new Map();

  return json({
    team,
    match: {
      home: match.teams?.home?.name ?? "",
      away: match.teams?.away?.name ?? "",
      league: match.league?.name ?? "",
      kickoffAt,
      weekend: isWeekend(kickoffAt),
    },
    side,
    teamName: match.teams?.[side]?.name ?? team,
    label: describeBooking(booking, match),
    booking: booked ? booking : null,
    odds: booked ? bookingPrice(booking, match, prices.get(booking.eventId)) : null,
    betboroUrl: betboroUrl(match),
  });
}
