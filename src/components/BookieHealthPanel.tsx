import { useEffect, useState } from "react";
import { fetchBookieStats } from "../lib/bookieStats";
import { formatAmount } from "../lib/wallets";
import type { BookiePattern, BookieStat, BookieStatsPayload } from "../types";
import "./BookieHealthPanel.css";

interface BookieHealthPanelProps {
  simulation: boolean;
  /** Bumped after any ledger write so a settled bet or mug stake is reflected here. */
  refreshToken: number;
}

type StatValues = Pick<
  BookieStat,
  | "balance"
  | "openStaked"
  | "deposited"
  | "withdrawn"
  | "muggyBets"
  | "muggyStaked"
  | "muggyPnl"
  | "arbPnl"
  | "accountPnl"
> & { pattern?: BookiePattern };

const signed = (amount: number) =>
  `${amount >= 0 ? "+" : "−"}${formatAmount(Math.abs(amount))}`;

const pnlClass = (amount: number) =>
  `bookie-health-pnl${amount < 0 ? " negative" : amount > 0 ? " positive" : ""}`;

/** How much of the arb profit the mug bets have given back; null when there is no arb profit. */
const mugCover = (row: StatValues) =>
  row.arbPnl > 0 ? (Math.max(0, -row.muggyPnl) / row.arbPnl) * 100 : null;

/** Under the 35% ceiling is fine, however low: cheap, normal-looking mug bets beat big losses. */
const coverClass = (cover: number | null) =>
  cover === null ? " none" : cover <= 35 ? " good" : " high";

const coverLabel = (cover: number | null) => (cover === null ? "—" : `${Math.round(cover)}%`);

const days = (count: number) => `${count} ${count === 1 ? "day" : "days"}`;

/** Arb share of the last 30 days' bets, and arb days with no mug bet; blank in the totals row. */
const PatternCell = ({ pattern }: { pattern?: BookiePattern }) => {
  if (!pattern) return <td className="bookie-health-cover none" />;
  if (pattern.arbShare === null) {
    return (
      <td className="bookie-health-cover none" title="No bets here in the last 30 days">
        —
      </td>
    );
  }
  const title =
    `Last 30 days: ${pattern.arbBets} arb, ${pattern.mugBets} mug, ${pattern.freeBets} free ` +
    `bet${pattern.freeBets === 1 ? "" : "s"}` +
    (pattern.lastMugAt
      ? ` · last mug bet ${new Date(pattern.lastMugAt).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`
      : " · no mug bet yet");
  return (
    <td className={`bookie-health-cover${pattern.warn ? " high" : " good"}`} title={title}>
      {pattern.arbShare}%
      {pattern.uncoveredDays > 0 && (
        <span className="bookie-health-sub bookie-health-warn">
          {days(pattern.uncoveredDays)} no mug
        </span>
      )}
    </td>
  );
};

/** One row's cells, reused by the body and the totals footer. */
const StatCells = ({ row }: { row: StatValues }) => {
  const cover = mugCover(row);

  return (
    <>
      <td className="bookie-health-money">
        {formatAmount(row.balance)}
        {row.openStaked > 0 && (
          <span className="bookie-health-sub">{formatAmount(row.openStaked)} in play</span>
        )}
      </td>
      <td className="bookie-health-money" title="Deposited / withdrawn">
        <span className="bookie-health-in">+{formatAmount(row.deposited)}</span>
        <span className="bookie-health-sub">−{formatAmount(row.withdrawn)}</span>
      </td>
      <td className="bookie-health-money">{row.muggyBets}</td>
      <PatternCell pattern={row.pattern} />
      <td className={`bookie-health-cover${coverClass(cover)}`} title="Mug cost ÷ arb profit">
        {coverLabel(cover)}
      </td>
      <td className={pnlClass(row.muggyPnl)}>{signed(row.muggyPnl)}</td>
      <td className={pnlClass(row.arbPnl)}>{signed(row.arbPnl)}</td>
      <td className={pnlClass(row.accountPnl)}>{signed(row.accountPnl)}</td>
    </>
  );
};

/**
 * Per-bookie health: what has gone in and out of each account, what the mug bets cost there, and
 * what arbitrage has earned from it — the picture the bookmaker sees of this punter.
 */
const BookieHealthPanel = ({ simulation, refreshToken }: BookieHealthPanelProps) => {
  const key = simulation ? "sim" : "real";
  const [result, setResult] = useState<{ key: string; payload: BookieStatsPayload } | null>(null);
  const [problem, setProblem] = useState<{ key: string; message: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();

    fetchBookieStats(simulation, controller.signal)
      .then((next) => {
        setResult({ key, payload: next });
        setProblem(null);
      })
      .catch((err: Error) => {
        if (err.name === "AbortError") return;
        setProblem({ key, message: err.message });
      });

    return () => controller.abort();
  }, [simulation, refreshToken, key]);

  const payload = result?.key === key ? result.payload : null;
  const error = problem?.key === key ? problem.message : null;
  const loading = payload === null && error === null;
  const rows = payload?.bookies ?? [];
  const flagged = rows.filter((row) => row.pattern?.warn);

  return (
    <section className="bookie-health">
      <header className="bookie-health-header">
        <div>
          <h2>Bookie Health</h2>
          <p className="bookie-health-subtitle">
            How each {simulation ? "simulation" : "real"} account looks to the bookie — settled
            Account P/L excludes stakes still in play.
          </p>
        </div>
        <span className="bookie-health-count">
          {rows.length} {rows.length === 1 ? "bookie" : "bookies"}
        </span>
      </header>

      {error && <p className="bookie-health-error">{error}</p>}

      {loading ? (
        <p className="bookie-health-empty">Loading bookie stats…</p>
      ) : !payload ? null : rows.length === 0 ? (
        <p className="bookie-health-empty">
          No bookie activity yet. Fund a wallet or log a bet to see its health here.
        </p>
      ) : (
        <div className="bookie-health-table-wrap">
          <table className="bookie-health-table">
            <thead>
              <tr>
                <th scope="col">Bookie</th>
                <th scope="col">Balance</th>
                <th scope="col">In / out</th>
                <th scope="col">Mugs</th>
                <th scope="col" title="Arbs as a share of your bets here, last 30 days">
                  Arb share
                </th>
                <th scope="col">Cover</th>
                <th scope="col">Muggy P/L</th>
                <th scope="col">Arb P/L</th>
                <th scope="col">Account P/L</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.bookie}>
                  <th scope="row" className="bookie-health-name">
                    {row.bookie}
                  </th>
                  <StatCells row={row} />
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">Total</th>
                <StatCells row={payload.totals} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      {flagged.length > 0 && (
        <ul className="bookie-health-alerts">
          {flagged.map((row) => (
            <li key={row.bookie}>
              <strong>{row.bookie}</strong>:{" "}
              {row.pattern.uncoveredDays > 0
                ? `${days(row.pattern.uncoveredDays)} in the last 30 with an arb here and no mug bet`
                : `${row.pattern.arbShare}% of your last 30 days' bets here were arbs`}
              . Place your next mug bet here.
            </li>
          ))}
        </ul>
      )}

      <p className="bookie-health-hint">
        <strong>Arb share</strong> is the share of your bets at each bookie in the last 30 days that
        were arbs. Accounts that only take arbs get restricted; with one mug bet per arb day it
        sits around 70–85%, so it turns amber above 80% or on any arb day with no mug bet there.{" "}
        <strong>Mug cover</strong> is the mug cost as a share of arb profit. Keep it under 35%:
        cheap, normal-looking mug bets beat big losses. One per bookie on each arb day, at 25% of
        that day's arb profit, keeps a day positive even if they all lose.
      </p>
    </section>
  );
};

export default BookieHealthPanel;
