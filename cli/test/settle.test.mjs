// Settling the T3 Code thread of a finished triage or cleanup run (src/settler.mjs, the adapter's `settle`): against
// the fake T3 server, through the runner, and with stand-in adapters where only the runner's side matters.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { tempDir, ids, assertNoCanary } from "../testkit/index.mjs";
import { fakeT3 } from "../testkit/fake-t3.mjs";
import { harness, claimRun, until } from "../testkit/runner-harness.mjs";
import { defaultConnector, saveConnector } from "../src/config.mjs";
import { uuidv5 } from "../src/adapters/index.mjs";
import { createT3Adapter, saveSession, settleBlocker, threadIdFor, DEFAULT_ORIGIN } from "../src/adapters/t3code.mjs";
import { SETTLE_ATTEMPTS, SETTLE_MAX_AGE_MS, endRefused, settleMark } from "../src/settler.mjs";

const guardFetch = (url, init) => (String(url).startsWith(DEFAULT_ORIGIN)
  ? Promise.reject(new TypeError("fetch failed")) : fetch(url, init));
const FAST = { delaysMs: [5], timeoutMs: 2_000 };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const settles = (t3) => t3.requests.filter((r) => r.payload?.type === "thread.auto-settle").map((r) => r.payload);
/** The settle's reads of the thread: every subscription after the follower's own. */
const reads = (t3) => Math.max(0, t3.requests.filter((r) => r.tag === "orchestration.subscribeThread").length - 1);
const SETTLE_EVENTS = ["run_settled", "run_settle_skipped", "run_settle_failed"];
const outcomes = (h) => h.sink.events().filter((e) => SETTLE_EVENTS.includes(e.event))
  .map((e) => [e.event, e.reason ?? e.code ?? null]);

/** A signed-in T3 adapter on a temp home. */
function t3Adapter(t, t3, opts = {}) {
  const tmp = tempDir("tangence-settle-");
  t.after(tmp.cleanup);
  const home = path.join(tmp.dir, "home");
  saveSession(home, { token: "t3-session-token", session_id: "sess-1", method: "pair", environment_id: "env-test-1",
    origin: t3.url, expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(), issued_at: new Date().toISOString() });
  saveConnector(home, { ...defaultConnector({ label: "Test" }), t3: { url: t3.url } });
  const env = { HOME: path.join(tmp.dir, "user"), PATH: path.join(tmp.dir, "bin") };
  const make = () => createT3Adapter({ home, env, fetch: guardFetch, settleMs: 10, reconnectMs: [5], cancelWaitMs: 500, ...opts });
  return { home, env, make, adapter: make() };
}

const t3Run = (pair, kind = "triage", over = {}) => {
  const base = claimRun(pair);
  return { ...base, kind, ...(kind === "batch" ? {} : { batch_id: null }), ...over,
    target: { ...base.target, adapter: "t3_code", provider_instance_id: "codex", model: "gpt-6.2-sol", ...over.target } };
};

/** The runner on the T3 adapter with one claimed run, up to `running`. */
async function started(t, run, { t3Opts, make = {}, h: hOpts = {} } = {}) {
  const t3 = await fakeT3(t3Opts);
  t.after(t3.close);
  const a = t3Adapter(t, t3);
  const h = harness(t, { home: a.home, claims: [{ runs: [run] }, { runs: [] }], adapters: [a.adapter],
    cfg: { t3: { url: t3.url } }, ...hOpts });
  const next = (extra = {}) => {
    const r = h.make({ env: a.env, settleOpts: FAST, ...make, ...extra });
    t.after(() => r.stop());
    return r;
  };
  const runner = next();
  await runner.start();
  await runner.claim();
  // Or already ended: a short wall time may pass before `running` on a busy machine.
  await until(() => h.posted.some((p) => ["running", "failed"].includes(p.type)), { what: "running", timeoutMs: 15_000 });
  const id = threadIdFor(run.run_id);
  return { t3, h, a, runner, next, id, end: (status = "completed") => t3.event(id, "run.updated", { id: `${id}-run-1`, status }) };
}

/** A thread whose one turn (the launch's) completed, for the adapter's `settle` alone. */
function endedThread(t3, runId) {
  const id = threadIdFor(runId);
  t3.userTurn(id, { messageId: "m1", text: "go", runId: "turn-1", ordinal: 1 });
  t3.event(id, "run.updated", { id: "turn-1", status: "completed" });
  return { id, record: { run_id: runId, external: { thread_id: id } } };
}

test("a triage and a cleanup that succeed are settled, once, after Tangence has their end", async (t) => {
  for (const [pair, kind] of [["a1", "triage"], ["a2", "cleanup"]]) {
    const run = t3Run(pair, kind);
    const s = await started(t, run);
    let postedFirst = null;
    const dispatch = s.t3.rpc["orchestration.dispatchCommand"];
    s.t3.rpc["orchestration.dispatchCommand"] = (p, r) => {
      postedFirst ??= s.h.posted.some((e) => e.type === "succeeded");
      dispatch(p, r);
    };
    const before = s.t3.thread(s.id).projection.thread.updatedAt;
    s.end();
    await until(() => outcomes(s.h).length, { what: "settled" });
    assert.deepEqual(outcomes(s.h), [["run_settled", null]], kind);
    assert.equal(postedFirst, true, "the outcome is reported before");
    assert.deepEqual(settles(s.t3), [{ type: "thread.auto-settle", commandId: uuidv5(`${run.run_id}:t3-settle:1`),
      threadId: s.id, snapshotAt: before }], "never thread.settle; the read's updatedAt as it came");
    assert.equal(s.t3.thread(s.id).projection.thread.settledOverride, "settled");
    assert.deepEqual(s.h.posted.map((p) => p.type), ["starting", "running", "succeeded"]);
    assert.equal(s.h.store.read(run.run_id).settle, null);
    assertNoCanary(s.h.sink.lines);
    // Nothing is left for a restart.
    s.runner.stop();
    await s.next().start();
    await pause(40);
    assert.equal(settles(s.t3).length, 1);
  }
});

test("another kind or another end is never settled, nor even read", async (t) => {
  const answer = (status, body) => ({ status, body });
  const cases = [
    ["a batch", t3Run("b1", "batch"), (s) => s.end(), "succeeded"],
    ["a failed run", t3Run("b2"), (s) => s.end("failed"), "failed"],
    ["a run stopped in T3 Code", t3Run("b3"), (s) => s.end("interrupted"), "cancelled"],
    ["a run cancelled in Tangence", t3Run("b4"), (s) => s.runner.cancel(s.run.run_id), "cancelled"],
    ["a run waiting on a question in T3 Code", t3Run("b5"), (s) => {
      s.t3.event(s.id, "runtime-request.updated", { id: "q1", status: "pending" });
      s.end("waiting");
    }, "waiting"],
    ["a wall-time stop", t3Run("b6", "cleanup", { limits: { wall_minutes: 1 } }), () => {}, "failed", { wallMinuteMs: 400 }],
  ];
  for (const [what, run, act, end, make] of cases) {
    const s = await started(t, run, { make });
    act({ ...s, run });
    await until(() => s.h.posted.some((p) => p.type === end), { what });
    await pause(60);
    assert.equal(reads(s.t3), 0, what);
    assert.deepEqual(settles(s.t3), [], what);
    assert.deepEqual(outcomes(s.h), [], what);
    assert.ok(!s.h.store.read(run.run_id).settle, what);
  }

  // The agent finished, but the backend says the run is cancelled, ended another way, or unknown there.
  for (const [pair, res] of [["c1", answer(200, { status: "cancelled", applied: false })],
    ["c2", answer(200, { status: "failed", applied: false })], ["c3", answer(404, { error: "run_not_found" })],
    ["c4", answer(422, { error: "invalid_event" })]]) {
    const run = t3Run(pair);
    const s = await started(t, run, { h: { eventRoutes: { [run.run_id]: [answer(200, { status: "starting" }),
      answer(200, { status: "running" }), res] } } });
    s.end();
    await until(() => s.h.store.read(run.run_id).final && !s.h.store.read(run.run_id).pending_events.length, { what: pair });
    await s.runner.idle();
    await pause(60);
    assert.equal(reads(s.t3), 0, pair);
    assert.deepEqual(outcomes(s.h), [], pair);
    assert.deepEqual(s.h.store.listToSettle(), [], pair);
  }
});

test("the mark: only a triage or cleanup that succeeded, on an adapter that settles, with its last turn known", () => {
  const at = "2026-12-20T10:00:00.000Z";
  const base = { record: { kind: "triage", orphaned: false, created_at: at }, adapter: { settle() {} },
    handle: { turn: "r1" }, ev: { status: "succeeded" }, at };
  assert.deepEqual(settleMark(base), { turn: "r1", attempts: 0, since: at });
  for (const kind of ["batch", "continue", null]) {
    assert.equal(settleMark({ ...base, record: { ...base.record, kind } }), null, String(kind));
  }
  for (const status of ["failed", "cancelled"]) assert.equal(settleMark({ ...base, ev: { status } }), null, status);
  assert.equal(settleMark({ ...base, record: { ...base.record, orphaned: true } }), null);
  assert.equal(settleMark({ ...base, adapter: {} }), null, "an adapter without settle");
  assert.equal(settleMark({ ...base, handle: { turn: null } }), null);
  assert.equal(settleMark({ ...base, record: { ...base.record, created_at: "2026-12-18T10:00:00.000Z" } }), null, "found days later");
  assert.equal(endRefused({ type: "succeeded" }, { status: "succeeded" }), false);
  assert.equal(endRefused({ type: "succeeded" }, { ok: true }), false);
  assert.equal(endRefused({ type: "running" }, { status: "cancelled" }), true);
});

test("a thread the owner used, kept or put away, or with work left in it, is left alone", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { adapter } = t3Adapter(t, t3);
  const when = "2026-12-20T11:00:00.000Z";
  const cases = {
    newer_turn: (id) => t3.userTurn(id, { messageId: "m2", text: "and this?", runId: "turn-2", ordinal: 2, status: "completed" }),
    thread_used: (id) => t3.event(id, "message.updated", { id: "m2", runId: "turn-1", role: "user", text: "wait",
      streaming: false, creationSource: "web" }),
    queued: (id) => t3.event(id, "run.created", { id: "turn-0", ordinal: 0, status: "queued", userMessageId: "m0" }),
    not_completed: (id) => t3.event(id, "run.updated", { id: "turn-1", status: "failed" }),
    request_pending: (id) => t3.event(id, "runtime-request.updated", { id: "q", status: "pending" }),
    pinned: (id) => t3.touch(id, { pinnedAt: when }),
    snoozed: (id) => t3.touch(id, { snoozedUntil: when }),
    auto_settle_off: (id) => t3.touch(id, { autoSettleDisabledAt: when }),
    already_settled: (id) => t3.touch(id, { settledOverride: "settled", settledAt: when }),
    reopened: (id) => t3.touch(id, { settledOverride: "active" }),
    archived: (id) => t3.touch(id, { archivedAt: when }),
  };
  for (const [i, [code, change]] of Object.entries(cases).entries()) {
    const { id, record } = endedThread(t3, ids.run(`d${i.toString(16)}`));
    change(id);
    assert.deepEqual(await adapter.settle(record, { turn: "turn-1", attempt: 1 }), { result: "skipped", code }, code);
  }
  const busy = endedThread(t3, ids.run("de"));
  t3.thread(busy.id).projection.subagents = [{ id: "s", status: "running" }];
  assert.deepEqual(await adapter.settle(busy.record, { turn: "turn-1", attempt: 1 }), { result: "retry", code: "background_work" },
    "it may be over a moment later");
  assert.deepEqual(settles(t3), []);

  // The other shapes of work left, and T3 Code's own turns, which aren't the owner's.
  const { id } = endedThread(t3, ids.run("df"));
  const p = t3.thread(id).projection;
  assert.equal(settleBlocker(p, "turn-1"), null);
  const left = (over) => settleBlocker({ ...p, ...over }, "turn-1");
  assert.equal(left({ subagents: [{ id: "s", status: "completed", completionDelivery: { state: "pending" } }] }), "background_work");
  assert.equal(left({ subagents: [{ id: "s", status: "completed", completionDelivery: { state: "delivered" } }] }), null);
  assert.equal(left({ providerThreads: [{ id: "pt", pendingBackgroundTasks: [{ taskId: "x", kind: "background_task" }] }] }), "background_work");
  assert.equal(left({ providerThreads: [{ id: "pt", pendingBackgroundTasks: [{ taskId: "x", kind: "command", awaited: true }] }] }), "background_work");
  assert.equal(left({ providerThreads: [{ id: "pt", pendingBackgroundTasks: [{ taskId: "x", kind: "command" }, { taskId: "y", kind: "monitor" }] }] }),
    null, "a command nobody waits on, as T3 Code has it");
  assert.equal(left({ turnItems: [{ id: "i", type: "dynamic_tool", status: "running" }] }), "background_work");
  assert.equal(left({ turnItems: [{ id: "i", type: "dynamic_tool", status: "completed" }] }), null);
  assert.equal(left({ thread: { ...p.thread, guestShare: { messages: [{ status: "pending" }] } } }), "request_pending");
  assert.equal(left({ thread: { ...p.thread, pullRequests: [{ watch: { startedAt: when }, source: "manual" }] } }), "background_work");
  const two = (creationSource) => settleBlocker({ ...p, runs: [...p.runs, { id: "turn-2", ordinal: 2, status: "completed", userMessageId: "m2" }],
    messages: [...p.messages, ...(creationSource ? [{ id: "m2", role: "user", creationSource }] : [])] }, "turn-2");
  assert.equal(two("server"), null, "T3 Code went on by itself, and the run was followed to there");
  assert.equal(two("web"), "thread_used");
  assert.equal(two(null), "thread_used", "a turn without its message");

  // T3 Code relays some of the owner's words itself: `server`, but by the user.
  const relayed = (id, createdBy) => settleBlocker({ ...p, messages: [...p.messages,
    { id, role: "user", createdBy, creationSource: "server", runId: "turn-1" }] }, "turn-1");
  assert.equal(relayed("async-answer:q1", "user"), "thread_used");
  assert.equal(relayed("approval-feedback:q1", "user"), "thread_used");
  assert.equal(relayed("limit-resume:x:1", "user"), null, "T3 Code went on after a usage limit");
  assert.equal(relayed("wake:1", "agent"), null);
});

test("a long thread: what the owner wrote early on still counts, and an untouched one is settled", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { adapter } = t3Adapter(t, t3);
  const work = (id, runId, n) => {
    for (let i = 0; i < n; i += 1) t3.event(id, "turn-item.updated", { id: `${runId}-i${i}`, runId, type: "command_execution", status: "completed" });
  };
  const cases = [
    ["wrote during the run", { result: "skipped", code: "thread_used" }, (id) => {
      t3.event(id, "message.updated", { id: "m2", runId: "turn-1", role: "user", text: "also this", creationSource: "web", createdBy: "user" });
      work(id, "turn-1", 200);
      return "turn-1";
    }],
    ["a second turn, followed to its end", { result: "skipped", code: "thread_used" }, (id) => {
      t3.userTurn(id, { messageId: "m2", text: "and this", runId: "turn-2", ordinal: 2, status: "completed" });
      work(id, "turn-2", 200);
      return "turn-2";
    }],
    ["untouched", { result: "settled" }, (id) => { work(id, "turn-1", 200); return "turn-1"; }],
  ];
  for (const [i, [what, want, act]] of cases.entries()) {
    const { id, record } = endedThread(t3, ids.run(`e${i + 10}`));
    assert.deepEqual(await adapter.settle(record, { turn: act(id), attempt: 1 }), want, what);
  }
});

test("stopping the connector lets go of a request T3 Code never answers", async (t) => {
  for (const [pair, tag] of [["1f", "orchestration.subscribeThread"], ["2f", "orchestration.dispatchCommand"]]) {
    const s = await started(t, t3Run(pair));
    let asked = false;
    s.t3.rpc[tag] = () => { asked = true; };
    s.end();
    await until(() => asked, { what: tag });
    s.runner.stop();
    await until(() => s.t3.sockets() === 0, { what: `${tag}: the socket let go`, timeoutMs: 3_000 });
    assert.equal(s.h.store.listToSettle().length, 1, "the next connector finishes it");
  }
});

test("the owner replies between the run's end and the settle: the thread stays", async (t) => {
  const run = t3Run("e1");
  const s = await started(t, run);
  const read = s.t3.rpc["orchestration.subscribeThread"];
  s.t3.rpc["orchestration.subscribeThread"] = (p, r) => {
    s.t3.userTurn(s.id, { messageId: "own", text: "one more thing", runId: "own-run", ordinal: 2 });
    read(p, r);
  };
  s.end();
  await until(() => outcomes(s.h).length, { what: "skipped" });
  assert.deepEqual(outcomes(s.h), [["run_settle_skipped", "newer_turn"]]);
  assert.deepEqual(settles(s.t3), []);
});

test("refused because T3 Code still wrote to the thread: read again, a new commandId, settled", async (t) => {
  const run = t3Run("e2");
  const s = await started(t, run);
  const read = s.t3.rpc["orchestration.subscribeThread"];
  let late = 2;
  s.t3.rpc["orchestration.subscribeThread"] = (p, r) => { read(p, r); if (late-- > 0) s.t3.touch(s.id); };
  s.end();
  await until(() => outcomes(s.h).length, { what: "settled" });
  assert.deepEqual(outcomes(s.h), [["run_settled", null]]);
  const sent = settles(s.t3);
  assert.deepEqual(sent.map((c) => c.commandId), [1, 2, 3].map((n) => uuidv5(`${run.run_id}:t3-settle:${n}`)));
  assert.equal(new Set(sent.map((c) => c.snapshotAt)).size, 3, "each on its own read");
});

test("refused every time: given up after the last try, for good", async (t) => {
  const run = t3Run("e3");
  const s = await started(t, run);
  const read = s.t3.rpc["orchestration.subscribeThread"];
  s.t3.rpc["orchestration.subscribeThread"] = (p, r) => { read(p, r); s.t3.touch(s.id); };
  s.end();
  await until(() => outcomes(s.h).length, { what: "given up" });
  assert.deepEqual(outcomes(s.h), [["run_settle_failed", "t3_failed"]]);
  assert.equal(settles(s.t3).length, SETTLE_ATTEMPTS);
  assert.equal(s.h.store.read(run.run_id).settle, null);
  assert.deepEqual(s.h.posted.map((p) => p.type), ["starting", "running", "succeeded"]);
});

test("a T3 Code that doesn't know the command: one try, and the runs on the same socket go on", async (t) => {
  const run = t3Run("e4");
  const other = t3Run("e5");
  const s = await started(t, run, { t3Opts: { autoSettle: false }, h: { claims: [{ runs: [run, other] }, { runs: [] }] } });
  await until(() => s.h.posted.filter((p) => p.type === "running").length === 2, { what: "both running" });
  s.end();
  await until(() => outcomes(s.h).length, { what: "failed" });
  assert.deepEqual(outcomes(s.h), [["run_settle_failed", "t3_protocol"]]);
  assert.equal(settles(s.t3).length, 1);
  assert.equal(s.runner.running(), 1);
  assert.ok(!s.h.sink.events().some((e) => e.event === "t3_watch_retry"), "the shared socket stayed open");
});

test("a missing scope is given up at once; the socket dropping at the command is tried again", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { adapter } = t3Adapter(t, t3);
  const { record } = endedThread(t3, ids.run("f1"));
  const dispatch = t3.rpc["orchestration.dispatchCommand"];
  t3.rpc["orchestration.dispatchCommand"] = (_p, r) => r.fail([{ _tag: "Fail", error: { _tag: "EnvironmentAuthorizationError" } }]);
  assert.deepEqual(await adapter.settle(record, { turn: "turn-1", attempt: 1 }), { result: "failed", code: "t3_auth" });
  t3.rpc["orchestration.dispatchCommand"] = dispatch;

  // Dropped before T3 Code took it, then after: the next read shows what became of it.
  for (const [pair, taken, want] of [["f2", false, ["run_settled", null]], ["f3", true, ["run_settle_skipped", "already_settled"]]]) {
    const s = await started(t, t3Run(pair));
    const real = s.t3.rpc["orchestration.dispatchCommand"];
    let drops = 1;
    s.t3.rpc["orchestration.dispatchCommand"] = (p, r) => {
      if (drops-- <= 0) { real(p, r); return; }
      if (taken) real(p, { ...r, exit() {} });
      s.t3.dropSockets();
    };
    s.end();
    await until(() => outcomes(s.h).length, { what: pair });
    assert.deepEqual(outcomes(s.h), [want], pair);
    assert.equal(s.t3.thread(s.id).projection.thread.settledOverride, "settled");
  }
});

test("runs that end together share one socket, let go after; a T3 Code that isn't running is worth another try", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { adapter } = t3Adapter(t, t3);
  const records = ["f4", "f5", "f6"].map((p) => endedThread(t3, ids.run(p)).record);
  const got = await Promise.all(records.map((r) => adapter.settle(r, { turn: "turn-1", attempt: 1 })));
  assert.deepEqual(got, records.map(() => ({ result: "settled" })));
  assert.equal(t3.calls.filter((c) => c.key === "UPGRADE /ws").length, 1, "one socket for all three");
  await until(() => t3.sockets() === 0, { what: "the socket let go" });
  const gone = createT3Adapter({ home: t3Adapter(t, t3).home, env: { HOME: "/nonexistent" }, fetch: () => Promise.reject(new TypeError("down")) });
  assert.deepEqual(await gone.settle(records[0], { turn: "turn-1", attempt: 1 }), { result: "retry", code: "t3_not_running" });
});

test("a restart between the end and the settle finishes it once; tries count across restarts", async (t) => {
  const run = t3Run("a3");
  const s = await started(t, run);
  const real = s.t3.rpc["orchestration.dispatchCommand"];
  let asked = false;
  s.t3.rpc["orchestration.dispatchCommand"] = () => { asked = true; }; // never answers: the connector dies here
  s.end();
  await until(() => asked, { what: "the first try" });
  s.runner.stop();
  const rec = s.h.store.read(run.run_id);
  assert.equal(rec.settle.attempts, 1);
  assert.deepEqual(rec.pending_events, []);
  assert.deepEqual(s.h.store.listOpen(), [], "`tangence status` doesn't list it as unreported");
  s.t3.rpc["orchestration.dispatchCommand"] = real;
  const second = s.next();
  await second.start();
  await until(() => outcomes(s.h).length, { what: "settled after the restart" });
  assert.deepEqual(outcomes(s.h), [["run_settled", null]]);
  assert.equal(settles(s.t3).at(-1).commandId, uuidv5(`${run.run_id}:t3-settle:2`));
  assert.equal(s.h.posted.filter((p) => p.type === "succeeded").length, 1);
  second.stop();
  await s.next().start();
  await pause(40);
  assert.equal(settles(s.t3).length, 2, "the third connector has nothing to do");
});

test("a restart before the end was posted: posted first, then settled", async (t) => {
  const run = t3Run("a4");
  let down = true;
  const s = await started(t, run, { h: { eventRoutes: { [run.run_id]: [{ status: 200, body: {} }, { status: 200, body: {} },
    () => (down ? { status: 503, body: {} } : { status: 200, body: { status: "succeeded" } })] } } });
  s.end();
  await until(() => s.h.store.read(run.run_id).final, { what: "ended" });
  await pause(30);
  assert.equal(reads(s.t3), 0, "nothing before Tangence has the end");
  s.runner.stop();
  down = false;
  await s.next().start();
  await until(() => outcomes(s.h).length, { what: "settled" });
  assert.deepEqual(outcomes(s.h), [["run_settled", null]]);
  assert.equal(s.h.posted.filter((p) => p.type === "succeeded").length, 1);
});

/** A stand-in for the T3 adapter where only the runner's side matters: `settle` as given. */
function stub(settle) {
  const calls = [];
  const adapter = { kind: "t3_code", probe: async () => ({ kind: "t3_code", available: true, providers: [] }),
    start: async (run) => ({ external: { thread_id: `th-${run.id}` }, session_key: null, links: [], resume_command: null, pid: null,
      handle: { turn: null } }),
    async* events(handle) { yield { status: "running" }; handle.turn = "turn-1"; yield { status: "succeeded" }; },
    cancel: async () => {}, reattach: async () => ({ turn: null }), finish: () => null,
    settle: (record, o) => { calls.push({ run_id: record.run_id, ...o }); return settle(record, o); } };
  return { adapter, calls };
}

test("run files of an older connector, marks too old or used up, and broken ones: nothing is settled, none stays", async (t) => {
  const { adapter, calls } = stub(async () => ({ result: "settled" }));
  const [old, unposted, late, used, broken] = ["1a", "1b", "1c", "1d", "1e"].map((p) => ids.run(p));
  const h = harness(t, { adapters: [adapter], eventRoutes: { [unposted]: [{ status: 200, body: { status: "succeeded" } }] } });
  const done = { adapter: "t3_code", kind: "triage", status: "succeeded", final: true, external: { thread_id: "th" } };
  const since = new Date().toISOString();
  h.store.create({ run_id: old, ...done });
  h.store.create({ run_id: unposted, ...done, pending_events: [{ type: "succeeded", at: since }] });
  h.store.create({ run_id: late, ...done, settle: { turn: "x", attempts: 0, since: new Date(Date.now() - SETTLE_MAX_AGE_MS - 1000).toISOString() } });
  h.store.create({ run_id: used, ...done, settle: { turn: "x", attempts: SETTLE_ATTEMPTS, since } });
  h.store.create({ run_id: broken, ...done, settle: {} });
  const runner = h.make({ settleOpts: FAST });
  t.after(() => runner.stop());
  await runner.start();
  await runner.idle();
  await until(() => outcomes(h).length === 3, { what: "the three marks dropped" });
  assert.deepEqual(calls, []);
  assert.deepEqual(outcomes(h).map(([, code]) => code).sort(), ["attempts", "expired", "expired"]);
  assert.deepEqual(h.store.listToSettle(), []);
  assert.deepEqual(h.posted.map((p) => [p.run_id, p.type]), [[unposted, "succeeded"]]);
});

test("a settle that hangs or throws: the status is reported, the place is free, the next run starts", async (t) => {
  for (const [settle, want] of [[() => new Promise(() => {}), "timeout"], [() => { throw new Error("boom"); }, "error"],
    [async () => undefined, "error"]]) {
    const { adapter, calls } = stub(settle);
    const [first, next] = [t3Run("2a"), t3Run("2b", "batch")];
    const h = harness(t, { adapters: [adapter], maxRuns: 1, claims: [{ runs: [first] }, { runs: [next] }, { runs: [] }] });
    const runner = h.make({ settleOpts: { delaysMs: [1], timeoutMs: 60 }, freedClaimMs: 5 });
    t.after(() => runner.stop());
    await runner.start();
    await runner.claim();
    await until(() => calls.length, { what: "the settle" });
    assert.deepEqual(h.posted.filter((p) => p.run_id === first.run_id).map((p) => p.type), ["starting", "running", "succeeded"]);
    assert.ok(!runner.active().includes(first.run_id));
    await until(() => h.posted.some((p) => p.run_id === next.run_id && p.type === "succeeded"), { what: "the next run" });
    assert.equal(h.claimBodies()[1].max, 1, "the ended run takes no place");
    await until(() => outcomes(h).length, { what: "given up" });
    assert.deepEqual(outcomes(h), [["run_settle_failed", want]]);
    assert.equal(calls.length, want === "timeout" ? SETTLE_ATTEMPTS : 1);
    assert.equal(h.store.read(first.run_id).status, "succeeded");
    assert.equal(h.posted.length, 6, "nothing more is posted");
  }
});
