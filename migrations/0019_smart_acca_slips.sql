-- SmartACCA track record: one row per slip logged from the extension.
--
-- The result is not stored here. It is read from History when the linked active bet is settled
-- or cancelled: History keeps the bet's event name and `logged_at` = the bet's `created_at`, so
-- the ledger code needs no change and a slip can never disagree with the ledger.
CREATE TABLE IF NOT EXISTS smart_acca_slips (
  id TEXT PRIMARY KEY,
  active_bet_id TEXT NOT NULL,
  is_simulation INTEGER NOT NULL CHECK (is_simulation IN (0, 1)),
  event_name TEXT NOT NULL,
  bet_created_at TEXT NOT NULL,
  bookie TEXT NOT NULL,
  stake REAL NOT NULL CHECK (stake > 0),
  combined_odds REAL NOT NULL CHECK (combined_odds > 1),
  -- Chance every leg wins (0-1), from bookmaker prices with the margin removed.
  acca_probability REAL CHECK (acca_probability IS NULL OR (acca_probability > 0 AND acca_probability < 1)),
  reviewed INTEGER NOT NULL DEFAULT 0 CHECK (reviewed IN (0, 1)),
  -- JSON array: home, away, market, selection, odds, probability (0-1), kickoffAt, eventId.
  legs TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS smart_acca_slips_bet_idx
  ON smart_acca_slips (active_bet_id, is_simulation);

CREATE INDEX IF NOT EXISTS smart_acca_slips_mode_idx
  ON smart_acca_slips (is_simulation, created_at DESC);
