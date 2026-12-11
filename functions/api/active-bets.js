import {
  DB_UNAVAILABLE_MESSAGE,
  changedRows,
  dbError,
  getDb,
  json,
  modeValue,
  parseSimulation,
  round2,
} from "../../shared/wallets.js";

/** Anything beyond this is almost certainly a typo, and liquidity is derived from stakes. */
const MAX_STAKE = 1_000_000;
/** Which form logged the row: a two-leg arb, a muggy acca or a free bet. */
const KINDS = new Set(["arb", "muggy", "free"]);
const SPORTS = new Set(["football", "horse-racing"]);
/** A local calendar day is at most 25h once a DST shift is accounted for. */
/** Set to true to require a muggy acca per bookie before an arb can be logged. */
const MUG_GATE_ENABLED = false;

const MAX_DAY_MS = 27 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * UTC instants bounding the punter's local calendar day. The client sends the UTC bounds of its
 * own midnight-to-midnight window, so the daily mug-bet gate resets when the user's date changes
 * rather than when UTC's does. Older clients send nothing and fall back to the UTC day.
 */
function localDayWindow(body) {
  const start = typeof body?.dayStart === "string" ? Date.parse(body.dayStart) : NaN;
  const end = typeof body?.dayEnd === "string" ? Date.parse(body.dayEnd) : NaN;
  if (Number.isFinite(start) && Number.isFinite(end) && end > start && end - start <= MAX_DAY_MS) {
    return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
  }
  const now = new Date();
  const utcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return {
    start: new Date(utcMidnight).toISOString(),
    end: new Date(utcMidnight + DAY_MS).toISOString(),
  };
}

function toActiveBet(row) {
  return {
    id: row.id,
    eventName: row.event_name,
    kind: row.kind ?? "arb",
    sport: row.sport ?? "football",
    /** A free bet's stake is never debited; only its hedge leg is real cash. */
    isFreeBet: Number(row.is_free_bet) === 1,
    legA: {
      name: row.bookie_a_name,
      selection: row.bookie_a_selection ?? null,
      odds: round2(Number(row.bookie_a_odds)),
      stake: round2(Number(row.bookie_a_stake)),
    },
    legB: {
      name: row.bookie_b_name,
      selection: row.bookie_b_selection ?? null,
      odds: round2(Number(row.bookie_b_odds)),
      stake: round2(Number(row.bookie_b_stake)),
    },
    profitPercent: round2(Number(row.profit_percent)),
    createdAt: row.created_at ?? null,
    /** Epoch ms from the arb feed; null for bets logged before kickoff was stored. */
    kickoff: Number(row.kickoff) > 0 ? Number(row.kickoff) : null,
    /** Sportradar fixture id; null for bets logged before it was stored. */
    srEventId: row.sr_event_id ?? null,
    isSimulation: row.is_simulation === 1,
  };
}

/** GET /api/active-bets?simulation=1 — every unsettled bet in the requested mode. */
export async function onRequestGet({ request, env }) {
  const db = getDb(env);
  if (!db) return json({ error: DB_UNAVAILABLE_MESSAGE }, 503);

  const simulation = parseSimulation(new URL(request.url).searchParams.get("simulation"));

  try {
    const { results } = await db
      .prepare(
        `SELECT id, event_name, kind, sport, is_free_bet,
                bookie_a_name, bookie_a_selection, bookie_a_odds, bookie_a_stake,
                bookie_b_name, bookie_b_selection, bookie_b_odds, bookie_b_stake,
                profit_percent, is_simulation, created_at, kickoff, sr_event_id
           FROM active_bets
          WHERE is_simulation = ?
          ORDER BY created_at DESC`,
      )
      .bind(modeValue(simulation))
      .all();

    return json({ simulation, activeBets: (results ?? []).map(toActiveBet) });
  } catch (error) {
    return dbError(error);
  }
}

/**
 * POST /api/active-bets
 *
 * Logs one bet into `active_bets` and immediately debits the real stakes from the matching bookie
 * wallets — the money has left the account, so balances always show real cash on hand.
 *
 * `kind` picks the form: `arb` (two funded legs), `muggy` (a muggy acca plus an optional hedge)
 * or `free` (leg A is a free stake, so only the hedge on leg B is debited). The client sends the
 * (possibly hand-rounded) stakes; `profit_percent` is recomputed here for arbs and left at 0 for
 * mug bets, whose outcome is not a margin. `is_simulation` follows the current UI mode. The debits
 * and the insert run as one D1 batch, so a bet can never exist without its stakes being taken.
 */
export async function onRequestPost({ request, env }) {
  const db = getDb(env);
  if (!db) return json({ error: DB_UNAVAILABLE_MESSAGE }, 503);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Expected a JSON body." }, 400);
  }

  const kind = typeof body?.kind === "string" ? body.kind : "arb";
  if (!KINDS.has(kind)) {
    return json({ error: '`kind` must be "arb", "muggy" or "free".' }, 400);
  }

  // Only mug bets carry a sport in the UI; anything unknown (or missing) is football.
  const sport = SPORTS.has(body?.sport) ? body.sport : "football";

  const eventName = typeof body?.eventName === "string" ? body.eventName.trim() : "";
  if (!eventName || eventName.length > 200) {
    return json({ error: "`eventName` is required (max 200 characters)." }, 400);
  }

  const rawLegs = Array.isArray(body?.legs) ? body.legs : [];
  if (rawLegs.length !== 2) {
    return json({ error: "A bet needs exactly two legs." }, 400);
  }

  const legs = [];
  for (const raw of rawLegs) {
    const name = typeof raw?.name === "string" ? raw.name.trim() : "";
    const selection = typeof raw?.selection === "string" ? raw.selection.trim() : "";
    const odds = Number(raw?.odds);
    const stake = Number(raw?.stake);

    if (!name) return json({ error: "Every leg needs a bookmaker name." }, 400);
    if (selection.length > 200) {
      return json({ error: `${name}: selection must be at most 200 characters.` }, 400);
    }
    if (!Number.isFinite(odds) || odds <= 1) {
      return json({ error: `${name}: odds must be greater than 1.` }, 400);
    }
    // Mug bets may leave the unused leg empty, so only arbs require a funded stake.
    const minStake = kind === "arb" ? 0 : -1;
    if (!Number.isFinite(stake) || stake < 0 || stake > MAX_STAKE || (kind === "arb" && stake <= minStake)) {
      return json({ error: `${name}: stake must be between 0 and ${MAX_STAKE}.` }, 400);
    }

    legs.push({ name, selection: selection || null, odds: round2(odds), stake: round2(stake) });
  }

  const [legA, legB] = legs;
  const total = round2(legA.stake + legB.stake);
  if (total <= 0) {
    return json({ error: "At least one leg needs a stake." }, 400);
  }

  const worstPayout = Math.min(legA.stake * legA.odds, legB.stake * legB.odds);
  const profitPercent =
    kind === "arb" && total > 0 ? round2(((worstPayout - total) / total) * 100) : 0;
  const simulation = parseSimulation(body?.simulation);
  const id = crypto.randomUUID();
  /** Only a free-bet form sets this; its stake is fictitious, so it is never debited. */
  const freeBet = kind === "free";
  // Kickoff comes from the arb feed so the card can show when the match starts.
  const kickoff = Number(body?.kickoff);
  const kickoffValue = Number.isFinite(kickoff) && kickoff > 0 ? Math.round(kickoff) : null;
  // Sportradar id from the arb feed: only a well-formed id can be matched against live scores.
  const rawEventId = typeof body?.srEventId === "string" ? body.srEventId.trim() : "";
  const srEventId = /^sr:match:\d+$/.test(rawEventId) ? rawEventId : null;

  try {
    // One position per match: a second bet on a match already in the ledger is blocked outright,
    // even on a different market, until the existing one is settled or cancelled.
    if (kind === "arb") {
      const duplicate = await db
        .prepare(
          `SELECT id FROM active_bets
            WHERE is_simulation = ?
              AND (sr_event_id = ? OR lower(trim(event_name)) = lower(trim(?)))
            LIMIT 1`,
        )
        .bind(modeValue(simulation), srEventId, eventName)
        .first();
      if (duplicate) {
        return json(
          {
            error:
              "You already have an active bet on this match. Settle or remove the existing bet " +
              "before adding a new one.",
          },
          409,
        );
      }
    }

    // Camouflage rule: a bookie only needs a muggy acca while it has nothing else running on it.
    // Any bet still open on that bookie — an arb for a future match included — already keeps the
    // account active, so it bypasses the daily mug-bet gate. Only a bookie with no open position
    // and no mug bet logged today is asked for one.
    if (kind === "arb" && MUG_GATE_ENABLED) {
      const { start, end } = localDayWindow(body);
      const mode = modeValue(simulation);
      const mugged = new Set();

      // Any open position on the bookie, whatever its match date or kind.
      const open = await db
        .prepare(
          `SELECT DISTINCT lower(name) AS bookie FROM (
              SELECT bookie_a_name AS name FROM active_bets WHERE is_simulation = ?
              UNION
              SELECT bookie_b_name AS name FROM active_bets WHERE is_simulation = ?
            )`,
        )
        .bind(mode, mode)
        .all();
      for (const row of open.results ?? []) mugged.add(String(row.bookie));

      // Settling a mug bet early must not re-block the day, so today's settled mug bets count
      // too — but keyed on the day they were *logged* (`logged_at`), never the day they settled.
      // An acca placed last night that settles this morning is yesterday's camouflage.
      try {
        const settled = await db
          .prepare(
            `SELECT DISTINCT lower(bookie_a_name) AS bookie FROM history
              WHERE is_simulation = ? AND kind = 'muggy' AND settlement_type <> 'cancelled'
                AND logged_at IS NOT NULL
                AND datetime(logged_at) >= datetime(?) AND datetime(logged_at) < datetime(?)`,
          )
          .bind(mode, start, end)
          .all();
        for (const row of settled.results ?? []) mugged.add(String(row.bookie));
      } catch {
        // `history.logged_at` arrives with migration 0011. Until it is applied only the open
        // ledger counts, which errs towards asking for today's mug bet again — never towards
        // letting an arb through.
      }

      const missing = [...new Set([legA.name, legB.name])].filter(
        (name) => !mugged.has(name.toLowerCase()),
      );

      if (missing.length > 0) {
        return json(
          {
            error:
              `Log a muggy acca for ${missing.join(" and ")} today before arbing with ` +
              `${missing.length === 1 ? "it" : "them"}: a bookie with no active bets needs one mug ` +
              "bet a day. Use Mug Bets → Muggy Acca, then come back.",
          },
          409,
        );
      }
    }

    // A bookie can appear on both legs; group the stakes before checking the balance. A free
    // stake never leaves the wallet, so leg A is excluded from the debit for a free bet.
    const required = new Map();
    for (const [index, leg] of legs.entries()) {
      if (freeBet && index === 0) continue;
      if (leg.stake <= 0) continue;
      required.set(leg.name, round2((required.get(leg.name) ?? 0) + leg.stake));
    }

    const names = [...new Set(required.keys())];
    const { results } =
      names.length === 0
        ? { results: [] }
        : await db
            .prepare(
              `SELECT bookie_name, balance FROM wallets
                WHERE is_simulation = ? AND bookie_name IN (${names.map(() => "?").join(", ")})`,
            )
            .bind(modeValue(simulation), ...names)
            .all();

    const balances = new Map(
      (results ?? []).map((row) => [row.bookie_name, Number(row.balance)]),
    );

    for (const [name, stake] of required) {
      const balance = balances.get(name);
      if (balance === undefined) {
        return json(
          { error: `Missing ${simulation ? "simulation" : "real"} wallet for ${name}.` },
          409,
        );
      }
      if (balance < stake) {
        return json(
          {
            error:
              `${name} only holds GHS ${round2(balance)} but the stake is GHS ` +
              `${round2(stake)}. Top the wallet up first.`,
          },
          409,
        );
      }
    }

    // Log once: the bet row goes in first and, for an arb, only if no other bet on this match
    // slipped in since the check above. The debits then apply only if that row exists. A debit
    // the wallet can no longer cover trips the balance CHECK and rolls the whole batch back.
    const noOpenBetOnMatch =
      kind === "arb"
        ? `WHERE NOT EXISTS (SELECT 1 FROM active_bets
             WHERE is_simulation = ?
               AND (sr_event_id = ? OR lower(trim(event_name)) = lower(trim(?))))`
        : "";
    const written = await db.batch([
      db
        .prepare(
          `INSERT INTO active_bets (
             id, event_name, kind, is_free_bet,
             bookie_a_name, bookie_a_selection, bookie_a_odds, bookie_a_stake,
             bookie_b_name, bookie_b_selection, bookie_b_odds, bookie_b_stake,
             profit_percent, is_simulation, kickoff, sr_event_id, sport
           ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? ${noOpenBetOnMatch}`,
        )
        .bind(
          id,
          eventName,
          kind,
          freeBet ? 1 : 0,
          legA.name,
          legA.selection,
          legA.odds,
          legA.stake,
          legB.name,
          legB.selection,
          legB.odds,
          legB.stake,
          profitPercent,
          modeValue(simulation),
          kickoffValue,
          srEventId,
          sport,
          ...(kind === "arb" ? [modeValue(simulation), srEventId, eventName] : []),
        ),
      ...legs
        .filter((leg, index) => leg.stake > 0 && !(freeBet && index === 0))
        .map((leg) =>
          db
            .prepare(
              `UPDATE wallets SET balance = round(balance - ?, 2)
                WHERE bookie_name = ? AND is_simulation = ?
                  AND EXISTS (SELECT 1 FROM active_bets WHERE id = ?)`,
            )
            .bind(leg.stake, leg.name, modeValue(simulation), id),
        ),
    ]);

    if (changedRows(written[0]) === 0) {
      return json(
        {
          error:
            "You already have an active bet on this match. Settle or remove the existing bet " +
            "before adding a new one.",
        },
        409,
      );
    }

    return json(
      {
        id,
        eventName,
        kind,
        sport,
        isFreeBet: freeBet,
        profitPercent,
        totalStake: freeBet ? legB.stake : total,
        kickoff: kickoffValue,
        srEventId,
        simulation,
        legs: [
          { name: legA.name, selection: legA.selection, odds: legA.odds, stake: legA.stake },
          { name: legB.name, selection: legB.selection, odds: legB.odds, stake: legB.stake },
        ],
      },
      201,
    );
  } catch (error) {
    return dbError(error);
  }
}
