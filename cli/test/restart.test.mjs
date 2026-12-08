import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRunsStore, pidStartTime, sameProcess, RETENTION_MS } from "../src/runs-store.mjs";
import { isAlive } from "../src/spawn.mjs";
import { tempDir, ids, assertNoCanary } from "../testkit/index.mjs";
import { createFakeAdapter } from "../src/adapters/fake.mjs";
import { createRegistry } from "../src/adapters/index.mjs";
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

// ---- 04.R ---------------------------------------------------------------------------------------------------------

const posix = process.platform !== "win32";
const killAll = (pids) => { for (const pid of pids) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } } };

test("a connector stopped inside adapter.start still gets `starting` posted, first, by the next one (#2)", { skip: !posix }, async (t) => {
  const run = claimRun("e5");
  const fake = createFakeAdapter({ pollMs: 10, graceMs: 200, script: { lines: [
    { delay_ms: 300, line: { type: "status", status: "running" } }, { delay_ms: 20, line: { type: "result", ok: true } }] } });
  const pids = [];
  let first;
  const slow = { ...fake, start: async (r, ctx) => { const s = await fake.start(r, ctx); pids.push(s.pid); first.stop(); return s; } };
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [slow] });
  t.after(() => killAll(pids));
  first = h.runner;
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  assert.equal(pids.length, 1);
  assert.deepEqual(h.posted, [], "the stopped connector posts nothing");
  const rec = h.store.read(run.run_id);
  assert.equal(rec.starting_queued, true);
  assert.deepEqual(rec.pending_events.map((e) => e.type), ["starting"], "queued in the run file");
  const second = h.make();
  t.after(() => second.stop());
  await second.start();
  await second.idle();
  assert.deepEqual(types(h.posted), ["starting", "running", "succeeded"]);
});

test("the pid is in the run file before start resolves: a connector that dies there is adopted, with `starting` (#6, #2)", { skip: !posix }, async (t) => {
  const run = claimRun("e6");
  const fake = createFakeAdapter({ pollMs: 10, graceMs: 200, script: { lines: [
    { delay_ms: 300, line: { type: "status", status: "running" } }, { delay_ms: 20, line: { type: "result", ok: true } }] } });
  const pids = [];
  let spawned;
  const spawnedP = new Promise((r) => { spawned = r; });
  // The agent exists (onSpawn ran) but start never returns: the connector "crashes" in that window.
  const hangs = { ...fake, start: async (r, ctx) => { const s = await fake.start(r, ctx); pids.push(s.pid); spawned(); return new Promise(() => {}); } };
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [hangs] });
  t.after(() => killAll(pids));
  await h.runner.start();
  await h.runner.claim();
  await spawnedP;
  h.runner.stop();
  const rec = h.store.read(run.run_id);
  assert.equal(rec.status, "starting");
  assert.equal(rec.pid, pids[0]);
  if (linux) assert.match(rec.pid_started, /^\d+$/);
  assert.match(rec.external.session_id, /^[0-9a-f-]{36}$/);
  assert.equal(rec.starting_queued, false);
  const second = h.make({ registry: createRegistry([fake]) });
  t.after(() => second.stop());
  await second.start();
  assert.equal(second.running(), 1, "adopted, not reported connector_restarted");
  await second.idle();
  assert.deepEqual(types(h.posted), ["starting", "running", "succeeded"]);
  assert.equal(h.posted[0].external.session_id, rec.external.session_id);
});

test("our live agent that can't be adopted (no adapter for it now) is stopped, not left running (#6)", { skip: !posix }, async (t) => {
  const run = claimRun("e7");
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }],
    script: { lines: [{ line: { type: "status", status: "running" } }], linger_ms: 30_000 } });
  await h.runner.start();
  await h.runner.claim();
  await until(() => types(h.posted).includes("running"), { what: "running" });
  h.runner.stop();
  const pid = h.pids[0];
  assert.ok(isAlive(pid));
  const second = h.make({ registry: createRegistry([]) });
  t.after(() => second.stop());
  await second.start();
  await second.idle();
  await until(() => !isAlive(pid), { what: "agent stopped" });
  assert.deepEqual(h.posted.map((p) => [p.type, p.error_code]).at(-1), ["failed", "connector_restarted"]);
  assert.ok(h.sink.events().some((e) => e.event === "run_unadoptable_stopped" && e.run_id === run.run_id));
});

test("a reused pid is logged and never signalled (#6)", { skip: !linux }, async (t) => {
  const runId = ids.run("e8");
  const h = harness(t, { eventRoutes: { [runId]: [{ status: 200, body: {} }] } });
  const signals = [];
  writeRecord(h.store, { run_id: runId, pid: process.pid, pid_started: "123", external: { session_id: "z" } });
  const r = h.make({ signalAgent: (pid, sig) => { signals.push([pid, sig]); return true; } });
  t.after(() => r.stop());
  await r.start();
  await r.idle();
  assert.deepEqual(signals, []);
  assert.ok(h.sink.events().some((e) => e.event === "run_pid_reused" && e.run_id === runId));
});

test("a live pid with no recorded start time is never signalled: it may be reused", { skip: !linux }, async (t) => {
  const runId = ids.run("e9");
  const h = harness(t, { eventRoutes: { [runId]: [{ status: 200, body: {} }] } });
  const signals = [];
  writeRecord(h.store, { run_id: runId, pid: process.pid, pid_started: null, external: { session_id: "z" } });
  const r = h.make({ registry: createRegistry([]), signalAgent: (pid, sig) => { signals.push([pid, sig]); return true; } });
  t.after(() => r.stop());
  await r.start();
  await r.idle();
  assert.deepEqual(signals, []);
  assert.ok(h.sink.events().some((e) => e.event === "run_unadoptable_unverified" && e.run_id === runId));
});

test("macOS start time is read in the C locale, so a terminal's locale and the service's agree (#6)", () => {
  const calls = [];
  const execFile = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return "Tue Dec  8 10:00:00 2026\n"; };
  assert.equal(pidStartTime(4242, { platform: "darwin", execFile }), "Tue Dec  8 10:00:00 2026");
  assert.deepEqual(calls[0].args, ["-o", "lstart=", "-p", "4242"]);
  assert.equal(calls[0].opts.env.LC_ALL, "C");
});

test("a run's .last file (Codex's last message) is pruned with its run", (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const store = createRunsStore({ dir, now: () => Date.now() });
  const id = ids.run("e4");
  store.create({ run_id: id, final: true });
  const last = path.join(dir, `${id}.last`);
  fs.writeFileSync(last, "plan\n");
  const past = new Date(Date.now() - RETENTION_MS - 60_000);
  for (const f of [store.file(id), last]) fs.utimesSync(f, past, past);
  assert.equal(store.prune(), 2);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("a re-attached headless agent keeps its checkout: a run claimed after the restart for it is held (05 #2)",
  { skip: process.platform === "win32" }, async (t) => {
    const a = claimRun("5a");
    const b = claimRun("5b");
    const h = harness(t, { claims: [{ runs: [a] }, { runs: [b] }, { runs: [] }], script: (run) => (run.id === a.run_id
      ? { lines: [{ line: { type: "status", status: "running" } }, { delay_ms: 700, line: { type: "result", ok: true } }] }
      : { lines: [{ line: { type: "result", ok: true } }] }) });
    const first = h.make({ exclusiveAdapters: ["fake"] });
    await first.start();
    await first.claim();
    await until(() => types(h.posted).includes("running"), { what: "running" });
    first.stop();
    assert.equal(h.store.read(a.run_id).slot_id, a.slot_id, "the slot is in the run file");

    const second = h.make({ exclusiveAdapters: ["fake"] });
    t.after(() => second.stop());
    await second.start();
    await second.claim();
    await until(() => h.sink.events().some((e) => e.event === "run_held" && e.run_id === b.run_id), { what: "b held" });
    await second.idle();
    const order = h.posted.map((p) => `${p.run_id === a.run_id ? "a" : "b"}:${p.type}`);
    assert.ok(order.indexOf("a:succeeded") < order.indexOf("b:starting"), order.join(" "));
  });
