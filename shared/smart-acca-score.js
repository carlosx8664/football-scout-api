/**
 * SmartACCA scoring: turns bookmaker prices into a fair win chance for each leg and builds the
 * accumulator by rule, so the probability shown is arithmetic rather than a language model's guess.
 *
 * "Fair" means the bookmaker's margin is removed: each outcome's implied chance (1 / odds) is
 * divided by the market's total, so the outcomes add up to 100%. When several books quote the
 * 1X2, their fair chances are averaged (a consensus), which tracks real results better than any
 * single book or tipster.
 */

/** Each leg must be at least this likely (fair chance). */
export const MIN_LEG_PROBABILITY = 0.55;
/** Legs shorter than this add almost nothing to the payout, so they are skipped. */
export const MIN_LEG_ODDS = 1.25;
/** SportyBet's price may sit at most this far below fair (0.10 = 10% worse than fair odds). */
export const MAX_PRICE_SHORTFALL = 0.1;
/** How many of the strongest candidates Groq reviews. */
export const SHORTLIST_SIZE = 16;
/** At most this many candidates from one fixture in the shortlist (the slip still uses one). */
export const SHORTLIST_PER_FIXTURE = 2;

const SIDES = ["home", "draw", "away"];

/**
 * Margin-free 1X2 chances, averaged over every book that quotes all three outcomes.
 *
 * @param {object} bookOdds the feed's `book_odds` ({ home: { books: { SportyBet: 1.5 } }, ... })
 * @returns {{ home: number, draw: number, away: number, books: string[] } | null}
 */
export function consensus1x2(bookOdds) {
  if (!bookOdds) return null;
  const names = new Set();
  for (const side of SIDES) {
    for (const name of Object.keys(bookOdds?.[side]?.books ?? {})) names.add(name);
  }

  const used = [];
  const totals = { home: 0, draw: 0, away: 0 };
  for (const name of names) {
    const prices = SIDES.map((side) => Number(bookOdds?.[side]?.books?.[name]));
    if (!prices.every((price) => Number.isFinite(price) && price > 1)) continue;
    const implied = prices.map((price) => 1 / price);
    const sum = implied.reduce((total, value) => total + value, 0);
    // A book under 100% is a pricing error or a stale quote; one far above it is not a real market.
    if (sum < 1 || sum > 1.3) continue;
    SIDES.forEach((side, index) => {
      totals[side] += implied[index] / sum;
    });
    used.push(name);
  }

  if (used.length === 0) return null;
  return {
    home: totals.home / used.length,
    draw: totals.draw / used.length,
    away: totals.away / used.length,
    books: used,
  };
}

/**
 * Margin-free chance of one outcome from a single book's market (all outcomes sharing the market
 * id and specifier). Double chance (market 10) covers each result twice, so its outcomes add up
 * to 200%.
 *
 * @param {Record<string, number>} prices keyed `marketId|outcomeId|specifier`
 * @returns {number | null}
 */
export function fairFromMarket(prices, marketId, outcomeId, specifier = "") {
  if (!prices) return null;
  const market = String(marketId);
  const spec = String(specifier ?? "");
  let sum = 0;
  let count = 0;
  let target = null;

  for (const [key, value] of Object.entries(prices)) {
    const [keyMarket, keyOutcome, ...rest] = key.split("|");
    if (keyMarket !== market || rest.join("|") !== spec) continue;
    const odds = Number(value);
    if (!Number.isFinite(odds) || odds <= 1) continue;
    sum += 1 / odds;
    count += 1;
    if (keyOutcome === String(outcomeId)) target = odds;
  }

  const expected = market === "10" ? 2 : 1;
  // A missing (suspended) outcome would overstate the rest, so a short or odd market is skipped.
  if (target === null || count < 2 || sum < expected || sum > expected * 1.3) return null;
  return ((1 / target) / sum) * expected;
}

/**
 * The fair chance of a booked leg: the multi-book 1X2 consensus wherever the market can be read
 * from it (result, double chance, draw no bet), otherwise SportyBet's own market.
 *
 * @returns {{ probability: number, books: number } | null}
 */
export function fairProbability(booking, consensus, eventPrices) {
  if (!booking) return null;
  const { marketId, outcomeId, specifier } = booking;

  if (consensus) {
    if (marketId === "1") {
      const side = { 1: "home", 2: "draw", 3: "away" }[outcomeId];
      if (side) return { probability: consensus[side], books: consensus.books.length };
    }
    if (marketId === "10") {
      const pair = { 9: ["home", "draw"], 10: ["home", "away"], 11: ["draw", "away"] }[outcomeId];
      if (pair) {
        return {
          probability: consensus[pair[0]] + consensus[pair[1]],
          books: consensus.books.length,
        };
      }
    }
    if (marketId === "11") {
      const side = { 4: "home", 5: "away" }[outcomeId];
      const decided = consensus.home + consensus.away;
      if (side && decided > 0) {
        return { probability: consensus[side] / decided, books: consensus.books.length };
      }
    }
  }

  const probability = fairFromMarket(eventPrices, marketId, outcomeId, specifier);
  return probability === null ? null : { probability, books: 1 };
}

/** Expected return per unit staked, minus the stake: 0 is a fair price, -0.05 is 5% under fair. */
export const priceEdge = (probability, odds) => probability * odds - 1;

/** A leg strong enough and priced well enough to consider at all. */
export function isEligible(candidate) {
  return (
    Number.isFinite(candidate?.probability) &&
    Number.isFinite(candidate?.odds) &&
    candidate.probability >= MIN_LEG_PROBABILITY &&
    candidate.odds >= MIN_LEG_ODDS &&
    priceEdge(candidate.probability, candidate.odds) >= -MAX_PRICE_SHORTFALL
  );
}

/** Strongest first; between equally likely legs, the better price. */
export function byStrength(left, right) {
  return (
    right.probability - left.probability ||
    priceEdge(right.probability, right.odds) - priceEdge(left.probability, left.odds)
  );
}

/** The strongest eligible candidates, at most `perFixture` from any one fixture. */
export function shortlist(candidates, size = SHORTLIST_SIZE, perFixture = SHORTLIST_PER_FIXTURE) {
  const perFixtureCount = new Map();
  const picked = [];
  for (const candidate of [...candidates].filter(isEligible).sort(byStrength)) {
    const seen = perFixtureCount.get(candidate.fixtureKey) ?? 0;
    if (seen >= perFixture) continue;
    perFixtureCount.set(candidate.fixtureKey, seen + 1);
    picked.push(candidate);
    if (picked.length >= size) break;
  }
  return picked;
}

/**
 * The accumulator: the `legCount` most likely legs, one per fixture. Taking the most likely leg
 * from each fixture in turn maximizes the combined chance, because the legs are independent.
 */
export function buildAcca(candidates, legCount) {
  const fixtures = new Set();
  const legs = [];
  for (const candidate of [...candidates].sort(byStrength)) {
    if (fixtures.has(candidate.fixtureKey)) continue;
    fixtures.add(candidate.fixtureKey);
    legs.push(candidate);
    if (legs.length === legCount) break;
  }
  return legs;
}

/** The chance every leg wins, assuming the fixtures are independent. */
export const accaProbability = (legs) =>
  legs.reduce((product, leg) => product * leg.probability, 1);
