// SmartACCA "Past picks" storage (D1 table `smart_acca_legs`, migration 0020).
//
// The daily Worker (`workers/smart-acca-daily`) saves each morning's shortlist and grades legs
// whose match has finished; the panel's `/api/smart-acca/past` grades a few more on open and
// reads the results. Predictions only: nothing here touches wallets, bets or History.

import { GRADE_AFTER_MS, gradeLeg } from "./smart-acca-grade.js";
import { fetchSportyBetEvent } from "./sportybet-prices.js";

const MAX_TEXT = 120;
const text = (value) => (typeof value === "string" ? value.trim().slice(0, MAX_TEXT) : "");
const ID = /^[\w:.-]{1,64}$/;
const SPECIFIER = /^[\w=.|-]{0,64}$/;

/** One shortlist entry from SmartACCA's response, checked, or null if it cannot be stored. */
function readLeg(entry) {
  const booking = entry?.booking ?? {};
  const eventId = String(booking.eventId ?? "");
  const marketId = String(booking.marketId ?? "");
  const outcomeId = String(booking.outcomeId ?? "");
  const specifier = String(booking.specifier ?? "");
  const chance = Number(entry?.chance);
  const odds = Number(entry?.odds);
  const kickoffAt = Number(entry?.kickoffAt);
  const rank = Number(entry?.rank);
  const pickRank = entry?.pickRank == null ? null : Number(entry.pickRank);

  if (!ID.test(eventId) || !ID.test(marketId) || !ID.test(outcomeId) || !SPECIFIER.test(specifier)) return null;
  if (!(chance > 0 && chance < 1) || !(odds > 1 && odds < 1000)) return null;
  if (!Number.isFinite(kickoffAt) || !Number.isInteger(rank) || rank < 1) return null;
  if (pickRank !== null && !(Number.isInteger(pickRank) && pickRank >= 1 && pickRank <= 4)) return null;
  if (!text(entry?.home) || !text(entry?.away) || !text(entry?.label)) return null;

  return {
    eventId,
    marketId,
    outcomeId,
    specifier,
    home: text(entry.home),
    away: text(entry.away),
    league: text(entry?.league) || null,
    label: text(entry.label),
    chance: Number(chance.toFixed(4)),
    odds: Math.round(odds * 100) / 100,
    kickoffAt,
    rank,
    pickRank,
    keep: entry?.keep === true ? 1 : entry?.keep === false ? 0 : null,
    reason: text(entry?.reason) || null,
  };
}

/**
 * Saves a morning's shortlist. Running again the same day refreshes legs not yet graded, so a
 * retry after a failed run is safe.
 *
 * @returns {Promise<number>} legs stored
 */
export async function recordSnapshot(db, day, shortlist) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("A yyyy-mm-dd day is required.");
  const legs = (Array.isArray(shortlist) ? shortlist : []).map(readLeg).filter(Boolean);
  if (legs.length === 0) return 0;

  // A re-run may pick a different 4-fold: clear the day's old picks before writing the new ones.
  const statements = [
    db.prepare("UPDATE smart_acca_legs SET pick_rank = NULL WHERE day = ? AND result IS NULL").bind(day),
    ...legs.map((leg) =>
      db
        .prepare(
          `INSERT INTO smart_acca_legs
             (day, shortlist_rank, pick_rank, event_id, market_id, outcome_id, specifier,
              home, away, league, label, kickoff_at, probability, odds, groq_keep, groq_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (day, event_id, market_id, outcome_id, specifier) DO UPDATE SET
             shortlist_rank = excluded.shortlist_rank,
             pick_rank = excluded.pick_rank,
             probability = excluded.probability,
             odds = excluded.odds,
             groq_keep = excluded.groq_keep,
             groq_reason = excluded.groq_reason
           WHERE smart_acca_legs.result IS NULL`,
        )
        .bind(
          day,
          leg.rank,
          leg.pickRank,
          leg.eventId,
          leg.marketId,
          leg.outcomeId,
          leg.specifier,
          leg.home,
          leg.away,
          leg.league,
          leg.label,
          leg.kickoffAt,
          leg.chance,
          leg.odds,
          leg.keep,
          leg.reason,
        ),
    ),
  ];
  await db.batch(statements);
  return legs.length;
}

/**
 * Grades legs whose match should be over, looking up at most `maxEvents` SportyBet events (one
 * request each). Legs still unfinished stay pending for the next run.
 *
 * @returns {Promise<{ checked: number, graded: number, pending: number }>}
 */
export async function gradePending(db, { now = Date.now(), maxEvents = 20, fetchEvent = fetchSportyBetEvent } = {}) {
  const { results = [] } = await db
    .prepare(
      `SELECT id, event_id, market_id, outcome_id, specifier, kickoff_at
         FROM smart_acca_legs
        WHERE result IS NULL AND kickoff_at <= ?
        ORDER BY kickoff_at
        LIMIT 300`,
    )
    .bind(now - GRADE_AFTER_MS)
    .all();

  const byEvent = new Map();
  for (const row of results) {
    if (!byEvent.has(row.event_id)) byEvent.set(row.event_id, []);
    byEvent.get(row.event_id).push(row);
  }
  const events = [...byEvent.keys()].slice(0, Math.max(0, maxEvents));

  const lookups = new Map();
  const CONCURRENCY = 5;
  for (let index = 0; index < events.length; index += CONCURRENCY) {
    await Promise.all(
      events.slice(index, index + CONCURRENCY).map(async (eventId) => {
        lookups.set(eventId, await fetchEvent(eventId));
      }),
    );
  }

  const gradedAt = new Date(now).toISOString();
  const updates = [];
  let pending = 0;
  for (const eventId of events) {
    for (const row of byEvent.get(eventId)) {
      const booking = { marketId: row.market_id, outcomeId: row.outcome_id, specifier: row.specifier };
      const graded = gradeLeg(booking, lookups.get(eventId), row.kickoff_at, now);
      if (!graded) {
        pending += 1;
        continue;
      }
      updates.push(
        db
          .prepare(
            "UPDATE smart_acca_legs SET result = ?, score = ?, graded_at = ? WHERE id = ? AND result IS NULL",
          )
          .bind(graded.result, graded.score, gradedAt, row.id),
      );
    }
  }
  if (updates.length > 0) await db.batch(updates);
  return { checked: events.length, graded: updates.length, pending };
}

/** Every stored leg from `sinceDay` on, newest day first, strongest first. */
export async function loadLegs(db, sinceDay) {
  const { results = [] } = await db
    .prepare(
      `SELECT day, shortlist_rank, pick_rank, home, away, league, label, kickoff_at, probability,
              odds, groq_keep, groq_reason, result, score
         FROM smart_acca_legs
        WHERE day >= ?
        ORDER BY day DESC, shortlist_rank`,
    )
    .bind(sinceDay)
    .all();
  return results;
}
