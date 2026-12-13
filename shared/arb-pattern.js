// How each bookie account looks to the bookie's traders: what share of your recent bets there were
// arbs, and on how many days you arbed there without also placing a mug bet. Accounts that only
// ever take arbs get restricted; the mug-bet rule is one mug bet per bookie on each day you arb.

/** The look-back window: recent behaviour is what a trader reviews. */
export const PATTERN_DAYS = 30;
/**
 * Above this share of arbs, warn. The mug rule itself gives roughly 70-85% on busy days
 * (2-5 arbs and one mug bet), so the line sits above that.
 */
export const ARB_SHARE_WARN = 80;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Every bet leg placed in the window, one row per leg that put money down at a bookie: an arb
 * counts at both bookies, a mug bet only on its staked leg, a free bet and its hedge at theirs.
 * Settled bets come from History (placed time = `logged_at`), open ones from Active Bets.
 * Cancelled bets were never really placed, so they are left out.
 */
export async function loadBetLegs(db, mode, now = Date.now()) {
  const since = new Date(now - PATTERN_DAYS * DAY_MS).toISOString();
  const legs = (table, placed, extra) => `
    SELECT bookie_a_name AS bookie, COALESCE(kind, 'arb') AS kind, ${placed} AS placed
      FROM ${table}
     WHERE is_simulation = ? AND ${placed} >= ? AND COALESCE(bookie_a_stake, 0) > 0 ${extra}
    UNION ALL
    SELECT bookie_b_name AS bookie, COALESCE(kind, 'arb') AS kind, ${placed} AS placed
      FROM ${table}
     WHERE is_simulation = ? AND ${placed} >= ? AND COALESCE(bookie_b_stake, 0) > 0 ${extra}`;
  const historyPlaced = "COALESCE(logged_at, settled_at)";
  const cancelled = "AND COALESCE(settlement_type, '') <> 'cancelled'";

  const { results = [] } = await db
    .prepare(`${legs("history", historyPlaced, cancelled)} UNION ALL ${legs("active_bets", "created_at", "")}`)
    .bind(mode, since, mode, since, mode, since, mode, since)
    .all();
  return results;
}

/**
 * Per bookie, over the rows from `loadBetLegs`:
 *   arbBets / mugBets / freeBets   legs placed there in the window
 *   arbShare                       arbs as a % of all of them (null with no bets)
 *   uncoveredDays                  days (UTC, Ghana time) with an arb there but no mug bet there
 *   lastMugAt                      when the last mug bet there was placed, or null
 *   warn                           true when arbShare > ARB_SHARE_WARN or any day is uncovered
 */
export function arbPatterns(rows) {
  const byBookie = new Map();
  for (const row of rows) {
    const bookie = String(row?.bookie ?? "").trim();
    const placed = String(row?.placed ?? "");
    if (!bookie || !placed) continue;
    if (!byBookie.has(bookie)) {
      byBookie.set(bookie, { arbBets: 0, mugBets: 0, freeBets: 0, arbDays: new Set(), mugDays: new Set(), lastMugAt: null });
    }
    const entry = byBookie.get(bookie);
    const day = placed.slice(0, 10);
    if (row.kind === "muggy") {
      entry.mugBets += 1;
      entry.mugDays.add(day);
      if (!entry.lastMugAt || placed > entry.lastMugAt) entry.lastMugAt = placed;
    } else if (row.kind === "free") {
      entry.freeBets += 1;
    } else {
      entry.arbBets += 1;
      entry.arbDays.add(day);
    }
  }

  const patterns = new Map();
  for (const [bookie, entry] of byBookie) {
    const total = entry.arbBets + entry.mugBets + entry.freeBets;
    const arbShare = total > 0 ? Math.round((entry.arbBets / total) * 100) : null;
    const uncoveredDays = [...entry.arbDays].filter((day) => !entry.mugDays.has(day)).length;
    patterns.set(bookie, {
      arbBets: entry.arbBets,
      mugBets: entry.mugBets,
      freeBets: entry.freeBets,
      arbShare,
      uncoveredDays,
      lastMugAt: entry.lastMugAt,
      warn: (arbShare !== null && arbShare > ARB_SHARE_WARN) || uncoveredDays > 0,
    });
  }
  return patterns;
}

export const EMPTY_PATTERN = Object.freeze({
  arbBets: 0,
  mugBets: 0,
  freeBets: 0,
  arbShare: null,
  uncoveredDays: 0,
  lastMugAt: null,
  warn: false,
});
