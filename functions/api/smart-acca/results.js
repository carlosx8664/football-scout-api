/**
 * GET /api/smart-acca/results?simulation=0
 *
 * Results for SmartACCA slips still open in Active Bets, graded from SportyBet's final scores:
 * won (with the payout), lost (as soon as one leg loses), void, pending or unknown. Read-only:
 * Active Bets offers a one-click Settle that goes through the normal settle endpoint.
 */

import { loadSlipResults } from "../../../shared/smart-acca-settle.js";
import {
  DB_UNAVAILABLE_MESSAGE,
  dbError,
  getDb,
  json,
  modeValue,
  parseSimulation,
} from "../../../shared/wallets.js";

/** SportyBet lookups per request: inside the free plan's 50 outbound requests. */
const MAX_EVENTS = 20;

export async function onRequestGet({ request, env }) {
  const db = getDb(env);
  if (!db) return json({ error: DB_UNAVAILABLE_MESSAGE }, 503);

  const simulation = parseSimulation(new URL(request.url).searchParams.get("simulation"));
  try {
    const slips = await loadSlipResults(db, modeValue(simulation), { maxEvents: MAX_EVENTS });
    return json({ simulation, slips });
  } catch (error) {
    return dbError(error);
  }
}
