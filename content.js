// Content script. Loads the match, fetches each player's last 30 matches,
// computes aggregates, and injects label badges next to nicknames in the
// match room DOM.

const log = (...args) => console.log("[faceit-labels]", ...args);

// ---------- helpers ----------

const num = (v) => (v == null ? 0 : Number(v) || 0);

function parseMatchIdFromUrl() {
  const m = location.pathname.match(/\/cs2\/room\/([^/]+)/);
  return m ? m[1] : null;
}

function send(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (res) => {
      if (chrome.runtime.lastError) return reject(chrome.runtime.lastError);
      if (!res?.ok) return reject(new Error(res?.error || "unknown error"));
      resolve(res.data);
    });
  });
}

function extractPlayers(match) {
  const teams = match?.payload?.teams || {};
  const players = [];
  for (const [factionKey, team] of Object.entries(teams)) {
    for (const p of team.roster || []) {
      players.push({
        id: p.id || p.guid,
        nickname: p.nickname,
        faction: factionKey
      });
    }
  }
  return players;
}

// ---------- stats ----------

// Tunable thresholds — keep all magic numbers in one place.
const T = {
  minSample: 10,           // skip archetype labels below this many matches
  kpr:       { high: 0.78, mid: 0.68, low: 0.58 },
  apr:       { high: 0.13, low: 0.08 },
  survival:  { high: 0.42, low: 0.32 },
  assistRatio:{ high: 0.40 },           // assists / kills
  mvpPerWin: { high: 0.28 },
  carryKd:   1.10,                      // K/D in losses to count as carrying
  padderDelta: 0.55,                    // kd(wins) - kd(losses)
  streak:    4,
  eloDelta:  100,
  smurf:     { maxMatches: 100, minElo: 1900 },
  bot:       { avgKills: 12, kd: 0.75, kpr: 0.55 },
  awper:     { ratio: 0.20 },          // sniper kills / total kills (lifetime)
  entry:     { attempts: 0.22, success: 0.54 }, // lifetime entry stats (k19, k18)
  maxArchetypes: 2,
};

function aggregate(recent) {
  const n = recent.length;
  if (!n) return null;

  let kills = 0, deaths = 0, assists = 0, rounds = 0;
  let wins = 0, mvps = 0, hsKills = 0;
  let killsW = 0, deathsW = 0, killsL = 0, deathsL = 0;
  let eloDelta = 0;

  for (const m of recent) {
    const k = num(m.i6);
    const d = num(m.i8);
    const a = num(m.i7);
    const r = num(m.i12);
    const win = num(m.i10) === 1;

    kills += k;
    deaths += d;
    assists += a;
    rounds += r;
    mvps += num(m.i9);
    hsKills += num(m.i13);
    eloDelta += num(m.elo_delta);

    if (win) {
      wins += 1;
      killsW += k;
      deathsW += d;
    } else {
      killsL += k;
      deathsL += d;
    }
  }

  const losses = n - wins;
  const safeDiv = (a, b) => (b === 0 ? a : a / b);

  const kd = safeDiv(kills, deaths);
  const kdWins = wins ? safeDiv(killsW, deathsW) : null;
  const kdLosses = losses ? safeDiv(killsL, deathsL) : null;
  const kpr = safeDiv(kills, rounds);
  const apr = safeDiv(assists, rounds);
  const survival = rounds === 0 ? 0 : (rounds - deaths) / rounds;
  const assistRatio = safeDiv(assists, kills);
  const mvpPerWin = wins === 0 ? 0 : mvps / wins;
  const winRate = (wins / n) * 100;

  // Recent streak from most recent match.
  let streak = 0;
  const firstResult = num(recent[0].i10);
  for (const m of recent) {
    if (num(m.i10) === firstResult) streak += 1;
    else break;
  }
  const streakType = firstResult === 1 ? "W" : "L";

  // Most recent match's elo is the player's current elo.
  const currentElo = num(recent[0].elo);
  const avgKills = kills / n;
  const hsPct = kills === 0 ? 0 : (hsKills / kills) * 100;

  return {
    n, kd, kdWins, kdLosses, kpr, apr, survival,
    assistRatio, mvpPerWin, winRate, eloDelta,
    streak, streakType, currentElo, avgKills, hsPct,
  };
}

// Return up to T.maxArchetypes archetypes, ordered by specificity.
function archetypesFor(a) {
  if (a.n < T.minSample) return [];
  const out = [];
  const add = (text, tone, tip) => out.push({ text, tone, tip });

  // STAT PADDER
  if (
    a.kdWins != null && a.kdLosses != null &&
    (a.kdWins - a.kdLosses) >= T.padderDelta &&
    a.kdWins >= 1.2 && a.kdLosses < 0.95
  ) add("STAT PADDER", "bad",
      `Big K/D in wins (${a.kdWins.toFixed(2)}) but craters in losses (${a.kdLosses.toFixed(2)}). Fair-weather player.`);

  // AWP MAIN — uses lifetime sniper ratio (m24/m21) since per-match API lacks this stat.
  if (a.lifetimeSniperRatio >= T.awper.ratio)
    add("AWP MAIN", "info",
      `${Math.round(a.lifetimeSniperRatio * 100)}% of lifetime kills are with the sniper.`);

  // ENTRY — uses lifetime entry stats (k18, k19) since per-match API lacks these.
  if (a.lifetimeEntryAttempts >= T.entry.attempts && a.lifetimeEntrySuccess >= T.entry.success)
    add("ENTRY", "info",
      `${Math.round(a.lifetimeEntryAttempts * 100)}% entry attempts, ${Math.round(a.lifetimeEntrySuccess * 100)}% success rate.`);

  // CARRY
  if (a.kdLosses != null && a.kdLosses >= T.carryKd && a.kd >= 1.20)
    add("CARRY", "good",
      `Keeps fragging even when the team loses. Overall K/D ${a.kd.toFixed(2)}, K/D in losses ${a.kdLosses.toFixed(2)}.`);

  // PASSENGER
  if (
    a.kpr < T.kpr.low && a.apr < T.apr.low &&
    a.survival < T.survival.low && a.winRate < 45
  ) add("PASSENGER", "bad",
      `Low frags (${a.kpr.toFixed(2)} K/R), low assists, low survival, ${a.winRate.toFixed(0)}% win rate.`);

  // FRAGGER
  if (a.kpr >= T.kpr.high && a.kd >= 1.20 && a.assistRatio < 0.30)
    add("FRAGGER", "good",
      `Pure fragger. K/D ${a.kd.toFixed(2)}, ${a.kpr.toFixed(2)} K/R, kills are mostly his own.`);

  // SUPPORT
  if (
    a.assistRatio >= T.assistRatio.high && a.survival >= T.survival.high &&
    a.kpr >= T.kpr.low && a.kpr < T.kpr.high
  ) add("SUPPORT", "good",
      `Feeds teammates: ${a.assistRatio.toFixed(2)} assists per kill, ${(a.survival * 100).toFixed(0)}% survival.`);

  // CLOSER
  if (a.mvpPerWin >= T.mvpPerWin.high && a.kpr >= T.kpr.high)
    add("CLOSER", "good",
      `Closes rounds: ${a.mvpPerWin.toFixed(2)} MVPs per win, ${a.kpr.toFixed(2)} K/R.`);

  return out.slice(0, T.maxArchetypes);
}

const TOOLTIPS = {
  "FRAGGER":     "High kills/round and K/D, kills are mostly his own.",
  "SUPPORT":     "High assist ratio, stays alive, mid fragging — enables teammates.",
  "CLOSER":      "Closes rounds: high MVPs per win and high kill rate.",
  "CARRY":       "Performs even when the team loses (high K/D in losses).",
  "AWP MAIN":    "At least 20% of lifetime kills are with the sniper.",
  "ENTRY":       "High entry attempt rate (≥22%) with strong success rate (≥54%). Seeks and wins opening duels.",
  "STAT PADDER": "Big K/D in wins, awful in losses — fair-weather player.",
  "PASSENGER":   "Low frags, assists and survival in a losing stretch.",
  "SMURF?":      "Account has ≤100 lifetime matches but is already at ≥1900 elo.",
  "BOT":         "Terrible across the board: very low kills, K/D and kills/round.",
  "CRACKED":     "Strong fragger over the last 30 matches (K/D ≥ 1.30). No specific role pattern stood out.",
  "SOLID":       "Above-average fragger over the last 30 matches (K/D ≥ 1.10). No specific role pattern stood out.",
  "AVERAGE":     "Mid-tier performance over the last 30 matches (K/D between 0.90 and 1.10). Pulls his weight without standing out.",
  "WEAK":        "Below-average performance over the last 30 matches (K/D < 0.90). Likely to underperform the lobby.",
};

function tooltipFor(text) {
  // Strip any trailing number/percentage so dynamic labels still match.
  const key = text.replace(/\s+[\d.%/A-Z\- ]+$/, "").trim();
  if (TOOLTIPS[key]) return TOOLTIPS[key];
  if (TOOLTIPS[text]) return TOOLTIPS[text];
  if (/^\d+W$/.test(text)) return "Current win streak.";
  if (/^\d+L$/.test(text)) return "Current loss streak.";
  if (/ELO$/.test(text))   return "Net elo change over the last 30 matches.";
  return "";
}

function labelsFor(agg, lifetime) {
  if (!agg) return [];
  const out = [];

  // SMURF — low total matches but already at high elo.
  const totalMatches = num(lifetime?.lifetime?.m1);
  if (
    totalMatches > 0 &&
    totalMatches <= T.smurf.maxMatches &&
    agg.currentElo >= T.smurf.minElo
  ) {
    out.push({
      text: "SMURF?",
      tone: "bad",
      tip: `Only ${totalMatches} lifetime matches but already at ${agg.currentElo} elo.`,
    });
  }

  // HS MACHINE — standalone, doesn't count toward archetype cap.
  if (agg.n >= T.minSample && agg.hsPct >= 60 && agg.kd >= 0.90) {
    out.push({
      text: "HS MACHINE",
      tone: "good",
      tip: `${agg.hsPct.toFixed(0)}% of kills are headshots (K/D ${agg.kd.toFixed(2)}).`,
    });
  }

  // BOT — terrible across the board. Severe label, supersedes archetypes.
  const isBot =
    agg.n >= T.minSample &&
    agg.avgKills < T.bot.avgKills &&
    agg.kd < T.bot.kd &&
    agg.kpr < T.bot.kpr;
  if (isBot) {
    out.push({
      text: "BOT",
      tone: "bad",
      tip: `Awful across the board: ${agg.avgKills.toFixed(1)} avg kills, ${agg.kd.toFixed(2)} K/D, ${agg.kpr.toFixed(2)} K/R.`,
    });
  } else {
    const archs = archetypesFor(agg);
    if (archs.length) {
      for (const arch of archs) out.push(arch);
    } else {
      const kd = agg.kd.toFixed(2);
      const baseTip = `${agg.n} recent matches, K/D ${kd}, ${agg.kpr.toFixed(2)} K/R, ${agg.winRate.toFixed(0)}% win rate.`;
      if (agg.kd >= 1.30)
        out.push({ text: "CRACKED", tone: "good", tip: `Strong fragger. ${baseTip}` });
      else if (agg.kd >= 1.10)
        out.push({ text: "SOLID", tone: "good", tip: `Above average. ${baseTip}` });
      else if (agg.kd >= 0.90)
        out.push({ text: "AVERAGE", tone: "neutral", tip: `Mid-tier. ${baseTip}` });
      else
        out.push({ text: "WEAK", tone: "bad", tip: `Below average. ${baseTip}` });
    }
  }

  // Form labels — kept from before, applied independently.
  if (agg.streakType === "W" && agg.streak >= T.streak)
    out.push({ text: `${agg.streak}W`, tone: "good", tip: `${agg.streak}-match win streak.` });
  if (agg.streakType === "L" && agg.streak >= T.streak)
    out.push({ text: `${agg.streak}L`, tone: "bad", tip: `${agg.streak}-match loss streak.` });
  if (agg.eloDelta >= T.eloDelta)
    out.push({ text: `+${agg.eloDelta} ELO`, tone: "good", tip: `Net +${agg.eloDelta} elo over the last ${agg.n} matches.` });
  if (agg.eloDelta <= -T.eloDelta)
    out.push({ text: `${agg.eloDelta} ELO`, tone: "bad", tip: `Net ${agg.eloDelta} elo over the last ${agg.n} matches.` });

  return out;
}

// ---------- DOM injection ----------

// Map of nickname -> labels we want to render.
const labelsByNickname = new Map();

function renderBadges(labels) {
  const wrap = document.createElement("span");
  wrap.className = "fpl-badges";
  for (const l of labels) {
    const b = document.createElement("span");
    b.className = "fpl-badge";
    b.dataset.tone = l.tone;
    b.textContent = l.text;
    const tip = l.tip || tooltipFor(l.text);
    if (tip) b.title = tip;
    wrap.appendChild(b);
  }
  return wrap;
}

function injectBadges() {
  if (labelsByNickname.size === 0) return;
  let injected = 0;
  // Faceit uses CSS-modules: class names look like
  // `styles__NicknameContainer-sc-3a6c9dc6-4 bdQpTr`. Match by prefix.
  const containers = document.querySelectorAll('[class*="NicknameContainer"]');
  for (const el of containers) {
    const parent = el.parentElement;
    if (!parent) continue;
    if (parent.querySelector(":scope > .fpl-badges")) continue;
    const nick = el.textContent?.trim();
    if (!nick) continue;
    const labels = labelsByNickname.get(nick);
    if (!labels || !labels.length) continue;
    parent.insertBefore(renderBadges(labels), el.nextSibling);
    injected += 1;
  }
  if (injected) log("injected badges:", injected);
}

// ---------- main ----------

async function run() {
  const matchId = parseMatchIdFromUrl();
  if (!matchId) return;
  log("match id:", matchId);

  let match;
  try {
    match = await send({ type: "getMatch", matchId });
  } catch (err) {
    log("failed to load match:", err);
    return;
  }

  const players = extractPlayers(match);
  log(`found ${players.length} players`);

  await Promise.all(
    players.map(async (p) => {
      try {
        const [recent, lifetime] = await Promise.all([
          send({ type: "getPlayerRecent", playerId: p.id, game: "cs2", size: 30 }),
          send({ type: "getPlayerLifetime", playerId: p.id, game: "cs2" }).catch(() => null),
        ]);
        const agg = aggregate(recent || []);
        // Compute lifetime stats not available in per-match API.
        const ltKills = num(lifetime?.lifetime?.m21);
        const ltSniper = num(lifetime?.lifetime?.m24);
        if (agg) {
          agg.lifetimeSniperRatio = ltKills > 0 ? ltSniper / ltKills : 0;
          agg.lifetimeEntryAttempts = num(lifetime?.lifetime?.k19);  // entry attempts %
          agg.lifetimeEntrySuccess = num(lifetime?.lifetime?.k18);   // entry success %
        }
        const labels = labelsFor(agg, lifetime);
        labelsByNickname.set(p.nickname, labels);
        log(p.nickname, agg, labels);
      } catch (err) {
        log("stats failed for", p.nickname, err);
      }
    })
  );

  injectBadges();
}

// Re-run on SPA navigations and re-inject when the DOM changes (React renders).
let lastUrl = location.href;
const observer = new MutationObserver(() => {
  if (location.href !== lastUrl) {
    lastUrl = location.href;
    labelsByNickname.clear();
    run();
  } else {
    injectBadges();
  }
});
observer.observe(document.body, { childList: true, subtree: true });

run();
