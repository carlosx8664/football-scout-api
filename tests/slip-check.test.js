// The BetBoro slip price check that stops a wrong-market click from being logged.
import assert from "node:assert/strict";
import { test } from "node:test";

import { slipPriceProblems } from "../extension/shared/slip-check.js";

const legs = [
  { odds: 1.25, betboro: { label: "Sheffield United: Home or Draw" } },
  { odds: 1.28, betboro: { label: "Angers SCO: Draw or Away" } },
  { odds: 1.47, betboro: { label: "VfB Stuttgart: Home Win" } },
];

test("flags the double-chance legs that landed on the match-result tile", () => {
  // The slip from 12 Dec: Sheffield and Strasbourg went in as straight wins.
  const problems = slipPriceProblems(legs, [
    { label: "Sheffield United: Home or Draw", observedOdds: 1.72 },
    { label: "Angers SCO: Draw or Away", observedOdds: 1.79 },
    { label: "VfB Stuttgart: Home Win", observedOdds: 1.32 },
  ]);
  assert.deepEqual(
    problems.map((problem) => [problem.label, problem.observed]),
    [
      ["Sheffield United: Home or Draw", 1.72],
      ["Angers SCO: Draw or Away", 1.79],
    ],
  );
});

test("accepts ordinary differences between bookmakers", () => {
  assert.deepEqual(
    slipPriceProblems(legs, [{ observedOdds: 1.22 }, { observedOdds: 1.33 }, { observedOdds: 1.32 }]),
    [],
  );
});

test("flags a leg whose price could not be read", () => {
  const problems = slipPriceProblems(legs, [{ observedOdds: 1.25 }, { observedOdds: null }, { observedOdds: 1.4 }]);
  assert.deepEqual(problems, [{ label: "Angers SCO: Draw or Away", expected: 1.28, observed: null }]);
});
