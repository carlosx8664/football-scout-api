// Results for SmartACCA slips and weekend fan bets still open in Active Bets, graded from SportyBet's final scores
// (the same grading as Past picks). Read-only: the user settles with the normal Settle action,
// so the ledger code is untouched.

import { toSportyBetSelections } from "./betslip-match.js";
import { GRADE_AFTER_MS, gradeLeg } from "./smart-acca-grade.js";
import { fetchSportyBetEvent } from "./sportybet-prices.js";

const round2 = (value) => Math.round(value * 100) / 100;
const ID = /^[\w:.-]{1,64}$/;

/**
 * The SportyBet booking a saved leg was placed on. Slips saved since this change carry it; older
 * ones are rebuilt from the leg's market and selection with the Bet Builder's own mapping.
 */
export function legBooking(leg) {
  const saved = leg?.booking;
  if (saved && ID.test(String(saved.marketId ?? "")) && ID.test(String(saved.outcomeId ?? ""))) {
    return {
      marketId: String(saved.marketId),
      outcomeId: String(saved.outcomeId),
      specifier: String(saved.specifier ?? ""),
    };
  }
  const eventId = String(leg?.eventId ?? "");
  if (!ID.test(eventId)) return null;
  const { bookings } = toSportyBetSelections([
    {
      leg: { home: leg.home, away: leg.away, market: leg.market, selection: leg.selection },
      match: { sr_id: eventId, teams: { home: { name: leg.home }, away: { name: leg.away } } },
    },
  ]);
  const booking = bookings[0];
  return booking
    ? { marketId: booking.marketId, outcomeId: booking.outcomeId, specifier: booking.specifier }
    : null;
}

/**
 * One slip's verdict from its graded legs.
 *
 *   lost     a leg lost: the slip is lost even if other matches are still to play
 *   won      every leg won or was void; a void leg pays at 1.00, as the bookies settle it
 *   void     every leg void: the stake comes back
 *   pending  a leg still to play
 *   unknown  a leg the score cannot settle (corners, bookings) or no booking: settle by hand
 *
 * @param {Array<{ result: string | null, odds: number }>} legs
 * @param {number} stake
 * @param {number} combinedOdds the odds the slip was logged at
 */
export function slipVerdict(legs, stake, combinedOdds) {
  if (legs.some((leg) => leg.result === "lost")) return { verdict: "lost", payout: 0 };
  if (legs.some((leg) => leg.result === null)) return { verdict: "pending", payout: null };
  if (legs.some((leg) => leg.result === "ungraded" || leg.result === "unknown")) {
    return { verdict: "unknown", payout: null };
  }
  if (legs.every((leg) => leg.result === "void")) return { verdict: "void", payout: round2(stake) };

  // The logged combined odds may be BetBoro's own figure, so voids are taken out of it rather than
  // multiplying the legs back up.
  const voidFactor = legs
    .filter((leg) => leg.result === "void")
    .reduce((product, leg) => product * (Number(leg.odds) > 1 ? 1 / Number(leg.odds) : 1), 1);
  return { verdict: "won", payout: round2(stake * combinedOdds * voidFactor) };
}

const FAN_PREFIX = "Fan bet - ";

/**
 * A weekend fan bet's single leg, rebuilt from its Active Bets row: the extension logs it as
 * "Fan bet - Home vs Away" with "Team to win" on 1X2, so the side comes from the selection.
 */
export function fanLeg(row) {
  const name = String(row?.event_name ?? "");
  if (!name.startsWith(FAN_PREFIX)) return null;
  const [home = "", away = ""] = name.slice(FAN_PREFIX.length).split(" vs ");
  const selection = String(row?.selection ?? "");
  const eventId = String(row?.sr_event_id ?? "");
  const side = home && selection.startsWith(`${home} to win`)
    ? "1"
    : away && selection.startsWith(`${away} to win`)
      ? "3"
      : null;
  return {
    home,
    away,
    selection,
    odds: Number(row?.odds),
    kickoffAt: Number(row?.kickoff),
    eventId,
    booking: side && /^sr:match:\d+$/.test(eventId)
      ? { marketId: "1", outcomeId: side, specifier: "" }
      : null,
  };
}

/**
 * Every open SmartACCA slip in this mode with its legs' results and verdict. Looks up at most
 * `maxEvents` SportyBet events, and only for matches that should be over.
 */
export async function loadSlipResults(
  db,
  mode,
  { now = Date.now(), maxEvents = 20, fetchEvent = fetchSportyBetEvent } = {},
) {
  const { results: rows = [] } = await db
    .prepare(
      `SELECT s.active_bet_id, s.legs, a.bookie_a_name AS bookie, a.bookie_a_stake AS stake,
              a.bookie_a_odds AS odds
         FROM smart_acca_slips s
         JOIN active_bets a ON a.id = s.active_bet_id AND a.is_simulation = s.is_simulation
        WHERE s.is_simulation = ? AND a.kind = 'muggy'
        ORDER BY s.created_at`,
    )
    .bind(mode)
    .all();

  const { results: fanRows = [] } = await db
    .prepare(
      `SELECT id, event_name, bookie_a_name AS bookie, bookie_a_stake AS stake,
              bookie_a_odds AS odds, bookie_a_selection AS selection, sr_event_id, kickoff
         FROM active_bets
        WHERE is_simulation = ? AND kind = 'muggy' AND event_name LIKE 'Fan bet - %'
        ORDER BY created_at`,
    )
    .bind(mode)
    .all();

  const slips = rows.map((row) => {
    let legs = [];
    try {
      legs = JSON.parse(row.legs);
    } catch {
      legs = [];
    }
    return {
      activeBetId: row.active_bet_id,
      bookie: row.bookie,
      stake: Number(row.stake),
      odds: Number(row.odds),
      legs: (Array.isArray(legs) ? legs : []).map((leg) => ({
        home: String(leg?.home ?? ""),
        away: String(leg?.away ?? ""),
        selection: String(leg?.selection ?? ""),
        odds: Number(leg?.odds),
        kickoffAt: Number(leg?.kickoffAt),
        eventId: String(leg?.eventId ?? ""),
        booking: legBooking(leg),
      })),
    };
  });

  for (const row of fanRows) {
    const leg = fanLeg(row);
    if (!leg) continue;
    slips.push({
      activeBetId: row.id,
      bookie: row.bookie,
      stake: Number(row.stake),
      odds: Number(row.odds),
      fan: true,
      legs: [leg],
    });
  }

  // Only matches that should be over are looked up, oldest first, one request per event.
  const due = [];
  for (const slip of slips) {
    for (const leg of slip.legs) {
      if (!leg.booking || !Number.isFinite(leg.kickoffAt)) continue;
      if (leg.kickoffAt > now - GRADE_AFTER_MS || due.includes(leg.eventId)) continue;
      due.push(leg.eventId);
    }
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

  return slips.map((slip) => {
    const legs = slip.legs.map((leg) => {
      let result = null;
      let score = null;
      if (!leg.booking) result = "unknown";
      else if (events.has(leg.eventId)) {
        const graded = gradeLeg(leg.booking, events.get(leg.eventId), leg.kickoffAt, now);
        if (graded) ({ result, score } = graded);
      }
      return {
        home: leg.home,
        away: leg.away,
        selection: leg.selection,
        odds: leg.odds,
        result,
        score,
      };
    });
    return {
      activeBetId: slip.activeBetId,
      bookie: slip.bookie,
      stake: slip.stake,
      odds: slip.odds,
      fan: Boolean(slip.fan),
      ...slipVerdict(legs, slip.stake, slip.odds),
      legs,
    };
  });
}
