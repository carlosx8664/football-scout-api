/**
 * SmartACCA "Past picks" daily run.
 *
 *   06:30 UTC  grade finished legs from SportyBet's final scores
 *   07:00 UTC  run SmartACCA and save its shortlist, so the record fills up on days nobody opens
 *              the panel or bets
 *
 * SmartACCA runs in-process (the same handler the Pages Function serves) with this Worker's own
 * D1/KV bindings, so nothing calls the Access-protected /api and no service token is needed.
 * Predictions only: no wallets, bets or History are touched.
 */

import { onRequestPost as runSmartAcca } from "../../../functions/api/smart-acca.js";
import { gradePending, recordSnapshot } from "../../../shared/smart-acca-legs.js";

const GRADE_CRON = "30 6 * * *";
/** SportyBet lookups per grading run, inside the 50 outbound requests a run may make. */
const GRADE_EVENTS = 40;

/**
 * Runs SmartACCA for `day` and saves its shortlist. Tries a 4-fold first; if too few legs are
 * left, a treble then a double, so a thin day still gets recorded.
 */
export async function snapshot(env, day) {
  let lastError = "SmartACCA returned nothing.";
  for (const legs of [4, 3, 2]) {
    const response = await runSmartAcca({
      request: new Request("https://smart-acca-daily.internal/api/smart-acca", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ day, legs }),
      }),
      env,
    });
    const payload = await response.json().catch(() => null);
    if (response.ok && Array.isArray(payload?.shortlist)) {
      const stored = await recordSnapshot(env.DB, day, payload.shortlist);
      return { legs, stored, reviewed: payload.reviewed === true };
    }
    lastError = payload?.error ?? `SmartACCA answered HTTP ${response.status}.`;
    // Only a shortage of legs is worth a shorter slip; anything else would fail the same way.
    if (response.status !== 409 && response.status !== 422) break;
  }
  throw new Error(lastError);
}

export default {
  async scheduled(controller, env, ctx) {
    const now = controller.scheduledTime ?? Date.now();
    const job =
      controller.cron === GRADE_CRON
        ? gradePending(env.DB, { now, maxEvents: GRADE_EVENTS }).then((result) =>
            console.log("smart-acca-daily: graded", JSON.stringify(result)),
          )
        : snapshot(env, new Date(now).toISOString().slice(0, 10)).then((result) =>
            console.log("smart-acca-daily: saved", JSON.stringify(result)),
          );

    // Logged, not thrown: one bad morning should not mark the Worker as crashing.
    ctx.waitUntil(
      job.catch((error) =>
        console.error("smart-acca-daily failed:", error instanceof Error ? error.message : String(error)),
      ),
    );
  },
};
