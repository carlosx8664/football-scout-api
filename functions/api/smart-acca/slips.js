/**
 * SmartACCA track record.
 *
 * POST records a slip the extension just logged as a muggy active bet, with the legs and the
 * win chances SmartACCA showed. GET returns the last N days: how many slips won against how many
 * the prices said should win, and the money result.
 *
 * Results are read from History, not stored here: a settled or cancelled bet leaves a History row
 * with the same event name and `logged_at` equal to the bet's `created_at`. So the ledger code is
 * untouched and the track record can never disagree with the ledger.
 */

import { dbError, getDb, json, modeValue, parseSimulation, round2, DB_UNAVAILABLE_MESSAGE } from "../../../shared/wallets.js";

const MAX_LEGS = 12;
const MAX_TEXT = 120;
const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;

const text = (value) => (typeof value === "string" ? value.trim().slice(0, MAX_TEXT) : "");

const BOOKING_ID = /^\d{1,6}$/;
const SPECIFIER = /^[\w=.|-]{0,64}$/;

function bookingOf(raw) {
  const marketId = String(raw?.marketId ?? "");
  const outcomeId = String(raw?.outcomeId ?? "");
  const specifier = String(raw?.specifier ?? "");
  if (!BOOKING_ID.test(marketId) || !BOOKING_ID.test(outcomeId) || !SPECIFIER.test(specifier)) return null;
  return { marketId, outcomeId, specifier };
}

function readLegs(raw) {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > MAX_LEGS) return null;
  const legs = [];
  for (const leg of raw) {
    const odds = Number(leg?.odds);
    const probability = Number(leg?.probability);
    const kickoffAt = Number(leg?.kickoffAt);
    if (!text(leg?.home) || !text(leg?.away) || !text(leg?.selection)) return null;
    if (!Number.isFinite(odds) || odds <= 1 || odds > 1000) return null;
    legs.push({
      home: text(leg.home),
      away: text(leg.away),
      market: text(leg?.market) || "1X2",
      selection: text(leg.selection),
      odds: round2(odds),
      // The API shows whole percent; stored as a 0-1 chance.
      probability:
        Number.isFinite(probability) && probability > 0 && probability < 100
          ? Number((probability / 100).toFixed(4))
          : null,
      kickoffAt: Number.isFinite(kickoffAt) ? kickoffAt : null,
      eventId: text(leg?.booking?.eventId ?? leg?.eventId) || null,
      // The SportyBet market/outcome, so the slip can be graded exactly once its matches end.
      booking: bookingOf(leg?.booking),
    });
  }
  return legs;
}

export async function onRequestPost({ request, env }) {
  const db = getDb(env);
  if (!db) return json({ error: DB_UNAVAILABLE_MESSAGE }, 503);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Expected a JSON body." }, 400);
  }

  const activeBetId = text(body?.activeBetId);
  if (!activeBetId) return json({ error: "`activeBetId` is required." }, 400);
  const simulation = parseSimulation(body?.simulation, true);
  const legs = readLegs(body?.legs);
  if (!legs) return json({ error: "`legs` must list 2 to 4 priced selections." }, 400);

  const chance = Number(body?.accaProbability);
  const accaProbability =
    Number.isFinite(chance) && chance > 0 && chance < 100 ? Number((chance / 100).toFixed(4)) : null;

  try {
    // Stake, odds and bookie come from the ledger row, not the request, so the record matches
    // what was actually debited.
    const bet = await db
      .prepare(
        `SELECT event_name, created_at, kind, bookie_a_name, bookie_a_odds, bookie_a_stake
           FROM active_bets WHERE id = ? AND is_simulation = ?`,
      )
      .bind(activeBetId, modeValue(simulation))
      .first();
    if (!bet) return json({ error: "That bet is not open in this mode." }, 404);
    if (bet.kind !== "muggy") return json({ error: "Only muggy accas can be tracked." }, 400);

    const id = crypto.randomUUID();
    const result = await db
      .prepare(
        `INSERT OR IGNORE INTO smart_acca_slips (
           id, active_bet_id, is_simulation, event_name, bet_created_at, bookie, stake,
           combined_odds, acca_probability, reviewed, legs
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        activeBetId,
        modeValue(simulation),
        bet.event_name,
        bet.created_at,
        bet.bookie_a_name,
        Number(bet.bookie_a_stake),
        Number(bet.bookie_a_odds),
        accaProbability,
        body?.reviewed === true ? 1 : 0,
        JSON.stringify(legs),
      )
      .run();

    const recorded = Number(result?.meta?.changes ?? 0) > 0;
    return json({ id: recorded ? id : null, recorded }, recorded ? 201 : 200);
  } catch (error) {
    return dbError(error);
  }
}

export async function onRequestGet({ request, env }) {
  const db = getDb(env);
  if (!db) return json({ error: DB_UNAVAILABLE_MESSAGE }, 503);

  const url = new URL(request.url);
  const simulation = parseSimulation(url.searchParams.get("simulation"), true);
  const requested = Number(url.searchParams.get("days"));
  const days = Number.isInteger(requested) && requested > 0 ? Math.min(requested, MAX_DAYS) : DEFAULT_DAYS;

  try {
    const { results } = await db
      .prepare(
        `SELECT s.id, s.created_at, s.bookie, s.stake, s.combined_odds, s.acca_probability,
                s.reviewed, s.legs,
                EXISTS (SELECT 1 FROM active_bets a
                         WHERE a.id = s.active_bet_id AND a.is_simulation = s.is_simulation) AS open,
                (SELECT h.settlement_type FROM history h
                  WHERE h.is_simulation = s.is_simulation AND h.event_name = s.event_name
                    AND h.logged_at = s.bet_created_at
                  ORDER BY h.settled_at DESC LIMIT 1) AS result,
                (SELECT h.net_profit FROM history h
                  WHERE h.is_simulation = s.is_simulation AND h.event_name = s.event_name
                    AND h.logged_at = s.bet_created_at
                  ORDER BY h.settled_at DESC LIMIT 1) AS net_profit
           FROM smart_acca_slips s
          WHERE s.is_simulation = ?
            AND s.created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)
          ORDER BY s.created_at DESC
          LIMIT 500`,
      )
      .bind(modeValue(simulation), `-${days} days`)
      .all();

    const slips = (results ?? []).map((row) => {
      let legs = [];
      try {
        legs = JSON.parse(row.legs);
      } catch {
        legs = [];
      }
      return {
        id: row.id,
        createdAt: row.created_at,
        bookie: row.bookie,
        stake: Number(row.stake),
        combinedOdds: Number(row.combined_odds),
        accaProbability: row.acca_probability === null ? null : Number(row.acca_probability),
        reviewed: Number(row.reviewed) === 1,
        // Open until History has a row; a missing row with no open bet means it was deleted.
        result: row.result ?? (Number(row.open) === 1 ? "open" : "unknown"),
        netProfit: row.net_profit === null ? null : Number(row.net_profit),
        legs,
      };
    });

    return json({ simulation, days, summary: summarize(slips), slips: slips.slice(0, 20) });
  } catch (error) {
    return dbError(error);
  }
}

/**
 * Won/lost slips are compared with what the prices predicted (the sum of their chances). Cash-outs
 * and voids count toward the money result but not the hit rate; cancelled slips count for nothing.
 */
export function summarize(slips) {
  const decided = slips.filter((slip) => slip.result === "win" || slip.result === "loss");
  const counted = slips.filter((slip) => ["win", "loss", "cashout", "void"].includes(slip.result));
  const wins = decided.filter((slip) => slip.result === "win").length;
  const priced = decided.filter((slip) => slip.accaProbability !== null);
  const expectedWins = priced.reduce((total, slip) => total + slip.accaProbability, 0);

  return {
    slips: slips.length,
    open: slips.filter((slip) => slip.result === "open").length,
    decided: decided.length,
    wins,
    losses: decided.length - wins,
    hitRate: decided.length ? Number(((wins / decided.length) * 100).toFixed(1)) : null,
    expectedWins: priced.length ? Number(expectedWins.toFixed(2)) : null,
    expectedHitRate: priced.length
      ? Number(((expectedWins / priced.length) * 100).toFixed(1))
      : null,
    staked: round2(counted.reduce((total, slip) => total + slip.stake, 0)),
    netProfit: round2(counted.reduce((total, slip) => total + (slip.netProfit ?? 0), 0)),
  };
}
