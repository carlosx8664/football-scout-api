// scripts/find-arbs.js
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  BETBORO,
  BOLTBET,
  MSPORT,
  ONEXBET,
  SPORTY,
  buildUrl,
} from '../shared/deeplinks.js';
import { oneXBetSelections } from '../shared/onexbet.js';
import { normalizeTeam } from '../shared/teams.js';
import { sendPushAlerts } from './push-notify.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = path.resolve(__dirname, '..', 'data');

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const FILE_SUFFIX = opt('suffix', '');

const SPORTY_FILE = path.join(DATA_DIR, `sportybet${FILE_SUFFIX}.json`);
const MSPORT_FILE = path.join(DATA_DIR, `msport${FILE_SUFFIX}.json`);
const BETBORO_FILE = path.join(DATA_DIR, `betboro${FILE_SUFFIX}.json`);
const BOLTBET_FILE = path.join(DATA_DIR, `boltbet${FILE_SUFFIX}.json`);
const ONEXBET_FILE = path.join(DATA_DIR, `onexbet${FILE_SUFFIX}.json`);
const OUT_FILE = path.resolve(__dirname, '..', 'public', opt('out', `arbs${FILE_SUFFIX}.json`));

const HISTORY_FILE = path.resolve(DATA_DIR, opt('history', 'arbs-history.json'));
/** BoltBet is off by default; `--with-boltbet` reads data/boltbet.json again. */
const WITH_BOLTBET = argv.includes('--with-boltbet');
/** Set when the early KV publish did not happen, so the workflow re-uploads `feed-arbs` once. */
const KV_PENDING_MARKER = path.join(DATA_DIR, '.arbs-kv-pending');

/**
 * Publishes the arb feed to KV before any alert is sent. The dashboard and the browser
 * extension both read `/api/arbs`, so they must never learn about an arb from Telegram first.
 * A local run without Cloudflare credentials simply skips this step.
 */
async function publishArbsToKv() {
  const marker = (value) => {
    if (value) fs.writeFileSync(KV_PENDING_MARKER, new Date().toISOString());
    else fs.rmSync(KV_PENDING_MARKER, { force: true });
  };

  const account = process.env.CF_ACCOUNT_ID?.trim();
  const namespace = process.env.CF_KV_NAMESPACE_ID?.trim();
  const token = process.env.CF_API_TOKEN?.trim();
  if (!account || !namespace || !token) {
    // In CI a missing credential must not silently skip publishing; let the workflow retry.
    marker(Boolean(process.env.CI));
    return false;
  }

  try {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${account}/storage/kv/namespaces/${namespace}/values/feed-arbs`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: fs.readFileSync(OUT_FILE),
      },
    );
    if (!response.ok) {
      console.warn(`[oddtor] feed-arbs KV publish failed: HTTP ${response.status}`);
      marker(true);
      return false;
    }
    console.log('Published feed-arbs to KV (before alerts)');
    marker(false);
    return true;
  } catch (error) {
    console.warn('[oddtor] feed-arbs KV publish failed:', error?.message || error);
    marker(true);
    return false;
  }
}
const HISTORY_DAYS = Number(opt('history-days', '0'));
const HISTORY_LIMIT = Number(opt('history-limit', '500'));

const historyCutoff = (nowMs, days = HISTORY_DAYS) => {
  const start = new Date(nowMs);
  start.setHours(0, 0, 0, 0);
  return start.getTime() - days * 86_400_000;
};

const BOOST = Number(opt('boost', '1'));        
const MIN_PROFIT = Number(opt('min', '0'));     
const NEAR = Number(opt('near', '0'));          
const TOTAL_STAKE = Number(opt('stake', '100'));
const MIN_ODDS = Number(opt('min-odds', '1.20')); 

const clean = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9.]/g, '');
const num = (x) => {
  const n = parseFloat(x);
  return Number.isFinite(n) ? n : null;
};

// ============================================================================
// Telegram Alert
// ============================================================================
/**
 * An open arb is re-sent on every run (about every 15 minutes) as a reminder until a bet on that
 * match is logged on the dashboard. This gap only stops a manual re-run moments after a scheduled
 * one from sending the same reminder twice; it is well under the 15-minute cadence.
 */
const REMINDER_MIN_GAP_MS = 10 * 60_000;
/**
 * Profit gain (in points) over the last alert that marks a reminder as an urgent upgrade, and that
 * also overrides the minimum gap: 5% -> 8% is a far more valuable opportunity than the one sent.
 */
const ALERT_HIGH_VALUE_JUMP = 2;
/** Phone pings are only for arbs worth acting on; anything thinner is logged, not sent. */
const MIN_ALERT_PROFIT = Number(opt('alert-min', '1.5'));

const GRADE_EXECUTE = '🚨 EXECUTE NOW (RECOMMENDED)';
const GRADE_PALPABLE_ERROR = '🔴 AVOID (PALPABLE ERROR)';
const GRADE_LOW_PROFIT = '🔴 AVOID (LOW PROFIT)';
const GRADE_CAUTION = '⚠️ CAUTION';

const WOMEN_LEAGUE_RE = /\b(wfc|women'?s?|ladies)\b/i;

const isWomenLeague = (league) => WOMEN_LEAGUE_RE.test(String(league ?? ''));

/** Reserve/"B" sides trade in thin markets, so treat them as low-limit. */
const isBTeam = (team) => /\bB\s*$/.test(String(team ?? '').trim());

function isObscureMarket(market) {
  const text = String(market ?? '').toLowerCase();
  const line = extractLine(market);
  if (line == null) return false;
  if (/booking|card/.test(text) && line >= 5.5) return true;
  if (/corner/.test(text) && line >= 10.5) return true;
  return false;
}

/** Grades an arb for account longevity and explains anything that isn't a clean execute. */
function gradeArb(arb) {
  const profit = arb.profitPct;
  const women = isWomenLeague(arb.tournament);
  const bTeam = isBTeam(arb.home) || isBTeam(arb.away);
  const obscure = isObscureMarket(arb.market);

  if (profit > 7.0) {
    return {
      grade: GRADE_PALPABLE_ERROR,
      hint: 'Suspected void. High risk of voided bet. Do not execute.',
    };
  }
  if (profit < MIN_ALERT_PROFIT) {
    return {
      grade: GRADE_LOW_PROFIT,
      hint: `Too low profit (under ${MIN_ALERT_PROFIT}%). Not worth the account risk.`,
    };
  }
  if (profit >= 2.0 && profit <= 6.0 && !women && !bTeam && !obscure) {
    return { grade: GRADE_EXECUTE, hint: null };
  }

  const reasons = [];
  if (profit < 2.0) reasons.push(`Thin profit (${profit.toFixed(2)}%)`);
  if (profit > 6.0) reasons.push(`Unusually high profit (${profit.toFixed(2)}%), often a stale price`);
  if (women) reasons.push("Women's league - low limits");
  else if (bTeam) reasons.push('B team involved - low limits');
  if (obscure) reasons.push('Obscure market - thin limits, easy to void');
  return { grade: GRADE_CAUTION, hint: reasons.join('. ') || null };
}

/** Higher odds = sharp side (bet second); lower odds = hedge (bet first). */
function executionOrder(arb) {
  const legs = arb.legs ?? [];
  if (legs.length < 2) return { hedge: legs[0], sharp: legs[0] };
  const hedge = legs.reduce((low, leg) => (leg.odds < low.odds ? leg : low));
  const sharp = legs.reduce((high, leg) => (leg.odds > high.odds ? leg : high));
  return { hedge, sharp };
}

/** "Tue 27 Oct, 20:00" in the reader's own timezone. */
const KICKOFF_FORMAT = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatKickoff(kickoff) {
  const ts = Number(kickoff);
  if (!Number.isFinite(ts) || ts <= 0) return 'TBC (Local)';

  const parts = Object.fromEntries(
    KICKOFF_FORMAT.formatToParts(new Date(ts)).map((part) => [part.type, part.value]),
  );
  return `${parts.weekday} ${parts.day} ${parts.month}, ${parts.hour}:${parts.minute} (Local)`;
}

/** Stakes are quoted in whole tens so they are quick to type into a betslip. */
const roundTo10 = (value) => Math.round(value / 10) * 10;

/** Fixed-decimal money with thousands separators, e.g. 1,000 and 104.50. */
const money = (value, decimals) =>
  Number(value).toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });

/** "17:02" in the reader's own timezone, for "first alerted" on reminders. */
const CLOCK_FORMAT = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatClock(iso) {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? CLOCK_FORMAT.format(new Date(ms)) : 'earlier';
}

function formatAlert(arb, upgradedFrom = null, remindedSince = null) {
  const { hedge, sharp } = executionOrder(arb);
  const { grade, hint } = gradeArb(arb);
  const total =
    Number(arb.totalStake) || arb.legs.reduce((sum, leg) => sum + (Number(leg.stake) || 0), 0);

  const split = (leg) => (((Number(leg.stake) || 0) / (total || 1)) * 100).toFixed(1);
  // The example is scaled to a 1,000 GHS bankroll so the numbers match the heading.
  const scaled = (leg) => ((Number(leg.stake) || 0) / (total || 1)) * 1000;
  const hedgeShare = (Number(hedge.stake) || 0) / (total || 1);

  // Both stakes are quoted in whole tens so they are quick to type into a betslip. Rounding shifts
  // money between the legs, and on a thin arb the 10 GHS grid can be too coarse to keep both legs
  // in profit, so the total steps up in tens until a rounded split works for both.
  const hedgeOdds = Number(hedge.odds);
  const sharpOdds = Number(sharp.odds);
  const baseTotal = roundTo10(scaled(hedge) + scaled(sharp));

  let exampleTotal = baseTotal;
  let hedgeStake = 0;
  let sharpStake = 0;

  for (let step = 0; step <= 12; step += 1) {
    exampleTotal = baseTotal + step * 10;
    hedgeStake = roundTo10(exampleTotal * hedgeShare);
    sharpStake = exampleTotal - hedgeStake;

    if (hedgeStake <= 0 || sharpStake <= 0) continue;
    if (hedgeStake * hedgeOdds - exampleTotal < 0) continue;
    if (sharpStake * sharpOdds - exampleTotal < 0) continue;
    break;
  }

  const profitIfWins = (stake, odds) => stake * odds - exampleTotal;

  const lines = [
    upgradedFrom === null
      ? null
      : `🔥 URGENT: profit is now ${arb.profitPct.toFixed(2)}% ` +
        `(was ${Number(upgradedFrom).toFixed(2)}% when last sent) — act on this price.`,
    upgradedFrom === null && remindedSince
      ? `🔁 STILL OPEN — first alerted ${formatClock(remindedSince)}. ` +
        'Log it on Oddtor to stop reminders.'
      : null,
    `🚨 Found Arb: ${arb.home} vs ${arb.away} (${arb.profitPct.toFixed(2)}%)`,
    `League: ${arb.tournament ?? 'Unknown'}`,
    '',
    `🟢 1st BET (Hedge): ${hedge.bookmaker} - ${hedge.outcome} @ ${hedge.odds.toFixed(2)}`,
    `📊 Stake Split: ${split(hedge)}%`,
    `↳ ${hedge.url}`,
    '',
    `🟣 2nd BET (Sharp): ${sharp.bookmaker} - ${sharp.outcome} @ ${sharp.odds.toFixed(2)}`,
    `📊 Stake Split: ${split(sharp)}%`,
    `↳ ${sharp.url}`,
    '',
    `💡 Example on GHS ${money(exampleTotal, 0)} total stake:`,
    `- ${hedge.bookmaker}: GHS ${money(hedgeStake, 0)} ` +
      `(profit GHS ${money(profitIfWins(hedgeStake, hedgeOdds), 2)})`,
    `- ${sharp.bookmaker}: GHS ${money(sharpStake, 0)} ` +
      `(profit GHS ${money(profitIfWins(sharpStake, sharpOdds), 2)})`,
    '',
    `⏱️ Kickoff: ${formatKickoff(arb.kickoff)}`,
  ].filter((line) => line !== null);

  // Only a single, actionable note rides along: obscure-market review first, then caution.
  const notes = [];
  if (arb.needsRuleReview) {
    notes.push(`⚠️ Note: Market review recommended (${arb.market}).`);
  } else if (grade === GRADE_CAUTION && hint) {
    notes.push(`⚠️ Note: ${hint}.`);
  }
  if (notes.length > 0) lines.push('', ...notes);

  return lines.join('\n');
}

/**
 * The profit already alerted when this arb has since become materially better, or null when it
 * has not. This is the high-value bypass: it ignores how recently the last alert went out.
 */
function highValueJump(arb, previousByKey) {
  const prior = previousByKey.get(historyKey(arb));
  if (!prior?.alertedAt) return null;

  const lastProfit = Number(prior.alertedProfitPct);
  if (!Number.isFinite(lastProfit)) return null;

  return arb.profitPct - lastProfit >= ALERT_HIGH_VALUE_JUMP ? lastProfit : null;
}

/**
 * True for a new arb, and for an open one on every run as a reminder. Only a send moments ago
 * (a manual re-run) is held back, unless the profit has jumped since.
 */
function shouldAlert(arb, previousByKey, nowMs) {
  if (highValueJump(arb, previousByKey) !== null) return true;

  const prior = previousByKey.get(historyKey(arb));
  if (!prior?.alertedAt) return true;

  const lastAt = Date.parse(prior.alertedAt);
  return !Number.isFinite(lastAt) || nowMs - lastAt >= REMINDER_MIN_GAP_MS;
}

/**
 * True when an arb deserves a phone notification: it clears the "avoid" grades and the minimum
 * alert profit. Caution-graded arbs still alert (with a note) — they are playable at lower stakes.
 */
function isAlertable(arb) {
  const { grade } = gradeArb(arb);
  if (grade === GRADE_PALPABLE_ERROR || grade === GRADE_LOW_PROFIT) return false;
  return Number(arb.profitPct) >= MIN_ALERT_PROFIT;
}

/** Lower-cased "home vs away", the prefix the dashboard uses for a logged arb's event name. */
const matchLabel = (arb) => `${arb.home} vs ${arb.away}`.trim().toLowerCase();

/**
 * True when a bet on this arb's match is already in the ledger (REAL or SIMULATION). The
 * dashboard allows one position per match, so a logged bet silences every market of it.
 */
function isLogged(arb, logged) {
  if (!logged) return false;
  if (arb.eventId && logged.eventIds.has(arb.eventId)) return true;
  const label = matchLabel(arb);
  return logged.eventNames.some(
    (name) => name === label || name.startsWith(`${label} —`) || name.startsWith(`${label} -`),
  );
}

/** Cloudflare D1 id of the ledger: CF_D1_DATABASE_ID, else the one in wrangler.jsonc. */
function ledgerDatabaseId() {
  const fromEnv = process.env.CF_D1_DATABASE_ID?.trim();
  if (fromEnv) return fromEnv;
  try {
    const config = fs.readFileSync(path.resolve(__dirname, '..', 'wrangler.jsonc'), 'utf8');
    return config.match(/"database_id"\s*:\s*"([0-9a-f-]{36})"/i)?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * The matches that already have an active bet, read from the ledger (both modes). Returns null
 * when the ledger cannot be read, and the caller then keeps reminding: a glitch must never
 * silence a live arb.
 */
async function loadLoggedBets() {
  const account = process.env.CF_ACCOUNT_ID?.trim();
  const token = process.env.CF_API_TOKEN?.trim();
  const database = ledgerDatabaseId();
  if (!account || !token || !database) {
    console.log('🔔 Reminders: ledger not configured; every open arb keeps reminding.');
    return null;
  }

  try {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}/query`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sql: 'SELECT DISTINCT sr_event_id AS event_id, lower(trim(event_name)) AS event_name FROM active_bets',
        }),
      },
    );
    const payload = await response.json().catch(() => null);
    const rows = payload?.result?.[0]?.results;
    if (!response.ok || payload?.success === false || !Array.isArray(rows)) {
      console.warn(`⚠️  Reminders: could not read the ledger (HTTP ${response.status}); reminders continue.`);
      return null;
    }
    const logged = {
      eventIds: new Set(rows.map((row) => row.event_id).filter(Boolean)),
      eventNames: rows.map((row) => String(row.event_name ?? '')).filter(Boolean),
    };
    console.log(`🔔 Reminders: ${rows.length} active bet(s) in the ledger.`);
    return logged;
  } catch (error) {
    console.warn(`⚠️  Reminders: could not read the ledger (${error?.message || error}); reminders continue.`);
    return null;
  }
}

/**
 * Decides once per run which arbs ping the phone, shared by Telegram and web push so the two
 * channels never disagree:
 * - new arbs alert;
 * - an arb already alerted is re-sent as a reminder on every run while it stays open;
 * - a profit jump of ALERT_HIGH_VALUE_JUMP or more is sent as an urgent upgrade;
 * - an arb whose match has a bet logged on the dashboard goes quiet.
 */
function planAlerts(arbs, previous = [], nowMs = Date.now(), logged = null) {
  const alertable = arbs.filter(isAlertable);
  const previousByKey = new Map(previous.map((row) => [row.key ?? historyKey(row), row]));
  const silenced = alertable.filter((arb) => isLogged(arb, logged));
  const pending = alertable.filter(
    (arb) => !silenced.includes(arb) && shouldAlert(arb, previousByKey, nowMs),
  );

  const upgrades = new Map();
  const reminders = new Map();
  const firstAlerted = new Map();
  for (const arb of pending) {
    const prior = previousByKey.get(historyKey(arb));
    const first = prior?.firstAlertedAt ?? prior?.alertedAt ?? null;
    firstAlerted.set(arb, first);
    const previousProfit = highValueJump(arb, previousByKey);
    if (previousProfit !== null) upgrades.set(arb, previousProfit);
    else if (first) reminders.set(arb, first);
  }

  return {
    alertable,
    pending,
    upgrades,
    reminders,
    firstAlerted,
    silenced,
    suppressed: arbs.length - alertable.length,
  };
}

/** Records a delivered alert on the arb; mergeHistory() then carries it into the history file. */
function markAlerted(arb, plan, nowMs) {
  const now = new Date(nowMs).toISOString();
  arb.alertedAt = now;
  arb.alertedProfitPct = arb.profitPct;
  arb.firstAlertedAt = plan.firstAlerted.get(arb) ?? now;
}

async function sendTelegramAlert(plan, nowMs = Date.now()) {
  // Low-value / flagged arbs stay in arbs.json but never reach the phone.
  const { pending, upgrades, reminders, suppressed, silenced } = plan;
  if (suppressed > 0) {
    console.log(
      `🔕 Telegram: ${suppressed} low-confidence arb(s) suppressed ` +
        `(profit < ${MIN_ALERT_PROFIT}% or flagged palpable/low-value).`,
    );
  }
  if (silenced.length > 0) {
    console.log(`🔕 Alerts: ${silenced.length} arb(s) already logged on the dashboard; not reminding.`);
  }

  const token = process.env.TELEGRAM_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) return;
  if (pending.length === 0) {
    console.log('No alerts to send this run.');
    return;
  }

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  for (const arb of pending) {
    const upgradedFrom = upgrades.get(arb) ?? null;
    const remindedSince = reminders.get(arb) ?? null;
    if (upgradedFrom !== null) {
      console.log(
        `🔥 Telegram: high-value upgrade on ${arb.home} vs ${arb.away} ` +
          `(${Number(upgradedFrom).toFixed(2)}% → ${arb.profitPct}%).`,
      );
    }

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: formatAlert(arb, upgradedFrom, remindedSince),
          disable_web_page_preview: true,
        }),
      });
      if (!res.ok) {
        console.error('Telegram API rejected the message:', await res.text());
        continue;
      }
      markAlerted(arb, plan, nowMs);
      const kind = upgradedFrom !== null ? 'upgrade' : remindedSince ? 'reminder' : 'alert';
      console.log(`✈️ Telegram ${kind} sent: ${arb.home} vs ${arb.away} (${arb.profitPct}%)`);
    } catch (err) {
      console.error('Failed to send Telegram alert:', err.message);
    }
  }
}

/**
 * Wakes each subscribed browser for the same arbs as Telegram. Independent of Telegram on
 * purpose: either channel alone is enough to record the alert.
 */
async function sendPushAlert(plan, nowMs = Date.now()) {
  const { pending, reminders, upgrades } = plan;
  if (pending.length === 0) return;

  for (const arb of pending) {
    // Read by push-notify.js to label the notification; not part of arbs.json.
    arb.reminder = reminders.has(arb) && !upgrades.has(arb);
  }

  try {
    const { deliveredArbs } = await sendPushAlerts(pending);
    for (const arb of deliveredArbs) markAlerted(arb, plan, nowMs);
  } catch (err) {
    console.error('Failed to send push alerts:', err.message);
  } finally {
    for (const arb of pending) delete arb.reminder;
  }
}

// ============================================================================
// Helpers
// ============================================================================
/** Extracts the numeric line (e.g. 2.5, -1.5) from a specifier string. */
function extractLine(spec) {
  if (!spec || typeof spec !== 'string') return null;
  // Some feeds are locale-formatted ("total=2,5"): parseFloat would read that as 2 and the pair
  // would silently never match the other book's 2.5.
  const text = spec.replace(/(\d),(\d)/g, '$1.$2');
  // Prefer the explicit key so an incidental number can never win.
  const explicit = text.match(/(?:total|hcp)\s*=\s*(-?\d+(?:\.\d+)?)/i);
  if (explicit) return parseFloat(explicit[1]);
  const m = text.match(/(-?\d+(?:\.\d+)?)/);
  return m ? parseFloat(m[1]) : null;
}

/**
 * Over/Under side from an outcome, using the label first and sportradar-style outcome ids
 * (12 Over / 13 Under) only when the label is missing. Never guesses: null means "skip it".
 */
function totalSideOf(outcome) {
  const desc = String(outcome?.desc ?? outcome?.description ?? '').trim().toLowerCase();
  if (/^over(?:\s|$)/.test(desc)) return 'O';
  if (/^under(?:\s|$)/.test(desc)) return 'U';
  const id = String(outcome?.id ?? '');
  if (id === '12') return 'O';
  if (id === '13') return 'U';
  return null;
}

/**
 * Epoch milliseconds from a value that may be ms, seconds, or an ISO string. Returns null when it
 * cannot be understood, so a caller can refuse the fixture instead of dating it to 1970.
 */
function toEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000;
  }
  const text = String(value ?? '').trim();
  if (!text) return null;
  const numeric = Number(text);
  if (Number.isFinite(numeric) && numeric > 0) return numeric > 1e12 ? numeric : numeric * 1000;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Determines if a description string is Over/Under/Home/Away. */
function pickSide(desc) {
  const c = clean(desc);
  if (c.startsWith('over')) return 'O';
  if (c.startsWith('under')) return 'U';
  if (c.startsWith('home')) return 'H';
  if (c.startsWith('away')) return 'A';
  if (c === 'yes') return 'Y';
  if (c === 'no') return 'N';
  if (c === 'draw') return 'D';
  if (c === '1') return 'H';
  if (c === '2') return 'A';
  if (c === 'x') return 'D';
  return null;
}

// ============================================================================
// SportyBet Parser
// ============================================================================
function readSportyMarket(m) {
  const found = [];
  if (!m || !Array.isArray(m.outcomes)) return found;
  if (m.status != null && Number(m.status) !== 0) return found; 

  const id = String(m.id);
  // SportyBet uses `specifier` (singular). Fall back to `specifiers` just in case.
  const spec = m.specifier ?? m.specifiers ?? '';

  for (const o of m.outcomes) {
    if (!o || o.isActive === 0) continue;
    const odds = num(o.odds);
    if (odds === null || odds <= 1) continue;

    const desc = o.desc ?? o.description ?? '';
    // The API can reorder outcome rows, so use the explicit Over/Under description, never its
    // array position. IDs are only a fallback when a response omits the description.
    const side = id === '18' ? totalSideOf(o) : pickSide(desc);
    const oid = String(o.id);
    let key;

    // 1X2
    if (id === '1') {
      if (side === 'H') key = '1X2:H';
      else if (side === 'D') key = '1X2:D';
      else if (side === 'A') key = '1X2:A';
    }
    // Double Chance
    else if (id === '10') {
      const c = clean(desc);
      if (c === '1x' || c === 'homeordraw') key = 'DC:1X';
      else if (c === '12' || c === 'homeoraway') key = 'DC:12';
      else if (c === 'x2' || c === 'draworaway') key = 'DC:X2';
    }
    // DNB
    else if (id === '11') {
      if (side === 'H') key = 'DNB:H';
      else if (side === 'A') key = 'DNB:A';
    }
    // BTTS
    else if (id === '29') {
      if (side === 'Y') key = 'BTTS:Y';
      else if (side === 'N') key = 'BTTS:N';
    }
    // O/U Goals
    else if (id === '18') {
      const line = extractLine(spec);
      if (line !== null && line.toString().endsWith('.5') && side) {
        key = `OU:${line}:${side}`;
      }
    }
    // Asian Handicap
    else if (id === '16') {
      const line = extractLine(spec);
      if (line !== null && side) {
        key = `AH:${line}:${side}`;
      }
    }
    // Total Bookings
    else if (id === '139') {
      const line = extractLine(spec);
      if (line !== null && line.toString().endsWith('.5') && side) {
        key = `BOOK:${line}:${side}`;
      }
    }
    // Total Corners
    else if (id === '166') {
      const line = extractLine(spec);
      if (line !== null && line.toString().endsWith('.5') && side) {
        key = `CORN:${line}:${side}`;
      }
    }
    // Total Tackles
    else if (id === '900319') {
      const line = extractLine(spec);
      if (line !== null && line.toString().endsWith('.5') && side) {
        key = `TACKLE:${line}:${side}`;
      }
    }
    // Total Throw-Ins
    else if (id === '900322') {
      const line = extractLine(spec);
      if (line !== null && line.toString().endsWith('.5') && side) {
        key = `THROW:${line}:${side}`;
      }
    }
    // Total Shots
    else if (id === '900394') {
      const line = extractLine(spec);
      if (line !== null && side) {
        key = `SHOTS:${line}:${side}`;
      }
    }
    // Total Shots on Target
    else if (id === '900393') {
      const line = extractLine(spec);
      if (line !== null && side) {
        key = `SOT:${line}:${side}`;
      }
    }
    // Home Team Shots
    else if (id === '900552') {
      const line = extractLine(spec);
      if (line !== null && side) key = `TEAM_SHOTS:H:${line}:${side}`;
    }
    // Away Team Shots
    else if (id === '900553') {
      const line = extractLine(spec);
      if (line !== null && side) key = `TEAM_SHOTS:A:${line}:${side}`;
    }
    // Home Team Shots on Target
    else if (id === '900546') {
      const line = extractLine(spec);
      if (line !== null && side) key = `TEAM_SOT:H:${line}:${side}`;
    }
    // Away Team Shots on Target
    else if (id === '900547') {
      const line = extractLine(spec);
      if (line !== null && side) key = `TEAM_SOT:A:${line}:${side}`;
    }
    // 1st Half Shots
    else if (id === '900556') {
      const line = extractLine(spec);
      if (line !== null && side) key = `H1_SHOTS:${line}:${side}`;
    }
    // 1st Half Shots on Target
    else if (id === '900550') {
      const line = extractLine(spec);
      if (line !== null && side) key = `H1_SOT:${line}:${side}`;
    }
    // Home Team Total Bookings
    else if (id === '900304') {
      const line = extractLine(spec);
      if (line !== null && side) key = `TEAM_BOOK:H:${line}:${side}`;
    }
    // Away Team Total Bookings
    else if (id === '900305') {
      const line = extractLine(spec);
      if (line !== null && side) key = `TEAM_BOOK:A:${line}:${side}`;
    }
    // 1st Half Home Team Bookings
    else if (id === '900306') {
      const line = extractLine(spec);
      if (line !== null && side) key = `H1_TEAM_BOOK:H:${line}:${side}`;
    }
    // 1st Half Away Team Bookings
    else if (id === '900307') {
      const line = extractLine(spec);
      if (line !== null && side) key = `H1_TEAM_BOOK:A:${line}:${side}`;
    }

    // SportyBet's own ids travel with the selection so the UI can book it later.
    if (key) found.push({ key, odds, marketId: id, outcomeId: oid, specifier: spec });
  }
  return found;
}

// ============================================================================
// MSport Parser
// ============================================================================
function readMSportMarket(m) {
  const found = [];
  if (!m || !Array.isArray(m.outcomes)) return found;
  if (m.status != null && Number(m.status) !== 0) return found;

  const id = String(m.id);
  const spec = m.specifier ?? m.specifiers ?? '';

  for (const o of m.outcomes) {
    if (!o || o.isActive === 0) continue;
    const odds = num(o.odds);
    if (odds === null || odds <= 1) continue;

    const desc = o.description ?? o.desc ?? '';
    // A total market must resolve to Over/Under, never to "Yes"/"Home" from a stray label.
    const side = id === '18' ? totalSideOf(o) : pickSide(desc);
    const oid = String(o.id);
    let key;

    if (id === '1') {
      if (side === 'H') key = '1X2:H';
      else if (side === 'D') key = '1X2:D';
      else if (side === 'A') key = '1X2:A';
    }
    else if (id === '10') {
      const c = clean(desc);
      if (c === '1x' || c === 'homeordraw') key = 'DC:1X';
      else if (c === '12' || c === 'homeoraway') key = 'DC:12';
      else if (c === 'x2' || c === 'draworaway') key = 'DC:X2';
    }
    else if (id === '11') {
      if (side === 'H') key = 'DNB:H';
      else if (side === 'A') key = 'DNB:A';
    }
    else if (id === '29') {
      if (side === 'Y') key = 'BTTS:Y';
      else if (side === 'N') key = 'BTTS:N';
    }
    else if (id === '18') {
      const line = extractLine(spec);
      if (line !== null && line.toString().endsWith('.5') && side) key = `OU:${line}:${side}`;
    }
    else if (id === '16') {
      const line = extractLine(spec);
      if (line !== null && side) key = `AH:${line}:${side}`;
    }
    else if (id === '139') {
      const line = extractLine(spec);
      if (line !== null && line.toString().endsWith('.5') && side) key = `BOOK:${line}:${side}`;
    }
    else if (id === '166') {
      const line = extractLine(spec);
      if (line !== null && line.toString().endsWith('.5') && side) key = `CORN:${line}:${side}`;
    }
    // MSport Team Total Goals (19,20)
    else if (id === '19' || id === '20') {
      const line = extractLine(spec);
      const team = id === '19' ? 'H' : 'A';
      if (line !== null && line.toString().endsWith('.5') && side) {
        key = `TEAM_OU:${team}:${line}:${side}`;
      }
    }
    // MSport 1st Half Team Total Goals (69,70)
    else if (id === '69' || id === '70') {
      const line = extractLine(spec);
      const team = id === '69' ? 'H' : 'A';
      if (line !== null && line.toString().endsWith('.5') && side) {
        key = `H1_TEAM_OU:${team}:${line}:${side}`;
      }
    }
    // MSport 2nd Half Team Total Goals (91,92)
    else if (id === '91' || id === '92') {
      const line = extractLine(spec);
      const team = id === '91' ? 'H' : 'A';
      if (line !== null && line.toString().endsWith('.5') && side) {
        key = `H2_TEAM_OU:${team}:${line}:${side}`;
      }
    }

    if (key) found.push({ key, odds });
  }
  return found;
}

// ============================================================================
// Data Loaders
// ============================================================================
function loadBookie(file, bookie) {
  if (!fs.existsSync(file)) return { events: new Map(), typeCounts: {} };
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const events = new Map();
  const typeCounts = {};

  const parseFn = bookie === SPORTY ? readSportyMarket : readMSportMarket;

  for (const t of raw?.data?.tournaments ?? []) {
    for (const e of t.events ?? []) {
      if (!e.eventId) continue;
      const sel = {};
      const selIds = {};
      for (const m of e.markets ?? []) {
        for (const { key, odds, marketId, outcomeId, specifier } of parseFn(m)) {
          if (key in sel) continue;
          sel[key] = bookie === MSPORT ? odds * BOOST : odds;
          // Only the SportyBet parser returns ids; they drive the booking-code endpoint.
          if (marketId) selIds[key] = { marketId, outcomeId, specifier: specifier ?? '' };
          const type = key.split(':')[0];
          typeCounts[type] = (typeCounts[type] ?? 0) + 1;
        }
      }
      const isSporty = bookie === SPORTY;
      events.set(e.eventId, {
        eventId: e.eventId,
        home: isSporty ? e.homeTeamName : e.homeTeam,
        away: isSporty ? e.awayTeamName : e.awayTeam,
        kickoff: isSporty ? e.estimateStartTime : e.startTime,
        tournament: isSporty ? (e?.sport?.category?.tournament?.name ?? t.name) : (e.tournament ?? t.tournament),
        notStarted: Number(e.status ?? 0) === 0,
        sel,
        selIds,
        raw: e, // Store raw data for deep linking
      });
    }
  }
  return { events, typeCounts };
}

const betBoroPrice = (node) => {
  if (!node || (node.status && node.status !== 'available')) return null;
  const p = num(node.price);
  return p !== null && p > 1 ? p : null;
};

/**
 * One Over/Under column, refusing a price whose own BetBoro label contradicts the slot it sits in.
 * The label is the only proof of which side a column is, so a mismatched column is dropped instead
 * of being trusted positionally.
 */
const betBoroOuPrice = (columns, side) => {
  const outcome = columns?.[side];
  const price = betBoroPrice(outcome);
  if (price === null) return null;
  const label = String(outcome?.name ?? '').trim().toLowerCase();
  if (!label) return price;
  return label.startsWith(side === '0' ? 'over' : 'under') ? price : null;
};

/** Label normalisation for BetBoro outcome names: "Home or Draw" -> "homeordraw". */
const betBoroLabel = (value) => String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Picks the price whose own label satisfies `test`, wherever BetBoro put it.
 *
 * The slots are NOT stable: `double_chance` and `both_teams_to_score` have been observed in a
 * different order from the documented one, and trusting the slot silently swaps outcomes — which
 * turns a 1 vs 1X into a "1 vs X2" arb. Position is therefore only used when the payload carries
 * no labels at all; a labelled row that matches nothing is dropped rather than guessed.
 */
const betBoroLabelledPrice = (columns, test, fallbackSlot) => {
  const entries = Object.entries(columns ?? {});
  if (entries.length === 0) return null;

  const labelled = entries.filter(([, node]) => String(node?.name ?? '').trim());
  if (labelled.length > 0) {
    for (const [, node] of labelled) {
      if (test(betBoroLabel(node.name))) return betBoroPrice(node);
    }
    return null;
  }

  return betBoroPrice(columns?.[fallbackSlot]);
};

/**
 * A BetBoro market family. `*_alt` is a distinct family that used to be aliased onto the same key,
 * so it is only read when the canonical family is absent — never merged into it.
 */
const betBoroFamily = (markets, key) => markets?.[key] ?? markets?.[`${key}_alt`] ?? {};

function loadBetBoro(file) {
  if (!fs.existsSync(file)) return { events: new Map(), typeCounts: {} };
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const events = new Map();
  const typeCounts = {};

  for (const f of raw?.fixtures ?? []) {
    if (!f?.eventId) continue;
    const sel = {};
    const add = (key, price) => {
      if (!key || price === null || key in sel) return;
      sel[key] = price;
      const type = key.split(':')[0];
      typeCounts[type] = (typeCounts[type] ?? 0) + 1;
    };

    const result = f.markets?.match_result ?? {};
    add('1X2:H', betBoroLabelledPrice(result, (k) => k === '1' || k.includes('home'), '0'));
    add('1X2:D', betBoroLabelledPrice(result, (k) => k === 'x' || k.includes('draw'), '1'));
    add('1X2:A', betBoroLabelledPrice(result, (k) => k === '2' || k.includes('away'), '2'));

    const dc = f.markets?.double_chance ?? {};
    add(
      'DC:1X',
      betBoroLabelledPrice(dc, (k) => k === '1x' || (k.includes('home') && k.includes('draw')), '0'),
    );
    add(
      'DC:12',
      betBoroLabelledPrice(dc, (k) => k === '12' || (k.includes('home') && k.includes('away')), '1'),
    );
    add(
      'DC:X2',
      betBoroLabelledPrice(dc, (k) => k === 'x2' || (k.includes('draw') && k.includes('away')), '2'),
    );

    const btts = f.markets?.both_teams_to_score ?? {};
    add('BTTS:Y', betBoroLabelledPrice(btts, (k) => k === 'yes' || k === 'gg', '0'));
    add('BTTS:N', betBoroLabelledPrice(btts, (k) => k === 'no' || k === 'ng', '1'));

    for (const [line, node] of Object.entries(betBoroFamily(f.markets, 'total_goals'))) {
      if (!line.endsWith('.5')) continue;
      add(`OU:${line}:O`, betBoroOuPrice(node, '0'));
      add(`OU:${line}:U`, betBoroOuPrice(node, '1'));
    }

    // BetBoro's `total_corners` (if present in overview_markets)
    for (const [line, node] of Object.entries(betBoroFamily(f.markets, 'total_corners'))) {
      if (!line.endsWith('.5')) continue;
      add(`CORN:${line}:O`, betBoroOuPrice(node, '0'));
      add(`CORN:${line}:U`, betBoroOuPrice(node, '1'));
    }

    // BetBoro's `total_cards` (if present in overview_markets)
    for (const [line, node] of Object.entries(betBoroFamily(f.markets, 'total_cards'))) {
      if (!line.endsWith('.5')) continue;
      add(`BOOK:${line}:O`, betBoroOuPrice(node, '0'));
      add(`BOOK:${line}:U`, betBoroOuPrice(node, '1'));
    }

    // BetBoro's `total_tackles`
    for (const [line, node] of Object.entries(f.markets?.total_tackles ?? {})) {
      if (!line.endsWith('.5')) continue;
      add(`TACKLE:${line}:O`, betBoroOuPrice(node, '0'));
      add(`TACKLE:${line}:U`, betBoroOuPrice(node, '1'));
    }

    // BetBoro's `total_throw_ins`
    for (const [line, node] of Object.entries(f.markets?.total_throw_ins ?? {})) {
      if (!line.endsWith('.5')) continue;
      add(`THROW:${line}:O`, betBoroOuPrice(node, '0'));
      add(`THROW:${line}:U`, betBoroOuPrice(node, '1'));
    }

    // BetBoro's `total_shots` (if present in overview_markets)
    for (const [line, node] of Object.entries(f.markets?.total_shots ?? {})) {
      if (!line.endsWith('.5')) continue;
      add(`SHOTS:${line}:O`, betBoroOuPrice(node, '0'));
      add(`SHOTS:${line}:U`, betBoroOuPrice(node, '1'));
    }

    // BetBoro's `total_shots_on_target` (if present in overview_markets)
    for (const [line, node] of Object.entries(f.markets?.total_shots_on_target ?? {})) {
      if (!line.endsWith('.5')) continue;
      add(`SOT:${line}:O`, betBoroOuPrice(node, '0'));
      add(`SOT:${line}:U`, betBoroOuPrice(node, '1'));
    }

    // A dump that stores kickoff as seconds or an ISO string used to make `notStarted` false for
    // every BetBoro fixture, dropping the whole book from matching with no error.
    const kickoff = toEpochMs(f.kickoff);

    events.set(f.eventId, {
      eventId: f.eventId,
      home: f.home,
      away: f.away,
      kickoff: kickoff ?? 0,
      tournament: `${f.region ?? ''} · ${f.competition ?? ''}`.trim(),
      notStarted: kickoff !== null && kickoff > Date.now(),
      sel,
      raw: {
        betBoroId: f.betBoroId,
        regionId: f.regionId ?? f.region_id,
        competitionId: f.competitionId ?? f.competition_id,
      },
    });
  }
  return { events, typeCounts };
}

/**
 * 1xBet, already tied to SportyBet's sr:match ids by fetch-odds.js. Its "bookings" come from the
 * "Cards" sub-market only, which counts cards the way SportyBet and BetBoro do.
 */
function loadOneXBet(file) {
  if (!fs.existsSync(file)) return { events: new Map(), typeCounts: {} };
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const events = new Map();
  const typeCounts = {};

  for (const e of raw.events ?? []) {
    if (!e?.eventId || !e.home || !e.away) continue;
    const sel = oneXBetSelections(e);
    for (const key of Object.keys(sel)) {
      const type = key.split(':')[0];
      typeCounts[type] = (typeCounts[type] ?? 0) + 1;
    }
    events.set(e.eventId, {
      eventId: e.eventId,
      home: e.home,
      away: e.away,
      kickoff: e.kickoff,
      tournament: e.league,
      notStarted: e.kickoff > Date.now(),
      sel,
      raw: { oneXChampId: e.champId, oneXLeague: e.league, oneXPageId: e.pageId },
    });
  }
  return { events, typeCounts };
}

function loadBoltBet(file) {
  if (!fs.existsSync(file)) return { events: new Map(), typeCounts: {} };
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const events = new Map();
  const typeCounts = {};

  for (const e of raw.events ?? []) {
    if (!e.fixture || !e.betting || !e.betting.markets) continue;

    const sel = {};
    const add = (key, price) => {
      if (!key || price === null || price <= 1 || key in sel) return;
      sel[key] = price;
      const type = key.split(':')[0];
      typeCounts[type] = (typeCounts[type] ?? 0) + 1;
    };

    for (const [marketKey, m] of Object.entries(e.betting.markets)) {
      if (m.hidden || !m.open) continue;
      const hp = m.params?.hp ? parseFloat(m.params.hp) : null;

      for (const [optionKey, option] of Object.entries(m.options ?? {})) {
        if (option.state !== 'active') continue;
        const odds = num(option.odds);
        
        if (m.type === 'winner3') {
          if (optionKey === 'home') add('1X2:H', odds);
          if (optionKey === 'draw') add('1X2:D', odds);
          if (optionKey === 'away') add('1X2:A', odds);
        } else if (m.type === '1005499') {
          if (optionKey === 'home_or_draw') add('DC:1X', odds);
          if (optionKey === 'home_or_away') add('DC:12', odds);
          if (optionKey === 'draw_or_away') add('DC:X2', odds);
        } else if (m.type === '1005500' && hp !== null) {
          if (optionKey === 'over') add(`OU:${hp}:O`, odds);
          if (optionKey === 'under') add(`OU:${hp}:U`, odds);
        } else if (m.type === '1005501' && hp !== null) {
          if (optionKey === 'over') add(`TEAM_OU:H:${hp}:O`, odds);
          if (optionKey === 'under') add(`TEAM_OU:H:${hp}:U`, odds);
        } else if (m.type === '1005502' && hp !== null) {
          if (optionKey === 'over') add(`TEAM_OU:A:${hp}:O`, odds);
          if (optionKey === 'under') add(`TEAM_OU:A:${hp}:U`, odds);
        } else if (m.type === '1005508') {
          if (optionKey === 'yes') add('BTTS:Y', odds);
          if (optionKey === 'no') add('BTTS:N', odds);
        } else if (m.type === '1005503' && hp !== null) {
          if (optionKey === 'home') add(`AH:${hp}:H`, odds);
          if (optionKey === 'away') add(`AH:${hp}:A`, odds);
        }
      }
    }

    const home = e.fixture.translations?.en?.[0]?.values?.home ?? '';
    const away = e.fixture.translations?.en?.[0]?.values?.away ?? '';
    const kickoff = new Date(e.fixture.metadata?.startedAt ?? e.fixture.startsAt).getTime();

    if (!home || !away) continue;

    events.set(e.fixture.uuid, {
      eventId: e.fixture.uuid,
      home,
      away,
      kickoff,
      tournament: 'BoltBet',
      notStarted: e.fixture.state === 'active',
      sel,
      raw: { uuid: e.fixture.uuid, boltbetSlug: e.fixture.slug },
    });
  }
  return { events, typeCounts };
}

function loadBetPawa(file) {
  if (!fs.existsSync(file)) return { events: new Map(), typeCounts: {} };
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const events = new Map();
  const typeCounts = {};

  for (const e of raw.events ?? []) {
    if (!e.eventId || !e.home || !e.away || !e.odds) continue;

    const sel = {};
    const add = (key, price) => {
      if (!key || price === null || price <= 1 || key in sel) return;
      sel[key] = price;
      const type = key.split(':')[0];
      typeCounts[type] = (typeCounts[type] ?? 0) + 1;
    };

    const o = e.odds;
    add('1X2:H', o.home);
    add('1X2:D', o.draw);
    add('1X2:A', o.away);

    add('DC:1X', o.dc1x);
    add('DC:12', o.dc12);
    add('DC:X2', o.dcx2);

    add('BTTS:Y', o.bttsYes);
    add('BTTS:N', o.bttsNo);

    for (const [label, price] of Object.entries(o)) {
      const mt = label.match(/^(Over|Under)\s+(\d+(?:\.\d+)?)$/i);
      if (mt) {
        const line = mt[2];
        if (line.endsWith('.5')) {
          add(`OU:${line}:${mt[1].toLowerCase() === 'over' ? 'O' : 'U'}`, price);
        }
      }
    }

    if (Object.keys(sel).length === 0) continue;

    events.set(e.eventId, {
      eventId: e.eventId,
      home: e.home,
      away: e.away,
      // Real kickoff written by fetch-betpawa.js; the old Date.now() guess only remains as a
      // fallback for snapshots captured before that fix.
      kickoff: Number(e.kickoff) > 0 ? Number(e.kickoff) : Date.now() + 3600000,
      tournament: 'BetPawa',
      notStarted: true,
      sel,
      raw: { eventId: e.eventId },
    });
  }
  return { events, typeCounts };
}

/**
 * Soccabet — pre-match snapshot from `scripts/fetch-soccabet.js` (isd.js + socket).
 *
 * Already in canonical `sel` keys (`1X2:H`, `BTTS:Y`, `OU:2.5:O`, …), so no re-mapping here.
 * isd.js publishes `0` and `101` sentinel prices for suspended/hidden markets: anything at or
 * below 1, or at 101+, is dropped so it can never produce a phantom arb.
 */
function loadSoccabet(file) {
  if (!fs.existsSync(file)) return { events: new Map(), typeCounts: {} };
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const events = new Map();
  const typeCounts = {};

  for (const e of raw.events ?? []) {
    if (!e.eventId || !e.home || !e.away || !e.sel) continue;
    if (e.isLive) continue;

    const sel = {};
    for (const [key, value] of Object.entries(e.sel)) {
      const price = num(value);
      if (price === null || price <= 1 || price >= 101) continue;
      sel[key] = price;
      const type = key.split(':')[0];
      typeCounts[type] = (typeCounts[type] ?? 0) + 1;
    }

    if (Object.keys(sel).length === 0) continue;

    const kickoff = Number(e.kickoff);
    if (!Number.isFinite(kickoff)) continue;

    events.set(e.eventId, {
      eventId: e.eventId,
      home: e.home,
      away: e.away,
      kickoff,
      tournament: e.league ?? 'Soccabet',
      notStarted: true,
      sel,
      raw: { soccabetId: e.soccabetId, code: e.code, league: e.league },
    });
  }
  return { events, typeCounts };
}

// ============================================================================
// Arb Evaluation
// ============================================================================
const RESULT = ['H', 'D', 'A'];

const FIXED_PAIRS = [
  { a: '1X2:H', b: 'DC:X2', scen: RESULT, market: 'Home Win vs Draw/Away (X2)' },
  { a: '1X2:A', b: 'DC:1X', scen: RESULT, market: 'Away Win vs Home/Draw (1X)' },
  { a: '1X2:D', b: 'DC:12', scen: RESULT, market: 'Draw vs Home/Away (12)' },
  { a: 'DNB:H', b: 'DC:X2', scen: RESULT, market: 'DNB Home vs Draw/Away (X2)' },
  { a: 'DNB:A', b: 'DC:1X', scen: RESULT, market: 'DNB Away vs Home/Draw (1X)' },
  { a: 'DNB:H', b: 'DNB:A', scen: RESULT, profitScen: ['H', 'A'], market: 'Draw No Bet: Home vs Away', note: 'Draw = both stakes refunded' },
  // Two double chances cover all three results between them (draw wins both legs).
  { a: 'DC:1X', b: 'DC:X2', scen: RESULT, market: 'Home/Draw vs Draw/Away (1X + X2)' },
  { a: 'BTTS:Y', b: 'BTTS:N', scen: ['Y', 'N'], market: 'Both Teams to Score' },
];

const LABELS = {
  '1X2:H': 'Home Win', '1X2:D': 'Draw', '1X2:A': 'Away Win',
  'DC:1X': 'Home or Draw (1X)', 'DC:12': 'Home or Away (12)', 'DC:X2': 'Draw or Away (X2)',
  'DNB:H': 'Home (DNB)', 'DNB:A': 'Away (DNB)',
  'BTTS:Y': 'BTTS Yes', 'BTTS:N': 'BTTS No',
};

const labelOf = (key) => {
  if (LABELS[key]) return LABELS[key];
  const parts = key.split(':');
  const type = parts[0];
  
  if (type === 'OU') return `${parts[2] === 'O' ? 'Over' : 'Under'} ${parts[1]} Goals`;
  if (type === 'AH') return `${parts[2] === 'H' ? 'Home' : 'Away'} (${parts[1]})`;
  if (type === 'BOOK') return `${parts[2] === 'O' ? 'Over' : 'Under'} ${parts[1]} Bookings`;
  if (type === 'CORN') return `${parts[2] === 'O' ? 'Over' : 'Under'} ${parts[1]} Corners`;
  if (type === 'TACKLE') return `${parts[2] === 'O' ? 'Over' : 'Under'} ${parts[1]} Tackles`;
  if (type === 'THROW') return `${parts[2] === 'O' ? 'Over' : 'Under'} ${parts[1]} Throw-Ins`;
  if (type === 'SHOTS') return `${parts[2] === 'O' ? 'Over' : 'Under'} ${parts[1]} Shots`;
  if (type === 'SOT') return `${parts[2] === 'O' ? 'Over' : 'Under'} ${parts[1]} Shots on Target`;
  if (type === 'H1_SHOTS') return `1st Half ${parts[2] === 'O' ? 'Over' : 'Under'} ${parts[1]} Shots`;
  if (type === 'H1_SOT') return `1st Half ${parts[2] === 'O' ? 'Over' : 'Under'} ${parts[1]} Shots on Target`;

  // Team Totals
  if (type === 'TEAM_OU') return `${parts[1] === 'H' ? 'Home' : 'Away'} Team ${parts[3] === 'O' ? 'Over' : 'Under'} ${parts[2]} Goals`;
  if (type === 'H1_TEAM_OU') return `1st Half ${parts[1] === 'H' ? 'Home' : 'Away'} Team ${parts[3] === 'O' ? 'Over' : 'Under'} ${parts[2]} Goals`;
  if (type === 'H2_TEAM_OU') return `2nd Half ${parts[1] === 'H' ? 'Home' : 'Away'} Team ${parts[3] === 'O' ? 'Over' : 'Under'} ${parts[2]} Goals`;
  if (type === 'TEAM_SHOTS') return `${parts[1] === 'H' ? 'Home' : 'Away'} Team ${parts[3] === 'O' ? 'Over' : 'Under'} ${parts[2]} Shots`;
  if (type === 'TEAM_SOT') return `${parts[1] === 'H' ? 'Home' : 'Away'} Team ${parts[3] === 'O' ? 'Over' : 'Under'} ${parts[2]} Shots on Target`;
  if (type === 'TEAM_BOOK') return `${parts[1] === 'H' ? 'Home' : 'Away'} Team ${parts[3] === 'O' ? 'Over' : 'Under'} ${parts[2]} Cards`;
  if (type === 'H1_TEAM_BOOK') return `1st Half ${parts[1] === 'H' ? 'Home' : 'Away'} Team ${parts[3] === 'O' ? 'Over' : 'Under'} ${parts[2]} Cards`;
  
  return key;
};

function payout(key, odds, scen) {
  const parts = key.split(':');
  const type = parts[0];
  const sel = parts[parts.length - 1];
  
  switch (type) {
    case '1X2': return sel === scen ? odds : 0;
    case 'DC': return sel.includes({ H: '1', D: 'X', A: '2' }[scen]) ? odds : 0;
    case 'DNB': return scen === 'D' ? 1 : (sel === scen ? odds : 0);
    case 'BTTS': return sel === scen ? odds : 0;
    case 'OU': case 'BOOK': case 'CORN': case 'TACKLE': case 'THROW': case 'SHOTS': case 'SOT': case 'H1_SHOTS': case 'H1_SOT':
    case 'TEAM_OU': case 'H1_TEAM_OU': case 'H2_TEAM_OU': case 'TEAM_SHOTS': case 'TEAM_SOT': case 'TEAM_BOOK': case 'H1_TEAM_BOOK':
      return sel === scen ? odds : 0;
    case 'AH': 
      return sel === scen ? odds : 0; 
    default: return 0;
  }
}

function evaluate(pair, oa, ob) {
  const ia = 1 / oa;
  const ib = 1 / ob;
  const shareA = ia / (ia + ib); 
  const shareB = 1 - shareA;

  const returns = {};
  for (const s of pair.scen) {
    returns[s] = shareA * payout(pair.a, oa, s) + shareB * payout(pair.b, ob, s);
  }
  const basis = pair.profitScen ?? pair.scen;
  const profitPct = (Math.min(...basis.map((s) => returns[s])) - 1) * 100;
  return { profitPct, shareA, shareB };
}

// ============================================================================
// Arb History
// ============================================================================
const historyKey = (arb) => `${arb.eventId ?? `${arb.home}|${arb.away}`}|${arb.market}`;

/** Prior legs are matched loosely: bookmakers retitle selections between runs. */
const legLabel = (leg) =>
  `${String(leg.bookmaker ?? '').trim().toLowerCase()}|${String(leg.outcome ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')}`;

const bookmakerLabel = (leg) => String(leg.bookmaker ?? '').trim().toLowerCase();

/** Indexes a row's legs by full label, plus by bookmaker when that's unambiguous. */
function indexLegs(legs) {
  const byLabel = new Map();
  const byBookmaker = new Map();

  for (const leg of legs ?? []) {
    byLabel.set(legLabel(leg), leg);
    const book = bookmakerLabel(leg);
    byBookmaker.set(book, byBookmaker.has(book) ? null : leg);
  }

  return { byLabel, byBookmaker };
}

const findPriorLeg = (index, leg) =>
  index.byLabel.get(legLabel(leg)) ?? index.byBookmaker.get(bookmakerLabel(leg)) ?? null;

function loadHistory(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const rows = Array.isArray(parsed) ? parsed : parsed?.history;
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

function mergeHistory(previous, arbs, nowMs) {
  const byKey = new Map(previous.map((row) => [row.key ?? historyKey(row), row]));

  for (const arb of arbs) {
    const key = historyKey(arb);
    const prior = byKey.get(key);
    const priorLegs = indexLegs(prior?.legs);
    const kickedOff = nowMs >= arb.kickoff;

    const legs = arb.legs.map((leg) => {
      const old = findPriorLeg(priorLegs, leg);
      return {
        bookmaker: leg.bookmaker,
        outcome: leg.outcome,
        stake: leg.stake ?? null,
        url: leg.url ?? null,
        // Only a pre-kickoff sighting is a real open price; capturing one after kickoff
        // would show a fake 0% move against itself.
        openOdds: old?.openOdds ?? (kickedOff ? null : leg.odds),
        lastOdds: leg.odds,
        finalOdds: old?.finalOdds ?? (kickedOff ? (old?.lastOdds ?? leg.odds) : null),
      };
    });

    byKey.set(key, {
      key,
      eventId: arb.eventId ?? null,
      home: arb.home,
      away: arb.away,
      tournament: arb.tournament ?? null,
      kickoff: arb.kickoff,
      market: arb.market,
      note: arb.note ?? null,
      firstSeenAt: prior?.firstSeenAt ?? new Date(nowMs).toISOString(),
      lastSeenAt: new Date(nowMs).toISOString(),
      openProfitPct: prior?.openProfitPct ?? arb.profitPct,
      peakProfitPct: Math.max(prior?.peakProfitPct ?? arb.profitPct, arb.profitPct),
      profitPct: arb.profitPct,
      finalProfitPct: prior?.finalProfitPct ?? null,
      alertedAt: arb.alertedAt ?? prior?.alertedAt ?? null,
      alertedProfitPct: arb.alertedProfitPct ?? prior?.alertedProfitPct ?? null,
      firstAlertedAt: arb.firstAlertedAt ?? prior?.firstAlertedAt ?? null,
      legs,
    });
  }

  const cutoff = historyCutoff(nowMs);
  const rows = [];

  for (const row of byKey.values()) {
    if (!(row.kickoff >= cutoff)) continue;

    if (nowMs >= row.kickoff) {
      for (const leg of row.legs) {
        // Freeze the last pre-kickoff price the first time the match shows as started.
        if (leg.finalOdds == null) leg.finalOdds = leg.lastOdds;
      }
      if (row.finalProfitPct == null) row.finalProfitPct = row.profitPct;
    }

    rows.push(row);
  }

  rows.sort((a, b) => b.kickoff - a.kickoff);
  return rows.slice(0, HISTORY_LIMIT);
}

// ============================================================================
// Main
// ============================================================================
async function main() {
  const sporty = loadBookie(SPORTY_FILE, SPORTY);
  const msport = loadBookie(MSPORT_FILE, MSPORT);
  const betboro = loadBetBoro(BETBORO_FILE);
  const onexbet = loadOneXBet(ONEXBET_FILE);
  // BoltBet is opt-in (see scripts/fetch-odds.js): a stale local data/boltbet.json must not
  // produce arbs against prices that are no longer fetched.
  const boltbet = WITH_BOLTBET ? loadBoltBet(BOLTBET_FILE) : null;

  const sources = [
    { name: SPORTY, book: sporty },
    { name: MSPORT, book: msport },
    { name: BETBORO, book: betboro },
    { name: ONEXBET, book: onexbet },
    ...(boltbet ? [{ name: BOLTBET, book: boltbet }] : []),
  ];

  for (const { name, book } of sources) {
    console.log(`${name.padEnd(10)} events: ${book.events.size}`);
  }
  if (BOOST !== 1) {
    console.log(`⚠️  TEST MODE: MSport odds multiplied by ${BOOST}. Results are NOT real.`);
  }

  const fmtCounts = (c) => Object.entries(c).map(([k, v]) => `${k} ${v}`).join(' | ') || 'none';
  console.log(`\nSelections read`);
  for (const { name, book } of sources) {
    console.log(`  ${name.padEnd(10)} ${fmtCounts(book.typeCounts)}`);
  }

  const fixturesBySrId = new Map();
  const fixturesByTeam = new Map();
  // Same teams without the kickoff bucket, so a fixture split across a bucket boundary
  // (e.g. 19:59 on one book, 20:01 on another) still matches.
  const fixturesByName = new Map();
  /** Kickoffs further apart than this are treated as different fixtures. */
  const KICKOFF_TOLERANCE_MS = 2 * 60 * 60 * 1000;

  for (const { name, book } of sources) {
    for (const ev of book.events.values()) {
      if (!ev.notStarted) continue;

      const srKey = ev.eventId && ev.eventId.startsWith('sr:match:') ? ev.eventId : null;
      // 2-hour kickoff tolerance for team-name matching
      const timeKey = Math.floor(ev.kickoff / 7200000);
      const homeKey = normalizeTeam(ev.home);
      const awayKey = normalizeTeam(ev.away);
      const teamKey = `${homeKey}|${awayKey}|${timeKey}`;
      const nameKey = `${homeKey}|${awayKey}`;

      let fixture = null;

      // 1. sr:match ID priority
      if (srKey && fixturesBySrId.has(srKey)) {
        fixture = fixturesBySrId.get(srKey);
      }
      // 2. Exact team-name + kickoff bucket
      else if (fixturesByTeam.has(teamKey)) {
        fixture = fixturesByTeam.get(teamKey);
      }
      // 3. Team names within the kickoff tolerance (covers bucket edges and books with
      //    slightly different start times, which is how Soccabet usually lines up).
      else {
        fixture =
          (fixturesByName.get(nameKey) ?? []).find(
            (candidate) =>
              Math.abs(candidate.event.kickoff - ev.kickoff) <= KICKOFF_TOLERANCE_MS &&
              !candidate.books[name],
          ) ?? null;
      }

      if (!fixture) {
        fixture = { event: ev, books: {}, raw: {}, selIds: {} };
        if (srKey) fixturesBySrId.set(srKey, fixture);
        fixturesByTeam.set(teamKey, fixture);
        const siblings = fixturesByName.get(nameKey) ?? [];
        siblings.push(fixture);
        fixturesByName.set(nameKey, siblings);
      } else if (!fixturesByTeam.has(teamKey)) {
        // Remember the extra bucket so later books with the same kickoff resolve directly.
        fixturesByTeam.set(teamKey, fixture);
      }

      fixture.books[name] = ev.sel;
      fixture.raw[name] = ev.raw || {};
      fixture.selIds[name] = ev.selIds || {};
    }
  }

  const fixtures = new Map();
  for (const f of fixturesBySrId.values()) fixtures.set(f.event.eventId, f);
  for (const f of fixturesByTeam.values()) fixtures.set(f.event.eventId, f);

  // Per-bookie coverage over joinable fixtures only: shows whether each book actually overlaps
  // with the others (a book at 0 is present but not matched to anything).
  const coverage = {};
  let joinable = 0;
  for (const f of fixtures.values()) {
    if (Object.keys(f.books).length < 2) continue;
    joinable++;
    for (const name of Object.keys(f.books)) coverage[name] = (coverage[name] ?? 0) + 1;
  }
  console.log(`\nFixture coverage (${joinable} joinable of ${fixtures.size} fixtures)`);
  for (const { name } of sources) {
    console.log(`  ${name.padEnd(10)} ${coverage[name] ?? 0}`);
  }

  const arbs = [];
  const evals = [];
  let matched = 0;
  let pairsChecked = 0;

  for (const { event, books, raw, selIds } of fixtures.values()) {
    const names = Object.keys(books);
    if (names.length < 2) continue; 
    matched++;

    const ouLines = new Set();
    const ahLines = new Set();
    const bookLines = new Set();
    const cornLines = new Set();
    const tackleLines = new Set();
    const throwLines = new Set();
    const shotsLines = new Set();
    const sotLines = new Set();
    const h1ShotsLines = new Set();
    const h1SotLines = new Set();
    
    // Team Totals
    const teamOuLines = new Set();
    const h1TeamOuLines = new Set();
    const h2TeamOuLines = new Set();
    const teamShotsLines = new Set();
    const teamSotLines = new Set();
    const teamBookLines = new Set();
    const h1TeamBookLines = new Set();

    for (const name of names) {
      for (const k of Object.keys(books[name])) {
        if (k.startsWith('OU:')) ouLines.add(k.split(':')[1]);
        if (k.startsWith('AH:')) ahLines.add(k.split(':')[1]);
        if (k.startsWith('BOOK:')) bookLines.add(k.split(':')[1]);
        if (k.startsWith('CORN:')) cornLines.add(k.split(':')[1]);
        if (k.startsWith('TACKLE:')) tackleLines.add(k.split(':')[1]);
        if (k.startsWith('THROW:')) throwLines.add(k.split(':')[1]);
        if (k.startsWith('SHOTS:')) shotsLines.add(k.split(':')[1]);
        if (k.startsWith('SOT:')) sotLines.add(k.split(':')[1]);
        if (k.startsWith('H1_SHOTS:')) h1ShotsLines.add(k.split(':')[1]);
        if (k.startsWith('H1_SOT:')) h1SotLines.add(k.split(':')[1]);
        
        if (k.startsWith('TEAM_OU:')) teamOuLines.add(k.split(':')[2]);
        if (k.startsWith('H1_TEAM_OU:')) h1TeamOuLines.add(k.split(':')[2]);
        if (k.startsWith('H2_TEAM_OU:')) h2TeamOuLines.add(k.split(':')[2]);
        if (k.startsWith('TEAM_SHOTS:')) teamShotsLines.add(k.split(':')[2]);
        if (k.startsWith('TEAM_SOT:')) teamSotLines.add(k.split(':')[2]);
        if (k.startsWith('TEAM_BOOK:')) teamBookLines.add(k.split(':')[2]);
        if (k.startsWith('H1_TEAM_BOOK:')) h1TeamBookLines.add(k.split(':')[2]);
      }
    }

    const pairs = [...FIXED_PAIRS];
    
    for (const line of ouLines) pairs.push({ a: `OU:${line}:O`, b: `OU:${line}:U`, scen: ['O', 'U'], market: `Over/Under ${line} Goals` });
    // Bookings settle differently across books (SportyBet counts a red card as two bookings, BetBoro
    // counts a card), so these stay tagged for manual review instead of being suppressed.
    for (const line of bookLines) pairs.push({ a: `BOOK:${line}:O`, b: `BOOK:${line}:U`, scen: ['O', 'U'], market: `Over/Under ${line} Bookings`, needsRuleReview: true });
    for (const line of cornLines) pairs.push({ a: `CORN:${line}:O`, b: `CORN:${line}:U`, scen: ['O', 'U'], market: `Over/Under ${line} Corners`, needsRuleReview: true });
    for (const line of tackleLines) pairs.push({ a: `TACKLE:${line}:O`, b: `TACKLE:${line}:U`, scen: ['O', 'U'], market: `Over/Under ${line} Tackles`, needsRuleReview: true });
    for (const line of throwLines) pairs.push({ a: `THROW:${line}:O`, b: `THROW:${line}:U`, scen: ['O', 'U'], market: `Over/Under ${line} Throw-Ins`, needsRuleReview: true });
    for (const line of shotsLines) pairs.push({ a: `SHOTS:${line}:O`, b: `SHOTS:${line}:U`, scen: ['O', 'U'], market: `Over/Under ${line} Shots` });
    for (const line of sotLines) pairs.push({ a: `SOT:${line}:O`, b: `SOT:${line}:U`, scen: ['O', 'U'], market: `Over/Under ${line} Shots on Target` });
    for (const line of h1ShotsLines) pairs.push({ a: `H1_SHOTS:${line}:O`, b: `H1_SHOTS:${line}:U`, scen: ['O', 'U'], market: `1st Half Over/Under ${line} Shots` });
    for (const line of h1SotLines) pairs.push({ a: `H1_SOT:${line}:O`, b: `H1_SOT:${line}:U`, scen: ['O', 'U'], market: `1st Half Over/Under ${line} Shots on Target` });

    for (const line of teamOuLines) {
      pairs.push({ a: `TEAM_OU:H:${line}:O`, b: `TEAM_OU:H:${line}:U`, scen: ['O', 'U'], market: `Home Team O/U ${line} Goals` });
      pairs.push({ a: `TEAM_OU:A:${line}:O`, b: `TEAM_OU:A:${line}:U`, scen: ['O', 'U'], market: `Away Team O/U ${line} Goals` });
    }
    for (const line of h1TeamOuLines) {
      pairs.push({ a: `H1_TEAM_OU:H:${line}:O`, b: `H1_TEAM_OU:H:${line}:U`, scen: ['O', 'U'], market: `1st Half Home O/U ${line} Goals` });
      pairs.push({ a: `H1_TEAM_OU:A:${line}:O`, b: `H1_TEAM_OU:A:${line}:U`, scen: ['O', 'U'], market: `1st Half Away O/U ${line} Goals` });
    }
    for (const line of h2TeamOuLines) {
      pairs.push({ a: `H2_TEAM_OU:H:${line}:O`, b: `H2_TEAM_OU:H:${line}:U`, scen: ['O', 'U'], market: `2nd Half Home O/U ${line} Goals` });
      pairs.push({ a: `H2_TEAM_OU:A:${line}:O`, b: `H2_TEAM_OU:A:${line}:U`, scen: ['O', 'U'], market: `2nd Half Away O/U ${line} Goals` });
    }
    for (const line of teamShotsLines) {
      pairs.push({ a: `TEAM_SHOTS:H:${line}:O`, b: `TEAM_SHOTS:H:${line}:U`, scen: ['O', 'U'], market: `Home Team O/U ${line} Shots` });
      pairs.push({ a: `TEAM_SHOTS:A:${line}:O`, b: `TEAM_SHOTS:A:${line}:U`, scen: ['O', 'U'], market: `Away Team O/U ${line} Shots` });
    }
    for (const line of teamSotLines) {
      pairs.push({ a: `TEAM_SOT:H:${line}:O`, b: `TEAM_SOT:H:${line}:U`, scen: ['O', 'U'], market: `Home Team O/U ${line} Shots on Target` });
      pairs.push({ a: `TEAM_SOT:A:${line}:O`, b: `TEAM_SOT:A:${line}:U`, scen: ['O', 'U'], market: `Away Team O/U ${line} Shots on Target` });
    }
    for (const line of teamBookLines) {
      pairs.push({ a: `TEAM_BOOK:H:${line}:O`, b: `TEAM_BOOK:H:${line}:U`, scen: ['O', 'U'], market: `Home Team O/U ${line} Cards`, needsRuleReview: true });
      pairs.push({ a: `TEAM_BOOK:A:${line}:O`, b: `TEAM_BOOK:A:${line}:U`, scen: ['O', 'U'], market: `Away Team O/U ${line} Cards`, needsRuleReview: true });
    }
    for (const line of h1TeamBookLines) {
      pairs.push({ a: `H1_TEAM_BOOK:H:${line}:O`, b: `H1_TEAM_BOOK:H:${line}:U`, scen: ['O', 'U'], market: `1st Half Home O/U ${line} Cards`, needsRuleReview: true });
      pairs.push({ a: `H1_TEAM_BOOK:A:${line}:O`, b: `H1_TEAM_BOOK:A:${line}:U`, scen: ['O', 'U'], market: `1st Half Away O/U ${line} Cards`, needsRuleReview: true });
    }

    for (const line of ahLines) {
      const oppositeLine = line.startsWith('-') ? line.substring(1) : `-${line}`;
      pairs.push({ 
        a: `AH:${line}:H`, 
        b: `AH:${oppositeLine}:A`, 
        scen: ['H', 'A'], 
        market: `Asian Handicap ${line}` 
      });
    }

    for (const pair of pairs) {
      for (const bookA of names) {
        for (const bookB of names) {
          if (bookA === bookB) continue;
          const oa = books[bookA][pair.a];
          const ob = books[bookB][pair.b];
          if (!oa || !ob) continue;
          if (oa < MIN_ODDS || ob < MIN_ODDS) continue; 

          pairsChecked++;

          const { profitPct, shareA, shareB } = evaluate(pair, oa, ob);
          
          if (profitPct > MIN_PROFIT || NEAR > 0) {
            // SportyBet ids both book the leg in one click and drive the market deep link; other
            // books only get deep links.
            const legOf = (book, key, odds, share) => {
              const ids = selIds?.[book]?.[key];
              return {
                bookmaker: book,
                outcome: labelOf(key),
                odds: Number(odds.toFixed(2)),
                stake: Number((TOTAL_STAKE * share).toFixed(2)),
                url: buildUrl(book, event.eventId, event.home, event.away, {
                  ...raw[book],
                  league: event.tournament,
                  market: pair.market,
                  marketId: ids?.marketId,
                  outcomeId: ids?.outcomeId,
                  specifier: ids?.specifier,
                }),
                ...(ids ? { sportybet: { eventId: event.eventId, ...ids } } : {}),
              };
            };

            const record = {
              eventId: event.eventId,
              home: event.home,
              away: event.away,
              tournament: event.tournament,
              kickoff: event.kickoff,
              market: pair.market,
              profitPct: Number(profitPct.toFixed(3)),
              totalStake: TOTAL_STAKE,
              legs: [legOf(bookA, pair.a, oa, shareA), legOf(bookB, pair.b, ob, shareB)],
            };
            if (pair.note) record.note = pair.note;
            if (pair.a.startsWith('BOOK:') && (bookA === ONEXBET || bookB === ONEXBET)) {
              record.note = 'On 1xBet use the "Cards" market (red = 2), not "Yellow Cards".';
            }
            if (pair.needsRuleReview) {
              record.needsRuleReview = true;
              record.warning = "Verify settlement data provider (e.g., Opta vs Sportradar) before betting.";
            }

            evals.push(record);
            if (profitPct > MIN_PROFIT) arbs.push(record);
          }
        }
      }
    }
  }

  arbs.sort((x, y) => y.profitPct - x.profitPct);
  evals.sort((x, y) => y.profitPct - x.profitPct);

  const nowMs = Date.now();
  const previousHistory = loadHistory(HISTORY_FILE);

  console.log(`\nFixtures matched:            ${matched}`);
  console.log(`Cross-bookie pairs checked:  ${pairsChecked}`);
  console.log(`Arbs found:                  ${arbs.length}\n`);

  const printArb = (a) => {
    const reviewFlag = a.needsRuleReview ? ' ⚠️ [VERIFY RULES]' : '';
    console.log(`  ${a.home} vs ${a.away}  →  ${a.profitPct}%  [${a.market}]${reviewFlag}  (${a.tournament})`);
    for (const l of a.legs) {
      console.log(`     ${l.bookmaker}: ${l.outcome} @ ${l.odds.toFixed(2)}  (stake ${l.stake})`);
      if (l.url) console.log(`       ↳ ${l.url}`);
    }
    if (a.note) console.log(`     note: ${a.note}`);
    if (a.warning) console.log(`     warn: ${a.warning}`);
  };

  if (arbs.length) {
    console.log('💰 Top opportunities:');
    arbs.slice(0, 10).forEach(printArb);
  } else if (BOOST === 1) {
    console.log('No arbs right now with real odds.');
  }

  if (NEAR > 0) {
    console.log(`\nClosest ${NEAR} near-misses:`);
    evals
      .filter((r) => r.profitPct <= MIN_PROFIT)
      .slice(0, NEAR)
      .forEach(printArb);
  }

  const history = mergeHistory(previousHistory, arbs, nowMs);

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify({
    generatedAt: new Date().toISOString(),
    boostApplied: BOOST,
    boostTarget: BOOST !== 1 ? MSPORT : null,
    stats: {
      matched,
      pairsChecked,
      bookEvents: Object.fromEntries(sources.map(({ name, book }) => [name, book.events.size])),
    },
    arbs,
    history,
  }, null, 2));

  fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true });
  fs.writeFileSync(HISTORY_FILE, JSON.stringify({ history }, null, 2));

  // Site + extension first: the feed is live in KV before the phone pings.
  await publishArbsToKv();
  const plan = planAlerts(arbs, previousHistory, nowMs, await loadLoggedBets());
  await sendTelegramAlert(plan, nowMs);
  // Same plan, separate channel: the phone ping is what opens the arb card.
  await sendPushAlert(plan, nowMs);

  // The history written above predates the alerts. Rebuild it now that the sent arbs carry
  // alertedAt, so the next run knows what was already sent (the workflow uploads this file).
  const alertedHistory = mergeHistory(previousHistory, arbs, nowMs);
  fs.writeFileSync(HISTORY_FILE, JSON.stringify({ history: alertedHistory }, null, 2));

  const started = history.filter((row) => nowMs >= row.kickoff).length;
  console.log(`\nWrote ${OUT_FILE}`);
  console.log(`Tracked arbs: ${history.length} (${started} started or finished, kept from ${new Date(historyCutoff(nowMs)).toISOString()})`);
  console.log(`Wrote ${HISTORY_FILE}`);
}

main().catch(console.error);