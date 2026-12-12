// SportyBet's live event book: every outcome's current price, keyed by market/outcome/specifier.
// Shared by SmartACCA (fair odds) and Bet Builder (price check on each booked leg).
//
// It is fetched live and not cached in KV: on the free plan every cache write counts against the
// 1,000 writes a day the arb feed also needs.

const SPORTYBET_EVENT_URL = "https://www.sportybet.com/api/gh/factsCenter/event";
const EVENT_HEADERS = {
  Accept: "*/*",
  "Accept-Language": "en",
  Clientid: "web",
  Operid: "3",
  Platform: "web",
  Cookie: "sb_country=gh; locale=en;",
  Referer: "https://www.sportybet.com/gh/sport/football",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
};

export const priceKey = (marketId, outcomeId, specifier) =>
  `${marketId}|${outcomeId}|${specifier || ""}`;

/** Every outcome the panel can book, keyed by market/outcome/specifier, with the book's own price. */
export function indexEventOdds(body) {
  const markets = Array.isArray(body?.data?.markets) ? body.data.markets : [];
  const prices = {};
  for (const market of markets) {
    const marketId = String(market?.id ?? "");
    if (!marketId) continue;
    const specifier = String(market?.specifier ?? "");
    for (const outcome of market?.outcomes ?? []) {
      const odds = Number(outcome?.odds);
      if (!Number.isFinite(odds) || odds <= 1) continue;
      const key = priceKey(marketId, String(outcome?.id ?? ""), specifier);
      if (!prices[key]) prices[key] = odds;
    }
  }
  return prices;
}

export async function loadEventOdds(eventIds) {
  const prices = new Map();
  const CONCURRENCY = 6;
  for (let index = 0; index < eventIds.length; index += CONCURRENCY) {
    await Promise.all(
      eventIds.slice(index, index + CONCURRENCY).map(async (eventId) => {
        try {
          const response = await fetch(
            `${SPORTYBET_EVENT_URL}?eventId=${encodeURIComponent(eventId)}&productId=3`,
            { headers: EVENT_HEADERS, signal: AbortSignal.timeout(12_000) },
          );
          if (!response.ok) return;
          const body = await response.json().catch(() => null);
          const indexed = indexEventOdds(body);
          if (Object.keys(indexed).length > 0) prices.set(eventId, indexed);
        } catch {
          // An unpriced candidate is dropped later; the rest of the batch still prices.
        }
      }),
    );
  }
  return prices;
}

/**
 * SportyBet's event record, which keeps the final score after full time:
 * `{ matchStatus: "Ended", status: 4, setScore: "1:3", gameScore: ["0:3", "1:0"], ... }`.
 * Null when SportyBet does not answer.
 *
 * @param {string} eventId e.g. "sr:match:72513374"
 * @returns {Promise<object | null>}
 */
export async function fetchSportyBetEvent(eventId) {
  try {
    const response = await fetch(
      `${SPORTYBET_EVENT_URL}?eventId=${encodeURIComponent(eventId)}&productId=3`,
      { headers: EVENT_HEADERS, signal: AbortSignal.timeout(12_000) },
    );
    if (!response.ok) return null;
    const body = await response.json().catch(() => null);
    return body?.data && typeof body.data === "object" ? body.data : null;
  } catch {
    return null;
  }
}
