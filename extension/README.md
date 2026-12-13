# Oddtor (Chrome extension)

Loads the Oddtor arb feed in a side panel, scans tipster slip images with the Bet Builder, opens
both bookmaker fixture pages and types the stakes into each betslip. It **never** clicks
"Place Bet" — that stays a human click.

No build step: plain JS, loaded straight from this folder. `tsc -b` / Vite ignore `extension/`
because `tsconfig.app.json` only includes `src`.

## Load it

1. `chrome://extensions` → enable **Developer mode**.
2. **Load unpacked** → select this `extension/` folder.
3. Click the extension icon. In the side panel, paste your Pages URL (or press
   *Use open dashboard tab*) and **Save**. `https://football-scout-api.pages.dev` is built in; any
   other dashboard URL shows a host-permission prompt on Save, which you must approve.
4. Sign in to SportyBet and BetBoro in this Chrome profile. The extension reuses those cookies.

The ☀/☾ button beside **Refresh** switches the panel between dark and light. The choice is stored
in `chrome.storage.local` and restored on open; dark is the default.

## Use it

Pick a row → **Run Autobet**. Both tabs open in one window, load, then pair into Chrome's native
split view (when `chrome.tabs.createSplit` is available) so SportyBet is on the left and BetBoro on
the right. On Chrome builds without that API the two tabs are moved into side-by-side windows
instead — the fill path is identical either way. The market is selected, the price is re-checked and
the stake is typed. Verify both slips yourself, then click Place Bet on each.

**Retry unfilled legs** re-runs only the legs that did not fill, with the odds check bypassed —
use it after you have seen why the first attempt stopped.

## Scan a tipster image

The side panel has two tabs: **Autobet** (feed, stakes, job progress) and **Bet Builder**. Bet
Builder holds the slip-image scanner and, directly below it, the **SmartACCA** card.

Three ways to get a slip in, all on the **Bet Builder** tab:

1. **Paste (usual path).** Press **Win+Shift+S**, drag a box around the slip, then click the panel
   and press **Ctrl+V**. The clipboard image is scanned directly.
2. **Drag.** Drag the image element from Telegram, X, WhatsApp Web or any page onto the drop zone.
3. **Choose.** Drop a saved file or click *Choose…*.

The panel downscales it and posts it to the same `/api/bet-builder/extract` endpoint the dashboard
uses, then lists the matched fixtures with SportyBet/BetBoro links, the SportyBet share code, and a
*Fill BetBoro* button that runs through the existing slip job.

- Paste and file drops carry the bytes, so they need no host permission and work on any site.
- The first time you drag an image from a new host, Chrome asks to read that host. Approving lets
  the panel download the original bytes; a denial leaves the drag URL unusable, so snip or paste
  instead.
- X's `name=small|medium` renditions are upgraded to `name=orig` before download, so the model
  reads the uploaded image rather than the timeline thumbnail.
- Images over 8 MB are rejected by the API; the panel recompresses to a 1600 px JPEG first, so
  that only happens for unusual formats it cannot decode.

Scans show an indeterminate progress bar with elapsed seconds while the vision request runs.

SmartACCA prices every fixture in the next 24 hours from the bookmakers themselves: each leg's
win chance is the 1X2 price with the bookmaker margin removed, averaged across SportyBet, MSport
and BetBoro (deeper markets use SportyBet's own market). It keeps legs at least 55% likely, priced
1.25 or more and no more than 10% under fair, and builds the slip from the most likely leg of each
fixture. Groq then checks the strongest 16 against form, table and SportyTrader's tips and may drop
a leg, with a one-line reason; if Groq is down, the slip is built from prices alone. SportyTrader
tips are an extra source and a second opinion, not required. Each pick shows a red→green bar with
its win chance, its fair odds, Groq's reason, and the status line shows the chance all legs win.

**Log** (next to the buttons; ticked by default, remembered) decides whether a slip is tracked. Untick it for a
fun bet: the button becomes **Open on SportyBet**, which opens the slip and logs nothing (no ledger
row, no wallet change, no track record, and the picks are not marked used); Add to BetBoro and the
Log to selector are disabled, since they only log.

**Add to SportyBet** opens a SportyBet share slip and logs it. **Add to BetBoro** only logs the
acca, at the combined odds typed in the *BetBoro combined odds* box (pre-filled with SmartACCA's);
BetBoro's slip is filled by hand, because its Double Chance card cannot be found reliably. Either
way you enter the stake and place the bet yourself. Each logged slip is also saved for the track record line under the card: wins against
what the prices expected, and the net result, over the last 30 days in the selected mode.

The 🔃 button pulls a fresh batch. The **Slip** selector sizes it as a double, treble or 4-fold, or a **12-fold (long shot)** for the odd
cover bet: it wins about 3% of the time and loses about 40% of its stake on average, so its stake
defaults to the GHS 5 minimum.
**Add to SportyBet** opens the share slip and logs it; **Add to BetBoro** only logs it. Either
action records those legs, so the next refresh ranks the next strongest picks instead of repeating
them. The **Log to** selector chooses the real wallet or Simulation. The slip defaults to a double and
the stake to the mug-bet rule: 25% of today's locked-in arb profit on SportyBet, rounded down to 5
(10 from GHS 50), at least GHS 5; the hint shows BetBoro's figure too and whether today's mug bet
is already placed. One mug bet per bookie on each day you arb; typing a number overrides it. When fewer than the chosen number of unused picks
are left, the panel says so and offers **Start today over**. Set `SMART_ACCA_GROQ_API_KEY` as a
Cloudflare Pages secret (or in local `.dev.vars`) to enable it; the key is never sent to the
extension.

Groq judges each selection on the SportyTrader tip or model probability, the live SportyBet price
(with the book's implied probability), the market, and — where `FOOTBALL_DATA_ORG_TOKEN` covers the
competition — both teams' league position, points, recent form and goal record. Injuries, team news
and head-to-head are not available to the dashboard, so the prompt forbids Groq from claiming them.
The model is `openai/gpt-oss-120b` (Groq retired `llama-3.3-70b-versatile` on 2026-08-16); set
`SMART_ACCA_GROQ_MODEL` as a Pages secret to pin a different one.

**Weekend fan bet** (under SmartACCA) backs your own team to win once a weekend on each of two
bookies, so each account looks like a fan's. Set one team per bookie (defaults: FC Barcelona on
SportyBet, Liverpool FC on BetBoro), the stake (default GHS 10) and Log to. The card finds each
team's next weekend match in the next 8 days, or the next midweek one if there is none, and shows
SportyBet's price. Names must match exactly, apart from words like "FC", so FC Barcelona never
picks Barcelona's B team or a South American Barcelona; if a name matches nothing, tap one of the
suggested names. **Add to SportyBet** opens the slip and logs it; on BetBoro, **Open BetBoro**,
place it by hand, check the odds box, then **Log on BetBoro**. Fan bets are logged as mug bets
("Fan bet - Home vs Away"). Once the match ends, Active Bets on the dashboard shows the result with
a one-click **Settle**, as it does for SmartACCA slips.

Each matched row shows **STRONG / GOOD / WEAK** instead of the matcher's raw score. That score is
the fixture-matching confidence (team-name similarity, blended with a 1X2 price comparison when one
exists) — a sign of how well the leg matched the feed, not a probability of the bet winning.
STRONG ≥ 0.90, GOOD ≥ 0.80, WEAK ≥ the 0.72 acceptance floor.

## What it will not do

- Markets missing from the translation dictionary — or whose SportyBet card header does not match
  the dictionary's `section` — are reported as `manual only` rather than guessed.
- Sign in, deposit, accept an "odds changed" modal, or click Place Bet.
- Read or store credentials. Requests go to the configured dashboard API; the Groq key stays on
  that server.

## Market dictionaries

`shared/markets.js` (SportyBet) and `shared/betboro-markets.js` (BetBoro) translate the scanner's
market labels (`scripts/find-arbs.js`, e.g. `Over/Under 2.5 Goals`) into where each bookmaker
renders them — the market card header plus the exact outcome tile — so no market text is hardcoded
in a content script and adding a market means adding one entry.

SportyBet sections were taken from its own `factsCenter` market `desc`; BetBoro sections are the
card headers it renders (`BOTH TEAMS TO SCORE`, `TOTAL GOALS OVER/UNDER`, `MATCH RESULT`,
`TOTAL CORNERS OVER/UNDER`, `TOTAL CARDS OVER/UNDER`), with `tab` naming the market tab that has to
be open first (BetBoro only mounts the selected tab).

| Scanner market | SportyBet section | BetBoro section |
| --- | --- | --- |
| `Both Teams to Score` | `GG/NG` | `BOTH TEAMS TO SCORE` |
| `Over/Under {line} Goals` | `Over/Under` | `TOTAL GOALS OVER/UNDER` |
| `Over/Under {line} Corners` | `Corners - Over/Under` | `TOTAL CORNERS OVER/UNDER` |
| `Over/Under {line} Bookings` | `Bookings - Over/Under` | `TOTAL CARDS OVER/UNDER` |
| `Asian Handicap {line}` | `Asian Handicap` | `ASIAN HANDICAP` |
| `1X2` / `Double Chance` / `Draw No Bet` legs | same names | `MATCH RESULT` / `DOUBLE CHANCE` / `DRAW NO BET` |

Entries marked `verified: false` (shots, tackles, throw-ins, half markets, team totals, Asian
handicap) use a header that has not been confirmed against a live page: only an exact header match
is accepted, so a mismatch ends the attempt instead of filling from the wrong card.

An entry may also carry `aliases` — SportyBet's `BTTS Yes`/`BTTS No` legs are selected from the
`GG/NG` card, so the betslip names the card. `matchesMarket()` accepts those spellings
(`GG/NG`, `GG/NG Yes`, `GG`, `Yes`), still rejecting a slip that states the other side
(`GG/NG No`), and both content scripts pass their alias-aware check into `fillSlip`.

Both dictionaries are classic scripts, not ES modules — `chrome.scripting.executeScript({ files })`
cannot load modules — so they publish `globalThis.__markets` / `globalThis.__betboroMarkets` and are
listed before the handler in `manifest.json` and in `background.js`'s `inject()`.

## Layout

| Path | Role |
| --- | --- |
| `manifest.json` | MV3 manifest; host permissions limited to the two books, `football-scout-api.pages.dev` and localhost |
| `background.js` | Job state machine, tab orchestration + split-view pairing, badge, panel message router |
| `content/common.js` | DOM helpers shared by both bookie scripts (ported from `scripts/*-autobet.js`) |
| `content/sportybet.js` | Deep-link-first fill: dictionary lookup → section scroll → tile click, then verify/type |
| `content/betboro.js` | Dictionary-driven click path: market tab → market header → outcome tile, then verify/type |
| `panel/` | Side panel UI: Autobet/Bet Builder tabs, feed and job views, paste/drag/drop slip scanner |
| `shared/markets.js` | SportyBet market dictionary + alias-aware outcome matcher |
| `shared/betboro-markets.js` | BetBoro market dictionary (tab → section → tile) |
| `shared/guards.js` | Sender check for every message and the per-bookmaker HTTPS URL allowlist |
| `shared/stakes.js` | Stake split/rounding shared by the panel preview and the worker |
| `shared/feed.js` | `/api/arbs` reader with two quick retries; `/arbs.json` accepted only when recent and non-empty |

## Who can drive the extension

Only the extension's own pages (the side panel) can start a job. `background.js` and the content
scripts check every message's sender with `shared/guards.js` and refuse web pages, content scripts
and other extensions, so no website can open bookmaker tabs or fill a betslip. Every leg URL must be
HTTPS on its own bookmaker (`sportybet.com` for SportyBet, `betboro.com.gh` for BetBoro) before a
tab opens, for Autobet, Bet Builder slips and retries alike. The old `content/bridge.js`
website-to-extension route has been removed.

`AUTOBET_SLIP` (Bet Builder on BetBoro) takes a list of selections on one bookmaker from the panel
and types none of the stakes. The first leg clears the BetBoro betslip (the same verified clear
Autobet uses); later legs append. A missing `stake` means the stake stays empty for the user to fill.
