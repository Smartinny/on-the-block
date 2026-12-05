// Weekly lineup engine for Sleeper. Pure functions: no network, no DOM.
// Used by lineups.html (live in the browser) and by tests.
//
// What it does for one team:
//   1. Scores every player with the league's own scoring (Sleeper projections x scoring_settings).
//   2. Picks the best starters: a bench player only replaces a starter if he's clearly better
//      (stickiness), pinned players stay in unless they score 0, and Superflex prefers a QB.
//   3. Arranges the starters so early games sit in fixed slots (QB/RB/WR/TE) and late games
//      sit in flex slots, keeping late-swap options open. Locked players never move.
//   4. Reports must-fixes, upgrades, slot moves, gaps it can't fix, and the close calls.

export const ELIG = {
  QB: ["QB"], RB: ["RB"], WR: ["WR"], TE: ["TE"], K: ["K"], DEF: ["DEF"],
  WRRB_FLEX: ["RB", "WR"], REC_FLEX: ["WR", "TE"], FLEX: ["RB", "WR", "TE"],
  SUPER_FLEX: ["QB", "RB", "WR", "TE"],
};
// Higher = more flexible slot. Late kickoffs belong in the most flexible slots.
const FLEXY = { QB: 0, RB: 0, WR: 0, TE: 0, K: 0, DEF: 0, WRRB_FLEX: 1, REC_FLEX: 1, FLEX: 2, SUPER_FLEX: 3 };
const SKIP_SLOTS = new Set(["BN", "IR", "TAXI"]);
const ZERO_STATUS = new Set(["Out", "IR", "PUP", "Sus", "NA", "COV", "DNR"]);

export const DEFAULTS = { stick: 2.0, doubtful: 0.3, sfQbMin: 5, pinBonus: 100 };

/** League points from a projection's stat line. */
export function leaguePoints(stats, scoring) {
  if (!stats) return 0;
  let s = 0;
  for (const k in scoring) {
    if (k.startsWith("pts_")) continue;
    const v = stats[k];
    if (typeof v === "number") s += v * scoring[k];
  }
  return Math.round(s * 10) / 10;
}

export const isBestBall = (league) => !!league?.settings?.best_ball;
export const hasIdp = (league) => (league?.roster_positions ?? []).some((p) => !(p in ELIG) && !SKIP_SLOTS.has(p));

/**
 * Build one player's weekly card.
 * proj: Sleeper projection row ({ stats, player:{first_name,last_name,position,team,injury_status}, team })
 * games: { [team]: { kick: ms epoch, state: "pre"|"in"|"post", opp, home } }
 */
export function playerCard(id, proj, games, scoring, opts = DEFAULTS) {
  if (!id || id === "0") return { id: "0", name: "Empty", pos: null, team: null, pts: 0, raw: 0, why: "empty", kick: Infinity, locked: false };
  const pl = proj?.player ?? {};
  const isDef = !pl.position && isNaN(Number(id));
  const pos = pl.position ?? (isDef ? "DEF" : null);
  const team = pl.team ?? proj?.team ?? (isDef ? id : null);
  const name = pl.first_name ? `${pl.first_name} ${pl.last_name ?? ""}`.trim() : isDef ? `${id} D/ST` : `Player ${id}`;
  const g = team ? games[team] : null;
  const inj = pl.injury_status ?? null;
  const raw = g ? leaguePoints(proj?.stats, scoring) : 0;
  let pts = raw, why = null;
  if (!g) { pts = 0; why = "bye"; }
  else if (ZERO_STATUS.has(inj)) { pts = 0; why = inj; }
  else if (inj === "Doubtful") { pts = Math.round(raw * opts.doubtful * 10) / 10; why = "Doubtful"; }
  else if (!proj) { pts = 0; why = "no projection"; }
  return {
    id, name, pos, team, inj, raw, pts, why,
    opp: g ? `${g.home ? "v" : "@"} ${g.opp}` : "BYE",
    kick: g?.kick ?? Infinity,
    locked: g ? g.state !== "pre" : false,
  };
}

const eligible = (slot, p) => !!p?.pos && (ELIG[slot] ?? []).includes(p.pos);

/**
 * Plan one team's lineup.
 * league: Sleeper league; roster: my roster; projections: { id: row }; games: see playerCard
 * pins: Set of player ids to keep starting while they're healthy and playing.
 */
export function planTeam({ league, roster, projections, games, pins = new Set(), opts = DEFAULTS }) {
  const scoring = league.scoring_settings ?? {};
  const slots = league.roster_positions.filter((p) => !SKIP_SLOTS.has(p));
  const current = slots.map((_, i) => roster.starters?.[i] ?? "0");
  const reserved = new Set([...(roster.reserve ?? []), ...(roster.taxi ?? [])]);
  const card = (id) => playerCard(id, projections[id], games, scoring, opts);

  const startCards = current.map(card);
  const benchIds = (roster.players ?? []).filter((id) => !current.includes(id) && !reserved.has(id));
  const benchCards = benchIds.map(card);
  const pool = [...startCards.filter((p) => p.id !== "0"), ...benchCards];
  const byId = new Map(pool.map((p) => [p.id, p]));
  const wasStarter = new Set(current);

  // Value used to choose who starts (not shown to Jack).
  const pick = (p, slot) => {
    let v = p.pts;
    if (v > 0 && pins.has(p.id)) v += opts.pinBonus;
    if (v > 0 && wasStarter.has(p.id)) v += opts.stick;
    if (slot === "SUPER_FLEX" && p.pos === "QB" && p.pts >= opts.sfQbMin) v += 50;
    return v;
  };

  // 1) Choose starters. Locked slots and non-offense slots (IDP) stay as they are.
  const target = [...current];
  const used = new Set();
  const open = [];
  slots.forEach((slot, i) => {
    const p = startCards[i];
    if (!(slot in ELIG) || (p.id !== "0" && p.locked)) { used.add(current[i]); return; }
    open.push(i);
  });
  open.sort((a, b) => FLEXY[slots[a]] - FLEXY[slots[b]] || a - b);
  for (const i of open) {
    const slot = slots[i];
    let best = null, bestV = -Infinity;
    for (const p of pool) {
      if (used.has(p.id) || p.locked || !eligible(slot, p)) continue;
      const v = pick(p, slot);
      if (v > bestV) { best = p; bestV = v; }
    }
    if (best && (best.pts > 0 || current[i] === "0" || startCards[i].pts === 0)) {
      target[i] = best.id; used.add(best.id);
    } else {
      target[i] = current[i]; if (current[i] !== "0") used.add(current[i]);
    }
  }

  // 2) Late-swap order: early kickoffs in fixed slots, late kickoffs in flexible slots.
  const kick = (id) => byId.get(id)?.kick ?? Infinity;
  const movable = (i) => slots[i] in ELIG && !byId.get(target[i])?.locked && target[i] !== "0";
  for (let pass = 0, changed = true; changed && pass < 20; pass++) {
    changed = false;
    for (let a = 0; a < slots.length; a++) {
      for (let b = 0; b < slots.length; b++) {
        if (FLEXY[slots[a]] >= FLEXY[slots[b]] || !movable(a) || !movable(b)) continue;
        const pa = byId.get(target[a]), pb = byId.get(target[b]);
        if (kick(target[a]) > kick(target[b]) && eligible(slots[b], pa) && eligible(slots[a], pb)) {
          [target[a], target[b]] = [target[b], target[a]]; changed = true;
        }
      }
    }
  }

  // 3) Describe the changes: who comes in for whom, then slot moves among starters.
  const slotOf = (arr, id) => slots[arr.indexOf(id)];
  const outs = current.filter((id) => !target.includes(id)).map((id) => startCards[current.indexOf(id)]);
  const ins = target.filter((id) => !current.includes(id)).map((id) => byId.get(id));
  outs.sort((a, b) => a.pts - b.pts);
  ins.sort((a, b) => b.pts - a.pts);
  const changes = outs.map((out, k) => {
    const inn = ins[k];
    return { kind: out.pts === 0 ? "must" : "upgrade", out, in: inn, slot: slotOf(target, inn?.id), gain: Math.round(((inn?.pts ?? 0) - out.pts) * 10) / 10 };
  });
  const moves = target
    .map((id, i) => ({ id, to: slots[i], from: current.includes(id) ? slotOf(current, id) : null }))
    .filter((m) => m.from && m.from !== m.to && m.id !== "0")
    .map((m) => ({ kind: "order", p: byId.get(m.id), from: m.from, to: m.to }));
  const kickOf = (c) => Math.min(c.out.kick, c.in?.kick ?? Infinity);
  changes.sort((x, y) => kickOf(x) - kickOf(y));

  // 4) Gaps the bench can't fill, and close calls for Jack.
  const finalCards = target.map((id) => byId.get(id) ?? card(id));
  const gaps = slots
    .map((slot, i) => ({ slot, p: finalCards[i] }))
    .filter(({ slot, p }) => slot in ELIG && p.pts === 0 && !p.locked)
    .map(({ slot, p }) => ({ slot, p }));
  const offense = (slot) => !["K", "DEF"].includes(slot) && slot in ELIG;
  const starters = slots.map((slot, i) => ({ slot, p: finalCards[i] })).filter(({ slot }) => offense(slot));
  const weakest = starters.filter(({ p }) => p.id !== "0").sort((a, b) => a.p.pts - b.p.pts).slice(0, 3);
  const sf = slots.includes("SUPER_FLEX");
  const bench = pool
    .filter((p) => !target.includes(p.id) && !["K", "DEF"].includes(p.pos) && (sf || p.pos !== "QB" || gaps.some((g) => g.slot === "QB")))
    .sort((a, b) => b.pts - a.pts)
    .slice(0, 3);

  const projected = Math.round(finalCards.reduce((s, p, i) => s + (slots[i] in ELIG ? p.pts : 0), 0) * 10) / 10;
  const firstKick = Math.min(...changes.map(kickOf), ...moves.map((m) => m.p.kick), Infinity);
  const lineup = slots.map((slot, i) => ({ slot, p: finalCards[i], changed: target[i] !== current[i] }));
  return { slots, current, target, lineup, changes, moves, gaps, weakest, bench, projected, firstKick, idp: hasIdp(league) };
}

/** Plain-text list for pasting to Claude, who sets each lineup in Chrome. Lists the full target lineup. */
export function changeText(plans, week) {
  const lines = [`Set these Sleeper week ${week} lineups (slot order as on the team page):`];
  for (const { league, plan } of plans) {
    if (!plan.changes.length && !plan.moves.length) continue;
    const ups = plan.changes.map((c) => `${c.in?.name ?? "?"} in for ${c.out.name}`);
    const mv = plan.moves.map((m) => `${m.p.name} ${m.from}->${m.to}`);
    lines.push(`- ${league.name.trim()} (${league.league_id})`);
    if (ups.length) lines.push(`  swaps: ${ups.join("; ")}`);
    if (mv.length) lines.push(`  slot moves: ${mv.join("; ")}`);
    lines.push(`  final: ${plan.lineup.map((l) => `${l.slot} ${l.p.name}`).join(", ")}`);
  }
  return lines.length > 1 ? lines.join("\n") : "No lineup changes this week.";
}
