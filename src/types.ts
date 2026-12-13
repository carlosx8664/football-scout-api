export interface League {
  id: number;
  name: string;
  logo: string;
}

export interface Odd {
  value: string;
  odd: string;
}

export interface Team {
  name: string;
  logo: string;
}

export interface BookPrice {
  /** Bookmaker name -> decimal price. Only books quoting this outcome appear. */
  books: Record<string, number>;
  best: number | null;
  bookmaker: string | null;
}

export interface BookOdds {
  home: BookPrice;
  draw: BookPrice;
  away: BookPrice;
}

export interface BookIds {
  /** BetBoro region/competition/fixture ids used by `shared/deeplinks.js`. */
  betboro?: {
    regionId: string;
    competitionId: string;
    betBoroId: string;
  } | null;
}

export interface Match {
  fixture: { id: number; date: string };
  /** Sportradar id shared by every bookmaker, e.g. "sr:match:72478654". */
  sr_id?: string | null;
  /** Extra per-bookmaker ids for deep links that need more than the Sportradar id. */
  book_ids?: BookIds | null;
  league: League;
  teams: { home: Team; away: Team };
  goals?: { home: number | null; away: number | null };
  odds: Odd[] | null;
  /** Per-bookmaker prices behind the best price shown in `odds`. */
  book_odds?: BookOdds | null;
  ai_analysis: string | null;
}

export interface ArbLeg {
  bookmaker: string;
  outcome: string;
  odds: number;
  /** Suggested stake for this leg (scripts/find-arbs.js, default total 100). */
  stake?: number;
  /**
   * SportyBet booking ids, captured by `scripts/find-arbs.js`. Present on SportyBet legs only;
   * POST them to `/api/arbs/share` to get a share code.
   */
  sportybet?: {
    eventId: string;
    marketId: string;
    outcomeId: string;
    specifier: string;
  } | null;
  /** Deep link to the match/market on the bookmaker's site. */
  url?: string;
  /** BetBoro legs only: the same match on Betano, which shares BetBoro's ids and often pays more. */
  betanoUrl?: string;
}

export interface ArbOpportunity {
  /** Shared Sportradar id, e.g. "sr:match:72221344". */
  eventId?: string;
  home: string;
  away: string;
  tournament: string;
  /** Epoch milliseconds. */
  kickoff: number;
  market: string;
  profitPct: number;
  legs: ArbLeg[];
  /** Extra caveat, e.g. "Draw = both stakes refunded". */
  note?: string;
  /** Set if find-arbs.js flags the market for rule verification (e.g., Corners). */
  needsRuleReview?: boolean;
  warning?: string;
}

/** One leg of a tracked arb, with the prices it traded at over time. */
export interface ArbHistoryLeg {
  bookmaker: string;
  outcome: string;
  stake?: number | null;
  /** First price seen for this leg (null when the leg was first seen after kickoff). */
  openOdds?: number | null;
  /** Price on the most recent run (always a pre-kickoff price). */
  lastOdds: number;
  /** Last price before kickoff, frozen once the match started. */
  finalOdds?: number | null;
  /** Deep link to the match/market on the bookmaker's site (if added to history). */
  url?: string;
}

/** An arb the scanner has seen at any point, kept after kickoff for the Past Arbs table. */
export interface ArbHistoryRecord {
  key: string;
  eventId?: string | null;
  home: string;
  away: string;
  tournament?: string | null;
  /** Epoch milliseconds. */
  kickoff: number;
  market: string;
  note?: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  /** Profit % when the arb was first detected. */
  openProfitPct: number;
  /** Best profit % ever seen for this arb. */
  peakProfitPct: number;
  /** Most recent profit %. */
  profitPct: number;
  /** Profit % at the last pre-kickoff price, set once the match starts. */
  finalProfitPct?: number | null;
  legs: ArbHistoryLeg[];
  /** Set if find-arbs.js flags the market for rule verification (e.g., Corners). */
  needsRuleReview?: boolean;
  warning?: string;
}

/** Static snapshot written by the arbitrage scanner to `public/arbs.json`. */
export interface ArbsPayload {
  generatedAt?: string;
  /** 1 = real odds; anything else means the file was generated in --boost test mode. */
  boostApplied?: number;
  boostTarget?: string | null;
  arbs: ArbOpportunity[];
  /** Every arb tracked recently, including ones whose match has already started. */
  history?: ArbHistoryRecord[];
}

/**
 * Payload served by `/api/matches` (KV) or `/matches.json`, produced by
 * `scripts/build-match-feed.js`.
 */
export interface SnapshotData {
  status: "success";
  date: string;
  generated_at?: string;
  match_count: number;
  matches: Match[];
}

/* ------------------------------------------------------------------ *
 * Wallets + simulation mode (/api/wallets)
 * ------------------------------------------------------------------ */

/** One bookmaker wallet. `isSimulation` mirrors the `is_simulation` column. */
export interface Wallet {
  id: string;
  name: string;
  bookmaker: string;
  balance: number;
  currency: string;
  isSimulation: boolean;
  updatedAt: string | null;
}

/** Sum of wallet balances minus the stakes locked in active bets for the same mode. */
export interface LiquiditySummary {
  currency: string;
  /** Cash in the bookie wallets. Stakes are debited when a bet is logged. */
  totalBalance: number;
  /** Stakes still at risk in unsettled bets — already deducted from `totalBalance`. */
  staked: number;
  /** Deployable right now: equal to `totalBalance`, since pending stakes are already paid. */
  available: number;
}

/** Deposit/withdrawal totals for the current mode. */
export interface CashFlowSummary {
  count: number;
  deposited: number;
  withdrawn: number;
  net: number;
  bookies: number;
}

/** One deposit or withdrawal. */
export interface WalletTransfer {
  id: string;
  walletId: string | null;
  bookie: string;
  kind: "deposit" | "withdrawal";
  type:
    | "BOOKIE_TRANSFER"
    | "CAPITAL_INJECTION"
    | "PROFIT_WITHDRAWAL"
    | "TRANSFER_TO_MOMO"
    | "TRANSFER_TO_BOOKIE"
    | "INITIAL_DEPOSIT";
  amount: number;
  createdAt: string;
}

export interface TransfersPayload {
  simulation: boolean;
  transfers: WalletTransfer[];
  totals: {
    count: number;
    deposited: number;
    withdrawn: number;
    net: number;
  };
}

/** One bookie's account health: cash in/out and the betting result behind the balance. */
export interface BookieStat {
  bookie: string;
  /** Cash currently in the bookie account. */
  balance: number;
  deposited: number;
  withdrawn: number;
  /** Deposited minus withdrawn. */
  netFunding: number;
  /** Mug bets placed (settled plus still open). */
  muggyBets: number;
  muggyStaked: number;
  /** Settled mug-bet net profit; negative is the normal camouflage cost. */
  muggyPnl: number;
  /** Settled arb/free-bet result earned from this bookie. */
  arbPnl: number;
  /** Settled bookie result: balance + open stakes + withdrawn - deposited. */
  accountPnl: number;
  /** Stakes debited but not settled yet (arbs and mug bets alike). */
  openStaked: number;
  /** Last 30 days of bets at this bookie, as its traders would see them. */
  pattern: BookiePattern;
}

export interface BookiePattern {
  arbBets: number;
  mugBets: number;
  freeBets: number;
  /** Arbs as a % of all bets here in the window; null with none. */
  arbShare: number | null;
  /** Days (UTC) with an arb here but no mug bet here. */
  uncoveredDays: number;
  /** When the last mug bet here was placed (ISO), or null. */
  lastMugAt: string | null;
  /** Arb share over 80%, or any arb day without a mug bet. */
  warn: boolean;
}

export interface BookieStatsPayload {
  simulation: boolean;
  currency: string;
  bookies: BookieStat[];
  totals: Omit<BookieStat, "bookie" | "netFunding" | "pattern">;
}

/** One column of the monthly scoreboard: settled, non-cancelled History rows of one kind. */
export interface MonthlyColumn {
  bets: number;
  won: number;
  lost: number;
  staked: number;
  profit: number;
}

export interface MonthlyRow {
  /** "2026-12" (UTC calendar month). */
  month: string;
  /** True for the month in progress. */
  current: boolean;
  arb: MonthlyColumn;
  free: MonthlyColumn;
  mug: MonthlyColumn;
  /** Arb + free-bet + mug-bet profit. */
  left: number;
  /** Mug cost as a share of arb profit (%), as Bookie Health's Cover; null with no arb profit. */
  mugCover: number | null;
}

export interface MonthlyScoreboardPayload {
  simulation: boolean;
  months: MonthlyRow[];
  openMugBets: { bets: number; staked: number };
}

/** One bookie in today's mug-bet plan (`/api/mug-bets/plan`). */
export interface MugPlanBookie {
  bookie: string;
  /** Arbs placed on this bookie today, open or settled. */
  arbs: number;
  /** Their locked-in profit (settled ones: the real result). */
  arbProfit: number;
  /** Mug bets already placed on this bookie today. */
  mugsToday: number;
  /** Suggested mug stake, or null when there was no arb profit today. */
  stake: number | null;
}

export interface MugPlanPayload {
  simulation: boolean;
  from: string;
  to: string;
  sharePct: number;
  minStake: number;
  bookies: MugPlanBookie[];
}

export interface WalletsPayload {
  /** True when these rows came from `is_simulation = 1`. */
  simulation: boolean;
  currency: string;
  wallets: Wallet[];
  liquidity: LiquiditySummary;
  /** Mobile-money wallet: bankroll not sitting in a bookie account. */
  cashReserve: number;
  /** Lifetime realized profit after subtracting `PROFIT_WITHDRAWAL` transactions. */
  totalProfit: number;
  /** SUM(net_profit) settled today (UTC). */
  dailyProfit: number;
  cashFlow: CashFlowSummary;
  /** Lifetime amount withdrawn via profit takes. */
  profitTaken: number;
  /** Whether trading has started for this mode, so the bankroll can no longer be edited. */
  activity: {
    activeBets: number;
    settledHistory: number;
    started: boolean;
  };
  /** Bookies with money in play; hints skip them until the stakes settle. */
  pendingSettlement: {
    windowHours: number;
    bookies: string[];
  };
  /** Cash locked in unsettled bets per bookie, so a profit take only releases the free part. */
  locked: Array<{ bookie: string; locked: number }>;
}

/** One mug bet: a small single on a real match, kept to keep the account looking human. */
export interface MugBet {
  id: string;
  bookie: string;
  eventName: string;
  stake: number;
  odds: number;
  status: "open" | "won" | "lost";
  payout: number;
  createdAt: string;
  settledAt: string | null;
}

export interface MugTotals {
  count: number;
  open: number;
  staked: number;
  returned: number;
  /** Stakes out minus payouts back — what the habit has cost. */
  net: number;
}

export interface MugBetsPayload {
  simulation: boolean;
  mugBets: MugBet[];
  totals: MugTotals;
}

/** Result of POST /api/wallets/cash-out (a profit take out of the bookie wallets). */
export interface CashOutResult extends WalletsPayload {
  cashOut: {
    total: number;
    bookies: Array<{ bookie: string; amount: number }>;
    /** Cash left in the wallets after the take, which the bankroll guard keeps in bounds. */
    portfolio: number;
  };
}

/** Result of POST /api/wallets/recycle. */
export interface RecycleResult extends WalletsPayload {
  recycle: {
    amount: number;
    from: string;
    to: string;
    fromBalance: number;
    toBalance: number;
  };
}

/* ------------------------------------------------------------------ *
 * Ledger (POST /api/active-bets) — one two-leg arb in `active_bets`
 * ------------------------------------------------------------------ */

export interface LogArbLegInput {
  name: string;
  /** Which side this bookie holds, e.g. "Over 6.5" or "Under 6.5". */
  selection?: string | null;
  odds: number;
  stake: number;
}

export interface LogArbInput {
  eventName: string;
  /** The `active_bets` table stores exactly two legs (bookie A and bookie B). */
  legs: [LogArbLegInput, LogArbLegInput];
  simulation: boolean;
  /** Which sport the bet belongs to; only mug bets pick it in the UI. */
  sport?: BetSport;
  /** Epoch milliseconds, taken from the arb feed so the card shows the match start. */
  kickoff?: number;
  /** Sportradar fixture id, so live scores can be matched back to this bet. */
  srEventId?: string | null;
  /** Form that logged the row: a two-leg arb (default), a muggy acca or a free bet. */
  kind?: BetKind;
}

/** Which form logged an `active_bets` row. */
export type BetKind = "arb" | "muggy" | "free";

/** Sport a ledger row belongs to; mug bets choose it, everything else is football. */
export type BetSport = "football" | "horse-racing";

export interface LogArbResult {
  id: string;
  eventName: string;
  kind: BetKind;
  /** True for a free bet: the stake on leg A is fictitious and was never debited. */
  isFreeBet: boolean;
  /** Recomputed server-side from the saved stakes and prices. */
  profitPercent: number;
  /** Real cash outlay: the hedge stake only for a free bet. */
  totalStake: number;
  kickoff: number | null;
  simulation: boolean;
  legs: LogArbLegInput[];
}

export interface ActiveBetLegRecord {
  name: string;
  /** Which side this bookie holds, e.g. "Over 6.5"; null for rows logged before it was stored. */
  selection: string | null;
  odds: number;
  stake: number;
}

/** One unsettled row from `active_bets`. */
export interface ActiveBetRecord {
  id: string;
  eventName: string;
  /** 'arb' from the Arbs page, 'muggy' for a muggy acca, 'free' for a free bet. */
  kind: BetKind;
  /** Sport badge shown beside the event name. */
  sport: BetSport;
  /** Free bet: leg A is the free stake (never debited) and leg B is the real hedge. */
  isFreeBet: boolean;
  legA: ActiveBetLegRecord;
  legB: ActiveBetLegRecord;
  profitPercent: number;
  createdAt: string | null;
  /** Match kickoff in epoch ms; null for bets logged before it was stored. */
  kickoff: number | null;
  /** Sportradar fixture id, matched against the live-scores feed. */
  srEventId: string | null;
  isSimulation: boolean;
}

export interface ActiveBetsPayload {
  simulation: boolean;
  activeBets: ActiveBetRecord[];
}

/** One in-play fixture from the live-scores Worker. */
export interface LiveMatch {
  /** Sportradar id, e.g. "sr:match:73835744"; matches `Match.sr_id`. */
  eventId: string;
  home: string;
  away: string;
  /** "Not start" | "H1" | "HT" | "H2" | "Ended" as reported by SportyBet. */
  matchStatus: string;
  /** "home:away", e.g. "2:1"; null before the first goal. */
  score: string | null;
  /** Elapsed clock as "MM:SS". */
  playedSeconds: string | null;
  period: string | null;
  /** 0 = not started, 1 = live, 4 = ended. */
  status: number;
  startTime: number;
}

/** A final score the Worker resolved for a match the user has a bet on. */
export interface FinishedMatch {
  eventId: string;
  home: string;
  away: string;
  score: string | null;
  matchStatus: string;
  status?: number;
  startTime?: number;
  /** Epoch ms when the result was first seen; used to prune old entries. */
  finishedAt?: number;
}

export interface LiveScoresPayload {
  /** Epoch ms of the last write of any kind. */
  generatedAt: number;
  /** Epoch ms of the last successful live scrape; the client ignores older `live` data. */
  liveAt: number;
  /** Epoch ms the `live` clocks were read at; the client extrapolates from here. */
  serverNow: number;
  live: LiveMatch[];
  finished: FinishedMatch[];
}

/** One bet the ledger can offer to settle, with the score that decided it. */
export interface SettlementQueueItem {
  betId: string;
  eventName: string;
  srEventId: string;
  home: string;
  away: string;
  finalScore: string;
  matchStatus: string;
}

export interface SettlementQueuePayload {
  simulation: boolean;
  items: SettlementQueueItem[];
}

/** How a bet left the active ledger. `loss` is a mug bet that simply lost — no money returns. */
export type SettlementOutcome = "win" | "loss" | "void" | "cashout" | "cancelled";

/** A finished (or called-off) match behind an open arb, from GET /api/arb-results. */
export interface ArbResult {
  activeBetId: string;
  state: "final" | "called-off" | "pending" | "no-result";
  /** 90-minute score, when final. */
  home?: number;
  away?: number;
  /** Half-time score, when SportyBet gives it. */
  h1Home?: number | null;
  h1Away?: number | null;
}

export interface ArbResultsPayload {
  simulation: boolean;
  results: ArbResult[];
}

export type SlipVerdict = "won" | "lost" | "void" | "pending" | "unknown";

/** One leg of an open SmartACCA slip or fan bet, graded from SportyBet's final score. */
export interface SlipResultLeg {
  home: string;
  away: string;
  selection: string;
  odds: number;
  /** null while the match is still to play or not looked up yet. */
  result: "won" | "lost" | "void" | "ungraded" | "unknown" | null;
  /** Final score as "home-away", once known. */
  score: string | null;
}

export interface SlipResult {
  activeBetId: string;
  bookie: string;
  stake: number;
  odds: number;
  /** A weekend fan bet rather than a SmartACCA slip. */
  fan: boolean;
  verdict: SlipVerdict;
  /** What the bookie should pay back: set for won and void. */
  payout: number | null;
  legs: SlipResultLeg[];
}

/** GET /api/smart-acca/results */
export interface SlipResultsPayload {
  simulation: boolean;
  slips: SlipResult[];
}

export interface SettleBetRequest {
  simulation: boolean;
  outcome: SettlementOutcome;
  /** Normal win: the winning leg. Cash out: the bookie you cashed out on. */
  winner?: "a" | "b";
  /** Win only: the amount the bookie paid back, used by muggy accas instead of stake × odds. */
  payoutAmount?: number;
  /** Void only: which leg(s) were cancelled. */
  voided?: "a" | "b" | "both";
  /** Void with one leg cancelled: what happened to the live leg. */
  remaining?: "won" | "lost" | "cashed";
  /** Required for a cash out, or for a void whose live leg was cashed out. */
  cashOutAmount?: number;
}

export interface SettlementCredit {
  bookie: string;
  amount: number;
}

/** Result of DELETE /api/active-bets/:id — the bet was cancelled and both stakes refunded. */
export interface CancelBetResult {
  id: string;
  /** Zero-profit `history` row written to keep the audit trail. */
  historyId: string;
  eventName: string;
  simulation: boolean;
  refunded: SettlementCredit[];
  totalRefunded: number;
}

/** Result of POST /api/active-bets/:id/settle. */
export interface SettleBetResult {
  id: string;
  eventName: string;
  settlementType: SettlementOutcome;
  winningBookie: string | null;
  credits: SettlementCredit[];
  netProfit: number;
  simulation: boolean;
}

/* ------------------------------------------------------------------ *
 * History (GET /api/history)
 * ------------------------------------------------------------------ */

/** One settled arb from the `history` table. */
export interface HistoryEntry {
  id: string;
  eventName: string;
  /** `muggy` rows are single-leg mug bets, so they show no Bookie A / Bookie B. */
  kind: BetKind;
  /** Sport badge shown beside the event name. */
  sport: BetSport;
  winningBookie: string | null;
  /** Null only for rows settled before `history` stored leg details. */
  bookieAName: string | null;
  bookieBName: string | null;
  totalStake: number;
  netProfit: number;
  settledAt: string;
  /** Match kickoff in epoch ms; null for rows settled before kickoff was stored. */
  kickoff: number | null;
  /** `void` and `cashout` rows are badged in the History table. */
  settlementType: SettlementOutcome;
}

export interface HistoryTotals {
  /** Stakes currently tied up in `active_bets`. */
  activeOutlay: number;
  /** Stakes settled since Monday. */
  historyOutlay: number;
  outlayThisWeek: number;
}

export interface HistoryPayload {
  simulation: boolean;
  entries: HistoryEntry[];
  totals: HistoryTotals;
  /** Mug bets in the same window — kept apart from the arb entries above. */
  mugBets: MugBet[];
  mugTotals: MugTotals;
}

/* ------------------------------------------------------------------ *
 * Bet builder (POST /api/bet-builder/extract)
 * ------------------------------------------------------------------ */

/** One selection as transcribed from a betslip screenshot. */
export interface ExtractedLeg {
  rowIndex: number;
  /** Verbatim text of the row, useful when a match could not be resolved. */
  rawText?: string;
  home: string | null;
  away: string | null;
  leagueHint?: string | null;
  kickoffHint?: string | null;
  market: string;
  selection: string;
  odds: number | null;
}

/** Deep links for one fixture, on the two books a slip can be loaded into. */
export interface BetslipLinks {
  sportybet: string | null;
  betboro: string | null;
}

interface BetBuilderHit {
  leg: ExtractedLeg;
  match: Match;
  /** 0..1 overall score (team names + odds). */
  confidence: number;
  teamScore: number;
  oddsScore: number | null;
  /** True when the slip printed the teams in the opposite order to the feed. */
  flipped: boolean;
  links: BetslipLinks;
}

/** One selection for the BetBoro betslip, filled by the `Oddtor` extension. */
export interface BetBoroSlipLeg {
  /** BetBoro fixture deep link. */
  url: string;
  /** BetBoro market card, e.g. "Over/Under 2.5 Goals". */
  market: string;
  /** Outcome tile inside that card, e.g. "Over". */
  outcome: string;
  /** Price printed on the slip, when it had one. */
  odds: number | null;
  /** Human label for the panel/log. */
  label: string;
}

/** SportyBet booking payload for one leg; POSTed to `/api/bet-builder/share` to mint a slip link. */
export interface SportyBetBooking {
  eventId: string;
  marketId: string;
  outcomeId: string;
  specifier: string;
}

/** A leg resolved to exactly one fixture. */
export interface MatchedLeg extends BetBuilderHit {
  status: "matched";
  /** Present when this leg can be loaded into a SportyBet slip. */
  booking?: SportyBetBooking | null;
}

/** A possible fixture offered for a leg that could not be resolved automatically. */
export interface MatchedCandidate extends BetBuilderHit {
  status: "candidate";
}

export type UnresolvedReason =
  | "missing-teams"
  | "no-candidates"
  | "low-confidence"
  | "ambiguous";

export interface UnresolvedLeg {
  leg: ExtractedLeg;
  reason: UnresolvedReason;
  /** Up to three closest fixtures, best first. Empty when nothing plausible was found. */
  candidates: MatchedCandidate[];
}

export interface BetBuilderResponse {
  bookmaker: string | null;
  warnings: string[];
  matched: MatchedLeg[];
  unresolved: UnresolvedLeg[];
  /** SportyBet booking link that loads every mapped selection into the betslip. */
  sportybetAccaUrl?: string | null;
  sportybetAccaCode?: string | null;
  /** Why the SportyBet betslip is missing legs, partial, or could not be built at all. */
  sportybetAccaWarning?: string | null;
  /** Selections the extension can click into a BetBoro betslip. */
  betboro?: {
    legs: BetBoroSlipLeg[];
    /** Matched legs BetBoro has no market mapping for. */
    skipped: number;
  } | null;
  /** True when the extraction came from the KV cache. */
  cached?: boolean;
  stats?: {
    legs: number;
    matched: number;
    unresolved: number;
    fixtures: number;
    /** Selections SportyBet accepted for the share code. */
    bookable?: number;
    /** Selections BetBoro can take. */
    betboroBookable?: number;
  };
}