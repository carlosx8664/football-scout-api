import type { MonthlyScoreboardPayload } from "../types";

/** Per-month arb profit, free-bet profit and mug-bet cost for one mode. */
export async function fetchMonthlyScoreboard(
  simulation: boolean,
  signal?: AbortSignal,
): Promise<MonthlyScoreboardPayload> {
  const response = await fetch(`/api/history/monthly?simulation=${simulation ? 1 : 0}&months=6`, {
    signal,
    cache: "no-store",
  });

  const payload = (await response.json().catch(() => null)) as
    | (MonthlyScoreboardPayload & { error?: string })
    | null;

  if (!response.ok || !Array.isArray(payload?.months)) {
    throw new Error(
      payload?.error ?? `Could not load the monthly scoreboard (HTTP ${response.status}).`,
    );
  }

  return payload;
}
