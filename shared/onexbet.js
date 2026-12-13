/**
 * 1xBet (Ghana): pure helpers shared by scripts/fetch-odds.js, scripts/find-arbs.js and the
 * deep links. No network here, so it is all unit-tested.
 *
 * 1xBet does not carry Sportradar ids, so each of its matches is tied to SportyBet's
 * `sr:match:` id at fetch time (same kickoff, both team names agreeing). After that it joins the
 * arb finder like every other bookie.
 *
 * Price codes (`G` group, `T` outcome, `P` line) read from the LineFeed API:
 *   G1   T1 home, T2 draw, T3 away
 *   G8   T4 1X, T5 12, T6 X2
 *   G17  T9 over, T10 under (P = the line)
 *   G19  T180 BTTS yes, T181 BTTS no
 * The "Cards" and "Corners" sub-markets are separate games that use the same G17 totals.
 *
 * Only 1xBet's "Cards" sub-market (yellow 1, red 2, max 3 per player) counts like SportyBet's and
 * BetBoro's bookings. Its "Yellow Cards" and "Cards. Stats" markets count differently and are
 * never read.
 */
import { normalizeTeam } from './teams.js';

export const ONEXBET_SITE = 'https://1xbet.com.gh';

/** Kickoffs further apart than this are different matches. */
export const ONEXBET_KICKOFF_TOLERANCE_MS = 10 * 60 * 1000;

/** League names that are specials, props or other non-match listings. */
const SKIP_LEAGUE = /special|team vs player|statistic|player|alternative|women|\bu-?1\d\b|\bu-?2\d\b|esport|cyber|fantasy|short football|8x8|5x5|4x4|3x3/i;

export function skipOneXBetLeague(name) {
  return SKIP_LEAGUE.test(String(name ?? ''));
}

/** Team key: accents folded, "Man" spelled out, then the shared club-suffix normalisation. */
function teamKey(name) {
  const folded = String(name ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\bman\b/gi, 'manchester');
  return normalizeTeam(folded);
}

/**
 * True when two spellings name the same team: equal keys, one key containing the other
 * ("brighton" in "brightonhovealbion"), or the same first five letters ("wolves" and
 * "wolverhamptonwanderers"). A youth side ("U19") never matches a senior one. Only ever used with
 * the kickoff and the other team also agreeing.
 */
const YOUTH = /\bu-?\d{2}\b/i;

export function teamsMatch(a, b) {
  // A youth side never stands in for the senior team.
  if (YOUTH.test(String(a ?? '')) !== YOUTH.test(String(b ?? ''))) return false;
  const x = teamKey(a);
  const y = teamKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (short.length >= 4 && long.includes(short)) return true;
  return short.length >= 5 && x.slice(0, 5) === y.slice(0, 5);
}

/**
 * The SportyBet event a 1xBet game is, or null. Needs the kickoff within the tolerance, both
 * teams agreeing, and exactly one such candidate: an ambiguous match is dropped, never guessed.
 *
 * @param {{ home: string, away: string, kickoff: number }} game
 * @param {Array<{ eventId: string, home: string, away: string, kickoff: number }>} candidates
 */
export function matchSportyEvent(game, candidates) {
  const hits = candidates.filter(
    (c) =>
      Math.abs(c.kickoff - game.kickoff) <= ONEXBET_KICKOFF_TOLERANCE_MS &&
      teamsMatch(game.home, c.home) &&
      teamsMatch(game.away, c.away),
  );
  return hits.length === 1 ? hits[0].eventId : null;
}

/** Flattens a game's grouped prices (`GE`) into `{ G, T, P, C }` rows. */
export function flattenGroups(groups) {
  const rows = [];
  for (const group of groups ?? []) {
    for (const column of group?.E ?? []) {
      for (const o of column ?? []) rows.push({ G: group.G, T: o.T, P: o.P, C: o.C });
    }
  }
  return rows;
}

/** Keeps only the codes this module reads, so the saved file stays small. */
export function keepPrices(rows) {
  return (rows ?? [])
    .filter((o) => [1, 8, 17, 19].includes(o?.G) && Number(o?.C) > 1)
    .map((o) => ({ G: o.G, T: o.T, ...(o.P != null ? { P: o.P } : {}), C: Number(o.C) }));
}

const isHalfLine = (p) => Number.isFinite(p) && Math.abs((p % 1) - 0.5) < 1e-9;

function totals(rows, prefix, add) {
  for (const o of rows ?? []) {
    if (o.G !== 17 || !isHalfLine(Number(o.P))) continue;
    if (o.T === 9) add(`${prefix}:${Number(o.P)}:O`, o.C);
    if (o.T === 10) add(`${prefix}:${Number(o.P)}:U`, o.C);
  }
}

/**
 * Arb-finder selection keys for one saved 1xBet event: 1X2, double chance, goals over/under,
 * BTTS, plus bookings (from "Cards") and corners. Only .5 lines, like the other books.
 */
export function oneXBetSelections(event) {
  const sel = {};
  const add = (key, odds) => {
    const price = Number(odds);
    if (!(price > 1) || key in sel) return;
    sel[key] = price;
  };

  for (const o of event?.markets ?? []) {
    if (o.G === 1) {
      if (o.T === 1) add('1X2:H', o.C);
      if (o.T === 2) add('1X2:D', o.C);
      if (o.T === 3) add('1X2:A', o.C);
    } else if (o.G === 8) {
      if (o.T === 4) add('DC:1X', o.C);
      if (o.T === 5) add('DC:12', o.C);
      if (o.T === 6) add('DC:X2', o.C);
    } else if (o.G === 19) {
      if (o.T === 180) add('BTTS:Y', o.C);
      if (o.T === 181) add('BTTS:N', o.C);
    }
  }
  totals(event?.markets, 'OU', add);
  totals(event?.cards, 'BOOK', add);
  totals(event?.corners, 'CORN', add);
  return sel;
}

/** "England. Premier League" -> "england-premier-league", the way 1xBet writes its paths. */
export function oneXBetSlug(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Match page, e.g. .../en/line/football/88637-england-premier-league/397893595-arsenal-bournemouth */
export function oneXBetMatchUrl({ champId, league, gameId, home, away }) {
  if (!/^\d+$/.test(String(champId ?? '')) || !/^\d+$/.test(String(gameId ?? ''))) return null;
  const champ = [champId, oneXBetSlug(league)].filter(Boolean).join('-');
  const game = [gameId, oneXBetSlug(home), oneXBetSlug(away)].filter(Boolean).join('-');
  return `${ONEXBET_SITE}/en/line/football/${champ}/${game}`;
}
