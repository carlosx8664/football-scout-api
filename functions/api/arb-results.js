/**
 * GET /api/arb-results?simulation=0
 *
 * Final scores for open arbs whose match should be over, from SportyBet's event record (the same
 * lookup SmartACCA's results use): the 90-minute score and the half-time score. Read-only: the
 * dashboard grades each leg with `shared/arb-settle.js`, asks for a count on bookings/corners
 * markets, and settles through the normal settle endpoint only after the user confirms.
 */

import { finalScore, GRADE_AFTER_MS, VOID_AFTER_MS } from "../../shared/smart-acca-grade.js";
import { fetchSportyBetEvent } from "../../shared/sportybet-prices.js";
import {
  DB_UNAVAILABLE_MESSAGE,
  dbError,
  getDb,
  json,
  modeValue,
  parseSimulation,
} from "../../shared/wallets.js";

/** SportyBet lookups per request: inside the free plan's 50 outbound requests. */
const MAX_EVENTS = 20;
const EVENT_ID = /^sr:match:\d+$/;

function halfTime(event) {
  const hit = /^\s*(\d+)\s*[:-]\s*(\d+)\s*$/.exec(String(event?.gameScore?.[0] ?? ""));
  return hit ? { h1Home: Number(hit[1]), h1Away: Number(hit[2]) } : { h1Home: null, h1Away: null };
}

/**
 * @returns {Promise<Array<{ activeBetId: string, state: "final" | "called-off" | "pending" | "no-result",
 *   home?: number, away?: number, h1Home?: number | null, h1Away?: number | null }>>}
 */
export async function loadArbResults(
  db,
  mode,
  { now = Date.now(), maxEvents = MAX_EVENTS, fetchEvent = fetchSportyBetEvent } = {},
) {
  const { results: rows = [] } = await db
    .prepare(
      `SELECT id, sr_event_id, kickoff FROM active_bets
        WHERE is_simulation = ? AND kind = 'arb' AND sr_event_id IS NOT NULL
          AND kickoff IS NOT NULL AND kickoff <= ?
        ORDER BY kickoff`,
    )
    .bind(mode, now - GRADE_AFTER_MS)
    .all();

  const due = [];
  for (const row of rows) {
    const eventId = String(row.sr_event_id);
    if (EVENT_ID.test(eventId) && !due.includes(eventId)) due.push(eventId);
  }
  const events = new Map();
  const lookups = due.slice(0, Math.max(0, maxEvents));
  for (let index = 0; index < lookups.length; index += 5) {
    await Promise.all(
      lookups.slice(index, index + 5).map(async (eventId) => {
        events.set(eventId, await fetchEvent(eventId));
      }),
    );
  }

  return rows
    .filter((row) => events.has(String(row.sr_event_id)))
    .map((row) => {
      const event = events.get(String(row.sr_event_id));
      const final = finalScore(event);
      if (final.state === "final") {
        return { activeBetId: row.id, state: "final", home: final.home, away: final.away, ...halfTime(event) };
      }
      if (final.state === "called-off") return { activeBetId: row.id, state: "called-off" };
      // Still no result days after kickoff: shown, but left to the manual form.
      const stale = now - Number(row.kickoff) > VOID_AFTER_MS;
      return { activeBetId: row.id, state: stale ? "no-result" : "pending" };
    });
}

export async function onRequestGet({ request, env }) {
  const db = getDb(env);
  if (!db) return json({ error: DB_UNAVAILABLE_MESSAGE }, 503);

  const simulation = parseSimulation(new URL(request.url).searchParams.get("simulation"));
  try {
    const results = await loadArbResults(db, modeValue(simulation));
    return json({ simulation, results });
  } catch (error) {
    return dbError(error);
  }
}
