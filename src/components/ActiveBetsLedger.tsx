import { useEffect, useState } from "react";
import { cancelBet, fetchActiveBets, settleBet } from "../lib/bets";
import { arbSettlement, gradeArbLeg, parseArbSelection, statQuestion } from "../../shared/arb-settle.js";
import { fetchArbResults } from "../lib/arbResults";
import { fetchSettlementQueue } from "../lib/liveScores";
import { fetchSlipResults } from "../lib/slipResults";
import { formatAmount } from "../lib/wallets";
import type {
  ActiveBetRecord,
  ActiveBetsPayload,
  ArbResult,
  CancelBetResult,
  SettleBetRequest,
  SettleBetResult,
  SettlementQueueItem,
  SlipResult,
} from "../types";
import SettleBetModal from "./SettleBetModal";
import "./ActiveBetsLedger.css";

const RESULT_MARK: Record<string, string> = { won: "✔", lost: "✘", void: "–" };

/** "Göztepe 0–2 ✘" for each leg with a final score, so the verdict can be checked at a glance. */
function legScores(slip: SlipResult): string {
  return slip.legs
    .filter((leg) => leg.score || leg.result === "void")
    .map((leg) => {
      const score = leg.score ? ` ${leg.score.replace("-", "–")}` : " called off";
      return `${leg.home} v ${leg.away}${score} ${RESULT_MARK[leg.result ?? ""] ?? ""}`.trim();
    })
    .join(" · ");
}

interface MatchLine {
  match: string | null;
  pick: string;
  odds: number | null;
  result: SlipResult["legs"][number]["result"];
  score: string | null;
}

/** "Away Win" on Corum v Bolu reads as "Bolu to win", so each line names the team backed. */
function pickText(home: string, away: string, selection: string): string {
  if (/^home( win)?$/i.test(selection)) return `${home} to win`;
  if (/^away( win)?$/i.test(selection)) return `${away} to win`;
  return selection.replace(/\bhome\b/i, home).replace(/\baway\b/i, away);
}

/**
 * One line per match for a mug acca: from the graded slip when it is tracked, otherwise from the
 * logged selection text, which joins the picks with " · ".
 */
function matchLines(bet: ActiveBetRecord, slip: SlipResult | undefined): MatchLine[] {
  if (slip && slip.legs.length > 0) {
    return slip.legs.map((leg) => ({
      match: leg.home && leg.away ? `${leg.home} v ${leg.away}` : null,
      pick: slip.fan ? leg.selection : pickText(leg.home, leg.away, leg.selection),
      odds: slip.fan || !(leg.odds > 1) ? null : leg.odds,
      result: leg.result,
      score: leg.score,
    }));
  }
  const parts = (bet.legA.selection ?? "")
    .split(" · ")
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 1
    ? parts.map((pick) => ({ match: null, pick, odds: null, result: null, score: null }))
    : [];
}

/** The one-click settlement a graded slip implies, or null when it needs the manual form. */
function quickSettle(slip: SlipResult, simulation: boolean): SettleBetRequest | null {
  if (slip.verdict === "lost") return { simulation, outcome: "loss" };
  if (slip.verdict === "void") return { simulation, outcome: "void", voided: "both" };
  if (slip.verdict === "won" && slip.payout !== null) {
    return { simulation, outcome: "win", winner: "a", payoutAmount: slip.payout };
  }
  return null;
}

type LegGrade = "won" | "lost" | "void" | null;

interface ArbCheck {
  /** Headline for the card: the score, or why it cannot be graded. */
  title: string;
  /** A count the user must read off the bookie before the legs can be graded. */
  question: string | null;
  grades: [LegGrade, LegGrade];
  summary: string | null;
  request: SettleBetRequest | null;
}

/** Grades an open arb's two legs from its match result and, for stat markets, the user's count. */
function checkArb(
  bet: ActiveBetRecord,
  result: ArbResult,
  count: string,
  simulation: boolean,
): ArbCheck | null {
  if (result.state === "pending") return null;
  if (result.state === "no-result") {
    return {
      title: "No result on SportyBet yet · check the bookies and use Settle",
      question: null,
      grades: [null, null],
      summary: null,
      request: null,
    };
  }
  if (result.state === "called-off") {
    return {
      title: "Match called off",
      question: null,
      grades: ["void", "void"],
      summary: "Both legs void · both stakes back",
      request: { simulation, outcome: "void", voided: "both" },
    };
  }

  const score = {
    home: result.home ?? 0,
    away: result.away ?? 0,
    h1Home: result.h1Home ?? null,
    h1Away: result.h1Away ?? null,
  };
  const half =
    score.h1Home !== null && score.h1Away !== null ? ` (HT ${score.h1Home}–${score.h1Away})` : "";
  const title = `Full time ${score.home}–${score.away}${half}`;
  const specA = parseArbSelection(bet.legA.selection);
  const specB = parseArbSelection(bet.legB.selection);
  if (!specA || !specB) {
    return {
      title: `${title} · this market can’t be graded here · use Settle`,
      question: null,
      grades: [null, null],
      summary: null,
      request: null,
    };
  }
  const questionA = statQuestion(specA);
  const questionB = statQuestion(specB);
  if (questionA && questionB && questionA !== questionB) {
    return { title: `${title} · legs count different stats · use Settle`, question: null, grades: [null, null], summary: null, request: null };
  }
  const question = questionA ?? questionB;
  const value = count.trim() === "" ? null : Number(count);
  const grades: [LegGrade, LegGrade] = [
    gradeArbLeg(specA, score, value),
    gradeArbLeg(specB, score, value),
  ];
  const settlement = arbSettlement(bet, grades[0], grades[1], simulation);
  return {
    title,
    question,
    grades,
    summary: settlement.summary,
    request: settlement.request as SettleBetRequest | null,
  };
}

/** Two cards per page keeps the sidebar readable once several arbs are live. */
const PAGE_SIZE = 2;

interface ActiveBetsLedgerProps {
  simulation: boolean;
  /** Bumped by the dashboard after a settlement so the list and wallets refetch together. */
  refreshToken: number;
  onSettled: (result: SettleBetResult) => void;
  /** Fired after a cancellation so wallets, hints and alerts refetch with the refunded stakes. */
  onCancelled: (result: CancelBetResult) => void;
}

const ActiveBetsLedger = ({
  simulation,
  refreshToken,
  onSettled,
  onCancelled,
}: ActiveBetsLedgerProps) => {
  // Tagged with the mode that produced each response so a stale answer cannot be shown.
  const [result, setResult] = useState<{ simulation: boolean; payload: ActiveBetsPayload } | null>(
    null,
  );
  const [problem, setProblem] = useState<{ simulation: boolean; message: string } | null>(null);
  const [target, setTarget] = useState<ActiveBetRecord | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [localRefresh, setLocalRefresh] = useState(0);
  const [page, setPage] = useState(0);
  // Bets whose match the live-scores Worker has already seen end.
  const [queue, setQueue] = useState<SettlementQueueItem[]>([]);
  // SmartACCA slips and fan bets graded from SportyBet's final scores, tagged with their mode.
  const [slipResults, setSlipResults] = useState<{ simulation: boolean; slips: SlipResult[] } | null>(
    null,
  );
  const [quickId, setQuickId] = useState<string | null>(null);
  // Final scores behind open arbs, and the counts typed in for bookings/corners markets.
  const [arbResults, setArbResults] = useState<{ simulation: boolean; results: ArbResult[] } | null>(
    null,
  );
  const [counts, setCounts] = useState<Record<string, string>>({});

  useEffect(() => {
    const controller = new AbortController();
    fetchArbResults(simulation, controller.signal)
      .then((next) => setArbResults({ simulation, results: next.results }))
      .catch(() => {
        // A convenience only: the normal Settle form still works without it.
      });
    return () => controller.abort();
  }, [simulation, refreshToken, localRefresh]);

  // Loaded with the list, not polled: each load looks up finished matches on SportyBet.
  useEffect(() => {
    const controller = new AbortController();
    fetchSlipResults(simulation, controller.signal)
      .then((next) => setSlipResults({ simulation, slips: next.slips }))
      .catch(() => {
        // Results are a convenience: without them the normal Settle form still works.
      });
    return () => controller.abort();
  }, [simulation, refreshToken, localRefresh]);

  useEffect(() => {
    const controller = new AbortController();

    fetchActiveBets(simulation, controller.signal)
      .then((next) => {
        setResult({ simulation, payload: next });
        setProblem(null);
      })
      .catch((err: Error) => {
        if (err.name === "AbortError") return;
        setProblem({ simulation, message: err.message });
      });

    return () => controller.abort();
  }, [simulation, refreshToken, localRefresh]);

  // Poll the finished-match queue: a prompt appears when a tracked fixture reaches full time.
  useEffect(() => {
    const controller = new AbortController();
    let inFlight = false;

    const load = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const items = await fetchSettlementQueue(simulation, controller.signal);
        if (!controller.signal.aborted) setQueue(items);
      } finally {
        inFlight = false;
      }
    };

    void load();
    const timer = setInterval(() => void load(), 60_000);

    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [simulation, refreshToken, localRefresh]);

  const payload = result?.simulation === simulation ? result.payload : null;
  const error = problem?.simulation === simulation ? problem.message : null;
  const loading = payload === null && error === null;
  const bets = payload?.activeBets ?? [];

  // Clamped during render, so settling/cancelling the last card on a page can never strand the
  // view on an empty page.
  const pageCount = Math.max(1, Math.ceil(bets.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount - 1);
  const visible = bets.slice(currentPage * PAGE_SIZE, currentPage * PAGE_SIZE + PAGE_SIZE);
  const finishedByBet = new Map(queue.map((item) => [item.betId, item]));
  const arbByBet = new Map(
    (arbResults?.simulation === simulation ? arbResults.results : []).map((result) => [
      result.activeBetId,
      result,
    ]),
  );
  const resultByBet = new Map(
    (slipResults?.simulation === simulation ? slipResults.slips : []).map((slip) => [
      slip.activeBetId,
      slip,
    ]),
  );

  const settle = async (bet: ActiveBetRecord, request: SettleBetRequest) => {
    const settled = await settleBet(bet.id, request);
    setTarget(null);
    setLocalRefresh((current) => current + 1);
    onSettled(settled);
  };

  const settleFromResult = async (bet: ActiveBetRecord, slip: SlipResult) => {
    const request = quickSettle(slip, simulation);
    if (!request) return;
    const what =
      slip.verdict === "lost"
        ? `as LOST (${formatAmount(slip.stake)} stake gone)`
        : slip.verdict === "void"
          ? `as VOID (${formatAmount(slip.stake)} back to ${slip.bookie})`
          : `as WON (${formatAmount(slip.payout ?? 0)} paid to ${slip.bookie})`;
    const scores = legScores(slip);
    const confirmed = window.confirm(
      `Settle ${bet.eventName} ${what}?${scores ? `\n\n${scores}` : ""}\n\n` +
        "Check it matches your bet history on the bookie first. If the payout differs, cancel " +
        "and use Settle to enter it.",
    );
    if (!confirmed) return;

    setQuickId(bet.id);
    try {
      await settle(bet, request);
    } catch (err) {
      setProblem({ simulation, message: (err as Error).message });
    } finally {
      setQuickId(null);
    }
  };

  const confirmArb = async (bet: ActiveBetRecord, check: ArbCheck) => {
    if (!check.request) return;
    const legLine = (leg: ActiveBetRecord["legA"], grade: LegGrade) =>
      `${leg.name}: ${leg.selection ?? "?"} @ ${leg.odds.toFixed(2)} · ${formatAmount(leg.stake)} → ${(grade ?? "?").toUpperCase()}`;
    const count = check.question ? `\n${check.question}: ${counts[bet.id]}` : "";
    const confirmed = window.confirm(
      `${bet.eventName}\n${check.title}${count}\n\n` +
        `${legLine(bet.legA, check.grades[0])}\n${legLine(bet.legB, check.grades[1])}\n\n` +
        `${check.summary}\n\n` +
        "Check both bookies’ bet history first. Bookies can count bookings differently (some " +
        "count a red card as 2); if either settled differently, cancel and use Settle.",
    );
    if (!confirmed) return;

    setQuickId(bet.id);
    try {
      await settle(bet, check.request);
    } catch (err) {
      setProblem({ simulation, message: (err as Error).message });
    } finally {
      setQuickId(null);
    }
  };

  const cancel = async (bet: ActiveBetRecord) => {
    // A free bet's leg A was never debited, so only the hedge stake comes back.
    const total = bet.isFreeBet ? bet.legB.stake : bet.legA.stake + bet.legB.stake;
    const confirmed = window.confirm(
      `Remove ${bet.eventName}?\n\n${formatAmount(total)} will be refunded to ` +
        `${bet.isFreeBet ? bet.legB.name : `${bet.legA.name} and ${bet.legB.name}`}, and the bet ` +
        "will leave the ledger. " +
        "A zero-profit “Cancelled” entry is kept in History for your records.",
    );
    if (!confirmed) return;

    setCancellingId(bet.id);
    try {
      const cancelled = await cancelBet(bet.id, simulation);
      setProblem(null);
      setLocalRefresh((current) => current + 1);
      onCancelled(cancelled);
    } catch (err) {
      setProblem({ simulation, message: (err as Error).message });
    } finally {
      setCancellingId(null);
    }
  };

  return (
    <section className="active-bets-panel">
      <header className="active-bets-header">
        <div>
          <h2>Active Bets</h2>
          <p className="active-bets-subtitle">
            Unsettled arbs in the {simulation ? "simulation" : "real"} ledger. Both stakes were
            debited when the bet was logged; settling records a win, void/refund or cash out.
          </p>
        </div>
        <span className="active-bets-count">{bets.length}</span>
      </header>

      {error && <p className="active-bets-error">{error}</p>}

      {loading ? (
        <p className="active-bets-empty">Loading active bets…</p>
      ) : !payload ? null : bets.length === 0 ? (
        <p className="active-bets-empty">
          No active bets. Tick an arb on the <a href="/arbs">Arbs</a> page, or log a mug bet, to
          start the ledger.
        </p>
      ) : (
        <>
          {queue.length > 0 && (
            <div className="active-bets-finished-list">
              {queue.map((item) => {
                const bet = bets.find((entry) => entry.id === item.betId);
                if (!bet) return null;
                return (
                  <div className="active-bets-finished" key={item.betId}>
                    <div className="active-bets-finished-copy">
                      <strong>
                        Match finished
                        {item.finalScore ? ` · ${item.finalScore.replace(":", "–")}` : ""}
                      </strong>
                      <span>{item.eventName}</span>
                    </div>
                    <button type="button" onClick={() => setTarget(bet)}>
                      Settle
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <ul className="active-bets-list">
            {visible.map((bet) => (
              <li className="active-bet-card" key={bet.id}>
                <div className="active-bet-top">
                  <span className="active-bet-event">
                    {bet.eventName}
                    {bet.kind !== "arb" && (
                      <span className={`active-bet-sport ${bet.sport ?? "football"}`}>
                        {bet.sport === "horse-racing" ? "🐎 Horse Racing" : "⚽ Football"}
                      </span>
                    )}
                  </span>
                  {bet.kind === "arb" ? (
                    <span
                      className={`active-bet-profit${bet.profitPercent < 0 ? " negative" : ""}`}
                    >
                      {bet.profitPercent.toFixed(2)}%
                    </span>
                  ) : (
                    <span className={`active-bet-kind ${bet.kind}`}>
                      {bet.kind === "free" ? "Free bet" : "Muggy"}
                    </span>
                  )}
                </div>

                {bet.kickoff != null && bet.kickoff > 0 ? (
                  <span className="active-bet-when">
                    Kickoff {new Date(bet.kickoff).toLocaleString("en-GB", {
                      day: "2-digit",
                      month: "short",
                      year: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </span>
                ) : (
                  bet.createdAt && (
                    <span className="active-bet-when">
                      Placed {new Date(bet.createdAt).toLocaleDateString("en-GB", {
                        weekday: "long",
                        day: "numeric",
                        month: "short",
                      })}
                      {" · "}
                      {new Date(bet.createdAt).toLocaleTimeString("en-GB", {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                  )
                )}

                <ul className="active-bet-legs">
                  {[bet.legA, bet.legB]
                    // A muggy acca's second slot carries no stake, so it would just be noise.
                    .filter((leg, index) => leg.stake > 0 || bet.kind === "free" || index === 0)
                    .map((leg, index) => {
                      const role = bet.kind === "free" ? (index === 0 ? "Free bet" : "Hedge") : null;
                      const lines =
                        bet.kind === "muggy" && index === 0
                          ? matchLines(bet, resultByBet.get(bet.id))
                          : [];
                      if (lines.length > 0) {
                        return (
                          <li key={`${leg.name}-${index}`} className="active-bet-acca">
                            <div className="active-bet-acca-head">
                              <span className="active-bet-bookie">
                                {leg.name}
                                {lines.length > 1 && (
                                  <span className="active-bet-selection">
                                    {lines.length}-fold
                                  </span>
                                )}
                              </span>
                              <span className="active-bet-leg-meta">
                                {leg.odds.toFixed(2)} · {formatAmount(leg.stake)}
                              </span>
                            </div>
                            <ol className="active-bet-matches">
                              {lines.map((line, lineIndex) => (
                                <li key={lineIndex} className={line.result ?? "open"}>
                                  <span className="active-bet-match">
                                    {line.match && <span>{line.match}</span>}
                                    <strong>{line.pick}</strong>
                                  </span>
                                  <span className="active-bet-match-meta">
                                    {line.odds !== null && line.odds.toFixed(2)}
                                    {line.score && ` · ${line.score.replace("-", "–")}`}
                                    {line.result && RESULT_MARK[line.result] && (
                                      <b className={`active-bet-mark ${line.result}`}>
                                        {RESULT_MARK[line.result]}
                                      </b>
                                    )}
                                  </span>
                                </li>
                              ))}
                            </ol>
                          </li>
                        );
                      }
                      return (
                        <li key={`${leg.name}-${index}`}>
                          <span className="active-bet-bookie">
                            {leg.name}
                            {leg.selection && (
                              <span className="active-bet-selection">({leg.selection})</span>
                            )}
                            {role && <span className={`active-bet-role ${bet.kind}`}>{role}</span>}
                          </span>
                          <span className="active-bet-leg-meta">
                            {leg.odds.toFixed(2)} · {formatAmount(leg.stake)}
                          </span>
                        </li>
                      );
                    })}
                </ul>

                {(() => {
                  const result = bet.kind === "arb" ? arbByBet.get(bet.id) : undefined;
                  if (!result) return null;
                  const check = checkArb(bet, result, counts[bet.id] ?? "", simulation);
                  if (!check) return null;
                  const tone = check.request ? "ready" : check.question ? "" : "unknown";
                  return (
                    <div className={`active-bet-result arb ${tone}`}>
                      <div className="active-bet-result-copy">
                        <strong>{check.title}</strong>
                        {check.question && (
                          <label className="active-bet-count">
                            {check.question} (as the bookie shows it)
                            <input
                              type="number"
                              min="0"
                              step="1"
                              inputMode="numeric"
                              value={counts[bet.id] ?? ""}
                              onChange={(event) =>
                                setCounts((current) => ({ ...current, [bet.id]: event.target.value }))
                              }
                            />
                          </label>
                        )}
                        {check.summary && <span>{check.summary}</span>}
                      </div>
                      {check.request && (
                        <button
                          type="button"
                          onClick={() => void confirmArb(bet, check)}
                          disabled={quickId === bet.id}
                        >
                          {quickId === bet.id ? "Settling…" : "Confirm"}
                        </button>
                      )}
                    </div>
                  );
                })()}

                {(() => {
                  const slip = resultByBet.get(bet.id);
                  if (!slip) return null;
                  const pending = slip.legs.filter((leg) => leg.result === null).length;
                  const headline =
                    slip.verdict === "won"
                      ? `Won · pays ${formatAmount(slip.payout ?? 0)}`
                      : slip.verdict === "lost"
                        ? "Lost"
                        : slip.verdict === "void"
                          ? `Void · ${formatAmount(slip.stake)} back`
                          : slip.verdict === "pending"
                            ? `Running · ${pending} of ${slip.legs.length} still to finish`
                            : "Can’t grade from the score · settle by hand";
                  const request = quickSettle(slip, simulation);
                  return (
                    <div className={`active-bet-result ${slip.verdict}`}>
                      <div className="active-bet-result-copy">
                        <strong>
                          {slip.fan ? "Fan bet" : "SmartACCA"} · {headline}
                        </strong>
                      </div>
                      {request && (
                        <button
                          type="button"
                          onClick={() => void settleFromResult(bet, slip)}
                          disabled={quickId === bet.id}
                        >
                          {quickId === bet.id ? "Settling…" : "Settle"}
                        </button>
                      )}
                    </div>
                  );
                })()}

                <div className="active-bet-footer">
                  <span className="active-bet-stake">
                    Outlay{" "}
                    {formatAmount(
                      bet.isFreeBet ? bet.legB.stake : bet.legA.stake + bet.legB.stake,
                    )}
                  </span>
                  <span className="active-bet-actions">
                    <button
                      type="button"
                      className="active-bets-remove"
                      title="Remove this bet and refund both stakes"
                      onClick={() => void cancel(bet)}
                      disabled={cancellingId === bet.id}
                    >
                      {cancellingId === bet.id ? "Removing…" : "Remove"}
                    </button>
                    <button
                      type="button"
                      className="active-bets-settle"
                      onClick={() => setTarget(bet)}
                    >
                      Settle
                    </button>
                  </span>
                </div>
              </li>
            ))}
          </ul>

          {pageCount > 1 && (
            <nav className="active-bets-pager" aria-label="Active bets pages">
              <button
                type="button"
                className="active-bets-page-btn"
                onClick={() => setPage(currentPage - 1)}
                disabled={currentPage === 0}
              >
                ← Prev
              </button>
              <span className="active-bets-page-label">
                Page {currentPage + 1} of {pageCount}
              </span>
              <button
                type="button"
                className="active-bets-page-btn"
                onClick={() => setPage(currentPage + 1)}
                disabled={currentPage >= pageCount - 1}
              >
                Next →
              </button>
            </nav>
          )}
        </>
      )}

      {target && (
        <SettleBetModal
          bet={target}
          simulation={simulation}
          finalScore={finishedByBet.get(target.id)?.finalScore ?? null}
          onClose={() => setTarget(null)}
          onConfirm={(request) => settle(target, request)}
        />
      )}
    </section>
  );
};

export default ActiveBetsLedger;