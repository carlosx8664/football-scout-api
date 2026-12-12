// Bet Builder preview: each matched pick says in plain words what it books on SportyBet, shows
// SportyBet's price, and flags a slip price far enough off to mean the wrong market or fixture.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  PRICE_GAP_WARNING,
  bookingPrice,
  describeBooking,
  priceGap,
} from "../shared/betslip-match.js";
import { indexEventOdds, priceKey } from "../shared/sportybet-prices.js";

const match = {
  sr_id: "sr:match:1",
  teams: { home: { name: "Borussia Dortmund" }, away: { name: "FC Augsburg" } },
  book_odds: {
    home: { books: { SportyBet: 1.62, MSport: 1.6 } },
    draw: { books: { SportyBet: 4.3 } },
    away: { books: {} },
  },
};
const booking = (marketId, outcomeId, specifier = "") => ({
  eventId: "sr:match:1",
  marketId,
  outcomeId,
  specifier,
});

test("describes every market the Bet Builder books", () => {
  const cases = [
    [booking("1", "1"), "Borussia Dortmund to win"],
    [booking("1", "2"), "Draw"],
    [booking("1", "3"), "FC Augsburg to win"],
    [booking("10", "9"), "Borussia Dortmund or draw"],
    [booking("10", "10"), "Borussia Dortmund or FC Augsburg"],
    [booking("10", "11"), "Draw or FC Augsburg"],
    [booking("11", "4"), "Borussia Dortmund (draw no bet)"],
    [booking("11", "5"), "FC Augsburg (draw no bet)"],
    [booking("18", "12", "total=2.5"), "Over 2.5 goals"],
    [booking("18", "13", "total=1.5"), "Under 1.5 goals"],
    [booking("166", "12", "total=9.5"), "Over 9.5 corners"],
    [booking("139", "13", "total=4.5"), "Under 4.5 bookings"],
    [booking("29", "74"), "Both teams to score: Yes"],
    [booking("29", "76"), "Both teams to score: No"],
  ];
  for (const [entry, label] of cases) assert.equal(describeBooking(entry, match), label);

  assert.equal(describeBooking(null, match), null);
  assert.equal(describeBooking(booking("99", "1"), match), null, "unknown market");
  assert.equal(describeBooking(booking("18", "12"), match), null, "a total needs its line");
});

test("SportyBet's price: live event book first, then the feed's 1X2 price", () => {
  const live = indexEventOdds({
    data: {
      markets: [
        { id: "1", specifier: "", outcomes: [{ id: "1", odds: "1.58" }, { id: "3", odds: "5.1" }] },
        { id: "18", specifier: "total=2.5", outcomes: [{ id: "12", odds: "1.7" }] },
      ],
    },
  });
  assert.equal(live[priceKey("18", "12", "total=2.5")], 1.7);

  assert.equal(bookingPrice(booking("1", "1"), match, live), 1.58, "live wins over the feed");
  assert.equal(bookingPrice(booking("18", "12", "total=2.5"), match, live), 1.7);
  assert.equal(bookingPrice(booking("1", "1"), match, null), 1.62, "feed's SportyBet price");
  assert.equal(bookingPrice(booking("1", "3"), match, null), null, "no SportyBet price in the feed");
  assert.equal(bookingPrice(booking("18", "13", "total=2.5"), match, live), null);
  assert.equal(bookingPrice(null, match, live), null);
});

test("a slip price far from SportyBet's is flagged to check", () => {
  // Today's tip sheet: Liverpool 1.95 estimated. A 1.52 SportyBet price is 22% off: fine.
  assert.deepEqual(priceGap(1.95, 1.52), { gap: 0.22, check: false });
  // PSG booked on Paris FC would have shown 1.45 against about 6.50.
  assert.deepEqual(priceGap(1.45, 6.5), { gap: 3.48, check: true });
  assert.equal(priceGap(1.6, 1.6).check, false);
  assert.equal(priceGap(2, 2 * (1 - PRICE_GAP_WARNING) - 0.01).check, true);
  assert.equal(priceGap(null, 1.5), null, "slip shows no price");
  assert.equal(priceGap(1.5, null), null, "SportyBet price unknown");
});
