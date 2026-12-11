/**
 * Price sanity check for a slip filled by clicking (BetBoro has no booking API).
 *
 * Bookmakers rarely price the same selection more than about 10% apart, so a leg whose slip
 * price is far from the price SmartACCA expected almost certainly landed on the wrong market
 * (a "Home or Draw" leg at 1.25 that comes back at 1.72 was the home-win tile).
 */

/** Largest accepted gap between the slip's price and the expected price (0.2 = 20%). */
export const MAX_SLIP_PRICE_DRIFT = 0.2;

/**
 * @param {Array<{ odds: number, betboro?: { label?: string } }>} legs what SmartACCA asked for
 * @param {Array<{ label?: string, observedOdds?: number | null }>} results the fill's results, same order
 * @returns {Array<{ label: string, expected: number, observed: number | null }>} legs that look wrong
 */
export function slipPriceProblems(legs, results, maxDrift = MAX_SLIP_PRICE_DRIFT) {
  const problems = [];
  legs.forEach((leg, index) => {
    const expected = Number(leg?.odds);
    const observed = Number(results?.[index]?.observedOdds);
    const label = results?.[index]?.label || leg?.betboro?.label || `Leg ${index + 1}`;
    if (!(expected > 1)) return;
    if (!(observed > 1)) {
      problems.push({ label, expected, observed: null });
      return;
    }
    if (Math.abs(observed - expected) / expected > maxDrift) {
      problems.push({ label, expected, observed });
    }
  });
  return problems;
}
