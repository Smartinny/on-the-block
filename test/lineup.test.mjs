import test from "node:test";
import assert from "node:assert/strict";
import { planTeam, leaguePoints, changeText } from "../src/lineup.js";

const T = (h) => Date.UTC(2026, 11, 6, h); // kickoff hour on game day
const games = {
  KC: { kick: T(1), state: "pre", opp: "LAR", home: 0 }, LAR: { kick: T(1), state: "pre", opp: "KC", home: 1 },
  BUF: { kick: T(18), state: "pre", opp: "NE", home: 0 }, NE: { kick: T(18), state: "pre", opp: "BUF", home: 1 },
  SF: { kick: T(21), state: "pre", opp: "NYG", home: 0 }, NYG: { kick: T(21), state: "pre", opp: "SF", home: 1 },
  SEA: { kick: T(25), state: "pre", opp: "DAL", home: 1 }, DAL: { kick: T(25), state: "pre", opp: "SEA", home: 0 },
};
// pts_ppr-style projections: one stat "pp" scored 1:1 so points are easy to read.
const scoring = { pp: 1 };
const P = {};
const add = (id, pos, team, pts, inj = null) => (P[id] = { stats: { pp: pts }, player: { first_name: id, last_name: "", position: pos, team, injury_status: inj } });
const league = (positions) => ({ league_id: "L", name: "Test", roster_positions: positions, scoring_settings: scoring, settings: {} });
const plan = (positions, starters, bench, extra = {}) =>
  planTeam({ league: league(positions), roster: { starters, players: [...starters, ...bench] }, projections: P, games, ...extra });

add("qb1", "QB", "BUF", 20); add("qb2", "QB", "SF", 15); add("qbOut", "QB", "NE", 18, "Out");
add("rbEarly", "RB", "KC", 12); add("rbBye", "RB", "IND", 14); add("rbLate", "RB", "SEA", 11); add("rbMid", "RB", "BUF", 10.6);
add("wrEarly", "WR", "LAR", 13); add("wrLate", "WR", "DAL", 14); add("wrMid", "WR", "NYG", 9);
add("te1", "TE", "SF", 8);

test("league points skip pts_ keys", () => {
  assert.equal(leaguePoints({ rec: 5, rec_yd: 60, pts_ppr: 99 }, { rec: 1, rec_yd: 0.1, pts_ppr: 1 }), 11);
});

test("a starter on bye is replaced (must)", () => {
  const r = plan(["QB", "RB", "WR", "BN"], ["qb1", "rbBye", "wrEarly"], ["rbLate"]);
  assert.equal(r.changes.length, 1);
  assert.equal(r.changes[0].kind, "must");
  assert.equal(r.changes[0].in.id, "rbLate");
});

test("small edges don't churn the lineup", () => {
  const r = plan(["QB", "RB", "WR"], ["qb1", "rbMid", "wrEarly"], ["rbLate"]); // 11 vs 10.6
  assert.equal(r.changes.length, 0);
});

test("late game goes to FLEX, early game to the fixed slot", () => {
  const r = plan(["QB", "WR", "FLEX"], ["qb1", "wrLate", "wrEarly"], []);
  assert.deepEqual(r.target, ["qb1", "wrEarly", "wrLate"]);
  assert.equal(r.moves.length, 2);
});

test("locked players never move", () => {
  const g = { ...games, DAL: { ...games.DAL, state: "in" } };
  const r = planTeam({ league: league(["QB", "WR", "FLEX"]), roster: { starters: ["qb1", "wrLate", "wrEarly"], players: ["qb1", "wrLate", "wrEarly"] }, projections: P, games: g });
  assert.deepEqual(r.target, ["qb1", "wrLate", "wrEarly"]);
});

test("superflex prefers a playing QB over a slightly better RB", () => {
  const r = plan(["QB", "RB", "SUPER_FLEX"], ["qb1", "rbEarly", "wrMid"], ["qb2", "wrLate"]);
  assert.equal(r.target[2], "qb2");
});

test("pinned player stays in", () => {
  const r = plan(["QB", "RB"], ["qb1", "rbMid"], ["rbEarly"], { pins: new Set(["rbMid"]) });
  assert.equal(r.changes.length, 0);
});

test("QB ruled out is replaced by bench QB in a 1QB league", () => {
  const r = plan(["QB", "RB"], ["qbOut", "rbEarly"], ["qb2"]);
  assert.equal(r.changes[0].in.id, "qb2");
  assert.equal(r.changes[0].kind, "must");
});

test("gap reported when bench can't cover a bye", () => {
  const r = plan(["QB", "RB"], ["qb1", "rbBye"], ["wrMid"]);
  assert.equal(r.gaps.length, 1);
  assert.equal(r.gaps[0].slot, "RB");
});

test("change text lists the final lineup", () => {
  const r = plan(["QB", "RB", "BN"], ["qb1", "rbBye"], ["rbLate"]);
  const t = changeText([{ league: league([]), plan: r }], 13);
  assert.match(t, /rbLate in for rbBye/);
  assert.match(t, /final: QB qb1/);
});
