// A cleanup run in the runner (brief 05 steps 5 to 7): every adapter runs it in the owner's checkout, held to reading
// by its prompt, at the highest autonomy the provider offers; its caps reach the prompt and the adapter, and
// `wall_minutes` is a hard stop, kept across a connector restart.
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeAdapter } from "../src/adapters/fake.mjs";
import { isAlive } from "../src/spawn.mjs";
import { CLEANUP_WALL_MINUTES } from "../src/runner.mjs";
import { LINES, readLine, checkoutsLine } from "../src/prompt.mjs";
import { harness, claimRun, until } from "../testkit/runner-harness.mjs";
import { assertNoCanary } from "../testkit/index.mjs";

const posix = process.platform !== "win32";
const types = (posted) => posted.map((p) => p.type);
const LIMITS = { max_deep_checks: 7, max_turns: 120, wall_minutes: 1 };
const cleanupRun = (pair, over = {}) => claimRun(pair, { kind: "cleanup", batch_id: null, task_ids: [], plan_mode: false,
  limits: LIMITS, ...over });
const LINGER = { lines: [{ line: { type: "status", status: "running" } }], linger_ms: 30_000 };

/** The fake adapter, recording each start. `probe`: overrides its probe (the autonomy levels it offers). */
function recAdapter(script, { kind, probe } = {}) {
  const fake = createFakeAdapter({ pollMs: 10, graceMs: 200, script, ...(kind ? { kind } : {}), ...(probe ? { probe } : {}) });
  const starts = [];
  const adapter = { ...fake, start: async (run, ctx) => {
    const s = await fake.start(run, ctx);
    starts.push({ run, ctx, pid: s.pid });
    return s;
  } };
  return { adapter, starts };
}

/** Another checkout of the owner's on this machine (a second slot; it needn't exist for the prompt). */
const OTHER_SLOT = "s_" + "cd".repeat(6);
const OTHER = { path: "/srv/someone/api", repo: "someone/api", project_ids: [], default_branch: "main" };

test("cleanup runs on every adapter: in the owner's checkout, the read line, the other checkouts, the safety line",
  { skip: !posix }, async (t) => {
    for (const [i, kind] of ["claude_code", "codex", "t3_code"].entries()) {
      const { adapter, starts } = recAdapter(undefined, { kind });
      const run = cleanupRun(`f${i}`, { note: null, target: { ...cleanupRun("x").target, adapter: kind } });
      const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [adapter],
        cfg: { adapters: { claude_code: true, codex: true, t3_code: true } }, extraSlots: { [OTHER_SLOT]: OTHER } });
      const runner = h.make();
      t.after(() => runner.stop());
      await runner.start();
      await runner.claim();
      await runner.idle();
      assert.deepEqual(types(h.posted), ["starting", "running", "succeeded"], kind);
      assert.equal(starts.length, 1, kind);
      const { ctx } = starts[0];
      assert.equal(ctx.checkout, h.checkout, `${kind}: the owner's checkout`);
      assert.equal(ctx.workdir, undefined, `${kind}: no other working folder`);
      assert.ok(ctx.prompt.includes(readLine("main")), `${kind}: the read line, with the slot's default branch`);
      assert.ok(ctx.prompt.includes(checkoutsLine([{ repo: OTHER.repo, path: OTHER.path }])), `${kind}: the other checkout`);
      assert.ok(!ctx.prompt.includes("acme/app"), `${kind}: never its own checkout as another`);
      assert.ok(ctx.prompt.includes(LINES.safety), `${kind}: the safety line`);
      assert.ok(!/tangence-git|read-only copy|You have no shell/.test(ctx.prompt), kind);
      assert.ok(!h.sink.events().some((e) => e.event === "run_kind_unsupported"));
      assertNoCanary(h.sink.lines);
    }
  });

test("cleanup: the caps reach the prompt and the adapter, at the highest autonomy offered, never autonomy_lowered",
  { skip: !posix }, async (t) => {
    const { adapter, starts } = recAdapter();
    // max_autonomy `edits` and a target at `ask`: a read-only run goes past both, to the provider's `full`.
    const run = cleanupRun("e2", { note: null, target: { ...cleanupRun("x").target, autonomy: "ask" } });
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [adapter], maxAutonomy: "edits" });
    const runner = h.make();
    t.after(() => runner.stop());
    await runner.start();
    await runner.claim();
    await runner.idle();
    assert.deepEqual(types(h.posted), ["starting", "running", "succeeded"]);
    assert.equal(h.posted[0].detail_code, undefined, "policy, not the owner's level lowered");
    assert.equal(starts.length, 1);
    const { run: got, ctx } = starts[0];
    assert.deepEqual(got.limits, LIMITS, "max_turns goes to the adapter with the run");
    assert.equal(got.target.autonomy, "full", "read-only: the highest level offered");
    assert.equal(ctx.checkout, h.checkout);
    assert.match(ctx.prompt, /^Clean up project `[0-9a-z]+` with the Tangence cleanup skill\. Read code, never edit it\./);
    assert.match(ctx.prompt, /Deep checks: at most 7 this run/);
    assert.ok(ctx.prompt.includes(readLine("main")));
    assert.match(ctx.prompt, new RegExp(`one \`cleanup_tasks\` call with run_id \`${run.run_id}\``));
    assert.ok(h.sink.events().some((e) => e.event === "run_autonomy_triage" && e.code === "full"));
    assert.ok(!h.sink.events().some((e) => e.event === "run_autonomy_lowered"));
    const rec = h.store.read(run.run_id);
    assert.equal(rec.kind, "cleanup");
    assert.equal(rec.plan_headless, false);
    assert.equal(rec.detail_code ?? null, null);
    assert.ok(Number.isFinite(rec.wall_deadline), "the hard stop is in the run file");
    assert.equal(rec.wall_timed_out, undefined, "it ended in time");
  });

test("triage and cleanup where the provider offers no `full` (Claude Code as root): its highest, `auto`",
  { skip: !posix }, async (t) => {
    const probe = { providers: [{ instance_id: "fake", name: "Fake agent", models: [{ id: "fake-model", name: "Fake model",
      default: true, reasoning: ["low", "high"], default_reasoning: "low" }], plan_mode: true, autonomy: ["ask", "edits", "auto"] }] };
    const { adapter, starts } = recAdapter(undefined, { probe });
    const cleanup = cleanupRun("e0", { note: null });
    const triage = claimRun("e1", { kind: "triage", batch_id: null, note: null });
    const h = harness(t, { claims: [{ runs: [cleanup, triage] }, { runs: [] }], adapters: [adapter], maxRuns: 2 });
    const runner = h.make();
    t.after(() => runner.stop());
    await runner.start();
    await runner.claim();
    await runner.idle();
    assert.deepEqual(starts.map((s) => [s.run.kind, s.run.target.autonomy]).sort(), [["cleanup", "auto"], ["triage", "auto"]]);
    assert.ok(!h.posted.some((p) => p.detail_code === "autonomy_lowered"));
  });

test("wall_minutes is a hard stop: the agent is cancelled and the run fails timed_out/wall_time", { skip: !posix },
  async (t) => {
    const { adapter, starts } = recAdapter(LINGER);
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
    const { adapter, starts } = recAdapter(LINGER);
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

test("other kinds: no limits, no deadline; a batch keeps its autonomy and has no read line", { skip: !posix },
  async (t) => {
    const { adapter, starts } = recAdapter();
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
    assert.equal(b.ctx.checkout, h.checkout);
    assert.equal(b.run.target.autonomy, "auto", "a batch: the owner's level, capped by max_autonomy");
    assert.ok(!b.ctx.prompt.includes("Deep checks") && !b.ctx.prompt.includes("Shipped means"));
    const tr = starts.find((s) => s.run.kind === "triage");
    assert.equal(tr.run.target.autonomy, "full");
    assert.ok(tr.ctx.prompt.includes(readLine("main")));
  });

test("a cleanup without wall_minutes still has a hard stop: 60 minutes, in the run file from the spawn on",
  { skip: !posix }, async (t) => {
    const seen = [];
    const { adapter } = recAdapter();
    const run = cleanupRun("e9", { limits: { max_deep_checks: 7 } });
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [{ ...adapter, start: async (r, ctx) => {
      const wrapped = { ...ctx, onSpawn: (info) => { ctx.onSpawn(info); seen.push(h.store.read(r.run_id)); } };
      return adapter.start(r, wrapped);
    } }] });
    const wallMinuteMs = 1000;
    const runner = h.make({ wallMinuteMs });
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
