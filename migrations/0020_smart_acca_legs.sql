-- SmartACCA "Past picks": the legs SmartACCA shortlisted each morning, whether or not they were
-- bet, graded later from SportyBet's final score.
--
-- These are predictions, not bets: no stake, no wallet and no REAL/SIMULATION mode. The ledger
-- never reads this table.
CREATE TABLE IF NOT EXISTS smart_acca_legs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- UTC date of the morning snapshot (yyyy-mm-dd).
  day TEXT NOT NULL,
  -- Position in SmartACCA's shortlist (1 = strongest).
  shortlist_rank INTEGER NOT NULL,
  -- 1-4 when the leg was in the day's 4-fold (its top 2 are the double, top 3 the treble).
  pick_rank INTEGER CHECK (pick_rank IS NULL OR pick_rank BETWEEN 1 AND 4),
  event_id TEXT NOT NULL,
  market_id TEXT NOT NULL,
  outcome_id TEXT NOT NULL,
  specifier TEXT NOT NULL DEFAULT '',
  home TEXT NOT NULL,
  away TEXT NOT NULL,
  league TEXT,
  label TEXT NOT NULL,
  kickoff_at INTEGER NOT NULL,
  -- Win chance (0-1) from bookmaker prices with the margin removed, and SportyBet's price.
  probability REAL NOT NULL CHECK (probability > 0 AND probability < 1),
  odds REAL NOT NULL CHECK (odds > 1),
  -- Groq's review: 1 keep, 0 drop, NULL when the review did not run.
  groq_keep INTEGER CHECK (groq_keep IS NULL OR groq_keep IN (0, 1)),
  groq_reason TEXT,
  -- NULL until graded.
  result TEXT CHECK (result IS NULL OR result IN ('won', 'lost', 'void', 'ungraded')),
  score TEXT,
  graded_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS smart_acca_legs_pick_idx
  ON smart_acca_legs (day, event_id, market_id, outcome_id, specifier);

CREATE INDEX IF NOT EXISTS smart_acca_legs_pending_idx
  ON smart_acca_legs (result, kickoff_at);
