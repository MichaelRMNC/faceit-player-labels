// Background service worker. Proxies Faceit API calls so content scripts
// don't have to worry about CORS edge cases, and gives us a single place
// to add caching/rate-limiting later.

const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

async function getCached(key) {
  const obj = await chrome.storage.local.get(key);
  const entry = obj[key];
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL_MS) return null;
  return entry.data;
}

async function setCached(key, data) {
  await chrome.storage.local.set({ [key]: { ts: Date.now(), data } });
}

async function fetchJson(url) {
  const res = await fetch(url, { credentials: "omit" });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

async function getMatch(matchId) {
  const key = `match:${matchId}`;
  const cached = await getCached(key);
  if (cached) return cached;
  const data = await fetchJson(`https://api.faceit.com/match/v2/match/${matchId}`);
  await setCached(key, data);
  return data;
}

async function getPlayerRecent(playerId, game = "cs2", size = 30) {
  const key = `recent:${game}:${playerId}:${size}`;
  const cached = await getCached(key);
  if (cached) return cached;
  const data = await fetchJson(
    `https://api.faceit.com/stats/v1/stats/time/users/${playerId}/games/${game}?size=${size}`
  );
  await setCached(key, data);
  return data;
}

async function getPlayerLifetime(playerId, game = "cs2") {
  const key = `lifetime:${game}:${playerId}`;
  const cached = await getCached(key);
  if (cached) return cached;
  const data = await fetchJson(
    `https://api.faceit.com/stats/v1/stats/users/${playerId}/games/${game}`
  );
  await setCached(key, data);
  return data;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === "getMatch") {
        sendResponse({ ok: true, data: await getMatch(msg.matchId) });
      } else if (msg.type === "getPlayerRecent") {
        sendResponse({
          ok: true,
          data: await getPlayerRecent(msg.playerId, msg.game, msg.size)
        });
      } else if (msg.type === "getPlayerLifetime") {
        sendResponse({
          ok: true,
          data: await getPlayerLifetime(msg.playerId, msg.game)
        });
      } else {
        sendResponse({ ok: false, error: "unknown message type" });
      }
    } catch (err) {
      sendResponse({ ok: false, error: String(err) });
    }
  })();
  return true; // keep channel open for async response
});
