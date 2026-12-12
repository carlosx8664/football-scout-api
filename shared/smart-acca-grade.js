// SmartACCA "Past picks": grades each shortlisted leg from SportyBet's final score, and works out
// what the day's double, treble and 4-fold would have done. Pure functions, no network.

/** A leg whose match never produced a result in this long is voided rather than retried forever. */
export const VOID_AFTER_MS = 3 * 24 * 60 * 60 * 1000;
/** SportyBet takes a while to mark a match ended; earlier lookups would only waste requests. */
export const GRADE_AFTER_MS = 150 * 60 * 1000;

const FINISHED = /^(ended|aet|ap|after extra time|after penalties|full ?time|ft)$/i;
const CALLED_OFF = /cancel|abandon|walkover|interrupt/i;

function parseScore(value) {
  const hit = /^\s*(\d+)\s*[:-]\s*(\d+)\s*$/.exec(String(value ?? ""));
  return hit ? [Number(hit[1]), Number(hit[2])] : null;
}

/**
 * The 90-minute score SportyBet reports for a finished match, or a reason it has none yet.
 * Bets settle on 90 minutes, so a cup tie's extra time is left out by adding up only the two
 * halves in `gameScore` when they are there.
 *
 * @param {object | null} event `fetchSportyBetEvent` result
 * @returns {{ state: "final", home: number, away: number } | { state: "called-off" } | { state: "pending" }}
 */
export function finalScore(event) {
  if (!event) return { state: "pending" };
  const status = String(event.matchStatus ?? "").trim();
  if (CALLED_OFF.test(status)) return { state: "called-off" };
  if (!FINISHED.test(status) && Number(event.status) !== 4) return { state: "pending" };

  const halves = (Array.isArray(event.gameScore) ? event.gameScore : []).slice(0, 2).map(parseScore);
  if (halves.length === 2 && halves.every(Boolean)) {
    return {
      state: "final",
      home: halves[0][0] + halves[1][0],
      away: halves[0][1] + halves[1][1],
    };
  }
  const total = parseScore(event.setScore);
  return total ? { state: "final", home: total[0], away: total[1] } : { state: "pending" };
}

/**
 * Won, lost or void for one SportyBet booking, given the 90-minute score. Null for a market the
 * score cannot settle (corners, bookings), which is left out of every count.
 *
 * @param {{ marketId: string, outcomeId: string, specifier?: string }} booking
 * @param {{ home: number, away: number }} score
 * @returns {"won" | "lost" | "void" | null}
 */
export function gradeBooking(booking, score) {
  const { home, away } = score;
  const result = home > away ? "home" : home < away ? "away" : "draw";
  const outcome = String(booking.outcomeId);
  const verdict = (won) => (won ? "won" : "lost");

  switch (String(booking.marketId)) {
    case "1":
      return verdict({ 1: "home", 2: "draw", 3: "away" }[outcome] === result);
    case "10": {
      const covers = { 9: ["home", "draw"], 10: ["home", "away"], 11: ["draw", "away"] }[outcome];
      return covers ? verdict(covers.includes(result)) : null;
    }
    case "11":
      if (result === "draw") return "void";
      if (outcome === "4") return verdict(result === "home");
      if (outcome === "5") return verdict(result === "away");
      return null;
    case "18": {
      const line = Number(/total=([\d.]+)/.exec(String(booking.specifier ?? ""))?.[1]);
      if (!Number.isFinite(line)) return null;
      const goals = home + away;
      if (goals === line) return "void";
      if (outcome === "12") return verdict(goals > line);
      if (outcome === "13") return verdict(goals < line);
      return null;
    }
    case "29": {
      const both = home > 0 && away > 0;
      if (outcome === "74") return verdict(both);
      if (outcome === "76") return verdict(!both);
      return null;
    }
    default:
      return null;
  }
}

/**
 * What to store for a leg after looking its match up: a result, or null to try again later.
 *
 * @returns {{ result: "won" | "lost" | "void" | "ungraded", score: string | null } | null}
 */
export function gradeLeg(booking, event, kickoffAt, now) {
  const final = finalScore(event);
  if (final.state === "final") {
    const result = gradeBooking(booking, final);
    return { result: result ?? "ungraded", score: `${final.home}-${final.away}` };
  }
  if (final.state === "called-off") return { result: "void", score: null };
  if (now - Number(kickoffAt) > VOID_AFTER_MS) return { result: "void", score: null };
  return null;
}

const round2 = (value) => Math.round(value * 100) / 100;

/**
 * One "what if" slip from the day's top legs. Void legs drop out at odds 1.00, as a bookmaker
 * settles them; a slip with any leg still to play is pending.
 */
export function whatIfSlip(picks, size, stake) {
  if (picks.length < size) return null;
  const legs = picks.slice(0, size);
  const odds = round2(legs.reduce((product, leg) => product * Number(leg.odds), 1));
  const live = legs.filter((leg) => leg.result !== "void");
  const settledOdds = round2(live.reduce((product, leg) => product * Number(leg.odds), 1));

  let result = "won";
  if (live.some((leg) => leg.result === "lost")) result = "lost";
  else if (legs.some((leg) => !leg.result)) result = "pending";
  else if (live.length === 0) result = "void";

  const profit =
    result === "won" ? round2(stake * (settledOdds - 1)) : result === "lost" ? -stake : 0;
  return { size, odds, result, profit };
}

/**
 * The day cards for the panel, newest first, plus running totals per slip size.
 *
 * @param {Array<object>} rows `smart_acca_legs` rows
 * @param {number} stake GHS per slip
 */
export function summarizePast(rows, stake) {
  const byDay = new Map();
  for (const row of rows) {
    if (!byDay.has(row.day)) byDay.set(row.day, []);
    byDay.get(row.day).push(row);
  }

  const totals = Object.fromEntries(
    [2, 3, 4].map((size) => [size, { size, won: 0, lost: 0, pending: 0, profit: 0 }]),
  );
  const days = [...byDay.keys()]
    .sort()
    .reverse()
    .map((day) => {
      const picks = byDay
        .get(day)
        .filter((row) => row.pick_rank != null)
        .sort((a, b) => a.pick_rank - b.pick_rank);
      const slips = [2, 3, 4].map((size) => whatIfSlip(picks, size, stake)).filter(Boolean);
      for (const slip of slips) {
        const total = totals[slip.size];
        if (slip.result === "won") total.won += 1;
        else if (slip.result === "lost") total.lost += 1;
        else if (slip.result === "pending") total.pending += 1;
        total.profit = round2(total.profit + slip.profit);
      }
      return { day, picks, slips };
    });

  return { stake, days, totals: Object.values(totals) };
}

/** The honesty table: how often legs rated in each band really won. */
export const BANDS = [
  { label: "80%+", min: 0.8, max: 1.01 },
  { label: "70–80%", min: 0.7, max: 0.8 },
  { label: "60–70%", min: 0.6, max: 0.7 },
  { label: "55–60%", min: 0.55, max: 0.6 },
];

export function calibrationBands(rows) {
  return BANDS.map(({ label, min, max }) => {
    const graded = rows.filter(
      (row) =>
        (row.result === "won" || row.result === "lost") &&
        Number(row.probability) >= min &&
        Number(row.probability) < max,
    );
    const won = graded.filter((row) => row.result === "won").length;
    const predicted = graded.reduce((sum, row) => sum + Number(row.probability), 0);
    return {
      label,
      legs: graded.length,
      won,
      predicted: graded.length ? Math.round((predicted / graded.length) * 100) : null,
      actual: graded.length ? Math.round((won / graded.length) * 100) : null,
    };
  });
}
