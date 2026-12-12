# football-scout-api

A football scouting dashboard: upcoming fixtures across 27 competitions (top-5 European
leagues plus Primeira Liga, Eredivisie, Belgian Pro League, EFL Championship, Brasileirão,
Süper Lig, Danish Superliga, Champions League, Conference League, EFL Cup, FA Cup, the World Cup,
UEFA Nations League and Friendlies, plus Africa Cup of Nations and World Cup qualifying) for
**now through seven days from now**, match-winner odds from API-Football, and a friendly AI
scout preview per match built from DeepSeek search plus the prices the odds pipeline already
fetched.

Data gathering is fully decoupled from page views:

```
GitHub Actions (00:01, 12:01 UTC, or manual)
  └─ scripts/sync.js                      (fixture pages capped; odds fetched for all eligible matches)
       ├─ API-Football  → /fixtures?date=<day> with pagination, then filter to 16 leagues
       │                  + /odds?fixture=<id> for all eligible matches (6.5s apart)
       ├─ DeepSeek      → 2-sentence analysis for matches with odds (3 at a time)
       └─ Cloudflare KV → snapshot-latest (+ snapshot-<YYYY-MM-DD> archive)

Visitor → Pages Function → KV read (0 API-Football requests)
```

The Pages Function never calls API-Football or DeepSeek, so traffic can never drain the quota.

## Stack

| Layer | Tech |
| --- | --- |
| UI | React 19 + TypeScript, Vite 8 |
| Hosting | Cloudflare Pages (Functions + KV + D1) |
| Sync job | GitHub Actions + a Node 20 script using `axios` |
| Fixtures/odds | [API-Football v3](https://www.api-football.com/) |
| AI | [DeepSeek](https://api-docs.deepseek.com/), optionally via Cloudflare AI Gateway |
| Lint | Oxlint |

## Project layout

```
shared/leagues.js              Single source of truth for the 27 tracked leagues
shared/deeplinks.js            Bookmaker names + verified per-fixture deep links
shared/teams.js                Team-name normalisation for matching/deduping
shared/betslip-prompt.js       Vision prompt + JSON contract for betslip extraction
shared/betslip-match.js        Resolves extracted betslip legs against the match feed
shared/wallets.js              Mode-scoped wallet + liquidity queries for the wallet Functions
.github/workflows/odds-refresh.yml  Scrape odds, build feeds, publish to KV
workers/dispatch-trigger/      Cloudflare Cron Worker that dispatches the workflow every 15 min
workers/smart-acca-daily/      Cron Worker: saves SmartACCA's morning picks and grades them (Past picks)
functions/api/matches.js       GET /api/matches - KV feed-matches (odds refresh output)
functions/api/arbs.js          GET /api/arbs - KV feed-arbs (arbitrage output)
functions/api/analysis.js      GET /api/analysis - on-demand DeepSeek preview with live search + odds comparison
functions/api/standings.js     GET /api/standings - league table via football-data.org
functions/api/bet-builder/extract.js  POST /api/bet-builder/extract - screenshot -> matched legs
functions/api/wallets.js       GET /api/wallets - wallets + available liquidity for one mode
functions/api/wallets/[id].js  PATCH /api/wallets/:id - log a deposit / withdrawal
functions/api/wallets/[id]/transfers.js  POST - log a deposit/withdrawal (human-sized amounts)
functions/api/wallets/refresh.js POST /api/wallets/refresh - wipe a mode's ledger and reopen wallets
functions/api/transfers.js    GET /api/transfers - cash-flow ledger + totals
functions/api/active-bets.js  POST /api/active-bets - log a two-leg arb into the ledger
functions/api/active-bets/[id]/settle.js  POST - settle a bet, move the result to history
functions/api/history.js      GET /api/history - settled arbs by date range + weekly outlay
migrations/                    D1 schema + seed (wallets, active_bets, history, wallet_transfers)
scripts/fetch-odds.js          Scrapes SportyBet / MSport / BetBoro into data/*.json (BoltBet opt-in: --with-boltbet)
scripts/fetch-betpawa.js       Playwright scrape of BetPawa, incl. kickoff parsing -> data/betpawa.json
scripts/fetch-soccabet.js      Playwright + socket capture of Soccabet (isd.js) -> data/soccabet.json
scripts/find-arbs.js           Cross-bookie arbitrage scanner
scripts/build-match-feed.js    Merges bookmaker dumps into public/matches.json
src/App.tsx                    Route switch, feed loading, upcoming + league filters
src/components/                Header, Sidebar, MainFeed, RightSidebar, LeagueTable, WalletsPanel (+ CSS)
src/lib/                       Fetch helper, formatting, wallet API client, simulation mode
src/types.ts                   Snapshot payload types
public/_redirects              Serves the SPA for client-side routes
```

## One-time setup

### 1. Create the KV namespace

```bash
npx wrangler kv namespace create FOOTBALL_DATA
```

Copy the returned `id` into [`wrangler.jsonc`](./wrangler.jsonc) (replacing the placeholder
value `dbf948e365cd4d95ba73cebf4bb35a0a`, which Wrangler generated for local development) and
use the same value as the `CF_KV_NAMESPACE_ID` GitHub secret. For preview deployments, also add
a `preview_id` with the id of `wrangler kv namespace create FOOTBALL_DATA --preview`.

> Alternatively, bind it in the Cloudflare dashboard: **Pages → your project → Settings →
> Functions → KV namespace bindings**, with the variable name `FOOTBALL_DATA`.

### 2. Create the D1 database

Wallet management and simulation mode read `wallets` / `active_bets` from D1 (binding `DB`).

```bash
npx wrangler d1 create football-scout-db
```

Copy the returned `database_id` into the `d1_databases` entry in [`wrangler.jsonc`](./wrangler.jsonc)
(replacing the placeholder `00000000-0000-0000-0000-000000000000`), then apply the schema:

```bash
npm run db:migrate:local   # local SQLite, used by `wrangler pages dev`
npm run db:migrate         # production database
```

Both commands apply every file in `migrations/` in order, so re-running them after adding a
migration (e.g. `0002_history_details.sql`, which adds the leg/stake columns `History` displays,
or `0004_wallet_transfers.sql` for the cash-flow ledger) is safe.

The migration seeds four wallets per mode: `is_simulation = 1` at 250 GHS each (the "Reset
Simulation Wallets to 1,000 GHS" target) and `is_simulation = 0` at 0 GHS.

### 3. Add GitHub repository secrets

| Secret | Where to get it |
| --- | --- |
| `CF_ACCOUNT_ID` | Cloudflare dashboard → any zone/Workers overview (right-hand account id) |
| `CF_KV_NAMESPACE_ID` | Output of the `kv namespace create` command above |
| `CF_API_TOKEN` | Cloudflare → My Profile → API Tokens → create a token with **Workers KV Storage: Edit** (scoped to your account) |
| `VAPID_PUBLIC_KEY` | Output of `npm run push:keys`. Also set as a Pages *variable* so `/api/push/key` can serve it |
| `VAPID_PRIVATE_KEY` | Output of `npm run push:keys`. Actions secret only — never sent to the client |
| `VAPID_SUBJECT` | `mailto:you@example.com`, or your site URL |

Pages Functions need two more, set as Pages secrets (not Actions secrets):

```bash
npx wrangler pages secret put GEMINI_API_KEY          # bet-builder vision (free tier)
npx wrangler pages secret put FOOTBALL_DATA_ORG_TOKEN # league tables
```

Pages deploys come from Cloudflare's Git integration, not a GitHub Actions workflow, so there is
no deploy job to add these to. They live on the Pages project: **Pages → your project →
Settings → Variables and secrets**, or the `wrangler pages secret put` commands above. Preview
deployments need their own copy unless you mark the secret for *All environments*.

Add the Actions ones under **Settings → Secrets and variables → Actions → New repository secret**.

### 3b. Protect the site with Cloudflare Access

Every `/api/*` request passes through `functions/api/_middleware.js`, which verifies the
Cloudflare Access token (`Cf-Access-Jwt-Assertion`) itself, so the API stays closed even if Access
is misconfigured. **Without the variables below the API answers 503**, so set up Access first,
then the variables, then deploy.

1. **Zero Trust → Access → Applications → Add → Self-hosted.** Add every hostname the site is
   served on: `<project>.pages.dev`, `*.<project>.pages.dev` (preview deployments) and any custom
   domain. The Pages "Enable access policy" toggle alone protects previews only, not production.
   Pick a session duration (e.g. 30 days, so the installed PWA rarely asks you to sign in).
2. **Policy "Owner"**: action *Allow*, include *Emails* = your address, login method One-time PIN.
3. **Policy "Extension"**: action *Service Auth*, include *Service Token* = a new token (e.g.
   `oddtor-extension`). Service tokens are ignored by *Allow* policies. Paste the client id and
   secret only into the extension's side panel (Settings), never into git or `.dev.vars`.
4. **Public path overrides** (exact paths) so the PWA can still be installed — browsers fetch the
   manifest without cookies: `/manifest.json`, `/icon-192.png`, `/icon-512.png`, `/favicon.png`.
   Leave `/api/*`, `/sw.js` and the app pages protected.
5. **CORS**: enable *Bypass options requests to origin*. The middleware answers preflights itself
   and only for the origins in `ACCESS_ALLOWED_ORIGINS`; a preflight never reaches an endpoint.
6. **Pages variables** (Production and Preview):

| Variable | Value |
|---|---|
| `ACCESS_TEAM_DOMAIN` | `<team>.cloudflareaccess.com` |
| `ACCESS_AUD` | The application's *Application Audience (AUD) Tag* (comma-separate several) |
| `ACCESS_ALLOWED_ORIGINS` | `chrome-extension://<id>` from `chrome://extensions` (comma-separate several) |

Then check: signed out, `/api/wallets` is refused; the dashboard works after signing in; the
extension loads the arb feed once its service token is saved.

Local `wrangler pages dev` has no Access in front of it: set `ACCESS_DEV_BYPASS=1` in `.dev.vars`.
The flag is honoured only on `localhost`, `127.0.0.1` and `[::1]`. Middleware tests: `npm test`.

### 4. Publish the feeds

Actions → **Odds refresh** → *Run workflow*, or locally:

```bash
node scripts/fetch-odds.js            # data/sportybet.json, data/msport.json, …
node scripts/fetch-betpawa.js         # data/betpawa.json (Playwright)
node scripts/fetch-soccabet.js        # data/soccabet.json (Playwright)
node scripts/find-arbs.js             # public/arbs.json
node scripts/build-match-feed.js --no-ai   # public/matches.json
```

The workflow uploads both files to KV; until it has run once, the site falls back to the JSON
files committed under `public/`.

## Local development

```bash
npm install
npm run preview   # builds + serves the Pages app (Functions + local KV) on :8788
npm run dev       # Vite on :5173, proxies /api -> :8788
```

To work with fresh data locally, run the three scripts above and then load the app — `npm run
dev` serves `public/` directly, so no KV seeding is needed.

`/api/wallets` needs its D1 tables: run `npm run db:migrate:local` once before the first `npm run
preview`. `npm run dev` proxies `/api` to `:8788`, so run `preview` alongside it when working on
wallets.

Other scripts: `npm run build`, `npm run lint`, `npm run deploy`.

## API

| Endpoint | Purpose |
| --- | --- |
| `GET /api/matches` | Match feed from KV (`feed-matches`); 404 until the workflow has run |
| `GET /api/arbs` | Arbitrage feed from KV (`feed-arbs`), including tracked arb history; 404 until the workflow has run |
| `GET /api/analysis` | On-demand DeepSeek note with live search plus odds comparison, cached 6 h per fixture and price set |
| `GET /api/standings` | League table window for a fixture, from football-data.org |
| `POST /api/bet-builder/extract` | Betslip screenshot → extracted legs matched to the feed, with SportyBet/MSport/BetBoro deep links (cached 24 h per image hash) |
| `GET /api/wallets` | Wallets + available liquidity for one mode (`?simulation=1` or `0`), plus total and today's realised profit, cash-flow totals and the bookies with bets pending settlement, from D1 |
| `PATCH /api/wallets/:id` | Set a wallet balance (`balance`) or apply a `delta`, scoped to that mode's `is_simulation` |
| `POST /api/wallets/:id/transfers` | Logs a deposit or withdrawal (`kind`, `amount`, `momo`): no amount cap, repeatable any time; a top-up is limited by the Momo reserve and a withdrawal by the bookie balance |
| `GET /api/transfers` | Deposit/withdrawal ledger for one mode with totals (count, deposited, withdrawn, net) |
| `POST /api/wallets/refresh` | Start afresh: deletes active bets, history and cash-flow rows for the mode (`scope: "all"` for both) and re-opens every wallet at one balance |
| `POST /api/active-bets` | Log a two-leg arb: debits both stakes from the bookie wallets and inserts the bet (with the match kickoff), as one batch. `profit_percent` is recomputed server-side and `is_simulation` follows the UI toggle |
| `GET /api/active-bets` | Unsettled bets for one mode (`?simulation=1` or `0`), newest first |
| `DELETE /api/active-bets/:id` | Cancels a logged bet: refunds both stakes to their bookies, deletes the row and writes a zero-profit `cancelled` row to `history` |
| `POST /api/active-bets/:id/settle` | `{ outcome }` → `win` (`winner`) pays `stake × odds`; `void` (`voided`, plus `remaining`/`cashOutAmount` for a single cancelled leg) refunds the cancelled stake(s); `cashout` (`winner`, `cashOutAmount`) credits the manual amount. Writes `history` (with `settlement_type`), deletes the bet |
| `GET /api/history` | Settled arbs for one mode (`?simulation=1&from=YYYY-MM-DD&to=YYYY-MM-DD`), plus weekly outlay (active stakes + stakes settled since Monday) |
| `GET /api/push/key` | VAPID public key for Web Push subscriptions; 503 until `VAPID_PUBLIC_KEY` is set |
| `POST /api/push/subscribe` | Stores one browser's push subscription in KV (`push-sub:<fingerprint>`), tagged with the origin it was created on |
| `POST /api/push/unsubscribe` | Drops a subscription by endpoint |
| `POST /api/wallets/cash-out` | Profit withdrawal: `allocations: [{ walletId, amount }]` plus `bankroll`, each capped at `balance − locked` and the total at total profit; logs `PROFIT_WITHDRAWAL` |
| `GET /api/mug-bets` | Mug bets for one mode (open first) plus lifetime totals |
| `POST /api/mug-bets` | Logs a mug bet and debits the stake from that bookie |
| `POST /api/mug-bets/:id/settle` | `{ won }` ? a win credits `stake ? odds` back to the bookie, a loss changes nothing |

`/api/matches` returns the payload produced by `scripts/build-match-feed.js`:

```jsonc
{
  "status": "success",
  "date": "2026-10-23",
  "window": { "from": "2026-10-23", "to": "2026-10-24" },
  "generated_at": "2026-10-23T18:05:04.000Z",
  "match_count": 57,
  "matches": [
    {
      "fixture": { "id": 1234, "date": "2026-10-23T19:00:00.000Z" },
      "sr_id": "sr:match:72478654",
      "book_ids": { "betboro": { "regionId": "16", "competitionId": "92", "betBoroId": "91668574" } },
      "league": { "id": 39, "name": "Premier League", "logo": "..." },
      "teams": { "home": { "name": "...", "logo": "..." }, "away": { "name": "...", "logo": "..." } },
      "goals": null,
      "odds": [{ "value": "Home", "odd": "1.80" }],
      "book_odds": { "home": { "books": { "SportyBet": 1.80, "MSport": 1.85, "BetBoro": 1.78, "BoltBet": 1.90, "BetPawa": 1.82 }, "best": 1.90, "bookmaker": "BoltBet" } },
      "ai_analysis": null
    }
  ]
}
```

The client tries `/api/matches` first, then falls back to `/matches.json`, so a deployment
without KV data still renders.

## Match feed (SportyBet + MSport + BetBoro + BoltBet + BetPawa)

The match feed is generated from the bookmaker snapshots:

```bash
npm run build:matches   # node scripts/build-match-feed.js [--days 2] [--no-ai]
```

- Reads `data/sportybet.json`, `data/msport.json` and `data/betboro.json`, keeping the 1X2 market.
- Filters to the tracked leagues using `<country> <competition>`, because names such as
  "Championship" and "Premier League" exist in many countries.
- Joins the same fixture across bookmakers on the Sportradar id (`sr:match:…`), which all three
  quote. League + kickoff + team-name similarity ("Nottm Forest" vs "Nottingham Forest") is only
  a fallback for events without an id.
- Attaches BoltBet and BetPawa 1X2 prices after the merge (they carry no Sportradar id, so they
  are joined by team names; BoltBet is also confirmed by kickoff). Every book that quotes an
  outcome ends up in the breakdown, not just the three with Sportradar ids.
- Emits the best price per outcome plus a `book_odds` block. Each outcome carries
  `{ books: { <bookmaker>: price }, best, bookmaker }`, so the hover breakdown lists however many
  books quote it while the tile always shows the best price. Adding a book recalculates `best`
  and the `odds` array.
- Carries the Sportradar id through as `sr_id` on every match, which is what the bet-builder uses
  to open the fixture on SportyBet / MSport (`shared/deeplinks.js`).
- Adds a `book_ids.betboro` block (`regionId`, `competitionId`, `betBoroId`) when BetBoro quoted
  the fixture; its deep-link URL needs those three ids as well.
- Crests come from whichever bookmaker has them: MSport team icons, otherwise BetBoro's
  `participant_logos`, otherwise the card renders without a crest.
- Adds DeepSeek analysis when `DEEPSEEK_API_KEY` is set (`--no-ai` skips it).
- Leaves the existing feed untouched if nothing parses, so a failed run cannot blank the site.

The React app fetches `/api/matches`, falling back to `/matches.json` when KV is empty.

### Scout analysis on the match page

`GET /api/analysis?id=&home=&away=&league=&kickoff=&odds=&books=&sr=` ([functions/api/analysis.js](functions/api/analysis.js))
runs a two-step pipeline the first time a fixture is opened:

1. **Scout** — seven parallel `POST /v1/tools/search` calls on DeepSeek's Search API, one per
   angle group, each with `after:<yesterday>` and trimmed to the API's 128-character query limit:
   injuries/suspensions, predicted lineups and leak rumours, dressing-room and manager fallout,
   home form, away form, head-to-head/derby record, and odds movement. The top two results per
   topic become the research context; a failed topic is logged and skipped rather than failing
   the request. In parallel the function reads the prices the odds pipeline already fetched
   (`/api/arbs` → `arbs.json`, written by `scripts/find-arbs.js`) and keeps the markets for this
   fixture, with the best price and bookmaker per outcome.
2. **Analyst** — `POST /chat/completions` with that research, the 1X2 prices, the per-bookmaker
   1X2 comparison sent by the UI (`books`), and the extra-market board. The prompt asks for plain,
   friendly English (no betting slang, stat terms explained), explicitly forbids inventing facts
   or prices, and asks for at least three paragraphs: team news and lineup leaks, home form versus
   away power plus dressing-room mood, then the betting view naming two or three markets with
   their price and bookmaker, the one worth staking, the one to leave, and when to walk away.

The key stays server-side — calling DeepSeek from the browser would expose it:

```bash
npx wrangler pages secret put DEEPSEEK_API_KEY
```

Behaviour:

- Results are cached in KV under `analysis-<version>-<fixtureId>-<priceTag>` for six hours; the
  price tag is a short hash of the odds sent, so a price change forces a fresh write-up. If the
  search step failed, the note is cached for only ten minutes so the next click retries with fresh
  news.
- Thinking mode is explicitly **disabled** for these calls: DeepSeek enables it by default at
  `high` effort, and its chain-of-thought shares the `max_tokens` budget, which otherwise
  returned an empty `content` once the research context grew.
- A search failure never blocks the write-up: the prompt falls back to
  "No recent news found. Base analysis on odds only."
- The prompt forbids inventing injuries, suspensions, line-ups, transfers or head-to-head records;
  the model may only cite what the articles contain.
- Analyses baked into `matches.json` (via `npm run build:matches` with `DEEPSEEK_API_KEY`) take
  precedence over the on-demand endpoint.
- The response also returns `sources: [{ title, url }]`, which the UI does not render yet.
- `?refresh=1` bypasses the cache read (the UI's **Refresh** button uses it), and the cache key
  carries a version prefix so prompt changes invalidate old notes.

### League table for the expanded fixture

`GET /api/standings?league=&home=&away=&season=` ([functions/api/standings.js](functions/api/standings.js))
serves the competition table in the right sidebar when a fixture row is expanded. The table sits
above **Top Picks** and disappears when the row is collapsed.

- Source: [football-data.org](https://www.football-data.org/) v4. Register for a free token and
  set `FOOTBALL_DATA_ORG_TOKEN` (`.dev.vars` locally, Pages secret in production).
- Tables are cached in KV for 30 minutes per competition and season (their free tier allows
  10 requests/minute).
- The sidebar shows five rows around each team, with both highlighted; an ellipsis marks rows
  trimmed above/below.
- Team names differ between sources ("SC Telstar" vs "Telstar"), so rows are matched with the same
  token-similarity scoring used by the odds feed.
- Mapped competitions: Premier League, Championship, Serie A, Bundesliga, La Liga, Ligue 1,
  Eredivisie, Primeira Liga, Brasileirão, Champions League and World Cup. Cups, the Belgian Pro
  League, the Conference League and the international competitions have no table and return a
  friendly message instead.

## Bet builder

The **Bet Builder** lives in the Oddtor extension's side panel (it is no longer on the dashboard
home page). It turns a betslip screenshot — pasted, dragged or picked — into matched fixtures with
deep links, through `POST /api/bet-builder/extract`:

1. The extension downscales the image to ≤1600 px and re-encodes it as JPEG at 0.85
   (`extension/panel/panel.js`), so a 4 MB screenshot uploads at 150–400 KB.
2. The Function caches the extraction in KV by SHA-256 of the image (`betslip:v2:<hash>`, 24 h),
   then calls `deepseek-flash` with a strict `json_object` prompt (`shared/betslip-prompt.js`).
   DeepSeek rejects `json_schema`, so the shape is spelled out in the prompt. The prompt
   deliberately ignores the source bookmaker — a slip from bet365 or Pinnacle is converted to
   **our** local books, so no branding warning is ever raised.
3. `shared/betslip-match.js` resolves each transcribed leg against `feed-matches` — token-aware
   fuzzy team matching with the slip's price as a confirming signal (78/22). The price only
   weighs in for 1X2 legs, because `book_odds` carries no other market. The token gate is what
   keeps "Manchester United" off "Manchester City": `normalizeTeam` strips both `united` and
   `city`, so the stripped names alone are not enough. Club-form words that never separate two
   teams (`BK`, `Boldklub`, `SL`, …) are ignored on both sides, which is what lets "Odense BK"
   match "Odense Boldklub".
4. Matched legs are mapped twice, once per book the Builder offers:
   `toSportyBetSelections` (`shared/betslip-match.js`) yields booking ids — 1X2 by side,
   `Total Goals`/`Over-Under` (line taken from the selection, "Over 1.5"), Double Chance, Draw No
   Bet and BTTS — and `toBetBoroSelections` (`shared/betslip-betboro.js`) yields the BetBoro
   market/tile pair plus the fixture link. Team-total and other unlisted markets are skipped rather
   than guessed, so neither book can end up with a different bet than the screen shows.
5. Every hit carries a link for both books: `links.sportybet` and `links.betboro` from
   `shared/deeplinks.js`. SportyBet uses the Sportradar id; BetBoro needs its own
   region/competition/fixture ids, which `scripts/build-match-feed.js` attaches as
   `book_ids.betboro`.
6. Either book can be chosen, and the two behave differently:
   - **SportyBet** — `POST /api/arbs/share` mints a booking code for the ticked legs (or the whole
     scan), and the share link loads them into the betslip.
   - **BetBoro** — no booking API exists, so the Builder in the **Oddtor** extension's side panel
     sends `AUTOBET_SLIP` to the extension's background worker: it opens each
     fixture, clears the betslip once (first leg only) and clicks each outcome, then replies with
     `filled/total`. No stake is typed, and the button shows elapsed time while it runs because the
     extension answers only when the whole job is done.

```
POST /api/bet-builder/extract    multipart/form-data, field "image"
  → 200  { bookmaker, warnings, matched[], unresolved[], sportybetAccaUrl/Code/Warning,
           betboro{ legs[], skipped }, cached, stats }
  → 400  no image          413  over 8 MB        415  not PNG/JPEG/WebP/GIF
  → 502/504 vision failure                     503  GEMINI_API_KEY missing
```

`unresolved[]` echoes the leg with a `reason` (`missing-teams`, `no-candidates`,
`low-confidence`, `ambiguous`) plus up to three `candidates`, so the UI can offer a manual picker.
The same image is never billed twice: the extraction cache is keyed on the image hash, not on the
fixture feed, and matching re-runs against the live feed on every request so links stay fresh.

Limits: 8 MB per image, enforced server-side from `File.size` before the bytes are read; the
client downscales further. Requires `GEMINI_API_KEY` as a Pages secret (see step 2 above);
`OPENROUTER_API_KEY` is chained in as a fallback (see `shared/vision.js`). Groq's free tier
currently serves no vision model, so it is only kept as a last-resort provider.

Free tiers retire model ids without notice: a `404` from the provider is retried once against the
first vision-looking model the key lists, and the error names the model when nothing fits. Run
`node scripts/vision-models.js` to see what a key can use, then pin it with `VISION_MODEL`.

## Keeping odds fresh

`.github/workflows/odds-refresh.yml` runs every 15 minutes (GitHub's minimum is 5; runs can start
late under load) and publishes straight to KV, so the site never redeploys to update odds:

1. Restore `feed-arbs-history` from KV into `data/arbs-history.json`
2. `node scripts/fetch-odds.js` → `data/sportybet.json`, `data/msport.json`, `data/betboro.json` (BoltBet is off by
   default; `--with-boltbet` turns it back on, see the note at the top of the script)
3. `node scripts/fetch-betpawa.js` → `data/betpawa.json` (Playwright; real kickoffs parsed from the card)
4. `node scripts/fetch-soccabet.js` → `data/soccabet.json` (Playwright + socket; `continue-on-error` so a bad capture keeps the last snapshot)
5. `node scripts/find-arbs.js --alert-min=1.5` → `public/arbs.json` (with `arbs` + `history`) and `data/arbs-history.json`
6. `node scripts/build-match-feed.js --no-ai` → `public/matches.json`
7. The files are `PUT` into KV as `feed-matches`, `feed-arbs` and `feed-arbs-history`

Alerts: `find-arbs.js` only messages Telegram for arbs graded above the alert floor
(`--alert-min`, default 1.5%). Anything lower, or flagged as a palpable error (>7%), stays in
`arbs.json` but is suppressed from the phone; `TELEGRAM_TOKEN` and `TELEGRAM_CHAT_ID` come from
repository secrets on that step. Kickoffs in the message are rendered with
`Intl.DateTimeFormat`, so they follow the reader's timezone.

**Reminders until logged.** An arb that stays open is re-sent on every run (about every 15
minutes), marked `🔁 STILL OPEN — first alerted HH:MM` on Telegram and `🔁 Still open:` on push,
until a bet on that match is logged on the dashboard in either REAL or SIMULATION mode. Each run
reads the match ids (`sr_event_id`, falling back to the event name) of `active_bets` from D1 over
the Cloudflare REST API with `CF_ACCOUNT_ID` / `CF_API_TOKEN`; the token needs **D1 Read**. The
database id comes from `wrangler.jsonc` (override with `CF_D1_DATABASE_ID`). If the ledger cannot
be read, reminders carry on rather than going quiet. A run within 10 minutes of the last send
(a manual re-run) does not repeat it. The alert times are saved in `data/arbs-history.json` after
the alerts go out, so the next run knows what was sent.

### Phone notifications (Web Push)

Clicking **Allow alerts** in the header opts that browser into Web Push. From then on every arb
that clears the Telegram gates is also pushed to the phone, and tapping the notification opens
`/arbs?arb=<key>`, scrolled to and highlighting that card.

How it fits together:

| Piece | Location |
| --- | --- |
| Enable/disable control | `src/components/PushToggle.tsx`, `src/lib/push.ts` |
| Service worker (`push` + `notificationclick`) | `public/sw.js` |
| Subscription storage | `POST /api/push/subscribe` → KV `push-sub:<fingerprint>` |
| Sender | `scripts/push-notify.js`, called by `find-arbs.js` after the Telegram step |
| Deep link | `shared/arb-key.js` — the same key builds the URL and finds the row |

Setup:

```bash
npm run push:keys   # prints VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT
```

Put both halves in Actions secrets, and also set `VAPID_PUBLIC_KEY` as a Pages variable
(*Settings → Variables and secrets*, or `npx wrangler pages secret put VAPID_PUBLIC_KEY`) so
`GET /api/push/key` can serve it. The sender also needs `CF_ACCOUNT_ID`,
`CF_KV_NAMESPACE_ID` and `CF_API_TOKEN` to read and prune subscriptions.

Behaviour worth knowing:

- **One KV entry per device**, keyed by a SHA-256 fingerprint of the push endpoint, so two
  browsers subscribing at once cannot clobber each other. Capped at 25 devices.
- **Each subscription stores the origin it was created on**, so notification links follow
  whichever domain that browser uses (Pages default or a custom one). `SITE_ORIGIN` is only a
  fallback.
- **Every arb gets its own notification**, tagged with the arb key so a re-alert replaces the
  earlier ping instead of stacking. At most 5 per run (`PUSH_MAX_PER_RUN`), highest profit first.
- **Endpoints the push service reports as gone (404/410) are deleted from KV** on the spot.
- **Telegram and push are independent**: either can record the alert, and a failure in one never
  silences the other. Both follow the same reminder rule (see "Reminders until logged" above).
- **A materially better re-sighting is never de-duplicated**: if an arb already alerted comes back
  at least 2 profit points higher (5% → 8%), the alert goes out again immediately, prefixed
  `🔥 URGENT:` on Telegram with the old and new percentage.
- Rotating the VAPID pair invalidates every existing subscription — users must press
  **Allow alerts** again.

Chromium only allows `pushManager.subscribe()` after a user gesture, which is why the control is
a button rather than something that runs on page load.
`history` holds every arb seen since the start of today (`--history-days`, default 0), with the first
price seen, the latest pre-kickoff price and the profit at each. That is what the Past Arbs
table renders; `arbs` stays limited to matches that have not kicked off.

A `concurrency` group stops runs from overlapping, and the job refuses to upload if either feed
is missing or empty, so a failed fetch cannot wipe what is already live.

`functions/api/matches.js` and `functions/api/arbs.js` serve those keys; the client tries
`/api/matches` then `/matches.json`, and `/api/arbs` then `/arbs.json`, so a deployment without
KV data still works. Analysis is left to `/api/analysis` on demand — generating it here would
cost a DeepSeek call per fixture every 15 minutes.

Cadence notes: the repo is public, so Actions minutes are unlimited. KV allows 1,000 writes/day;
this workflow accounts for 3 writes per run (96 runs/day → **288**), which is why the live-scores
Worker has to stay far below it. GitHub runners use datacenter IPs, so bookmaker sites may block
them even when the scripts work locally — check the run logs if a feed comes back empty.

### Reliable trigger: Cloudflare Cron

GitHub's `schedule` is best-effort. Measured on this repo, a `1 0,12 * * *` cron actually ran at
03:31 and 16:31 — hours late — and the 15-minute cron produced no scheduled runs at all.
`workers/dispatch-trigger/` is a small Worker whose Cron Trigger dispatches the workflow instead:

```bash
cd workers/dispatch-trigger

# Fine-grained PAT scoped to this repo with "Actions: Read and write".
npx wrangler secret put GH_DISPATCH_TOKEN --config wrangler.jsonc

cd ../.. && npm run worker:deploy
```

- Cron Trigger: `*/15 * * * *` (UTC). Cloudflare allows 5 per account on the free plan, and the
  job is a single `fetch()` so it stays well inside the 10 ms CPU allowance.
- No public URL: both Workers set `workers_dev: false` and `preview_urls: false`, so their manual
  HTTP handlers are unreachable from the internet. For a manual refresh use Actions → **Odds
  refresh** → *Run workflow*; to test a cron handler locally run `npx wrangler dev --config
  <worker>/wrangler.jsonc` and request `http://localhost:8787/cdn-cgi/local/scheduled`.
- `odds-refresh.yml` has no `schedule:` of its own — the Worker is the only trigger, so a run can
  never be duplicated. Its `concurrency` group still guards against overlap.
- Secrets stay in Cloudflare; nothing is shared with a third-party scheduler.
- The `GH_DISPATCH_TOKEN` has no expiry, so rotate it manually if it is ever exposed.

### SmartACCA Past picks: daily Worker

`workers/smart-acca-daily/` saves SmartACCA's shortlist every morning and grades the legs from
SportyBet's final scores, so the extension's **Past picks** fills up on days nobody bets or opens
the panel. It runs SmartACCA in-process with its own D1/KV bindings, so it never calls the
Access-protected `/api` and needs no service token.

```bash
# Once: the table (production D1)
npx wrangler d1 migrations apply football-scout-db --remote

# Same Groq key as the Pages project (required); football-data.org token is optional
npx wrangler secret put SMART_ACCA_GROQ_API_KEY --config workers/smart-acca-daily/wrangler.jsonc
npx wrangler secret put FOOTBALL_DATA_ORG_TOKEN --config workers/smart-acca-daily/wrangler.jsonc

npm run worker:acca:deploy
```

- Two Cron Triggers, once a day each (UTC): `30 6 * * *` grades finished legs (up to 40 SportyBet
  lookups) and `0 7 * * *` saves the morning's shortlist. Separate runs keep each inside 50
  outbound requests. With `dispatch-trigger`'s one cron that is 3 of the free plan's 5.
- No KV writes and no public URL (`workers_dev: false`, `preview_urls: false`).
- Predictions only: it never touches wallets, bets or History.

## Autobet Deployment

The V2 autobet probes (`scripts/sportybet-autobet.js`, `scripts/betboro-autobet.js`) drive a real
Chrome window with Puppeteer, so they need a logged-in bookmaker session — not an API key.

**Locally** both scripts load `.env` (`import 'dotenv/config'`) and read their own pair:

```bash
SPORTYBET_USERNAME=...
SPORTYBET_PASSWORD=...
BETBORO_USERNAME=...
BETBORO_PASSWORD=...
```

With both set, a run that finds no saved session signs in automatically and verifies the result
before betting. If either is missing (and the saved profile is signed out) the script aborts with a
screenshot instead of waiting. `.env*` is already git-ignored — never commit credentials. The first
run also creates `data/sportybet-profile/` (and `data/betboro-profile/` for BetBoro) — the persistent
Chrome profiles that keep each session alive between runs.

**When the bot moves to Cloudflare** the credentials become secrets instead of `.env` values:

```bash
npx wrangler pages secret put SPORTYBET_USERNAME
npx wrangler pages secret put SPORTYBET_PASSWORD
```

It is `pages secret put`, not plain `secret put`, because this is a Pages project. Inside the Worker
they arrive as `env.SPORTYBET_USERNAME` / `env.SPORTYBET_PASSWORD` — same names, so the script's
lookup does not change. Note that a Pages Function cannot host Chromium itself, so a Worker
deployment needs an external browser/container service; this section covers where the credentials
live, not the runtime.

## Routes

- `/` — one fixture feed with **Live** first, then **Today** and weekday/date tabs through
  seven days from now, each day grouped by league, plus a league filter. Live
  fixtures are not repeated in the day lists; dates with no fixtures remain selectable. Expanding a
  fixture opens its odds and shows that league's standings above **Top Picks** in the right
  sidebar. The betslip **Bet Builder** now lives in the Oddtor extension's side panel.
- `/arbs` — live + past arbitrage tables. Each live arb has a **Ledger** checkbox that opens the
  **Log Arb** modal: the computed stakes are pre-filled and can be rounded by hand, and "Save to
  Ledger" inserts them into `active_bets` with `is_simulation` set from the current mode.
- `/wallets` — **Bankroll Plan** (set your bankroll and per-arb stake; targets, float warnings and
  the deposit/withdraw rhythm update everywhere on the page. The bankroll field locks as static
  text once the cycle has an active bet or settled history, and **Reset** asks for the bankroll to
  start with, wipes the mode's bets/history/cash-flow/mug bets and re-opens every wallet at the new
  plan's per-bookie balance), then
  **My Wallets**: D1 balances for the current mode, click-to-edit deposits/withdrawals, available
  liquidity (cash in the wallets — stakes are debited when a bet is logged), total profit (SUM of
  `history` net profit). Wallets are provisioned automatically for
  every bookmaker in `BOOKMAKERS` (`shared/deeplinks.js`), so a newly added bookie appears with a
  zero balance. The **Active Bets** column on the right pages **two bets at a time** (Prev/Next with
  a page counter) and lists each with a **Settle** button that opens a wizard: **Normal Win**,
  **Void / Refund** (choose the cancelled leg(s); if one leg survives, say whether it won, lost or
  you cashed out) or **Cash Out** (pick the bookie and enter the amount), plus a **Remove** action
  that refunds both stakes, deletes the bet and leaves a zero-profit *Cancelled* row in History as
  an audit trail. Each path shows the
  wallet credits and net result before confirming. Under the ledger sits **Cash Flow** — the
  deposit/withdrawal ledger with lifetime totals. A **Rebalancing Hints** panel between the two
  shows each selected bookie's progress against its plan target — name, percentage, progress bar
  and live balance — with the bar in red when the wallet is well below target, amber when it is
  close, and green at or above it. Settled history has its own page, **History**
  (`/wallets/history`, linked from the header), which lists settled arbs grouped by day
  with a date filter, per-day totals, a yellow *Void* / *Cash Out* badge (with amber net figures)
  and the week's total outlay (active stakes + stakes settled since Monday) — full width, with no
  right sidebar.

**Simulation mode** is the switch in the header (on by default, remembered in `localStorage`).
While it is on, a yellow `🧪 SIMULATION MODE ACTIVE` banner sits under the header and every wallet
query filters `is_simulation = 1`; switching it off filters `is_simulation = 0` instead.

**Wallet accounting.** Logging an arb debits each stake from its bookie wallet immediately, so
`available liquidity = SUM(wallets.balance)` at all times — the cash that is actually sitting in
the bookie accounts. Settling only credits the winning bookie with `winning stake × winning odds`
and records `net_profit = payout − both stakes` in `history`, so the wallet movement across a
bet's life (both debits at placement, payout at settlement) equals the recorded profit exactly.

**Bankroll sizing.** The Bankroll Plan panel stores the bankroll and the stake per arb in
`localStorage`, one independent key per mode (`oddtor:bankroll-plan:sim` and
`oddtor:bankroll-plan:real`), so switching modes never carries a plan across. The bankroll input
is editable only until the current cycle has an active bet or settled history; after that it is
shown as static text and only **Reset** (or a MOMO deposit) changes it. From the bankroll and
stake it derives the target per bookie (`bankroll ÷ wallet count`), the minimum float
(`2 × stake`, enough to cover both legs of one arb), the daily/weekend mug tax, how many arbs the
bankroll can fund, and a 2–5 arbs/day profit estimate.
The Arbs page reads the same stake as its Total Stake default, so both pages always show the same
position size.
The plan keeps the exact per-bookie target (e.g. 1,666.67) but tells the user what to actually
key into a bookie app: the nearest 50 GHS (`blendInAmount`), so deposits read as round numbers
instead of precise amounts that look automated.

**Rebalancing is cash-only.** Shares are computed against `SUM(wallets.balance)` — money staked in
pending bets is deliberately excluded, so placing a bet cannot by itself trigger a top-up hint.
Bookies with an unsettled bet placed in the last 4 hours
(`payload.pendingSettlement`, from `active_bets.created_at`) are skipped entirely and shown as
*in play* until that stake settles.

**Cash flow, unallocated cash and weekly withdrawals.** `wallet_transfers` is the deposit/
withdrawal ledger. `cash_reserve` holds one row per mode: the mobile-money wallet, i.e. bankroll
that is not sitting in a bookie account.

- **Reset** rounds each wallet's opening deposit DOWN to a round 100
  (`openingBalanceFor`), so 10,000 across 6 bookies becomes 6 × 1,600 = 9,600 with the remaining
  400 seeded into `cash_reserve` as Momo cash. The exact per-bookie target (1,666.67) is still
  shown — only the deposit is rounded. Each opening row is logged as an `INITIAL_DEPOSIT`, so the
  cycle's **Total Deposited** card starts from the bankroll the user reset with.
- **Momo** is real cash only: `cash_reserve`, i.e. what withdrawals moved out of the bookies plus
  the unallocated leftover from Reset, minus top-ups. **Deposit to MOMO** adds external capital to
  both `cash_reserve` and the bankroll, logging a `CAPITAL_INJECTION` row in `wallet_transfers`.
- **Withdraw Weekly Profits** opens a per-bookie profit take. Only the bookies ticked in the
  plan appear, each showing `Available to Withdraw = balance − locked` where `locked` is the cash
  still at risk in that bookie's active bets. The total cannot exceed the mode's remaining lifetime
  profit (`SUM(history.net_profit) − PROFIT_WITHDRAWAL`), and the cash left in the wallets may
  never fall below the bankroll.
  Each draw is logged as a `PROFIT_WITHDRAWAL`; the money leaves the system, so `cash_reserve`
  and the bankroll plan are untouched.
- **Mug bets** live in `mug_bets`, separate from `history` so arb profit stays a pure measure of
  the arbitrage book. Logging one debits the stake; settling a win credits `stake ? odds` back.
  History reports "arb profit vs net mug cost" for the selected window instead of merging them.

**Notifications.** The bell in the header (`NotificationBell` + `NotificationProvider`) keeps an
inbox per mode, persisted in `localStorage` and pruned to the current day on load (anything from
an earlier day is deleted). Alerts come from the arbitrage feed alone: `buildAlerts` in
`src/lib/notifications.ts` only reports new pre-kickoff opportunities

| Alert | Trigger |
| --- | --- |
| 🎯 [x.xx]% arb: A vs B | a live pre-kickoff opportunity in `/api/arbs` (re-alerts after 12 h or a 1-point profit gain) |

Duplicates are suppressed for 12 hours unless the arb's profit rises by ≥ 1 percentage point.
Clicking a notification dismisses it; "Mark all as read" clears the badge and "Clear all" empties
the inbox.
