import type { MugPlanPayload } from "../types";

/** Today's local midnight-to-midnight window, so "today" is the user's own day. */
export function localDayWindow(now = new Date()): { from: string; to: string } {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { from: start.toISOString(), to: end.toISOString() };
}

/** Today's mug-bet plan per bookie: arb profit placed today and the suggested mug stake. */
export async function fetchMugPlan(
  simulation: boolean,
  signal?: AbortSignal,
): Promise<MugPlanPayload> {
  const { from, to } = localDayWindow();
  const query = new URLSearchParams({ simulation: simulation ? "1" : "0", from, to });
  const response = await fetch(`/api/mug-bets/plan?${query}`, { signal, cache: "no-store" });
  const payload = (await response.json().catch(() => null)) as
    | (MugPlanPayload & { error?: string })
    | null;
  if (!response.ok || !Array.isArray(payload?.bookies)) {
    throw new Error(payload?.error ?? `Could not load today's mug plan (HTTP ${response.status}).`);
  }
  return payload;
}
