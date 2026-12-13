import { test } from "node:test";
import assert from "node:assert/strict";

import { BETANO, BETBORO, BOOKMAKERS, betanoMatchUrl, buildUrl } from "../shared/deeplinks.js";

test("Betano is a bookie, so it gets a wallet", () => {
  assert.equal(BETANO, "Betano");
  assert.ok(BOOKMAKERS.includes(BETANO));
});

test("a BetBoro fixture id opens the same match on Betano", () => {
  assert.equal(
    betanoMatchUrl(96300281, "Arsenal FC", "AFC Bournemouth"),
    "https://www.betano.com.gh/match-odds/arsenal-fc-afc-bournemouth/96300281/",
  );
  // Betano ignores the slug; accents and odd spellings must still give a working link.
  assert.equal(
    betanoMatchUrl("96300282", "Atlético Madrid", ""),
    "https://www.betano.com.gh/match-odds/atletico-madrid/96300282/",
  );
  assert.equal(betanoMatchUrl("96300283"), "https://www.betano.com.gh/match-odds/match/96300283/");
});

test("no BetBoro id, no Betano match link", () => {
  assert.equal(betanoMatchUrl(undefined, "A", "B"), null);
  assert.equal(betanoMatchUrl("abc", "A", "B"), null);
  // buildUrl falls back to a site search rather than nothing.
  assert.match(buildUrl(BETANO, null, "Arsenal", "Chelsea", {}), /google\.com\/search.*betano\.com\.gh/);
  assert.equal(
    buildUrl(BETANO, null, "Arsenal", "Chelsea", { betBoroId: 5 }),
    "https://www.betano.com.gh/match-odds/arsenal-chelsea/5/",
  );
  // BetBoro's own link is unchanged.
  assert.equal(
    buildUrl(BETBORO, null, "A", "B", { betBoroId: 5, regionId: 1, competitionId: 2 }),
    "https://betboro.com.gh/pre-sports/1/region/1/competition/2/fixture/5",
  );
});
