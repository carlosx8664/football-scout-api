import { useEffect, useState } from "react";
import { fetchMonthlyScoreboard } from "../lib/monthlyScoreboard";
import { formatAmount } from "../lib/wallets";
import type { MonthlyRow, MonthlyScoreboardPayload } from "../types";
import "./MonthlyScoreboard.css";

interface MonthlyScoreboardProps {
  simulation: boolean;
  /** Bumped after any ledger write so a settled bet shows up here. */
  refreshToken: number;
}

const signed = (amount: number) =>
  `${amount >= 0 ? "+" : "−"}${formatAmount(Math.abs(amount))}`;

const pnlClass = (amount: number) =>
  `monthly-pnl${amount < 0 ? " negative" : amount > 0 ? " positive" : ""}`;

/** Same bands as Bookie Health's Cover column: aim for 20–35%. */
const coverClass = (cover: number | null) =>
  cover === null ? " none" : cover < 15 ? " low" : cover <= 35 ? " good" : " high";

const monthLabel = (month: string) => {
  const date = new Date(`${month}-01T12:00:00Z`);
  return Number.isNaN(date.getTime())
    ? month
    : date.toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The plain-words line under the table, about the month in progress. */
function summaryLine(row: MonthlyRow | undefined): string | null {
  if (!row) return null;
  if (row.arb.bets + row.free.bets + row.mug.bets === 0) return "Nothing settled yet this month.";
  if (row.mugCover !== null) {
    return `This month mug bets have cost ${row.mugCover}% of your arb profit (aim for 20–35%), leaving ${signed(row.left)}.`;
  }
  if (row.mug.profit < 0) {
    return `This month mug bets have cost ${formatAmount(-row.mug.profit)} with no arb profit to cover it yet.`;
  }
  return `This month leaves ${signed(row.left)} so far.`;
}

/**
 * Month by month: what arbs and free bets made, what mug bets cost, and what was left. Totals use
 * History's own day rule, so each month matches History's "This Month".
 */
const MonthlyScoreboard = ({ simulation, refreshToken }: MonthlyScoreboardProps) => {
  const key = simulation ? "sim" : "real";
  const [result, setResult] = useState<{ key: string; payload: MonthlyScoreboardPayload } | null>(
    null,
  );
  const [problem, setProblem] = useState<{ key: string; message: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();

    fetchMonthlyScoreboard(simulation, controller.signal)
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
  const rows = payload?.months ?? [];
  const open = payload?.openMugBets;
  const summary = summaryLine(rows[0]);

  return (
    <section className="monthly">
      <header className="monthly-header">
        <div>
          <h2>Monthly scoreboard</h2>
          <p className="monthly-subtitle">
            {simulation ? "Simulation" : "Real"} results by month: did the arbs pay the mug tax?
            Settled bets only, counted as History counts them.
          </p>
        </div>
      </header>

      {error && <p className="monthly-error">{error}</p>}

      {loading ? (
        <p className="monthly-empty">Loading the scoreboard…</p>
      ) : !payload ? null : (
        <>
          <div className="monthly-table-wrap">
            <table className="monthly-table">
              <thead>
                <tr>
                  <th scope="col">Month</th>
                  <th scope="col">Arbs</th>
                  <th scope="col">Free bets</th>
                  <th scope="col">Mug bets</th>
                  <th scope="col">Cover</th>
                  <th scope="col">What's left</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.month} className={row.current ? "current" : undefined}>
                    <th scope="row">
                      {monthLabel(row.month)}
                      {row.current && <span className="monthly-sub">so far</span>}
                    </th>
                    <td className={pnlClass(row.arb.profit)}>
                      {signed(row.arb.profit)}
                      <span className="monthly-sub">{plural(row.arb.bets, "arb")}</span>
                    </td>
                    <td className={pnlClass(row.free.profit)}>
                      {signed(row.free.profit)}
                      <span className="monthly-sub">{plural(row.free.bets, "bet")}</span>
                    </td>
                    <td className={pnlClass(row.mug.profit)}>
                      {signed(row.mug.profit)}
                      <span className="monthly-sub">
                        {row.mug.bets ? `${row.mug.won} of ${row.mug.bets} won` : "none"}
                      </span>
                    </td>
                    <td className={`monthly-cover${coverClass(row.mugCover)}`}>
                      {row.mugCover === null ? "—" : `${row.mugCover}%`}
                    </td>
                    <td className={`${pnlClass(row.left)} monthly-left`}>{signed(row.left)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {summary && <p className="monthly-summary">{summary}</p>}
          {open && open.bets > 0 && (
            <p className="monthly-hint">
              {plural(open.bets, "mug bet")} still open ({formatAmount(open.staked)} staked), not
              counted until settled.
            </p>
          )}
        </>
      )}
    </section>
  );
};

export default MonthlyScoreboard;
