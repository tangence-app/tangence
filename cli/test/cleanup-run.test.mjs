// A cleanup run in the runner (brief 05 steps 5 to 7): only an adapter with read-only git runs it, its caps reach the
// prompt and the adapter, and `wall_minutes` is a hard stop, kept across a connector restart.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeAdapter } from "../src/adapters/fake.mjs";
import { openView, closeView, sweepViews } from "../src/triage-view.mjs";
import { isAlive } from "../src/spawn.mjs";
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

test("an adapter without read-only git never runs cleanup: failed agent_error/bad_kind, nothing started, no view",
  async (t) => {
    const run = cleanupRun("e1");
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }] });
    const spy = spyViews();
    const runner = h.make({ views: spy.views });
    t.after(() => runner.stop());
    await runner.start();
    await runner.claim();
    await runner.idle();
    assert.deepEqual(h.posted.map(({ at, ...p }) => p),
      [{ run_id: run.run_id, type: "failed", error_code: "agent_error", detail_code: "bad_kind" }]);
    assert.equal(h.pids.length, 0, "no agent started");
    assert.deepEqual(spy.opened, [], "no worktree made");
    assert.ok(h.sink.events().some((e) => e.event === "run_kind_unsupported" && e.run_id === run.run_id
      && e.kind === "cleanup" && e.code === "read_only_git"));
    assertNoCanary(h.sink.lines);
  });

test("cleanup on an adapter with read-only git: the caps reach the prompt and the adapter, `ask` at most, its view",
  { skip: !posix }, async (t) => {
    const { adapter, starts } = gitAdapter();
    const run = cleanupRun("e2", { note: null });
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [adapter] });
    const spy = spyViews();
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
    assert.match(ctx.prompt, /^Clean up project `[0-9a-z]+` with the Tangence cleanup skill\. Read code, never edit it\./);
    assert.match(ctx.prompt, /Deep checks: at most 7 this run/);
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
    const runner = h.make({ wallMinuteMs: 300 });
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
    const first = h.make({ wallMinuteMs: 600 });
    await first.start();
    await first.claim();
    await until(() => types(h.posted).includes("running"), { what: "running" });
    first.stop(); // the agent keeps running
    const deadline = h.store.read(run.run_id).wall_deadline;
    assert.ok(isAlive(starts[0].pid));

    const second = h.make({ wallMinuteMs: 60_000 }); // its own minute is long: the stored deadline decides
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
