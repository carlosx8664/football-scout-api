import type { ArbResultsPayload } from "../types";

/** Final scores for open arbs whose match should be over, from SportyBet. */
export async function fetchArbResults(
  simulation: boolean,
  signal?: AbortSignal,
): Promise<ArbResultsPayload> {
  const query = new URLSearchParams({ simulation: simulation ? "1" : "0" });
  const response = await fetch(`/api/arb-results?${query}`, { signal, cache: "no-store" });
  const payload = (await response.json().catch(() => null)) as
    | (ArbResultsPayload & { error?: string })
    | null;
  if (!response.ok || !Array.isArray(payload?.results)) {
    throw new Error(payload?.error ?? `Could not load arb results (HTTP ${response.status}).`);
  }
  return payload;
}
