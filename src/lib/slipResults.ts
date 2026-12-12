import type { SlipResultsPayload } from "../types";

/** Graded results for open SmartACCA slips and fan bets, from SportyBet's final scores. */
export async function fetchSlipResults(
  simulation: boolean,
  signal?: AbortSignal,
): Promise<SlipResultsPayload> {
  const query = new URLSearchParams({ simulation: simulation ? "1" : "0" });
  const response = await fetch(`/api/smart-acca/results?${query}`, { signal, cache: "no-store" });
  const payload = (await response.json().catch(() => null)) as
    | (SlipResultsPayload & { error?: string })
    | null;
  if (!response.ok || !Array.isArray(payload?.slips)) {
    throw new Error(payload?.error ?? `Could not load slip results (HTTP ${response.status}).`);
  }
  return payload;
}
