/**
 * GET /api/mug-bets/plan?simulation=0&from=<ISO>&to=<ISO>
 *
 * Today's mug-bet plan per bookie (see `shared/mug-plan.js`): arbs placed today and their
 * locked-in profit on that bookie, mug bets already placed today, and the suggested mug stake
 * (25% of that profit, rounded down to 5, or to 10 from GHS 50). Read-only.
 *
 * `from`/`to` are the caller's local midnight-to-midnight window; without them the UTC day is
 * used, which is Ghana time.
 */

import { MUG_MIN_STAKE, MUG_PROFIT_SHARE, loadMugPlan } from "../../../shared/mug-plan.js";
import {
  DB_UNAVAILABLE_MESSAGE,
  dbError,
  getDb,
  json,
  modeValue,
  parseSimulation,
} from "../../../shared/wallets.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A local day is never longer than this, even across a clock change. */
const MAX_WINDOW_MS = 26 * 60 * 60 * 1000;

function dayWindow(url) {
  const from = Date.parse(url.searchParams.get("from") ?? "");
  const to = Date.parse(url.searchParams.get("to") ?? "");
  if (Number.isFinite(from) && Number.isFinite(to) && to > from && to - from <= MAX_WINDOW_MS) {
    return { start: new Date(from).toISOString(), end: new Date(to).toISOString() };
  }
  const midnight = new Date();
  midnight.setUTCHours(0, 0, 0, 0);
  return {
    start: midnight.toISOString(),
    end: new Date(midnight.getTime() + DAY_MS).toISOString(),
  };
}

export async function onRequestGet({ request, env }) {
  const db = getDb(env);
  if (!db) return json({ error: DB_UNAVAILABLE_MESSAGE }, 503);

  const url = new URL(request.url);
  const simulation = parseSimulation(url.searchParams.get("simulation"));
  const { start, end } = dayWindow(url);

  try {
    const bookies = await loadMugPlan(db, modeValue(simulation), start, end);
    return json({
      simulation,
      from: start,
      to: end,
      sharePct: Math.round(MUG_PROFIT_SHARE * 100),
      minStake: MUG_MIN_STAKE,
      bookies,
    });
  } catch (error) {
    return dbError(error);
  }
}
