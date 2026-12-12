// SQL for the day a History row belongs to, shared by GET /api/history and the monthly
// scoreboard so their totals always agree.

/**
 * Which day a settled row belongs to. Arbs follow the match, so a late settlement stays on the
 * day the match was played. Mug bets (and free bets) are logged by hand with no fixture attached,
 * so they always follow the day they were placed (`logged_at`, then `settled_at` as a last resort).
 */
export const PLACED_TIME = "CAST(strftime('%s', COALESCE(logged_at, settled_at)) AS INTEGER) * 1000";
export const MATCH_TIME_MS = `CASE WHEN COALESCE(kind, 'arb') = 'arb'
  THEN COALESCE(NULLIF(kickoff, 0), ${PLACED_TIME})
  ELSE ${PLACED_TIME}
END`;
export const MATCH_DAY = `date((${MATCH_TIME_MS}) / 1000, 'unixepoch')`;
