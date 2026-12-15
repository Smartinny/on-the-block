// Lineup Lock feed: a small summary of what needs fixing across Jack's Sleeper teams.
// Runs after fetch-lineup-data.mjs in the "Lineup data" workflow. Writes data/lineups/alerts.json,
// which the Lineup Lock iPhone widget reads from GitHub Pages (keep it well under 512 KB).

import { readFile, writeFile } from "node:fs/promises";
import { planTeam, isBestBall } from "../src/lineup.js";

const USER = process.env.SLEEPER_USER ?? "smartinny";
const SLEEPER = "https://api.sleeper.app/v1";
const getJSON = async (url) => {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
};
const short = (p) => (p?.id === "0" || !p ? "Empty slot" : p.name);

const schedule = JSON.parse(await readFile("data/lineups/schedule.json", "utf8"));
const projections = JSON.parse(await readFile("data/lineups/projections.json", "utf8")).p;
const now = Date.now();
const games = Object.fromEntries(Object.entries(schedule.games).map(([t, g]) => [t, { ...g, state: now >= g.kick ? "in" : "pre" }]));

const user = await getJSON(`${SLEEPER}/user/${USER}`);
const leagues = (await getJSON(`${SLEEPER}/user/${user.user_id}/leagues/nfl/${schedule.season}`)).filter((l) => l.status === "in_season" && !isBestBall(l));

const out = [];
for (const league of leagues) {
  const rosters = await getJSON(`${SLEEPER}/league/${league.league_id}/rosters`);
  const roster = rosters.find((r) => r.owner_id === user.user_id || (r.co_owners ?? []).includes(user.user_id));
  if (!roster) continue;
  const plan = planTeam({ league, roster, projections, games });
  const must = plan.changes.filter((c) => c.kind === "must");
  const ups = plan.changes.filter((c) => c.kind === "upgrade");
  const fix = (c) => ({ out: short(c.out), why: c.out?.why ?? null, in: c.in ? c.in.name : null, gain: c.gain, kick: isFinite(c.out?.kick) ? c.out.kick : null });
  out.push({
    id: league.league_id,
    name: league.name.trim(),
    must: must.map(fix),
    up: ups.map(fix),
    gaps: plan.gaps.map((g) => ({ slot: g.slot, why: g.p?.why ?? "empty" })),
    projected: plan.projected,
    firstKick: isFinite(plan.firstKick) ? plan.firstKick : null,
  });
}

// Worst first: unfixable gaps, then must-fixes, then upgrades.
out.sort((a, b) => b.gaps.length - a.gaps.length || b.must.length - a.must.length || b.up.length - a.up.length || a.name.localeCompare(b.name));
const nextKick = Object.values(games).map((g) => g.kick).filter((k) => k > now).sort((a, b) => a - b)[0] ?? null;

await writeFile("data/lineups/alerts.json", JSON.stringify({ season: schedule.season, week: schedule.week, updated: new Date().toISOString(), nextKick, teams: out.length, leagues: out }));
console.log(`alerts: ${out.length} teams, ${out.filter((l) => l.must.length || l.gaps.length).length} need a fix`);
