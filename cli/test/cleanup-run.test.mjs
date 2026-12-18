// A cleanup run in the runner (brief 05 steps 5 to 7): every adapter runs it (git through Claude Code's read-only
// tool, else the shell), its caps reach the prompt and the adapter, and `wall_minutes` is a hard stop, kept across a
// connector restart.
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeAdapter } from "../src/adapters/fake.mjs";
import { openView, closeView, sweepViews } from "../src/triage-view.mjs";
import { isAlive } from "../src/spawn.mjs";
import { CLEANUP_WALL_MINUTES } from "../src/runner.mjs";
import { LINES } from "../src/prompt.mjs";
import { harness, claimRun, until } from "../testkit/runner-harness.mjs";
import { assertNoCanary } from "../testkit/index.mjs";

const posix = process.platform !== "win32";
const types = (posted) => posted.map((p) => p.type);
const LIMITS = { max_deep_checks: 7, max_turns: 120, wall_minutes: 1 };
const cleanupRun = (pair, over = {}) => claimRun(pair, { kind: "cleanup", batch_id: null, task_ids: [], plan_mode: false,
  limits: LIMITS, ...over });
const LINGER = { lines: [{ line: { type: "status", status: "running" } }], linger_ms: 30_000 };

/** The fake adapter, saying it holds a session to read-only git (as Claude Code does), recording each start. */
function gitAdapter(script) {
  const fake = createFakeAdapter({ pollMs: 10, graceMs: 200, script });
  const starts = [];
  const adapter = { ...fake, readOnlyGit: true, start: async (run, ctx) => {
    const s = await fake.start(run, ctx);
    starts.push({ run, ctx, pid: s.pid });
    return s;
  } };
  return { adapter, starts };
}

function spyViews() {
  const opened = [];
  return { opened, views: { openView: async (o) => { opened.push(o.runId); return openView(o); }, closeView, sweepViews } };
}

/**
 * Views that always open (the harness checkout isn't a git repo, so the real `openView` gives null): a folder per
 * run under the connector home, as a fetched `main`. `fail: true`: never opens, as when the fetch and the add fail.
 */
function stubViews({ fail = false } = {}) {
  const opened = [];
  const closed = [];
  return { opened, closed, views: {
    openView: async ({ home, runId }) => {
      opened.push(runId);
      if (fail) return null;
      const dir = path.join(home, "views-stub", runId);
      fs.mkdirSync(dir, { recursive: true });
      return { path: dir, branch: "main", commit: "0".repeat(40), fetched: true };
    },
    closeView: async ({ runId }) => { closed.push(runId); },
    sweepViews: async () => {},
  } };
}

test("cleanup runs on every adapter: Codex and T3 Code start it in the view, git in the shell, the safety line",
  { skip: !posix }, async (t) => {
    for (const [i, kind] of ["codex", "t3_code"].entries()) {
      const fake = createFakeAdapter({ kind, pollMs: 10, graceMs: 200 });
      const starts = [];
      const adapter = { ...fake, start: async (run, ctx) => {
        const s = await fake.start(run, ctx);
        starts.push({ run, ctx });
        return s;
      } };
      assert.notEqual(adapter.readOnlyGit, true);
      const run = cleanupRun(`f${i}`, { note: null, target: { ...cleanupRun("x").target, adapter: kind } });
      const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [adapter] });
      const spy = stubViews();
      const runner = h.make({ views: spy.views });
      t.after(() => runner.stop());
      await runner.start();
      await runner.claim();
      await runner.idle();
      assert.deepEqual(types(h.posted), ["starting", "running", "succeeded"], kind);
      assert.equal(starts.length, 1, kind);
      const { ctx } = starts[0];
      assert.deepEqual(spy.opened, [run.run_id], `${kind}: a view, as for triage`);
      assert.equal(ctx.workdir, path.join(h.home, "views-stub", run.run_id), `${kind}: the view, not the checkout`);
      assert.ok(ctx.prompt.includes(LINES.cleanupGitShell), `${kind}: git in the shell`);
      assert.ok(!ctx.prompt.includes(LINES.cleanupGit), `${kind}: no git tool named`);
      assert.match(ctx.prompt, /with a shell, `git branch -r` lists the remote ones/);
      assert.ok(ctx.prompt.includes(LINES.safety), `${kind}: the safety line`);
      assert.ok(!h.sink.events().some((e) => e.event === "run_kind_unsupported"));
      assertNoCanary(h.sink.lines);
    }
  });

test("cleanup on an adapter with read-only git: the caps reach the prompt and the adapter, `ask` at most, its view",
  { skip: !posix }, async (t) => {
    const { adapter, starts } = gitAdapter();
    const run = cleanupRun("e2", { note: null });
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [adapter] });
    const spy = stubViews();
    const runner = h.make({ views: spy.views });
    t.after(() => runner.stop());
    await runner.start();
    await runner.claim();
    await runner.idle();
    assert.deepEqual(types(h.posted), ["starting", "running", "succeeded"]);
    assert.equal(starts.length, 1);
    const { run: got, ctx } = starts[0];
    assert.deepEqual(got.limits, LIMITS, "max_turns goes to the adapter with the run");
    assert.equal(got.target.autonomy, "ask", "read-only: never above ask");
    assert.deepEqual(spy.opened, [run.run_id], "a view is asked for, as for triage");
    assert.equal(ctx.workdir, path.join(h.home, "views-stub", run.run_id), "the agent reads the view, not the checkout");
    assert.match(ctx.prompt, /^Clean up project `[0-9a-z]+` with the Tangence cleanup skill\. Read code, never edit it\./);
    assert.match(ctx.prompt, /Deep checks: at most 7 this run/);
    assert.ok(ctx.prompt.includes(LINES.cleanupGit), "readOnlyGit: the `git` tool, no shell");
    assert.ok(!ctx.prompt.includes(LINES.cleanupGitShell));
    assert.match(ctx.prompt, new RegExp(`one \`cleanup_tasks\` call with run_id \`${run.run_id}\``));
    const rec = h.store.read(run.run_id);
    assert.equal(rec.kind, "cleanup");
    assert.equal(rec.plan_headless, false);
    assert.ok(Number.isFinite(rec.wall_deadline), "the hard stop is in the run file");
    assert.equal(rec.wall_timed_out, undefined, "it ended in time");
  });

test("wall_minutes is a hard stop: the agent is cancelled and the run fails timed_out/wall_time", { skip: !posix },
  async (t) => {
    const { adapter, starts } = gitAdapter(LINGER);
    const run = cleanupRun("e3");
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [adapter] });
    const runner = h.make({ wallMinuteMs: 300, views: stubViews().views });
    t.after(() => runner.stop());
    const started = Date.now();
    await runner.start();
    await runner.claim();
    await until(() => types(h.posted).includes("running"), { what: "running" });
    await runner.idle();
    assert.ok(Date.now() - started >= 250, "not before its time");
    assert.deepEqual(types(h.posted), ["starting", "running", "failed"]);
    const end = h.posted.at(-1);
    assert.equal(end.error_code, "timed_out");
    assert.equal(end.detail_code, "wall_time");
    assert.equal(h.store.read(run.run_id).wall_timed_out, true);
    await until(() => !isAlive(starts[0].pid), { what: "the agent stopped" });
    assert.ok(h.sink.events().some((e) => e.event === "run_wall_time" && e.run_id === run.run_id));
    assertNoCanary(h.sink.lines);
  });

test("the hard stop holds across a connector restart: the next runner keeps the deadline", { skip: !posix },
  async (t) => {
    const { adapter, starts } = gitAdapter(LINGER);
    const run = cleanupRun("e4");
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [adapter] });
    const views = stubViews().views;
    const first = h.make({ wallMinuteMs: 600, views });
    await first.start();
    await first.claim();
    await until(() => types(h.posted).includes("running"), { what: "running" });
    first.stop(); // the agent keeps running
    const deadline = h.store.read(run.run_id).wall_deadline;
    assert.ok(isAlive(starts[0].pid));

    const second = h.make({ wallMinuteMs: 60_000, views }); // its own minute is long: the stored deadline decides
    t.after(() => second.stop());
    await second.start();
    assert.equal(second.running(), 1, "adopted");
    await second.idle();
    assert.ok(Date.now() >= deadline - 20);
    assert.equal(h.posted.at(-1).type, "failed");
    assert.equal(h.posted.at(-1).error_code, "timed_out");
    assert.equal(h.posted.at(-1).detail_code, "wall_time");
    await until(() => !isAlive(starts[0].pid), { what: "the agent stopped" });
  });

test("other kinds are unchanged: no limits, no deadline; a batch still works the owner's checkout", { skip: !posix },
  async (t) => {
    const { adapter, starts } = gitAdapter();
    const batch = claimRun("e5");
    const triage = claimRun("e6", { kind: "triage", batch_id: null });
    const h = harness(t, { claims: [{ runs: [batch, triage] }, { runs: [] }], adapters: [adapter] });
    const runner = h.make({ wallMinuteMs: 1 });
    t.after(() => runner.stop());
    await runner.start();
    await runner.claim();
    await runner.idle();
    for (const r of [batch, triage]) {
      assert.deepEqual(types(h.posted.filter((p) => p.run_id === r.run_id)), ["starting", "running", "succeeded"], r.kind);
      assert.equal(h.store.read(r.run_id).wall_deadline, undefined, r.kind);
    }
    const b = starts.find((s) => s.run.kind === "batch");
    assert.equal(b.ctx.workdir ?? b.ctx.checkout, b.ctx.checkout);
    assert.equal(b.run.target.autonomy, "auto");
    assert.ok(!b.ctx.prompt.includes("Deep checks") && !b.ctx.prompt.includes("tangence-git"));
  });

test("no view, no cleanup: failed agent_error/no_view, nothing started; triage still falls back to the checkout",
  { skip: !posix }, async (t) => {
    const { adapter, starts } = gitAdapter();
    const run = cleanupRun("e7");
    const triage = claimRun("e8", { kind: "triage", batch_id: null });
    const h = harness(t, { claims: [{ runs: [run, triage] }, { runs: [] }], adapters: [adapter] });
    const spy = stubViews({ fail: true });
    const runner = h.make({ views: spy.views });
    t.after(() => runner.stop());
    await runner.start();
    await runner.claim();
    await runner.idle();
    assert.deepEqual(h.posted.filter((p) => p.run_id === run.run_id).map(({ at, ...p }) => p),
      [{ run_id: run.run_id, type: "failed", error_code: "agent_error", detail_code: "no_view" }]);
    assert.deepEqual(starts.map((s) => s.run.kind), ["triage"], "only the triage started");
    assert.equal(starts[0].ctx.workdir, h.checkout, "triage reads the checkout as it is");
    assert.deepEqual(types(h.posted.filter((p) => p.run_id === triage.run_id)), ["starting", "running", "succeeded"]);
    assert.ok(h.sink.events().some((e) => e.event === "run_start_failed" && e.run_id === run.run_id
      && e.detail_code === "no_view"));
    assertNoCanary(h.sink.lines);
  });

test("a cleanup without wall_minutes still has a hard stop: 60 minutes, in the run file from the spawn on",
  { skip: !posix }, async (t) => {
    const seen = [];
    const { adapter } = gitAdapter();
    const run = cleanupRun("e9", { limits: { max_deep_checks: 7 } });
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [{ ...adapter, start: async (r, ctx) => {
      const wrapped = { ...ctx, onSpawn: (info) => { ctx.onSpawn(info); seen.push(h.store.read(r.run_id)); } };
      return adapter.start(r, wrapped);
    } }] });
    const wallMinuteMs = 1000;
    const runner = h.make({ wallMinuteMs, views: stubViews().views });
    t.after(() => runner.stop());
    const before = Date.now();
    await runner.start();
    await runner.claim();
    await runner.idle();
    const rec = h.store.read(run.run_id);
    assert.equal(rec.status, "succeeded");
    assert.ok(rec.wall_deadline >= before + CLEANUP_WALL_MINUTES * wallMinuteMs - 50, "60 minutes from the start");
    assert.ok(rec.wall_deadline <= Date.now() + CLEANUP_WALL_MINUTES * wallMinuteMs);
    assert.equal(seen.length, 1, "the adapter reported its spawn");
    assert.equal(seen[0].wall_deadline, rec.wall_deadline, "saved with the pid, before start returned");
    assert.ok(Number.isInteger(seen[0].pid));
  });
