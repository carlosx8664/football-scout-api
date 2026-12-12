// Mug-bet rule: on each day you place arbs, one mug bet on each bookie you arbed with, at 25% of
// that day's locked-in arb profit on that bookie. Even if every mug bet loses, the day keeps about
// half its arb profit (two bookies × 25%).
//
// "Locked-in" is known as soon as both legs are placed: the worst payout minus the total stake,
// which `active_bets.profit_percent` already records. Arbs that settled the same day use their
// real `history.net_profit`. A day is the day bets were *placed*; when they settle does not matter.

export const MUG_PROFIT_SHARE = 0.25;
export const MUG_MIN_STAKE = 5;
/** Below this, stakes step by 5 (5, 10, 15 …); from here up, by 10 (50, 60 …): how people bet. */
export const MUG_STEP_UP_AT = 50;

const round2 = (value) => Math.round(value * 100) / 100;

/**
 * The mug stake for one bookie, given that day's locked-in arb profit on it: 25%, rounded *down*
 * to 5 (or to 10 from GHS 50 up) so it never eats more than its share, and at least GHS 5.
 * Null when there is no arb profit, meaning no mug bet is needed.
 *
 * @param {number} profit
 * @returns {number | null}
 */
export function mugStakeForProfit(profit) {
  const value = Number(profit);
  if (!Number.isFinite(value) || value <= 0) return null;
  const raw = value * MUG_PROFIT_SHARE;
  const step = raw >= MUG_STEP_UP_AT ? 10 : 5;
  return Math.max(MUG_MIN_STAKE, Math.floor(raw / step) * step);
}

/** Locked-in profit of an open arb: total stake × the recorded worst-case margin. */
function openArbProfit(row) {
  const total = (Number(row.stake_a) || 0) + (Number(row.stake_b) || 0);
  return round2((total * (Number(row.profit_percent) || 0)) / 100);
}

/**
 * Today's plan per bookie for one mode: arbs placed in [start, end), their locked-in profit on
 * that bookie, mug bets already placed, and the suggested mug stake.
 *
 * @param {D1Database} db
 * @param {0 | 1} mode `is_simulation`
 * @param {string} start ISO timestamp, inclusive
 * @param {string} end ISO timestamp, exclusive
 */
export async function loadMugPlan(db, mode, start, end) {
  const inWindow = (column) => `datetime(${column}) >= datetime(?) AND datetime(${column}) < datetime(?)`;
  const [openArbs, settledArbs, openMugs, settledMugs] = await Promise.all([
    db
      .prepare(
        `SELECT bookie_a_name AS a, bookie_b_name AS b, bookie_a_stake AS stake_a,
                bookie_b_stake AS stake_b, profit_percent
           FROM active_bets
          WHERE is_simulation = ? AND kind = 'arb' AND ${inWindow("created_at")}`,
      )
      .bind(mode, start, end)
      .all(),
    db
      .prepare(
        `SELECT bookie_a_name AS a, bookie_b_name AS b, net_profit
           FROM history
          WHERE is_simulation = ? AND COALESCE(kind, 'arb') = 'arb'
            AND settlement_type <> 'cancelled' AND logged_at IS NOT NULL
            AND ${inWindow("logged_at")}`,
      )
      .bind(mode, start, end)
      .all(),
    db
      .prepare(
        `SELECT CASE WHEN COALESCE(bookie_a_stake, 0) > 0 THEN bookie_a_name ELSE bookie_b_name END AS bookie
           FROM active_bets
          WHERE is_simulation = ? AND kind = 'muggy' AND ${inWindow("created_at")}`,
      )
      .bind(mode, start, end)
      .all(),
    db
      .prepare(
        `SELECT CASE WHEN COALESCE(bookie_a_stake, 0) > 0 THEN bookie_a_name ELSE bookie_b_name END AS bookie
           FROM history
          WHERE is_simulation = ? AND kind = 'muggy' AND settlement_type <> 'cancelled'
            AND logged_at IS NOT NULL AND ${inWindow("logged_at")}`,
      )
      .bind(mode, start, end)
      .all(),
  ]);

  const byBookie = new Map();
  const entry = (name) => {
    const label = String(name ?? "").trim();
    if (!label) return null;
    const key = label.toLowerCase();
    if (!byBookie.has(key)) byBookie.set(key, { bookie: label, arbs: 0, arbProfit: 0, mugsToday: 0 });
    return byBookie.get(key);
  };
  const addArb = (row, profit) => {
    for (const name of new Set([row.a, row.b].map((value) => String(value ?? "").trim()))) {
      const bookie = entry(name);
      if (!bookie) continue;
      bookie.arbs += 1;
      bookie.arbProfit = round2(bookie.arbProfit + profit);
    }
  };

  for (const row of openArbs.results ?? []) addArb(row, openArbProfit(row));
  for (const row of settledArbs.results ?? []) addArb(row, round2(Number(row.net_profit) || 0));
  for (const row of [...(openMugs.results ?? []), ...(settledMugs.results ?? [])]) {
    const bookie = entry(row.bookie);
    if (bookie) bookie.mugsToday += 1;
  }

  return [...byBookie.values()]
    .map((bookie) => ({ ...bookie, stake: mugStakeForProfit(bookie.arbProfit) }))
    .sort((left, right) => right.arbProfit - left.arbProfit || left.bookie.localeCompare(right.bookie));
}
