import { toBetBoroSelections } from "../../shared/betslip-betboro.js";
import {
  buildLinks,
  matchBetslipLegs,
  selectionSide,
  teamSimilarity,
  toSportyBetSelections,
} from "../../shared/betslip-match.js";
import {
  MIN_LEG_ODDS,
  MIN_LEG_PROBABILITY,
  accaProbability,
  buildAcca,
  consensus1x2,
  fairProbability,
  isEligible,
  priceEdge,
  shortlist,
} from "../../shared/smart-acca-score.js";

const SPORTYTRADER_URL = "https://www.sportytrader.com/en/betting-tips/football/today/";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
// Groq shut down llama-3.3-70b-versatile on 2026-08-16 (404 model_not_found); gpt-oss-120b is its
// documented replacement. SMART_ACCA_GROQ_MODEL overrides it without a deploy.
const GROQ_MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];

/**
 * Groq validates JSON before returning it, so a model that writes prose or gets cut off at
 * max_tokens comes back as `400 json_validate_failed` instead of a body we can repair.
 * Constrained decoding removes that whole class of error; json_object stays as the fallback for
 * any model that does not accept a schema.
 */
const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    reviews: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          keep: { type: "boolean" },
          reason: { type: "string" },
        },
        required: ["id", "keep", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["reviews"],
  additionalProperties: false,
};

const GROQ_RESPONSE_FORMATS = [
  {
    type: "json_schema",
    json_schema: { name: "smart_acca_review", strict: true, schema: REVIEW_SCHEMA },
  },
  { type: "json_object" },
  // Last resort: no format at all, so nothing is pre-validated by Groq. The reply may carry
  // reasoning prose around the object, which `parseJsonLoose` digs out.
  null,
];

/** JSON.parse, then a brace-matching scan for the first complete object in a noisy reply. */
function parseJsonLoose(content) {
  const raw = String(content ?? "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  if (!raw) return null;

  try {
    return JSON.parse(raw);
  } catch {
    // Fall through to the scan.
  }

  const start = raw.indexOf("{");
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < raw.length; index += 1) {
    const char = raw[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(raw.slice(start, index + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}
const KV_BINDING = "FOOTBALL_DATA";
const MATCHES_KEY = "feed-matches";
const HORIZON_KEY = "feed-matches-horizon";
const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function text(value) {
  return String(value ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/\s+/g, " ")
    .trim();
}

function classTexts(markup, className) {
  const escaped = className.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `<([a-z][\\w:-]*)\\b(?=[^>]*class=['"][^'"]*\\b${escaped}\\b[^'"]*['"])[^>]*>([\\s\\S]*?)<\\/\\1>`,
    "gi",
  );
  return [...markup.matchAll(pattern)].map((match) => text(match[2]));
}

const DIV_TAG = /<\/?div\b(?:"[^"]*"|'[^']*'|[^>])*>/gi;
const CARD_DATE = /(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4}),\s*(\d{2}:\d{2})/;

function tagEnd(markup, index) {
  let quote = null;
  for (let cursor = index; cursor < markup.length; cursor += 1) {
    const char = markup[cursor];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ">") {
      return cursor + 1;
    }
  }
  return -1;
}

function divBlock(markup, className) {
  const escaped = className.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const marker = new RegExp(`class=['"][^'"]*\\b${escaped}\\b[^'"]*['"]`, "i").exec(markup);
  if (!marker) return "";

  const open = markup.lastIndexOf("<div", marker.index);
  if (open === -1) return "";
  const openEnd = tagEnd(markup, open);
  if (openEnd === -1) return "";

  const tags = new RegExp(DIV_TAG.source, "gi");
  tags.lastIndex = open;
  let depth = 0;
  let tag;
  while ((tag = tags.exec(markup))) {
    if (/^<\/div/i.test(tag[0])) depth -= 1;
    else depth += 1;
    if (depth === 0) return markup.slice(open, tags.lastIndex);
  }
  return markup.slice(open, openEnd);
}

function resultSelection(tip, home, away) {
  const normalize = (value) =>
    String(value ?? "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
  const prediction = normalize(tip);
  if (["draw", "matchdraw", "endsinadraw"].includes(prediction)) return "Draw";
  if (["homewin", "homewins", "hometowin", "1"].includes(prediction)) return "Home Win";
  if (["awaywin", "awaywins", "awaytowin", "2"].includes(prediction)) return "Away Win";

  const team = prediction.replace(/(?:wins?|towin)$/, "");
  if (team && team === normalize(home)) return "Home Win";
  if (team && team === normalize(away)) return "Away Win";
  return null;
}

const OU_LINE = /^(over|under)\s+(\d+(?:\.\d+)?)/;

/**
 * A SportyTrader tip -> the SportyBet market/selection that books it.
 *
 * Only single markets are accepted: "BTTS & over 2.5 goals" needs a same-game multi, which the
 * share endpoint cannot book, so those cards are skipped rather than guessed.
 */
function tipMarket(tip, home, away) {
  const raw = text(tip);
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (/\s(?:&|and)\s/.test(lower) || /\bbtts\b.*\bover\b/.test(lower)) return null;

  if (/\bbtts\b|both teams to score/.test(lower)) {
    return { market: "Both Teams to Score", selection: /\bno\b/.test(lower) ? "No" : "Yes" };
  }

  const ou = OU_LINE.exec(lower);
  if (ou) {
    const market = /corner/.test(lower)
      ? "Corners"
      : /\bcard|booking/.test(lower)
        ? "Bookings"
        : "Over/Under";
    const side = ou[1] === "over" ? "Over" : "Under";
    return { market, selection: `${side} ${ou[2]}` };
  }

  const teamOrDraw = /^(.*\S)\s+or\s+draw$/i.exec(raw) ?? /^draw\s+or\s+(.+)$/i.exec(raw);
  if (teamOrDraw) {
    const team = teamOrDraw[1].trim();
    const homeScore = teamSimilarity(team, home);
    const awayScore = teamSimilarity(team, away);
    if (Math.max(homeScore, awayScore) < 0.6) return null;
    return {
      market: "Double Chance",
      selection: homeScore >= awayScore ? "Home or Draw" : "Draw or Away",
    };
  }

  const side = resultSelection(raw, home, away);
  return side ? { market: "1X2", selection: side } : null;
}

function sameDay(dateParts, date) {
  if (!dateParts || !date) return false;
  const month = MONTHS[dateParts[2].toLowerCase()];
  return (
    Number(dateParts[1]) === Number(date[3]) &&
    month === Number(date[2]) &&
    Number(dateParts[3]) === Number(date[1])
  );
}

/** The "SportyTrader 1X2 model" table below the cards: many more fixtures, model-derived pick. */
function modelTablePredictions(html, day) {
  const start = html.indexOf('id="auto-predictions"');
  if (start === -1) return [];

  const outcomes = { "1": "Home Win", X: "Draw", "2": "Away Win" };
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const rows = html
    .slice(start)
    .split(/class="[^"]*\bborder-primary-grayborder\b[^"]*"/i)
    .slice(1);
  const matches = [];

  for (const row of rows) {
    const [home, away] = [...row.matchAll(/alt="([^"]+)"/g)].map((match) => text(match[1]));
    const pickMatch = /class="[^"]*\bbg-primary-green\b[^"]*"[^>]*>\s*([^<]*?)\s*</i.exec(row);
    const selection = pickMatch ? outcomes[pickMatch[1].toUpperCase()] ?? null : null;
    const dateText = classTexts(row, "text-xs").find((value) => CARD_DATE.test(value)) ?? "";
    const league = classTexts(row, "text-sm")[0] ?? "";
    const probability = /Probability of\s*(\d+)%/i.exec(row);

    if (!home || !away || !selection) continue;
    if (!sameDay(CARD_DATE.exec(dateText), date)) continue;

    matches.push({
      home,
      away,
      league,
      market: "1X2",
      selection,
      sourceTip: `SportyTrader 1X2 model${probability ? ` (${probability[1]}%)` : ""}`,
      modelProbability: probability ? Number(probability[1]) : null,
      kickoff: dateText,
    });
  }

  return matches;
}

function parsePredictions(html, day) {
  if (/cf-chl-|Just a moment\.\.\.|Enable JavaScript and cookies/i.test(html)) {
    throw new Error("SportyTrader blocked the server-side page request.");
  }

  const predictionList = divBlock(html, "pronostics-wrapper");
  const cards = predictionList
    .split(/data-navigation-url-value=['"][^'"]*\/en\/betting-tips\//i)
    .slice(1);
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const matches = [];
  // One card per fixture, but a fixture can offer several markets, and the same market can
  // appear twice; keep the fixture+market+selection triple unique instead.
  const seen = new Set();

  for (const card of cards) {
    const [home, away] = classTexts(card, "font-semibold");
    const dateText = classTexts(card, "font-bold").find((value) => CARD_DATE.test(value)) ?? "";
    const metaText = classTexts(card, "text-sm").find((value) => CARD_DATE.test(value)) ?? "";
    const league = metaText.replace(/^.*?\d{2}:\d{2}\s*/, "").trim();
    const tipMatch =
      /<a\b[^>]*data-trans=['"]tips\.our\.tip\.card[^'"]*['"][^>]*>[\s\S]*?<\/a>\s*<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(
        card,
      );
    const tip = tipMatch ? text(tipMatch[1]) : "";
    const market = tipMarket(tip, home, away);
    if (!home || !away || !market) continue;
    if (!sameDay(CARD_DATE.exec(dateText), date)) continue;

    const key = `${home.toLowerCase()}|${away.toLowerCase()}|${market.market}|${market.selection}`;
    if (seen.has(key)) continue;
    seen.add(key);

    matches.push({
      home,
      away,
      league,
      market: market.market,
      selection: market.selection,
      sourceTip: tip,
      kickoff: dateText,
    });
  }

  for (const pick of modelTablePredictions(html, day)) {
    const key = `${pick.home.toLowerCase()}|${pick.away.toLowerCase()}|${pick.market}|${pick.selection}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matches.push(pick);
  }

  if (matches.length === 0 && !predictionList) {
    throw new Error("SportyTrader's today's predictions list was not found.");
  }
  return matches;
}

function hasPrice(match) {
  return Boolean(match?.book_odds) || (Array.isArray(match?.odds) && match.odds.length > 0);
}

const squashName = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * The hot/horizon feed and the booking pool can describe the same fixture. Feeding both to the
 * matcher makes every duplicate pair score identically, which the matcher rejects as ambiguous —
 * so collapse them, keeping the copy that actually carries odds.
 */
function uniqueFixtures(lists) {
  const byKey = new Map();
  for (const match of lists.flat()) {
    const key =
      `${squashName(match?.teams?.home?.name)}|${squashName(match?.teams?.away?.name)}` ||
      String(match?.fixture?.id ?? "");
    if (!key) continue;
    const existing = byKey.get(key);
    if (!existing || (!hasPrice(existing) && hasPrice(match))) byKey.set(key, match);
  }
  return [...byKey.values()];
}

async function kvMatches(kv, key) {
  try {
    const raw = await kv.get(key);
    const feed = raw ? JSON.parse(raw) : null;
    return Array.isArray(feed?.matches) ? feed.matches : [];
  } catch {
    return [];
  }
}

async function loadFixtures({ request, env }) {
  const kv = env?.[KV_BINDING];
  if (kv) {
    const [hot, horizon] = await Promise.all([
      kvMatches(kv, MATCHES_KEY),
      kvMatches(kv, HORIZON_KEY),
    ]);
    const byId = new Map();
    for (const match of horizon) byId.set(String(match?.fixture?.id ?? `${match?.teams?.home?.name}|${match?.teams?.away?.name}`), match);
    for (const match of hot) byId.set(String(match?.fixture?.id ?? `${match?.teams?.home?.name}|${match?.teams?.away?.name}`), match);
    if (byId.size) return [...byId.values()];
  }

  const response = await fetch(new URL("/matches.json", request.url), {
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Match feed unavailable (HTTP ${response.status}).`);

  const feed = await response.json().catch(() => null);
  if (!Array.isArray(feed?.matches)) throw new Error("Match feed is malformed.");
  return feed.matches;
}

/**
 * The booking pool (`feed-matches-pool`) is deliberately not used here: its rows carry no 1X2
 * prices, so they could never survive the odds step, and their duplicate team names only made
 * the matcher reject the priced copy as ambiguous.
 */

const STANDINGS_COMPETITIONS = {
  1: "WC",
  2: "CL",
  39: "PL",
  40: "ELC",
  61: "FL1",
  71: "BSA",
  78: "BL1",
  88: "DED",
  94: "PPL",
  135: "SA",
  140: "PD",
};
const STANDINGS_BASE = "https://api.football-data.org/v4";
const STANDINGS_CACHE_PREFIX = "smartacca-standings-v1-";
const USED_PREFIX = "smart-acca-used-";

/* ---------------------------------------------------------------- SportyBet prices
 *
 * `book_odds` in the match feed is 1X2 only, so goals/corners/bookings/BTTS/double-chance legs
 * need SportyBet's own event book. It is fetched live and not cached in KV: on the free plan every
 * cache write counts against the 1,000 writes a day the arb feed also needs.
 */
const SPORTYBET_EVENT_URL = "https://www.sportybet.com/api/gh/factsCenter/event";
/** Keeps one refresh inside the free plan's 50 outbound requests, with room for Groq and tables. */
const MAX_EVENT_FETCHES = 20;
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

const priceKey = (marketId, outcomeId, specifier) =>
  `${marketId}|${outcomeId}|${specifier || ""}`;

/** Every outcome the panel can book, keyed by market/outcome/specifier, with the book's own price. */
function indexEventOdds(body) {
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

async function loadEventOdds(eventIds) {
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

const STOP_WORDS = new Set([
  "fc", "cf", "sc", "afc", "club", "the", "city", "town", "united", "utd", "calcio", "ac", "as",
]);
const DAY_SECONDS = 24 * 60 * 60;

function nameTokens(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((token) => token && !STOP_WORDS.has(token));
}

function nameSimilarity(left, right) {
  const a = new Set(nameTokens(left));
  const b = new Set(nameTokens(right));
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}

async function loadStandings(env, code) {
  const kv = env?.[KV_BINDING];
  const cacheKey = `${STANDINGS_CACHE_PREFIX}${code}`;
  if (kv) {
    try {
      const cached = await kv.get(cacheKey);
      if (cached) return JSON.parse(cached);
    } catch {
      // A cache miss or hiccup only costs one request.
    }
  }

  const token = String(env?.FOOTBALL_DATA_ORG_TOKEN ?? "").trim();
  if (!token) return null;

  try {
    const response = await fetch(`${STANDINGS_BASE}/competitions/${code}/standings`, {
      headers: { "X-Auth-Token": token },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const body = await response.json().catch(() => null);
    const tables = Array.isArray(body?.standings) ? body.standings : [];
    const total = tables.find((entry) => entry?.type === "TOTAL") ?? tables[0];
    const table = (Array.isArray(total?.table) ? total.table : []).map((row) => ({
      name: String(row?.team?.name ?? ""),
      shortName: String(row?.team?.shortName ?? row?.team?.name ?? ""),
      position: Number(row?.position ?? 0),
      played: Number(row?.playedGames ?? 0),
      points: Number(row?.points ?? 0),
      form: String(row?.form ?? ""),
      goalsFor: Number(row?.goalsFor ?? 0),
      goalsAgainst: Number(row?.goalsAgainst ?? 0),
    }));

    if (kv && table.length) {
      try {
        await kv.put(cacheKey, JSON.stringify(table), { expirationTtl: 1800 });
      } catch {
        // Serving the table matters more than caching it.
      }
    }
    return table;
  } catch {
    return null;
  }
}

function standingFor(table, name) {
  if (!Array.isArray(table) || !name) return null;
  let best = null;
  let bestScore = 0;
  for (const row of table) {
    const score = Math.max(nameSimilarity(name, row.name), nameSimilarity(name, row.shortName));
    if (score > bestScore) {
      bestScore = score;
      best = row;
    }
  }
  return bestScore >= 0.6 ? best : null;
}

/** League position, points, form and goal record for both sides, when the competition is covered. */
async function addStandingsContext(env, matches) {
  const codes = new Set();
  for (const match of matches) {
    const code = STANDINGS_COMPETITIONS[Number(match.leagueId)];
    if (code) codes.add(code);
  }
  if (codes.size === 0) return matches;

  const tables = new Map();
  await Promise.all(
    [...codes].map(async (code) => {
      tables.set(code, await loadStandings(env, code));
    }),
  );

  return matches.map((match) => {
    const table = tables.get(STANDINGS_COMPETITIONS[Number(match.leagueId)]);
    const home = standingFor(table, match.home);
    const away = standingFor(table, match.away);
    if (!home && !away) return match;
    return {
      ...match,
      standings: {
        home: home
          ? { position: home.position, played: home.played, points: home.points, form: home.form, goalsFor: home.goalsFor, goalsAgainst: home.goalsAgainst }
          : null,
        away: away
          ? { position: away.position, played: away.played, points: away.points, form: away.form, goalsFor: away.goalsFor, goalsAgainst: away.goalsAgainst }
          : null,
      },
    };
  });
}

async function readUsed(kv, day) {
  if (!kv) return new Set();
  try {
    const raw = await kv.get(`${USED_PREFIX}${day}`);
    const parsed = raw ? JSON.parse(raw) : null;
    return new Set(Array.isArray(parsed?.keys) ? parsed.keys : []);
  } catch {
    return new Set();
  }
}

async function addUsed(kv, day, keys) {
  if (!kv || keys.length === 0) return 0;
  const used = await readUsed(kv, day);
  const before = used.size;
  for (const key of keys) used.add(key);
  try {
    await kv.put(`${USED_PREFIX}${day}`, JSON.stringify({ keys: [...used] }), {
      expirationTtl: DAY_SECONDS * 2,
    });
  } catch {
    return 0;
  }
  return used.size - before;
}

const pickKey = (match) => `${match.home}|${match.away}|${match.market ?? "1X2"}`;
/** Used and excluded keys are `home|away|market`; any market on that fixture counts as used. */
const fixtureOfKey = (key) => key.split("|").slice(0, 2).join("|");

/**
 * One JSON answer from Groq, trying each model and response format in turn.
 *
 * Independent failure modes, each worth a retry rather than a dead refresh:
 *   - a retired model id (404/400 model_not_found);
 *   - json_validate_failed, which on gpt-oss almost always means an EMPTY completion: the model
 *     looped in reasoning and spent the whole completion budget (temperature below 0.5 is the
 *     documented trigger), so Groq validated "" and answered 400;
 *   - a 200 whose content is empty or unparseable for the same reason.
 */
async function callGroqJson(messages, apiKey, preferredModel) {
  const models = [...new Set([preferredModel, ...GROQ_MODELS].filter(Boolean))];
  let lastError = "";
  let lastStatus = 0;

  for (const model of models) {
    for (const responseFormat of GROQ_RESPONSE_FORMATS) {
      const body = {
        model,
        // gpt-oss recommends 0.5-0.7; lower values repeat or go incoherent until the budget runs out.
        temperature: 0.6,
        top_p: 0.95,
        max_completion_tokens: 4096,
        messages,
      };
      if (responseFormat) body.response_format = responseFormat;
      // Only the gpt-oss models accept reasoning_effort, and "low" leaves the budget for JSON.
      if (/gpt-oss/i.test(model)) body.reasoning_effort = "low";

      const response = await fetch(GROQ_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(40_000),
      });

      if (!response.ok) {
        lastStatus = response.status;
        const detail = await response.text().catch(() => "");
        lastError = detail.slice(0, 300);
        // 401/403/429 mean the key or the quota, not the request shape: stop immediately.
        const retryable =
          response.status === 404 || response.status === 400 || response.status === 422;
        if (!retryable) {
          throw new Error(`Groq review failed (HTTP ${lastStatus}): ${lastError}`);
        }
        continue;
      }

      const payload = await response.json().catch(() => null);
      const content = payload?.choices?.[0]?.message?.content;
      const parsed =
        typeof content === "string" && content.trim() ? parseJsonLoose(content) : null;
      if (parsed !== null) return parsed;

      lastStatus = 200;
      lastError =
        typeof content === "string" && content.trim()
          ? "Groq returned unreadable JSON."
          : "Groq returned an empty completion (reasoning used the whole token budget).";
    }
  }

  throw new Error(`Groq review failed (HTTP ${lastStatus || 0})${lastError ? `: ${lastError}` : "."}`);
}

const percent = (value, digits = 1) => Number((value * 100).toFixed(digits));

/**
 * Groq checks the shortlist instead of inventing probabilities: the chances come from the
 * bookmakers, and Groq may only drop a leg the supplied data clearly argues against.
 *
 * @returns {Promise<Map<string, { keep: boolean, reason: string | null }>>}
 */
async function reviewWithGroq(candidates, apiKey, preferredModel, legCount) {
  const instructions =
    `You are checking legs for a ${legCount}-leg football accumulator that is meant to have a ` +
    "real chance of winning. Each candidate already has a fair win chance worked out from " +
    "bookmaker prices with the bookmaker margin removed (fairChancePercent), averaged across " +
    "`books` bookmakers. Market prices are the strongest evidence available, so keep a leg " +
    "unless the data supplied gives a concrete reason to doubt it: for example the league table " +
    "and recent form point clearly the other way, both teams' goal records contradict a goals " +
    "or both-teams-to-score pick, or SportyTrader's tip for the same fixture backs the opposite " +
    "outcome. You have no team news, injury, suspension, line-up or head-to-head data, so never " +
    "mention or assume any. For every candidate return its id, keep (true or false) and a reason " +
    "of at most 15 words grounded only in the data supplied. Return JSON only, in this exact " +
    'shape: {"reviews":[{"id":"c1","keep":true,"reason":"..."}]}, with one review per candidate.';

  const payload = JSON.stringify(
    candidates.map((candidate) => ({
      id: candidate.id,
      home: candidate.home,
      away: candidate.away,
      league: candidate.league,
      kickoff: candidate.kickoff,
      market: candidate.market,
      selection: candidate.selection,
      sportyBetOdds: candidate.odds,
      fairChancePercent: percent(candidate.probability),
      books: candidate.books,
      priceVsFairPercent: percent(priceEdge(candidate.probability, candidate.odds)),
      sportyTraderTips: candidate.fixtureTips,
      standings: candidate.standings ?? null,
    })),
  );

  // Groq's reasoning-model guidance: keep every instruction in the user message, not a system prompt.
  const body = await callGroqJson(
    [{ role: "user", content: `${instructions}\n\nCandidates (JSON array):\n${payload}` }],
    apiKey,
    preferredModel,
  );

  if (!Array.isArray(body?.reviews)) throw new Error("Groq returned no reviews.");
  const ids = new Set(candidates.map((candidate) => candidate.id));
  const reviews = new Map();
  for (const review of body.reviews) {
    const id = String(review?.id ?? "");
    if (!ids.has(id) || reviews.has(id)) continue;
    const reason = typeof review?.reason === "string" ? review.reason.trim().slice(0, 160) : "";
    reviews.set(id, { keep: review?.keep !== false, reason: reason || null });
  }
  // Too few answers means the model lost track of the list; treat that as no review at all.
  if (reviews.size < Math.ceil(candidates.length / 2)) {
    throw new Error("Groq reviewed too few candidates.");
  }
  return reviews;
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Ghana keeps GMT all year, so the kickoff is shown in GMT. */
function formatKickoff(timestamp) {
  const date = new Date(timestamp);
  const time = `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
  return `${date.getUTCDate()} ${MONTH_NAMES[date.getUTCMonth()]}, ${time} GMT`;
}

async function fetchTips(day) {
  const response = await fetch(SPORTYTRADER_URL, {
    headers: {
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: "https://www.sportytrader.com/",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`SportyTrader returned HTTP ${response.status}.`);
  return parsePredictions(await response.text(), day);
}

/** How far ahead fixtures from the odds feed are considered. */
const WINDOW_HOURS = 24;

function betboroLeg(leg) {
  const entry = {
    leg: { home: leg.home, away: leg.away, market: leg.market, selection: leg.selection },
    match: leg.feedMatch,
    links: buildLinks(leg.feedMatch),
  };
  const mapped = toBetBoroSelections([entry]).legs[0];
  // Without BetBoro's own ids the link helper falls back to a web search, which cannot be filled.
  let host = "";
  try {
    host = new URL(mapped?.url ?? "").hostname;
  } catch {
    host = "";
  }
  return mapped && (host === "betboro.com.gh" || host.endsWith(".betboro.com.gh"))
    ? { url: mapped.url, market: mapped.market, outcome: mapped.outcome, label: `${leg.home}: ${leg.selection}` }
    : null;
}

const FAVOURITE_LEGS = {
  home: { result: "Home Win", double: "Home or Draw" },
  away: { result: "Away Win", double: "Draw or Away" },
};

export async function onRequestPost({ request, env }) {
  if (!env?.SMART_ACCA_GROQ_API_KEY) {
    return json(
      { error: "SmartACCA needs SMART_ACCA_GROQ_API_KEY configured on the dashboard server." },
      503,
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Expected a JSON body containing today's date." }, 400);
  }
  const day = typeof body?.day === "string" ? body.day : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) {
    return json({ error: "A valid local date is required." }, 400);
  }
  const excluded = new Set(
    Array.isArray(body?.exclude)
      ? body.exclude.filter((item) => typeof item === "string").slice(0, 40)
      : [],
  );

  const mark = Array.isArray(body?.mark)
    ? body.mark.filter((item) => typeof item === "string").slice(0, 8)
    : [];
  // 2 = double, 3 = treble, 4 = 4-fold.
  const requestedLegs = Number(body?.legs);
  const legCount = [2, 3, 4].includes(requestedLegs) ? requestedLegs : 4;
  const kv = env?.[KV_BINDING];

  if (body?.reset === true) {
    if (kv) {
      try {
        await kv.delete(`${USED_PREFIX}${day}`);
      } catch {
        return json({ error: "Could not reset today's used picks." }, 502);
      }
    }
    return json({ day, reset: true });
  }

  // The panel reports the batch it just slipped or logged, so refreshing moves on to the next
  // strongest picks instead of offering the same four again.
  if (mark.length > 0) {
    const added = await addUsed(kv, day, mark);
    return json({ day, marked: mark.length, added });
  }

  const now = Date.now();
  // The next 24 hours rather than the calendar day, so an evening refresh still finds fixtures.
  const windowEnd = now + WINDOW_HOURS * 60 * 60 * 1000;

  // SportyTrader is a second opinion now, not the source: if its page is blocked or empty, the
  // slip is still built from the bookmakers' own prices.
  let scrapedMatches = [];
  let tipsError = null;
  try {
    scrapedMatches = await fetchTips(day);
  } catch (error) {
    tipsError = error instanceof Error ? error.message : String(error);
  }

  try {
    const fixtures = uniqueFixtures([await loadFixtures({ request, env })]);
    const candidates = new Map();
    const tipsByFixture = new Map();

    const addCandidate = (match, leg, tip = null) => {
      const kickoffAt = Date.parse(match?.fixture?.date ?? "");
      // A fixture that has kicked off can no longer be booked, so it never reaches the slip.
      if (!Number.isFinite(kickoffAt) || kickoffAt <= now) return;
      const booking = toSportyBetSelections([{ leg, match }]).bookings[0];
      if (!booking) return;

      const key = priceKey(`${booking.eventId}|${booking.marketId}`, booking.outcomeId, booking.specifier);
      const existing = candidates.get(key);
      if (existing) {
        if (tip && !existing.sourceTip) existing.sourceTip = tip.sourceTip;
        return;
      }
      candidates.set(key, {
        home: match.teams?.home?.name ?? leg.home,
        away: match.teams?.away?.name ?? leg.away,
        league: match.league?.name || tip?.league || "",
        leagueId: match.league?.id ?? null,
        market: leg.market,
        selection: leg.selection,
        sourceTip: tip?.sourceTip ?? null,
        booking,
        kickoffAt,
        kickoff: formatKickoff(kickoffAt),
        fixtureKey: booking.eventId,
        consensus: consensus1x2(match.book_odds),
        feedMatch: match,
      });
    };

    // 1. SportyTrader's tips, booked against a feed fixture (any market the panel can book).
    for (const tip of scrapedMatches) {
      const leg = { home: tip.home, away: tip.away, market: tip.market, selection: tip.selection };
      const entry = matchBetslipLegs([leg], fixtures).matched[0];
      if (!entry?.match?.sr_id) continue;
      const tips = tipsByFixture.get(entry.match.sr_id) ?? [];
      tips.push(`${tip.market}: ${tip.selection}${tip.modelProbability ? ` (${tip.modelProbability}%)` : ""}`);
      tipsByFixture.set(entry.match.sr_id, tips);
      addCandidate(entry.match, leg, tip);
    }

    // 2. Every fixture in the window with a clear favourite: its win, and its win-or-draw.
    for (const match of fixtures) {
      const kickoffAt = Date.parse(match?.fixture?.date ?? "");
      if (!match?.sr_id || !Number.isFinite(kickoffAt) || kickoffAt <= now || kickoffAt > windowEnd) {
        continue;
      }
      const consensus = consensus1x2(match.book_odds);
      if (!consensus) continue;
      const side = consensus.home >= consensus.away ? "home" : "away";
      const names = { home: match.teams?.home?.name, away: match.teams?.away?.name };
      if (consensus[side] >= MIN_LEG_PROBABILITY) {
        addCandidate(match, { ...names, market: "1X2", selection: FAVOURITE_LEGS[side].result });
      }
      if (consensus[side] + consensus.draw >= MIN_LEG_PROBABILITY) {
        addCandidate(match, { ...names, market: "Double Chance", selection: FAVOURITE_LEGS[side].double });
      }
    }

    // 3. Price them. The feed carries SportyBet's 1X2; anything else needs SportyBet's event book.
    //    Fetch the events most likely to matter first, so the request cap drops only weak ones.
    const all = [...candidates.values()];
    for (const candidate of all) {
      candidate.prior = fairProbability(candidate.booking, candidate.consensus, null)?.probability ?? null;
    }
    const needsEvent = (candidate) =>
      candidate.booking.marketId !== "1" ||
      !Number(candidate.feedMatch?.book_odds?.[selectionSide(candidate, candidate.feedMatch)]?.books?.SportyBet);
    const eventIds = [
      ...new Set(
        all
          .filter((candidate) => needsEvent(candidate) && (candidate.prior ?? 1) >= MIN_LEG_PROBABILITY)
          .sort((left, right) => (right.prior ?? 0.6) - (left.prior ?? 0.6))
          .map((candidate) => candidate.booking.eventId),
      ),
    ].slice(0, MAX_EVENT_FETCHES);
    const eventOdds = await loadEventOdds(eventIds);

    const priced = all.flatMap((candidate) => {
      const { booking, feedMatch, consensus } = candidate;
      const eventPrices = eventOdds.get(booking.eventId) ?? null;
      const odds =
        (booking.marketId === "1"
          ? Number(feedMatch?.book_odds?.[selectionSide(candidate, feedMatch)]?.books?.SportyBet)
          : NaN) ||
        Number(eventPrices?.[priceKey(booking.marketId, booking.outcomeId, booking.specifier)]);
      if (!Number.isFinite(odds) || odds <= 1) return [];
      const fair = fairProbability(booking, consensus, eventPrices);
      if (!fair) return [];
      const fixtureTips = tipsByFixture.get(booking.eventId) ?? [];
      return [{ ...candidate, odds, probability: fair.probability, books: fair.books, fixtureTips }];
    });

    const eligible = priced.filter(isEligible);
    const eligibleFixtures = new Set(eligible.map((candidate) => candidate.fixtureKey));
    if (eligibleFixtures.size < legCount) {
      return json(
        {
          error:
            `Only ${eligibleFixtures.size} fixture(s) in the next ${WINDOW_HOURS} hours have a leg at least ` +
            `${Math.round(MIN_LEG_PROBABILITY * 100)}% likely and priced ${MIN_LEG_ODDS.toFixed(2)} or ` +
            `more on SportyBet (a ${legCount}-leg slip needs ${legCount}). Try a shorter slip, or ` +
            "refresh later.",
          tipsError,
        },
        422,
      );
    }

    const used = await readUsed(kv, day);
    const usedFixtures = new Set([...used, ...excluded].map(fixtureOfKey));
    const unused = eligible.filter(
      (candidate) => !usedFixtures.has(fixtureOfKey(pickKey(candidate))),
    );
    const unusedFixtures = new Set(unused.map((candidate) => candidate.fixtureKey));

    // Never repeat a batch that was already slipped or logged: report exhaustion instead, so the
    // panel can offer to reset the day's list rather than silently re-serving the same legs.
    if (unusedFixtures.size < legCount) {
      return json(
        {
          error:
            `Only ${unusedFixtures.size} fresh fixture(s) left for ${day} — ${used.size} pick(s) already ` +
            `slipped or logged. A ${legCount}-leg slip needs ${legCount}. Refreshing later picks up ` +
            "newly priced fixtures, or reset today's list to start over.",
          exhausted: true,
          usedCount: used.size,
          availableCount: unusedFixtures.size,
          legs: legCount,
        },
        409,
      );
    }

    const shortlisted = (await addStandingsContext(env, shortlist(unused))).map((candidate, index) => ({
      ...candidate,
      id: `c${index + 1}`,
    }));

    let reviews = null;
    let reviewError = null;
    try {
      reviews = await reviewWithGroq(
        shortlisted,
        env.SMART_ACCA_GROQ_API_KEY,
        env.SMART_ACCA_GROQ_MODEL,
        legCount,
      );
    } catch (error) {
      // The probabilities do not depend on Groq, so an outage costs the check, not the slip.
      reviewError = error instanceof Error ? error.message : String(error);
    }

    const kept = shortlisted.filter((candidate) => reviews?.get(candidate.id)?.keep !== false);
    const legs = buildAcca(kept, legCount);
    if (legs.length < legCount) {
      return json(
        {
          error:
            `Groq ruled out too many legs: only ${legs.length} strong fixture(s) passed its check ` +
            `(a ${legCount}-leg slip needs ${legCount}). Try a shorter slip, or refresh later.`,
          rejected: shortlisted
            .filter((candidate) => reviews?.get(candidate.id)?.keep === false)
            .map((candidate) => ({
              home: candidate.home,
              away: candidate.away,
              selection: candidate.selection,
              reason: reviews.get(candidate.id).reason,
            })),
        },
        422,
      );
    }

    return json({
      day,
      source: SPORTYTRADER_URL,
      legs: legCount,
      accaProbability: percent(accaProbability(legs)),
      reviewed: reviews !== null,
      reviewError,
      tipsError,
      scrapedCount: scrapedMatches.length,
      candidateCount: priced.length,
      analyzedCount: unused.length,
      shortlistCount: shortlisted.length,
      usedCount: used.size,
      matches: legs.map((leg) => ({
        // What the extension clicks on BetBoro's fixture page (no booking API there), or null
        // when BetBoro has no link or market for this leg.
        betboro: betboroLeg(leg),
        home: leg.home,
        away: leg.away,
        league: leg.league,
        market: leg.market,
        selection: leg.selection,
        odds: leg.odds,
        probability: percent(leg.probability, 0),
        fairOdds: Number((1 / leg.probability).toFixed(2)),
        edge: percent(priceEdge(leg.probability, leg.odds)),
        books: leg.books,
        sourceTip: leg.sourceTip,
        reason: reviews?.get(leg.id)?.reason ?? null,
        booking: leg.booking,
        kickoff: leg.kickoff,
        kickoffAt: leg.kickoffAt,
      })),
    });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 502);
  }
}
