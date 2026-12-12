// The tracked match feed: KV `feed-matches` (next hours, freshest prices) merged over
// `feed-matches-horizon` (the days ahead), falling back to the static /matches.json.
// Shared by SmartACCA and the fan bet.

const KV_BINDING = "FOOTBALL_DATA";
const MATCHES_KEY = "feed-matches";
const HORIZON_KEY = "feed-matches-horizon";

async function kvMatches(kv, key) {
  try {
    const raw = await kv.get(key);
    const feed = raw ? JSON.parse(raw) : null;
    return Array.isArray(feed?.matches) ? feed.matches : [];
  } catch {
    return [];
  }
}

export async function loadFeedFixtures({ request, env }) {
  const kv = env?.[KV_BINDING];
  if (kv) {
    const [hot, horizon] = await Promise.all([
      kvMatches(kv, MATCHES_KEY),
      kvMatches(kv, HORIZON_KEY),
    ]);
    const byId = new Map();
    for (const match of horizon) byId.set(String(match?.fixture?.id ?? `${match?.teams?.home?.name}|${match?.teams?.away?.name}`), match);
    for (const match of hot) byId.set(String(match?.fixture?.id ?? `${match?.teams?.home?.name}|${match?.teams?.away?.name}`), match);
    if (byId.size) return [...byId.values()];
  }

  const response = await fetch(new URL("/matches.json", request.url), {
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Match feed unavailable (HTTP ${response.status}).`);

  const feed = await response.json().catch(() => null);
  if (!Array.isArray(feed?.matches)) throw new Error("Match feed is malformed.");
  return feed.matches;
}
