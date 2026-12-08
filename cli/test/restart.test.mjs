import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { createRunsStore, pidStartTime, sameProcess, RETENTION_MS } from "../src/runs-store.mjs";
import { isAlive } from "../src/spawn.mjs";
import { tempDir, ids, assertNoCanary } from "../testkit/index.mjs";
import { harness, claimRun, until } from "../testkit/runner-harness.mjs";

const linux = process.platform === "linux";
const types = (posted) => posted.map((p) => p.type);

/** The pid of a process that has exited (and been reaped). */
function deadPid() {
  const r = spawnSync(process.execPath, ["-e", ""]);
  assert.ok(!isAlive(r.pid));
  return r.pid;
}

function writeRecord(store, fields) {
  return store.create({ adapter: "fake", kind: "batch", status: "running", ...fields });
}

test("a live agent is re-attached by a new runner and its end reported", { skip: process.platform === "win32" }, async (t) => {
  const run = claimRun("a1");
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], script: { lines: [
    { line: { type: "status", status: "running" } },
    { delay_ms: 700, line: { type: "result", ok: true } }] } });
  await h.runner.start();
  await h.runner.claim();
  await until(() => types(h.posted).includes("running"), { what: "running" });
  h.runner.stop(); // the connector restarts; the agent keeps running
  const rec = h.store.read(run.run_id);
  assert.equal(rec.final, false);
  assert.ok(isAlive(rec.pid), "the agent outlived its connector");
  if (linux) assert.match(rec.pid_started, /^\d+$/);
  const before = h.posted.length;

  const second = h.make();
  t.after(() => second.stop());
  await second.start();
  assert.equal(second.running(), 1, "adopted");
  assert.deepEqual(second.active(), [run.run_id]);
  await second.idle();
  assert.deepEqual(types(h.posted), ["starting", "running", "succeeded"]);
  assert.equal(h.posted.length, before + 1, "only the end, posted by the new runner");
  assert.ok(!isAlive(rec.pid));
  assert.ok(h.sink.events().some((e) => e.event === "run_reattached" && e.run_id === run.run_id));
  assertNoCanary(h.sink.lines);
});

test("a dead pid with a final line is finished from its output; one without is connector_restarted", async (t) => {
  const done = ids.run("b1");
  const lost = ids.run("b2");
  const claimed = ids.run("b3");
  const h = harness(t, { eventRoutes: { [done]: [{ status: 200, body: {} }], [lost]: [{ status: 200, body: {} }],
    [claimed]: [{ status: 200, body: {} }] } });
  writeRecord(h.store, { run_id: done, pid: deadPid(), pid_started: "1", external: { session_id: "x" } });
  fs.writeFileSync(h.store.outPath(done), '{"type":"system","subtype":"init"}\n{"type":"result","ok":true}\n');
  writeRecord(h.store, { run_id: lost, pid: deadPid(), pid_started: "1", external: { session_id: "y" } });
  fs.writeFileSync(h.store.outPath(lost), '{"type":"system","subtype":"init"}\n');
  writeRecord(h.store, { run_id: claimed, status: "claimed" }); // crashed before the agent started
  await h.runner.start();
  await h.runner.idle();
  const by = (id) => h.posted.filter((p) => p.run_id === id).map((p) => [p.type, p.error_code]);
  assert.deepEqual(by(done), [["succeeded", undefined]]);
  assert.deepEqual(by(lost), [["failed", "connector_restarted"]]);
  assert.deepEqual(by(claimed), [["failed", "connector_restarted"]]);
  assert.equal(h.runner.running(), 0);
  assert.deepEqual(h.store.listOpen(), []);
});

test("a reused pid with another start time is not adopted", { skip: !linux }, async (t) => {
  const runId = ids.run("c1");
  const h = harness(t, { eventRoutes: { [runId]: [{ status: 200, body: {} }] } });
  // This test's own process is alive, but it isn't the agent the record names.
  writeRecord(h.store, { run_id: runId, pid: process.pid, pid_started: "123", external: { session_id: "z" } });
  fs.writeFileSync(h.store.outPath(runId), '{"type":"system","subtype":"init"}\n');
  await h.runner.start();
  await h.runner.idle();
  assert.deepEqual(h.posted.map((p) => [p.type, p.error_code]), [["failed", "connector_restarted"]]);
  assert.ok(!h.sink.events().some((e) => e.event === "run_reattached"));
});

test("events queued by a stopped connector are posted, in order, by the next one", async (t) => {
  const runId = ids.run("d1");
  const h = harness(t, { eventRoutes: { [runId]: [{ status: 200, body: {} }] } });
  writeRecord(h.store, { run_id: runId, status: "succeeded", final: true, pending_events: [
    { type: "running", at: "2026-12-08T10:00:00.000Z", session_key: "fake:x", links: [], resume_command: null },
    { type: "succeeded", at: "2026-12-08T10:01:00.000Z" }] });
  await h.runner.start();
  assert.deepEqual(h.runner.active(), [runId], "reported as active until its events are posted");
  await h.runner.idle();
  assert.deepEqual(types(h.posted), ["running", "succeeded"]);
  assert.deepEqual(h.store.read(runId).pending_events, []);
});

test("run files older than 7 days are pruned; newer ones and open runs stay", (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  let now = Date.parse("2026-12-08T10:00:00Z");
  const store = createRunsStore({ dir, now: () => now });
  const old = ids.run("e1");
  const fresh = ids.run("e2");
  const kept = ids.run("e3");
  for (const id of [old, fresh, kept]) {
    store.create({ run_id: id, final: true });
    fs.writeFileSync(store.outPath(id), "x\n");
  }
  const past = new Date(Date.now() - RETENTION_MS - 60_000);
  for (const id of [old, kept]) {
    fs.utimesSync(store.file(id), past, past);
    fs.utimesSync(store.outPath(id), past, past);
  }
  now = Date.now();
  assert.equal(store.prune({ keep: new Set([kept]) }), 2);
  assert.deepEqual(fs.readdirSync(dir).sort(), [`${fresh}.json`, `${fresh}.out`, `${kept}.json`, `${kept}.out`].sort());
  fs.writeFileSync(`${dir}/notes.txt`, "not a run file");
  assert.equal(store.prune({ keep: new Set([kept]) }), 0, "only run files are touched");
  assert.ok(fs.existsSync(`${dir}/notes.txt`));
});

test("pid start time: stable for one process, absent for a dead one; sameProcess checks both", { skip: !linux }, () => {
  const mine = pidStartTime(process.pid);
  assert.match(mine, /^\d+$/);
  assert.equal(pidStartTime(process.pid), mine);
  assert.equal(pidStartTime(deadPid()), null);
  assert.equal(pidStartTime(-1), null);
  assert.equal(sameProcess({ pid: process.pid, pid_started: mine }), true);
  assert.equal(sameProcess({ pid: process.pid, pid_started: "1" }), false);
  assert.equal(sameProcess({ pid: deadPid(), pid_started: mine }), false);
  // A command with spaces and ")" in field 2 doesn't shift the fields.
  const stat = "42 (a) b (c)) S " + Array.from({ length: 30 }, (_, i) => String(i + 4)).join(" ");
  assert.equal(pidStartTime(42, { platform: "linux", readFile: () => stat }), "22");
  assert.equal(pidStartTime(42, { platform: "darwin", execFile: () => "Tue Dec  8 10:00:00 2026\n" }),
    "Tue Dec  8 10:00:00 2026");
  assert.equal(pidStartTime(42, { platform: "win32" }), null);
});

test("store: bad run ids are refused; a corrupt record reads as missing", (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const store = createRunsStore({ dir });
  assert.throws(() => store.file("../etc/passwd"), /bad run id/);
  const id = ids.run("f1");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(store.file(id), "{not json");
  assert.equal(store.read(id), null);
  assert.deepEqual(store.listOpen(), []);
});
