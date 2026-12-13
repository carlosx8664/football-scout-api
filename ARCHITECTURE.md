# ARCHITECTURE.md — football-scout-api ("Oddtor")

> Arbitrage + odds intelligence dashboard for Ghanaian bookmakers, with a full wallet/ledger
> simulation layer. Last reviewed: 2026-10-30.

## 1. App Overview

The app has three jobs:

1. **Odds aggregation** — scrapes four bookmakers (SportyBet, MSport, BetBoro, 1xBet), merges
   them into one fixture feed, and serves it as a match grid with best prices
   per outcome.
2. **Arbitrage detection** — cross-references every bookmaker pair on every shared fixture, across
   1X2, Double Chance, Draw No Bet, Over/Under, BTTS, Asian Handicap, Corners, Bookings and more,
   and surfaces opportunities where the combined implied probability is < 100%. Alerts go to
   Telegram and Web Push.
3. **Bankroll / ledger simulation** — a four-to-six wallet bookmaker model where you log arbs,
   debit stakes, settle results (win / void / cash-out / cancel), track profit, rebalance capital,
   and record human-looking deposits and withdrawals so real accounts don't look automated.

A "simulation mode" toggle keeps a complete parallel set of simulated wallets and bets, isolated
from real data by an `is_simulation` flag on every table.

## 2. Tech Stack

| Layer | Technology |
| --- | --- |
| UI | React 19 + TypeScript, Vite 8, React Router 7, hand-written CSS (no UI framework) |
| Hosting | Cloudflare Pages with Pages Functions (`functions/`) |
| Storage | Cloudflare **KV** (odds feeds, caches) + Cloudflare **D1** (SQLite: wallets, ledgers) |
| Scraping | Node 20 `fetch` against each bookie's public JSON API (BetBoro also over its WebSocket) |
| Scheduling | Cloudflare Cron Worker → GitHub Actions `workflow_dispatch` (every 15 min) |
| Alerts | Telegram Bot API + Web Push (VAPID, `web-push`) |
| AI | Free-tier vision (Gemini primary, OpenRouter fallback) for betslip OCR; DeepSeek only in the disabled match-analysis endpoint |
| Lint | Oxlint |
| ⚠️ Not used | **React Native** — this is a web-only SPA. No mobile app exists. |

## 3. Core Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│ GitHub Actions: odds-refresh.yml  (dispatched every 15 min)         │
│                                                                     │
│  fetch-odds.js ───→ data/*.json ─→ find-arbs.js ─→ public/arbs.json │
│                                         │            data/arbs-     │
│                                         │            history.json  │
│  build-match-feed.js ─→ public/matches.json                         │
│                                         │                           │
│  Telegram alert + Web Push (VAPID) ─────┘                           │
│                                         │                           │
│  KV PUT: feed-matches, feed-arbs, feed-arbs-history                 │
└─────────────────────────────────────────┼───────────────────────────┘
                                          ▼
                                   Cloudflare KV
                                          ▲  reads
┌─────────────────────────────────────────┴───────────────────────────┐
│ Cloudflare Pages                                                    │
│                                                                     │
│  React SPA (src/)  ──fetch──→  Pages Functions (functions/api/)      │
│      /arbs, /wallets                        │                       │
│                                             ├─→ KV (feeds, caches)  │
│                                             ├─→ D1 (wallets,        │
│                                             │      active_bets,     │
│                                             │      history, …)      │
│                                             └─→ External APIs       │
│                                                 (DeepSeek,          │
│                                                  football-data.org, │
│                                                  SportyBet booking)  │
└─────────────────────────────────────────────────────────────────────┘
```

**Dispatch path:** Cloudflare Cron Worker (`workers/dispatch-trigger/`) fires `*/15 * * * *` and
POSTs to GitHub's `workflow_dispatch` API. `odds-refresh.yml` has no `schedule:` of its own, so a
run can never be duplicated; a `concurrency` group guards against overlap.

**Client fallback chain:** `/api/matches` → `/matches.json`; `/api/arbs` → `/arbs.json` (only when
the static snapshot is under 30 min old and non-empty). A deployment without KV data still renders.

**Circuit breaker:** before publishing, the workflow compares the new match count against the live
KV feed and skips the `feed-matches` upload if the new run has less than half as many matches
(arb feed is still published).

## 4. Major Components

### Frontend — `src/`

| File / folder | Role |
| --- | --- |
| `main.tsx` | Provider stack: `SimulationProvider → BankrollProvider → NotificationProvider → App`; registers `public/sw.js` (production only) for app-shell caching |
| `App.tsx` | Route switch (`/`, `/arbs`, `/wallets`), snapshot loading, league filter |
| `types.ts` | All shared payload/record types (matches, arbs, wallets, bets, history, mug bets, push) |
| `lib/api.ts` | Match/arb feed fetchers with fallbacks; SportyBet share-code POST |
| `lib/bets.ts` | Log arb, fetch active bets, settle, cancel |
| `lib/wallets.ts` | Wallets, balances, transfers, cash flow, `refreshWallets`, `formatGhs`/`formatAmount`, 50-GHS step helpers |
| `lib/history.ts` | Date-range presets + settled-arb fetch |
| `lib/bankroll.ts` | Bankroll plan math (`computePlan`), floor-to-50 per-bookie split (`splitPerWallet`), balance-anchored mug tax (`mugStakeFor`: 1% daily / 2.5% weekend, snapped to 10), selected bookies (`selectedBookies`/`hasSplit`), localStorage persistence |
| `lib/notifications.ts` | Alert rule engine, dedupe windows, cool-downs, persistence |
| `lib/mugBets.ts`, `lib/push.ts`, `lib/cooldown.ts`, `lib/simulation.ts` | Feature clients/state |
| `components/Header.tsx` | Logo, nav (Arbs · Wallets), install-app button, simulation toggle, notifications bell, best-arb badge |
| `components/ArbsTable.tsx` | Live + past arb tables, persisted bookmaker filtering, stake scaling/rounding, Ledger checkbox → log arb, rows whose arb is already in Active Bets deepened (`arb-row-bet`) and locked |
| `components/LogArbModal.tsx` | Pre-filled editable stakes, per-bookie available balance, save to `active_bets` |
| `components/WalletsDashboard.tsx` | `/wallets` layout + single owner of `GET /api/wallets`; wires all wallet panels |
| `components/BankrollPlan.tsx` | Bankroll/stake plan split across the selected bookies, per-bookie target, daily mug tax (1% of a bookie balance, snapped to 10) and weekend anchor (2.5%), Momo card (plan leftover + net transfers) with **Deposit to MOMO**, float warning, **Reset** (bankroll locks once the cycle has an active bet or settled history) |
| `components/WalletsPanel.tsx` | Live plan split per bookie (bankroll ÷ selected bookies, floored to 100; 0 when unselected), actual-balance portfolio/available cards, selection locked while an arb is in play, Top up / Withdraw prompts validated against Momo |
| `components/RebalancingHints.tsx` | Per-bookie gauges for the selected bookies: name, % of the plan target, progress bar (red well below target, amber near, green at/above) and live balance |
| `components/ActiveBetsLedger.tsx` | Right column: 2 bets per page, Settle + Remove |
| `components/SettleBetModal.tsx` | Settlement wizard: Normal Win / Void / Cash Out |
| `components/CashFlowPanel.tsx` | Deposit/withdrawal ledger (incl. each bookie's opening deposit) with deposited/withdrawn totals and the live planned-deposit figure |
| `components/BookieHealthPanel.tsx` | Per-bookie account health: deposits, withdrawals, mug bets, mug cover % (mug cost ÷ arb profit; amber <15%, green 20–35%), muggy P/L, arb P/L, in-play stakes and settled Account P/L (balance + open stakes + withdrawn − deposited) from `GET /api/wallets/bookie-stats` |
| `components/WalletsHistory.tsx` | `/wallets/history` page: settled history full width, no right sidebar |
| `components/HistoryLedger.tsx` | Settled arbs grouped by day, Today/Yesterday/This Week/This Month presets, 20/50/100 rows per page with Prev/Next paging (the table grows to fit, the page column scrolls), weekly outlay, Void/Cash-Out badges |
| `components/MugBetsPanel.tsx` | Tabbed mug-bet entry: **Muggy Acca** (bookie, sport — football or horse racing, stake auto-filled at 1% of that bookie's balance, odds) and **Free Bet** (free-bet leg with odds/stake/outcome, hedge leg with bookie/odds/stake/outcome, plus an outcome note like "Home Win (Free) vs X2 (Hedge)") — both log to `active_bets` |
| `components/ArbCalculator.tsx` | Standalone stake calculator |
| `components/NotificationBell.tsx` + `NotificationProvider.tsx` | Inbox UI + alert engine |
| `components/PushToggle.tsx`, `SimulationToggle.tsx` | Small global toggles |
| `components/Sidebar.tsx`, `MainFeed.tsx`, `RightSidebar.tsx`, `LeagueTable.tsx`, `BestArbBadge.tsx`, `RecycleCooldown.tsx`, `Toast.tsx` | Feed, standings, misc |
| `components/LoadingOverlay.tsx` | Full-screen solid overlay (`message` prop) shown on first boot; fades in ≤120ms and stays static under `prefers-reduced-motion` |
| `components/InstallPrompt.tsx` | "Install" button driven by `beforeinstallprompt`; hidden when already running standalone |
| `styles/base.css` | Design tokens |

#### PWA shell

`public/manifest.json` (name/short name `Oddtor`, `display: standalone`, brand `#d324fc`) plus the manifest/`theme-color`/`apple-touch-icon` tags in `index.html` make the dashboard installable. `public/sw.js` caches the shell (navigations network-first with a cached `/` fallback, static assets stale-while-revalidate, `/api/*` never cached) in addition to handling push notifications. Icons `public/icon-192.png` and `public/icon-512.png` are referenced by the manifest and are not generated by the build.

### Backend — `functions/api/` (Cloudflare Pages Functions)

| Endpoint | Purpose |
| --- | --- |
| `matches.js` | `GET` — KV `feed-matches`, 404 until the workflow has run |
| `arbs.js` | `GET` — KV `feed-arbs`, 404 until populated |
| `arbs/share.js` | `POST` — SportyBet booking codes → share URL |
| `analysis.js` | `GET` — DeepSeek match preview w/ live search, KV-cached 6 h |
| `standings.js` | `GET` — league table via football-data.org, KV-cached 30 min |
| `bet-builder/extract.js` | `POST` — betslip screenshot → matched legs, SportyBet share code + BetBoro fixture links (KV cache by image hash) |
| `wallets.js` | `GET` — wallets, liquidity, profit, cash-flow totals, pending-settlement bookies |
| `wallets/[id].js` | `PATCH` balance · `DELETE` (not used by UI) |
| `wallets/[id]/transfers.js` | `POST` — deposit/withdrawal with no amount cap and no rate limit (top-up limited by the Momo reserve, withdrawal by the balance); moves the Momo reserve the other way |
| `wallets/refresh.js` | `POST` — **Start afresh**: wipes bets/history/cash-flow, funds only the selected bookies (logging their opening deposits), zeroes the rest, seeds the Momo reserve with the unallocated leftover |
| `wallets/cash-out.js` | `POST` — profit withdrawal: per-bookie amounts capped at `balance − locked`, remaining lifetime profit and the bankroll floor, logged as `PROFIT_WITHDRAWAL` |
| `wallets/recycle.js` | `POST` — move capital bookie → bookie (one withdrawal + one deposit, atomic); My Wallets "Move between bookies", then the 15-minute cool-down |
| `wallets/committed-float.js` | `GET` — free cash vs stakes parked on unsettled bets, per bookie, plus a release schedule by kickoff date |
| `transfers.js` | `GET` — cash-flow ledger + totals |
| `transfers/[id].js` | `DELETE` — reverses a `CAPITAL_INJECTION`: deletes the ledger row and takes the amount back out of the MOMO reserve (refused if the cash has already moved to bookies) |
| `active-bets.js` | `GET` list · `POST` log (`kind`: arb / muggy / free; a free bet only debits the hedge; the "muggy acca per bookie today" arb gate is disabled by `MUG_GATE_ENABLED = false`) |
| `active-bets/[id].js` | `DELETE` — cancel + refund both stakes + zero-profit `cancelled` history row |
| `active-bets/[id]/settle.js` | `POST` — win / void / cash-out settlement with credits batch |
| `history.js` | `GET` — settled arbs by date range + weekly outlay |
| `mug-bets.js`, `mug-bets/[id]/settle.js` | Legacy `mug_bets` ledger (the UI now logs mug bets through `active-bets.js`) |
| `push/key.js`, `subscribe.js`, `unsubscribe.js`, `_store.js` | Web Push VAPID key + KV subscription store |

### Shared — `shared/`

| File | Role |
| --- | --- |
| `wallets.js` | **Central D1 access**: mode parsing, `ensureWallets`, liquidity, cash flow, pending settlement, `walletPayload` |
| `deeplinks.js` | Bookmaker names, `BOOKMAKERS` list, per-bookie URL builders + search fallbacks, market pre-selection (`?marketId=&outcomeId=&specifier=`, SportyBet only) |
| `teams.js` | `normalizeTeam` — strips FC/SC/United/City/… for cross-bookie name matching |
| `onexbet.js` | 1xBet: ties its matches to SportyBet's `sr:match` ids (kickoff ±10 min + both teams, ambiguous dropped), price codes → arb keys (1X2, DC, goals, BTTS, "Cards" as bookings, corners), match-page links |
| `leagues.js` | Single source of truth for the 16 tracked leagues |
| `arb-key.js` | Stable arb identity shared by scanner, push sender and UI |
| `mug-bets.js` | Mug-bet row mapping + totals |
| `sportybet.js`, `betslip-prompt.js`, `betslip-match.js`, `betslip-betboro.js`, `vision.js` | Booking API, vision prompt, leg matching, BetBoro slip mapper, free-tier vision adapters |

### Scripts — `scripts/`

`fetch-odds.js` (SportyBet/MSport/BetBoro/1xBet; MSport bookings and corners from its match pages; 1xBet league listings plus match pages for Cards and Corners) · `find-arbs.js` (scanner + explicit SportyBet
Over/Under mapping + history + Telegram +
push) · `build-match-feed.js` · `push-notify.js` (Web Push fan-out) · `generate-vapid-keys.js` ·
plus debug/probe utilities (`probe-betboro.js`, `debug-sportybet-markets.js`, `check-*.js`,
`test-scroll.js`, `arb-scraper.js`, `parse-betslip.js`, `vision-models.js`).

### Database — `migrations/`

| File | Contents |
| --- | --- |
| `0001_wallets_and_active_bets.sql` | `wallets` (4 sim @250 + 4 real @0), `active_bets` |
| `0002_history_details.sql` | `history` gains both bookie names/stakes + `total_stake` |
| `0003_history_settlement_type.sql` | `history.settlement_type` (`win`/`void`/`cashout`/`cancelled`) |
| `0004_wallet_transfers.sql` | `wallet_transfers` (deposit/withdrawal ledger) |
| `0005_active_bets_kickoff.sql` | `active_bets.kickoff` |
| `0006_cash_reserve_and_mug_bets.sql` | `cash_reserve`, `mug_bets` (legacy mug ledger) |
| `0007_active_bets_kind.sql` | `active_bets.kind` — `arb` / `muggy` / `free`, so mug bets share the arb ledger |
| `0008_history_kind.sql` | `history.kind` — lets the daily mug-bet gate still see mug bets that already settled |
| `0009_free_bet_flag.sql` | `active_bets.is_free_bet` / `history.is_free_bet` — the free stake is never debited and `total_stake` counts only the hedge |
| `0010_active_bets_selection.sql` | `active_bets.bookie_a_selection` / `bookie_b_selection` — the side each leg holds |
| `0011_history_logged_at.sql` | `history.logged_at` — when the bet was placed, so the daily mug gate never counts a late settlement as today's mug bet |
| `0012_history_kickoff.sql` | `history.kickoff` — the match kickoff, so History groups daily profit by match day rather than settlement day |
| `0014_capital_injections.sql` | `wallet_transfers.transfer_type` — distinguishes MOMO capital injections from bookie transfers without changing `history` |
| `0015_bet_sport.sql` | `active_bets.sport` / `history.sport` — `football` or `horse-racing`, carried into History at settlement |
| `0016_profit_take.sql` | `wallet_transfers.transfer_type` gains `PROFIT_TAKE` (table rebuilt to widen the CHECK) |
| `0017_transfer_types.sql` | Separates internal shuffling (`TRANSFER_TO_MOMO` / `TRANSFER_TO_BOOKIE`) from external flows (`CAPITAL_INJECTION`, `PROFIT_WITHDRAWAL`); renames `PROFIT_TAKE` |
| `0018_initial_deposit.sql` | `wallet_transfers.transfer_type` gains `INITIAL_DEPOSIT`, the opening deposits Reset writes |

### Worker — `workers/dispatch-trigger/`

Cloudflare Cron Worker (`*/15 * * * *`) that POSTs to the GitHub `workflow_dispatch` endpoint with
a fine-grained PAT.

## 5. Current State — working

**Pipeline (autonomous):**
- Four bookmakers scraped every 15 minutes: SportyBet, MSport, BetBoro and 1xBet (BoltBet, BetPawa
  and Soccabet were removed on 2026-12-13).
- Cross-bookie matching by `sr:match:` ID first, then `normalizeTeam(home)|normalizeTeam(away)` with
  a 2-hour kickoff tolerance (covers bucket edges).
- Feeds published to KV on every refresh; arb history carried across runs.
- Telegram alerts: percentage stake split, 1,000-GHS scaled example, human-readable kickoff,
  deep links, `--alert-min=1.5` floor, palpable-error (>7%) suppression, one optional caution note.
  A 15-minute de-dupe window per event+market suppresses repeat pings, except when the profit has
  jumped 2+ points since the last alert — that bypasses the window and sends an `🔥 URGENT:` message.
- Web Push alerts via `sendPushAlerts` inside `find-arbs.js`.

**Frontend:**
- Home feed with **Live**, **Today**, and weekday/date tabs spanning now through seven days from now. Live fixtures are pulled out of the day tabs so no match is listed twice; empty dates remain selectable. Fixtures are grouped by league, with league filter, best-price tooltips, and Top Picks ranked by overlay against a de-vigged market consensus (≥2%, one pick per fixture).
- `/arbs`: live tables with stake scaling + rounding, near-miss mode, Ledger checkbox → Log Arb.
- `/wallets`: Bankroll Plan → My Wallets → Rebalancing Hints (centre); Active Bets (2/page),
  Cash Flow and Mug Bets (340px aside). Settled history lives on its own page,
  `/wallets/history`, which renders the ledger full width without the aside.
- Global simulation toggle + yellow banner; all wallet/bet queries filtered by `is_simulation`.
- Notification inbox with rules: live arbs from the arbitrage feed, withdrawal >35%, top-up <15%
  after a 4-hour cool-down and past 08:00, daily profit >100 GHS; per-mode localStorage inboxes
  pruned to the current day (earlier notifications are deleted).
- Settlement wizard (win/void/cash-out), Remove-and-refund with audit row, history with
  Today/Yesterday/This Week/This Month presets, day grouping, 20/50/100-row pages with Prev/Next,
  and weekly outlay.
- Automatic wallet provisioning for every bookmaker in `BOOKMAKERS`.

**Backend:** all endpoints above deployed and functioning; D1 at migration 0006.

## 6. Known Issues / TODO

### Accounting/model inconsistencies
1. **Two different bankroll denominators.** `RebalancingHints` is now **cash-only**
   (`SUM(balance)`), but `src/lib/notifications.ts:buildAlerts` still uses
   **cash + staked**. The bell can therefore say "top up" while the panel stays silent. Pick one.
2. **Pending-settlement suppression exists only in the hints.** The notification engine has no
   4-hour pending window — it uses its own cool-down, so wording/behaviour differ between bell and panel.
3. **Post-settlement liquidity ≠ recorded profit.** History's `net_profit = payout − both stakes`,
   while wallet movement is `−both debits` at placement and `+payout` at settlement. The *sum*
   reconciles, but any per-bet comparison of "wallet delta" vs "net_profit" won't match by design.

### Legacy rows
4. `active_bets` rows logged before migration **0005** have `kickoff = NULL` → card falls back to
   "Placed <time>".
5. `history` rows settled before **0002** have no bookie names/stakes → render `—` and contribute 0
   to the weekly settled outlay.

### Coverage / data quality
6. Zero arbs on the board during testing; tightest near-miss was **−1.007%**, i.e. the 6-book spread
   sits inside a 1–2% overround. Expected for mid-week fixtures.

### Ops / environment
9. **Migrations are per-environment.** Forgetting `npm run db:migrate` (prod) or `db:migrate:local`
   produces the "ledger database is missing a recent update" banner across three panels — the most
   frequent failure so far (hit twice: `0003`, `0004`).
10. D1 binding **must** be named `DB` in `wrangler.jsonc`; `"remote": true` is a `wrangler dev` flag,
    not a Pages binding option.
11. Transient Cloudflare API `7403 (account not authorized)` on `--remote` migrations — retry works.
12. Preview deployments share the production `database_id` until `preview_database_id` is set.
13. Rapid successive pushes cause Pages builds to be SIGTERM'd (`exit code -15`, no compiler output).
    Batch commits; retry rather than re-push.

### UX gaps / unimplemented
14. Bankroll plan is **localStorage only** — not synced across devices, and not used by the Arbs
    page's own "Total stake" box (two independent stake inputs).
15. Notification cool-down/low-balance timestamps live in localStorage; clearing site data resets them.
16. `DELETE /api/active-bets/:id` handling in `wallets/[id].js` — the file exposes a `DELETE` that the
    UI no longer calls (cancel now goes through `active-bets/[id].js`); confirm whether it's dead code.
17. Telegram/push delivery has **not been verified end-to-end** — no `TELEGRAM_TOKEN` /
    `TELEGRAM_CHAT_ID` / VAPID keys exist locally, so alerts were only checked by formatting output.
18. Mug bets (muggy accas and free bets) now live in `active_bets` with `kind` set, so they inherit
    Remove/Settle, liquidity and profit accounting. Rows logged earlier in `mug_bets` are legacy and
    are no longer listed by the UI.

### Verification debt
19. No automated tests exist anywhere (no unit, integration or E2E). Validation is `npm run build`
    (`tsc -b` + Vite), `npm run lint` (Oxlint), and manual smoke checks.
20. `npm run lint` shows pre-existing warnings in `scripts/*` (unused vars/catch params) — cosmetic.
21. A PowerShell-driven edit once mangled UTF-8 in `RebalancingHints.tsx` (mojibake `â€"`); repaired,
    but be cautious with non-ASCII edits through shell heredocs.

---

**Three files to read first if you return to this in six months:**
[shared/wallets.js]() (all D1 access),
[src/components/WalletsDashboard.tsx]()
(page wiring + single fetch), and
[scripts/find-arbs.js]() (the whole engine).

---

## 9. Mug-Bet Ledger, Free-Bet Hedging and the Daily Mug Gate

- **New feature.** Muggy accas and free bets now live in `active_bets` (`kind` = `arb` | `muggy` | `free`, plus `is_free_bet`) instead of the separate `mug_bets` table, so they appear in Active Bets with the same **Remove** / **Settle** actions as arbs and their stakes flow through liquidity, Momo and profit/loss. A free bet's stake is fictitious: only the **hedge stake** is debited from the hedge bookie, the hedge auto-calculates as `(free stake x free odds) / hedge odds` (overridable), and settlement credits `stake x odds` to the winning bookie while `total_stake` counts only the hedge. A daily camouflage gate blocks any arb unless **every bookie in both legs** has had a muggy acca logged today (open ledger or today's settled history), with an error naming the missing bookies. "Today" is the punter's local calendar day: `lib/bets.ts` sends the UTC bounds of the browser's own midnight-to-midnight window (`dayStart`/`dayEnd`), and the gate matches the mug bet's **logged** time inside that window (`active_bets.created_at`, or `history.logged_at` once settled — copied from `created_at` at settlement by `migrations/0011_history_logged_at.sql`). So it resets on the user's midnight rather than UTC's, and neither a previous day's mug bet nor a late settlement of one satisfies it.
- **Files created/modified.** Created: `migrations/0007_active_bets_kind.sql`, `migrations/0008_history_kind.sql`, `migrations/0009_free_bet_flag.sql`, `components/WalletsHistory.tsx` (+ CSS). Modified: `functions/api/active-bets.js` (kind/free-bet debits + mug gate), `functions/api/active-bets/[id].js` and `[id]/settle.js` (free-bet refunds, `total_stake`, `history.kind`/`is_free_bet`), `src/components/MugBetsPanel.tsx` (+ CSS: tabbed entry, auto hedge, Possible Win / Expected Profit), `ActiveBetsLedger.tsx`, `SettleBetModal.tsx`, `BankrollPlan.tsx` (Momo card, floor-to-50 split, Daily stat), `WalletsPanel.tsx`, `RebalancingHints.tsx` (target-relative gauges), `CashFlowPanel.tsx`, `WalletsDashboard.tsx`, `Header.tsx`, `App.tsx`, `lib/bankroll.ts`, `lib/wallets.ts`, `types.ts`, `ARCHITECTURE.md`/`README.md`.
- **How it connects.** `GET /api/wallets` still owns cash state and `shared/wallets.js` feeds the Momo reserve; mug/free writes go through `POST /api/active-bets`, which debits the correct wallets in one D1 batch and repaints the dashboard from the returned wallets payload. Settlement writes a `history` row carrying `kind` / `is_free_bet` / `total_stake`, which both History and the next day's mug gate read, so the camouflage rule is enforced end-to-end from the UI down to D1.

---

## 10. Per-Leg Selections, Live Wallet Balances and Mug-Form Cleanup

- **New feature.** Every `active_bets` leg now carries the side it holds (`selection`, e.g. "Over 6.5" vs "Under 6.5"), captured from the arb feed's leg `outcome` when an arb is logged, so Active Bets reads **SportyBet (Over 6.5): 4.40 · 460.00** instead of just the bookie name. In the same pass, My Wallets now shows each bookie's **live balance** (the planned split moved to a sub-label) so stakes debited by muggy accas or arbs are visible immediately, and the Free Bet form lost its Match field and both "Possible Win" readouts — only **Expected Profit** remains, with Bookie / Hedge Bookie on their own rows above an Odds + Stake pair.
- **Files created/modified.** Created: `migrations/0010_active_bets_selection.sql` (`bookie_a_selection` / `bookie_b_selection`). Modified: `functions/api/active-bets.js` (validates and persists the per-leg selection, returns it from GET and POST), `src/types.ts` (`LogArbLegInput.selection`, `ActiveBetLegRecord.selection`), `src/components/LogArbModal.tsx` (sends each leg's `outcome`), `ActiveBetsLedger.tsx` (+ CSS: renders the selection next to the bookie), `WalletsPanel.tsx` (balance primary, plan secondary), `MugBetsPanel.tsx` (+ CSS: free-bet form layout, `Free bet - <Bookie>` label, "Muggy Acca" casing), `ARCHITECTURE.md`.
- **How it connects.** The selection rides the existing `POST /api/active-bets` body → D1 → `GET /api/active-bets` → `ActiveBetsLedger` path, so no new endpoint was added and legacy rows simply render without a label until re-logged; wallet refresh is unchanged (writes debit D1, the dashboard repaints from the returned or refetched wallets payload), which means My Wallets, Rebalancing Hints and Momo all read the same post-stake balances.

---

## 11. Two-Question Muggy Settlement and Kickoff Hygiene

- **New feature.** Mug bets no longer borrow the arb settle wizard. Settling a `kind = "muggy"` row asks one question — **Won** or **Lost**. Won then takes the amount the bookie actually paid back and credits it to the funded leg's bookie (`netProfit` = amount − stake), because a muggy acca's return is not `stake × odds`. Lost writes no wallet movement at all: the stake already left at placement, so only a `history` row tagged `settlement_type = 'loss'` records it. Separately, Active Bets stopped printing `Kickoff 01 Jan 1970` — kickoff is shown on arb cards only and only when the stored epoch is positive.
- **Files created/modified.** No new files. Modified: `functions/api/active-bets/[id]/settle.js` (new `outcome: "loss"` branch, optional `payoutAmount` override on `win`, wallet-existence check skipped when a settlement credits nothing — the empty `IN ()` list was a SQL syntax error), `src/types.ts` (`SettlementOutcome` gains `"loss"`, `SettleBetRequest.payoutAmount`), `src/components/SettleBetModal.tsx` (muggy Won/Lost branch, funded-leg payout input, `canReset`), `src/components/WalletsDashboard.tsx` (dedicated "Bet lost: … no wallet change" toast), `src/components/HistoryLedger.tsx` (`Lost` tag, normal profit styling), `src/components/ActiveBetsLedger.tsx` and `functions/api/active-bets.js` (kickoff rendered/passed only when `> 0`), `ARCHITECTURE.md`.
- **How it connects.** `ActiveBetsLedger` still calls `settleBet` → `POST /api/active-bets/:id/settle`, so the payload contract gained fields rather than endpoints: the modal previews credits locally, the endpoint applies them plus the `history` insert and the `active_bets` delete in one D1 batch, and the dashboard bumps `refreshToken` so My Wallets, Rebalancing Hints and History all repaint from the same wallet payload. A loss is therefore visible as a negative History row with zero wallet delta, which is exactly how the plan's staked-cash accounting expects it.

---

## 12. Live Web Push Delivery and the Telegram High-Value Bypass

- **New feature.** Web Push now delivers end-to-end (it had been silently skipped because the VAPID variables were unset in the Actions job), so every arb that clears the Telegram gates also wakes each subscribed browser with a notification whose tap opens that arb's card. Alongside it, the Telegram de-duplication gained a high-value bypass: if a match+market we already alerted on comes back at least **2 profit points** higher (5% → 8%), the 15-minute de-dupe window is ignored and an `🔥 URGENT: profit is now X% (was Y% when last sent)` alert is sent, so a materially better arb is never suppressed.
- **Files created/modified.** No new files. Modified: `scripts/find-arbs.js` (`ALERT_HIGH_VALUE_JUMP = 2`, `highValueJump()`, early bypass in `shouldAlert()`, `pendingAlerts()` now also returns an `upgrades` map, `formatAlert(arb, upgradedFrom)` prepends the urgent header, urgent send logged), `scripts/push-notify.js` (`PUSH_REQUIRED_ENV` / `missingPushEnv()` so the run names the exact unset variables, `vapidSubject()` normalises a bare domain/email to `https://`/`mailto:`, and a guarded `configureVapid()` that reports a rejected keypair instead of failing silently), `.github/workflows/odds-refresh.yml` (the three `VAPID_*` values and `SITE_ORIGIN` now resolve as `secrets.X || vars.X`), `README.md`, `ARCHITECTURE.md`. The `functions/api/push/*` handlers needed no changes; `VAPID_PUBLIC_KEY` must also be a Pages variable so `/api/push/key` can serve it.
- **How it connects.** `find-arbs.js` computes the alert set once in `pendingAlerts` (shared gate for both channels) → `sendTelegramAlert` sends the urgent or normal message → `sendPushAlert` → `sendPushAlerts` reads every `push-sub:<fingerprint>` record out of KV over the Cloudflare REST API and signs with VAPID via `web-push` → `public/sw.js` shows it with `tag = arbDeepLinkKey(arb)` → the tap opens `/arbs?arb=<key>`, which `ArbsTable` scrolls to and highlights. `alertedAt` / `alertedProfitPct` are written into `arbs-history.json` (via `mergeHistory`), which is what lets the next run both de-dupe and detect the 2-point upgrade.

## 13. Reliable KV Feed Publishing

- **New feature.** The odds refresh workflow always publishes the latest match, arb, and arb-history feeds to Cloudflare KV; the match-count circuit breaker was removed so a smaller scrape cannot freeze the website on stale data. Cloudflare API tokens are whitespace-trimmed before authenticated requests, and failed uploads stop the workflow.
- **Files created/modified.** No new files. Modified: `.github/workflows/odds-refresh.yml` (always uploads `feed-matches`, `feed-arbs`, and `feed-arbs-history`, cleans `CF_API_TOKEN`, and fails on upload errors), `functions/api/arbs.js` (reads the published `feed-arbs` key directly), and `ARCHITECTURE.md`.
- **How it connects.** GitHub Actions generates the feeds, uploads them to KV, and the Pages `/api/arbs` endpoint reads `feed-arbs` for the React website. `find-arbs.js` now writes `public/arbs.json` and PUTs `feed-arbs` to KV **before** sending the Telegram/Web Push alert, so the dashboard and the browser extension learn about an arb no later than the phone does; `build-match-feed.js` and the workflow's later publish step then refresh `feed-matches` and `feed-arbs-history`.

## 14. Live Scores and the Settlement Queue

- **New feature.** In-play scores come from a dedicated Cloudflare Worker (`workers/live-scores-worker`) instead of the 15-minute GitHub run. Its one-minute Cron Trigger runs on the paid Workers plan, which lifts the KV write ceiling that previously forced it off. The Worker writes a single KV key, `feed-live-scores`, shaped `{ generatedAt, liveAt, serverNow, live[], finished[] }`. `live` holds `eventId, home, away, matchStatus, score, playedSeconds, period, status, startTime`; `finished` holds the final score of any match the user actually has a bet on.
- **Write budget.** The clock is not treated as data: `playedSeconds` is a snapshot anchored to `serverNow`, and the client extrapolates the minute from it. A KV write happens only when the signature (sorted `live`/`finished` arrays, so an API reshuffle is not a change) differs, and then: routine list churn is coalesced to one write per 2 minutes, a score or `matchStatus` flip on an already-tracked fixture bypasses that wait, a run with no live matches and no new result is skipped entirely, and a 10-minute heartbeat re-anchors the clock. `GET /api/now` supplies the server clock so the heartbeat is not the client's only time source. The client still drops `live` once `liveAt` is 15 minutes old, and a failed scrape keeps the previous `serverNow` so a stale clock is never re-based to "now".
- **Why two sources.** `liveOrPrematchEvents` drops a fixture the moment it ends, so `status: 4` never appears there. The Worker therefore also queries `active_bets` for `sr_event_id`s whose `kickoff` is 2 hours to 5 days old and resolves each through `factsCenter/event`, which still answers days after full time. A 2-hour delay keeps the extra subrequests off live matches.
- **Keeping the cards alive.** A live card needs the fixture in the match feed as well as the live feed, but the bookmaker dumps stop listing a fixture about an hour after kickoff — so each 15-minute rebuild deleted every in-play match and the Live tab had nothing to score. `scripts/build-match-feed.js` now carries the previous feed's fixtures forward for `LIVE_CARRY_MS` (3 h after kickoff, deduped on `fixture.id` and `sr_id`), and the Odds refresh workflow restores that previous feed from the `feed-matches` KV key into `--prev` before rebuilding. UEFA Europa League (API-Football id 3) was also absent from `LEAGUE_ALIASES`/`LEAGUES`, so those fixtures never reached the feed at all. The same gap hid national-team football: Friendlies (10), UEFA Nations League (5), Africa Cup of Nations qualifying (36) and the six World Cup qualifying sections (29-34) now have both a `LEAGUES` entry and `LEAGUE_ALIASES`, keyed on the bookmakers' own wording (`International · Int. Friendly Games`, `Europe · UEFA Nations League`, `Africa · Africa Cup of Nations - Qualification`).
- **Files created/modified.** New: `workers/live-scores-worker/{wrangler.jsonc,src/index.js}`, `functions/api/live-scores.js`, `functions/api/settlement-queue.js`, `src/lib/liveScores.ts`, `migrations/0013_active_bets_event_id.sql`. Modified: `src/types.ts` (`srEventId` on `ActiveBetRecord`/`LogArbInput`, live-score types), `functions/api/active-bets.js` (validates and persists `sr_event_id`), `src/components/LogArbModal.tsx` (sends `arb.eventId`), `src/lib/schedule.ts` (`matchesForTab` keeps a fixture whose `sr_id` is in the live feed), `src/components/MainFeed.tsx` + `MainFeed.css` (clock replaces the kickoff time, score replaces the dash), `src/components/ActiveBetsLedger.tsx` + `ActiveBetsLedger.css` (finished-match prompt), `src/components/SettleBetModal.tsx` + `.css` (`finalScore` context line), `package.json` (`worker:live:deploy` / `worker:live:dry-run`).
- **How it connects.** Worker cron (every minute) → KV `feed-live-scores` → `GET /api/live-scores` (30 s cache) → `MainFeed` polls once a minute, hides all live-feed entries when `liveAt` is older than 15 minutes, and shows "Live scores are temporarily disabled." Separately `GET /api/settlement-queue?simulation=` joins `finished[]` against `active_bets.sr_event_id` in D1 → `ActiveBetsLedger` shows a "Match finished · 2–1" prompt → the existing `SettleBetModal` opens with the score as context. Settlement stays manual by design: an arb's "Lost" branch credits nothing, so a mis-scraped score must never reach `POST /api/active-bets/:id/settle` without a human click.

## 15. History Grouped by Match Day

- **New feature.** The History ledger buckets profit by the day the match kicked off, so settling a Wednesday match on Thursday morning keeps the money in Wednesday's bucket. Settlement time is still shown in the **Date Settled** column, but the day header, the per-day net total and the Today / Yesterday / This Week / This Month filters all key off kickoff. `history.kickoff` (migration `0012`) is copied from `active_bets.kickoff` at settlement and at cancellation; mug bets carry no fixture, so they are always grouped by the day they were placed (`history.logged_at`, itself copied from `active_bets.created_at`), and only then by `settled_at`. A running **Total Profit/Loss** footer sums the filtered window.
- **Files created/modified.** New: `migrations/0012_history_kickoff.sql`. Modified: `functions/api/active-bets/[id]/settle.js` and `functions/api/active-bets/[id].js` (persist `kickoff` + `logged_at`), `functions/api/history.js` (match-day `PLACED_TIME` / `MATCH_TIME_MS` / `MATCH_DAY` expressions used for the range filter, ordering and the `kickoff` field), `src/types.ts` (`HistoryEntry.kickoff`), `src/components/HistoryLedger.tsx` + `.css` (match-day grouping, settlement date column, total row), `src/components/ActiveBetsLedger.tsx` (kickoff shown for any bet kind, else placed date/time), `ARCHITECTURE.md`.
- **How it connects.** `GET /api/history?from&to` filters and sorts on `MATCH_TIME_MS` — `COALESCE(NULLIF(kickoff,0), logged_at, settled_at)` for arbs, the placed time for every other kind — `HistoryLedger` groups rows on the returned `kickoff` epoch, and the same value feeds the day header and daily profit total - so the API window, the group headers and the visible totals can never disagree.

## 16. BetBoro Over/Under Integrity

- **Bug fix.** Phantom Over/Under arbs ("Over/Under 3.5 Bookings" and friends) came from the BetBoro half of each pair, not from SportyBet. `BETBORO_FLAT_KEY_MAP` aliased two different BetBoro markets onto one flat key (`6`+`18` → `total_goals`, `1153`+`166` → `total_corners`, `1165`+`139` → `total_cards`), so two markets could fill the same line slot and the payload's iteration order decided which price survived; `flattenLiveFixtureBook` also resolved duplicate columns first-writer-wins and then `run()` replaced the labelled REST market with that unlabelled bucket. The Over/Under side in the BetBoro leg was therefore never provable. SportyBet's own parser was verified correct against the live API (market `18`/`139`/`166` return `id 12 = Over`, `id 13 = Under`, Over row first).
- **Files created/modified.** Modified: `scripts/fetch-odds.js` (each BetBoro market family gets its own key with `*_alt` for the second family; `parseBetBoroOuSide` derives the side from the row label only and rejects unlabelled rows; `flattenLiveFixtureBook` drops conflicting or label/line-mismatched columns instead of guessing, keeps the `name` label on every column, and never writes an empty bucket; the WS merge skips a key when it would replace a labelled REST market with an unlabelled one), `scripts/find-arbs.js` (`betBoroOuPrice` refuses a column whose label contradicts its slot, `betBoroFamily` reads `total_*` then `total_*_alt` instead of a merged bucket, and Bookings pairs between SportyBet and BetBoro stay tagged `needsRuleReview` (⚠️ Verify Rules) because SportyBet counts a red card as two bookings while BetBoro counts a card — they are generated and shown, just never bet without checking the settlement rule (Corners settle identically on both books)), `ARCHITECTURE.md`.
- **How it connects.** `fetch-odds.js` writes `data/betboro.json` → `loadBetBoro` reads one deterministic family per market with label-verified Over/Under columns → the `BOOK`/`CORN` pair list is filtered by `isRuleMismatchPair` before `evaluate`, so a Bookings or Corners "arb" can no longer be assembled from two books that settle the market differently.

## 17. Bet Builder Fixture Pool

- **New feature.** The Bet Builder could only resolve fixtures that survived the arb feed's league filter (`LEAGUES`, 27 API-Football ids), so English non-league tips matched nothing. A second, separate KV key — `feed-matches-pool` — now carries the fixtures every bookmaker dump lists, before that filter is applied. Nothing about the arb feed changes: `feed-matches`, `feed-arbs`, `feed-arbs-history`, the league list and the 15-minute `odds-refresh.yml` are untouched.
- **Files created/modified.** New: `.github/workflows/betbuilder-pool.yml` (own concurrency group, `0 6,14 * * *` UTC, fetches SportyBet/MSport/BetBoro only, no BoltBet, publishes just `feed-matches-pool`). Modified: `scripts/build-match-feed.js` (collects `poolBySrId` before the league filter, keeps only `sr:match:` events, caps at `POOL_MAX_ENTRIES` = 800, and writes the pool only when `--pool-out` is passed so the arb run is unaffected), `functions/api/bet-builder/extract.js` (`loadPool()` merges the pool into the feed after `loadMatches`, deduped on `sr_id`, and degrades to the main feed alone if the key is missing or corrupt), `ARCHITECTURE.md`.
- **How it connects.** The pool holds no odds — only `sr_id`, teams, league and kickoff — so it is rebuilt twice a day rather than every 15 minutes (~290 KV writes/day in total against the 1,000/day free tier), and the Bet Builder still prices every leg live from SportyBet/BetBoro at scan time. A user seeing a missing fixture can trigger the workflow manually; the next scan picks it up without a deploy.

## 18. SportyBet Booking Drops Unopened Markets

- **Behaviour change.** SportyBet refuses the *entire* betslip when one outcome is unavailable — a corners market three days before kickoff, suspended odds, a postponed fixture — and answers without a `shareURL`, so a single bad leg used to kill a nine-leg slip. `shared/sportybet.js` now exposes `createSportyBetShareSkippingUnavailable`, which mints the full slip first and, only if that is refused, probes each leg on its own, drops the refused ones with their reason and books the rest. The user gets a partial slip plus a named list of what was left out, instead of a dead end.
- **Files created/modified.** New: `functions/api/bet-builder/share.js` (`POST`, returns `{ shareURL, shareCode, booked, skipped }`). Modified: `shared/sportybet.js` (the resilient helper; `createSportyBetShare` is unchanged), `functions/api/bet-builder/extract.js` (the scan-time acca uses the same helper, so `stats.bookable` counts what will actually load), `src/lib/betBuilder.ts` (`createSportyBetSlip` returns `{ url, skipped }` from the new endpoint), `src/components/BetBuilder.tsx` (names each refused leg in `slipNotice`), `src/types.ts` (comment), `ARCHITECTURE.md`.
- **How it connects.** `/api/arbs/share` is deliberately **not** touched: the arbitrage flow stays strict all-or-nothing, because an arb with a missing leg is worth nothing. Only the Bet Builder salvages a partial slip. The probes mint throwaway share codes — nothing is staked — and a 20-leg worst case costs 22 SportyBet requests, well inside Workers' subrequest budget. When *every* leg is refused (usually a card several days out whose markets have not opened) the error says so plainly, and the refused body is logged as `sportybet: booking refused` / `sportybet: every selection refused` for `npx wrangler pages deployment tail`. The scan-time warning is suppressed once the click has produced its own error, so the same refusal is never printed twice.

## 19. Vision Timeout and Fallback Discipline

- **Behaviour change.** A hung free-tier Gemma call used to block a scan for a full minute and then fail, because Groq (which lists no vision model on its free tier) was still tried afterwards and padded the error with a useless line. Three fixes in `shared/vision.js`: Groq now runs **only** when `VISION_PROVIDER=groq`; the per-call timeout is 40 s, and a timeout retries one different Gemma id on a 25 s budget before giving up, so a single hung model no longer costs the whole request; and when the lone failure is a timeout with no `OPENROUTER_API_KEY` set, the message tells the user to add one.
- **Files created/modified.** Modified: `shared/vision.js` (provider chain, `TIMEOUT_MS` / `ALTERNATE_TIMEOUT_MS`, the alternate-model retry in `callGemini`, the actionable single-failure hint), `.dev.vars.example` (Groq documented as opt-in, `VISION_MODEL` example corrected to `gemma-4-26b-a4b-it`), `ARCHITECTURE.md`.
- **How it connects.** Gemini stays the primary because it is the only free tier that both answers a slip in ~15-25 s and accepts images; OpenRouter is the real fallback and the one worth setting. Because the KV cache key includes provider and model, a fallback that serves a scan writes its own cache entry rather than poisoning the Gemini one.

## 20. Oddtor Extension — Drag-and-Drop Slip Scanner

- **New feature.** The extension is renamed **Oddtor** (was "Odds Autobet") and its side panel is split into two tabs: **Autobet** (feed, stakes, job progress) and **Bet Builder**. Dragging a tipster's slip image from Telegram, X, WhatsApp Web or any page onto the builder's drop zone uploads it to the existing `/api/bet-builder/extract` endpoint, then renders the matched legs, SportyBet share link and a *Fill BetBoro* button. Clipboard paste (the Win+Shift+S snip → Ctrl+V flow), drag-and-drop and the file picker all feed the same scan. This replaces the copy-screenshot-paste-into-the-dashboard loop for desktop users; the dashboard's own uploader is untouched.
- **Files created/modified.** Modified: `extension/manifest.json` (name, title, version 0.3.0), `extension/panel/panel.html` (tab bar, separate Autobet/Bet Builder views, drop zone, file picker, result container), `extension/panel/panel.js` (tab switching + session persistence, clipboard/drop parsing, image-origin permission request, 1600 px JPEG downscale, response render, BetBoro job dispatch), `extension/panel/panel.css`, `extension/README.md`, `README.md`, `src/lib/betBuilder.ts` and `src/types.ts` and `shared/betslip-betboro.js` (user-facing "Oddtor" strings), `ARCHITECTURE.md`.
- **How it connects.** Clipboard paste and a file drop hand the panel raw bytes, so the Win+Shift+S path needs no permissions at all. A drag from a page carries only `text/html` (`<img src>`) and `text/uri-list`, so that path requests host access to the image's origin through `optional_host_permissions` and fetches the original — X's `name=small|medium` rendition is upgraded to `name=orig` first. Every path uploads through `extract.js` unchanged, so vision keys, KV caching, fixture pool matching and the partial-slip rules are identical to the dashboard. `AUTOBET_SLIP` still goes through `background.js`; no new message type or server route was added. Scans show an indeterminate bar with elapsed seconds because the single vision POST has no knowable percentage, and results are appended with nulls filtered (`append(null)` renders the text `null`). The matcher's score is displayed as a **STRONG / GOOD / WEAK** tier (≥0.90 / ≥0.80 / ≥0.72) rather than a percentage: it measures name-and-price similarity to a feed fixture, not the chance a bet wins, and every accepted leg already clears 0.72. Both tabs share a stable `min-width: 340px` shell with `contain: inline-size` on `body`, so neither switching tabs nor opening Settings can resize the side panel. A ☀/☾ button beside Refresh toggles a dark/light theme: every colour is a CSS variable under `:root` (dark) and `:root[data-theme="light"]`, the choice persists in `chrome.storage.local` under `theme`, and the panel defaults to dark.
- **Removed.** An earlier `Capture tab & draw` path (`chrome.tabs.captureVisibleTab` + a canvas crop editor) was dropped: `captureVisibleTab` needs `<all_urls>` or an `activeTab` grant, which a click inside a side panel cannot reliably obtain, and Win+Shift+S already produces exactly the region the user wants on the clipboard.

## 21. Arb Feed — Retry and Honest Fallback

- **Bug report.** The side panel sometimes showed "0 arbs" and a time like 1:08 AM, then corrected itself a minute or two later. The time was `public/arbs.json`'s `generatedAt` (`2026-10-27T01:08:31Z`), a committed placeholder with `"arbs": []`. CI writes that file only inside the runner before uploading KV, so the deployed static copy never updates. One transient `/api/arbs` miss rendered the placeholder as a believable feed until the next 60 s poll.
- **Behaviour change.** `fetchFeed` now retries `/api/arbs` twice (300 ms, 1 s) before considering the static file, and accepts `/arbs.json` only when its `generatedAt` is under 30 minutes old and its `arbs` array is non-empty. Matches carry `source: 'live' | 'static'`; the panel labels a static match "Offline snapshot", schedules a 10 s retry whenever the applied feed is static or older than 25 minutes, and retries in 10 s after a failed fetch instead of waiting for the poll. `fetchArbsJson` on the dashboard mirrors the retry and validation and returns `null` for a stale placeholder, so `ArbsTable`, `BestArbBadge` and `NotificationProvider` keep their last good feed rather than ingesting an empty one. A failed read is logged with the live and static reasons.
- **Files created/modified.** Modified: `extension/shared/feed.js` (abort-aware delay, retry loop, static freshness gate, `source` tag, diagnostic warning), `extension/panel/panel.js` (offline label, fast-retry timer, error log), `src/lib/api.ts` (same retry/gate returning `null`), `ARCHITECTURE.md`.
- **How it connects.** The live KV feed is still the only trusted source; the static file remains a bootstrap for a deployment without KV data but can no longer masquerade as live, and the dashboard's consumers already treat `null` as "keep what you have". `/api/matches` → `/matches.json` is untouched.

## 22. Bet Builder Leaves the Dashboard

- **Behaviour change.** The Bet Builder card is gone from the home page's right rail; the scanner now lives only in the Oddtor extension's side panel. `RightSidebar` ends at Top Picks, and the card's wrapper (`.bet-builder-container`) went with it.
- **Files created/modified.** Deleted: `src/components/BetBuilder.tsx`, `src/components/BetBuilder.css`, `src/lib/betBuilder.ts`. Modified: `src/components/RightSidebar.tsx` (import + section removed), `src/components/RightSidebar.css`, `README.md`, `ARCHITECTURE.md`.
- **How it connects.** Nothing server-side changes: `/api/bet-builder/extract` and `/api/bet-builder/share` stay, and the extension is now their only caller. `src/types.ts` keeps the response interfaces as the endpoint contract, and no dashboard module imports either the component or its client, so `tsc -b` has no orphaned module to resolve. The extension's `AUTOBET_SLIP` message is now accepted only from the extension's own side panel; the website bridge (`extension/content/bridge.js`) was removed.

## 23. SmartACCA in the Extension

- **New feature.** Bet Builder has a second panel, SmartACCA. `/api/smart-acca` scrapes the day's SportyTrader 1X2 predictions — the editorial cards' result tips plus the "1X2 model" probability table below them — asks Groq to rank four supported picks, and matches them to SportyBet fixtures and prices from the merged hot + horizon feed. The panel calculates combined odds and defaults to a GHS 22.50 stake. **Add to SportyBet** mints a SportyBet share slip through `/api/bet-builder/share` *and* logs the acca; **Add to BetBoro** only logs it (BetBoro slip filling is not wired for SmartACCA). Both log through `/api/active-bets` as `kind: "muggy"`.
- **Started fixtures.** `parsePredictions` → `matchBetslipLegs` results are dropped when the matched fixture's `fixture.date` is at or before `Date.now()`, so a match that has kicked off can never enter the slip or the log.
- **Display.** Each pick shows the fixture, league, market, selection, kickoff, SportyBet price and a red→green gradient bar with Groq's estimated win chance beside it (a `probability` whole percent, not a rank). The per-pick `reason` text was removed from the prompt and the response; a 0-1 answer is widened ×100 and clamped to 1-99, and if all four probabilities come back identical — the model ranking by position instead of judging — one extra call asks it to score each selection separately.
- **Files created/modified.** New: `functions/api/smart-acca.js`. Modified: `extension/panel/panel.html`, `extension/panel/panel.js`, `extension/panel/panel.css`, `extension/README.md`, `.dev.vars.example`, `ARCHITECTURE.md`.
- **Markets.** Every SportyTrader card is mapped to the SportyBet market that books it: `1X2`, `Double Chance` ("Team or Draw"), `Both Teams to Score` (Yes/No), and over/under on goals, corners and bookings. Same-game combos ("BTTS & over 2.5 goals", "X to win and BTTS") are skipped — the share endpoint cannot book a multi as one leg. One leg per fixture is enforced.
- **Pricing.** `book_odds` in the match feed is 1X2 only, so deeper markets are priced from SportyBet's own event book: `GET /api/gh/factsCenter/event?eventId=…&productId=3` for the fixtures that have a non-1X2 tip, indexed as `marketId|outcomeId|specifier` and cached 5 minutes under `sb-event-odds-v1-<eventId>`. A candidate whose outcome SportyBet does not price is dropped, so every pick shown can actually be booked at the odds displayed.
- **What Groq sees.** Each candidate carries its market and selection, the SportyTrader tip or model probability, the live SportyBet price with the book's implied probability, and — for the 11 competitions football-data.org covers — both sides' league position, points, recent form string and goal record (`FOOTBALL_DATA_ORG_TOKEN`, cached 30 minutes under `smartacca-standings-v1-<code>`). The prompt asks for each selection's own estimated chance of winning (whole percent) and to pick the four with the best mix of probability and value, one leg per fixture; it also tells Groq to state nothing about injuries, team news or head-to-head, because no such feed is wired to the dashboard.
- **Model.** `openai/gpt-oss-120b`, requested with a `json_schema` response format (`strict: true`, constrained decoding) so Groq cannot return malformed JSON. `json_object` stays as a fallback format for any model that rejects the schema. Groq decommissioned `llama-3.3-70b-versatile` on 2026-08-16 — requests now return 404 `model_not_found` — so the endpoint walks a known-good list (`openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `qwen/qwen3.8-27b`) and retries the next id on a model-level 404/400. `SMART_ACCA_GROQ_MODEL` pins one without a deploy, and the API's error text includes Groq's own message.
- **JSON failures.** Groq parses the completion before returning it, so a model that writes prose, a 0-1 fraction, or returns nothing answers `400 json_validate_failed` instead of a body we could repair — this was the intermittent "Groq analysis failed (HTTP 400)" on refresh. The live 400 carried `"failed_generation":""`, i.e. an **empty completion**, which is the gpt-oss reasoning-loop symptom: Groq documents `temperature` 0.5-0.7 for reasoning models "to prevent repetitions or incoherent outputs", and the request was sending **0.2**, so the model looped until `max_tokens` ran out and never emitted content. Fixes: `temperature: 0.6`, `top_p: 0.95`, `max_completion_tokens: 4096`, `reasoning_effort: "low"` on gpt-oss models, and the whole brief in one user message (Groq advises against system prompts for reasoning models). Retry ladder: response format `json_schema` (`strict: true`) → `json_object` → no format at all, then the next model; 400/404/422 retry, 401/403/429 stop immediately. An empty or unparseable 200 also retries instead of failing, and `parseJsonLoose` brace-matches the first complete object out of a noisy reply. The surfaced error carries 300 chars of Groq's message including `failed_generation`.
- **No repeats.** The panel reports the batch it just slipped or logged, and the endpoint stores those fixture keys in KV (`smart-acca-used-<day>`, 2-day TTL). The panel also mirrors the list in `chrome.storage.local` (`smartAccaUsed`, same day), because KV reads are eventually consistent and a refresh seconds after logging could otherwise see a stale list. Refreshing ranks only unused picks; when fewer than four remain the endpoint answers 409 with `exhausted: true` instead of re-serving the same four, and the panel offers **Start today over** (`reset: true` clears the day's KV key and the local list).
- **Slip size.** A **Slip** selector builds a double (2 legs), treble (3) or 4-fold (4). The panel sends `legs`, the endpoint clamps it to 2-4, the prompt asks for exactly that many, and the exhaustion/insufficiency checks use it, so a 2-leg slip needs only two unused picks. Changing the selector re-fetches when the shown batch was sized differently.
- **Stake default.** The stake box follows the camouflage protocol instead of a fixed number: `extension/shared/stakes.js` mirrors `src/lib/bankroll.ts` (`CAMOUFLAGE_MUG_PCT = 1`, snapped to the nearest 10, floor 10), and the panel reads the **SportyBet** wallet for the selected mode from `GET /api/wallets?simulation=` on open, on mode change, after a log (which debits the wallet) and after the dashboard URL is set. A hint shows the balance the number came from. Typing your own stake stops the override for that session.
- **Real vs simulation.** The SmartACCA card has a **Log to** selector (Real wallet / Simulation). It maps to the `simulation` flag on `POST /api/active-bets`, so a muggy acca debits the matching wallet and lands in that mode's active bets. The choice persists in `chrome.storage.local`.
- **How it connects.** SmartACCA uses its separate `SMART_ACCA_GROQ_API_KEY`; the existing `GROQ_API_KEY` stays unchanged for Bet Builder. Both remain server secrets, never sent to the extension. SmartACCA reuses `matchBetslipLegs` / `toSportyBetSelections` and the existing SportyBet share endpoint. Candidates come from the merged hot + horizon feed only — the un-priced `feed-matches-pool` is deliberately excluded, because its duplicate team names made the matcher reject the priced copy as ambiguous. Picks without a live feed fixture or price never reach Groq. Every action (SportyBet slip or BetBoro log) records the batch as used, so the next refresh ranks different picks. The probability is Groq's estimate from the data supplied, not a guarantee.

- **Update (2026-12-11): prices decide, Groq checks.** The win chance is no longer Groq's estimate. `shared/smart-acca-score.js` removes each book's margin from the feed's 1X2 prices and averages SportyBet, MSport and BetBoro (`consensus1x2`); double chance and draw-no-bet are derived from that consensus, and other markets use SportyBet's own event book with its margin removed (`fairFromMarket`). Candidates are every fixture in the next 24 hours with a favourite (its win and its win-or-draw) plus SportyTrader's bookable tips when the page loads (it currently answers 403 from some networks, so it is optional). A leg must be at least 55% likely, priced 1.25 or more on SportyBet and at most 10% under fair; the 16 strongest (two per fixture at most) go to Groq, which returns `keep` and a one-line `reason` per candidate (`smart_acca_review` schema). The slip is the most likely kept leg from each fixture in turn. If Groq fails, the slip is built from prices alone and the response says `reviewed: false`. Used picks now rule out every market of that fixture. SportyBet event prices are no longer cached in KV (a refresh writes nothing to KV), and at most 20 events are fetched per refresh. Tests: `tests/smart-acca.test.js`.

- **Update (2026-12-12): BetBoro slips and track record.** Each SmartACCA leg now carries `betboro` ({ url, market, outcome, label }) from `toBetBoroSelections` and `buildLinks` (now exported from `shared/betslip-match.js`), or null when BetBoro has no listing (a fallback web-search link is never sent). **Add to BetBoro** sends those legs to the extension's existing `AUTOBET_SLIP` filler and logs the muggy acca only when every leg was filled, at the product of the odds read off BetBoro's slip. Every logged slip is posted to `POST /api/smart-acca/slips` (table `smart_acca_slips`, migration 0019) with its legs and win chances; stake, odds and bookie are read from the active bet. `GET /api/smart-acca/slips?simulation=&days=30` joins History on event name and `logged_at` = the bet's `created_at` to get each slip's result, so the settle and cancel code is unchanged, and returns wins against the prices' expected wins plus the net result. The panel shows that as one line under the card. Tests: `tests/smart-acca-slips.test.js`.

- **Fix (2026-12-12): BetBoro double chance went in as match result.** `selectOutcome` in `extension/content/betboro.js` walked up from the market header until it found any price tiles, so when the Double Chance tiles were not directly under their header it climbed into the page and clicked the first Match Result tile. The walk now stops before the scope takes in another dictionary market's header, and every matching header is tried. Independently, the panel compares each filled BetBoro leg's slip price with SmartACCA's (`extension/shared/slip-check.js`, 20% limit) and logs nothing if any leg is off, telling the user to clear the slip. Tests: `tests/slip-check.test.js`.

- **Fix (2026-12-12): BetBoro slip rows are checked by BetBoro's own names.** BetBoro's odds API (`market_name`, selection `name`) shows the slip wording: "Match Result" / "Liverpool FC", "Double Chance" / "Liverpool FC or Draw", "Total Goals Over/Under" / "Over 2.5", "Both Teams to Score" / "Yes", plus Total Corners and Total Cards. `extension/shared/betboro-markets.js` now maps each card header to that market name (`slipMarket` on the resolved spec) and builds the selection name from a slip row's own "Home V Away" line (`slipSelectionName`, `slipRowMatches`). `extension/content/betboro.js` snapshots the slip's rows before clicking and accepts the leg only when a new row shows exactly that market and selection; otherwise the leg fails with what the row actually shows. The row's own price is reported. Markets without confirmed slip wording (Draw No Bet, handicaps) keep the older outcome-text check, and arb Autobet uses the same path. Tests: `tests/betboro-slip.test.js`.

- **Change (2026-12-12): SmartACCA's Add to BetBoro is log-only again.** Filling BetBoro could not find its Double Chance card, and most SmartACCA legs are double chance, so the user fills BetBoro by hand. The button logs the muggy acca at the combined odds typed in a new *BetBoro combined odds* box (pre-filled with SmartACCA's price) and records it for the track record. The server still returns each leg's `betboro` details, the filler and its slip-row check stay in place for Bet Builder and arb Autobet, and `extension/shared/slip-check.js` is kept unused for a future return of the fill. Add to SportyBet is unchanged.

- **Fix (2026-12-12): Bet Builder legs came back "Several fixtures fit".** The Bet Builder pool held simulated SRL copies of top-league matches ("Liverpool FC SRL v Leeds United SRL", 28 on the day), and team scoring ignores the suffix, so the real match and its copy tied at 1.0 and the matcher refused to guess. `shared/betslip-match.js` now gives each fixture a variant (`fixtureVariant`: srl, virtual, women, uNN, reserves) and only scores fixtures whose variant equals the leg's: women's, youth and reserve markers come from team names only, while a simulated or virtual league marks the whole fixture. "W" is now ignored in name comparison like "Women" already was, and "LFC" (Ladies FC) counts as a women's marker, so "Nottingham Forest Lfc" no longer shadows the Premier League Forest. `scripts/build-match-feed.js` also leaves SRL and virtual matches out of the pool (`isVirtualFixture`). On the day's feed plus pool, self-matching every fixture went from 812 to 857 of 879 resolved, with none lost. The panel's garbled "Â·" / "â€¦" text (a cp1252 round-trip) is repaired. Tests: `tests/betslip-variants.test.js`.

> **Fix (2026-12-12): tip-sheet picks written as sentences.** "Dortmund to beat Augsburg" and "Leipzig to win at Köln" were skipped as unsupported, and the team-name fallback booked "PSG to beat Paris FC" on Paris FC. `selectionSide` now reads "<team> to beat/defeat/win ..." and matches only the team before "to", skips the pick when the rest names another market (to nil, either half, & over 2.5, by 2 goals) or when the opponent resolves to the same side, and never matches a name hidden inside any other sentence. `sportybetSelection` also books "X or Draw" as double chance and "X Draw No Bet" / "X (DNB)" as draw no bet when the market label is generic. Tests: `tests/betslip-picks.test.js`.

> **Added (2026-12-12): Bet Builder shows what each pick books on SportyBet.** `extract` now returns `matched[].sportybet = { status, label, odds, priceCheck }`: `describeBooking` turns the booking into words ("Borussia Dortmund to win", "Over 2.5 goals"), `bookingPrice` reads SportyBet's live event book (falling back to the feed's 1X2 price), and `priceGap` flags a slip price more than 25% from SportyBet's, which usually means the wrong market or fixture. Status is booked, not-offered (SportyBet refused it when the slip was made), over-limit (past 20 picks), not-booked (no slip) or unsupported. The event-book reader moved unchanged from `functions/api/smart-acca.js` to `shared/sportybet-prices.js`; extract fetches at most 20 event books per scan, which with a full slip's share probes stays under the free plan's 50 outbound requests. Panel: a "SportyBet:" line under each pick, amber when the price is off. Extension v0.3.8. Tests: `tests/betslip-preview.test.js`.

> **Added (2026-12-12): SmartACCA Past picks.** The `smart-acca-daily` Worker (crons 06:30 and 07:00 UTC) runs SmartACCA's own handler in-process and saves the response's new `shortlist` (every shortlisted leg, unrounded chance, `pickRank` 1-4 for the day's 4-fold) to D1 `smart_acca_legs` (migration 0020), falling back to a treble or double on a thin day. Legs are graded from SportyBet's event record (`fetchSportyBetEvent`): `finalScore` adds up the two halves so extra time is ignored, `gradeBooking` settles 1X2, double chance, draw no bet, goals over/under and BTTS (corners/bookings stay "ungraded"), and a match with no result 3 days after kickoff is voided. `GET /api/smart-acca/past` grades up to 15 more events on open and returns day cards (the double/treble/4-fold are the top 2/3/4 picks, since `buildAcca` takes legs in strength order), running totals at the panel's stake, and the honesty table (`calibrationBands`). Predictions only: no wallet, bet, History or REAL/SIMULATION involvement, and no KV writes. Extension v0.4.0: a "Past picks" fold-out under the track record. Tests: `tests/smart-acca-past.test.js` and the snapshot cases in `tests/smart-acca.test.js`.

## 24. Bookie Health Panel

- **New feature.** The Wallets page has a **Bookie Health** table under Rebalancing Hints. One row per bookie shows its current balance (with the amount still in play as a sub-label), lifetime deposits and withdrawals, mug bets placed, **Mug cover** (mug cost as a share of arb profit: amber under 15%, green 20–35%, grey above), settled mug-bet P/L, arb/free-bet P/L and an exact **Account P/L** — the picture the bookmaker has of this punter. A footer totals every bookie, and the table is compact enough to fit the centre column without scrolling.
- **How Account P/L stays exact.** Every wallet movement is already persisted: stakes debit at placement, settlements credit, and top-ups/withdrawals/profit takes are `wallet_transfers` rows. So `Account P/L = balance + open stakes + withdrawn − deposited` needs no per-row attribution; adding the stakes still in play makes it a settled result instead of dipping while a bet runs. `Arb P/L = Account P/L − Muggy P/L`, and muggy P/L comes straight from settled `history` rows where `kind = 'muggy'`.
- **Files created/modified.** New: `functions/api/wallets/bookie-stats.js`, `src/lib/bookieStats.ts`, `src/components/BookieHealthPanel.tsx` + `.css`. Modified: `src/types.ts` (`BookieStat`, `BookieStatsPayload`), `src/components/WalletsDashboard.tsx` (renders the panel and passes `refreshToken` so settlements and mug stakes repaint it), `ARCHITECTURE.md`.
- **How it connects.** `GET /api/wallets/bookie-stats?simulation=` aggregates `wallet_transfers`, `history` (muggy only) and `active_bets` (via `loadLockedByBookie`), then joins them onto `loadWallets` by bookie name, so the MOMO pseudo-bookie in `wallet_transfers` never appears as a row.



> **Added (2026-12-12): Monthly scoreboard.** `GET /api/history/monthly?simulation=&months=6` (read-only) groups non-cancelled History rows by UTC calendar month into arbs, free bets (`kind = 'free'` or `is_free_bet`) and mug bets (`kind = 'muggy'`), with "what's left" = all three added up and `mugCover` = mug cost ÷ arb profit, the same definition and 20–35% target as Bookie Health's Cover column. Months use History's own day rule, now in `shared/history-day.js` (moved unchanged from `functions/api/history.js`), so each month equals History's total for it. Open mug bets in `active_bets` are reported separately. `src/components/MonthlyScoreboard.tsx` sits under Bookie Health on Wallets and refreshes on the same `refreshToken`. The legacy `mug_bets` table is not read (empty in production; mug bets settle into History). Tests: `tests/history-monthly.test.js`.

> **Changed (2026-12-12): mug-bet sizing follows arb profit, not balance.** November's real ledger showed mug cover at 57%: 13 long-odds accas lost 68% of their stakes. The old camouflage protocol (1% of a bookie balance daily, 2.5% at weekends) is replaced by `shared/mug-plan.js`: on each day you place arbs, one mug bet per bookie used, at 25% of that day's locked-in arb profit there (`active_bets` stake × `profit_percent`, or `history.net_profit` for arbs settled the same day), rounded down to 5, or to 10 from GHS 50, at least GHS 5. Two mug bets that both lose still leave about half the day's profit. Days are the day bets were placed (local window from the client), never the settle day. `GET /api/mug-bets/plan` serves it; the extension's SmartACCA stake (slip now defaults to Double), the dashboard's Mug Bets form and the Bankroll plan card all use it. Mug cover is now green anywhere up to 35% and amber above (Bookie Health and the monthly scoreboard). Extension v0.4.1. Tests: `tests/mug-plan.test.js`.

> **Added (2026-12-12): weekend fan bet and one-click slip settling.** `GET /api/fan-bet?team=` (read-only) finds the team's next match within 8 days in the tracked feed plus Bet Builder's wider pool (KV `feed-matches-pool`), preferring a weekend kickoff (Friday 17:00 to Sunday, UTC). Teams match by an exact key (`fanKey`: accents, punctuation and club words such as "FC" dropped, every other word kept), so FC Barcelona never matches Barcelona Guayaquil or FC Barcelona Atletic; a name that matches nothing returns suggestions instead. It returns the "<team> to win" 1X2 booking, SportyBet's live price and BetBoro's match page. The feed loader moved unchanged from `smart-acca.js` to `shared/feed-fixtures.js` so both use it. In the extension's Bet Builder tab, "Weekend fan bet" holds one team per bookie (default FC Barcelona on SportyBet, Liverpool FC on BetBoro), a stake (default GHS 10) and a mode; it books the SportyBet slip through the share endpoint, and logs both as `kind = 'muggy'` active bets named "Fan bet - Home vs Away" with kickoff and `sr_event_id`, so they count in mug cover. The Bankroll plan shows a "Weekend fan bet" card (2.5% of the stake per arb in steps of 5, at least GHS 10). `GET /api/smart-acca/results?simulation=` (read-only, at most 20 SportyBet lookups) grades open SmartACCA slips and fan bets from final scores with the Past picks grading: lost as soon as a leg loses, won with payout = stake × logged odds with void legs at 1.00, void, pending, or unknown for corners/bookings. Slips now save each leg's SportyBet booking; older slips are rebuilt from market and selection. Active Bets shows the verdict and the leg scores on each such card, and its one-click Settle (after a confirm) sends the normal settle request (`loss`, `win` with `payoutAmount`, or `void` both), so the ledger code is unchanged. Extension v0.4.2. Tests: `tests/fan-bet.test.js`, `tests/smart-acca-settle.test.js`.

> **Added (2026-12-13): one-click arb settling, after the user confirms.** `GET /api/arb-results?simulation=` (read-only, at most 20 SportyBet lookups) returns the 90-minute and half-time score for open arbs with an `sr_event_id` whose kickoff was over 150 minutes ago: `final`, `called-off`, `pending`, or `no-result` when SportyBet has none 3 days after kickoff. `shared/arb-settle.js` reads the arb finder's leg labels back (`parseArbSelection`): 1X2, double chance, draw no bet (void on a draw), BTTS, and over/under totals for goals (match, team, 1st/2nd half) plus bookings, cards, corners, shots, shots on target, tackles and throw-ins. SportyBet keeps only the score once a match ends, so stat markets ask the user for the count as the bookie shows it. Asian handicap (its stored line is ambiguous), whole and quarter lines, and both legs winning stay on the manual form. `arbSettlement` turns the two leg results into the existing settle request (`win` with `winner`, `void` with `voided`/`remaining`, or `loss`); Active Bets shows the score, any count box and the outcome, and its Confirm button settles only after a confirm dialog that lists both legs and asks the user to check both bookies first. No KV, no cron, no change to the ledger code. Tests: `tests/arb-settle.test.js` (including requests sent through the real settle endpoint).

> **Added (2026-12-13): arb share per bookie.** `GET /api/wallets/bookie-stats` now returns `pattern` per bookie from `shared/arb-pattern.js`: over the last 30 days, every leg that put money down there (both legs of an arb, a mug bet's staked leg, a free bet and its hedge; cancelled bets excluded), from History by `logged_at` and from Active Bets by `created_at`. It reports arb, mug and free bet counts, the arb share, the number of UTC days with an arb there but no mug bet there, and the last mug bet. `warn` is set above 80% arbs (the mug rule alone gives about 70–85% on busy days) or on any uncovered day. Bookie Health shows an "Arb share" column and lists the flagged bookies with "Place your next mug bet here". Read-only. Tests: `tests/arb-pattern.test.js`.

## 25. Mug Tax Badge (advisory) — removed

> Removed 2026-12-11: the badge changed nothing (arbs log freely), so `MugOwedBadge`, `src/lib/mugStatus.ts` and `functions/api/mug-status.js` were deleted. The simulation-mode banner went at the same time; the header toggle still shows the mode. The notes below are kept as history.

- **Behaviour change.** The daily mug-bet gate no longer blocks an arb. Grabbing a live arb comes first and the acca gets placed minutes later, so `MUG_GATE_ENABLED` stays `false` and the debt is surfaced instead of enforced. The old gate could never have enforced the new order anyway: it ran before the insert and counted any open position as coverage, so the first logged arb exempted both its bookies.
- **New endpoint.** `GET /api/mug-status?simulation=&from=&to=` returns every funded bookie (`wallets.balance > 0`) with `muggedToday`, plus an `owed` list. A mug bet counts for the day it was logged, open (`active_bets.kind = 'muggy'`, `created_at` in window) or settled (`history.kind = 'muggy'`, `logged_at` in window, not cancelled). The window is the browser's local midnight-to-midnight pair from `localDayWindow`.
- **UI.** `src/components/MugOwedBadge.tsx` sits in `App.tsx`'s `Shell`, so it shows on every route, refreshes every 60s and on tab focus, and renders nothing once every funded bookie has had its mug bet. It links to Wallets → Mug Bets.
- **Files created/modified.** New: `functions/api/mug-status.js`, `src/lib/mugStatus.ts`, `src/components/MugOwedBadge.tsx`, `src/components/MugOwedBadge.css`. Modified: `src/App.tsx`, `ARCHITECTURE.md`.

## 26. Committed Float View

- **New feature.** Stakes are debited the moment a bet is logged, so a wallet's `balance` is only the free cash — nothing on the page said where the rest was or when it returned. The Wallets page now has a **Committed Float** card: free / committed / account total, the per-bookie split, the amount settling today, and a "coming back" schedule grouped by kickoff day. It also reports `freeFloor` (the smallest funded balance) as the biggest per-leg stake the next arb can safely use, which is the binding number on a two-bookie, five-leg budget.
- **Release date.** `date(kickoff)`, falling back to `date(created_at)` when a bet has no kickoff (mug bets logged from the panel do not carry one). A bet is assumed to free its stakes after its match settles.
- **Files created/modified.** New: `functions/api/wallets/committed-float.js`, `src/lib/committedFloat.ts`, `src/components/CommittedFloat.tsx`, `src/components/CommittedFloat.css`. Modified: `src/components/WalletsDashboard.tsx` (card above Bookie Health, keyed on the same `refreshToken`), `ARCHITECTURE.md`.
- **How it connects.** Read-only over `wallets` + `active_bets` in the selected mode; no writes, no new bindings. Refreshes every 60s and on tab focus so a settlement shows up without a reload.

## 1xBet as a fourth bookie (2026-12-13)

- **Why.** SportyBet and MSport share one price source, so arbs came almost only from SportyBet v BetBoro. 1xBet prices on its own, has bookings and corners on most big matches, and is on the Gaming Commission of Ghana's 2026 register.
- **What is read.** From each league listing: 1X2, double chance, goals over/under and BTTS. For matches SportyBet prices bookings or corners on (at most 120 a run), the match page gives every goals line, and the full-match "Cards" and "Corners" sub-markets are read. Only "Cards" counts like SportyBet and BetBoro bookings (yellow 1, red 2, max 3 per player); "Yellow Cards" and "Cards. Stats" count differently and are never read. 1xBet bookings arbs carry a note saying so.
- **Joining.** 1xBet has no Sportradar ids, so `fetch-odds.js` ties each game to a SportyBet event (`shared/onexbet.js`: kickoff within 10 minutes, both teams agreeing, youth never against senior, exactly one candidate) and saves it under that `sr:match` id in `data/onexbet.json`; `find-arbs.js` then joins it like the others. Unmatched games are dropped.
- **Rule difference.** 1xBet lets bets stand once 80 minutes are played; SportyBet and BetBoro void an abandoned match unless it is decided. Rare, but an abandoned match could settle one leg and void the other.
- **Files.** New: `shared/onexbet.js`, `tests/onexbet.test.js`. Modified: `scripts/fetch-odds.js`, `scripts/find-arbs.js`, `shared/deeplinks.js` (`ONEXBET`, `BOOKMAKERS`, match link), `src/components/ArbCalculator.tsx`, `.github/workflows/odds-refresh.yml` (step name). Being in `BOOKMAKERS` gives 1xBet a wallet on the Wallets page (`ensureWallets`), no migration.

## BoltBet, BetPawa and Soccabet removed; Betano and Betika looked at (2026-12-13)

- **Removed.** None of the three offered bookings or corners, which is where the arbs come from; BoltBet had been off since early December and BetPawa/Soccabet since November. Their fetchers, loaders, deep links, match-feed hooks and debug scripts are gone, and they are out of `BOOKMAKERS`. Their D1 wallet rows stay (no migration): `loadWallets` hides a wallet whose bookie is no longer in `BOOKMAKERS` unless it still holds money.
- **Betano and Betika not added.** Both have usable markets (Betano prices on its own and shares match ids with BetBoro; Betika carries Sportradar ids), but both refuse automated requests from the scraper (403 bot protection), so they are not scraped.
- **Files.** Removed: `scripts/fetch-betpawa.js`, `scripts/fetch-soccabet.js`, `scripts/check-betpawa.js`, `scripts/dump-betpawa.js`, `scripts/test-scroll.js`, `betpawa-debug.html`, `data/betpawa.json`, `data/soccabet.json`. Modified: `scripts/fetch-odds.js`, `scripts/find-arbs.js`, `scripts/build-match-feed.js`, `shared/deeplinks.js`, `shared/wallets.js`, `shared/betslip-match.js`, `shared/betslip-prompt.js`, `src/components/ArbCalculator.tsx`, `.github/workflows/betbuilder-pool.yml` (comment), tests, `README.md`, `ARCHITECTURE.md`.

## Betano by hand, beside BetBoro (2026-12-13)

Betano is still not scraped, but it is now a bookie: it is in `BOOKMAKERS` (so it gets a wallet) and in the ArbCalculator list. Betano and BetBoro share match ids and their fair prices are nearly the same, but Betano's margin is smaller, so it usually pays more on the same bet. Its card rules match SportyBet's and BetBoro's (yellow 1, red 2, max 3 per player).

- **Check Betano link.** `find-arbs.js` adds `betanoUrl` to every BetBoro leg (`betanoMatchUrl` in `shared/deeplinks.js`: `https://www.betano.com.gh/match-odds/{home}-{away}/{betBoroId}/`; Betano ignores the slug). `ArbsTable.tsx` shows it as "Check Betano ↗" under the BetBoro pill.
- **Placed on Betano instead.** In `LogArbModal.tsx` a BetBoro leg has a switch that changes the leg's bookie to Betano and makes its odds editable. Changing the odds re-splits the same total so both sides pay the same (stake ∝ 1/odds); the worst-case profit, the balance hint and the saved leg use Betano and the typed price. The Betano wallet is debited like any other.

## Bet Builder: Gemini Flash first, "<team> win" picks (2026-12-13)

- **Vision model.** A 16-row tip table took free Gemma (`gemma-4-26b-a4b-it`) ~42 s, past the 40 s timeout, so every long slip failed; Gemini Flash read it in ~13 s at full image detail. `shared/vision.js` now defaults to `gemini-flash-latest` and falls back to Gemma (60 s budget) when Flash times out **or** answers 429 (its free daily quota is smaller). Each switch is logged (`vision: … trying …`) so `wrangler pages deployment tail` shows it. A `VISION_MODEL` set on the deployment still wins; Gemma's backup is then Flash.
- **"<team> win" picks.** Tip tables write the result as "Atlético win"; `selectionSide` rejected it as a sentence, so those legs matched but were never booked. `BARE_WIN` now maps "<team> win(s)" to that side's 1X2 outcome (SportyBet and BetBoro); a team not in the fixture or a longer phrase ("win to nil") still books nothing.
- **Note.** `wrangler.jsonc` binds `FOOTBALL_DATA` with `remote: true`, so `wrangler pages dev` reads and writes the production KV.
- **Tests.** `tests/vision-backup.test.js`, `tests/betslip-picks.test.js`.
