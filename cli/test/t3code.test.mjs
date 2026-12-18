// The T3 Code adapter against a fake T3 server (testkit/fake-t3.mjs): never this machine's T3 Code. Every test
// runs with a temp HOME, a temp TANGENCE_HOME, and a fetch that refuses the default port.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDir, ids, CANARIES, assertNoCanary, logSink } from "../testkit/index.mjs";
import { fakeT3, t3Provider } from "../testkit/fake-t3.mjs";
import { createLogger } from "../src/log.mjs";
import { defaultConnector, saveConnector, paths } from "../src/config.mjs";
import { uuidv5 } from "../src/adapters/index.mjs";
import {
  createT3Adapter, discover, candidateOrigins, catalogFromConfig, pickProject, launchChoice, mapThread, threadLinks,
  localOrigin, launchPayload, threadIdFor, saveSession, loadSession, t3Login, t3Logout, t3DoctorLines, issueArgv,
  DEFAULT_ORIGIN, PLAN_BACKSTOP_MS, gitDefaultBranch, secureOrigin, stateFromProjection, applyStreamItem, lastRun,
  messageIdFor, turnPayload,
} from "../src/adapters/t3code.mjs";
import { failureError, connectRpc } from "../src/adapters/t3rpc.mjs";
import { harness, claimRun } from "../testkit/runner-harness.mjs";

/** A fetch that never reaches the machine's own T3 Code (port 3773). */
const guardFetch = (url, init) => (String(url).startsWith(DEFAULT_ORIGIN)
  ? Promise.reject(new TypeError("fetch failed")) : fetch(url, init));

const DAY = 86_400_000;
const SLOT = "s_" + "ab".repeat(6);

function setup(t, { session = true, method = "cli", expiresInMs = 30 * DAY, t3url = null, fake = null, origin } = {}) {
  const { dir, cleanup } = tempDir("tangence-t3-");
  t.after(cleanup);
  const home = path.join(dir, "tangence");
  const userHome = path.join(dir, "user");
  const bin = path.join(dir, "bin");
  fs.mkdirSync(userHome, { recursive: true });
  fs.mkdirSync(bin);
  const env = { HOME: userHome, PATH: bin };
  saveConnector(home, { ...defaultConnector({ label: "Test" }), t3: { url: t3url ?? fake?.url ?? null },
    slots: { [SLOT]: { path: path.join(dir, "repo"), default_branch: "main" } } });
  if (session) {
    saveSession(home, { token: "t3-session-token", session_id: "sess-1", method, environment_id: "env-test-1",
      origin: origin === undefined ? (t3url ?? fake?.url ?? null) : origin,
      expires_at: new Date(Date.now() + expiresInMs).toISOString(), issued_at: new Date().toISOString() });
  }
  return { dir, home, env, bin, userHome };
}

function makeT3Cli(bin) {
  const file = path.join(bin, "t3");
  fs.writeFileSync(file, "#!/bin/sh\nexit 3\n", { mode: 0o755 }); // found, never run: tests inject `exec`
  return file;
}

function recordingExec(answers = {}) {
  const calls = [];
  const exec = async (bin, args) => {
    calls.push(args);
    const key = args.slice(0, 3).join(" ");
    const a = answers[key] ?? answers[args[0]] ?? { code: 1, stdout: "", stderr: "" };
    return typeof a === "function" ? a(args) : a;
  };
  return { exec, calls };
}

function makeRun(over = {}) {
  return { id: ids.run(), kind: "batch", slot_id: SLOT, batch_id: ids.batch(), project_id: ids.project(),
    target: { adapter: "t3_code", provider_instance_id: "codex", model: "gpt-6.2-sol", reasoning: "medium",
      autonomy: "edits", plan_mode: false }, ...over };
}

async function collect(iter, { until = () => false, max = 20 } = {}) {
  const out = [];
  for await (const ev of iter) {
    out.push(ev);
    if (until(ev) || out.length >= max) break;
  }
  return out;
}

async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("waitFor timed out");
}

// ---- discovery -----------------------------------------------------------------------------------------------------

test("discovery: the runtime file's origin when its pid is alive, else the default port; t3.url alone when set", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { env, userHome } = setup(t, { session: false });
  const state = path.join(userHome, ".t3", "userdata");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "server-runtime.json"), JSON.stringify({ version: 1, pid: 4242, port: 1, origin: t3.url }));
  assert.deepEqual(candidateOrigins({ env, alive: () => true }).map((c) => c.source), ["runtime", "default"]);
  assert.deepEqual(candidateOrigins({ env, alive: () => false }).map((c) => c.source), ["default"], "a stale pid is skipped");
  assert.deepEqual(candidateOrigins({ env, cfg: { t3: { url: "http://127.0.0.1:9" } } }),
    [{ origin: "http://127.0.0.1:9", source: "config" }]);
  assert.deepEqual(candidateOrigins({ env: { T3CODE_HOME: path.join(userHome, ".t3") }, alive: () => true })[0].origin, t3.url,
    "T3CODE_HOME stands for ~/.t3");

  const found = await discover({ env, fetch: guardFetch, alive: () => true, environmentId: "env-test-1" });
  assert.equal(found.origin, t3.url);
  assert.equal(found.serverVersion, "0.0.30");
  await assert.rejects(discover({ env, fetch: guardFetch, alive: () => false }), { code: "t3_not_running" });

  // The default port, through a stand-in fetch (the real one is this machine's T3 Code).
  const seen = [];
  const portFetch = async (url) => {
    seen.push(String(url));
    return new Response(JSON.stringify({ environmentId: "env-x", serverVersion: "1.2.3", orchestrationProtocolVersion: 2 }));
  };
  assert.equal((await discover({ env, fetch: portFetch, alive: () => false })).origin, DEFAULT_ORIGIN);
  assert.deepEqual(seen, [`${DEFAULT_ORIGIN}/.well-known/t3/environment`]);
  await assert.rejects(discover({ env, fetch: portFetch, alive: () => false, environmentId: "env-other" }),
    { code: "t3_auth", detail: "environment_mismatch" });
});

test("discovery: a protocol-1 server is refused with t3_protocol", async (t) => {
  const t3 = await fakeT3({ protocol: null });
  t.after(t3.close);
  const { env } = setup(t, { session: false });
  await assert.rejects(discover({ env, cfg: { t3: { url: t3.url } }, fetch: guardFetch }),
    { code: "t3_protocol", detail: "protocol_mismatch", version: 1 });
});

// ---- catalog, project, launch choices --------------------------------------------------------------------------------

test("catalog: usable providers only; reasoning from the select descriptor; autonomy from runtime modes", () => {
  const config = { providers: [
    t3Provider(),
    t3Provider({ instanceId: "claude-work", displayName: "Claude (work)", showInteractionModeToggle: false,
      supportedRuntimeModes: ["approval-required", "full-access"],
      models: [{ slug: "claude-opus-5-5", name: "Opus", capabilities: { optionDescriptors: [
        { id: "effort", label: "Effort", type: "select", options: [{ id: "low" }, { id: "max" }], currentValue: "max" }] } }] }),
    t3Provider({ instanceId: "off", enabled: false }),
    t3Provider({ instanceId: "missing", installed: false }),
    t3Provider({ instanceId: "broken", status: "error" }),
    t3Provider({ instanceId: "gone", availability: "unavailable" }),
    t3Provider({ instanceId: "empty", models: [] }),
  ] };
  const c = catalogFromConfig(config);
  assert.deepEqual(c.providers.map((p) => p.instance_id), ["codex", "claude-work"]);
  const [codex, claude] = c.providers;
  assert.deepEqual(codex.models[0], { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", default: true, reasoning: ["low", "medium", "high"],
    default_reasoning: "high" });
  assert.deepEqual(codex.models[1], { id: "gpt-5.5", name: "GPT-5.5" });
  assert.deepEqual(codex.autonomy, ["ask", "edits", "auto", "full"]);
  assert.equal(codex.plan_mode, true);
  assert.equal(claude.name, "Claude (work)");
  assert.deepEqual(claude.autonomy, ["ask", "full"]);
  assert.equal(claude.plan_mode, false);
  assert.equal(claude.models[0].default_reasoning, "max", "currentValue when no option is marked default");

  // Launch choices: the asked level, else the highest one below it; reasoning by the descriptor's own id.
  const choice = launchChoice(c, makeRun());
  assert.deepEqual(choice.modelSelection, { instanceId: "codex", model: "gpt-6.2-sol", options: [{ id: "reasoningEffort", value: "medium" }] });
  assert.equal(choice.runtimeMode, "auto-accept-edits");
  const lowered = launchChoice(c, makeRun({ target: { provider_instance_id: "claude-work", model: "claude-opus-5-5", autonomy: "auto" } }));
  assert.equal(lowered.runtimeMode, "approval-required");
  assert.deepEqual(lowered.modelSelection.options, [{ id: "effort", value: "max" }]);
  assert.throws(() => launchChoice(c, makeRun({ target: { provider_instance_id: "claude-work", model: "claude-opus-5-5", plan_mode: true } })),
    { code: "model_unavailable", detail: "plan_mode" });
  assert.equal(launchChoice(c, makeRun({ kind: "triage", target: { provider_instance_id: "claude-work", plan_mode: true } })).interactionMode,
    "default", "triage never plans");
  assert.throws(() => launchChoice(c, makeRun({ target: { provider_instance_id: "off" } })), { code: "model_unavailable" });
  assert.throws(() => launchChoice(c, makeRun({ target: { provider_instance_id: "codex", model: "nope" } })), { code: "model_unavailable" });
});

test("project: only one whose real root is the checkout itself; a parent folder never captures it (05 #13)", (t) => {
  const { dir, cleanup } = tempDir("tangence-t3p-");
  t.after(cleanup);
  const repo = path.join(dir, "code", "app");
  fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
  fs.symlinkSync(repo, path.join(dir, "link"));
  const projects = [
    { id: "p-code", workspaceRoot: path.join(dir, "code") },
    { id: "p-app", workspaceRoot: path.join(dir, "link"), archivedAt: "2026-11-01T00:00:00Z" },
    { id: "p-deleted", workspaceRoot: repo, deletedAt: "2026-11-01T00:00:00Z" },
    { id: "p-other", workspaceRoot: path.join(dir, "code-other") },
    { id: "p-sub", workspaceRoot: path.join(repo, "sub") },
  ];
  assert.deepEqual(pickProject(projects, repo), { project: projects[1], archived: true }, "the root by its real path");
  assert.equal(pickProject(projects.slice(0, 1), repo), null, "a parent folder registered as a project doesn't count");
  assert.equal(pickProject([projects[4]], repo), null, "nor a folder inside the checkout");
  assert.equal(pickProject(projects.slice(3), repo), null, "nor a sibling with a shared prefix");
  const live = { id: "p-live", workspaceRoot: repo };
  assert.deepEqual(pickProject([projects[1], live], repo), { project: live, archived: false }, "an unarchived one wins");
});

test("status mapping: the thread's last run, a proposed plan, a pending request", () => {
  const s = (runs, plans = [], requests = []) => mapThread({
    runs: new Map(runs.map((r) => [r.id, r])), plans: new Map(plans.map((p) => [p.id, p])),
    requests: new Map(requests.map((q) => [q.id, q])) });
  assert.deepEqual(s([]), { status: "running" });
  for (const st of ["preparing", "queued", "starting", "running", "something_new"]) {
    assert.deepEqual(s([{ id: "r1", ordinal: 1, status: st }]), { status: "running" }, st);
  }
  assert.deepEqual(s([{ id: "r1", ordinal: 1, status: "waiting" }], [], [{ id: "q", status: "pending" }]),
    { status: "waiting", detail_code: "input_needed" });
  assert.deepEqual(s([{ id: "r1", ordinal: 1, status: "waiting" }], [], [{ id: "q", status: "resolved" }]), { status: "running" });
  const plan = { id: "pl", runId: "r1", kind: "proposed_plan", status: "active", markdown: "x" };
  assert.deepEqual(s([{ id: "r1", ordinal: 1, status: "completed" }], [plan]), { status: "waiting", detail_code: "plan_ready",
    plan: "x" });
  assert.deepEqual(s([{ id: "r1", ordinal: 1, status: "completed" }], [{ ...plan, status: "superseded" }]), { status: "succeeded" });
  assert.deepEqual(s([{ id: "r1", ordinal: 1, status: "completed" }], [{ ...plan, kind: "todo_list" }]), { status: "succeeded" });
  assert.deepEqual(s([{ id: "r1", ordinal: 1, status: "completed" }, { id: "r2", ordinal: 2, status: "running" }], [plan]),
    { status: "running" }, "the plan's follow-up run");
  assert.deepEqual(s([{ id: "r2", ordinal: 2, status: "completed" }, { id: "r1", ordinal: 1, status: "completed" }], [plan]),
    { status: "succeeded" }, "by ordinal, not order");
  assert.deepEqual(s([{ id: "r1", ordinal: 1, status: "failed" }]), { status: "failed", error_code: "agent_error", detail_code: "t3_run_failed" });
  assert.deepEqual(s([{ id: "r1", ordinal: 1, status: "rolled_back" }]), { status: "failed", error_code: "agent_error", detail_code: "t3_rolled_back" });
  assert.deepEqual(s([{ id: "r1", ordinal: 1, status: "interrupted" }]), { status: "cancelled" });
  assert.deepEqual(s([{ id: "r1", ordinal: 1, status: "cancelled" }]), { status: "cancelled" });
});

test("plan text (2.3.0): the plan's markdown, else its turn item's, cut to 10,000; none when T3 sent no text", () => {
  const runs = [{ id: "r1", ordinal: 1, status: "completed" }];
  const st = (plans, items = []) => stateFromProjection({ runs, plans, runtimeRequests: [], turnItems: items });
  const plan = { id: "pl", runId: "r1", kind: "proposed_plan", status: "active", markdown: "# Plan\n\n1. Do it." };
  assert.deepEqual(mapThread(st([plan])), { status: "waiting", detail_code: "plan_ready", plan: "# Plan\n\n1. Do it." });
  // A bounded projection: a plan that isn't active comes without its text, which is in its turn item.
  const bounded = { ...plan, status: "completed", markdown: "", detailInTurnItem: true };
  const item = { id: "ti-1", type: "proposed_plan", planId: "pl", markdown: "from the item", streaming: false, runId: "r1" };
  assert.equal(mapThread(st([bounded], [item])).plan, "from the item");
  assert.deepEqual(mapThread(st([bounded])), { status: "waiting", detail_code: "plan_ready" }, "no text: no plan");
  assert.deepEqual(mapThread(st([{ ...plan, markdown: "   " }])), { status: "waiting", detail_code: "plan_ready" });
  const long = "p".repeat(12_000);
  assert.equal(mapThread(st([{ ...plan, markdown: long }])).plan.length, 10_000);
  // The live stream: a turn item brings the text of a plan that came without it.
  const live = st([bounded]);
  assert.equal(applyStreamItem(live, { kind: "event", event: { type: "turn-item.updated", payload: item } }), true);
  assert.equal(mapThread(live).plan, "from the item");
  assert.equal(applyStreamItem(live, { kind: "event", event: { type: "turn-item.updated",
    payload: { id: "ti-2", type: "assistant_message", text: "hi" } } }), false, "other turn items are ignored");
  // Two plans of the run: the active one; a superseded one never.
  const old = { ...plan, id: "pl-0", status: "superseded", markdown: "old" };
  assert.equal(mapThread(st([old, plan])).plan, "# Plan\n\n1. Do it.");
  // A continue run follows only its own turns: the earlier plan isn't its.
  assert.deepEqual(mapThread(st([plan]), { fromOrdinal: 2 }), { status: "running" }, "its turn isn't there yet");
  const two = stateFromProjection({ runs: [...runs, { id: "r2", ordinal: 2, status: "completed" }], plans: [plan] });
  assert.deepEqual(mapThread(two, { fromOrdinal: 2 }), { status: "succeeded" });
  assert.equal(lastRun(two.runs, 2).id, "r2");
  assert.equal(lastRun(two.runs, 3), null);
});

test("links: at most 5, http only for a local origin (the backend's safe_link rules); ids escaped like T3's own", () => {
  const thread = threadIdFor(ids.run());
  const links = threadLinks("http://127.0.0.1:3773", "env.1", thread);
  assert.deepEqual(links.map((l) => l.kind), ["t3_app", "t3_server", "t3_deep_link"]);
  assert.equal(links[0].url, `https://app.t3.codes/threads/env%2E1/${thread}`);
  assert.equal(links[1].url, `http://127.0.0.1:3773/env%2E1/${thread}`);
  assert.equal(links[2].url, `t3code://threads/env%2E1/${thread}`);
  for (const origin of ["http://my-box.example.com:3773", "http://8.8.8.8:3773", "https://t3.example.com"]) {
    assert.deepEqual(threadLinks(origin, "e", "t").map((l) => l.kind), ["t3_app", "t3_deep_link"], origin);
  }
  for (const ok of ["http://localhost:1", "http://10.0.0.2", "http://192.168.1.4", "http://172.20.0.1", "http://100.100.1.1",
    "http://169.254.1.1", "http://[::1]:3773", "http://[fd00::1]"]) assert.ok(localOrigin(ok), ok);
  for (const no of ["http://100.128.0.1", "http://172.32.0.1", "http://11.0.0.1", "http://localhost.evil.com"]) {
    assert.ok(!localOrigin(no), no);
  }
  for (const l of links) {
    assert.ok(l.url.length <= 500);
    const u = new URL(l.url);
    assert.ok(u.protocol === "https:" || u.protocol === "t3code:" || localOrigin(u.origin));
  }
});

// ---- the adapter against the fake server -------------------------------------------------------------------------------

test("probe: no session → unavailable without any network; with one, the catalog as the app sees it", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const none = setup(t, { session: false, fake: t3 });
  let fetched = 0;
  const off = createT3Adapter({ home: none.home, env: none.env, fetch: (...a) => { fetched += 1; return guardFetch(...a); } });
  assert.deepEqual(await off.probe(), { kind: "t3_code", version: null, available: false, tangence_mcp: null, providers: [] });
  assert.equal(fetched, 0);
  assert.equal(t3.calls.length, 0);

  const { home, env } = setup(t, { fake: t3 });
  const a = createT3Adapter({ home, env, fetch: guardFetch });
  const p = await a.probe();
  assert.equal(p.available, true);
  assert.equal(p.version, "0.0.30");
  assert.equal(p.tangence_mcp, null);
  assert.deepEqual(p.providers.map((x) => x.instance_id), ["codex"]);
  await waitFor(() => t3.sockets() === 0); // closed after use: doctor and probes don't keep it open
  const ws = t3.calls.find((c) => c.key === "UPGRADE /ws");
  assert.equal(ws.query.orchestrationProtocol, "2");
  assert.ok(t3.calls.find((c) => c.key === "POST /api/auth/websocket-ticket/rpc").headers.authorization.endsWith("t3-session-token"));
});

test("catalog changes: the config stream triggers the callback while the connector listens", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env } = setup(t, { fake: t3 });
  const a = createT3Adapter({ home, env, fetch: guardFetch });
  let changed = 0;
  const off = a.onCatalogChange(() => { changed += 1; });
  await a.probe();
  await waitFor(() => t3.requests.some((r) => r.tag === "subscribeServerConfig"));
  t3.setConfig({ providers: [t3Provider({ models: [{ slug: "gpt-7", name: "GPT-7" }] })] });
  await waitFor(() => changed === 1, 5000);
  off();
  await waitFor(() => t3.sockets() === 0);
});

test("start: a batch in a new worktree from origin/<default branch>, a created project, links; a retry is the same thread", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const checkout = path.join(dir, "repo");
  fs.mkdirSync(checkout);
  const sink = logSink();
  const a = createT3Adapter({ home, env, fetch: guardFetch, log: createLogger({ stream: sink.stream }), settleMs: 20 });
  const run = makeRun();
  const spawned = [];
  const r = await a.start(run, { checkout, prompt: CANARIES.prompt, onSpawn: (x) => spawned.push(x) });
  const threadId = threadIdFor(run.id);
  assert.deepEqual(spawned, [{ external: { thread_id: threadId } }], "the thread id is stored before the launch");
  assert.deepEqual(r.external, { thread_id: threadId });
  assert.equal(r.session_key, `t3:${threadId}`);
  assert.equal(r.resume_command, null);
  assert.equal(r.pid, null);
  assert.deepEqual(r.links.map((l) => l.kind), ["t3_app", "t3_server", "t3_deep_link"]);

  const launch = t3.threads.get(threadId).launches[0];
  assert.deepEqual(launch, {
    commandId: uuidv5(run.id), threadId, projectId: uuidv5(`${run.id}:t3-project-id`),
    title: `Tangence batch ${run.batch_id}`,
    modelSelection: { instanceId: "codex", model: "gpt-6.2-sol", options: [{ id: "reasoningEffort", value: "medium" }] },
    runtimeMode: "auto-accept-edits", interactionMode: "default",
    workspaceStrategy: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
    initialMessage: { text: CANARIES.prompt, attachments: [] },
  });
  assert.equal(t3.state.projects[0].workspaceRoot, fs.realpathSync(checkout));

  // The connector died mid-launch and starts again: the same commandId, the same thread, no second project.
  const again = await a.start(run, { checkout, prompt: CANARIES.prompt });
  assert.equal(again.external.thread_id, threadId);
  assert.equal(t3.threads.get(threadId).launches.length, 1);
  assert.equal(t3.state.projects.length, 1);
  assert.ok(sink.events().some((e) => e.event === "t3_thread_launched" && e.code === "resumed"));

  const evs = await collect(a.events(r.handle), { until: (e) => e.status === "running" });
  assert.equal(evs[0].status, "running");
  r.handle.abandoned = true;
  await waitFor(() => t3.sockets() === 0);
  assertNoCanary(sink.lines);
  assert.ok(!sink.lines.some((l) => l.includes(checkout) || l.includes(t3.url)), "no path, no origin in the logs");
});

test("start: triage at the project root; an archived project is unarchived; errors are start codes", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const checkout = path.join(dir, "repo");
  fs.mkdirSync(checkout);
  t3.state.projects.push({ id: "p1", title: "repo", workspaceRoot: checkout, archivedAt: "2026-11-01T00:00:00Z", deletedAt: null });
  const a = createT3Adapter({ home, env, fetch: guardFetch });
  const run = makeRun({ kind: "triage", batch_id: null, target: { provider_instance_id: "codex", autonomy: "full", plan_mode: true } });
  const r = await a.start(run, { checkout, prompt: "triage" });
  const launch = t3.threads.get(r.external.thread_id).launches[0];
  assert.deepEqual(launch.workspaceStrategy, { type: "root" });
  const workdir = path.join(dir, "view");
  const r2 = await a.start({ ...run, id: ids.run("d9") }, { checkout, workdir, prompt: "triage" });
  const launch2 = t3.threads.get(r2.external.thread_id).launches[0];
  assert.deepEqual(launch2.workspaceStrategy, { type: "existing_worktree", worktreePath: workdir },
    "the runner's worktree of the default branch");
  assert.equal(launch2.projectId, "p1", "the project stays the checkout's");
  r2.handle.abandoned = true;
  assert.equal(launch.projectId, "p1");
  assert.equal(launch.interactionMode, "default");
  assert.equal(launch.runtimeMode, "full-access", "triage: the highest mode the provider offers, whatever the target");
  assert.equal(launch.title, `Tangence triage ${run.project_id}`);
  assert.equal(t3.state.projects[0].archivedAt, null);

  await assert.rejects(a.start(makeRun({ id: ids.run("b7"), target: { provider_instance_id: "nope" } }), { checkout, prompt: "x" }),
    { code: "model_unavailable" });
  await assert.rejects(a.start(makeRun({ kind: "continue" }), { checkout, prompt: "x" }),
    { code: "agent_error", detail_code: "resume_missing" }, "a continue run without a thread to resume");
  t3.tokens.clear();
  await assert.rejects(a.start(makeRun({ id: ids.run("c8") }), { checkout, prompt: "x" }), { code: "t3_auth" });
  await t3.close();
  await assert.rejects(a.start(makeRun({ id: ids.run("d9") }), { checkout, prompt: "x" }), { code: "t3_not_running" });
});

test("events: running → a proposed plan waits (plan_ready) → the follow-up run completes → succeeded after a quiet moment", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const a = createT3Adapter({ home, env, fetch: guardFetch, settleMs: 60 });
  const run = makeRun({ target: { ...makeRun().target, plan_mode: true } });
  const r = await a.start(run, { checkout: dir, prompt: "p" });
  assert.equal(t3.threads.get(r.external.thread_id).launches[0].interactionMode, "plan");
  const id = r.external.thread_id;
  const seen = [];
  const done = (async () => { for await (const ev of a.events(r.handle)) seen.push(ev); })();
  await waitFor(() => seen.length === 1);
  assert.equal(seen[0].status, "running");
  t3.event(id, "run.updated", { id: `${id}-run-1`, status: "completed" });
  t3.event(id, "plan.updated", { id: "plan-1", runId: `${id}-run-1`, kind: "proposed_plan", status: "active", markdown: "# plan" });
  await waitFor(() => seen.length === 2);
  assert.deepEqual([seen[1].status, seen[1].detail_code], ["waiting", "plan_ready"]);
  t3.event(id, "run.created", { id: `${id}-run-2`, ordinal: 2, status: "running" });
  await waitFor(() => seen.length === 3);
  assert.equal(seen[2].status, "running");
  t3.event(id, "run.updated", { id: `${id}-run-2`, status: "completed" });
  await done;
  assert.deepEqual(seen.at(-1), { status: "succeeded" });
  await waitFor(() => t3.sockets() === 0);
});

test("events: a frame the client can't decode ends the run with t3_protocol; a missing thread with t3_thread_missing", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const a = createT3Adapter({ home, env, fetch: guardFetch });
  const r = await a.start(makeRun(), { checkout: dir, prompt: "p" });
  const seen = [];
  const done = (async () => { for await (const ev of a.events(r.handle)) seen.push(ev); })();
  await waitFor(() => seen.length === 1);
  t3.sendRaw("{not json");
  await done;
  assert.deepEqual(seen.at(-1), { status: "failed", error_code: "t3_protocol" });

  const ghost = await a.reattach({ run_id: ids.run("e1"), external: { thread_id: "no-such-thread" }, status: "running" });
  assert.deepEqual(await collect(a.events(ghost)), [{ status: "failed", error_code: "agent_error", detail_code: "t3_thread_missing" }]);
});

test("events: a dropped socket reconnects and follows on; reattach after a restart; cancel stops the thread", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const a = createT3Adapter({ home, env, fetch: guardFetch, reconnectMs: [20], settleMs: 20 });
  const run = makeRun();
  const r = await a.start(run, { checkout: dir, prompt: "p" });
  const id = r.external.thread_id;
  const seen = [];
  const done = (async () => { for await (const ev of a.events(r.handle)) seen.push(ev); })();
  await waitFor(() => seen.length === 1);
  t3.dropSockets();
  await waitFor(() => t3.requests.filter((q) => q.tag === "orchestration.subscribeThread").length === 2);
  t3.event(id, "run.updated", { id: `${id}-run-1`, status: "waiting" });
  t3.event(id, "runtime-request.updated", { id: "q1", status: "pending" });
  await waitFor(() => seen.length === 2);
  assert.deepEqual([seen[1].status, seen[1].detail_code], ["waiting", "input_needed"]);
  r.handle.abandoned = true; // the connector stops; the thread lives on
  await done;

  const h = await a.reattach({ run_id: run.id, external: { thread_id: id }, status: "waiting", updated_at: new Date().toISOString() });
  const again = [];
  const done2 = (async () => { for await (const ev of a.events(h)) again.push(ev); })();
  await waitFor(() => again.length === 1);
  assert.equal(again[0].detail_code, "input_needed");
  await a.cancel(h);
  await done2;
  assert.deepEqual(again.at(-1), { status: "cancelled" });
  const stop = t3.requests.find((q) => q.tag === "orchestration.dispatchCommand").payload;
  assert.deepEqual(stop, { type: "thread.stop", commandId: uuidv5(`${run.id}:stop`), threadId: id, reason: "Cancelled from Tangence" });
  await waitFor(() => t3.sockets() === 0);
});

test("events: a plan left waiting past 49 h ends as plan_expired (the backend expired it at 48 h)", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  let clock = Date.now();
  const a = createT3Adapter({ home, env, fetch: guardFetch, now: () => clock });
  const r = await a.start(makeRun(), { checkout: dir, prompt: "p" });
  const id = r.external.thread_id;
  t3.event(id, "run.updated", { id: `${id}-run-1`, status: "completed" });
  t3.event(id, "plan.updated", { id: "pl", runId: `${id}-run-1`, kind: "proposed_plan", status: "active", markdown: "m" });
  const seen = [];
  const done = (async () => { for await (const ev of a.events(r.handle)) seen.push(ev); })();
  await waitFor(() => seen.some((e) => e.detail_code === "plan_ready"));
  clock += PLAN_BACKSTOP_MS;
  r.handle.poke();
  await done;
  assert.deepEqual(seen.at(-1), { status: "failed", error_code: "plan_expired" });
});

test("session: below 7 days left a CLI session is re-issued and the old one revoked", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, bin } = setup(t, { fake: t3, expiresInMs: 2 * DAY });
  makeT3Cli(bin);
  t3.tokens.add("fresh-token");
  const { exec, calls } = recordingExec({
    "auth session issue": { code: 0, stdout: `note\n${JSON.stringify({ sessionId: "sess-2", token: "fresh-token", method: "bearer",
      scopes: [], expiresAt: new Date(Date.now() + 30 * DAY).toISOString() })}\n` },
    "auth session revoke": { code: 0, stdout: "" },
  });
  const sink = logSink();
  const a = createT3Adapter({ home, env, fetch: guardFetch, exec, log: createLogger({ stream: sink.stream }) });
  assert.equal((await a.probe()).available, true);
  assert.deepEqual(calls[0], issueArgv(env));
  assert.deepEqual(calls[0], ["auth", "session", "issue", "--scope", "orchestration:read", "--scope", "orchestration:operate",
    "--label", "Tangence connector", "--ttl", "30d", "--json"]);
  assert.deepEqual(calls[1], ["auth", "session", "revoke", "sess-1"]);
  const s = loadSession(home);
  assert.equal(s.token, "fresh-token");
  assert.equal(s.session_id, "sess-2");
  assert.equal(fs.statSync(paths(home).t3Session).mode & 0o777, 0o600);
  assert.ok(!sink.lines.some((l) => l.includes("fresh-token") || l.includes("t3-session-token")));
  await waitFor(() => t3.sockets() === 0);
});

// ---- login, logout, doctor -------------------------------------------------------------------------------------------

test("t3 login: with the t3 command; with a pairing token; without either it prints the t3 pair fallback", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const cfg = { t3: { url: t3.url } };
  const out = [];
  const say = (l) => out.push(l);

  // No t3 command, no token.
  const bare = setup(t, { session: false, fake: t3 });
  assert.equal(await t3Login({ home: bare.home, env: bare.env, cfg, fetch: guardFetch, out: say }), 1);
  assert.ok(out.some((l) => l.includes("t3 pair --scope orchestration:read --scope orchestration:operate")));
  assert.equal(loadSession(bare.home), null);

  // A pairing token, exchanged at /oauth/token.
  out.length = 0;
  assert.equal(await t3Login({ home: bare.home, env: bare.env, cfg, fetch: guardFetch, out: say, pairToken: "pair-token-ok" }), 0);
  const ex = t3.calls.find((c) => c.key === "POST /oauth/token").body;
  assert.equal(ex.grant_type, "urn:ietf:params:oauth:grant-type:token-exchange");
  assert.equal(ex.subject_token_type, "urn:t3:params:oauth:token-type:environment-bootstrap");
  assert.equal(ex.scope, "orchestration:read orchestration:operate");
  assert.equal(ex.client_device_type, "bot");
  const paired = loadSession(bare.home);
  assert.equal(paired.method, "pair");
  assert.equal(paired.environment_id, "env-test-1");
  assert.equal(paired.session_id, "sess-1", "read back from /api/auth/session");
  assert.equal(await t3Login({ home: bare.home, env: bare.env, cfg, fetch: guardFetch, out: say, pairToken: "bad" }), 1);
  assert.match(out.at(-1), /refused the pairing token/);

  // The t3 command.
  const cli = setup(t, { session: false, fake: t3 });
  makeT3Cli(cli.bin);
  t3.tokens.add("cli-token");
  const { exec, calls } = recordingExec({ "auth session issue": { code: 0, stdout: JSON.stringify({ sessionId: "sess-9",
    token: "cli-token", expiresAt: "2027-01-07T00:00:00Z" }) } });
  out.length = 0;
  assert.equal(await t3Login({ home: cli.home, env: { ...cli.env, T3CODE_HOME: "/opt/t3" }, cfg, fetch: guardFetch, exec, out: say }), 0);
  assert.deepEqual(calls[0].slice(-2), ["--base-dir", "/opt/t3"]);
  assert.match(out.join("\n"), /Signed in to T3 Code 0\.0\.30 \(environment env-test-1\)/);
  assert.ok(!out.join("\n").includes("cli-token"));
  assert.equal(loadSession(cli.home).method, "cli");

  // Logout: revoked with the command, then the file is gone.
  const lo = recordingExec({ "auth session revoke": { code: 0, stdout: "" } });
  out.length = 0;
  assert.equal(await t3Logout({ home: cli.home, env: cli.env, exec: lo.exec, out: say }), 0);
  assert.deepEqual(lo.calls, [["auth", "session", "revoke", "sess-9"]]);
  assert.equal(loadSession(cli.home), null);
  assert.match(out[0], /session was revoked/);
  out.length = 0;
  assert.equal(await t3Logout({ home: bare.home, env: bare.env, out: say }), 0);
  assert.match(out[0], /Revoke the "Tangence connector" session in T3 Code's settings/);

  // Not running.
  out.length = 0;
  const down = setup(t, { session: false });
  assert.equal(await t3Login({ home: down.home, env: down.env, cfg: { t3: { url: "http://127.0.0.1:9" } }, fetch: guardFetch, out: say }), 1);
  assert.match(out[0], /isn't running/);
});

test("doctor lines: server, protocol, environment, session expiry, the t3 command's version", async (t) => {
  const t3 = await fakeT3({ serverVersion: "0.0.30" });
  t.after(t3.close);
  const { home, env, bin } = setup(t, { fake: t3 });
  makeT3Cli(bin);
  const cfg = { t3: { url: t3.url } };
  const exec = recordingExec({ "--version": { code: 0, stdout: "t3 0.0.29\n" } }).exec;
  const lines = await t3DoctorLines({ home, env, cfg, fetch: guardFetch, exec });
  assert.deepEqual(lines.map((l) => l.level), ["ok", "ok", "warn"]);
  assert.equal(lines[0].text, `t3_code 0.0.30 at ${t3.url}: protocol 2, environment env-test-1`);
  assert.match(lines[1].text, /^T3 Code session expires \d{4}-\d\d-\d\d \((29|30) days left\); renewed automatically$/);
  assert.equal(lines[2].text, "t3 command 0.0.29, T3 Code server 0.0.30.");

  t3.tokens.clear();
  const refused = await t3DoctorLines({ home, env: { HOME: env.HOME, PATH: "/nonexistent" }, cfg, fetch: guardFetch, exec });
  assert.equal(refused[1].level, "fail");
  assert.equal(refused[2].text, "No t3 command on this machine: the session isn't renewed automatically.");

  const none = setup(t, { session: false });
  assert.deepEqual(await t3DoctorLines({ home: none.home, env: none.env, fetch: guardFetch }),
    [{ level: "warn", text: "t3_code: not signed in to T3 Code.", more: ["Sign in: tangence t3 login"] }]);
  assert.match((await t3DoctorLines({ home, env, cfg: { t3: { url: "http://127.0.0.1:9" } }, fetch: guardFetch }))[0].text,
    /isn't running/);
});

// ---- the RPC client ----------------------------------------------------------------------------------------------------

test("rpc: failures map to fixed codes; a request that times out is interrupted", async (t) => {
  assert.equal(failureError({ _tag: "Fail", error: { _tag: "EnvironmentScopeRequiredError" } }).code, "t3_auth");
  assert.equal(failureError({ _tag: "Sequential", left: { _tag: "Empty" }, right: { _tag: "Fail", error: { _tag: "SchemaError" } } }).code,
    "t3_protocol");
  assert.equal(failureError({ failures: [{ _tag: "Fail", error: { _tag: "OrchestrationThreadNotFoundError" } }] }).tag,
    "OrchestrationThreadNotFoundError");
  assert.equal(failureError({ _tag: "Die", defect: "boom" }).code, "t3_protocol");
  assert.equal(failureError({ _tag: "Fail", error: { _tag: "bad tag with spaces" } }).tag, null);

  const t3 = await fakeT3();
  t.after(t3.close);
  t3.rpc["slow.thing"] = () => {}; // never answers
  const ticket = await (await fetch(`${t3.url}/api/auth/websocket-ticket/rpc`, { method: "POST",
    headers: { authorization: "Bearer t3-session-token" } })).json();
  const client = await connectRpc(`${t3.url.replace("http", "ws")}/ws?orchestrationProtocol=2&wsTicket=${ticket.ticket}`);
  await assert.rejects(client.request("slow.thing", {}, { timeoutMs: 30 }), { code: "t3_timeout" });
  assert.deepEqual(await client.request("server.getConfig", {}), t3.state.config);
  await assert.rejects(client.request("no.such.tag", {}), { code: "t3_protocol" });
  client.close();
  assert.equal((await client.closed).code, 1000);
  await assert.rejects(client.request("server.getConfig", {}), { code: "t3_closed" });
  await assert.rejects(connectRpc(`${t3.url.replace("http", "ws")}/ws?orchestrationProtocol=1&wsTicket=x`), { code: "t3_not_running" });
});

test("launchPayload: never the checkout's HEAD; without a plain default branch a batch is refused (05 #13)", () => {
  const run = makeRun();
  const choice = { modelSelection: { instanceId: "codex", model: "m" }, runtimeMode: "auto", interactionMode: "default" };
  for (const bad of ["../x", null, "-x", ""]) {
    assert.throws(() => launchPayload(run, { projectId: "p", choice, prompt: "x", threadId: "t", defaultBranch: bad }),
      { code: "agent_error", detail: "default_branch_unknown" }, String(bad));
  }
  assert.deepEqual(launchPayload(makeRun({ kind: "triage" }), { projectId: "p", choice, prompt: "x", threadId: "t" }).workspaceStrategy,
    { type: "root" });
  // A triage run's worktree of the default branch (triage-view.mjs): bound as is, never a new branch.
  assert.deepEqual(launchPayload(makeRun({ kind: "triage" }), { projectId: "p", choice, prompt: "x", threadId: "t",
    workdir: "/srv/tangence/triage/run_1" }).workspaceStrategy,
    { type: "existing_worktree", worktreePath: "/srv/tangence/triage/run_1" });
  assert.deepEqual(launchPayload(makeRun({ kind: "triage" }), { projectId: "p", choice, prompt: "x", threadId: "t",
    workdir: "relative/path" }).workspaceStrategy, { type: "root" });
  // A cleanup works like triage, in the runner's view, never the live checkout and never a branch of its own.
  const cleanup = makeRun({ kind: "cleanup", batch_id: null, task_ids: [] });
  const payload = launchPayload(cleanup, { projectId: "p", choice, prompt: "x", threadId: "t",
    workdir: "/srv/tangence/triage/run_2" });
  assert.deepEqual(payload.workspaceStrategy, { type: "existing_worktree", worktreePath: "/srv/tangence/triage/run_2" });
  assert.equal(payload.title, `Tangence cleanup ${cleanup.project_id}`);
  for (const workdir of [null, "relative/path"]) {
    assert.throws(() => launchPayload(cleanup, { projectId: "p", choice, prompt: "x", threadId: "t", workdir,
      defaultBranch: "main" }), { code: "agent_error", detail: "no_view" }, String(workdir));
  }
  assert.deepEqual(launchPayload(run, { projectId: "p", choice, prompt: "x", threadId: "t", defaultBranch: "release/2027" }).workspaceStrategy,
    { type: "worktree", baseRef: "origin/release/2027", startFromOrigin: true });
});

test("the runner with the T3 adapter: starting carries the thread, running its links, a plan waits in T3", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const tmp = tempDir("tangence-t3r-");
  t.after(tmp.cleanup);
  const home = path.join(tmp.dir, "home");
  saveSession(home, { token: "t3-session-token", session_id: "sess-1", method: "pair", environment_id: "env-test-1",
    origin: t3.url, expires_at: new Date(Date.now() + 30 * DAY).toISOString(), issued_at: new Date().toISOString() });
  const env = { HOME: path.join(tmp.dir, "user"), PATH: path.join(tmp.dir, "bin") };
  const t3a = createT3Adapter({ home, env, fetch: guardFetch, settleMs: 20 });
  const base = claimRun("a7");
  const run = { ...base, plan_mode: true, target: { ...base.target, adapter: "t3_code", provider_instance_id: "codex",
    model: "gpt-6.2-sol", plan_mode: true } };
  const h = harness(t, { home, claims: [{ runs: [run] }, { runs: [] }], adapters: [t3a], cfg: { t3: { url: t3.url } } });
  const runner = h.make({ env });
  t.after(() => runner.stop());
  await runner.start();
  await runner.claim();
  const threadId = threadIdFor(run.run_id);
  await waitFor(() => h.posted.some((p) => p.type === "running"));
  const id = threadId;
  t3.event(id, "run.updated", { id: `${id}-run-1`, status: "completed" });
  t3.event(id, "plan.updated", { id: "pl", runId: `${id}-run-1`, kind: "proposed_plan", status: "active", markdown: "m" });
  await waitFor(() => h.posted.some((p) => p.type === "waiting"));
  t3.event(id, "run.created", { id: `${id}-run-2`, ordinal: 2, status: "running" });
  t3.event(id, "run.updated", { id: `${id}-run-2`, status: "completed" });
  await runner.idle();
  const types = h.posted.map((p) => p.type);
  assert.deepEqual(types.slice(0, 3), ["starting", "running", "waiting"]);
  assert.equal(types.at(-1), "succeeded", "a follow-up run that starts and ends between two reads may show no running");
  assert.deepEqual(h.posted[0].external, { thread_id: threadId });
  assert.equal(h.posted[1].session_key, `t3:${threadId}`);
  assert.deepEqual(h.posted[1].links.map((l) => l.kind), ["t3_app", "t3_server", "t3_deep_link"]);
  assert.equal(h.posted[2].reason, "plan_ready");
  assert.equal(t3.threads.get(threadId).launches[0].interactionMode, "plan");
  assert.match(t3.threads.get(threadId).launches[0].initialMessage.text, /plan/i);
  assertNoCanary(h.sink.lines);
  await waitFor(() => t3.sockets() === 0);
});

// ---- review 05 and security review 05 ----------------------------------------------------------------------------------

test("sec: the token goes only to the origin and environment it was issued for; else t3_auth (sec 05 #1)", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const other = await fakeT3(); // the same (public) environment id, at another origin
  t.after(other.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  saveConnector(home, { ...defaultConnector({ label: "Test" }), t3: { url: other.url },
    slots: { [SLOT]: { path: path.join(dir, "repo"), default_branch: "main" } } });
  const sink = logSink();
  const a = createT3Adapter({ home, env, fetch: guardFetch, log: createLogger({ stream: sink.stream }) });
  await assert.rejects(a.start(makeRun(), { checkout: dir, prompt: "p" }), { code: "t3_auth", detail_code: "origin_mismatch" });
  assert.equal((await a.probe()).available, false);
  assert.ok(!other.calls.some((c) => c.headers.authorization), "no token sent to the other origin");
  assert.ok(sink.events().some((e) => e.event === "t3_start_failed" && e.detail_code === "origin_mismatch"));
  const lines = await t3DoctorLines({ home, env, cfg: { t3: { url: other.url } }, fetch: guardFetch });
  assert.equal(lines[0].level, "fail");
  assert.deepEqual(lines[0].more, ["Sign in again: tangence t3 login"]);
  assert.ok(!other.calls.some((c) => c.headers.authorization), "doctor doesn't send it either");

  // A session stored without its origin (before pinning) is refused the same way.
  const old = setup(t, { fake: t3, origin: null });
  const b = createT3Adapter({ home: old.home, env: old.env, fetch: guardFetch });
  await assert.rejects(b.start(makeRun(), { checkout: old.dir, prompt: "p" }), { code: "t3_auth", detail_code: "origin_unpinned" });
  assert.ok(!t3.calls.some((c) => c.key === "POST /api/auth/websocket-ticket/rpc"), "no ticket asked");
});

test("sec: plain http only on loopback: a non-loopback t3.url is refused, a runtime file's is skipped (sec 05 #1)", async (t) => {
  for (const ok of ["https://t3.example.com", "http://127.0.0.1:3773", "http://127.8.0.1:1", "http://localhost:3773", "http://[::1]:1"]) {
    assert.ok(secureOrigin(ok), ok);
  }
  for (const no of ["http://192.168.1.5:3773", "http://10.0.0.2", "http://t3.example.com", "http://localhost.evil.com"]) {
    assert.ok(!secureOrigin(no), no);
  }
  assert.throws(() => candidateOrigins({ cfg: { t3: { url: "http://192.168.1.5:3773" } } }), { code: "t3_auth", detail: "insecure_origin" });
  const { env, userHome, home } = setup(t, { session: false });
  const state = path.join(userHome, ".t3", "userdata");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "server-runtime.json"), JSON.stringify({ pid: 4242, origin: "http://192.168.1.5:3773" }));
  assert.deepEqual(candidateOrigins({ env, alive: () => true }).map((c) => c.source), ["default"]);
  const out = [];
  let fetched = 0;
  assert.equal(await t3Login({ home, env, cfg: { t3: { url: "http://192.168.1.5:3773" } }, out: (l) => out.push(l),
    fetch: async () => { fetched += 1; throw new Error("no"); } }), 1);
  assert.equal(fetched, 0, "nothing sent, not even the well-known request");
  assert.match(out[0], /plain http/);
  assert.equal(loadSession(home), null);
});

test("sec: t3 login pins the origin; a server's version text never reaches the terminal raw (sec 05 #1, #2)", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const s = setup(t, { session: false, fake: t3 });
  const out = [];
  assert.equal(await t3Login({ home: s.home, env: s.env, cfg: { t3: { url: t3.url } }, fetch: guardFetch,
    out: (l) => out.push(l), pairToken: "pair-token-ok" }), 0);
  assert.equal(loadSession(s.home).origin, t3.url);
  assert.equal(loadSession(s.home).environment_id, "env-test-1");

  const evil = await fakeT3({ protocol: 1, serverVersion: "\u001b]0;pwned\u0007\u001b[2J9.9.9" });
  t.after(evil.close);
  await assert.rejects(discover({ cfg: { t3: { url: evil.url } }, fetch: guardFetch }),
    (e) => e.detail === "protocol_mismatch" && (e.serverVersion == null || /^\d+(\.\d+)+$/.test(e.serverVersion)),
    "a version number, or nothing");
  out.length = 0;
  assert.equal(await t3Login({ home: s.home, env: s.env, cfg: { t3: { url: evil.url } }, fetch: guardFetch, out: (l) => out.push(l) }), 1);
  assert.ok(out.every((l) => !/[\u0000-\u001f\u007f]/.test(l)), out.join("|"));
  const lines = await t3DoctorLines({ home: s.home, env: s.env, cfg: { t3: { url: evil.url } }, fetch: guardFetch });
  assert.ok(lines.every((l) => !/[\u0000-\u001f\u007f]/.test(l.text)));
});

test("probe renews a CLI session near its end even while the socket stays open (05 #6)", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, bin } = setup(t, { fake: t3, expiresInMs: 30 * DAY });
  makeT3Cli(bin);
  t3.tokens.add("fresh-token");
  const { exec, calls } = recordingExec({
    "auth session issue": { code: 0, stdout: JSON.stringify({ sessionId: "sess-2", token: "fresh-token",
      expiresAt: new Date(Date.now() + 30 * DAY).toISOString() }) },
    "auth session revoke": { code: 0, stdout: "" },
  });
  const a = createT3Adapter({ home, env, fetch: guardFetch, exec });
  const off = a.onCatalogChange(() => {}); // the connector listens: the config stream keeps the socket open
  t.after(off);
  await a.probe();
  await waitFor(() => t3.requests.some((r) => r.tag === "subscribeServerConfig"));
  assert.equal(calls.length, 0);
  const s = loadSession(home);
  saveSession(home, { ...s, expires_at: new Date(Date.now() + 2 * DAY).toISOString() }); // days pass, no new socket
  const upgrades = t3.calls.filter((c) => c.key === "UPGRADE /ws").length;
  assert.equal((await a.probe()).available, true);
  assert.equal(t3.calls.filter((c) => c.key === "UPGRADE /ws").length, upgrades, "the same socket");
  assert.deepEqual(calls[0].slice(0, 3), ["auth", "session", "issue"]);
  assert.equal(loadSession(home).token, "fresh-token");
  assert.equal(loadSession(home).origin, t3.url, "the pin survives a re-issue");
  off();
  await waitFor(() => t3.sockets() === 0);
});

test("cancel: `cancelled` only once T3 shows the run stopped; a stop that doesn't take fails t3_stop_failed (05 #12)", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const a = createT3Adapter({ home, env, fetch: guardFetch, cancelWaitMs: 150, settleMs: 20 });
  t3.rpc["orchestration.dispatchCommand"] = (p, r) => r.exit({ sequence: 1 }); // accepted, but the run goes on
  const r = await a.start(makeRun(), { checkout: dir, prompt: "p" });
  const seen = [];
  const done = (async () => { for await (const ev of a.events(r.handle)) seen.push(ev); })();
  await waitFor(() => seen.length === 1);
  await a.cancel(r.handle);
  await new Promise((res) => setTimeout(res, 60));
  assert.equal(seen.length, 1, "nothing reported before the wait is over");
  await done;
  assert.deepEqual(seen.at(-1), { status: "failed", error_code: "agent_error", detail_code: "t3_stop_failed" });

  // The run completed while the stop was on its way: that is what's reported.
  const r2 = await a.start(makeRun({ id: ids.run("b3") }), { checkout: dir, prompt: "p" });
  const id2 = r2.external.thread_id;
  const seen2 = [];
  const done2 = (async () => { for await (const ev of a.events(r2.handle)) seen2.push(ev); })();
  await waitFor(() => seen2.length === 1);
  await a.cancel(r2.handle);
  t3.event(id2, "run.updated", { id: `${id2}-run-1`, status: "completed" });
  await done2;
  assert.deepEqual(seen2.at(-1), { status: "succeeded" });
  await waitFor(() => t3.sockets() === 0);
});

test("events: after a dropped socket an ended run waits the longer settle for its continuation (05 #12)", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const a = createT3Adapter({ home, env, fetch: guardFetch, reconnectMs: [20], settleMs: 20, restartSettleMs: 1_000 });
  const r = await a.start(makeRun(), { checkout: dir, prompt: "p" });
  const id = r.external.thread_id;
  const seen = [];
  const done = (async () => { for await (const ev of a.events(r.handle)) seen.push(ev); })();
  await waitFor(() => seen.length === 1);
  t3.dropSockets(); // T3 Code restarting: its run is interrupted, a continuation comes after
  t3.event(id, "run.updated", { id: `${id}-run-1`, status: "interrupted" });
  await waitFor(() => t3.requests.filter((q) => q.tag === "orchestration.subscribeThread").length === 2);
  await new Promise((res) => setTimeout(res, 150)); // well past settleMs
  assert.equal(seen.length, 1, "not reported cancelled while T3 Code comes back");
  t3.event(id, "run.created", { id: `${id}-run-2`, ordinal: 2, status: "running" });
  t3.event(id, "run.updated", { id: `${id}-run-2`, status: "completed" });
  await done;
  assert.deepEqual(seen.map((e) => e.status), ["running", "succeeded"]);
  await waitFor(() => t3.sockets() === 0);
});

test("start: the base is origin/<default branch>, from the slot or git; none known refuses the batch (05 #13)", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  saveConnector(home, { ...defaultConnector({ label: "Test" }), t3: { url: t3.url },
    slots: { [SLOT]: { path: path.join(dir, "repo"), default_branch: null } } });
  const answers = { head: null, main: null, master: "abc123" };
  const gitCalls = [];
  const git = async (args) => {
    gitCalls.push(args.join(" "));
    if (args[0] === "symbolic-ref") return answers.head;
    return args.at(-1).endsWith("/main") ? answers.main : answers.master;
  };
  assert.equal(await gitDefaultBranch(dir, { git }), "master");
  answers.head = "origin/develop";
  assert.equal(await gitDefaultBranch(dir, { git }), "develop");
  answers.head = "origin/-x";
  answers.master = null;
  assert.equal(await gitDefaultBranch(dir, { git }), null);

  const a = createT3Adapter({ home, env, fetch: guardFetch, git });
  await assert.rejects(a.start(makeRun(), { checkout: dir, prompt: "p" }),
    { code: "agent_error", detail_code: "default_branch_unknown" });
  answers.head = "origin/develop";
  const r = await a.start(makeRun({ id: ids.run("c4") }), { checkout: dir, prompt: "p" });
  assert.deepEqual(t3.threads.get(r.external.thread_id).launches[0].workspaceStrategy,
    { type: "worktree", baseRef: "origin/develop", startFromOrigin: true });
  r.handle.abandoned = true;
});

test("launch choice: triage and cleanup at the highest mode offered, up to full; a lowered batch says so (05 #13)",
  async (t) => {
  const c = catalogFromConfig({ providers: [t3Provider(),
    t3Provider({ instanceId: "full-only", supportedRuntimeModes: ["full-access"] }),
    t3Provider({ instanceId: "no-edits", supportedRuntimeModes: ["approval-required", "full-access"] }),
    t3Provider({ instanceId: "ask-only", supportedRuntimeModes: ["approval-required"] })] });
  for (const kind of ["triage", "cleanup"]) {
    // The runner caps a read-only run's target at `ask`; T3 Code launches it at full all the same.
    const run = (over) => makeRun({ kind, batch_id: null, target: { ...makeRun().target, autonomy: "ask", ...over } });
    for (const id of ["codex", "full-only", "no-edits"]) {
      const choice = launchChoice(c, run({ provider_instance_id: id }));
      assert.equal(choice.runtimeMode, "full-access", `${kind} on ${id}`);
      assert.equal(choice.lowered, false, `${kind}: policy, never autonomy_lowered`);
      assert.equal(choice.interactionMode, "default");
    }
    const ask = launchChoice(c, run({ provider_instance_id: "ask-only" }));
    assert.equal(ask.runtimeMode, "approval-required", `${kind}: the highest the provider offers`);
    assert.equal(ask.lowered, false);
    assert.equal(launchChoice(c, run({ autonomy: undefined, plan_mode: true })).interactionMode, "default",
      `${kind}: never plan mode`);
  }

  const t3 = await fakeT3({ config: { providers: [t3Provider({ supportedRuntimeModes: ["approval-required", "full-access"] })] } });
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const a = createT3Adapter({ home, env, fetch: guardFetch });
  const r = await a.start(makeRun({ target: { ...makeRun().target, autonomy: "auto" } }), { checkout: dir, prompt: "p" });
  assert.equal(r.detail_code, "autonomy_lowered");
  assert.equal(t3.threads.get(r.external.thread_id).launches[0].runtimeMode, "approval-required");
  r.handle.abandoned = true;
});

test("reattach: the plan deadline counts from the stored plan_since, not the record's last write (05 #13)", async () => {
  const a = createT3Adapter({ home: null, env: {}, fetch: guardFetch });
  const since = "2026-12-06T08:00:00.000Z";
  const h = await a.reattach({ run_id: ids.run(), external: { thread_id: "th-1" }, status: "waiting", plan_since: since,
    updated_at: new Date().toISOString() });
  assert.equal(h.planSince, Date.parse(since));
  const legacy = await a.reattach({ run_id: ids.run(), external: { thread_id: "th-1" }, status: "waiting",
    updated_at: "2026-12-07T08:00:00.000Z" });
  assert.equal(legacy.planSince, Date.parse("2026-12-07T08:00:00.000Z"));
});

// ---- FU-B 1 and 6 ------------------------------------------------------------------------------------------------

test("start: a cancel while T3 answers stops the start before the thread is launched (FU-B 1)", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const checkout = path.join(dir, "repo");
  fs.mkdirSync(checkout);
  const a = createT3Adapter({ home, env, fetch: guardFetch, settleMs: 20 });
  const original = t3.rpc["server.getConfig"];
  let held = null;
  t3.rpc["server.getConfig"] = (p, r) => { held = () => original(p, r); };
  const run = makeRun();
  const ac = new AbortController();
  const spawned = [];
  const started = a.start(run, { checkout, prompt: "p", signal: ac.signal, onSpawn: (x) => spawned.push(x) });
  await waitFor(() => held !== null);
  ac.abort();
  held();
  await assert.rejects(started, { code: "cancelled" });
  assert.equal(t3.threads.size, 0, "no thread launched");
  assert.equal(t3.state.projects.length, 0, "no project created either");
  assert.deepEqual(spawned, []);
  await waitFor(() => t3.sockets() === 0);
});

test("checkInId: the thread id the connector launches; for a continue run the thread it resumes (FU-B 6, 2.3.0)", () => {
  const a = createT3Adapter({ home: null, env: {} });
  const run = makeRun();
  assert.deepEqual(a.checkInId(run), { client: "t3", id: threadIdFor(run.id) });
  const thread = threadIdFor(ids.run("f1"));
  assert.deepEqual(a.checkInId(makeRun({ kind: "continue", resume: { adapter: "t3_code", thread_id: thread } })),
    { client: "t3", id: thread });
  assert.equal(a.checkInId(makeRun({ kind: "continue" })), null, "nothing to resume");
  assert.equal(a.checkInId(makeRun({ kind: "continue", resume: { thread_id: "a b" } })), null);
});

// ---- FU-B 2: "t3 v0.1.13" -----------------------------------------------------------------------------------------

test("doctor lines: `t3 v0.1.13` is the same version as server 0.1.13, no false warning (FU-B 2)", async (t) => {
  const t3 = await fakeT3({ serverVersion: "0.1.13" });
  t.after(t3.close);
  const { home, env, bin } = setup(t, { fake: t3 });
  makeT3Cli(bin);
  const cfg = { t3: { url: t3.url } };
  const lines = await t3DoctorLines({ home, env, cfg, fetch: guardFetch,
    exec: recordingExec({ "--version": { code: 0, stdout: "t3 v0.1.13\n" } }).exec });
  assert.deepEqual(lines.at(-1), { level: "ok", text: "t3 command 0.1.13" });
  const older = await t3DoctorLines({ home, env, cfg, fetch: guardFetch,
    exec: recordingExec({ "--version": { code: 0, stdout: "t3 v0.1.12\n" } }).exec });
  assert.equal(older.at(-1).text, "t3 command 0.1.12, T3 Code server 0.1.13.");
});

// ---- 2.3.0: a T3 plan reviewed in Tangence (brief 09) -----------------------------------------------------------------

/** A batch run's thread whose first turn ended with a proposed plan (`active`, or as given). */
async function planThread(t3, a, dir, { plan = {}, planMode = true, pair } = {}) {
  const run = makeRun({ ...(pair ? { id: ids.run(pair) } : {}), target: { ...makeRun().target, plan_mode: planMode } });
  const r = await a.start(run, { checkout: dir, prompt: "p" });
  const id = r.external.thread_id;
  await waitFor(() => t3.threads.get(id).projection.runs.length === 1);
  t3.event(id, "run.updated", { id: `${id}-run-1`, status: "completed" });
  t3.event(id, "plan.updated", { id: "pl-1", runId: `${id}-run-1`, kind: "proposed_plan", status: "active",
    markdown: "# Plan v1", ...plan });
  return { run, r, id };
}

const continueRun = (threadId, { planMode = false, pair = "c1" } = {}) => makeRun({ id: ids.run(pair), kind: "continue",
  resume: { adapter: "t3_code", session_id: null, thread_id: threadId },
  target: { ...makeRun().target, plan_mode: planMode } });

test("continue, Approve: a new turn in the plan's thread, default mode, the plan implemented; only that turn is followed", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const sink = logSink();
  const a = createT3Adapter({ home, env, fetch: guardFetch, settleMs: 30, log: createLogger({ stream: sink.stream }) });
  const { r: first, id } = await planThread(t3, a, dir);
  first.handle.abandoned = true;
  const run = continueRun(id);
  const spawned = [];
  const r = await a.start(run, { checkout: dir, prompt: CANARIES.prompt, onSpawn: (x) => spawned.push(x) });
  assert.deepEqual(spawned, [{ external: { thread_id: id } }], "stored before the message is sent");
  assert.deepEqual(r.external, { thread_id: id }, "the same thread");
  assert.equal(r.session_key, `t3:${id}`);
  assert.deepEqual(r.links, threadLinks(t3.url, "env-test-1", id), "the same links");
  assert.equal(r.resume_command, null);
  assert.deepEqual(t3.threads.get(id).dispatches, [
    { type: "thread.interaction-mode.set", commandId: uuidv5(`${run.id}:t3-mode`), threadId: id, interactionMode: "default" },
    { type: "message.dispatch", commandId: uuidv5(run.id), threadId: id, messageId: uuidv5(`${run.id}:t3-message`),
      text: CANARIES.prompt, attachments: [], createdBy: "user", creationSource: "web",
      dispatchMode: { type: "start_immediately" }, sourcePlanRef: { threadId: id, planId: "pl-1" } },
  ]);
  assert.equal(messageIdFor(run.id), uuidv5(`${run.id}:t3-message`));
  assert.equal(t3.threads.get(id).launches.length, 1, "no new thread");
  assert.ok(sink.events().some((e) => e.event === "t3_turn_started" && e.code === "dispatched"));

  const seen = [];
  const done = (async () => { for await (const ev of a.events(r.handle)) seen.push(ev); })();
  await waitFor(() => seen.length === 1);
  assert.equal(seen[0].status, "running", "the new turn, not the plan before it");
  t3.event(id, "run.updated", { id: `${id}-run-2`, status: "completed" });
  await done;
  assert.deepEqual(seen.map((e) => e.status), ["running", "succeeded"]);
  assertNoCanary(sink.lines);
  await waitFor(() => t3.sockets() === 0);
});

test("continue: a retry after a lost answer sends the same commandIds; T3 replays them (one turn)", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const a = createT3Adapter({ home, env, fetch: guardFetch, settleMs: 20 });
  const { r: first, id } = await planThread(t3, a, dir);
  first.handle.abandoned = true;
  const original = t3.rpc["orchestration.dispatchCommand"];
  let lost = 0;
  t3.rpc["orchestration.dispatchCommand"] = (p, r) => {
    if (p.type === "message.dispatch" && lost === 0) {
      lost += 1;
      original(p, { ...r, exit: () => {} }); // applied, but the answer never arrives: the socket drops
      setImmediate(() => t3.dropSockets());
      return;
    }
    original(p, r);
  };
  const run = continueRun(id);
  const r = await a.start(run, { checkout: dir, prompt: "go" });
  assert.equal(r.external.thread_id, id);
  const sent = t3.requests.filter((q) => q.payload?.type === "message.dispatch");
  assert.equal(sent.length, 2, "sent twice");
  assert.deepEqual(new Set(sent.map((q) => q.payload.commandId)), new Set([uuidv5(run.id)]), "with the same commandId");
  assert.equal(t3.threads.get(id).dispatches.filter((d) => d.type === "message.dispatch").length, 1, "one turn");
  await waitFor(() => t3.threads.get(id).projection.runs.length === 2);
  assert.equal(t3.threads.get(id).projection.runs.length, 2);

  // The connector starts the run again later: the turn is there, it is followed, nothing is sent.
  const again = await a.start(run, { checkout: dir, prompt: "go" });
  assert.equal(t3.requests.filter((q) => q.payload?.type === "message.dispatch").length, 2);
  const evs = await collect(a.events(again.handle), { until: (e) => e.status === "running" });
  assert.equal(evs[0].status, "running");
  again.handle.abandoned = true;
  r.handle.abandoned = true;
});

test("continue, Request changes: plan mode, no plan implemented; the revised plan waits with its text again", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const a = createT3Adapter({ home, env, fetch: guardFetch, settleMs: 30 });
  const { r: first, id } = await planThread(t3, a, dir);
  first.handle.abandoned = true;
  const run = continueRun(id, { planMode: true });
  const r = await a.start(run, { checkout: dir, prompt: "revise" });
  // The thread is still in plan mode: only the message, without sourcePlanRef.
  assert.deepEqual(t3.threads.get(id).dispatches.map((d) => d.type), ["message.dispatch"]);
  assert.equal(t3.threads.get(id).dispatches[0].sourcePlanRef, undefined);
  assert.equal(t3.threads.get(id).dispatches[0].commandId, uuidv5(run.id));
  const seen = [];
  const done = (async () => { for await (const ev of a.events(r.handle)) seen.push(ev); })();
  await waitFor(() => seen.length === 1);
  assert.equal(seen[0].status, "running");
  t3.event(id, "run.updated", { id: `${id}-run-2`, status: "completed" });
  t3.event(id, "plan.updated", { id: "pl-1", status: "superseded" });
  t3.event(id, "plan.updated", { id: "pl-2", runId: `${id}-run-2`, kind: "proposed_plan", status: "active", markdown: "# Plan v2" });
  await waitFor(() => seen.length === 2);
  assert.deepEqual(seen[1], { status: "waiting", detail_code: "plan_ready", plan: "# Plan v2", session_key: `t3:${id}`,
    external: { thread_id: id } });
  r.handle.abandoned = true;
  await done;
});

test("continue: a plan approved in T3 Code first (a newer turn) is followed; no second turn is started", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const sink = logSink();
  const a = createT3Adapter({ home, env, fetch: guardFetch, settleMs: 30, log: createLogger({ stream: sink.stream }) });
  const { r: first, id } = await planThread(t3, a, dir);
  first.handle.abandoned = true;
  t3.event(id, "plan.updated", { id: "pl-1", status: "completed" });
  t3.event(id, "run.created", { id: `${id}-run-2`, ordinal: 2, status: "running", sourcePlanRef: { threadId: id, planId: "pl-1" } });
  const r = await a.start(continueRun(id), { checkout: dir, prompt: "go" });
  assert.deepEqual(t3.threads.get(id).dispatches, [], "nothing sent");
  assert.ok(sink.events().some((e) => e.event === "t3_turn_started" && e.code === "followed"));
  const seen = [];
  const done = (async () => { for await (const ev of a.events(r.handle)) seen.push(ev); })();
  await waitFor(() => seen.length === 1);
  t3.event(id, "run.updated", { id: `${id}-run-2`, status: "completed" });
  await done;
  assert.deepEqual(seen.map((e) => e.status), ["running", "succeeded"]);

  // Approved in T3 Code between the read and the message: T3 refuses the plan (no longer active); the turn is followed.
  const t3b = await fakeT3();
  t.after(t3b.close);
  const s2 = setup(t, { fake: t3b });
  const b = createT3Adapter({ home: s2.home, env: s2.env, fetch: guardFetch, settleMs: 30 });
  const { r: first2, id: id2 } = await planThread(t3b, b, s2.dir);
  first2.handle.abandoned = true;
  const stale = structuredClone(t3b.threads.get(id2).projection);
  const read = t3b.rpc["orchestration.getThreadProjection"];
  let reads = 0;
  t3b.rpc["orchestration.getThreadProjection"] = (p, r2) => {
    reads += 1;
    if (reads > 1) return read(p, r2);
    // The owner clicks Implement in T3 Code right after this read.
    t3b.event(id2, "plan.updated", { id: "pl-1", status: "completed" });
    t3b.event(id2, "run.created", { id: `${id2}-run-2`, ordinal: 2, status: "running" });
    return r2.exit(stale);
  };
  const r2 = await b.start(continueRun(id2, { pair: "c2" }), { checkout: s2.dir, prompt: "go" });
  assert.equal(reads, 2);
  assert.equal(t3b.threads.get(id2).dispatches.filter((d) => d.type === "message.dispatch").length, 0, "refused, not applied");
  assert.equal(r2.handle.fromOrdinal, 2);
  const evs = await collect(b.events(r2.handle), { until: (e) => e.status === "running" });
  assert.equal(evs[0].status, "running");
  r2.handle.abandoned = true;
});

test("continue: the old waiting run's follower stops when the continue run starts, posts nothing, never stops the thread", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const a = createT3Adapter({ home, env, fetch: guardFetch, settleMs: 30 });
  const { r: first, id } = await planThread(t3, a, dir);
  const old = [];
  let oldDone = false;
  const oldFollow = (async () => { for await (const ev of a.events(first.handle)) old.push(ev); oldDone = true; })();
  await waitFor(() => old.some((e) => e.detail_code === "plan_ready"));
  assert.equal(old.at(-1).plan, "# Plan v1");
  const r = await a.start(continueRun(id), { checkout: dir, prompt: "go" });
  await oldFollow;
  assert.ok(oldDone);
  assert.equal(first.handle.superseded, true);
  assert.deepEqual(old.map((e) => e.status), ["waiting"], "nothing after the plan");
  await a.cancel(first.handle); // the runner's cancel of the old run: ignored
  assert.ok(!t3.requests.some((q) => q.payload?.type === "thread.stop"), "the thread is never stopped");
  // A batch run reattached on a thread a continue run follows is superseded at once.
  const seen = [];
  const done = (async () => { for await (const ev of a.events(r.handle)) seen.push(ev); })();
  await waitFor(() => seen.length === 1);
  const late = await a.reattach({ run_id: first.handle.runId, external: { thread_id: id }, status: "waiting" });
  assert.deepEqual(await collect(a.events(late)), []);
  assert.equal(late.superseded, true);
  // detach: the runner lets go without a stop.
  a.detach(r.handle);
  await done;
  assert.equal(r.handle.detached, true);
  await a.cancel(r.handle);
  assert.ok(!t3.requests.some((q) => q.payload?.type === "thread.stop"));
  await waitFor(() => t3.sockets() === 0);
});

test("continue: a cancel stops the thread's current turn", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const a = createT3Adapter({ home, env, fetch: guardFetch, settleMs: 30, cancelWaitMs: 2_000 });
  const { r: first, id } = await planThread(t3, a, dir);
  first.handle.abandoned = true;
  const run = continueRun(id);
  const r = await a.start(run, { checkout: dir, prompt: "go" });
  const seen = [];
  const done = (async () => { for await (const ev of a.events(r.handle)) seen.push(ev); })();
  await waitFor(() => seen.length === 1);
  await a.cancel(r.handle);
  await done;
  assert.deepEqual(seen.at(-1), { status: "cancelled" });
  const stops = t3.requests.filter((q) => q.payload?.type === "thread.stop").map((q) => q.payload);
  assert.deepEqual(stops, [{ type: "thread.stop", commandId: uuidv5(`${run.id}:stop`), threadId: id, reason: "Cancelled from Tangence" }]);
  assert.equal(t3.threads.get(id).projection.runs.find((x) => x.ordinal === 2).status, "cancelled");
  await waitFor(() => t3.sockets() === 0);

  // Cancelled before its turn shows up: the turn is stopped too when it comes.
  const late = await fakeT3({ runAfterDispatch: false });
  t.after(late.close);
  const s2 = setup(t, { fake: late });
  const b = createT3Adapter({ home: s2.home, env: s2.env, fetch: guardFetch, settleMs: 30, cancelWaitMs: 2_000 });
  const { r: f2, id: id2 } = await planThread(late, b, s2.dir, { pair: "b6" });
  f2.handle.abandoned = true;
  const run2 = continueRun(id2, { pair: "c6" });
  const r2 = await b.start(run2, { checkout: s2.dir, prompt: "go" });
  const seen2 = [];
  const done2 = (async () => { for await (const ev of b.events(r2.handle)) seen2.push(ev); })();
  await waitFor(() => seen2.length === 1);
  await b.cancel(r2.handle);
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(seen2.length, 1, "not cancelled while its turn may still come");
  late.event(id2, "run.created", { id: `${id2}-run-2`, ordinal: 2, status: "running", userMessageId: messageIdFor(run2.id) });
  await done2;
  assert.deepEqual(seen2.at(-1), { status: "cancelled" });
  assert.deepEqual(late.requests.filter((q) => q.payload?.type === "thread.stop").map((q) => q.payload.commandId),
    [uuidv5(`${run2.id}:stop`), uuidv5(`${run2.id}:stop:${id2}-run-2`)]);
  await waitFor(() => late.sockets() === 0);
});

test("continue: a connector restart mid-continue follows its own turn again; one that never got sent asks again", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const a = createT3Adapter({ home, env, fetch: guardFetch, settleMs: 30 });
  const { r: first, id } = await planThread(t3, a, dir);
  first.handle.abandoned = true;
  const run = continueRun(id);
  const r = await a.start(run, { checkout: dir, prompt: "go" });
  await waitFor(() => t3.threads.get(id).projection.runs.length === 2);
  r.handle.abandoned = true; // the connector stops; the turn goes on
  const b = createT3Adapter({ home, env, fetch: guardFetch, settleMs: 30 });
  const h = await b.reattach({ run_id: run.id, kind: "continue", external: { thread_id: id }, status: "running" });
  assert.equal(h.continued, true);
  assert.equal(h.messageId, messageIdFor(run.id));
  const seen = [];
  const done = (async () => { for await (const ev of b.events(h)) seen.push(ev); })();
  await waitFor(() => seen.length === 1);
  assert.equal(seen[0].status, "running");
  assert.equal(h.fromOrdinal, 2, "its turn, found by its message");
  t3.event(id, "run.updated", { id: `${id}-run-2`, status: "completed" });
  await done;
  assert.deepEqual(seen.map((e) => e.status), ["running", "succeeded"]);

  // The connector died after storing the thread but before the message went out: the plan is reported again.
  const { r: f2, id: id2 } = await planThread(t3, a, dir, { pair: "b8" });
  f2.handle.abandoned = true;
  const h2 = await b.reattach({ run_id: ids.run("c9"), kind: "continue", external: { thread_id: id2 }, status: "starting" });
  const evs = await collect(b.events(h2), { until: (e) => e.status === "waiting" });
  assert.deepEqual([evs[0].status, evs[0].detail_code, evs[0].plan], ["waiting", "plan_ready", "# Plan v1"]);
  h2.abandoned = true;
  await waitFor(() => t3.sockets() === 0);
});

test("continue: a missing thread is t3_thread_missing; turnPayload adds sourcePlanRef only with a plan", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const a = createT3Adapter({ home, env, fetch: guardFetch });
  await assert.rejects(a.start(continueRun("no-such-thread"), { checkout: dir, prompt: "go" }),
    { code: "agent_error", detail_code: "t3_thread_missing" });
  const run = continueRun("th");
  assert.equal(turnPayload(run, { threadId: "th", messageId: "m", prompt: "x" }).sourcePlanRef, undefined);
  assert.deepEqual(turnPayload(run, { threadId: "th", messageId: "m", prompt: "x", plan: { id: "pl" } }).sourcePlanRef,
    { threadId: "th", planId: "pl" });
  await waitFor(() => t3.sockets() === 0);
});

test("the runner: a plan answered in Tangence ends the old run without a stop; the continue run works in the same thread", async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const tmp = tempDir("tangence-t3c-");
  t.after(tmp.cleanup);
  const home = path.join(tmp.dir, "home");
  saveSession(home, { token: "t3-session-token", session_id: "sess-1", method: "pair", environment_id: "env-test-1",
    origin: t3.url, expires_at: new Date(Date.now() + 30 * DAY).toISOString(), issued_at: new Date().toISOString() });
  const env = { HOME: path.join(tmp.dir, "user"), PATH: path.join(tmp.dir, "bin") };
  const t3a = createT3Adapter({ home, env, fetch: guardFetch, settleMs: 20 });
  const target = { ...claimRun("a1").target, adapter: "t3_code", provider_instance_id: "codex", model: "gpt-6.2-sol" };
  const batch = { ...claimRun("a1"), plan_mode: true, target: { ...target, plan_mode: true } };
  const threadId = threadIdFor(batch.run_id);
  const cont = { ...claimRun("a2"), kind: "continue", batch_id: batch.batch_id, project_id: batch.project_id,
    resume_of: batch.run_id, resume: { adapter: "t3_code", session_id: null, thread_id: threadId }, note: null,
    target: { ...target, plan_mode: false } };
  const h = harness(t, { home, adapters: [t3a], cfg: { t3: { url: t3.url } }, claims: [
    { runs: [batch] }, { runs: [cont], ended: [{ run_id: batch.run_id, status: "succeeded" }] }, { runs: [] }] });
  let runner = h.make({ env });
  t.after(() => runner.stop());
  await runner.start();
  await runner.claim();
  await waitFor(() => h.posted.some((p) => p.type === "running"));
  t3.event(threadId, "run.updated", { id: `${threadId}-run-1`, status: "completed" });
  t3.event(threadId, "plan.updated", { id: "pl", runId: `${threadId}-run-1`, kind: "proposed_plan", status: "active",
    markdown: "# The plan\n\n1. Fix it." });
  await waitFor(() => h.posted.some((p) => p.type === "waiting"));
  const waiting = h.posted.find((p) => p.type === "waiting");
  assert.deepEqual(waiting, { run_id: batch.run_id, at: waiting.at, type: "waiting", reason: "plan_ready",
    plan: "# The plan\n\n1. Fix it." }, "the waiting event carries the plan's text");

  await runner.claim(); // the owner approved in Tangence: the old run ended, its continue run claimed
  await waitFor(() => h.posted.some((p) => p.run_id === cont.run_id && p.type === "running"));
  const mine = (id) => h.posted.filter((p) => p.run_id === id);
  assert.deepEqual(mine(batch.run_id).map((p) => p.type), ["starting", "running", "waiting"], "nothing more for the old run");
  assert.ok(!t3.requests.some((q) => q.payload?.type === "thread.stop"), "the thread is never stopped");
  assert.ok(h.sink.events().some((e) => e.event === "run_detached" && e.run_id === batch.run_id));
  const [starting, running] = mine(cont.run_id);
  assert.deepEqual(starting.external, { thread_id: threadId }, "starting: the same thread");
  assert.equal(running.session_key, `t3:${threadId}`);
  assert.deepEqual(running.links.map((l) => l.kind), ["t3_app", "t3_server", "t3_deep_link"]);
  const message = t3.threads.get(threadId).dispatches.find((d) => d.type === "message.dispatch");
  assert.match(message.text, /approved your plan in Tangence/);
  assert.match(message.text, new RegExp(`t3: \\{thread_id: "${threadId}"\\}`), "check_in: the thread it resumes");
  assert.equal(message.sourcePlanRef.planId, "pl");

  // The connector restarts mid-continue: the next one follows the same turn to its end.
  runner.stop();
  runner = h.make({ env });
  await runner.start();
  await waitFor(() => h.sink.events().some((e) => e.event === "run_reattached" && e.run_id === cont.run_id));
  t3.event(threadId, "run.updated", { id: `${threadId}-run-2`, status: "completed" });
  await runner.idle();
  assert.equal(mine(cont.run_id).at(-1).type, "succeeded");
  assert.ok(!t3.requests.some((q) => q.payload?.type === "thread.stop"));
  assertNoCanary(h.sink.lines);
  await waitFor(() => t3.sockets() === 0);
});

test("start: a cleanup thread in the runner's view, at full-access, titled for the project; never without the view",
  async (t) => {
  const t3 = await fakeT3();
  t.after(t3.close);
  const { home, env, dir } = setup(t, { fake: t3 });
  const checkout = path.join(dir, "repo");
  fs.mkdirSync(checkout);
  const workdir = path.join(dir, "view");
  fs.mkdirSync(workdir);
  const a = createT3Adapter({ home, env, fetch: guardFetch });
  assert.notEqual(a.readOnlyGit, true, "no git tool: the prompt sends git to the shell");
  const run = makeRun({ kind: "cleanup", batch_id: null, task_ids: [],
    limits: { max_deep_checks: 5, max_turns: null, wall_minutes: 30 },
    target: { provider_instance_id: "codex", autonomy: "ask", plan_mode: true } });
  const r = await a.start(run, { checkout, workdir, prompt: "cleanup" });
  const launch = t3.threads.get(r.external.thread_id).launches[0];
  assert.deepEqual(launch.workspaceStrategy, { type: "existing_worktree", worktreePath: workdir });
  assert.equal(launch.runtimeMode, "full-access");
  assert.equal(launch.interactionMode, "default", "never plan mode");
  assert.equal(launch.title, `Tangence cleanup ${run.project_id}`);
  assert.equal(r.detail_code, undefined, "not autonomy_lowered");
  r.handle.abandoned = true;
  // No view (the runner fails such a run before the start): never the live checkout.
  await assert.rejects(a.start({ ...run, id: ids.run("e8") }, { checkout, workdir: checkout, prompt: "cleanup" }),
    { code: "agent_error", detail_code: "no_view" });
  await waitFor(() => t3.sockets() === 0);
});
