/**
 * GET /api/history/monthly?simulation=1&months=6
 *
 * The monthly mug-tax scoreboard: per calendar month (UTC, which is Ghana time), what arbs and
 * free bets made, what mug bets cost, and what was left. Read-only.
 *
 * Months use History's own day rule (`shared/history-day.js`: arbs by match day, mug and free
 * bets by the day they were placed), so a month's totals always equal History's "This Month".
 * Cancelled rows count as nothing. Open mug bets are reported for the current month only, since
 * they can still move its number.
 */

import { MATCH_DAY } from "../../../shared/history-day.js";
import {
  DB_UNAVAILABLE_MESSAGE,
  dbError,
  getDb,
  json,
  modeValue,
  parseSimulation,
  round2,
} from "../../../shared/wallets.js";

const DEFAULT_MONTHS = 6;
const MAX_MONTHS = 24;

/** History `kind` -> scoreboard column. Unknown kinds are arbs, as History treats them. */
const BUCKET = `CASE
  WHEN kind = 'muggy' THEN 'mug'
  WHEN kind = 'free' OR is_free_bet = 1 THEN 'free'
  ELSE 'arb'
END`;
const LIVE = "settlement_type != 'cancelled'";

/** "2026-12" for the month `offset` months before `now` (UTC). */
export function monthKey(now, offset = 0) {
  const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1));
  return date.toISOString().slice(0, 7);
}

const emptyColumn = () => ({ bets: 0, won: 0, lost: 0, staked: 0, profit: 0 });

/**
 * Rows from the grouped query -> one entry per month, newest first, every month present even
 * when nothing settled in it.
 */
export function buildMonths(rows, now, months) {
  const byMonth = new Map();
  for (let offset = 0; offset < months; offset += 1) {
    byMonth.set(monthKey(now, offset), { arb: emptyColumn(), free: emptyColumn(), mug: emptyColumn() });
  }
  for (const row of rows) {
    const month = byMonth.get(row.month);
    if (!month || !month[row.bucket]) continue;
    month[row.bucket] = {
      bets: Number(row.bets) || 0,
      won: Number(row.won) || 0,
      lost: Number(row.lost) || 0,
      staked: round2(Number(row.staked) || 0),
      profit: round2(Number(row.profit) || 0),
    };
  }

  return [...byMonth.entries()].map(([month, columns], index) => {
    const mugCost = round2(Math.max(0, -columns.mug.profit));
    return {
      month,
      current: index === 0,
      arb: columns.arb,
      free: columns.free,
      mug: columns.mug,
      left: round2(columns.arb.profit + columns.free.profit + columns.mug.profit),
      // Mug cover, as Bookie Health defines it: mug cost as a share of arb profit (keep under 35%).
      // Null when there is no arb profit to measure against.
      mugCover: columns.arb.profit > 0 ? Math.round((mugCost / columns.arb.profit) * 100) : null,
    };
  });
}

export async function onRequestGet({ request, env }) {
  const db = getDb(env);
  if (!db) return json({ error: DB_UNAVAILABLE_MESSAGE }, 503);

  const url = new URL(request.url);
  const simulation = parseSimulation(url.searchParams.get("simulation"));
  const mode = modeValue(simulation);
  const months = Math.min(
    MAX_MONTHS,
    Math.max(1, Math.floor(Number(url.searchParams.get("months")) || DEFAULT_MONTHS)),
  );
  const now = new Date();
  const since = `${monthKey(now, months - 1)}-01`;

  try {
    const [grouped, open] = await Promise.all([
      db
        .prepare(
          `SELECT strftime('%Y-%m', ${MATCH_DAY}) AS month,
                  ${BUCKET} AS bucket,
                  SUM(CASE WHEN ${LIVE} THEN 1 ELSE 0 END) AS bets,
                  SUM(CASE WHEN ${LIVE} AND net_profit > 0 THEN 1 ELSE 0 END) AS won,
                  SUM(CASE WHEN ${LIVE} AND net_profit < 0 THEN 1 ELSE 0 END) AS lost,
                  COALESCE(SUM(CASE WHEN ${LIVE}
                    THEN COALESCE(total_stake, COALESCE(bookie_a_stake, 0) + COALESCE(bookie_b_stake, 0))
                    ELSE 0 END), 0) AS staked,
                  COALESCE(SUM(CASE WHEN ${LIVE} THEN net_profit ELSE 0 END), 0) AS profit
             FROM history
            WHERE is_simulation = ? AND ${MATCH_DAY} >= date(?)
            GROUP BY month, bucket`,
        )
        .bind(mode, since)
        .all(),
      db
        .prepare(
          `SELECT COUNT(*) AS bets,
                  COALESCE(SUM(COALESCE(bookie_a_stake, 0) + COALESCE(bookie_b_stake, 0)), 0) AS staked
             FROM active_bets
            WHERE is_simulation = ? AND kind = 'muggy'`,
        )
        .bind(mode)
        .first(),
    ]);

    return json({
      simulation,
      months: buildMonths(grouped.results ?? [], now, months),
      openMugBets: {
        bets: Number(open?.bets ?? 0),
        staked: round2(Number(open?.staked ?? 0)),
      },
    });
  } catch (error) {
    return dbError(error);
  }
}
