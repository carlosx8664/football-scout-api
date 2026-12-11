/**
 * Trust checks shared by the service worker and the side panel.
 *
 * Pure functions with no `chrome.*` dependency, so the Node tests import them directly.
 */

/** The production Oddtor dashboard. Other dashboard URLs need a per-origin grant in Settings. */
export const DASHBOARD_ORIGIN = 'https://football-scout-api.pages.dev';

/** Registrable domain per bookmaker. A leg may only open its own bookmaker over HTTPS. */
export const BOOKMAKER_DOMAINS = Object.freeze({
  SportyBet: 'sportybet.com',
  BetBoro: 'betboro.com.gh',
});

/**
 * True only for this extension's own pages and service worker.
 *
 * Content scripts (and so any web page that could drive one) always carry `sender.tab`; other
 * extensions carry a different `sender.id`. Both are rejected, as is a sender whose URL is not
 * inside this extension.
 */
export function isTrustedSender(sender, extensionId) {
  if (!sender || typeof extensionId !== 'string' || !extensionId) return false;
  if (sender.id !== extensionId) return false;
  if (sender.tab) return false;

  const origin = `chrome-extension://${extensionId}`;
  if (typeof sender.url !== 'string' || !sender.url.startsWith(`${origin}/`)) return false;
  if (sender.origin !== undefined && sender.origin !== origin) return false;
  return true;
}

/**
 * True when `url` is an HTTPS page on the leg's own bookmaker (the domain itself or a subdomain).
 * Credentials, explicit ports and look-alike hosts such as `sportybet.com.evil.example` fail.
 */
export function isBookmakerUrl(bookmaker, url) {
  const domain = Object.hasOwn(BOOKMAKER_DOMAINS, String(bookmaker)) ? BOOKMAKER_DOMAINS[bookmaker] : null;
  if (!domain) return false;

  let parsed;
  try {
    parsed = new URL(String(url ?? ''));
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password || parsed.port) return false;

  const host = parsed.hostname.toLowerCase();
  return host === domain || host.endsWith(`.${domain}`);
}
