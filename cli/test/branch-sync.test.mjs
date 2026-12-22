import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createBranchSync, loadBranchState } from "../src/branch-sync.mjs";
import { createApi } from "../src/api.mjs";
import { loadConnector, paths, updateConnector } from "../src/config.mjs";
import { createLogger } from "../src/log.mjs";
import { repoAdd, runGit } from "../src/repos.mjs";
import { tempDir, manualClock, fakeFetch, logSink, assertNoCanary, CANARIES } from "../testkit/index.mjs";
import { gitRepo, isolateGit } from "../testkit/git-repo.mjs";

isolateGit();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A home with one checkout (feat, and p1 cut from it) and a sync whose `answers` the relay gives in turn. */
async function setup(t, answers = [{ body: { accepted: true, changed: true } }]) {
  const { dir, cleanup } = tempDir("tangence-branch-sync-");
  t.after(cleanup);
  const home = path.join(dir, "home");
  const repo = gitRepo(path.join(dir, "CANARY-checkout"));
  repo.git("remote", "add", "origin", "git@github.com:acme/app.git");
  repo.git("checkout", "-q", "-b", "CANARY-feat");
  repo.commit();
  repo.git("checkout", "-q", "-b", "CANARY-p1");
  repo.commit();
  const { slot_id } = await repoAdd({ home, dir: repo.dir });
  const fetch = fakeFetch({ "PUT /machine/branches": answers });
  const sink = logSink();
  const log = createLogger({ stream: sink.stream });
  const revoked = [];
  const api = createApi({ relayUrl: "https://relay.example.com", token: CANARIES.token, fetch, log, onRevoked: (c) => revoked.push(c) });
  const clock = manualClock(repo.now());
  const known = [slot_id];
  const gits = [];
  const git = (args, opts) => { gits.push(args[0]); return runGit(args, opts); };
  const make = () => createBranchSync({ api, home, slots: () => known, log, clock, git });
  const sync = make();
  t.after(() => sync.stop());
  /** Time passes, then one pass runs to its end. */
  const pass = async (ms = MINUTE) => { await clock.advance(ms); await sync.tick(); };
  return { dir, home, repo, slot_id, known, fetch, sink, sync, make, clock, pass, gits, revoked, bodies: () => fetch.calls.map((c) => c.body) };
}

test("sent at once, then only when it changed, and every 6 hours; an unchanged minute is a cheap look", async (t) => {
  const s = await setup(t);
  s.sync.start();
  await s.sync.tick();
  assert.equal(s.bodies().length, 1);
  const [body] = s.bodies();
  assert.deepEqual([body.slot_id, body.repo, body.default_branch, body.truncated, body.merged], [s.slot_id, "acme/app", "main", false, []]);
  assert.deepEqual(body.branches.map((b) => [b.name, b.parent, b.parent_source]),
    [["CANARY-p1", "CANARY-feat", "created"], ["CANARY-feat", "main", "created"]]);
  assert.ok(!JSON.stringify(body).includes(s.dir) && !/[0-9a-f]{20}/.test(JSON.stringify(body)));
  s.gits.length = 0;
  await s.pass();
  assert.equal(s.bodies().length, 1);
  assert.deepEqual([...new Set(s.gits)], ["for-each-ref", "worktree"], "the cheap look only");
  s.repo.commit();
  await s.pass();
  assert.deepEqual([s.bodies().length, s.bodies()[1].branches[0].ahead], [2, 2]);
  await s.pass(5 * HOUR);
  assert.equal(s.bodies().length, 2);
  await s.pass(HOUR);
  assert.equal(s.bodies().length, 3, "6 hours unchanged");
  assert.deepEqual(s.bodies()[2], s.bodies()[1]);
  assert.deepEqual(s.sink.events()[0], { time: s.sink.events()[0].time, event: "branches_sent", slot_id: s.slot_id, count: 2, changed: true });
  assertNoCanary(s.sink.lines);
  s.sync.stop();
  assert.deepEqual(s.clock.pending(), []);
});

test("waits for the manifest; a checkout Tangence dropped is sent again when it is back", async (t) => {
  const s = await setup(t);
  s.known.length = 0;
  await s.sync.tick();
  assert.deepEqual([s.bodies().length, s.gits.length], [0, 0]);
  s.known.push(s.slot_id);
  await s.pass();
  assert.equal(s.bodies().length, 1);
  s.known.length = 0;
  await s.pass();
  s.known.push(s.slot_id);
  await s.pass();
  assert.equal(s.bodies().length, 2);
});

test("404 from an older server: one line, then nothing until a restart", async (t) => {
  const s = await setup(t, [{ status: 404, body: { error: "not_found" } }]);
  s.sync.start();
  await s.sync.tick();
  s.repo.commit();
  await s.pass(7 * HOUR);
  assert.equal(s.bodies().length, 1);
  assert.equal(s.sync.stopped(), true);
  assert.deepEqual(s.sink.events().map((e) => e.event), ["api_error", "branches_off"]);
  assert.deepEqual(s.clock.pending(), []);
});

test("401: the token's own signal, and no more sends", async (t) => {
  const s = await setup(t, [{ status: 401, body: { detail: { code: "machine_revoked" } } }]);
  await s.sync.tick();
  await s.pass(7 * HOUR);
  assert.deepEqual([s.bodies().length, s.revoked, s.sync.stopped()], [1, ["machine_revoked"], true]);
});

test("a failed send waits longer each time; a refused report isn't sent again until it changes", async (t) => {
  const down = { status: 502, body: { error: "origin_unreachable" } };
  const ok = { body: { accepted: true, changed: true } };
  const s = await setup(t, [down, down, down, ok, { status: 422, body: { detail: { code: "invalid_branches" } } }, ok]);
  await s.sync.tick();
  const counts = [];
  for (let i = 0; i < 8; i++) { await s.pass(); counts.push(s.bodies().length); }
  assert.deepEqual(counts, [2, 2, 3, 3, 3, 3, 4, 4], "after 1, 2 and 4 minutes");
  s.repo.commit();
  await s.pass();
  await s.pass();
  assert.equal(s.bodies().length, 5, "refused once");
  s.repo.commit();
  await s.pass();
  assert.equal(s.bodies().length, 6);
  assertNoCanary(s.sink.lines);
});

test("branches.json: 0600, carried over a restart, cleaned with its checkout, and a corrupt one starts again", async (t) => {
  const s = await setup(t);
  await s.sync.tick();
  const file = paths(s.home).branches;
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(loadBranchState(s.home)[s.slot_id].branches).sort(), ["CANARY-feat", "CANARY-p1"]);
  s.sync.stop();
  // Merged and deleted while the connector was off.
  s.repo.git("checkout", "-q", "CANARY-feat");
  s.repo.git("merge", "-q", "--no-ff", "--no-edit", "CANARY-p1");
  s.repo.git("branch", "-d", "CANARY-p1");
  const next = s.make();
  await next.tick();
  assert.deepEqual(s.bodies().at(-1).merged.map((m) => [m.name, m.parent]), [["CANARY-p1", "CANARY-feat"]]);
  // A checkout whose folder is gone for a while (a disk that isn't mounted) keeps its state.
  fs.renameSync(s.repo.dir, `${s.repo.dir}-away`);
  await next.tick();
  assert.equal(loadBranchState(s.home)[s.slot_id].merged.length, 1);
  updateConnector(s.home, (cfg) => { cfg.slots["s_" + "ab".repeat(6)] = cfg.slots[s.slot_id]; delete cfg.slots[s.slot_id]; return cfg; });
  s.known[0] = Object.keys(loadConnector(s.home).slots)[0];
  await next.tick();
  assert.deepEqual(loadBranchState(s.home), {}, "the removed checkout's state goes");
  fs.writeFileSync(file, "{ not json");
  assert.deepEqual(loadBranchState(s.home), {});
  next.stop();
});
