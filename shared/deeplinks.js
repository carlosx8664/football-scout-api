/**
 * Bookmaker identity + deep links, shared by scripts/find-arbs.js and the bet-builder.
 *
 * Verified live URL patterns:
 *   SportyBet: https://www.sportybet.com/gh/sport/football/sr:match:72478654
 *   MSport:    https://www.msport.com/gh/web/sports/Soccer/sr:match:72478654
 *   BetBoro:   https://betboro.com.gh/pre-sports/1/region/{regionId}/competition/{competitionId}/fixture/{betBoroId}
 *   1xBet:     https://1xbet.com.gh/en/line/football/{champId}-{league}/{pageId}-{home}-{away}
 *   Betano:    https://www.betano.com.gh/match-odds/{home}-{away}/{betBoroId}/  (the slug is ignored)
 *   Market selection rides along as `?marketId=&outcomeId=&specifier=` (SportyBet only, best-effort);
 *   see MARKET_QUERY_SUPPORT for why the other books keep the plain fixture link.
 * Sportradar ids ("sr:match:...") are shared by every bookmaker, so one id is enough to
 * link to the same fixture everywhere. BetBoro and 1xBet each need their own ids,
 * which only their raw dumps carry.
 */

import { oneXBetMatchUrl } from './onexbet.js';

export const SPORTY = 'SportyBet';
export const MSPORT = 'MSport';
export const BETBORO = 'BetBoro';
export const ONEXBET = '1xBet';
/**
 * Betano is not scraped (its site refuses scripted requests). It is here so it has a wallet, and
 * because it shares BetBoro's match ids: a BetBoro leg can be checked, and placed, on Betano by hand.
 */
export const BETANO = 'Betano';

/**
 * Every bookmaker the scanner can read. Wallet management provisions one wallet per entry, so
 * adding a bookie here is all it takes for it to appear on the wallets page.
 */
export const BOOKMAKERS = [SPORTY, MSPORT, BETBORO, ONEXBET, BETANO];

/**
 * Numeric part of a Sportradar id: "sr:match:72478654" -> "72478654".
 */
export function srMatchId(eventId) {
  const id = String(eventId ?? '').replace('sr:match:', '').trim();
  return /^\d+$/.test(id) ? id : null;
}

/**
 * Whether a bookmaker's public fixture route can pre-select a market, i.e. whether appending
 * `?marketId=…&outcomeId=…&specifier=…` does anything.
 *
 *   - SportyBet: best-effort. The route is a client-side SPA, so the ids are simply carried in the
 *     query string; the same ids the booking API uses. A route that ignores them still lands on the
 *     fixture page, so the link never gets worse.
 *   - Everyone else: unsupported. BetBoro's pre-sports route is fixture-only and its feed carries no
 *     market/outcome ids at all; the remaining books expose neither ids nor a market route.
 */
const MARKET_QUERY_SUPPORT = {
  [SPORTY]: 'best-effort',
  [MSPORT]: 'unsupported',
  [BETBORO]: 'unsupported',
  [ONEXBET]: 'unsupported',
  [BETANO]: 'unsupported',
};

/** One warning per bookmaker per run — an arb feed would otherwise drown in them. */
const warnedMarketLinks = new Set();

function warnMarketNotPreselected(bookmaker, reason) {
  if (warnedMarketLinks.has(bookmaker)) return;
  warnedMarketLinks.add(bookmaker);
  console.warn(
    `[deeplinks] ${bookmaker}: market pre-selection not supported (${reason}); linking the match page only.`,
  );
}

const SEARCH_SITES = {
  [SPORTY]: 'sportybet.com',
  [MSPORT]: 'msport.com',
  [BETBORO]: 'betboro.com.gh',
  [ONEXBET]: '1xbet.com.gh',
  [BETANO]: 'betano.com.gh',
};

/** "Premier League" -> "Premier_League"; encoded so accents survive the path. */
function slugify(value) {
  const text = String(value ?? '').trim();
  return text ? encodeURIComponent(text.replace(/\s+/g, '_')) : '';
}

/** "Arsenal FC" -> "arsenal-fc". */
function kebab(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Betano match page for a BetBoro fixture id: the two sites share match ids. Betano ignores the
 * slug, so team names spelt another way still open the right match. Null without a numeric id.
 */
export function betanoMatchUrl(betBoroId, home, away) {
  const id = String(betBoroId ?? '').trim();
  if (!/^\d+$/.test(id)) return null;
  const slug = [kebab(home), kebab(away)].filter(Boolean).join('-') || 'match';
  return `https://www.betano.com.gh/match-odds/${slug}/${id}/`;
}

/** Tier 1 path segment: `{league}/{home}_vs_{away}`. Null when any piece is missing. */
function fixturePath(context) {
  const league = slugify(context?.league);
  const home = slugify(context?.home);
  const away = slugify(context?.away);
  if (!league || !home || !away) return null;
  return `${league}/${home}_vs_${away}`;
}

/** Tier 3: a Google site search, which always opens something useful. */
function searchUrl(bookmaker, home, away) {
  const site = SEARCH_SITES[bookmaker];
  if (!site || !home || !away) return null;
  const query = encodeURIComponent(`site:${site} "${home}" "${away}"`);
  return `https://www.google.com/search?q=${query}`;
}

/** True when `url` points at the bookmaker itself rather than a Google fallback. */
function isFixtureUrl(bookmaker, url) {
  const site = SEARCH_SITES[bookmaker];
  if (!site) return false;
  try {
    return new URL(url).hostname.endsWith(site);
  } catch {
    return false;
  }
}

/**
 * Query string for a pre-selected selection, or null when the bookmaker's route cannot take one
 * (in which case the reason is logged once).
 *
 * @param {string} bookmaker
 * @param {Record<string, unknown>} context
 * @returns {URLSearchParams | null}
 */
function marketQuery(bookmaker, context) {
  const marketId = String(context?.marketId ?? '').trim();
  const outcomeId = String(context?.outcomeId ?? '').trim();

  if (!/^\d+$/.test(marketId) || !/^\d+$/.test(outcomeId)) {
    warnMarketNotPreselected(bookmaker, 'the feed carries no market/outcome id');
    return null;
  }
  if (MARKET_QUERY_SUPPORT[bookmaker] !== 'best-effort') {
    warnMarketNotPreselected(bookmaker, 'its URL has no market parameter');
    return null;
  }

  const params = new URLSearchParams({ marketId, outcomeId });
  const specifier = String(context?.specifier ?? '').trim();
  if (specifier) params.set('specifier', specifier);
  return params;
}

/**
 * Adds the market selection to a fixture URL when the route understands it, otherwise returns the
 * plain fixture URL. Only called when the caller passed a `market` label, so bookmakers that are
 * never asked to pre-select (e.g. the bet-builder) stay silent.
 */
function withMarketSelection(bookmaker, url, context) {
  if (!url || !context?.market) return url;
  if (!isFixtureUrl(bookmaker, url)) {
    warnMarketNotPreselected(bookmaker, 'the link is a search fallback, not a fixture page');
    return url;
  }
  const params = marketQuery(bookmaker, context);
  if (!params) return url;
  return `${url}${url.includes('?') ? '&' : '?'}${params.toString()}`;
}

/**
 * Fixture URL on a bookmaker, in three tiers:
 *
 *   1. bookmaker-specific slug/id  (SportyBet, MSport, BetBoro, 1xBet)
 *   2. Google site-search fallback
 *
 * Returns null only for bookmakers with neither a URL pattern nor a search site.
 *
 * @param {string} bookmaker
 * @param {string | null | undefined} eventId Sportradar id, e.g. "sr:match:72478654"
 * @param {{
 *   home?: string | null,
 *   away?: string | null,
 *   league?: string | null,
 *   betBoroId?: string | number,
 *   regionId?: string | number,
 *   region_id?: string | number,
 *   competitionId?: string | number,
 *   competition_id?: string | number,
 * }} [context]
 * @returns {string | null}
 */
export function directUrl(bookmaker, eventId, context = {}) {
  const id = srMatchId(eventId);
  const { home, away } = context ?? {};

  // -------------------------------------------------------------------------
  // SportyBet + MSport — both use sr:match:ID at the tail of the URL.
  // -------------------------------------------------------------------------
  if (bookmaker === SPORTY || bookmaker === MSPORT) {
    if (id) {
      const base =
        bookmaker === SPORTY
          ? 'https://www.sportybet.com/gh/sport/football'
          : 'https://www.msport.com/gh/web/sports/Soccer';
      const path = fixturePath(context);
      return path ? `${base}/${path}/sr:match:${id}` : `${base}/sr:match:${id}`;
    }
    return searchUrl(bookmaker, home, away);
  }

  // -------------------------------------------------------------------------
  // BetBoro — needs region / competition / fixture ids from the raw dump.
  // Accept both camelCase and snake_case because source payload uses snake.
  // -------------------------------------------------------------------------
  if (bookmaker === BETBORO) {
    const betBoroId = context?.betBoroId;
    const regionId = context?.regionId ?? context?.region_id;
    const competitionId = context?.competitionId ?? context?.competition_id;

    if (betBoroId && regionId && competitionId) {
      return `https://betboro.com.gh/pre-sports/1/region/${regionId}/competition/${competitionId}/fixture/${betBoroId}`;
    }
    return searchUrl(bookmaker, home, away);
  }

  // -------------------------------------------------------------------------
  // 1xBet — league and page ids from data/onexbet.json (fetch-odds.js).
  // -------------------------------------------------------------------------
  if (bookmaker === ONEXBET) {
    return (
      oneXBetMatchUrl({
        champId: context?.oneXChampId,
        league: context?.oneXLeague,
        gameId: context?.oneXPageId,
        home,
        away,
      }) ?? searchUrl(bookmaker, home, away)
    );
  }

  // -------------------------------------------------------------------------
  // Betano — BetBoro's fixture id opens the same match.
  // -------------------------------------------------------------------------
  if (bookmaker === BETANO) {
    return betanoMatchUrl(context?.betBoroId, home, away) ?? searchUrl(bookmaker, home, away);
  }

  return searchUrl(bookmaker, home, away);
}

/**
 * Link used in the arbitrage feed: `directUrl` then a site search for every
 * bookmaker, so an arbs.json row always has something clickable.
 *
 * Pass `market` (plus `marketId` / `outcomeId` / `specifier` when the feed carries them) to ask for
 * the market to be pre-selected; bookmakers whose route cannot do that keep the fixture URL and log
 * a one-time warning.
 */
export function buildUrl(bookmaker, eventId, home, away, rawFixture = {}) {
  const context = { ...rawFixture, home, away };
  const url = directUrl(bookmaker, eventId, context) ?? searchUrl(bookmaker, home, away);
  return withMarketSelection(bookmaker, url, context);
}