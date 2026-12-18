import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { cleanLinks, modelAvailable, finalBody, cleanExternal, cleanSessionKey, cleanResumeCommand, EARLY_CANCEL_MS,
  capToProvider, CHECKOUT_EXCLUSIVE_ADAPTERS, CLAIM_INTERVAL_MS, FREED_CLAIM_MS } from "../src/runner.mjs";
import { DEFAULT_PROBE } from "../src/adapters/fake.mjs";
import { createApi } from "../src/api.mjs";
import { isAlive } from "../src/spawn.mjs";
import { createRegistry } from "../src/adapters/index.mjs";
import { createFakeAdapter } from "../src/adapters/fake.mjs";
import { ids, assertNoCanary, CANARIES, fakeFetch, tempDir, manualClock } from "../testkit/index.mjs";
import { harness, claimRun, until } from "../testkit/runner-harness.mjs";

const types = (posted, runId) => posted.filter((p) => !runId || p.run_id === runId).map((p) => p.type);

test("claim → starting → running → succeeded, posted in order; the run file is 0600 and ends clean", async (t) => {
  const run = claimRun("a1");
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }] });
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  assert.deepEqual(types(h.posted), ["starting", "running", "succeeded"]);
  const [starting, running] = h.posted;
  assert.match(starting.external.session_id, /^[0-9a-f-]{36}$/);
  assert.equal(running.session_key, `fake:${starting.external.session_id}`);
  assert.deepEqual(running.links, []);
  assert.equal(running.resume_command, null);
  for (const p of h.posted) assert.ok(!Number.isNaN(Date.parse(p.at)), "every event carries `at`");
  assert.deepEqual(h.claimBodies()[0], { max: 2, active: [] });
  const rec = h.store.read(run.run_id);
  assert.equal(rec.final, true);
  assert.deepEqual(rec.pending_events, []);
  assert.equal(rec.offset, fs.statSync(h.store.outPath(run.run_id)).size);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(h.store.file(run.run_id)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(h.store.dir).mode & 0o777, 0o700);
  }
  assert.deepEqual(h.loads, [0, 1, 0], "load after recovery, then on each change of running agents");
  assert.deepEqual(h.runner.active(), []);
  assertNoCanary(h.sink.lines);
  const events = h.sink.events().map((e) => e.event);
  for (const e of ["claimed", "run_claimed", "run_started", "run_progress", "run_finished", "run_event_posted"]) {
    assert.ok(events.includes(e), e);
  }
});

test("exit 1 → failed agent_exit; a failed result keeps its code", async (t) => {
  const a = claimRun("a2");
  const b = claimRun("a3");
  const h = harness(t, { claims: [{ runs: [a, b] }, { runs: [] }], script: (run) => (run.id === a.run_id
    ? { lines: [], exit_code: 1 }
    : { lines: [{ line: { type: "result", ok: false, code: "tangence_mcp_missing" } }], exit_code: 1 }) });
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  assert.deepEqual(h.posted.filter((p) => p.run_id === a.run_id).map((p) => [p.type, p.error_code]),
    [["starting", undefined], ["running", undefined], ["failed", "agent_exit"]]);
  assert.deepEqual(h.posted.filter((p) => p.run_id === b.run_id).at(-1),
    { run_id: b.run_id, type: "failed", error_code: "tangence_mcp_missing", at: h.posted.filter((p) => p.run_id === b.run_id).at(-1).at });
});

test("run.cancel stops the agent and reports cancelled; a cancel for an unknown run is ignored", { skip: process.platform === "win32" }, async (t) => {
  const run = claimRun("a4");
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }],
    script: { lines: [{ line: { type: "status", status: "running" } }], linger_ms: 30_000 } });
  await h.runner.start();
  await h.runner.claim();
  await until(() => types(h.posted).includes("running"), { what: "running" });
  assert.equal(h.runner.cancel(ids.run("ff")), false);
  h.runner.onFrame({ type: "run.cancel", run_id: run.run_id });
  await h.runner.idle();
  assert.deepEqual(types(h.posted), ["starting", "running", "cancelled"]);
});

test("max_runs respected: max = max_runs - running, extra runs ignored, `active` sent on the next claim", async (t) => {
  const a = claimRun("b1");
  const b = claimRun("b2");
  const h = harness(t, { maxRuns: 1, claims: [{ runs: [a, b] }, { runs: [] }],
    script: { lines: [{ line: { type: "status", status: "running" } }], linger_ms: 30_000 } });
  await h.runner.start();
  await h.runner.claim();
  await until(() => types(h.posted).includes("running"), { what: "running" });
  assert.deepEqual(h.claimBodies()[0], { max: 1, active: [] });
  assert.deepEqual(h.pids.length, 1, "one agent started");
  assert.ok(!h.posted.some((p) => p.run_id === b.run_id), "the run over capacity is left to its lease");
  assert.ok(h.sink.events().some((e) => e.event === "claim_over_capacity" && e.run_id === b.run_id));
  assert.equal(h.runner.load().active_runs, 1);
  h.runner.onFrame({ type: "run.wake", run_id: b.run_id });
  await until(() => h.claimBodies().length === 2, { what: "second claim" });
  assert.deepEqual(h.claimBodies()[1], { max: 0, active: [a.run_id] });
  h.runner.cancel(a.run_id);
  await h.runner.idle();
});

test("autonomy above max_autonomy is lowered, run, and reported (detail_code autonomy_lowered)", async (t) => {
  const run = claimRun("b3", { target: { ...claimRun("b3").target, autonomy: "full" } });
  const seen = [];
  const fake = createFakeAdapter({ pollMs: 10 });
  const spy = { ...fake, start: (r, ctx) => { seen.push(r.target.autonomy); return fake.start(r, ctx); } };
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], maxAutonomy: "edits", adapters: [spy] });
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  assert.deepEqual(seen, ["edits"]);
  assert.deepEqual(types(h.posted), ["starting", "running", "succeeded"]);
  assert.equal(h.posted[0].detail_code, "autonomy_lowered");
});

test("an unknown autonomy runs at min(auto, cap) under a `full` cap, and isn't reported autonomy_lowered (#8)", async (t) => {
  const run = claimRun("9c", { target: { ...claimRun("9c").target, autonomy: "yolo" } });
  const seen = [];
  const fake = createFakeAdapter({ pollMs: 10 });
  const pids = [];
  const spy = { ...fake, start: async (r, ctx) => { seen.push(r.target.autonomy); const s = await fake.start(r, ctx); pids.push(s.pid); return s; } };
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], maxAutonomy: "full", adapters: [spy] });
  t.after(() => { for (const pid of pids) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } } });
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  assert.deepEqual(seen, ["auto"]);
  assert.equal(h.posted[0].detail_code, undefined);
});

test("refused before launch: unknown slot, folder gone, adapter off or unknown, model not in the catalog", async (t) => {
  const goneSlot = "s_" + "ef".repeat(6);
  const unknownSlot = claimRun("c1", { slot_id: "s_" + "cd".repeat(6) });
  const folderGone = claimRun("c6", { slot_id: goneSlot });
  const off = claimRun("c2", { target: { ...claimRun("c2").target, adapter: "codex" } });
  const unknown = claimRun("c3", { target: { ...claimRun("c3").target, adapter: "claude_code" } });
  const model = claimRun("c4", { target: { ...claimRun("c4").target, model: "gone-model" } });
  const fine = claimRun("c5");
  const h = harness(t, { maxRuns: 8, claims: [{ runs: [unknownSlot, folderGone, off, unknown, model, fine] }, { runs: [] }],
    cfg: { adapters: { t3_code: true, claude_code: true, codex: false } }, extraSlots: {
      [goneSlot]: { path: "/opt/tangence-test-no-such-folder", repo: null, project_ids: [], default_branch: null } } });
  const runner = h.make({ registry: createRegistry([createFakeAdapter({ pollMs: 10 }), createFakeAdapter({ kind: "codex" })]) });
  t.after(() => runner.stop());
  await runner.start();
  await runner.claim();
  await runner.idle();
  const byRun = (r) => h.posted.filter((p) => p.run_id === r.run_id).map((p) => [p.type, p.error_code]);
  assert.deepEqual(byRun(unknownSlot), [["failed", "repo_missing"]]);
  assert.deepEqual(byRun(folderGone), [["failed", "repo_missing"]]);
  assert.deepEqual(byRun(off), [["failed", "adapter_unavailable"]]);
  assert.deepEqual(byRun(unknown), [["failed", "adapter_unavailable"]]);
  assert.deepEqual(byRun(model), [["failed", "model_unavailable"]]);
  assert.deepEqual(byRun(fine).at(-1), ["succeeded", undefined]);
});

test("a 503 or 502 on an event is retried with backoff; order kept", async (t) => {
  const run = claimRun("d1");
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], eventRoutes: { [run.run_id]: [
    { status: 503, body: { error: "relay_not_configured" } },
    { status: 502, body: { error: "origin_unreachable" } },
    { status: 200, body: { ok: true } },
  ] } });
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  assert.deepEqual(types(h.posted), ["starting", "running", "succeeded"]);
  const retries = h.sink.events().filter((e) => e.event === "run_event_retry");
  assert.deepEqual(retries.map((e) => [e.status, e.http_status, e.attempt]), [["starting", 503, 1], ["starting", 502, 2]]);
  assertNoCanary(h.sink.lines);
});

test("a 404 on an event stops reporting that run; a 422 drops only that event", async (t) => {
  const a = claimRun("d2");
  const b = claimRun("d3");
  const h = harness(t, { claims: [{ runs: [a, b] }, { runs: [] }], eventRoutes: {
    [a.run_id]: [{ status: 404, body: { detail: { code: "run_not_found" } } }],
    [b.run_id]: [{ status: 422, body: { detail: { code: "invalid_event" } } }, { status: 200, body: { ok: true } }],
  } });
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  const callsFor = (r) => h.fetch.calls.filter((c) => c.url.pathname.includes(r.run_id)).length;
  assert.equal(callsFor(a), 1, "nothing posted after the 404");
  assert.equal(h.store.read(a.run_id).orphaned, true);
  assert.deepEqual(types(h.posted, b.run_id), ["running", "succeeded"]);
});

test("a 401 on a claim or an event stops the runner through onRevoked", async (t) => {
  const h = harness(t, { claims: [{ runs: [] }] });
  const h2 = h.make({ api: { claim: async () => { throw Object.assign(new Error("x"), { status: 401, revoked: true, code: "machine_revoked" }); } } });
  t.after(() => h2.stop());
  await h2.claim();
  assert.equal(h.revoked(), "machine_revoked");
});

test("headless plan mode ends waiting with the plan; without a plan it fails plan_missing; agent waits pass through", async (t) => {
  const planned = claimRun("e1", { plan_mode: true, target: { ...claimRun("e1").target, plan_mode: true } });
  const noPlan = claimRun("e2", { plan_mode: true, target: { ...claimRun("e2").target, plan_mode: true } });
  const waits = claimRun("e3");
  const h = harness(t, { maxRuns: 3, claims: [{ runs: [planned, noPlan, waits] }, { runs: [] }], script: (run) => {
    if (run.id === planned.run_id) return { lines: [{ line: { type: "result", ok: true, plan: "1. Read.\n2. Fix." } }] };
    if (run.id === noPlan.run_id) return { lines: [{ line: { type: "result", ok: true } }] };
    return { lines: [
      { line: { type: "status", status: "waiting", detail_code: "plan_ready" } },
      { delay_ms: 30, line: { type: "status", status: "running" } },
      { line: { type: "result", ok: true } }] };
  } });
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  assert.deepEqual(h.posted.filter((p) => p.run_id === planned.run_id).at(-1),
    { run_id: planned.run_id, type: "waiting", reason: "plan", plan: "1. Read.\n2. Fix.",
      at: h.posted.filter((p) => p.run_id === planned.run_id).at(-1).at });
  assert.deepEqual(h.posted.filter((p) => p.run_id === noPlan.run_id).map((p) => [p.type, p.detail_code]).at(-1),
    ["failed", "plan_missing"]);
  assert.deepEqual(h.posted.filter((p) => p.run_id === waits.run_id).map((p) => [p.type, p.reason]),
    [["starting", undefined], ["running", undefined], ["waiting", "plan_ready"], ["running", undefined], ["succeeded", undefined]]);
});

test("logs: the note, the checkout path, the token and the label never reach a line", async (t) => {
  const run = claimRun("f1");
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], eventRoutes: { [run.run_id]: [
    { status: 502, body: { error: "origin_unreachable", detail: CANARIES.note } }, { status: 200, body: {} }] } });
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  assert.ok(h.sink.lines.length > 5);
  assertNoCanary(h.sink.lines);
  for (const l of h.sink.lines) assert.ok(!l.includes(h.checkout) && !l.includes(h.home), l);
});

test("helpers: links filtered, model check, final bodies", () => {
  assert.deepEqual(cleanLinks([{ kind: "thread", url: "t3code://thread/x" }, { kind: "web", url: "javascript:alert(1)" },
    { kind: "web", url: "https://u:p@example.com" }, { kind: "Bad", url: "https://example.com" }]),
  [{ kind: "thread", url: "t3code://thread/x" }]);
  const probe = { providers: [{ instance_id: "a", models: [{ id: "m1" }] }, { instance_id: "b", models: [{ id: "m2" }] }] };
  assert.equal(modelAvailable(probe, { model: "m2" }), true);
  assert.equal(modelAvailable(probe, { model: "m2", provider_instance_id: "a" }), false);
  assert.equal(modelAvailable({ providers: [] }, { model: "x" }), true, "no catalog: nothing to check");
  assert.deepEqual(finalBody({ plan_headless: false, detail_code: "autonomy_lowered" }, { status: "failed" }),
    { type: "failed", error_code: "agent_error", detail_code: "autonomy_lowered" });
  assert.deepEqual(finalBody({ plan_headless: true }, { status: "cancelled" }), { type: "cancelled" });
});

// ---- 04.R: cancels the connector missed, error handling, agents left running, what adapters return ---------------

const LINGER = { lines: [{ line: { type: "status", status: "running" } }], linger_ms: 30_000 };

test("an event answered `status: cancelled` cancels the agent (#3)", { skip: process.platform === "win32" }, async (t) => {
  const run = claimRun("91");
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], script: LINGER, eventRoutes: { [run.run_id]: [
    { status: 200, body: { run_id: run.run_id, status: "starting", applied: true } },
    { status: 200, body: { run_id: run.run_id, status: "cancelled", applied: false } },
    { status: 200, body: { run_id: run.run_id, status: "cancelled", applied: false } }] } });
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  assert.deepEqual(types(h.posted), ["starting", "running", "cancelled"]);
  assert.ok(!isAlive(h.pids[0]), "the agent was stopped");
  assert.ok(h.sink.events().some((e) => e.event === "run_cancel" && e.code === "event_response"));
});

test("a claim's `ended` cancels the agent and closes the record without posting; no `ended` is an empty list (#3)", { skip: process.platform === "win32" }, async (t) => {
  const run = claimRun("92");
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [], ended: [{ run_id: run.run_id, status: "cancelled" },
    { run_id: "nope", status: "x" }, null] }], script: LINGER });
  await h.runner.start();
  await h.runner.claim();
  await until(() => types(h.posted).includes("running"), { what: "running" });
  await h.runner.claim();
  await h.runner.idle();
  assert.deepEqual(types(h.posted), ["starting", "running"], "nothing posted after `ended`");
  const rec = h.store.read(run.run_id);
  assert.equal(rec.final, true);
  assert.equal(rec.orphaned, true);
  assert.deepEqual(rec.pending_events, []);
  assert.ok(!isAlive(h.pids[0]), "the agent was stopped");
  assert.equal(h.runner.running(), 0);
  assert.deepEqual(h.runner.active(), []);
  assert.deepEqual(h.claimBodies()[1].active, [run.run_id]);
  assert.ok(h.sink.events().some((e) => e.event === "run_ended_elsewhere" && e.status === "cancelled"));
});

test("a `run.cancel` that beats the claim answer is kept, and that run isn't launched; a stale one is dropped (#3)", async (t) => {
  const early = claimRun("93");
  const other = claimRun("94");
  const h = harness(t, { claims: [{ runs: [early, other] }, { runs: [] }] });
  h.runner.onFrame({ type: "run.cancel", run_id: early.run_id });
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  assert.ok(!h.posted.some((p) => p.run_id === early.run_id), "never launched, nothing posted");
  assert.equal(h.store.read(early.run_id), null, "no run file");
  assert.deepEqual(types(h.posted, other.run_id), ["starting", "running", "succeeded"]);
  assert.equal(h.pids.length, 1);
  assert.ok(h.sink.events().some((e) => e.event === "run_cancel_before_launch" && e.run_id === early.run_id));

  // An early cancel older than EARLY_CANCEL_MS doesn't stop a later claim of that run.
  let now = Date.now();
  const late = claimRun("95");
  const h2 = harness(t, { claims: [{ runs: [late] }, { runs: [] }] });
  const clock = { now: () => now, setTimeout, clearTimeout, setInterval, clearInterval };
  const r2 = h2.make({ clock });
  t.after(() => r2.stop());
  r2.onFrame({ type: "run.cancel", run_id: late.run_id });
  now += EARLY_CANCEL_MS + 1;
  await r2.claim();
  await r2.idle();
  assert.deepEqual(types(h2.posted), ["starting", "running", "succeeded"]);
});

test("event errors: orphan only on 404 run_not_found, drop only on 422, retry an edge 404, a 403, a 413, a 2xx that isn't JSON (#4)", async (t) => {
  const run = claimRun("96");
  const orphan = claimRun("97");
  const h = harness(t, { maxRuns: 2, claims: [{ runs: [run, orphan] }, { runs: [] }], eventRoutes: {
    [run.run_id]: [
      { status: 404, body: { error: "not_found" } }, // the relay's own 404 (or a proxy page)
      { status: 403, body: { error: "forbidden" } }, // Bot Fight Mode, a WAF
      { status: 413, body: {} },
      { status: 200, body: { status: "starting" } }, // starting, at last
      { status: 422, body: { detail: { code: "invalid_event", message: "x" } } }, // running: dropped
      { status: 200, body: {} }],
    [orphan.run_id]: [{ status: 404, body: { detail: { code: "run_not_found", message: "x" } } }],
  } });
  let mine = 0;
  const portal = async (url, init) => {
    // The third post for `run` meets a captive portal: 200 with HTML.
    if (new URL(url).pathname.includes(run.run_id) && ++mine === 3) {
      return new Response("<html>Sign in to the Wi-Fi</html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    return h.fetch(url, init);
  };
  const api = createApi({ relayUrl: "https://relay.example.com", token: CANARIES.token, fetch: portal });
  const runner = h.make({ api });
  t.after(() => runner.stop());
  await runner.start();
  await runner.claim();
  await runner.idle();
  assert.deepEqual(types(h.posted, run.run_id), ["starting", "succeeded"], "the 422'd running is the only loss");
  const retries = h.sink.events().filter((e) => e.event === "run_event_retry" && e.run_id === run.run_id);
  assert.deepEqual(retries.map((e) => [e.status, e.http_status, e.code]),
    [["starting", 404, "not_found"], ["starting", 403, "forbidden"], ["starting", 200, "bad_response"], ["starting", 413, "http_413"]]);
  assert.equal(h.store.read(run.run_id).orphaned, false);
  assert.equal(h.store.read(orphan.run_id).orphaned, true);
  assert.ok(h.sink.events().some((e) => e.event === "run_event_rejected" && e.http_status === 422));
});

test("an events iterator that throws stops the agent before the run is reported failed (#5)", { skip: process.platform === "win32" }, async (t) => {
  const run = claimRun("98");
  const fake = createFakeAdapter({ pollMs: 10, graceMs: 200, script: LINGER });
  const cancelled = [];
  const pids = [];
  const broken = {
    ...fake,
    start: async (r, ctx) => { const s = await fake.start(r, ctx); pids.push(s.pid); return s; },
    async* events(handle) {
      yield { status: "running" };
      throw new Error("tail broke");
    },
    cancel: async (handle) => { cancelled.push(handle.pid); return fake.cancel(handle); },
  };
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [broken] });
  t.after(() => { for (const pid of pids) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } } });
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  assert.deepEqual(h.posted.map((p) => [p.type, p.error_code]), [["starting", undefined], ["running", undefined], ["failed", "agent_error"]]);
  assert.deepEqual(cancelled, pids);
  await until(() => !isAlive(pids[0]), { what: "agent stopped" });
});

test("cancelAll (a revoke) cancels every tracked agent and waits for them (#15)", { skip: process.platform === "win32" }, async (t) => {
  const a = claimRun("99");
  const b = claimRun("9a");
  const h = harness(t, { claims: [{ runs: [a, b] }, { runs: [] }], script: LINGER });
  await h.runner.start();
  await h.runner.claim();
  await until(() => types(h.posted).filter((x) => x === "running").length === 2, { what: "both running" });
  assert.equal(await h.runner.cancelAll({ waitMs: 5000 }), 2);
  assert.equal(h.runner.running(), 0);
  for (const pid of h.pids) assert.ok(!isAlive(pid));
  await h.runner.idle();
});

test("what an adapter returns is whitelisted before it leaves: external ids, session key, resume command (#9)", async (t) => {
  const run = claimRun("9b");
  const fake = createFakeAdapter({ pollMs: 10 });
  const pids = [];
  const leaky = {
    ...fake,
    start: async (r, ctx) => {
      const s = await fake.start(r, ctx);
      pids.push(s.pid);
      return { ...s, external: { session_id: s.external.session_id, worktree: "/opt/me/secret", thread_id: "/abs/path" },
        session_key: "fake:/opt/me/secret", resume_command: "/opt/homebrew/bin/claude --resume x" };
    },
  };
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [leaky] });
  t.after(() => { for (const pid of pids) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } } });
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  const [starting, running] = h.posted;
  assert.deepEqual(Object.keys(starting.external), ["session_id"]);
  assert.equal(running.session_key, null);
  assert.equal(running.resume_command, null);
  assert.ok(!JSON.stringify(h.posted).includes("/Users") && !JSON.stringify(h.posted).includes("/opt"));

  assert.deepEqual(cleanExternal({ session_id: "abc-1", thread_id: "t_2", other: "x" }), { session_id: "abc-1", thread_id: "t_2" });
  assert.equal(cleanExternal({ session_id: "~/x" }), null);
  assert.equal(cleanSessionKey("t3_code:thread-1"), "t3_code:thread-1");
  assert.equal(cleanSessionKey("C:\\Users\\x"), null);
  assert.equal(cleanResumeCommand("claude --resume 1234"), "claude --resume 1234");
  for (const bad of ["~/bin/claude --resume x", "C:\\bin\\codex resume", "claude --resume x\nrm", "x".repeat(501)]) {
    assert.equal(cleanResumeCommand(bad), null, bad);
  }
});

// ---- review 05 -------------------------------------------------------------------------------------------------

const QUICK = { lines: [{ line: { type: "status", status: "running" } }, { line: { type: "result", ok: true } }] };

test("one live headless run per checkout: the second is held (claimed, in `active`, a place taken), then runs (05 #2)",
  { skip: process.platform === "win32" }, async (t) => {
    assert.deepEqual(CHECKOUT_EXCLUSIVE_ADAPTERS, ["claude_code", "codex"], "T3 Code runs (worktrees) aren't limited");
    const a = claimRun("5a");
    const b = claimRun("5b");
    const h = harness(t, { maxRuns: 2, claims: [{ runs: [a, b] }, { runs: [] }],
      script: (run) => (run.id === a.run_id ? LINGER : QUICK) });
    const runner = h.make({ exclusiveAdapters: ["fake"] });
    t.after(() => runner.stop());
    await runner.start();
    await runner.claim();
    await until(() => types(h.posted, a.run_id).includes("running"), { what: "a running" });
    await until(() => h.sink.events().some((e) => e.event === "run_held" && e.run_id === b.run_id), { what: "b held" });
    assert.equal(h.pids.length, 1, "b not started");
    assert.deepEqual(types(h.posted, b.run_id), [], "nothing posted for b while held");
    assert.equal(h.sink.events().find((e) => e.event === "run_held").code, "checkout_busy");
    assert.equal(runner.load().active_runs, 1, "a held run isn't running");
    await runner.claim();
    assert.deepEqual(h.claimBodies().at(-1), { max: 0, active: [a.run_id, b.run_id] }, "held: still reported, a place taken");
    runner.cancel(a.run_id);
    await runner.idle();
    assert.deepEqual(types(h.posted, a.run_id), ["starting", "running", "cancelled"]);
    assert.deepEqual(types(h.posted, b.run_id), ["starting", "running", "succeeded"], "b ran once a was over");
    assert.ok(h.sink.events().some((e) => e.event === "run_checkout_free" && e.run_id === b.run_id));
  });

test("a held run cancelled (run.cancel or the claim's `ended`) never starts; another checkout isn't held (05 #2)",
  { skip: process.platform === "win32" }, async (t) => {
    const other = tempDir("tangence-other-");
    t.after(other.cleanup);
    const otherSlot = "s_" + "cd".repeat(6);
    const a = claimRun("5c");
    const b = claimRun("5d");
    const c = claimRun("5e");
    const d = claimRun("5f", { slot_id: otherSlot });
    const h = harness(t, { maxRuns: 4, claims: [{ runs: [a, b, c, d] }, { runs: [], ended: [{ run_id: c.run_id, status: "cancelled" }] }],
      script: (run) => (run.id === a.run_id ? LINGER : QUICK),
      extraSlots: { [otherSlot]: { path: other.dir, repo: null, project_ids: [], default_branch: null } } });
    const runner = h.make({ exclusiveAdapters: ["fake"] });
    t.after(() => runner.stop());
    await runner.start();
    await runner.claim();
    await until(() => types(h.posted, d.run_id).includes("succeeded"), { what: "d on its own checkout" });
    await until(() => h.sink.events().filter((e) => e.event === "run_held").length === 2, { what: "b and c held" });
    runner.onFrame({ type: "run.cancel", run_id: b.run_id });
    await until(() => types(h.posted, b.run_id).includes("cancelled"), { what: "b cancelled" });
    assert.deepEqual(types(h.posted, b.run_id), ["cancelled"], "cancelled while held: never started");
    await runner.claim(); // answers c as ended elsewhere
    runner.cancel(a.run_id);
    await runner.idle();
    assert.deepEqual(types(h.posted, c.run_id), [], "ended elsewhere: closed without a post, never started");
    assert.equal(h.pids.length, 2, "only a and d started");
  });

test("running carries the external ids, so a thread id that came after `starting` reaches the backend (05 #5)", async (t) => {
  const run = claimRun("6a");
  const THREAD = "019a2b3c-4d5e-7f60-8a9b-0c1d2e3f4a5b";
  const late = {
    kind: "fake",
    probe: async () => ({ kind: "fake", ...DEFAULT_PROBE }),
    start: async () => ({ external: {}, session_key: null, links: [], resume_command: null, handle: {}, pid: null }),
    events: async function* () {
      yield { status: "running", session_key: `fake:${THREAD}`, external: { thread_id: THREAD } };
      yield { status: "succeeded" };
    },
    cancel: async () => {},
    reattach: async () => ({}),
    finish: () => null,
  };
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [late] });
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  const [starting, running] = h.posted;
  assert.deepEqual(starting.external, {});
  assert.deepEqual(running.external, { thread_id: THREAD });
  assert.equal(running.session_key, `fake:${THREAD}`);
});

test("triage runs at the highest level the provider offers, past the target and max_autonomy, without autonomy_lowered",
  async (t) => {
    // Policy, not a cap: the prompt holds a read-only run to reading (prompt.mjs readLine).
    const run = claimRun("6b", { kind: "triage", batch_id: null, target: { ...claimRun("6b").target, autonomy: "ask" } });
    const seen = [];
    const fake = createFakeAdapter({ pollMs: 10 });
    const spy = { ...fake, start: (r, ctx) => { seen.push(r.target.autonomy); return fake.start(r, ctx); } };
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], maxAutonomy: "edits", adapters: [spy] });
    await h.runner.start();
    await h.runner.claim();
    await h.runner.idle();
    assert.deepEqual(seen, ["full"]);
    assert.equal(h.posted[0].detail_code, undefined);
    assert.ok(h.sink.events().some((e) => e.event === "run_autonomy_triage" && e.code === "full"));
  });

test("autonomy is capped by what the provider offers too (Claude Code as root: no `full`), reported (05 #11)", async (t) => {
  assert.deepEqual(capToProvider("full", { autonomy: ["edits", "auto"] }), { level: "auto", lowered: true });
  assert.deepEqual(capToProvider("auto", { autonomy: ["edits", "auto"] }), { level: "auto", lowered: false });
  assert.deepEqual(capToProvider("full", { autonomy: ["ask", "full"] }), { level: "full", lowered: false });
  assert.deepEqual(capToProvider("auto", { autonomy: ["ask", "full"] }), { level: "ask", lowered: true });
  assert.deepEqual(capToProvider("ask", { autonomy: ["edits"] }), { level: "ask", lowered: false }, "nothing below: the adapter decides");
  assert.deepEqual(capToProvider("full", {}), { level: "full", lowered: false });
  const run = claimRun("6c", { target: { ...claimRun("6c").target, autonomy: "full" } });
  const seen = [];
  const fake = createFakeAdapter({ pollMs: 10, probe: { providers: [{ ...DEFAULT_PROBE.providers[0], autonomy: ["edits", "auto"] }] } });
  const spy = { ...fake, start: (r, ctx) => { seen.push(r.target.autonomy); return fake.start(r, ctx); } };
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], maxAutonomy: "full", adapters: [spy] });
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  assert.deepEqual(seen, ["auto"]);
  assert.deepEqual(types(h.posted), ["starting", "running", "succeeded"]);
  assert.equal(h.posted[0].detail_code, "autonomy_lowered");
});

test("an adapter's start error keeps its detail code; an adapter's own lowering is reported (05 #10, #13)", async (t) => {
  const a = claimRun("6d");
  const b = claimRun("6e");
  const c = claimRun("6f");
  const fake = createFakeAdapter({ pollMs: 10 });
  const pids = [];
  const stub = {
    ...fake,
    start: async (r, ctx) => {
      if (r.id === a.run_id) throw Object.assign(new Error("x"), { code: "agent_error", detail_code: "features_unknown" });
      if (r.id === b.run_id) throw Object.assign(new Error("x"), { code: "agent_error", detail_code: "Not A Code /x" });
      const s = await fake.start(r, ctx);
      pids.push(s.pid);
      return { ...s, detail_code: "autonomy_lowered" };
    },
  };
  const h = harness(t, { maxRuns: 3, claims: [{ runs: [a, b, c] }, { runs: [] }], adapters: [stub] });
  t.after(() => { for (const pid of pids) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } } });
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  const last = (r) => h.posted.filter((p) => p.run_id === r.run_id).at(-1);
  assert.deepEqual([last(a).type, last(a).error_code, last(a).detail_code], ["failed", "agent_error", "features_unknown"]);
  assert.deepEqual([last(b).type, last(b).error_code, last(b).detail_code], ["failed", "agent_error", undefined]);
  assert.equal(h.posted.find((p) => p.run_id === c.run_id).detail_code, "autonomy_lowered");
});

test("plan_since is stored in the run file when a plan starts waiting, kept while it waits, cleared after (05 #13)", async (t) => {
  const run = claimRun("7a");
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], script: { lines: [
    { line: { type: "status", status: "waiting", detail_code: "plan_ready" } },
    { delay_ms: 300, line: { type: "status", status: "waiting", detail_code: "plan_ready" } },
    { delay_ms: 50, line: { type: "status", status: "running" } },
    { delay_ms: 300, line: { type: "result", ok: true } }] } });
  await h.runner.start();
  await h.runner.claim();
  await until(() => h.store.read(run.run_id)?.plan_since, { what: "plan_since" });
  const since = h.store.read(run.run_id).plan_since;
  assert.ok(!Number.isNaN(Date.parse(since)));
  await until(() => h.store.read(run.run_id).offset > 0 && h.sink.lines.length > 0, { what: "progress" });
  await new Promise((r) => setTimeout(r, 320)); // the second plan_ready line: the same wait, the same start
  if (h.store.read(run.run_id).status === "waiting") assert.equal(h.store.read(run.run_id).plan_since, since);
  await until(() => h.store.read(run.run_id).status === "running", { what: "running again" });
  assert.equal(h.store.read(run.run_id).plan_since, null, "cleared once the plan is answered");
  await h.runner.idle();
});

// ---- FU-B 1: a cancel during start-up never starts the agent ----------------------------------------------------

/** A promise and its resolve: an async step the test holds open. */
function gate() {
  let open;
  const p = new Promise((r) => { open = r; });
  return { p, open };
}

test("a run.cancel during the runner's probe ends the run cancelled: no start, only `cancelled` posted (FU-B 1)",
  async (t) => {
    const run = claimRun("c1");
    const g = gate();
    const fake = createFakeAdapter({ pollMs: 10 });
    let probing = false;
    let starts = 0;
    const slow = { ...fake, probe: async () => { probing = true; await g.p; return fake.probe(); },
      start: (r, ctx) => { starts += 1; return fake.start(r, ctx); } };
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [slow] });
    await h.runner.start();
    await h.runner.claim();
    await until(() => probing, { what: "probe" });
    h.runner.onFrame({ type: "run.cancel", run_id: run.run_id });
    g.open();
    await h.runner.idle();
    assert.equal(starts, 0, "adapter.start never called");
    assert.deepEqual(types(h.posted), ["cancelled"]);
    assert.ok(h.sink.events().some((e) => e.event === "run_cancelled_before_spawn" && e.code === "probe"));
    assert.equal(h.store.read(run.run_id).final, true);
  });

test("a run.cancel during the adapter's own start-up steps never spawns the agent; only `cancelled` posted (FU-B 1)",
  async (t) => {
    const run = claimRun("c2");
    const g = gate();
    let preparing = false;
    let signal = null;
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }],
      adapterOpts: { prepare: async (r, ctx) => { preparing = true; signal = ctx.signal; await g.p; } } });
    await h.runner.start();
    await h.runner.claim();
    await until(() => preparing, { what: "the adapter's start-up" });
    assert.equal(signal.aborted, false);
    h.runner.onFrame({ type: "run.cancel", run_id: run.run_id });
    assert.equal(signal.aborted, true, "the cancel aborts the start's signal at once");
    g.open();
    await h.runner.idle();
    assert.equal(h.pids.length, 0, "no agent spawned");
    assert.deepEqual(types(h.posted), ["cancelled"]);
    assert.ok(h.sink.events().some((e) => e.event === "run_cancelled_before_spawn" && e.code === "adapter_start"));
    assert.ok(!h.sink.events().some((e) => e.event === "run_started" || e.event === "run_start_failed"));
  });

test("a start step that fails because of the cancel (a read cut short) still ends cancelled, not failed (FU-B 1)",
  async (t) => {
    const run = claimRun("c3");
    const g = gate();
    let preparing = false;
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapterOpts: { prepare: async (r, ctx) => {
      preparing = true;
      await g.p;
      throw Object.assign(new Error("mcp"), { code: "agent_error", detail_code: "mcp_list_failed" });
    } } });
    await h.runner.start();
    await h.runner.claim();
    await until(() => preparing, { what: "the adapter's start-up" });
    h.runner.cancel(run.run_id);
    g.open();
    await h.runner.idle();
    assert.deepEqual(types(h.posted), ["cancelled"]);
    assert.equal(h.pids.length, 0);
  });

test("a cancel once the agent exists: `starting` is posted before `cancelled`, and the agent is stopped (FU-B 1)",
  { skip: process.platform === "win32" }, async (t) => {
    const run = claimRun("c4");
    const g = gate();
    const fake = createFakeAdapter({ pollMs: 10, graceMs: 200, script: { lines: [], linger_ms: 30_000 } });
    const pids = [];
    let spawned = false;
    // Like Codex waiting for its thread id: the agent is spawned, then start awaits before it returns.
    const slow = { ...fake, start: async (r, ctx) => {
      const s = await fake.start(r, ctx);
      pids.push(s.pid);
      spawned = true;
      await g.p;
      return s;
    } };
    t.after(() => { for (const pid of pids) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } } });
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [slow] });
    await h.runner.start();
    await h.runner.claim();
    await until(() => spawned, { what: "spawn" });
    h.runner.onFrame({ type: "run.cancel", run_id: run.run_id });
    g.open();
    await h.runner.idle();
    // The fake agent prints its init line at once: under load `running` may be read before the cancel lands. It is
    // the order of `starting` and `cancelled` this checks.
    assert.deepEqual(types(h.posted).filter((x) => x !== "running"), ["starting", "cancelled"],
      "in order: never `starting` after `cancelled`");
    await until(() => !isAlive(pids[0]), { what: "the agent stopped" });
  });

test("events post in order for every cancel timing: `starting`, if any, before `cancelled` (FU-B 1)", async (t) => {
  for (const [i, when] of ["claim", "prepare", "spawned"].entries()) {
    const run = claimRun(`d${i}`);
    const g = gate();
    let reached = false;
    const fake = createFakeAdapter({ pollMs: 10, graceMs: 200, script: { lines: [], linger_ms: 30_000 },
      prepare: async () => { if (when === "prepare") { reached = true; await g.p; } } });
    const pids = [];
    const wrapped = { ...fake, start: async (r, ctx) => {
      const s = await fake.start(r, ctx);
      pids.push(s.pid);
      if (when === "spawned") { reached = true; await g.p; }
      return s;
    } };
    t.after(() => { for (const pid of pids) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } } });
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [wrapped] });
    await h.runner.start();
    await h.runner.claim();
    if (when === "claim") h.runner.cancel(run.run_id); // before the runner's first await ends
    else await until(() => reached, { what: when });
    if (when !== "claim") h.runner.cancel(run.run_id);
    g.open();
    await h.runner.idle();
    // `running` (the fake agent's init line, read before the cancel lands under load) may come in between.
    assert.deepEqual(types(h.posted).filter((x) => x !== "running"),
      when === "spawned" ? ["starting", "cancelled"] : ["cancelled"], when);
    assert.equal(pids.length, when === "spawned" ? 1 : 0, when);
  }
});

// ---- FU-B 6: the session id in the prompt ---------------------------------------------------------------------

test("the prompt names the session id the adapter fixed before the start, for check_in (FU-B 6)", async (t) => {
  const run = claimRun("c5");
  const sid = "3d9c8f2e-1b4a-4c6d-9e8f-0a1b2c3d4e5f";
  const fake = createFakeAdapter({ pollMs: 10 });
  const prompts = [];
  const seen = [];
  const withId = { ...fake, checkInId: (r) => { seen.push(r.id); return { client: "claude_code", id: sid }; },
    start: (r, ctx) => { prompts.push(ctx.prompt); return fake.start(r, ctx); } };
  const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [withId] });
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  assert.deepEqual(seen, [run.run_id]);
  assert.ok(prompts[0].includes(`\`claude_code: {session_id: "${sid}"}\``), prompts[0]);

  // An adapter without one (or one that throws, or returns junk): no line, the run still starts.
  const run2 = claimRun("c6");
  const prompts2 = [];
  const broken = { ...fake, checkInId: () => { throw new Error("x"); },
    start: (r, ctx) => { prompts2.push(ctx.prompt); return fake.start(r, ctx); } };
  const h2 = harness(t, { claims: [{ runs: [run2] }, { runs: [] }], adapters: [broken] });
  await h2.runner.start();
  await h2.runner.claim();
  await h2.runner.idle();
  assert.ok(!prompts2[0].includes("this session is"));
  assert.deepEqual(types(h2.posted), ["starting", "running", "succeeded"]);
});

// ---- FU10: claim again once a run frees its place ---------------------------------------------------------------

/**
 * A T3 Code stand-in with no timers of its own (the runner's manual clock drives everything): each run reports
 * `running` (and `waiting` on its plan in plan mode), then whatever the test `emit`s (the owner answering in T3 Code),
 * until the test ends it or the runner detaches it. `reattach` adopts a run file the same way (restart tests).
 */
function stubT3() {
  const handles = new Map();
  const makeHandle = (runId, first) => {
    const queue = [...first];
    let wakeUp = null;
    const handle = { detached: false, cancelled: false, closed: false };
    const push = (ev) => { queue.push(ev); wakeUp?.(); };
    handle.emit = (ev) => push(ev);
    handle.end = (ev = null) => { if (ev) push(ev); handle.closed = true; wakeUp?.(); };
    handle.next = async () => {
      while (!queue.length && !handle.closed) await new Promise((r) => { wakeUp = r; });
      wakeUp = null;
      return queue.length ? queue.shift() : null;
    };
    handles.set(runId, handle);
    return handle;
  };
  const adapter = {
    kind: "t3_code",
    probe: async () => ({ kind: "t3_code", ...DEFAULT_PROBE }),
    async start(run) {
      const handle = makeHandle(run.id, [{ status: "running" },
        ...(run.target.plan_mode === true ? [{ status: "waiting", detail_code: "plan_ready", plan: "# Plan" }] : [])]);
      return { external: { thread_id: `th-${run.id}` }, session_key: null, links: [], resume_command: null, handle, pid: null };
    },
    async *events(handle) {
      for (;;) {
        const ev = await handle.next();
        if (!ev) return;
        yield ev;
        if (["succeeded", "failed", "cancelled"].includes(ev.status)) return;
      }
    },
    cancel: async (handle) => { handle.cancelled = true; handle.end({ status: "cancelled" }); },
    detach: (handle) => { handle.detached = true; handle.end(); },
    reattach: async (record) => makeHandle(record.run_id, []),
    finish: () => null,
  };
  return { adapter, handles };
}

const t3Run = (pair, over = {}) => {
  const base = claimRun(pair);
  return { ...base, ...over, target: { ...base.target, adapter: "t3_code", ...(over.target ?? {}) } };
};

test("a plan approved in Tangence: the run ended `succeeded` is detached, and the same answer claims its continue run (FU10, FU11)",
  async (t) => {
    const planned = t3Run("f1", { plan_mode: true, target: { plan_mode: true } });
    const other = t3Run("f2");
    const cont = t3Run("f3", { kind: "continue", resume_of: planned.run_id, note: null });
    const ended = [{ run_id: planned.run_id, status: "succeeded" }];
    // The wake's claim answer ends the approved run and offers its continue run; every later answer repeats that
    // `ended` (the backend may), which must not make the connector claim again and again. Since 2.3.2 the plan
    // waiting on its owner takes no place, so the wake's claim has room for the continue run at once.
    const { adapter, handles } = stubT3();
    const h = harness(t, { maxRuns: 2, adapters: [adapter],
      claims: [{ runs: [planned, other] }, { runs: [cont], ended }, { runs: [cont], ended }] });
    const clock = manualClock();
    const runner = h.make({ clock });
    t.after(() => runner.stop());
    await runner.start();
    await runner.claim();
    await until(() => types(h.posted, planned.run_id).includes("waiting") && types(h.posted, other.run_id).includes("running"),
      { what: "the plan waiting, the other run running" });

    runner.onFrame({ type: "run.wake" });
    await until(() => types(h.posted, cont.run_id).includes("running"), { what: "the continue run running" });
    assert.deepEqual(h.claimBodies()[1], { max: 1, active: [planned.run_id, other.run_id] },
      "the wake's claim: the waiting plan takes no place, and stays in `active`");
    assert.ok(h.sink.events().some((e) => e.event === "run_detached" && e.run_id === planned.run_id));
    assert.ok(!h.sink.events().some((e) => e.event === "claim_over_capacity"));
    assert.equal(handles.get(planned.run_id).detached, true, "detached, not stopped");
    assert.equal(handles.get(planned.run_id).cancelled, false);
    assert.deepEqual(types(h.posted, planned.run_id), ["starting", "running", "waiting"], "nothing more for the ended run");
    assert.equal(runner.running(), 2);

    // The detached run had freed its place when it started waiting (the wake's claim counted that): no claim more.
    // Nor does the repeated `ended` (a run already closed): no claim until the regular one.
    await clock.advance(CLAIM_INTERVAL_MS - 1);
    assert.equal(h.claimBodies().length, 2, "no claim storm");
    assert.ok(FREED_CLAIM_MS < CLAIM_INTERVAL_MS);
    assert.equal(runner.running(), 2);
  });

test("a run that finishes claims again shortly; a burst of ends makes one claim; a claim in between makes none (FU10)",
  async (t) => {
    const a = t3Run("f4");
    const b = t3Run("f5");
    const c = t3Run("f6");
    const { adapter, handles } = stubT3();
    const h = harness(t, { maxRuns: 3, adapters: [adapter], claims: [{ runs: [a, b, c] }, { runs: [] }] });
    const clock = manualClock();
    const runner = h.make({ clock });
    t.after(() => runner.stop());
    await runner.start();
    await runner.claim();
    await until(() => [a, b, c].every((r) => types(h.posted, r.run_id).includes("running")), { what: "running" });

    handles.get(a.run_id).end({ status: "succeeded" });
    handles.get(b.run_id).end({ status: "failed", error_code: "agent_exit" });
    await until(() => types(h.posted, a.run_id).includes("succeeded") && types(h.posted, b.run_id).includes("failed"),
      { what: "both ended" });
    assert.equal(h.claimBodies().length, 1, "not before the delay");
    await clock.advance(FREED_CLAIM_MS);
    await until(() => h.claimBodies().length >= 2, { what: "the follow-up claim" });
    assert.equal(h.claimBodies().length, 2, "one claim for both ends");
    assert.deepEqual(h.claimBodies()[1], { max: 2, active: [c.run_id] });
    await clock.advance(FREED_CLAIM_MS * 10);
    assert.equal(h.claimBodies().length, 2);

    // A claim (a wake) before the follow-up counts the freed place already: the follow-up is dropped.
    handles.get(c.run_id).end({ status: "succeeded" });
    await until(() => types(h.posted, c.run_id).includes("succeeded"), { what: "c ended" });
    await runner.claim();
    assert.deepEqual(h.claimBodies()[2], { max: 3, active: [] });
    await clock.advance(FREED_CLAIM_MS * 10);
    assert.equal(h.claimBodies().length, 3);
  });

test("no claim after stop or revoke, even when a run frees its place (FU10)", async (t) => {
  const a = t3Run("f7");
  const { adapter, handles } = stubT3();
  const h = harness(t, { adapters: [adapter], claims: [{ runs: [a] }, { runs: [] }] });
  const clock = manualClock();
  const runner = h.make({ clock });
  t.after(() => runner.stop());
  await runner.start();
  await runner.claim();
  await until(() => types(h.posted, a.run_id).includes("running"), { what: "running" });
  handles.get(a.run_id).end({ status: "succeeded" });
  await until(() => types(h.posted, a.run_id).includes("succeeded"), { what: "ended" });
  runner.stop();
  await clock.advance(CLAIM_INTERVAL_MS * 2);
  assert.equal(h.claimBodies().length, 1, "stopped: the pending follow-up claim is dropped");
  assert.deepEqual(clock.pending(), [], "no timer left");

  // Revoked: the 401 stops claims; a run that ends afterwards schedules none.
  const b = t3Run("f8");
  const stub2 = stubT3();
  const claims = [];
  const api = {
    claim: async (body) => {
      claims.push(body);
      if (claims.length > 1) throw Object.assign(new Error("x"), { status: 401, revoked: true, code: "machine_revoked" });
      return { runs: [b] };
    },
    postEvent: async () => ({ ok: true }),
  };
  const clock2 = manualClock();
  const r2 = h.make({ clock: clock2, api, registry: createRegistry([stub2.adapter]) });
  t.after(() => r2.stop());
  await r2.start();
  await r2.claim();
  await until(() => stub2.handles.has(b.run_id) && r2.running() === 1, { what: "b running" });
  await r2.claim();
  assert.equal(h.revoked(), "machine_revoked");
  stub2.handles.get(b.run_id).end({ status: "succeeded" });
  await until(() => r2.running() === 0, { what: "b ended" });
  await clock2.advance(CLAIM_INTERVAL_MS * 2);
  assert.equal(claims.length, 2, "revoked: no claim");
});

// ---- FU11: a run waiting on its owner takes no place ------------------------------------------------------------

test("a T3 Code run waiting on its owner frees its place: the next run is claimed, the waiting one stays in `active` (FU11)",
  async (t) => {
    const planned = t3Run("a5", { plan_mode: true, target: { plan_mode: true } });
    const next = t3Run("a6");
    const { adapter, handles } = stubT3();
    const h = harness(t, { maxRuns: 1, adapters: [adapter], claims: [{ runs: [planned] }, { runs: [next] }, { runs: [] }] });
    const clock = manualClock();
    const runner = h.make({ clock });
    t.after(() => runner.stop());
    await runner.start();
    await runner.claim();
    await until(() => types(h.posted, planned.run_id).includes("waiting"), { what: "the plan waiting" });
    assert.deepEqual(h.claimBodies()[0], { max: 1, active: [] });
    assert.equal(runner.load().active_runs, 0, "the relay's hello: a waiting run isn't an active run");
    assert.deepEqual(h.loads, [0, 1, 0], "the relay load: 1 while it runs, 0 once it waits");
    assert.equal(runner.running(), 1, "still followed");
    assert.equal(runner.placesTaken(), 0);
    assert.equal(h.claimBodies().length, 1, "not before the delay");

    await clock.advance(FREED_CLAIM_MS);
    await until(() => types(h.posted, next.run_id).includes("running"), { what: "the next run running" });
    assert.deepEqual(h.claimBodies()[1], { max: 1, active: [planned.run_id] },
      "the follow-up claim has the waiting run's place, and still reports the waiting run");
    assert.deepEqual(runner.active(), [planned.run_id, next.run_id]);
    assert.equal(runner.load().active_runs, 1);
    assert.deepEqual(h.loads.at(-1), 1);
    assert.equal(h.store.read(planned.run_id).status, "waiting", "persisted");
    assert.equal(h.store.read(planned.run_id).final, false);

    // The next claim still lists the waiting run (the backend's keep-alive and `connector_lost` sweep need it).
    await runner.claim();
    assert.deepEqual(h.claimBodies()[2], { max: 0, active: [planned.run_id, next.run_id] });
    assert.equal(handles.get(planned.run_id).cancelled, false);
  });

test("a waiting run resumed in T3 Code takes a place again, even past max_runs, and nothing is cancelled (FU11)",
  async (t) => {
    const asks = t3Run("a7");
    const next = t3Run("a8");
    const { adapter, handles } = stubT3();
    const h = harness(t, { maxRuns: 1, adapters: [adapter], claims: [{ runs: [asks] }, { runs: [next] }, { runs: [] }] });
    const clock = manualClock();
    const runner = h.make({ clock });
    t.after(() => runner.stop());
    await runner.start();
    await runner.claim();
    await until(() => types(h.posted, asks.run_id).includes("running"), { what: "running" });
    handles.get(asks.run_id).emit({ status: "waiting", detail_code: "input_needed" });
    await until(() => types(h.posted, asks.run_id).includes("waiting"), { what: "a question waiting" });
    assert.equal(runner.load().active_runs, 0);
    await clock.advance(FREED_CLAIM_MS);
    await until(() => types(h.posted, next.run_id).includes("running"), { what: "the next run running" });
    assert.equal(runner.load().active_runs, 1);

    // The owner answers in T3 Code: the run works again and takes its place back, the machine is now 2 over 1.
    handles.get(asks.run_id).emit({ status: "running" });
    await until(() => types(h.posted, asks.run_id).filter((x) => x === "running").length === 2, { what: "resumed" });
    assert.equal(runner.load().active_runs, 2, "over the cap: the owner chose to resume it");
    assert.equal(runner.placesTaken(), 2);
    assert.deepEqual(h.loads.slice(-2), [1, 2], "the relay load: 1, then 2 on the resume");
    await runner.claim();
    assert.deepEqual(h.claimBodies()[2], { max: 0, active: [asks.run_id, next.run_id] }, "no room, never negative");
    await clock.advance(CLAIM_INTERVAL_MS);
    for (const r of [asks, next]) {
      assert.equal(handles.get(r.run_id).cancelled, false, "never cancelled for capacity");
      assert.ok(!types(h.posted, r.run_id).some((x) => ["cancelled", "failed", "succeeded"].includes(x)));
    }

    // Waiting again frees the place again; its end then frees nothing more (one follow-up claim, from the wait).
    handles.get(asks.run_id).emit({ status: "waiting", detail_code: "plan_ready", plan: "# Plan" });
    await until(() => runner.load().active_runs === 1, { what: "waiting again" });
    const before = h.claimBodies().length;
    handles.get(asks.run_id).end({ status: "succeeded" });
    await until(() => types(h.posted, asks.run_id).includes("succeeded"), { what: "ended" });
    assert.equal(runner.load().active_runs, 1);
    await clock.advance(FREED_CLAIM_MS);
    assert.equal(h.claimBodies().length, before + 1, "one claim, for the wait");
    assert.deepEqual(h.claimBodies().at(-1), { max: 0, active: [next.run_id] });
  });

test("a headless run is unaffected: a progress `waiting` keeps its place; its plan ends the run and frees it (FU11)",
  { skip: process.platform === "win32" }, async (t) => {
    const waits = claimRun("a9");
    const h = harness(t, { maxRuns: 1, claims: [{ runs: [waits] }, { runs: [] }], script: {
      lines: [{ line: { type: "status", status: "waiting", detail_code: "plan_ready" } }], linger_ms: 30_000 } });
    const clock = manualClock();
    const runner = h.make({ clock });
    t.after(() => runner.stop());
    await runner.start();
    await runner.claim();
    await until(() => types(h.posted, waits.run_id).includes("waiting"), { what: "waiting" });
    assert.equal(runner.load().active_runs, 1, "a headless agent's process still works: it keeps its place");
    assert.ok(!h.loads.slice(1).includes(0));
    await clock.advance(FREED_CLAIM_MS);
    assert.equal(h.claimBodies().length, 1, "no follow-up claim");
    await runner.claim();
    assert.deepEqual(h.claimBodies()[1], { max: 0, active: [waits.run_id] });
    runner.cancel(waits.run_id);
    await runner.idle();

    // Headless plan mode (Claude Code, Codex): the plan ends the process, which frees the place, as before.
    const planned = claimRun("b3", { plan_mode: true, target: { ...claimRun("b3").target, plan_mode: true } });
    const h2 = harness(t, { maxRuns: 1, claims: [{ runs: [planned] }, { runs: [] }],
      script: { lines: [{ line: { type: "result", ok: true, plan: "1. Read." } }] } });
    const clock2 = manualClock();
    const r2 = h2.make({ clock: clock2 });
    t.after(() => r2.stop());
    await r2.start();
    await r2.claim();
    await r2.idle();
    assert.deepEqual(types(h2.posted, planned.run_id), ["starting", "running", "waiting"]);
    assert.equal(r2.load().active_runs, 0);
    assert.deepEqual(h2.loads, [0, 1, 0]);
    await clock2.advance(FREED_CLAIM_MS);
    await until(() => h2.claimBodies().length === 2, { what: "the follow-up claim" });
    assert.deepEqual(h2.claimBodies()[1], { max: 1, active: [] });
  });

test("a connector restarted while a T3 Code run waits adopts it without counting it (FU11)", async (t) => {
  const { adapter, handles } = stubT3();
  const runId = ids.run("c7");
  const h = harness(t, { maxRuns: 1, adapters: [adapter], claims: [{ runs: [] }] });
  const rec = h.store.create({ run_id: runId, adapter: "t3_code", kind: "batch", slot_id: "s_" + "ab".repeat(6) });
  h.store.write({ ...rec, status: "waiting", external: { thread_id: "th-1" }, starting_queued: true });
  const clock = manualClock();
  const loads = [];
  const runner = h.make({ clock, onLoad: (n) => loads.push(n) });
  t.after(() => runner.stop());
  await runner.start();
  assert.ok(handles.has(runId), "adopted");
  assert.equal(runner.running(), 1);
  assert.equal(runner.load().active_runs, 0);
  assert.deepEqual(loads, [0]);
  await runner.claim();
  assert.deepEqual(h.claimBodies()[0], { max: 1, active: [runId] });
  handles.get(runId).emit({ status: "running" });
  await until(() => runner.load().active_runs === 1, { what: "resumed" });
  assert.deepEqual(loads, [0, 1]);
});
