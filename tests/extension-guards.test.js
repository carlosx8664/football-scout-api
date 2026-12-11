/**
 * Tests for extension/shared/guards.js: who may message the extension, and which links a
 * bookmaker leg may open. Run with `npm test`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BOOKMAKER_DOMAINS,
  DASHBOARD_ORIGIN,
  isBookmakerUrl,
  isTrustedSender,
} from "../extension/shared/guards.js";

const ID = "abcdefghijklmnopabcdefghijklmnop";
const PANEL = { id: ID, url: `chrome-extension://${ID}/panel/panel.html`, origin: `chrome-extension://${ID}` };

test("dashboard origin is the exact production Pages origin", () => {
  assert.equal(DASHBOARD_ORIGIN, "https://football-scout-api.pages.dev");
  assert.deepEqual({ ...BOOKMAKER_DOMAINS }, { SportyBet: "sportybet.com", BetBoro: "betboro.com.gh" });
});

test("the extension's own side panel is trusted", () => {
  assert.equal(isTrustedSender(PANEL, ID), true);
  // Chrome may omit `origin` for extension pages.
  assert.equal(isTrustedSender({ id: ID, url: PANEL.url }, ID), true);
});

test("content scripts and web pages are refused", () => {
  const tab = { id: 7, url: "https://evil.pages.dev/" };
  assert.equal(isTrustedSender({ id: ID, tab, url: "https://evil.pages.dev/", origin: "https://evil.pages.dev" }, ID), false);
  assert.equal(
    isTrustedSender({ id: ID, tab: { id: 8 }, url: "https://www.sportybet.com/gh/", origin: "https://www.sportybet.com" }, ID),
    false,
  );
  // A tab-hosted extension page is not the side panel either.
  assert.equal(isTrustedSender({ ...PANEL, tab: { id: 9 } }, ID), false);
});

test("other extensions and malformed senders are refused", () => {
  const other = "ponmlkjihgfedcbaponmlkjihgfedcba";
  assert.equal(isTrustedSender({ id: other, url: `chrome-extension://${other}/x.html` }, ID), false);
  assert.equal(isTrustedSender({ id: ID, url: `chrome-extension://${other}/x.html` }, ID), false);
  assert.equal(isTrustedSender({ id: ID }, ID), false);
  assert.equal(isTrustedSender({ id: ID, url: `chrome-extension://${ID}` }, ID), false);
  assert.equal(isTrustedSender({ ...PANEL, origin: "https://evil.example" }, ID), false);
  assert.equal(isTrustedSender(undefined, ID), false);
  assert.equal(isTrustedSender(PANEL, ""), false);
  assert.equal(isTrustedSender(PANEL, undefined), false);
});

test("HTTPS links on the leg's own bookmaker are allowed", () => {
  for (const url of [
    "https://www.sportybet.com/gh/sport/football/sr:match:123",
    "https://sportybet.com/gh/",
    "https://WWW.SportyBet.com/ng/",
  ]) {
    assert.equal(isBookmakerUrl("SportyBet", url), true, url);
  }
  for (const url of ["https://betboro.com.gh/sports/pre-match/1/2/3", "https://www.betboro.com.gh/x"]) {
    assert.equal(isBookmakerUrl("BetBoro", url), true, url);
  }
});

test("everything else is refused", () => {
  const cases = [
    ["SportyBet", "http://www.sportybet.com/gh/"],
    ["SportyBet", "https://sportybet.com.evil.com/"],
    ["SportyBet", "https://evil-sportybet.com/"],
    ["SportyBet", "https://evilsportybet.com/"],
    ["SportyBet", "https://www.sportybet.com@evil.com/"],
    ["SportyBet", "https://user:pw@www.sportybet.com/"],
    ["SportyBet", "https://www.sportybet.com:8443/"],
    ["SportyBet", "javascript:alert(1)"],
    ["SportyBet", "data:text/html,hi"],
    ["SportyBet", "https://football-scout-api.pages.dev/"],
    ["SportyBet", "https://betboro.com.gh/"],
    ["BetBoro", "https://www.sportybet.com/gh/"],
    ["BetBoro", "https://betboro.com/"],
    ["BetBoro", "https://betboro.com.gh.evil.com/"],
    ["BetBoro", "not a url"],
    ["BetBoro", ""],
    ["BetBoro", undefined],
    ["Bet365", "https://www.sportybet.com/"],
    ["toString", "https://www.sportybet.com/"],
    ["__proto__", "https://www.sportybet.com/"],
    [undefined, "https://www.sportybet.com/"],
  ];
  for (const [bookmaker, url] of cases) {
    assert.equal(isBookmakerUrl(bookmaker, url), false, `${bookmaker} ${url}`);
  }
});
