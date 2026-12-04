// Lineup data job: this week's kickoff times (ESPN) and Sleeper projections.
// Runs in GitHub Actions on a schedule around kickoffs. Writes data/lineups/*.json.
// The page tries Sleeper live first and falls back to these files.

import { mkdir, writeFile } from "node:fs/promises";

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
