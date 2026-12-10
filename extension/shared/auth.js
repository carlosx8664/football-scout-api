/**
 * Cloudflare Access service-token headers for requests to the dashboard.
 *
 * The client id and secret live only in chrome.storage.local (entered in the side panel's
 * settings). They are kept apart from DEFAULT_SETTINGS so they never travel inside job objects or
 * runtime messages, and they are attached only to requests whose origin is exactly the configured
 * dashboard — never to bookmaker pages or the arbitrary image URLs the Bet Builder fetches.
 */

export const ACCESS_ID_KEY = 'accessClientId';
export const ACCESS_SECRET_KEY = 'accessClientSecret';

function originOf(value) {
  try {
    return new URL(String(value)).origin;
  } catch {
    return null;
  }
}

/** Headers for `url`, or an empty object when it is not the dashboard or no token is saved. */
export async function accessHeaders(apiBase, url) {
  const dashboard = originOf(apiBase);
  if (!dashboard || originOf(url) !== dashboard) return {};

  const stored = await chrome.storage.local.get({ [ACCESS_ID_KEY]: '', [ACCESS_SECRET_KEY]: '' });
  const id = String(stored[ACCESS_ID_KEY] ?? '').trim();
  const secret = String(stored[ACCESS_SECRET_KEY] ?? '').trim();
  if (!id || !secret) return {};

  return { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret };
}

/** `fetch` to the dashboard with the service-token headers merged into `init.headers`. */
export async function dashboardFetch(apiBase, url, init = {}) {
  const auth = await accessHeaders(apiBase, url);
  return fetch(url, { ...init, headers: { ...(init.headers ?? {}), ...auth } });
}
