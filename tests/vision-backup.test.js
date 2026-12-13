// Bet Builder vision: Gemini Flash reads the slip; free Gemma takes over when Flash hangs or its
// free quota is used up (a 16-row tip table took Gemma ~42 s, past the timeout, on 13 Dec 2026).
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { GEMINI_BACKUP_MODEL, GEMINI_DEFAULT_MODEL, extractBetslipImage } from "../shared/vision.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const SLIP = { bookmaker: null, warnings: [], legs: [{ home: "Arsenal", away: "Chelsea", market: "1X2", selection: "Arsenal win", odds: 1.6 }] };
const ok = () =>
  new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(SLIP) }] }, finishReason: "STOP" }] }), { status: 200 });

/** Fake Gemini: `answer(model)` returns a Response, or "hang" to time out. Records the models asked. */
function fakeGemini(answer) {
  const asked = [];
  globalThis.fetch = (url) => {
    const model = decodeURIComponent(String(url).match(/models\/([^:]+):generateContent/)?.[1] ?? "");
    asked.push(model);
    const reply = answer(model);
    if (reply !== "hang") return Promise.resolve(reply);
    // Stand-in for a hung model: fail the way an expired AbortSignal.timeout does.
    return Promise.reject(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
  };
  return asked;
}

const scan = () => extractBetslipImage({ env: { GEMINI_API_KEY: "test" }, bytes: new Uint8Array(4), mime: "image/png" });

test("Gemini Flash reads the slip by default", async () => {
  const asked = fakeGemini(() => ok());
  const result = await scan();
  assert.equal(result.model, GEMINI_DEFAULT_MODEL);
  assert.deepEqual(asked, [GEMINI_DEFAULT_MODEL]);
  assert.equal(result.parsed.legs.length, 1);
});

test("a hung Flash call hands the slip to Gemma", async () => {
  const asked = fakeGemini((model) => (model === GEMINI_DEFAULT_MODEL ? "hang" : ok()));
  const result = await scan();
  assert.deepEqual(asked, [GEMINI_DEFAULT_MODEL, GEMINI_BACKUP_MODEL]);
  assert.equal(result.model, GEMINI_BACKUP_MODEL);
});

test("a used-up Flash quota hands the slip to Gemma", async () => {
  const asked = fakeGemini((model) => (model === GEMINI_DEFAULT_MODEL ? new Response("quota", { status: 429 }) : ok()));
  const result = await scan();
  assert.deepEqual(asked, [GEMINI_DEFAULT_MODEL, GEMINI_BACKUP_MODEL]);
  assert.equal(result.model, GEMINI_BACKUP_MODEL);
});

test("when both models are out, the quota message says so", async () => {
  fakeGemini(() => new Response("quota", { status: 429 }));
  await assert.rejects(scan(), /free vision quota/);
});
