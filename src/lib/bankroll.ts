import { mugStakeForProfit } from "../../shared/mug-plan.js";
import { createContext, useContext } from "react";

export const BANKROLL_STORAGE_KEY = "oddtor:bankroll-plan";

function bankrollStorageKey(simulation: boolean): string {
  return `${BANKROLL_STORAGE_KEY}:${simulation ? "sim" : "real"}`;
}

export const DEFAULT_BANKROLL = 10_000;
/** Stake per arb is entered by hand; this is only what a fresh install starts at. */
export const DEFAULT_STAKE = 2_000;

/** Above this share of the bankroll, one arb is too big to recover from. */
export const HIGH_RISK_PCT = 20;
/**
 * Mug-bet rule (`shared/mug-plan.js`): on each day you place arbs, one mug bet per bookie used, at
 * 25% of that day's locked-in arb profit there. The plan shows it for one arb at this margin.
 */
export const EXAMPLE_ARB_MARGIN_PCT = 4.5;
/**
 * Weekend fan bet (set in the extension): your team to win, once a weekend on each of two bookies.
 * A suggestion that grows with the arbs, 2.5% of the stake per arb in steps of 5, from GHS 10:
 * GHS 10 up to 799 per arb, GHS 50 at 2,000.
 */
export const FAN_STAKE_PCT = 2.5;
export const FAN_MIN_STAKE = 10;

export function fanStakeFor(stakePerArb: number): number {
  const scaled = Math.floor(((Math.max(0, stakePerArb) * FAN_STAKE_PCT) / 100) / 5) * 5;
  return Math.max(FAN_MIN_STAKE, scaled);
}

/** Both legs of one arb must be covered, so the float is 2× the stake. */
export const FLOAT_MULTIPLE = 2;
/** Deposits in round steps look human; precise amounts look automated. */
export const BLEND_STEP = 50;
/**
 * Opening deposits are also round: each selected bookie's share of the bankroll is rounded down
 * to the nearest 50 so the split never exceeds the bankroll.
 * The leftover becomes unallocated cash.
 */
export const OPENING_STEP = 50;
/** Share of the bankroll each bookie should hold when everything is balanced. */
export const BOOKIE_SHARE_PCT = 25;
/** One bookie per leg: a split only exists once at least two bookies are selected. */
export const MIN_BOOKIES = 2;

/**
 * Nearest round step to `amount`, for telling the user what to actually key into a bookie app.
 * The plan keeps the exact target (1,666.67); this is only what to deposit so it blends in.
 * e.g. 1,666.67 -> 1,650, 833.33 -> 850.
 */
export function blendInAmount(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  return Math.max(BLEND_STEP, Math.round(amount / BLEND_STEP) * BLEND_STEP);
}

/**
 * Each selected bookie's share of the bankroll, always rounded DOWN to a whole 50 so the split
 * is decimal-free and can never exceed the bankroll: 500 across 2 bookies gives 250 each.
 */
export function splitPerWallet(bankroll: number, bookies: number): number {
  const count = Math.max(1, Math.floor(bookies) || 1);
  const share = Math.max(0, Number(bankroll) || 0) / count;
  if (!Number.isFinite(share) || share <= 0) return 0;
  return Math.max(0, Math.floor(share / OPENING_STEP) * OPENING_STEP);
}

/**
 * Per-bookie opening deposit: the rounded share, floored to a whole step so N deposits can never
 * exceed the bankroll.
 */
export function openingBalanceFor(perWallet: number): number {
  if (!Number.isFinite(perWallet) || perWallet <= 0) return 0;
  return Math.max(0, Math.floor(perWallet / OPENING_STEP) * OPENING_STEP);
}

/** Bankroll that N round deposits leave behind — the mobile-money wallet. */
export function unallocatedFor(bankroll: number, perWallet: number, wallets: number): number {
  const safeBankroll = Math.max(0, Number(bankroll) || 0);
  const count = Math.max(0, wallets);
  return Math.max(0, Math.round((safeBankroll - openingBalanceFor(perWallet) * count) * 100) / 100);
}

export interface BankrollSettings {
  /** Total capital you keep across the bookie wallets. */
  bankroll: number;
  /** Total laid across both legs of one arb — entered by hand. */
  stake: number;
  /** Bookies picked in wallet management (by name); the bankroll splits across these only. */
  bookies: string[];
}

/** Bookies picked in wallet management. A fresh plan starts with none selected. */
export function selectedBookies(settings: BankrollSettings): string[] {
  return Array.isArray(settings.bookies) ? settings.bookies : [];
}

/** True once enough bookies are picked to split the bankroll across them. */
export function hasSplit(settings: BankrollSettings): boolean {
  return selectedBookies(settings).length >= MIN_BOOKIES;
}

export interface BankrollPlan {
  bankroll: number;
  /** The manual stake, echoed back after clamping. */
  stake: number;
  /** Stake as a share of the bankroll. */
  riskPct: number;
  /** True when one arb is more than HIGH_RISK_PCT of the bankroll. */
  highRisk: boolean;
  /** Mug-bet rule, worked for one arb at EXAMPLE_ARB_MARGIN_PCT: its profit and the mug stake. */
  mugExample: { profit: number; stake: number | null };
  /** Suggested weekend fan-bet stake per bookie. */
  fanStake: number;
  /** How many arbs the bankroll can fund at once. */
  concurrency: number;
  /** Float needed to place both legs of one arb without running dry. */
  minFloat: number;
  /** Target balance per bookie wallet, rounded to the nearest 100. */
  perWallet: number;
  /** Arbs per day the plan is designed for. */
  arbsPerDay: [number, number];
  /** Realistic daily profit at 1.5–3% margin. */
  dailyProfit: [number, number];
}

const round2 = (value: number) => Math.round(value * 100) / 100;

/**
 * Everything the dashboard shows is derived from the two numbers the user actually owns: the
 * bankroll and the stake they are willing to put on one arb.
 *
 * @param walletCount wallets in rotation; only affects `perWallet`.
 */
export function computePlan(settings: BankrollSettings, walletCount = 1): BankrollPlan {
  const bankroll = Math.max(0, Number(settings.bankroll) || 0);
  const stake = Math.max(0, Number(settings.stake) || 0);
  const wallets = Math.max(1, walletCount);
  const riskPct = bankroll > 0 ? (stake / bankroll) * 100 : 0;
  const perWallet = splitPerWallet(bankroll, wallets);

  return {
    bankroll,
    stake,
    riskPct,
    highRisk: bankroll > 0 && stake > (bankroll * HIGH_RISK_PCT) / 100,
    mugExample: {
      profit: round2((stake * EXAMPLE_ARB_MARGIN_PCT) / 100),
      stake: mugStakeForProfit((stake * EXAMPLE_ARB_MARGIN_PCT) / 100),
    },
    fanStake: fanStakeFor(stake),
    concurrency: stake > 0 ? Math.floor(bankroll / stake) : 0,
    minFloat: round2(stake * FLOAT_MULTIPLE),
    perWallet,
    arbsPerDay: [2, 5],
    dailyProfit: [
      Math.round(stake * 0.015 * 2),
      Math.round(stake * 0.03 * 5),
    ],
  };
}

export const BankrollContext = createContext<{
  settings: BankrollSettings;
  setSettings: (next: BankrollSettings) => void;
} | null>(null);

export function useBankroll() {
  const context = useContext(BankrollContext);
  if (!context) {
    throw new Error("useBankroll must be used inside <BankrollProvider>.");
  }
  return context;
}

/** Older plans stored a risk profile; map its percentage back onto a concrete stake. */
const LEGACY_PROFILE_PCT: Record<string, number> = {
  conservative: 1,
  balanced: 2,
  confident: 3,
  aggressive: 5,
};

export function readStoredBankroll(simulation = true): BankrollSettings {
  const fallback: BankrollSettings = {
    bankroll: DEFAULT_BANKROLL,
    stake: DEFAULT_STAKE,
    bookies: [],
  };

  if (typeof window === "undefined") return fallback;

  try {
    // Each mode has its own namespace. Do not fall back to the legacy shared key: doing so
    // makes an unset simulation plan inherit the real plan (or vice versa).
    const raw = window.localStorage.getItem(bankrollStorageKey(simulation));
    if (!raw) return fallback;

    const parsed = JSON.parse(raw) as {
      bankroll?: number;
      stake?: number;
      riskProfile?: string;
      bookies?: unknown;
    };

    const bookies = Array.isArray(parsed.bookies)
      ? parsed.bookies.filter((bookie): bookie is string => typeof bookie === "string")
      : [];

    const bankroll = Number(parsed.bankroll);
    const safeBankroll = Number.isFinite(bankroll) && bankroll > 0 ? bankroll : DEFAULT_BANKROLL;

    const storedStake = Number(parsed.stake);
    if (Number.isFinite(storedStake) && storedStake > 0) {
      return { bankroll: safeBankroll, stake: storedStake, bookies };
    }

    // A plan saved while risk profiles existed: turn its percentage back into a stake.
    const pct = LEGACY_PROFILE_PCT[parsed.riskProfile ?? ""];
    if (pct) {
      return { bankroll: safeBankroll, stake: Math.round((safeBankroll * pct) / 100), bookies };
    }

    return { bankroll: safeBankroll, stake: DEFAULT_STAKE, bookies };
  } catch {
    return fallback;
  }
}

export function storeBankroll(settings: BankrollSettings, simulation = true) {
  try {
    window.localStorage.setItem(bankrollStorageKey(simulation), JSON.stringify(settings));
  } catch {
    // Private mode: the plan simply resets on reload.
  }
}