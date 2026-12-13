// One-click arb settling: grades each leg of an open arb from the final score, or from a count the
// user reads off the bookie (bookings, corners, shots), and turns the two results into the normal
// settle request. Shared by GET /api/arb-results (tests) and the dashboard's Active Bets.
//
// Leg labels are the arb finder's own (`labelOf` in scripts/find-arbs.js): "Home Win",
// "Draw or Away (X2)", "Home (DNB)", "BTTS Yes", "Over 2.5 Goals", "Under 4.5 Bookings",
// "Home Team Over 1.5 Goals", "1st Half Over 4.5 Shots", ...

const OVER_UNDER =
  /^(?:(1st|2nd) Half )?(?:(Home|Away) Team )?(Over|Under) (\d+(?:\.\d+)?) (Goals|Bookings|Corners|Cards|Tackles|Throw-Ins|Shots on Target|Shots)$/i;

const STAT_NAMES = {
  goals: "goals",
  bookings: "bookings",
  cards: "cards",
  corners: "corners",
  tackles: "tackles",
  "throw-ins": "throw-ins",
  shots: "shots",
  "shots on target": "shots on target",
};

/**
 * What a leg label bets on, or null when it cannot be graded here (Asian handicap, whose stored
 * line is ambiguous, and anything unrecognised).
 *
 * @returns {null | { kind: "result", wins: string[], voidOn?: string }
 *                 | { kind: "btts", yes: boolean }
 *                 | { kind: "total", stat: string, over: boolean, line: number,
 *                     period: "match" | "1st" | "2nd", team: "home" | "away" | null }}
 */
export function parseArbSelection(label) {
  const text = String(label ?? "").trim().replace(/\s+/g, " ");
  const lower = text.toLowerCase();
  const results = {
    "home win": ["H"],
    draw: ["D"],
    "away win": ["A"],
    "home or draw (1x)": ["H", "D"],
    "home or away (12)": ["H", "A"],
    "draw or away (x2)": ["D", "A"],
  };
  if (results[lower]) return { kind: "result", wins: results[lower] };
  if (lower === "home (dnb)") return { kind: "result", wins: ["H"], voidOn: "D" };
  if (lower === "away (dnb)") return { kind: "result", wins: ["A"], voidOn: "D" };
  if (lower === "btts yes") return { kind: "btts", yes: true };
  if (lower === "btts no") return { kind: "btts", yes: false };

  const match = OVER_UNDER.exec(text);
  if (!match) return null;
  const [, half, team, side, line, stat] = match;
  const value = Number(line);
  // Quarter lines split the stake; whole lines can push. Both are left to the manual form.
  if (!Number.isFinite(value) || Math.abs((value % 1) - 0.5) > 1e-9) return null;
  return {
    kind: "total",
    stat: STAT_NAMES[stat.toLowerCase()],
    over: side.toLowerCase() === "over",
    line: value,
    period: half ? half.toLowerCase() : "match",
    team: team ? team.toLowerCase() : null,
  };
}

/** The count a stat leg needs, as a question for the user ("Total bookings"). Null for goals. */
export function statQuestion(spec) {
  if (spec?.kind !== "total" || spec.stat === "goals" || !spec.stat) return null;
  const who = spec.team ? `${spec.team === "home" ? "Home" : "Away"} team ` : "Total ";
  const when = spec.period === "match" ? "" : ` (${spec.period} half)`;
  return `${who}${spec.stat}${when}`;
}

/**
 * Won, lost or void for one leg.
 *
 * @param spec from parseArbSelection
 * @param {{ home: number, away: number, h1Home?: number | null, h1Away?: number | null }} score
 *   the 90-minute score and, when known, the half-time score
 * @param {number | null} [count] the stat the user read off the bookie, for non-goal totals
 * @returns {"won" | "lost" | "void" | null} null when it needs a count or a half-time score
 */
export function gradeArbLeg(spec, score, count = null) {
  if (!spec || !score) return null;
  const { home, away } = score;
  const result = home > away ? "H" : home < away ? "A" : "D";

  if (spec.kind === "result") {
    if (spec.voidOn === result) return "void";
    return spec.wins.includes(result) ? "won" : "lost";
  }
  if (spec.kind === "btts") return (home > 0 && away > 0) === spec.yes ? "won" : "lost";
  if (spec.kind !== "total") return null;

  let total;
  if (spec.stat === "goals") {
    const h1 = { home: score.h1Home, away: score.h1Away };
    const known = Number.isFinite(h1.home) && Number.isFinite(h1.away);
    const part =
      spec.period === "match"
        ? { home, away }
        : !known
          ? null
          : spec.period === "1st"
            ? h1
            : { home: home - h1.home, away: away - h1.away };
    if (!part) return null;
    total = spec.team ? part[spec.team] : part.home + part.away;
  } else {
    if (count === null || count === undefined || count === "" || !Number.isFinite(Number(count))) return null;
    total = Number(count);
  }
  return (total > spec.line) === spec.over ? "won" : "lost";
}

const round2 = (value) => Math.round(value * 100) / 100;

/**
 * The settle request two graded legs imply, with a one-line summary for the confirm dialog.
 * Null `request` means the case needs the manual form (both legs won, or a leg not graded).
 *
 * @param {{ legA: {name: string, odds: number, stake: number}, legB: {name: string, odds: number, stake: number} }} bet
 * @param {"won" | "lost" | "void" | null} a
 * @param {"won" | "lost" | "void" | null} b
 * @param {boolean} simulation
 */
export function arbSettlement(bet, a, b, simulation) {
  const pays = (leg) => round2(leg.stake * leg.odds);
  if (!a || !b) return { request: null, summary: null };

  if (a === "won" && b === "lost") {
    return {
      request: { simulation, outcome: "win", winner: "a" },
      summary: `${bet.legA.name} leg won · pays ${pays(bet.legA).toFixed(2)}`,
    };
  }
  if (b === "won" && a === "lost") {
    return {
      request: { simulation, outcome: "win", winner: "b" },
      summary: `${bet.legB.name} leg won · pays ${pays(bet.legB).toFixed(2)}`,
    };
  }
  if (a === "void" && b === "void") {
    return {
      request: { simulation, outcome: "void", voided: "both" },
      summary: "Both legs void · both stakes back",
    };
  }
  if (a === "void" || b === "void") {
    const voided = a === "void" ? "a" : "b";
    const live = voided === "a" ? bet.legB : bet.legA;
    const back = voided === "a" ? bet.legA : bet.legB;
    const liveResult = voided === "a" ? b : a;
    return {
      request: { simulation, outcome: "void", voided, remaining: liveResult === "won" ? "won" : "lost" },
      summary:
        `${back.name} leg void (${back.stake.toFixed(2)} back) · ${live.name} leg ` +
        (liveResult === "won" ? `won · pays ${pays(live).toFixed(2)}` : "lost"),
    };
  }
  if (a === "lost" && b === "lost") {
    return { request: { simulation, outcome: "loss" }, summary: "Both legs lost" };
  }
  // Both legs won (e.g. 1X and X2 on a draw): the settle form records one winning leg only.
  return { request: null, summary: "Both legs won · settle by hand" };
}
