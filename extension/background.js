/**
 * Autobet service worker.
 *
 * Owns the job state machine. MV3 kills this worker after ~30 s idle, so every step is persisted
 * to `chrome.storage.session` and the panel reads the same record — a dead worker mid-job leaves a
 * resumable record rather than a lost one.
 *
 * It fills betslips. It never clicks "Place Bet".
 */
import { allocateStakes, DEFAULT_SETTINGS } from './shared/stakes.js';
import { fetchFeed } from './shared/feed.js';
import { isBookmakerUrl, isTrustedSender } from './shared/guards.js';

const JOB_KEY = 'job';
const TABS_KEY = 'autobetTabs';
const SUPPORTED = { SportyBet: 'sportybet', BetBoro: 'betboro' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

chrome.runtime.onInstalled.addListener(() => setup());
chrome.runtime.onStartup.addListener(() => setup());
setup();

async function setup() {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch {
    /* older Chrome: the action click falls through to the popup-less default */
  }
  chrome.alarms.create('arb-badge', { periodInMinutes: 1 });
  refreshBadge().catch(() => {});
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'arb-badge') refreshBadge().catch(() => {});
});

async function settings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

async function readJob() {
  const stored = await chrome.storage.session.get(JOB_KEY);
  return stored?.[JOB_KEY] ?? null;
}

async function saveJob(job) {
  await chrome.storage.session.set({ [JOB_KEY]: job });
  chrome.runtime.sendMessage({ type: 'AUTOBET_JOB', job }).catch(() => {});
}

async function refreshBadge() {
  const job = await readJob().catch(() => null);
  const recent = job?.endedAt && Date.now() - Date.parse(job.endedAt) < 10 * 60_000;
  if (recent) {
    await chrome.action.setBadgeText({ text: job.status === 'ready' ? '✓' : '!' });
    await chrome.action.setBadgeBackgroundColor({
      color: job.status === 'ready' ? '#16a34a' : '#dc2626',
    });
    return;
  }

  const { apiBase } = await settings();
  if (!apiBase) {
    await chrome.action.setBadgeText({ text: '' });
    return;
  }

  const feed = await fetchFeed(apiBase).catch(() => null);
  const count = feed?.arbs?.length ?? 0;
  await chrome.action.setBadgeText({ text: count ? String(count) : '' });
  await chrome.action.setBadgeBackgroundColor({ color: '#0ea5e9' });
}

// ---------------------------------------------------------------- job

let running = false;

/**
 * Jobs the panel asked to stop. `cancelJob` only mutates the stored copy, while `runJob` keeps its
 * own object, so the id is flagged here and checked by the loop and after it.
 */
const cancelledJobs = new Set();

async function startJob(input) {
  if (running) throw new Error('A job is already running. Cancel it first.');

  const current = await readJob();
  if (current?.status === 'running') throw new Error('A job is already running. Cancel it first.');

  const arb = input?.arb;
  if (!arb || !Array.isArray(arb.legs) || arb.legs.length === 0) {
    throw new Error('No arb legs received from the dashboard.');
  }

  const settingsNow = await settings();
  const legs = arb.legs
    // Each leg may only open an HTTPS page on its own bookmaker.
    .filter((leg) => SUPPORTED[leg?.bookmaker] && isBookmakerUrl(leg.bookmaker, leg.url))
    .map((leg, index) => ({
      id: `${index}-${SUPPORTED[leg.bookmaker]}`,
      bookmaker: leg.bookmaker,
      url: leg.url,
      outcome: leg.outcome,
      // `odds` is what allocateStakes() prices the split on; expectedOdds is the drift check.
      odds: Number(leg.odds) || 0,
      expectedOdds: Number(leg.odds) || 0,
      // The panel already decided the stakes; this is only overwritten when it sent none.
      stake: Number(leg.stake) || 0,
      status: 'pending',
      message: '',
      observedOdds: null,
      tabId: null,
      loaded: false,
      side: null,
      ignoreOdds: false,
    }));

  if (legs.length < 2) {
    throw new Error(
      `Only ${legs.length} leg(s) can be filled automatically — both books must be SportyBet or BetBoro with an HTTPS link on that bookmaker.`,
    );
  }

  const totalStake = Number(input.totalStake) || settingsNow.totalStake;
  const roundStep = Number(input.roundStep) || settingsNow.roundStep;

  // The panel sends the stakes it displays; honour them and only compute a split when absent.
  const provided = legs.map((leg) => Number(leg.stake) || 0);
  const priced = legs.map((leg) => ({
    odds: Number(leg.odds) || Number(leg.expectedOdds) || 0,
  }));
  const stakes = provided.every((value) => value > 0)
    ? provided
    : allocateStakes(priced, totalStake, roundStep);

  legs.forEach((leg, index) => {
    leg.stake = stakes[index];
  });

  console.log(
    '[autobet] stake split',
    JSON.stringify({
      source: provided.every((value) => value > 0) ? 'panel' : 'worker',
      totalStake,
      roundStep,
      legs: legs.map((leg, index) => ({
        book: leg.bookmaker,
        outcome: leg.outcome,
        odds: priced[index].odds,
        stake: stakes[index],
      })),
    }),
  );

  // A zero stake means the split never happened (missing/invalid odds). Never type 0 into a book.
  if (!stakes.every((value) => value > 0)) {
    const missing = legs.filter((leg, index) => !(priced[index].odds > 1)).map((leg) => leg.bookmaker);
    throw new Error(
      missing.length
        ? `No usable odds for ${missing.join(', ')} — refusing to fill with a fallback stake.`
        : 'The job has no usable stake — check the total stake and rounding in Settings.',
    );
  }

  const job = {
    id: String(Date.now()),
    status: 'running',
    arbKey: `${arb.home}|${arb.away}|${arb.market}`,
    home: arb.home,
    away: arb.away,
    market: arb.market,
    tournament: arb.tournament ?? '',
    kickoff: arb.kickoff ?? null,
    profitPct: arb.profitPct ?? null,
    totalStake,
    roundStep,
    startedAt: new Date().toISOString(),
    endedAt: null,
    windowId: null,
    layout: 'none',
    legs,
  };

  await saveJob(job);
  runJob(job).catch((error) => finish(job, 'failed', String(error?.message || error)));
  return job;
}

async function runJob(job) {
  running = true;
  const settingsNow = await settings();

  try {
    // Both tabs must exist and be loaded before they can be paired into a split view.
    await openAllTabs(job);
    if (job.status !== 'running') return;

    job.layout = await arrangeTabs(job);
    await saveJob(job);

    for (const leg of job.legs) {
      if (job.status !== 'running' || cancelledJobs.has(job.id)) break;
      if (leg.status === 'filled' || !leg.loaded) continue;

      leg.status = 'filling';
      leg.message = '';
      await saveJob(job);

      try {
        const result = await sendFill(leg.tabId, leg, job, settingsNow);
        leg.status = result?.status ?? 'failed';
        leg.message = result?.message ?? '';
        leg.observedOdds = Number.isFinite(result?.observedOdds) ? result.observedOdds : null;
      } catch (error) {
        leg.status = 'failed';
        leg.message = String(error?.message || error);
      }

      await saveJob(job);
    }

    if (cancelledJobs.has(job.id)) {
      job.status = 'cancelled';
      job.endedAt = job.endedAt ?? new Date().toISOString();
      await saveJob(job);
      return;
    }

    if (job.status === 'running') {
      const unfilled = job.legs.filter((leg) => leg.status !== 'filled');
      await finish(job, unfilled.length ? 'failed' : 'ready');
    }
  } finally {
    running = false;
  }
}

/** Opens every leg's tab in one window and waits for each to finish loading. */
async function openAllTabs(job) {
  for (const leg of job.legs) {
    if (leg.status === 'filled') continue;

    // A retry reuses the tab that is already open instead of navigating it again.
    if (leg.loaded && leg.tabId) {
      const live = await chrome.tabs.get(leg.tabId).catch(() => null);
      if (live) continue;
    }

    leg.status = 'opening';
    leg.message = '';
    await saveJob(job);

    try {
      const tab = await openTab(leg, job.windowId);
      leg.tabId = tab.id;
      job.windowId = tab.windowId ?? job.windowId;
      leg.status = 'loading';
      await saveJob(job);

      await waitForTab(tab.id, new URL(leg.url).host);
      leg.loaded = true;
    } catch (error) {
      leg.status = 'failed';
      leg.loaded = false;
      leg.message = String(error?.message || error);
      await saveJob(job);
    }
  }
}

/**
 * Pairs the two loaded tabs into a native Chrome split view.
 *
 * `chrome.tabs.createSplit` is feature-detected because the API is not in every Chrome build yet;
 * when it is missing (or rejects every call shape) the two tabs are moved into side-by-side
 * windows instead. A layout failure must never block filling, so every branch is best-effort.
 */
async function arrangeTabs(job) {
  const [left, right] = job.legs.filter((leg) => leg.loaded && leg.tabId);
  if (!left || !right) return 'none';

  left.side = 'left';
  right.side = 'right';

  // Re-running a job must not undo a split that is already in place.
  if (job.layout === 'split') {
    const live = await Promise.all(
      [left, right].map((leg) => chrome.tabs.get(leg.tabId).catch(() => null)),
    );
    if (live.every(Boolean)) return 'split';
  }

  if (typeof chrome.tabs.createSplit === 'function') {
    const attempts = [
      () => chrome.tabs.createSplit({ tabIds: [left.tabId, right.tabId] }),
      () => chrome.tabs.createSplit([left.tabId, right.tabId]),
    ];
    for (const attempt of attempts) {
      try {
        await attempt();
        await chrome.tabs.update(left.tabId, { active: true }).catch(() => {});
        return 'split';
      } catch {
        /* try the next call shape */
      }
    }
  }

  try {
    const base = job.windowId
      ? await chrome.windows.get(job.windowId).catch(() => null)
      : await chrome.windows.getLastFocused().catch(() => null);
    const width = Math.max(560, Math.round((base?.width ?? 1280) / 2));
    const height = base?.height ?? 800;
    const top = base?.top ?? 0;
    const leftX = base?.left ?? 0;

    await chrome.windows.create({
      tabId: left.tabId,
      left: leftX,
      top,
      width,
      height,
      focused: true,
      type: 'normal',
    });
    await chrome.windows.create({
      tabId: right.tabId,
      left: leftX + width,
      top,
      width,
      height,
      focused: false,
      type: 'normal',
    });
    return 'windows';
  } catch {
    return 'none';
  }
}

async function finish(job, status, message) {
  job.status = status;
  job.endedAt = new Date().toISOString();
  if (message) job.error = message;
  await saveJob(job);
  refreshBadge().catch(() => {});
}

/**
 * Reuses the tab this extension opened for that bookmaker, so reruns do not pile up tabs.
 * When a target window is known the tab is moved into it, which is what makes pairing possible.
 */
async function openTab(leg, windowId) {
  // Last line of defence for every path that opens a tab (start, retry, slip fill).
  if (!isBookmakerUrl(leg?.bookmaker, leg?.url)) {
    throw new Error(`Refusing to open a link that is not an HTTPS ${leg?.bookmaker ?? 'bookmaker'} page.`);
  }
  const host = new URL(leg.url).host;
  const stored = await chrome.storage.local.get(TABS_KEY);
  const tabs = { ...(stored?.[TABS_KEY] ?? {}) };
  const previous = tabs[host];

  if (previous) {
    const existing = await chrome.tabs.get(previous).catch(() => null);
    if (existing) {
      if (windowId && existing.windowId !== windowId) {
        await chrome.tabs.move(existing.id, { windowId, index: -1 }).catch(() => {});
      }
      await chrome.tabs.update(existing.id, { url: leg.url, active: true });
      return await chrome.tabs.get(existing.id);
    }
  }

  const created = await chrome.tabs.create({
    url: leg.url,
    active: true,
    ...(windowId ? { windowId } : {}),
  });
  tabs[host] = created.id;
  await chrome.storage.local.set({ [TABS_KEY]: tabs });
  return created;
}

async function waitForTab(tabId, host, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('The bookmaker tab was closed.');
    if (tab.status === 'complete' && tab.url) {
      try {
        if (new URL(tab.url).host.endsWith(host)) return tab;
      } catch {
        /* about:blank during the first hop */
      }
    }
    if (Date.now() > deadline) throw new Error('Timed out waiting for the bookmaker page to load.');
    await sleep(500);
  }
}

async function sendFill(tabId, leg, job, settingsNow) {
  // The stake the content script will type — logged so a settings/rounding mix-up is visible here.
  console.log(
    `[autobet] fill ${leg.bookmaker} "${leg.outcome}" stake=${leg.stake} expectedOdds=${leg.expectedOdds} market="${job.market}"`,
  );
  if (!(Number(leg.stake) > 0)) {
    throw new Error(`Leg ${leg.bookmaker} has no stake to type (${leg.stake}).`);
  }
  const message = {
    type: 'AUTOBET_FILL',
    leg: {
      bookmaker: leg.bookmaker,
      url: leg.url,
      outcome: leg.outcome,
      expectedOdds: leg.expectedOdds,
      stake: leg.stake,
    },
    arb: { home: job.home, away: job.away, market: job.market, kickoff: job.kickoff },
    tolerancePct: settingsNow.oddsTolerancePct,
    ignoreOdds: Boolean(leg.ignoreOdds),
  };

  let lastError = null;

  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await chrome.tabs.sendMessage(tabId, message);
      if (response) return response;
    } catch (error) {
      lastError = error;
    }

    // The SPA may still be mounting; inject once and keep retrying.
    if (attempt === 5) {
      await inject(tabId, leg.bookmaker).catch(() => {});
    }
    await sleep(750);
  }

  throw lastError ?? new Error('The page never accepted the fill command.');
}

// ---------------------------------------------------- slip job (Bet Builder -> one book)

/**
 * Fills a whole betslip on a single bookmaker.
 *
 * BetBoro exposes no booking/share API, so the only way to load a slip is to open each fixture and
 * click the outcome. The first leg clears the slip (the same `clearBetslip` guard Autobet uses),
 * later legs append, and no stake is typed — the user reviews the slip before staking.
 */
async function sendSlipFill(tabId, leg, { clearSlip }) {
  const message = {
    type: 'AUTOBET_FILL',
    leg: {
      bookmaker: leg.bookmaker,
      url: leg.url,
      outcome: leg.outcome,
      expectedOdds: 0,
      stake: 0,
    },
    arb: { home: leg.home ?? '', away: leg.away ?? '', market: leg.market ?? '' },
    // The slip carries no price from the screenshots; the live tile price is reported instead.
    ignoreOdds: true,
    clearSlip: Boolean(clearSlip),
  };

  let lastError = null;

  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await chrome.tabs.sendMessage(tabId, message);
      if (response) return response;
    } catch (error) {
      lastError = error;
    }

    if (attempt === 5) await inject(tabId, leg.bookmaker).catch(() => {});
    await sleep(750);
  }

  throw lastError ?? new Error('The page never accepted the fill command.');
}

async function fillSlip(input) {
  const legs = Array.isArray(input?.legs) ? input.legs : [];
  if (!legs.length) throw new Error('The slip has no selections to add.');
  if (legs.length > 20) throw new Error('A slip can hold at most 20 selections.');

  const results = [];

  for (const [index, leg] of legs.entries()) {
    const bookmaker = leg?.bookmaker || 'BetBoro';
    const label = leg?.label || `${leg?.market ?? ''} / ${leg?.outcome ?? ''}`.trim();

    if (!SUPPORTED[bookmaker]) {
      results.push({ label, status: 'failed', message: `${bookmaker} is not supported.` });
      continue;
    }
    if (!isBookmakerUrl(bookmaker, leg?.url)) {
      results.push({
        label,
        status: 'failed',
        message: `No HTTPS ${bookmaker} fixture link for this selection.`,
      });
      continue;
    }

    try {
      const tab = await openTab({ bookmaker, url: leg.url });
      await waitForTab(tab.id, new URL(leg.url).host);
      const response = await sendSlipFill(tab.id, { ...leg, bookmaker }, { clearSlip: index === 0 });
      results.push({
        label,
        status: response?.status ?? 'failed',
        message: response?.message ?? '',
        observedOdds: Number.isFinite(response?.observedOdds) ? response.observedOdds : null,
      });
    } catch (error) {
      results.push({ label, status: 'failed', message: String(error?.message || error) });
    }
  }

  const filled = results.filter((entry) => entry.status === 'filled').length;
  console.log(`[autobet] slip fill ${filled}/${results.length} on ${results.length ? 'book' : '-'}`);
  return { ok: filled > 0, filled, total: results.length, results };
}

async function inject(tabId, bookmaker) {
  const file = SUPPORTED[bookmaker];
  if (!file) return;
  // The market dictionary is a classic script too, and must land before the handler that reads it.
  const DICTIONARY = { SportyBet: 'shared/markets.js', BetBoro: 'shared/betboro-markets.js' };
  const files = [DICTIONARY[bookmaker], 'content/common.js', `content/${file}.js`].filter(Boolean);
  await chrome.scripting.executeScript({
    target: { tabId },
    files,
  });
}

async function retryFailed(input) {
  const job = await readJob();
  if (!job) throw new Error('No job to retry.');
  if (job.status === 'running') throw new Error('The job is still running.');

  const settingsNow = await settings();
  if (Number(input?.totalStake)) job.totalStake = Number(input.totalStake);

  const pending = job.legs.filter((leg) => leg.status !== 'filled');
  if (!pending.length) throw new Error('Every leg is already filled.');
  const offDomain = pending.filter((leg) => !isBookmakerUrl(leg.bookmaker, leg.url));
  if (offDomain.length) {
    throw new Error(
      `Cannot retry: ${offDomain.map((leg) => leg.bookmaker).join(', ')} has no HTTPS link on its own bookmaker.`,
    );
  }

  // Retry keeps the stakes the job already carries; only a missing one is recomputed.
  const provided = job.legs.map((leg) => Number(leg.stake) || 0);
  const stakes = provided.every((value) => value > 0)
    ? provided
    : allocateStakes(
        job.legs.map((leg) => ({ odds: Number(leg.odds) || Number(leg.expectedOdds) || 0 })),
        job.totalStake,
        job.roundStep ?? settingsNow.roundStep,
      );
  job.legs.forEach((leg, index) => {
    leg.stake = stakes[index];
  });
  console.log(
    '[autobet] retry stake split',
    JSON.stringify(job.legs.map((leg, index) => ({ book: leg.bookmaker, odds: leg.odds, stake: stakes[index] }))),
  );

  if (!stakes.every((value) => value > 0)) {
    throw new Error('No usable odds for one of the legs — cannot retry with a fallback stake.');
  }

  pending.forEach((leg) => {
    leg.status = 'pending';
    leg.message = '';
    leg.ignoreOdds = true;
  });

  job.status = 'running';
  job.endedAt = null;
  delete job.error;
  await saveJob(job);
  runJob(job).catch((error) => finish(job, 'failed', String(error?.message || error)));
  return job;
}

async function cancelJob() {
  const job = await readJob();
  if (!job) return null;
  // runJob holds its own copy, so flag the id as well or the loop keeps going.
  cancelledJobs.add(job.id);
  job.status = 'cancelled';
  job.endedAt = new Date().toISOString();
  await saveJob(job);
  return job;
}

/** Removes a finished job so the panel starts clean. A running job must be cancelled first. */
async function clearJob() {
  const job = await readJob();
  if (job?.status === 'running') throw new Error('The job is still running. Cancel it first.');
  if (job) cancelledJobs.delete(job.id);
  await chrome.storage.session.remove(JOB_KEY);
  return null;
}

// ---------------------------------------------------------------- messages

/**
 * Only this extension's own pages (the side panel) may drive the worker. Content scripts, web
 * pages and other extensions are refused before any handler runs.
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isTrustedSender(sender, chrome.runtime.id)) {
    console.warn(
      `[autobet] rejected ${String(message?.type ?? '(no type)')} from untrusted sender`,
      sender?.tab ? `tab ${sender.tab.id}` : sender?.id ?? '(unknown)',
    );
    sendResponse({ ok: false, error: 'Untrusted sender' });
    return false;
  }
  handle(message)
    .then((result) => sendResponse(result))
    .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
  return true;
});

async function handle(message) {
  switch (message?.type) {
    case 'AUTOBET_PING':
      return { ok: true, version: chrome.runtime.getManifest().version };
    case 'AUTOBET_START':
      return { ok: true, job: await startJob(message) };
    case 'AUTOBET_SLIP':
      return await fillSlip(message);
    case 'AUTOBET_GET':
      return { ok: true, job: await readJob() };
    case 'AUTOBET_REFRESH': {
      // Fetch from the worker so the panel does not depend on its own host permission for a
      // custom dashboard domain, and so a sleeping panel still gets fresh arbs.
      const { apiBase } = await settings();
      if (!apiBase) throw new Error('No dashboard URL configured.');
      return { ok: true, feed: await fetchFeed(apiBase) };
    }
    case 'AUTOBET_CANCEL':
      return { ok: true, job: await cancelJob() };
    case 'AUTOBET_CLEAR':
      return { ok: true, job: await clearJob() };
    case 'AUTOBET_RETRY':
      return { ok: true, job: await retryFailed(message) };
    case 'AUTOBET_OUTCOME':
      return { ok: true, job: await readJob() };
    case 'AUTOBET_FOCUS': {
      const job = await readJob();
      const leg = job?.legs?.find((entry) => entry.id === message.legId);
      if (leg?.tabId) await chrome.tabs.update(leg.tabId, { active: true }).catch(() => {});
      return { ok: true };
    }
    default:
      return { ok: false, error: `Unknown message type: ${message?.type ?? '(none)'}` };
  }
}

// The panel asks for the job on open; a stale "running" record means the worker died mid-job.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'autobet-panel' || !isTrustedSender(port.sender, chrome.runtime.id)) {
    port.disconnect();
    return;
  }
  readJob()
    .then(async (job) => {
      if (job?.status === 'running' && !running) {
        job.status = 'interrupted';
        job.message = 'The extension worker stopped mid-job. Retry the remaining legs.';
        job.endedAt = new Date().toISOString();
        await saveJob(job);
      }
      port.postMessage({ type: 'AUTOBET_JOB', job });
    })
    .catch(() => {});
});
