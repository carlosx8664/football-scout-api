/**
 * GET /api/smart-acca/past?stake=15&days=30
 *
 * SmartACCA "Past picks": each morning's top legs (saved by the `smart-acca-daily` Worker) with
 * their results, what a double, treble and 4-fold of them would have done at `stake` GHS, running
 * totals, and the honesty table (how often legs rated in each band really won).
 *
 * Opening it also grades a few finished legs, so results show up even between daily runs. These
 * are predictions, not bets: nothing here reads or writes wallets, bets or History.
 */

import { calibrationBands, summarizePast } from "../../../shared/smart-acca-grade.js";
import { gradePending, loadLegs } from "../../../shared/smart-acca-legs.js";
import { DB_UNAVAILABLE_MESSAGE, getDb, json } from "../../../shared/wallets.js";

const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;
const DEFAULT_STAKE = 15;
/** SportyBet lookups per panel open: well inside the free plan's 50 outbound requests. */
const GRADE_EVENTS_ON_OPEN = 15;
const DAY_MS = 24 * 60 * 60 * 1000;

const percent = (value) => Math.round(Number(value) * 100);

export async function onRequestGet({ request, env }) {
  const db = getDb(env);
  if (!db) return json({ error: DB_UNAVAILABLE_MESSAGE }, 503);

  const url = new URL(request.url);
  const days = Math.min(MAX_DAYS, Math.max(1, Math.floor(Number(url.searchParams.get("days")) || DEFAULT_DAYS)));
  const stakeParam = Number(url.searchParams.get("stake"));
  const stake = Number.isFinite(stakeParam) && stakeParam > 0 && stakeParam <= 100_000 ? stakeParam : DEFAULT_STAKE;
  const now = Date.now();
  const sinceDay = new Date(now - (days - 1) * DAY_MS).toISOString().slice(0, 10);

  let grading = null;
  try {
    grading = await gradePending(db, { now, maxEvents: GRADE_EVENTS_ON_OPEN });
  } catch (error) {
    // A grading hiccup should not hide the results already stored.
    console.log("smart-acca past: grading failed", error instanceof Error ? error.message : String(error));
  }

  let rows;
  try {
    rows = await loadLegs(db, sinceDay);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such table/i.test(message)) {
      return json({ error: "Past picks need database migration 0020 applied." }, 503);
    }
    return json({ error: "Could not read past picks." }, 500);
  }

  const past = summarizePast(rows, stake);
  return json({
    days,
    stake,
    since: sinceDay,
    graded: grading?.graded ?? 0,
    totals: past.totals,
    cards: past.days.map((card) => ({
      day: card.day,
      slips: card.slips,
      picks: card.picks.map((leg) => ({
        rank: leg.pick_rank,
        home: leg.home,
        away: leg.away,
        league: leg.league,
        label: leg.label,
        probability: percent(leg.probability),
        odds: leg.odds,
        kickoffAt: leg.kickoff_at,
        result: leg.result,
        score: leg.score,
      })),
    })),
    bands: calibrationBands(rows),
    legsTracked: rows.length,
  });
}
