// Lineup data job: this week's kickoff times (ESPN) and Sleeper projections.
// Runs in GitHub Actions on a schedule around kickoffs. Writes data/lineups/*.json.
// The page tries Sleeper live first and falls back to these files.

import { mkdir, writeFile } from "node:fs/promises";
import { planTeam, isBestBall } from "../src/lineup.js";

const getJSON = async (url) => {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
};

// ESPN uses a few different team codes from Sleeper.
const FIX = { WSH: "WAS", JAC: "JAX", LA: "LAR" };
const code = (a) => FIX[a] ?? a;

const state = await getJSON("https://api.sleeper.app/v1/state/nfl");
const season = state.season;
const week = state.season_type === "regular" ? state.week : state.display_week ?? state.week;
const type = state.season_type === "post" ? 3 : 2;
await mkdir("data/lineups", { recursive: true });

// Kickoffs
const sb = await getJSON(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?seasontype=${type}&week=${week}&dates=${season}`);
const games = {};
for (const e of sb.events ?? []) {
  const c = e.competitions?.[0];
  if (!c) continue;
  const [a, b] = c.competitors;
  for (const [me, them] of [[a, b], [b, a]]) {
    games[code(me.team.abbreviation)] = { kick: Date.parse(e.date), opp: code(them.team.abbreviation), home: me.homeAway === "home" ? 1 : 0 };
  }
}
if (Object.keys(games).length < 20) throw new Error(`schedule: only ${Object.keys(games).length} teams for week ${week}`);
await writeFile("data/lineups/schedule.json", JSON.stringify({ season, week, updated: new Date().toISOString(), games }));
console.log(`schedule: week ${week}, ${Object.keys(games).length / 2} games`);

// Projections (stat lines, so each league's own scoring applies)
const pos = ["QB", "RB", "WR", "TE", "K", "DEF"].map((p) => `position[]=${p}`).join("&");
const rows = await getJSON(`https://api.sleeper.com/projections/nfl/${season}/${week}?season_type=regular&${pos}`);
const p = {};
for (const r of rows) {
  if (!r.player_id || !r.stats) continue;
  const stats = {};
  for (const [k, v] of Object.entries(r.stats)) {
    if (typeof v === "number" && v !== 0 && !k.includes("adp") && !k.startsWith("pts_") && k !== "gp") stats[k] = Math.round(v * 100) / 100;
  }
  const pl = r.player ?? {};
  p[r.player_id] = { stats, team: r.team ?? pl.team ?? null, player: { first_name: pl.first_name, last_name: pl.last_name, position: pl.position, team: pl.team ?? r.team, injury_status: pl.injury_status ?? null } };
}
await writeFile("data/lineups/projections.json", JSON.stringify({ season, week, updated: new Date().toISOString(), p }));
console.log(`projections: ${Object.keys(p).length} players`);

// Alerts for the Lineup Lock iPhone widget: which of my teams need a fix, per league.
// Same engine as the Lineups page. A league that fails is skipped, never the whole file.
const USER = process.env.SLEEPER_USER || "Smartinny";
const S = "https://api.sleeper.app/v1";
const now = Date.now();
const live = Object.fromEntries(Object.entries(games).map(([t, g]) => [t, { ...g, state: now >= g.kick ? "in" : "pre" }]));
const kicks = Object.values(games).map((g) => g.kick).filter((k) => k > now);
const alerts = { week, nextKick: kicks.length ? Math.min(...kicks) : null, updated: new Date().toISOString(), teams: 0, leagues: [] };
try {
  const user = await getJSON(`${S}/user/${encodeURIComponent(USER)}`);
  if (!user?.user_id) throw new Error(`no Sleeper user ${USER}`);
  const leagues = (await getJSON(`${S}/user/${user.user_id}/leagues/nfl/${season}`)).filter((l) => l.status === "in_season" && !isBestBall(l));
  for (const league of leagues) {
    try {
      const rosters = await getJSON(`${S}/league/${league.league_id}/rosters`);
      const roster = rosters.find((r) => r.owner_id === user.user_id || (r.co_owners ?? []).includes(user.user_id));
      if (!roster) continue;
      alerts.teams++;
      const plan = planTeam({ league, roster, projections: p, games: live });
      const must = plan.changes.filter((c) => c.kind === "must" && c.in).map((c) => ({ out: c.out.name, in: c.in.name, why: c.out.why, slot: c.slot, gain: c.gain }));
      const gaps = plan.gaps.map((g) => ({ slot: g.slot, why: g.p.why ?? "empty", out: g.p.name }));
      const up = plan.changes.filter((c) => c.kind === "upgrade" && c.in && c.gain >= 1).map((c) => ({ out: c.out.name, in: c.in.name, gain: c.gain }));
      alerts.leagues.push({ id: league.league_id, name: league.name.trim(), must, gaps, up });
    } catch (e) { console.log(`alerts: skipped ${league.name}: ${e.message}`); }
  }
} catch (e) { console.log(`alerts: ${e.message}`); }
// Leagues that need a fix first, then upgrades.
alerts.leagues.sort((a, b) => (b.must.length + b.gaps.length > 0) - (a.must.length + a.gaps.length > 0) || b.up.length - a.up.length);
await writeFile("data/lineups/alerts.json", JSON.stringify(alerts));
console.log(`alerts: ${alerts.teams} teams, ${alerts.leagues.filter((l) => l.must.length + l.gaps.length).length} to fix`);
