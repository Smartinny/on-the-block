// On The Block — pure engine. No network, no DOM. Unit-tested in Node.
// Values: dynasty `value` (FantasyCalc blended with DynastyProcess) drives fairness;
// `redraft` (win-now) drives lineup strength and buyer need.

export const AGE_CLIFF = { QB: 32, RB: 26, WR: 29, TE: 30 };
export const YOUNG = { QB: 26, RB: 24, WR: 25, TE: 26 };
const ELIGIBLE = {
  QB: ["QB"], RB: ["RB"], WR: ["WR"], TE: ["TE"],
  FLEX: ["RB", "WR", "TE"], WRRB_FLEX: ["RB", "WR"], REC_FLEX: ["WR", "TE"],
  SUPER_FLEX: ["QB", "RB", "WR", "TE"],
};
const ROUND_LABEL = { 1: "1st", 2: "2nd", 3: "3rd", 4: "4th", 5: "5th" };
// Pick value by projected finish of the ORIGINAL owner: [early, mid, late].
const BAND = { 1: [1.45, 1, 0.8], 2: [1.2, 1, 0.88], 3: [1.08, 1, 0.94] };
const BAND_CONF = [0.8, 0.5, 0.3]; // years out 1, 2, 3+ (0 = current-year draft)
const PICK_FALLBACK = { 1: 3200, 2: 1400, 3: 550, 4: 200, 5: 100 };
const POWER = 1.3; // consolidation: one star beats the same total spread thin

export const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
export const normName = (s) =>
  String(s ?? "").toLowerCase().replace(/\b(jr|sr|ii|iii|iv|v)\b\.?/g, "").replace(/[^a-z0-9]/g, "");

// ---------- league settings ----------
export function settingsFromLeague(league) {
  const rp = league.roster_positions ?? [];
  const slots = rp.filter((s) => ELIGIBLE[s]);
  const qbSlots = rp.filter((s) => s === "QB").length;
  const sf = rp.includes("SUPER_FLEX");
  const sc = league.scoring_settings ?? {};
  const st = league.settings ?? {};
  return {
    numQbs: sf || qbSlots >= 2 ? 2 : 1,
    numTeams: league.total_rosters ?? 12,
    ppr: sc.rec ?? 1,
    tep: sc.bonus_rec_te ?? 0,
    slots,
    rosterSize: rp.filter((s) => s !== "IR" && s !== "TAXI").length,
    draftRounds: st.draft_rounds ?? 4,
    season: Number(league.season),
    status: league.status,
    isDynasty: st.type === 2,
    bestBall: st.best_ball === 1,
  };
}

export function variantKey(s) {
  const teams = [10, 12, 14].reduce((a, b) => (Math.abs(b - s.numTeams) < Math.abs(a - s.numTeams) ? b : a));
  return `fc-${s.numQbs}qb-${teams}`;
}

// ---------- values ----------
// How much of a player's weekly scoring you can count on, by Sleeper injury status.
export const AVAIL = { Questionable: 0.9, Doubtful: 0.5, Out: 0.6, Sus: 0.5, COV: 0.7, IR: 0.1, PUP: 0.1, NA: 0.6, DNR: 0.2 };
export function availability(inj) {
  if (!inj) return { f: 1, label: null };
  if (inj.r && /reserve|pup|ir/i.test(inj.r)) return { f: 0.1, label: `IR${inj.b ? " · " + inj.b : ""}` };
  if (inj.s && AVAIL[inj.s] != null) return { f: AVAIL[inj.s], label: `${inj.s}${inj.b ? " · " + inj.b : ""}` };
  if (!inj.t) return { f: 0.2, label: "Free agent" };
  return { f: 1, label: null };
}

export function buildValueIndex(fc, dp, settings, extras = {}) {
  const usage = extras.usage?.p ?? {}, injuries = extras.injuries ?? {};
  const dpMap = new Map();
  for (const r of dp?.players ?? []) {
    const v = settings.numQbs === 2 ? r.v2 : r.v1;
    if (v != null) dpMap.set(`${normName(r.name)}|${r.pos}`, v);
  }
  const tepMult = 1 + 0.2 * Math.min(settings.tep, 1);
  const players = new Map();
  for (const p of fc.players) {
    const d = dpMap.get(`${normName(p.name)}|${p.pos}`);
    let value = d != null ? 0.65 * p.v + 0.35 * d : p.v;
    // Win-now = points per game you can count on: recent form + season average, discounted for injury.
    const u = usage[p.id];
    const ppg = u && u.g >= 2 ? (u.rp != null && u.sp != null ? 0.6 * u.rp + 0.4 * u.sp : u.sp ?? u.rp) : (p.rv > 0 ? p.rv : p.v * 0.5) / 420;
    const av = availability(injuries[p.id]);
    let redraft = ppg * av.f;
    if (p.pos === "TE" && settings.tep > 0) { value *= tepMult; redraft *= tepMult; }
    players.set(p.id, {
      id: p.id, name: p.name, pos: p.pos, team: injuries[p.id]?.t ?? p.team, age: p.age != null ? Math.floor(p.age) : null,
      value: Math.round(value), redraft: Math.round(redraft * 10) / 10, ppg: Math.round(ppg * 10) / 10, avail: av.f, injury: av.label,
      fcValue: p.v, trend30: p.t30 ?? 0,
    });
  }
  const pickGeneric = new Map(), pickBanded = new Map();
  for (const k of fc.picks ?? []) {
    const m = /^(\d{4})\s+(?:Round\s+)?(\d)(?:st|nd|rd|th)?(?:\s+\((Early|Mid|Late)\))?$/i.exec(k.name.trim());
    if (!m) continue;
    if (m[3]) pickBanded.set(`${m[1]}-${m[2]}-${m[3].toLowerCase()}`, k.v);
    else pickGeneric.set(`${m[1]}-${m[2]}`, k.v);
  }
  return { players, pickGeneric, pickBanded };
}

// ---------- lineups ----------
export function bestLineup(ids, slots, players) {
  const pool = ids.map((id) => players.get(id)).filter(Boolean).sort((a, b) => b.redraft - a.redraft);
  const used = new Set();
  let total = 0;
  const filled = slots.map((slot, i) => ({ slot, i, id: null }));
  const order = [...filled].sort((a, b) => ELIGIBLE[a.slot].length - ELIGIBLE[b.slot].length);
  for (const f of order) {
    const pick = pool.find((p) => !used.has(p.id) && ELIGIBLE[f.slot].includes(p.pos));
    if (pick) { used.add(pick.id); total += pick.redraft; f.id = pick.id; }
  }
  return { total, starters: used, slots: filled };
}

// ---------- league model ----------
export function buildLeague({ league, rosters, users, tradedPicks, values }) {
  const settings = settingsFromLeague(league);
  const { players } = values;
  const userName = new Map(users.map((u) => [u.user_id, u.metadata?.team_name || u.display_name || "Team"]));
  const teams = rosters.map((r) => {
    const ids = r.players ?? [];
    const lu = bestLineup(ids, settings.slots, players);
    const s = r.settings ?? {};
    const games = (s.wins ?? 0) + (s.losses ?? 0) + (s.ties ?? 0);
    const dynasty = ids.reduce((x, id) => x + (players.get(id)?.value ?? 0), 0);
    return {
      rosterId: r.roster_id, ownerId: r.owner_id, name: userName.get(r.owner_id) ?? `Team ${r.roster_id}`,
      playerIds: ids, lineup: lu.total, starters: lu.starters, dynasty,
      wins: s.wins ?? 0, losses: s.losses ?? 0, games, winPct: games ? ((s.wins ?? 0) + 0.5 * (s.ties ?? 0)) / games : null,
    };
  });
  // Strength: lineup rank, blended with record once 3+ games are played.
  const n = teams.length;
  const byLineup = [...teams].sort((a, b) => b.lineup - a.lineup);
  byLineup.forEach((t, i) => (t.lineupPct = n > 1 ? 1 - i / (n - 1) : 0.5));
  for (const t of teams) {
    t.strength = t.games >= 3 && t.winPct != null ? 0.6 * t.lineupPct + 0.4 * t.winPct : t.lineupPct;
  }
  const byStrength = [...teams].sort((a, b) => b.strength - a.strength);
  byStrength.forEach((t, i) => {
    t.rank = i + 1;
    t.tier = i < Math.round(n / 3) ? "contender" : i >= n - Math.round(n / 3) ? "rebuilder" : "middle";
  });
  const byId = new Map(teams.map((t) => [t.rosterId, t]));

  // Picks: everyone owns their own, then apply trades.
  const firstSeason = settings.status === "pre_draft" || settings.status === "drafting" ? settings.season : settings.season + 1;
  const seasons = [firstSeason, firstSeason + 1, firstSeason + 2];
  const own = new Map(); // key season-round-orig -> current owner rosterId
  for (const s of seasons) for (let r = 1; r <= settings.draftRounds; r++) for (const t of teams) own.set(`${s}-${r}-${t.rosterId}`, t.rosterId);
  for (const tp of tradedPicks ?? []) {
    const k = `${tp.season}-${tp.round}-${tp.roster_id}`;
    if (own.has(k)) own.set(k, tp.owner_id);
  }
  for (const t of teams) t.picks = [];
  for (const [k, owner] of own) {
    const [season, rnd, orig] = k.split("-").map(Number);
    const team = byId.get(owner);
    if (!team) continue;
    team.picks.push(pickAsset(season, rnd, byId.get(orig), settings, values, n));
  }
  for (const t of teams) t.picks.sort((a, b) => b.value - a.value);
  return { league, settings, teams, byId, values };
}

function pickAsset(season, round, origTeam, settings, values, n) {
  const yearsOut = season - settings.season - (settings.status === "pre_draft" || settings.status === "drafting" ? 0 : 1);
  const generic = values.pickGeneric.get(`${season}-${round}`)
    ?? Math.round((PICK_FALLBACK[round] ?? 80) * Math.pow(0.85, Math.max(0, yearsOut)));
  const rank = origTeam?.rank ?? Math.ceil(n / 2);
  const band = rank <= Math.round(n / 3) ? "late" : rank > n - Math.round(n / 3) ? "early" : "mid";
  const mults = BAND[round] ?? [1, 1, 1];
  const raw = band === "early" ? mults[0] : band === "late" ? mults[2] : 1;
  const conf = BAND_CONF[Math.min(Math.max(yearsOut, 0), 2)];
  const mult = 1 + (raw - 1) * conf;
  // FantasyCalc prices early/mid/late for the next draft itself: use the market's number.
  const market = values.pickBanded?.get(`${season}-${round}-${band}`);
  const own = origTeam ? ` (${origTeam.name})` : "";
  return {
    key: `k:${season}-${round}-${origTeam?.rosterId}`, kind: "pick", season, round, band,
    label: `${season} ${band === "mid" ? "" : band[0].toUpperCase() + band.slice(1) + " "}${ROUND_LABEL[round] ?? round + "th"}`,
    owner: own, value: Math.round(market ?? generic * mult), redraft: 0, age: null, pos: "PICK",
  };
}

export function playerAsset(id, values) {
  const p = values.players.get(id);
  if (!p) return null;
  return { key: `p:${id}`, kind: "player", id, label: p.name, pos: p.pos, age: p.age, value: p.value, redraft: p.redraft, ppg: p.ppg, avail: p.avail, injury: p.injury, team: p.team };
}

export function teamAssets(team, values) {
  return [
    ...team.playerIds.map((id) => playerAsset(id, values)).filter((a) => a && a.value > 0),
    ...team.picks,
  ];
}

// ---------- mode & lenses ----------
export function autoMode(team, values) {
  if (team.tier === "contender") return "contend";
  if (team.tier === "rebuilder") return "rebuild";
  const top = team.playerIds.map((id) => values.players.get(id)).filter(Boolean).sort((a, b) => b.value - a.value).slice(0, 10);
  const age = top.reduce((x, p) => x + (p.age ?? 26), 0) / Math.max(1, top.length);
  return age >= 27 ? "rebuild" : "neutral";
}

export function lens(a, mode) {
  if (a.kind === "pick") return mode === "rebuild" ? 1.12 : mode === "contend" ? 0.85 : 1;
  const hurt = a.avail != null && a.avail < 1 ? a.avail : 1;
  if (a.age == null || !AGE_CLIFF[a.pos]) return mode === "contend" ? 0.5 + 0.5 * hurt : 1;
  const old = a.age >= AGE_CLIFF[a.pos], young = a.age <= YOUNG[a.pos];
  // Vet discount: the market pays less than the value number for players past their cliff (-4% a year, floor 0.88).
  const vet = old ? Math.max(0.88, 1 - 0.04 * (a.age - AGE_CLIFF[a.pos] + 1)) : 1;
  if (mode === "rebuild") return young ? 1.08 : old ? 0.82 : 1;
  // Contenders pay for points now: an injured player is worth much less to them.
  if (mode === "contend") return (old ? vet : young && a.ppg < 8 ? 0.92 : 1) * (0.5 + 0.5 * hurt);
  return (0.85 + 0.15 * hurt) * vet;
}

export const sideValue = (assets, f = (a) => a.value) =>
  Math.pow(assets.reduce((x, a) => x + Math.pow(Math.max(0, f(a)), POWER), 0), 1 / POWER);

// ---------- packages ----------
function* combos(arr, k, start = 0, cur = []) {
  if (cur.length === k) { yield cur; return; }
  for (let i = start; i < arr.length; i++) yield* combos(arr, k, i + 1, [...cur, arr[i]]);
}

function typeLabel(give, get) {
  const gp = get.filter((a) => a.kind === "player").length, gk = get.length - gp;
  let t = gp === 0 ? "Picks" : gk === 0 ? (gp === 1 ? "Player swap" : gp >= 3 ? "Split: 3 players" : "Two players") : "Player + pick";
  if (get.length >= 3 && gp && gk) t = "Split";
  if (give.length > 1) t += " · you add a piece";
  return t;
}

/**
 * Every realistic package one buyer could send for `sellAssets`.
 * opts: { myMode, band (0.10), max (10) }
 */
export function packagesForBuyer(model, me, buyer, sellAssets, opts = {}) {
  const { values, settings } = model;
  const band = opts.band ?? 0.1;
  const myMode = opts.myMode ?? autoMode(me, values);
  const theirMode = buyer.tier === "contender" ? "contend" : buyer.tier === "rebuilder" ? "rebuild" : "neutral";
  const sellKeys = new Set(sellAssets.map((a) => a.key));
  const sellRaw = sideValue(sellAssets);
  const beforeTheirs = buyer.lineup;
  const myBefore = me.lineup;

  // What they could send: filtered to what suits your mode, near the right size.
  let pool = teamAssets(buyer, values).filter((a) => a.value >= sellRaw * 0.04 && a.value <= sellRaw * 1.15);
  if (myMode === "rebuild") pool = pool.filter((a) => a.kind === "pick" || (a.age != null && a.age <= (YOUNG[a.pos] ?? 25) + 1));
  pool = pool.sort((a, b) => b.value - a.value).slice(0, 16);

  // Your sweeteners: small extras that close a gap.
  const locked = model.locked ?? new Set();
  const mine = teamAssets(me, values).filter((a) => !sellKeys.has(a.key) && !locked.has(a.id) && a.value <= sellRaw * 0.3 && a.value >= sellRaw * 0.03);
  const sweeteners = mine
    .filter((a) => a.kind === "player" ? lens(a, "rebuild") <= 1 && lens(a, myMode) <= 1 : a.round >= 2)
    .sort((a, b) => b.value - a.value).slice(0, 4);

  // Tank check: a rebuilding team only buys youth and gets no credit for points now.
  const buys = (a) => theirMode !== "rebuild" || a.kind === "pick" || (a.age != null && a.age <= (YOUNG[a.pos] ?? 25) + 1);

  const evaluate = (give, get) => {
    if (!give.filter((a) => a.kind === "player").every(buys)) return null;
    const sw = give.length > sellAssets.length ? give[give.length - 1] : null;
    const ratio = sideValue(get) / sideValue(give);
    if (ratio < 1 - band || ratio > 1 + band) return null;

    // Your lens: do you come out ahead for your plan?
    const myDelta = sideValue(get, (a) => a.value * lens(a, myMode)) / sideValue(give, (a) => a.value * lens(a, myMode));
    if (myDelta < 0.98) return null;

    // Their lineup after the deal: need gates contenders; rebuilders ignore it.
    const giveIds = new Set(get.filter((a) => a.kind === "player").map((a) => a.id));
    const afterIds = [...buyer.playerIds.filter((id) => !giveIds.has(id)), ...give.filter((a) => a.kind === "player").map((a) => a.id)];
    const after = bestLineup(afterIds, settings.slots, values.players).total;
    const gain = after - beforeTheirs;
    const gainShare = beforeTheirs > 0 ? gain / beforeTheirs : 0;
    if (theirMode === "contend" && gain <= 0) return null;
    const needBoost = theirMode === "rebuild" ? 1 : 1 + clamp(gainShare * 3, -0.1, 0.2);
    const theirDelta = (sideValue(give, (a) => a.value * lens(a, theirMode)) * needBoost) / sideValue(get, (a) => a.value * lens(a, theirMode));
    if (theirDelta < 0.98) return null;

    // Your lineup after: contenders can't give up points now; neutral teams only a little.
    const getIds = get.filter((a) => a.kind === "player").map((a) => a.id);
    const giveIdSet = new Set(give.filter((a) => a.kind === "player").map((a) => a.id));
    const myAfter = bestLineup([...me.playerIds.filter((id) => !giveIdSet.has(id)), ...getIds], settings.slots, values.players).total;
    const myWinNow = myBefore > 0 ? myAfter / myBefore - 1 : 0;
    if (myMode === "contend" && myWinNow < -0.03) return null;
    if (myMode === "neutral" && myWinNow < -0.12) return null;
    const fairness = clamp(1 - Math.abs(ratio - 1.02) / band, 0, 1);
    const fit = myMode === "contend" ? clamp((myWinNow + 0.03) / 0.1, 0, 1) : clamp((myDelta - 0.98) / 0.2, 0, 1);
    const need = theirMode === "rebuild" ? 0 : clamp(gainShare * 8, 0, 1);
    const odds = clamp((theirDelta - 0.98) / 0.15, 0, 1);
    // Fewer pieces are easier to accept and cost them fewer roster spots.
    const clutter = 5 * (get.length - 1) + (sw ? 4 : 0);
    const score = Math.max(0, Math.round(30 * fairness + 25 * fit + 25 * need + 20 * odds - clutter));
    const extraPlayers = give.filter((a) => a.kind === "player").length - giveIds.size;
    const over = buyer.playerIds.length + extraPlayers - settings.rosterSize;
    return {
      give, get, ratio, myDelta, theirDelta, gain, gainShare, myWinNow, score, theirMode,
      type: typeLabel(give, get),
      odds: theirDelta >= 1.08 ? "Likely" : theirDelta >= 1.0 ? "Fair shot" : "Stretch",
      rosterNote: over > 0 ? `They'll need to drop ${over}` : null,
    };
  };

  const out = [];
  const sweetOpts = [null, ...sweeteners];
  for (let k = 1; k <= 3; k++) {
    for (const get of combos(pool, k)) {
      const flat = get.reduce((x, a) => x + a.value, 0);
      if (flat < sellRaw * 0.6 || flat > sellRaw * 2.2) continue;
      for (const sw of sweetOpts) {
        const p = evaluate(sw ? [...sellAssets, sw] : sellAssets, get);
        if (p) out.push(p);
      }
    }
  }

  // Swaps: for each player you'd get, other assets from the same buyer that still make the deal work.
  const kept = diversify(out.sort((a, b) => b.score - a.score), opts.max ?? 10);
  for (const p of kept) {
    const inDeal = new Set(p.get.map((a) => a.key));
    p.swaps = {};
    for (const a of p.get.filter((x) => x.kind === "player")) {
      const alts = [];
      for (const b of pool) {
        if (inDeal.has(b.key) || Math.abs(b.value / a.value - 1) > 0.25) continue;
        const q = evaluate(p.give, p.get.map((x) => (x.key === a.key ? b : x)));
        if (q) alts.push({ asset: b, odds: q.odds, score: q.score, pkg: q });
      }
      p.swaps[a.key] = alts.sort((x, y) => (x.asset.kind === "player" ? 0 : 1) - (y.asset.kind === "player" ? 0 : 1) || y.score - x.score).slice(0, 3);
    }
  }
  return kept;

}

// Keep variety: best of each type first, then the rest by score.
function diversify(list, max) {
  const seen = new Set(), first = [], rest = [];
  const sig = (p) => [...p.give, ...p.get].map((a) => a.key).sort().join("|");
  const uniq = new Set();
  for (const p of list) {
    const s = sig(p);
    if (uniq.has(s)) continue;
    uniq.add(s);
    (seen.has(p.type) ? rest : (seen.add(p.type), first)).push(p);
  }
  return [...first.sort((a, b) => b.score - a.score), ...rest].slice(0, max);
}

/** Shop any mix of your assets (players and/or picks) in one league. */
export function shopAssets(model, myRosterId, sellAssets, opts = {}) {
  const me = model.byId.get(myRosterId);
  if (!me || !sellAssets.length) return [];
  const buyers = [];
  for (const t of model.teams) {
    if (t.rosterId === myRosterId) continue;
    const packages = packagesForBuyer(model, me, t, sellAssets, opts);
    for (const p of packages) p.buyer = t;
    if (packages.length) buyers.push({ team: t, packages, best: packages[0].score });
  }
  return buyers.sort((a, b) => b.best - a.best);
}

/** Shop players in one league: every buyer, ranked by their best package. */
export function shop(model, myRosterId, sellIds, opts = {}) {
  return shopAssets(model, myRosterId, sellIds.map((id) => playerAsset(id, model.values)).filter(Boolean), opts);
}

/** Every package from every buyer, flattened and ranked. */
export function allPackages(buyers) {
  const seen = new Set();
  return buyers.flatMap((b) => b.packages).sort((a, b) => b.score - a.score).filter((p) => {
    // Two picks with the same label (e.g. two mid 2027 1sts) read as the same offer: keep one.
    const sig = `${p.buyer.rosterId}|${p.give.map((a) => a.label).sort()}|${p.get.map((a) => a.label).sort()}`;
    return !seen.has(sig) && seen.add(sig);
  });
}

/**
 * Ways to sell around one player: on his own, with a small add-on,
 * a similar-value teammate instead, or both together.
 */
export function sellVariations(model, myRosterId, playerId) {
  const me = model.byId.get(myRosterId);
  const base = playerAsset(playerId, model.values);
  if (!me || !base) return [];
  const out = [{ key: "solo", label: base.label, sub: `${base.pos} · ${fmtK(base.value)}`, assets: [base] }];
  const addOn = me.picks.filter((k) => k.round >= 2 && k.value <= base.value * 0.35).sort((a, b) => a.season - b.season || a.round - b.round)[0];
  if (addOn) out.push({ key: "plus", label: `${base.label} + ${addOn.label}`, sub: "reach for a bigger return", assets: [base, addOn] });
  const similar = me.playerIds.filter((id) => id !== playerId && !model.locked?.has(id)).map((id) => playerAsset(id, model.values))
    .filter((a) => a && Math.abs(a.value / base.value - 1) <= 0.15).sort((a, b) => Math.abs(a.value - base.value) - Math.abs(b.value - base.value)).slice(0, 2);
  for (const a of similar) out.push({ key: `alt:${a.id}`, label: a.label, sub: `similar value · ${a.pos} ${a.age ?? ""}`.trim(), assets: [a] });
  if (similar[0]) out.push({ key: "bundle", label: `${base.label} + ${similar[0].label}`, sub: `bundle · ${fmtK(base.value + similar[0].value)}`, assets: [base, similar[0]] });
  return out;
}

export const fmtK = (v) => (v >= 1000 ? (v / 1000).toFixed(1) + "k" : String(Math.round(v)));

/** What a package does to your team (and why they say yes). */
export function tradeImpact(model, me, buyer, give, get) {
  const { settings, values } = model;
  const ids = (as) => new Set(as.filter((a) => a.kind === "player").map((a) => a.id));
  const keys = (as) => new Set(as.map((a) => a.key));
  const giveIds = ids(give), getIds = ids(get), giveKeys = keys(give), getKeys = keys(get);
  const myAfterIds = [...me.playerIds.filter((id) => !giveIds.has(id)), ...getIds];
  const before = bestLineup(me.playerIds, settings.slots, values.players);
  const after = bestLineup(myAfterIds, settings.slots, values.players);
  const pickVal = (ps) => ps.reduce((x, k) => x + k.value, 0);
  const rosterVal = (pids) => pids.reduce((x, id) => x + (values.players.get(id)?.value ?? 0), 0);
  const myPicksAfter = [...me.picks.filter((k) => !giveKeys.has(k.key)), ...get.filter((a) => a.kind === "pick")];
  const futBefore = rosterVal(me.playerIds) + pickVal(me.picks);
  const futAfter = rosterVal(myAfterIds) + pickVal(myPicksAfter);
  const coreAge = (pids) => {
    const top = pids.map((id) => values.players.get(id)).filter((p) => p && p.age).sort((a, b) => b.value - a.value).slice(0, 10);
    return top.reduce((x, p) => x + p.age, 0) / Math.max(1, top.length);
  };
  const firsts = (ps) => ps.filter((k) => k.round === 1).length;
  // Their lineup rank before and after.
  const theirAfterIds = [...buyer.playerIds.filter((id) => !getIds.has(id)), ...giveIds];
  const theirAfter = bestLineup(theirAfterIds, settings.slots, values.players).total;
  const others = model.teams.filter((t) => t.rosterId !== buyer.rosterId).map((t) => t.lineup);
  const rankOf = (v) => 1 + others.filter((o) => o > v).length;
  const slotName = (s) => ({ SUPER_FLEX: "SF", WRRB_FLEX: "W/R", REC_FLEX: "W/T" }[s] ?? s);
  return {
    winNow: before.total ? after.total / before.total - 1 : 0,
    future: futBefore ? futAfter / futBefore - 1 : 0,
    ageBefore: coreAge(me.playerIds), ageAfter: coreAge(myAfterIds),
    firstsBefore: firsts(me.picks), firstsAfter: firsts(myPicksAfter),
    lineupAfter: after.slots.map((f) => {
      const p = f.id ? values.players.get(f.id) : null;
      return { slot: slotName(f.slot), id: f.id, name: p?.name ?? "Empty", pos: p?.pos ?? "", changed: !!f.id && !before.starters.has(f.id) };
    }),
    lostStarters: [...before.starters].filter((id) => !after.starters.has(id)).map((id) => values.players.get(id)?.name),
    theirRankBefore: rankOf(buyer.lineup), theirRankAfter: rankOf(theirAfter),
    theirGain: buyer.lineup ? theirAfter / buyer.lineup - 1 : 0,
  };
}

// ---------- sell window ----------
export function usageTag(u) {
  if (!u || u.po == null) return { tag: "unknown", note: "Not enough games to read usage" };
  const more = u.ro >= u.po * 1.15 && u.ro - u.po >= 2;
  if (more) return { tag: "more work", note: `Opportunities up ${u.po.toFixed(1)} → ${u.ro.toFixed(1)} a game`, wait: true };
  if (u.td >= 0.35 || (u.pp > 0 && u.rp >= u.pp * 1.25)) return { tag: "luck", note: `${Math.round(u.td * 100)}% of recent points from TDs, usage flat` };
  return { tag: "steady", note: "Usage and scoring steady" };
}

/**
 * entry: { addedAt, baseValue } · cur: current value · hist: [{date, v}] (FC values, oldest first)
 */
export function sellWindow(entry, cur, hist, usage, threshold = 0.08) {
  const recent = hist.filter((h) => h.v != null).slice(-30);
  const low = Math.min(cur, ...recent.map((h) => h.v));
  const high = Math.max(cur, ...recent.map((h) => h.v));
  const fromLow = low > 0 ? cur / low - 1 : 0;
  const fromAdd = entry.baseValue > 0 ? cur / entry.baseValue - 1 : 0;
  const bump = Math.max(fromLow, fromAdd);
  const u = usageTag(usage);
  const open = bump >= threshold;
  return {
    open, bump, fromLow, fromAdd, atHigh: cur >= high * 0.98, u,
    urgency: !open ? null : u.tag === "luck" ? "Act this week" : u.tag === "more work" ? "Can wait" : "This fortnight",
  };
}

// ---------- partner-first ----------
/** Players you'd realistically move: your sell list first, then players that don't fit your plan. */
export function tradeablePool(model, me, myMode, sellIds = [], max = 8) {
  const { values } = model;
  const mine = me.playerIds.map((id) => values.players.get(id)).filter((p) => p && p.value > 300);
  const top3 = new Set([...mine].sort((a, b) => b.value - a.value).slice(0, 3).map((p) => p.id));
  const movable = mine.filter((p) => {
    if (sellIds.includes(p.id) || model.locked?.has(p.id)) return false;
    if (myMode === "rebuild") return p.age != null && p.age > (YOUNG[p.pos] ?? 25);
    if (myMode === "contend") return !me.starters.has(p.id) && !top3.has(p.id);
    return !top3.has(p.id);
  }).sort((a, b) => b.value - a.value);
  const listed = sellIds.filter((id) => !model.locked?.has(id)).map((id) => values.players.get(id)).filter(Boolean);
  return [...listed, ...movable].slice(0, max).map((p) => playerAsset(p.id, values));
}

/** How good a trading partner each team is for you, cheaply, before any packages are built. */
export function partnerFit(model, me, pool, myMode) {
  const { values, settings } = model;
  const out = [];
  for (const t of model.teams) {
    if (t.rosterId === me.rosterId) continue;
    // Need: the most your best-fitting player would lift their lineup.
    let bestGain = 0, wants = new Map();
    for (const a of pool) {
      const after = bestLineup([...t.playerIds, a.id], settings.slots, values.players).total;
      const g = t.lineup > 0 ? after / t.lineup - 1 : 0;
      if (g > bestGain) bestGain = g;
      if (g > 0.01) wants.set(a.pos, Math.max(wants.get(a.pos) ?? 0, g));
    }
    // Currency: what they hold that suits your plan.
    const assets = teamAssets(t, values);
    const useful = assets.filter((a) => myMode === "rebuild" ? a.kind === "pick" || (a.age != null && a.age <= (YOUNG[a.pos] ?? 25)) : myMode === "contend" ? a.kind === "player" && a.ppg >= 10 && a.avail >= 0.9 : true);
    const currency = useful.reduce((x, a) => x + a.value, 0);
    const theirMode = t.tier === "contender" ? "contend" : t.tier === "rebuilder" ? "rebuild" : "neutral";
    const complement = myMode === "rebuild" ? (theirMode === "contend" ? 1 : theirMode === "neutral" ? 0.5 : 0.1) : myMode === "contend" ? (theirMode === "rebuild" ? 1 : 0.5) : 0.6;
    out.push({ team: t, theirMode, bestGain, wants: [...wants.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p), currency, useful, complement });
  }
  const maxCur = Math.max(1, ...out.map((o) => o.currency));
  for (const o of out) {
    // No need for anything you have = no deal, however rich they are.
    const needed = o.bestGain > 0.005 ? 1 : 0.35;
    o.score = Math.round((45 * clamp(o.bestGain * 10, 0, 1) + 35 * (o.currency / maxCur) + 20 * o.complement) * needed);
    o.firsts = o.useful.filter((a) => a.kind === "pick" && a.round === 1).length;
    o.young = o.useful.filter((a) => a.kind === "player").length;
  }
  return out.sort((a, b) => b.score - a.score);
}

/** The best packages with one partner, varying what you give as well as what you get. */
export function partnerPackages(model, me, buyer, pool, opts = {}) {
  const gives = [...pool.map((a) => [a])];
  for (let i = 0; i < pool.length; i++) for (let j = i + 1; j < pool.length; j++) gives.push([pool[i], pool[j]]);
  const all = [];
  for (const give of gives) for (const p of packagesForBuyer(model, me, buyer, give, { ...opts, max: 4 })) { p.buyer = buyer; all.push(p); }
  const ranked = allPackages([{ packages: all }]);
  // Variety: no exact give twice more than twice, and no single player of yours in more than half.
  const perGive = new Map(), perPlayer = new Map(), out = [], n = opts.count ?? 6;
  for (const p of ranked) {
    const keys = p.give.map((a) => a.key);
    const k = [...keys].sort().join("|");
    if ((perGive.get(k) ?? 0) >= 2 || keys.some((x) => (perPlayer.get(x) ?? 0) >= Math.ceil(n / 2))) continue;
    perGive.set(k, (perGive.get(k) ?? 0) + 1);
    for (const x of keys) perPlayer.set(x, (perPlayer.get(x) ?? 0) + 1);
    out.push(p);
    if (out.length >= n) break;
  }
  return out;
}
const give0 = (p) => p.give.filter((a) => a.kind === "player").length || p.give.length;
