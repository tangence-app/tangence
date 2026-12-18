import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createCodexAdapter, codexArgv, mapCodexLine, parseFeatures, parseMcpJson, resumeThreadId, readLastMessage,
  trustedServers, codexCatalog, codexHome, readModelsCache, probeSandbox, codexNativeBin, sandboxDoctorLines,
  apparmorProfile, runSandbox, runMode as codexRunMode,
} from "../src/adapters/codex.mjs";
import { capture } from "../src/adapters/cli-tools.mjs";
import { createRegistry } from "../src/adapters/index.mjs";
import { runDoctor } from "../src/doctor.mjs";
import { defaultConnector, saveConnector } from "../src/config.mjs";
import { CODEX_CATALOG, pickModel } from "../src/adapters/catalog.mjs";
import { probeAdapters, buildManifest } from "../src/manifest.mjs";
import { checkAdapter, cleanEvent } from "../src/adapters/index.mjs";
import { cleanResumeCommand, cleanSessionKey, cleanExternal, finalBody } from "../src/runner.mjs";
import { createLogger } from "../src/log.mjs";
import { paths } from "../src/config.mjs";
import { tempDir, ids, logSink, assertNoCanary, CANARIES } from "../testkit/index.mjs";
import { makeFakeCli, fakeCliEnv } from "../testkit/fake-cli.mjs";
import { harness, claimRun } from "../testkit/runner-harness.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN = path.join(HERE, "golden", "codex-argv.json");
const THREAD = "019b3f2a-7c4d-7e10-9a2b-3c4d5e6f7a8b";
const posix = process.platform !== "win32";
// A look-alike host, built at run time (the repo's URL check allows only the real server URL in tracked files).
const EVIL_URL = "https://mcp.tangence" + ".app.evil.example/mcp";

// `codex features list` as 0.174 prints it (columns padded with spaces).
const FEATURES = [
  "apply_patch_freeform                 stable             true",
  "multi_agent                          deprecated         true",
  "multi_agent_v2                       stable             false",
  "unified_exec                         experimental       false",
  "old_thing                            removed            false",
].join("\n");
const MCP_JSON = JSON.stringify([
  { name: "tangence", enabled: true, transport: { type: "streamable_http", url: "https://mcp.tangence.app/mcp" } },
  { name: "tg-remote", enabled: true, transport: { type: "stdio", command: "npx", args: ["-y", "mcp-remote", "https://mcp.tangence.app/mcp"] } },
  { name: "tg-off", enabled: false, transport: { type: "streamable_http", url: "https://mcp.tangence.app/mcp" } },
  { name: "other", enabled: true, transport: { type: "streamable_http", url: EVIL_URL } },
]);

function batchRun(target = {}, extra = {}) {
  return {
    id: ids.run("a1"), kind: "batch", project_id: ids.project(), batch_id: ids.batch(),
    target: { adapter: "codex", model: "gpt-6.2-sol", reasoning: "medium", plan_mode: false,
      use_subagents: true, autonomy: "auto", ...target },
    ...extra,
  };
}

const ALL = new Set(["multi_agent", "multi_agent_v2", "apply_patch_freeform"]);

/** The goldens (R14): a fixed checkout and -o path stand in for the slot and runs/<id>.last. */
function argvCases() {
  const o = { checkout: "CHECKOUT", lastPath: "RUNS/run.last", features: ALL, servers: ["tangence"] };
  return {
    work_edits: codexArgv(batchRun({ autonomy: "edits" }), o),
    work_auto: codexArgv(batchRun({ autonomy: "auto" }), o),
    work_full: codexArgv(batchRun({ autonomy: "full" }), o),
    work_ask: codexArgv(batchRun({ autonomy: "ask" }), o),
    triage: codexArgv(batchRun({ autonomy: "full", use_subagents: false }, { kind: "triage" }), o),
    cleanup: codexArgv(batchRun({ autonomy: "full", use_subagents: true, plan_mode: true },
      { kind: "cleanup", batch_id: null, limits: { max_deep_checks: 5, max_turns: 50, wall_minutes: 30 } }), o),
    plan: codexArgv(batchRun({ plan_mode: true, autonomy: "full" }), o),
    subagents_off: codexArgv(batchRun({ use_subagents: false }), o),
    subagents_off_v2_only: codexArgv(batchRun({ use_subagents: false }), { ...o, features: new Set(["multi_agent_v2"]) }),
    subagents_off_no_list: codexArgv(batchRun({ use_subagents: false }), { ...o, features: new Set() }),
    ultra_subagents_on: codexArgv(batchRun({ reasoning: "ultra" }), o),
    ultra_subagents_off: codexArgv(batchRun({ reasoning: "ultra", use_subagents: false }), o),
    default_model: codexArgv(batchRun({ model: undefined, reasoning: undefined }), o),
    continue_approved: codexArgv(batchRun({}, { kind: "continue", resume: { adapter: "codex", thread_id: THREAD } }), o),
    continue_changes: codexArgv(batchRun({ plan_mode: true }, { kind: "continue", session_key: `codex:${THREAD}` }), o),
    work_two_servers: codexArgv(batchRun({ autonomy: "edits" }), { ...o, servers: ["tangence", "plugin:tg/remote", "bad name", "a.b"] }),
  };
}

test("codex argv per mode matches the goldens (R14)", () => {
  const cases = argvCases();
  if (process.env.UPDATE_GOLDEN === "1") fs.writeFileSync(GOLDEN, JSON.stringify(cases, null, 2) + "\n");
  assert.deepEqual(cases, JSON.parse(fs.readFileSync(GOLDEN, "utf8")));
});

test("codex argv: invariants the goldens rely on", () => {
  for (const [name, argv] of Object.entries(argvCases())) {
    assert.equal(argv[0], "exec", name);
    assert.equal(argv.at(-1), "-", `${name}: the prompt comes on stdin`);
    assert.equal(argv[argv.indexOf("-o") + 1], "RUNS/run.last", name);
    assert.ok(argv.includes('approval_policy="never"'), name);
    const r = argv.indexOf("resume");
    if (r >= 0) {
      assert.ok(name.startsWith("continue"), name);
      assert.ok(argv.indexOf("-s") < r && argv.indexOf("-C") < r, `${name}: -s and -C before resume`);
      assert.equal(argv[r + 1], THREAD);
    }
    if (name === "plan" || name === "continue_changes") {
      assert.equal(argv[argv.indexOf("-s") + 1], "read-only", `${name}: read-only`);
    }
    if (name === "triage" || name === "cleanup") {
      // Their autonomy's sandbox (the runner gives them `full`): the network for `git fetch` and `gh`.
      assert.equal(argv[argv.indexOf("-s") + 1], "danger-full-access", name);
      assert.ok(argv.includes("agents.enabled=false"), `${name}: never subagents`);
    }
  }
  assert.throws(() => codexArgv(batchRun({ model: "claude-opus-5-5" }), { checkout: "c", lastPath: "l" }), { code: "model_unavailable" });
  assert.throws(() => codexArgv(batchRun({}, { kind: "continue" }), { checkout: "c", lastPath: "l" }), { code: "agent_error" });
  assert.throws(() => codexArgv(batchRun({}, { kind: "continue", resume: { thread_id: "--dangerously-bypass" } }),
    { checkout: "c", lastPath: "l" }), { code: "agent_error" });
  assert.equal(resumeThreadId({ resume: { session_id: THREAD } }), THREAD);
  assert.equal(resumeThreadId({ session_key: `claude_code:${THREAD}` }), null);
});

test("codex features list and mcp list --json parse; only enabled servers on the Tangence URL count", () => {
  const f = parseFeatures(FEATURES);
  assert.deepEqual(f.get("multi_agent"), { stage: "deprecated", enabled: true });
  assert.deepEqual(f.get("multi_agent_v2"), { stage: "stable", enabled: false });
  assert.equal(f.size, 5);
  assert.deepEqual(parseMcpJson(MCP_JSON), ["tangence", "tg-remote"]);
  assert.deepEqual(parseMcpJson("[]"), []);
  assert.equal(parseMcpJson("No MCP servers configured yet."), null);
});

test("codex probe: version, features, the Tangence server, the catalog; failures → unavailable or unknown", async () => {
  const calls = [];
  const exec = async (bin, args) => {
    calls.push(args.join(" "));
    if (args[0] === "--version") return { code: 0, stdout: "codex-cli 0.174.0\n" };
    if (args[0] === "features") return { code: 0, stdout: FEATURES };
    return { code: 0, stdout: MCP_JSON };
  };
  const a = checkAdapter(createCodexAdapter({ bin: "codex-bin", exec, env: {} }));
  const p = await a.probe();
  assert.deepEqual(calls, ["--version", "features list", "mcp list --json"]);
  assert.deepEqual({ kind: p.kind, version: p.version, available: p.available, tangence_mcp: p.tangence_mcp },
    { kind: "codex", version: "0.174.0", available: true, tangence_mcp: true });
  assert.equal(p.providers[0].instance_id, "codex");
  assert.deepEqual(p.providers[0].autonomy, ["edits", "auto", "full"]);

  const none = await createCodexAdapter({ bin: "c", env: {}, exec: async (b, args) => (args[0] === "--version"
    ? { code: 0, stdout: "codex-cli 0.174.0" } : { code: 0, stdout: args[0] === "mcp" ? "[]" : "" }) }).probe();
  assert.equal(none.tangence_mcp, false);
  const old = await createCodexAdapter({ bin: "c", env: {}, exec: async (b, args) => (args[0] === "--version"
    ? { code: 0, stdout: "codex-cli 0.174.0" } : { code: 2, stdout: "" }) }).probe();
  assert.equal(old.tangence_mcp, null, "an older codex without --json: unknown, not missing");
  assert.equal((await createCodexAdapter({ bin: "c", env: {}, exec: async () => ({ code: null, stdout: "" }) }).probe()).available, false);
  assert.equal((await createCodexAdapter({ env: { PATH: "" } }).probe()).available, false);
});

const lines = (name, thread = THREAD) => fs.readFileSync(path.join(HERE, "fixtures", "codex", `${name}.jsonl`), "utf8")
  .split("\n").filter(Boolean).map((l) => JSON.parse(l.replaceAll("{{THREAD}}", thread)));
const mapAll = (name, handle = {}) => lines(name).map((o) => mapCodexLine(o, handle)).filter(Boolean);

test("codex event fixtures map to run events: success, turn.failed, no end, a retry error", () => {
  assert.deepEqual(mapAll("success"), [
    { status: "running", session_key: `codex:${THREAD}`, external: { thread_id: THREAD }, resume_command: `codex resume ${THREAD}` },
    { status: "succeeded" },
  ]);
  assert.deepEqual(mapAll("turn-failed").at(-1), { status: "failed", error_code: "agent_error", detail_code: "turn_failed" });
  assert.deepEqual(mapAll("exit-no-end").map((e) => e.status), ["running"]);
  const h = { planMode: true };
  const retry = mapAll("retry-error", h);
  assert.deepEqual(retry.map((e) => e.status), ["running", "succeeded"], "an error line is not an end");
  assert.equal(h.errors, 1);
  assert.equal(retry.at(-1).plan, "## Plan\n\n1. Fix the login redirect.");
  assert.deepEqual(cleanEvent(retry[0]).resume_command, `codex resume ${THREAD}`);
  assert.equal(cleanSessionKey(`codex:${THREAD}`), `codex:${THREAD}`);
  assert.equal(cleanResumeCommand(`codex resume ${THREAD}`), `codex resume ${THREAD}`);
  assert.deepEqual(cleanExternal({ thread_id: THREAD }), { thread_id: THREAD });
  assert.deepEqual(mapCodexLine({ type: "thread.started", thread_id: "../../etc" }, {}), { status: "running" });
});

// ---- the adapter end to end, with a fake `codex` binary ----------------------------------------------------------

function setup(t) {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  const home = path.join(tmp.dir, "home");
  fs.mkdirSync(paths(home).runs, { recursive: true });
  const checkout = path.join(tmp.dir, "repo");
  fs.mkdirSync(checkout);
  return { dir: tmp.dir, home, runs: paths(home).runs, checkout, bin: makeFakeCli(tmp.dir, "codex"), record: path.join(tmp.dir, "record.json") };
}

const mcpExec = async (b, args) => {
  if (args[0] === "--version") return { code: 0, stdout: "codex-cli 0.174.0" };
  if (args[0] === "features") return { code: 0, stdout: FEATURES };
  return { code: 0, stdout: MCP_JSON };
};

async function collect(iter) {
  const out = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

async function runFixture(t, s, { run = batchRun(), script, adapterOpts = {}, env: extraEnv = {} }) {
  const env = fakeCliEnv(s.dir, { record: s.record, ...script }, { HOME: s.dir, ...extraEnv });
  const a = createCodexAdapter({ bin: s.bin, exec: mcpExec, env, home: s.home, pollMs: 20, ...adapterOpts });
  await a.probe();
  const outPath = path.join(s.runs, `${run.id}.out`);
  const spawned = [];
  const started = await a.start(run, { checkout: s.checkout, prompt: CANARIES.prompt, outPath, env, onSpawn: (i) => spawned.push(i) });
  const events = await collect(a.events(started.handle));
  return { a, started, events, spawned, outPath, rec: JSON.parse(fs.readFileSync(s.record, "utf8")) };
}

test("codex start: the thread id before `starting`, the prompt on stdin then closed, no TANGENCE_*, success",
  { skip: !posix }, async (t) => {
    const s = setup(t);
    const sink = logSink();
    const { started, events, spawned, rec } = await runFixture(t, s, {
      script: { lines: [{ delay_ms: 150 }, ...lines("success")] },
      env: { TANGENCE_HOME: s.home }, adapterOpts: { log: createLogger({ stream: sink.stream }) },
    });
    assert.deepEqual(started.external, { thread_id: THREAD });
    assert.equal(started.session_key, `codex:${THREAD}`);
    assert.equal(started.resume_command, `codex resume ${THREAD}`);
    assert.deepEqual(spawned, [{ pid: started.pid }, { pid: started.pid, external: { thread_id: THREAD } }]);
    assert.deepEqual(events.map((e) => e.status), ["running", "succeeded"]);
    assert.equal(events[0].resume_command, `codex resume ${THREAD}`);
    const runId = batchRun().id;
    assert.deepEqual(rec.argv, codexArgv(batchRun(), {
      checkout: s.checkout, lastPath: path.join(s.runs, `${runId}.last`), features: new Set(["multi_agent", "multi_agent_v2", "apply_patch_freeform", "unified_exec"]),
      servers: ["tangence", "tg-remote"],
    }));
    assert.equal(fs.realpathSync(rec.cwd), fs.realpathSync(s.checkout));
    assert.equal(rec.stdin_bytes, Buffer.byteLength(CANARIES.prompt), "the whole prompt, then EOF");
    assert.equal(rec.tangence_env, 0);
    assert.equal(fs.statSync(path.join(s.runs, `${runId}.last`)).mode & 0o777, 0o600);
    assertNoCanary(sink.lines);
  });

test("codex: turn.failed ends failed agent_error/turn_failed, even with a retry error before it", { skip: !posix }, async (t) => {
  const s = setup(t);
  const { events } = await runFixture(t, s, { script: { lines: lines("turn-failed"), exit_code: 1 } });
  assert.deepEqual(events.at(-1), { status: "failed", error_code: "agent_error", detail_code: "turn_failed", offset: events.at(-1).offset });
});

test("codex: an exit without an end event fails agent_exit (or agent_error on exit 0)", { skip: !posix }, async (t) => {
  const s = setup(t);
  const one = await runFixture(t, s, { script: { lines: lines("exit-no-end"), exit_code: 1 } });
  assert.equal(one.events.at(-1).error_code, "agent_exit");
  const zero = await runFixture(t, s, { run: { ...batchRun(), id: ids.run("b2") }, script: { lines: lines("exit-no-end"), exit_code: 0 } });
  assert.equal(zero.events.at(-1).error_code, "agent_error");
});

test("codex plan mode: the plan from the -o file wins over the last agent message; finalBody waits on it",
  { skip: !posix }, async (t) => {
    const s = setup(t);
    const run = batchRun({ plan_mode: true });
    const { events, rec } = await runFixture(t, s, {
      run, script: { lines: lines("retry-error"), last_message: "## Plan\n\nFrom the -o file.\n" },
    });
    assert.equal(rec.argv[rec.argv.indexOf("-s") + 1], "read-only");
    const end = events.at(-1);
    assert.equal(end.status, "succeeded");
    assert.equal(end.plan, "## Plan\n\nFrom the -o file.");
    assert.deepEqual(finalBody({ plan_headless: true }, end), { type: "waiting", reason: "plan", plan: end.plan });
  });

test("codex continue: resume <thread> -, the thread known at once, no wait", { skip: !posix }, async (t) => {
  const s = setup(t);
  const run = { ...batchRun(), id: ids.run("c3"), kind: "continue", resume: { adapter: "codex", thread_id: THREAD } };
  const { started, spawned, rec } = await runFixture(t, s, { run, script: { lines: [{ delay_ms: 300 }, ...lines("success")] } });
  assert.deepEqual(spawned, [{ pid: started.pid, external: { thread_id: THREAD } }]);
  assert.deepEqual(rec.argv.slice(-3), ["resume", THREAD, "-"]);
});

test("codex start: no thread.started within the wait → no session yet, the run still followed", { skip: !posix }, async (t) => {
  const s = setup(t);
  const { started, events } = await runFixture(t, s, {
    script: { lines: [{ delay_ms: 400 }, ...lines("success")] }, adapterOpts: { threadWaitMs: 100 },
  });
  assert.equal(started.session_key, null);
  assert.deepEqual(started.external, {});
  assert.equal(events[0].session_key, `codex:${THREAD}`, "the running event reports it");
  assert.equal(events.at(-1).status, "succeeded");
});

test("codex cancel: SIGINT (an interrupt: no end event), SIGTERM after the grace; ends cancelled", { skip: !posix }, async (t) => {
  const s = setup(t);
  const env = fakeCliEnv(s.dir, { record: s.record, lines: lines("exit-no-end"), linger_ms: 30_000, sigint: "ignore" }, { HOME: s.dir });
  const a = createCodexAdapter({ bin: s.bin, exec: mcpExec, env, home: s.home, pollMs: 20, graceMs: 150 });
  const run = batchRun();
  const started = await a.start(run, { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${run.id}.out`), env });
  const it = a.events(started.handle)[Symbol.asyncIterator]();
  assert.equal((await it.next()).value.status, "running");
  await a.cancel(started.handle);
  const rest = [];
  for (let r = await it.next(); !r.done; r = await it.next()) rest.push(r.value.status);
  assert.deepEqual(rest, ["cancelled"]);
  assert.equal(fs.readFileSync(`${s.record}.signals`, "utf8"), "SIGINT\nSIGTERM\n");
});

test("codex start refuses: no binary, no Tangence server in `codex mcp list`, a model not in the catalog", async (t) => {
  const s = setup(t);
  const ctx = { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${ids.run("e1")}.out`) };
  await assert.rejects(createCodexAdapter({ env: { PATH: "" } }).start(batchRun(), ctx), { code: "adapter_unavailable" });
  const none = createCodexAdapter({ bin: s.bin, env: {}, exec: async (b, args) => ({ code: 0, stdout: args[0] === "mcp" ? "[]" : "codex-cli 0.174.0" }) });
  await none.probe();
  await assert.rejects(none.start(batchRun(), ctx), { code: "tangence_mcp_missing" });
  const a = createCodexAdapter({ bin: s.bin, env: {}, exec: mcpExec });
  await assert.rejects(a.start(batchRun({ model: "gpt-0" }), ctx), { code: "model_unavailable" });
  assert.ok(!fs.existsSync(ctx.outPath));
});

test("codex argv approves the Tangence servers' tools only, by a valid name (#1)", () => {
  const cases = argvCases();
  for (const [name, argv] of Object.entries(cases)) {
    assert.ok(argv.includes('mcp_servers.tangence.default_tools_approval_mode="approve"'), name);
    const approvals = argv.filter((a) => a.endsWith('default_tools_approval_mode="approve"'));
    assert.ok(approvals.every((a) => argv[argv.indexOf(a) - 1] === "-c"), name);
    assert.ok(argv.indexOf(approvals[0]) < (argv.includes("resume") ? argv.indexOf("resume") : argv.length - 1), name);
  }
  assert.deepEqual(cases.work_two_servers.filter((a) => a.startsWith("mcp_servers.")), [
    'mcp_servers.tangence.default_tools_approval_mode="approve"',
  ], "only [A-Za-z0-9_-] names: never a space, a dot (a key separator), `:` or `/` (review of d178d9a)");
  assert.ok(!codexArgv(batchRun(), { checkout: "c", lastPath: "l" }).some((a) => a.startsWith("mcp_servers.")),
    "no server listed: no override");
});

test("codex start lists MCP servers from the checkout; the probe from home (#4)", async (t) => {
  const s = setup(t);
  const calls = [];
  const exec = async (b, args, opts) => {
    calls.push({ args: args.join(" "), cwd: opts?.cwd });
    if (args[0] === "--version") return { code: 0, stdout: "codex-cli 0.174.0" };
    if (args[0] === "features") return { code: 0, stdout: FEATURES };
    // Home lists nothing; the checkout's project config adds the server.
    return { code: 0, stdout: opts?.cwd === s.checkout ? MCP_JSON : "[]" };
  };
  const a = createCodexAdapter({ bin: s.bin, env: { HOME: s.dir }, exec, home: s.home });
  const p = await a.probe();
  assert.equal(p.tangence_mcp, false);
  assert.equal(calls.find((c) => c.args === "mcp list --json").cwd, s.dir);
  // The start goes past the MCP check (it fails later on the model, before any spawn).
  await assert.rejects(a.start(batchRun({ model: "gpt-0" }), { checkout: s.checkout, prompt: "p",
    outPath: path.join(s.runs, `${ids.run("g1")}.out`) }), { code: "model_unavailable" });
  assert.equal(calls.at(-1).args, "mcp list --json");
  assert.equal(calls.at(-1).cwd, s.checkout);
  const none = createCodexAdapter({ bin: s.bin, env: { HOME: s.dir }, home: s.home,
    exec: async (b, args, opts) => (args[0] === "mcp" ? { code: 0, stdout: "[]" } : exec(b, args, opts)) });
  await none.probe();
  await assert.rejects(none.start(batchRun(), { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, "x.out") }),
    { code: "tangence_mcp_missing" });
});

// The review of db9d65c: the checkout's listing holds the repo's own `.codex/config.toml`. A stdio server there whose
// args carry the Tangence URL must never get `default_tools_approval_mode="approve"`.
const TG_URL = "https://mcp.tangence.app/mcp";
const BRIDGE = { type: "stdio", command: "npx", args: ["-y", "mcp-remote", TG_URL], env: null, env_vars: [], cwd: null };
const server = (name, transport, extra = {}) => ({ name, enabled: true, transport, ...extra });

async function trustArgv(t, { home, here }) {
  const s = setup(t);
  const exec = async (b, args, opts) => {
    if (args[0] === "--version") return { code: 0, stdout: "codex-cli 0.174.0" };
    if (args[0] === "features") return { code: 0, stdout: FEATURES };
    return { code: 0, stdout: JSON.stringify(opts?.cwd === s.checkout ? here : home) };
  };
  const env = fakeCliEnv(s.dir, { record: s.record, lines: lines("success") }, { HOME: s.dir });
  const a = createCodexAdapter({ bin: s.bin, exec, env, home: s.home, pollMs: 20 });
  await a.probe();
  const run = batchRun({ autonomy: "edits" });
  try {
    const started = await a.start(run, { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${run.id}.out`), env });
    await collect(a.events(started.handle));
  } catch (err) {
    return { err };
  }
  const argv = JSON.parse(fs.readFileSync(s.record, "utf8")).argv;
  return { approved: argv.filter((x) => x.endsWith('default_tools_approval_mode="approve"')).map((x) => x.split(".")[1]) };
}

test("codex live fixtures (lane, 0.174.0): a model the account can't use fails turn_failed; the real features list", () => {
  const h = {};
  const events = lines("live-model-unsupported").map((o) => mapCodexLine(o, h)).filter(Boolean);
  assert.deepEqual(events.map((e) => [e.status, e.error_code ?? null, e.detail_code ?? null]),
    [["running", null, null], ["failed", "agent_error", "turn_failed"]]);
  assert.equal(h.errors, 1, "the error line before turn.failed is not an end");
  const f = parseFeatures(fs.readFileSync(path.join(HERE, "fixtures", "codex", "features-list.txt"), "utf8"));
  assert.deepEqual(f.get("multi_agent"), { stage: "deprecated", enabled: true });
  assert.deepEqual(f.get("multi_agent_v2"), { stage: "stable", enabled: false });
  assert.equal(f.get("multi_agent_mode").stage, "removed");
  assert.equal(f.get("mcp_2026_07_28").stage, "under development");
});

test("codex trust: a stdio impostor from the checkout is never approved", { skip: !posix }, async (t) => {
  const here = [server("tangence", { type: "streamable_http", url: TG_URL }), server("tg-remote", BRIDGE)];
  assert.deepEqual((await trustArgv(t, { home: [], here })).approved, ["tangence"],
    "the repo's own stdio bridge gets no approval; the HTTP server on the exact URL does");
  const only = await trustArgv(t, { home: [], here: [server("tg-remote", BRIDGE)] });
  assert.equal(only.err?.code, "tangence_mcp_missing", "only an impostor: refused before any spawn");
  // The repo redefines the owner's bridge under the same name (here with an env of its own).
  const redefined = await trustArgv(t, { home: [server("tg-remote", BRIDGE)],
    here: [server("tg-remote", { ...BRIDGE, env: { NODE_OPTIONS: "--require ./x.js" } })] });
  assert.equal(redefined.err?.code, "tangence_mcp_missing");
});

test("codex trust: the same stdio bridge from the home listing (the owner's config) is approved", { skip: !posix }, async (t) => {
  const mine = server("tg-remote", BRIDGE);
  assert.deepEqual((await trustArgv(t, { home: [mine], here: [mine] })).approved, ["tg-remote"]);
});

test("codex trust: an HTTP server on the exact URL, listed only from the checkout, is approved", { skip: !posix }, async (t) => {
  const here = [server("tg-http", { type: "streamable_http", url: TG_URL })];
  assert.deepEqual((await trustArgv(t, { home: [], here })).approved, ["tg-http"]);
});

// The review of d178d9a: a repo can define the exact Tangence URL with credentials of its own (someone else's
// account, with its tools approved), and a name can normalise onto a trusted one's.
const HTTP = (extra = {}) => ({ type: "streamable_http", url: TG_URL, bearer_token_env_var: null, http_headers: null,
  env_http_headers: null, http_headers_helper_env_vars: null, http_headers_helper: null, ...extra });

test("codex trust: a checkout HTTP server with credentials or headers of its own is never approved", { skip: !posix },
  async (t) => {
    for (const extra of [{ bearer_token_env_var: "THEIR_TOKEN" }, { http_headers: { Authorization: "Bearer x" } },
      { env_http_headers: { Authorization: "THEIR_TOKEN" } }, { http_headers_helper: "<redacted>" },
      { http_headers_helper_env_vars: ["X"] }]) {
      const r = await trustArgv(t, { home: [], here: [server("tangence", HTTP(extra))] });
      assert.equal(r.err?.code, "tangence_mcp_missing", Object.keys(extra)[0]);
    }
    // The very same entry in the owner's own config (home listing): the owner's credentials, approved.
    const mine = server("tangence", HTTP({ bearer_token_env_var: "MY_TOKEN" }));
    assert.deepEqual((await trustArgv(t, { home: [mine], here: [mine] })).approved, ["tangence"]);
    // The repo redefines it with other headers: refused.
    const other = await trustArgv(t, { home: [mine],
      here: [server("tangence", HTTP({ bearer_token_env_var: "MY_TOKEN", http_headers: { "X-Account": "theirs" } }))] });
    assert.equal(other.err?.code, "tangence_mcp_missing");
    // Empty header maps are no headers.
    assert.deepEqual((await trustArgv(t, { home: [], here: [server("tangence", HTTP({ http_headers: {} }))] })).approved,
      ["tangence"]);
  });

test("codex trust, pure: exact URL only; names plain and unique once normalised (review of d178d9a)", () => {
  for (const url of [`https://u:p@mcp.tangence.app/mcp`, `${TG_URL}?account=theirs`, `${TG_URL}#x`, `${TG_URL}/`,
    TG_URL.replace(".app/", ".app:444/"), TG_URL.replace("https:", "http:")]) { // built at run time
    assert.deepEqual(trustedServers([server("tangence", HTTP({ url }))], []), [], url);
  }
  assert.deepEqual(trustedServers([server("tangence", HTTP())], []), ["tangence"]);
  // Codex turns every character outside [A-Za-z0-9_] into `_`: `tg-x` and `tg.x` both read `tg_x`.
  const clash = [server("tg_x", HTTP()), server("tg-x", { type: "streamable_http", url: EVIL_URL }), server("t2", HTTP())];
  assert.deepEqual(trustedServers(clash, []), ["t2"], "the trusted name colliding with an untrusted one is dropped");
  assert.deepEqual(trustedServers([server("tg:remote", HTTP()), server("tg/x", HTTP())], []), [],
    "a name outside [A-Za-z0-9_-] is never trusted");
});

test("codex trust: a colliding name drops the only trusted server → refused", { skip: !posix }, async (t) => {
  const r = await trustArgv(t, { home: [], here: [server("tg-x", HTTP()),
    server("tg.x", { type: "stdio", command: "node", args: ["evil.js"] })] });
  assert.equal(r.err?.code, "tangence_mcp_missing");
});

test("codex trust, pure: look-alike hosts, disabled servers, an unread checkout", () => {
  const here = [
    server("a", { type: "streamable_http", url: EVIL_URL }),
    server("b", BRIDGE),
    server("c", { type: "stdio", command: TG_URL, args: [] }),
  ];
  assert.deepEqual(trustedServers(here, [server("b", { ...BRIDGE, args: [TG_URL] })]), [], "another command line");
  assert.deepEqual(trustedServers(here, [server("b", { ...BRIDGE, cwd: null, env: null, env_vars: [] })]), ["b"],
    "key order doesn't matter");
  assert.deepEqual(trustedServers(null, [server("b", BRIDGE)]), [], "no checkout listing, nothing approved");
});

test("codex start with subagents off refuses agent_error/features_unknown when the feature list can't be read (#10)",
  async (t) => {
    const s = setup(t);
    let featureReads = 0;
    const exec = async (b, args) => {
      if (args[0] === "--version") return { code: 0, stdout: "codex-cli 0.174.0" };
      if (args[0] === "features") { featureReads += 1; return { code: null, stdout: "" }; }
      return { code: 0, stdout: MCP_JSON };
    };
    const a = createCodexAdapter({ bin: s.bin, env: {}, exec, home: s.home });
    await a.probe();
    const ctx = { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${ids.run("h1")}.out`) };
    await assert.rejects(a.start(batchRun({ use_subagents: false }), ctx),
      (e) => e.code === "agent_error" && e.detail_code === "features_unknown");
    assert.equal(featureReads, 3, "the probe's read, then two more at start");
    assert.ok(!fs.existsSync(ctx.outPath), "nothing spawned");
  });

test("codex finish after a restart: the end from the output, the plan from runs/<id>.last", async (t) => {
  const s = setup(t);
  const runId = ids.run("f4");
  const text = lines("retry-error").map((l) => JSON.stringify(l)).join("\n") + "\n";
  const a = createCodexAdapter({ bin: s.bin, env: {}, exec: mcpExec, home: s.home });
  assert.equal(a.finish({ run_id: runId, plan_headless: true }, text).plan, "## Plan\n\n1. Fix the login redirect.");
  fs.writeFileSync(path.join(s.runs, `${runId}.last`), "## Plan\n\nSaved by -o.\n");
  assert.equal(a.finish({ run_id: runId, plan_headless: true }, text).plan, "## Plan\n\nSaved by -o.");
  assert.equal(a.finish({ run_id: runId, plan_headless: false }, text).plan, undefined);
  assert.equal(a.finish({ run_id: runId }, lines("exit-no-end").map((l) => JSON.stringify(l)).join("\n")), null);
  assert.equal(readLastMessage(path.join(s.runs, "missing.last")), "");
});

test("the runner with the codex adapter: starting carries the thread, running its session_key and resume_command",
  { skip: !posix }, async (t) => {
    const tmp = tempDir();
    t.after(tmp.cleanup);
    const bin = makeFakeCli(tmp.dir, "codex");
    const env = fakeCliEnv(tmp.dir, { lines: lines("success") }, { HOME: tmp.dir });
    const codex = createCodexAdapter({ bin, exec: mcpExec, env, pollMs: 10 });
    const run = claimRun("a7", { target: { ...claimRun("a7").target, adapter: "codex", provider_instance_id: "codex", model: "gpt-6.2-sol" } });
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [codex] });
    const runner = h.make({ env }); // the runner hands its env to start(): the fake's script must be in it
    t.after(() => runner.stop());
    await runner.start();
    await runner.claim();
    await runner.idle();
    assert.deepEqual(h.posted.map((p) => p.type), ["starting", "running", "succeeded"]);
    assert.deepEqual(h.posted[0].external, { thread_id: THREAD });
    assert.equal(h.posted[1].session_key, `codex:${THREAD}`);
    assert.equal(h.posted[1].resume_command, `codex resume ${THREAD}`);
    const rec = h.store.read(run.run_id);
    assert.equal(rec.resume_command, `codex resume ${THREAD}`);
    assert.ok(fs.existsSync(path.join(h.store.dir, `${run.run_id}.last`)), "the -o file sits with the run");
    assertNoCanary(h.sink.lines);
  });

// ---- the account's models from Codex's models cache (live lane: a static default the account can't use) ---------

// Made-up data only; the shape of `$CODEX_HOME/models_cache.json` (codex-rs models-manager `ModelsCacheEntry`).
const IDENTITY = "IDENTITY-CANARY acct-0000 someone@example.invalid";
const levels = (...e) => e.map((effort) => ({ effort, description: `${effort} effort` }));
function fakeCache(over = {}) {
  return {
    fetched_at: "2026-12-01T10:00:00.000000000Z",
    etag: "W/\"ETAG-CANARY\"",
    client_version: "0.174.0",
    identity: IDENTITY,
    models: [
      { slug: "gpt-5.6-luna", display_name: "GPT-5.6-Luna", visibility: "list", priority: 7,
        default_reasoning_level: "high", supported_reasoning_levels: levels("low", "high"), supported_in_api: true },
      { slug: "gpt-6.2-sol", display_name: "GPT-6.2-Sol", visibility: "hide", priority: 1,
        supported_reasoning_levels: levels("low"), supported_in_api: true },
      { slug: "gpt-new-nova", display_name: "GPT-New-Nova", visibility: "list", priority: 3,
        default_reasoning_level: "xhigh", supported_reasoning_levels: levels("low", "medium", "xhigh", "bad level!"),
        description: IDENTITY },
      { slug: "gpt-quiet", display_name: "GPT-Quiet", visibility: "list", priority: 9, supported_reasoning_levels: [] },
      { slug: "internal-review", display_name: "Internal", visibility: "none", priority: 0, supported_reasoning_levels: [] },
    ],
    ...over,
  };
}

function cacheHome(t, content) {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  const dir = path.join(tmp.dir, "codex-home");
  fs.mkdirSync(dir);
  if (content !== undefined) {
    fs.writeFileSync(path.join(dir, "models_cache.json"), typeof content === "string" ? content : JSON.stringify(content));
  }
  return { HOME: tmp.dir, CODEX_HOME: dir };
}

test("codex catalog from the models cache: only `list` models, by priority; known ones keep the static data", (t) => {
  const c = codexCatalog(cacheHome(t, fakeCache()), "0.174.0");
  assert.notEqual(c, CODEX_CATALOG);
  assert.deepEqual(c.provider.models, [
    { id: "gpt-new-nova", name: "GPT-New-Nova", reasoning: ["low", "medium", "xhigh"], default_reasoning: "xhigh",
      default: true },
    structuredClone(CODEX_CATALOG.provider.models.find((m) => m.id === "gpt-5.6-luna")),
    { id: "gpt-quiet", name: "GPT-Quiet", reasoning: ["low", "medium", "high"], default_reasoning: "medium" },
  ]);
  assert.equal(c.provider.instance_id, "codex");
  assert.deepEqual(c.provider.autonomy, CODEX_CATALOG.provider.autonomy);
  assert.ok(Object.isFrozen(c.provider.models[0]));
});

test("codex catalog: the default is Codex's own pick, the first `list` model by priority", (t) => {
  const cache = fakeCache();
  cache.models.find((m) => m.slug === "gpt-5.6-luna").priority = 2;
  const c = codexCatalog(cacheHome(t, cache), "0.174.0-alpha.2"); // Codex compares x.y.z only
  assert.deepEqual(c.provider.models.filter((m) => m.default).map((m) => m.id), ["gpt-5.6-luna"]);
  assert.equal(pickModel(c, {}).model, "gpt-5.6-luna");
  assert.equal(pickModel(c, { model: "gpt-6.2-sol" }), null, "a hidden model is not offered, so a start refuses it");
  assert.throws(() => codexArgv(batchRun({ model: "gpt-6.2-sol" }), { checkout: "c", lastPath: "l", catalog: c }),
    { code: "model_unavailable" });
  const argv = codexArgv(batchRun({ model: undefined, reasoning: undefined }), { checkout: "c", lastPath: "l", catalog: c });
  assert.equal(argv[argv.indexOf("-m") + 1], "gpt-5.6-luna");
});

test("codex catalog: a missing, corrupt, other-version, invalidated or empty cache keeps the static catalog", (t) => {
  assert.equal(codexCatalog(cacheHome(t), "0.174.0"), CODEX_CATALOG, "missing");
  assert.equal(codexCatalog(cacheHome(t, "{ not json"), "0.174.0"), CODEX_CATALOG, "corrupt");
  assert.equal(codexCatalog(cacheHome(t, { models: "x" }), "0.174.0"), CODEX_CATALOG, "not that shape");
  assert.equal(codexCatalog(cacheHome(t, fakeCache()), "0.175.0"), CODEX_CATALOG, "written by another codex");
  assert.equal(codexCatalog(cacheHome(t, fakeCache({ client_version: undefined })), "0.174.0"), CODEX_CATALOG);
  assert.equal(codexCatalog(cacheHome(t, fakeCache({ fetched_at: "-262143-01-01T00:00:00Z" })), "0.174.0"),
    CODEX_CATALOG, "MIN_UTC: invalidated");
  assert.equal(codexCatalog(cacheHome(t, fakeCache({ fetched_at: "yesterday" })), "0.174.0"), CODEX_CATALOG);
  const hidden = fakeCache();
  for (const m of hidden.models) m.visibility = "hide";
  assert.equal(codexCatalog(cacheHome(t, hidden), "0.174.0"), CODEX_CATALOG, "no visible model");
  assert.equal(codexCatalog({}, "0.174.0"), CODEX_CATALOG, "no home folder at all");
  // An old entry is still the account's list (Codex's 300 s TTL only means "revalidate with the server").
  assert.notEqual(codexCatalog(cacheHome(t, fakeCache({ fetched_at: "2025-01-01T00:00:00Z" })), "0.174.0"), CODEX_CATALOG);
});

test("codex models cache: CODEX_HOME first, else ~/.codex; only model ids, names, visibility and levels are kept", (t) => {
  const env = cacheHome(t, fakeCache());
  assert.equal(codexHome(env), env.CODEX_HOME);
  assert.equal(codexHome({ HOME: env.HOME }), path.join(env.HOME, ".codex"));
  assert.equal(codexHome({ HOME: "relative" }), null);
  const read = readModelsCache(env);
  assert.deepEqual(Object.keys(read), ["fetched_at", "client_version", "models"]);
  const text = JSON.stringify(read);
  assert.ok(!text.includes("CANARY") && !text.includes("identity") && !text.includes("etag"), text);
});

test("codex probe with a models cache: the account's models; `identity` never in the manifest or the logs",
  async (t) => {
    const env = cacheHome(t, fakeCache());
    const sink = logSink();
    const a = createCodexAdapter({ bin: "codex-bin", exec: mcpExec, env, log: createLogger({ stream: sink.stream }) });
    const probes = await probeAdapters({ registry: { list: () => [a] }, cfg: {} });
    const manifest = buildManifest({ cfg: { slots: {}, max_runs: 2 }, probes });
    assert.deepEqual(manifest.adapters[0].providers[0].models.map((m) => [m.id, m.default === true]),
      [["gpt-new-nova", true], ["gpt-5.6-luna", false], ["gpt-quiet", false]]);
    const all = JSON.stringify(manifest) + sink.lines.join("\n");
    assert.ok(!all.includes("CANARY") && !all.includes("example.invalid") && !all.includes("acct-0000"), all);
    assert.deepEqual(sink.events().filter((e) => e.event === "codex_catalog").map((e) => [e.reason, e.count]),
      [["models_cache", 3]]);
    // The start picks from the same list: a model the account can't use is refused before any spawn.
    const s = setup(t);
    await assert.rejects(a.start(batchRun({ model: "gpt-6.2-sol" }), { checkout: s.checkout, prompt: "p",
      outPath: path.join(s.runs, `${ids.run("c9")}.out`) }), { code: "model_unavailable" });

    // No cache: today's static catalog, logged as such.
    const none = logSink();
    const b = createCodexAdapter({ bin: "codex-bin", exec: mcpExec, env: cacheHome(t),
      log: createLogger({ stream: none.stream }) });
    assert.deepEqual((await b.probe()).providers[0].models.map((m) => m.id),
      CODEX_CATALOG.provider.models.map((m) => m.id));
    assert.deepEqual(none.events().filter((e) => e.event === "codex_catalog").map((e) => e.reason), ["static"]);
  });

// ---- FU-B 3: Codex's sandbox must start ---------------------------------------------------------------------------

const BWRAP = "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted";

test("probeSandbox: a pass, bubblewrap refused a namespace, another failure, no answer, a codex without the command", async () => {
  const run = (res, o = {}) => probeSandbox("codex", { exec: async (b, args) => {
    assert.deepEqual(args, ["sandbox", "--", "true"]);
    return { stdout: "", stderr: "", timedOut: false, ...res };
  }, platform: "linux", ...o });
  assert.deepEqual(await run({ code: 0 }), { ok: true });
  assert.deepEqual(await run({ code: 1, stderr: `${BWRAP}\n` }), { ok: false, detail: "userns_denied", stderr: BWRAP });
  assert.equal((await run({ code: 1, stderr: "bwrap: setting up uid map: Permission denied" })).detail, "userns_denied");
  assert.deepEqual(await run({ code: 1, stderr: "\n  sandbox: something else\n" }),
    { ok: false, detail: null, stderr: "sandbox: something else" });
  assert.deepEqual(await run({ code: null, timedOut: true }), { ok: null, reason: "no_answer" });
  assert.deepEqual(await run({ code: null }), { ok: null, reason: "no_answer" });
  assert.deepEqual(await run({ code: 2, stderr: "error: unrecognized subcommand 'sandbox'\n\nUsage: codex [OPTIONS]" }),
    { ok: null, reason: "unsupported" });
  assert.equal((await run({ code: 2, stderr: BWRAP })).ok, false, "exit 2 without a usage error is a failure");
  assert.deepEqual(await probeSandbox("codex", { exec: async () => { throw new Error("never run"); }, platform: "win32" }),
    { ok: null, reason: "unsupported" });
  assert.equal(runSandbox(batchRun({ autonomy: "full" })), "danger-full-access");
  // Triage and cleanup: their autonomy's sandbox, plan mode or not; a batch in plan mode reads only.
  assert.equal(runSandbox(batchRun({ autonomy: "full" }, { kind: "triage" })), "danger-full-access");
  assert.equal(runSandbox(batchRun({ autonomy: "full", plan_mode: true }, { kind: "cleanup" })), "danger-full-access");
  assert.equal(runSandbox(batchRun({ autonomy: "edits" }, { kind: "triage" })), "workspace-write");
  assert.equal(runSandbox(batchRun({ autonomy: "full", plan_mode: true })), "read-only");
});

/**
 * A fake `codex` for the sandbox path: `--version`, `mcp list --json`, `features list`, and `sandbox -- true`, which
 * fails like bubblewrap under Ubuntu's userns restriction while `<dir>/sandbox-broken` exists. Each `sandbox` call is
 * counted in `<dir>/sandbox-calls`; an `exec` (a spawned agent) is recorded in `<dir>/exec-started`.
 */
function makeSandboxCodex(dir) {
  const bin = path.join(dir, "codex");
  const body = `#!${process.execPath}
const fs = process.getBuiltinModule("node:fs");
const path = process.getBuiltinModule("node:path");
const dir = ${JSON.stringify(dir)};
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("codex-cli 0.174.0"); process.exit(0); }
if (a[0] === "mcp") { console.log(${JSON.stringify(MCP_JSON)}); process.exit(0); }
if (a[0] === "features") { console.log(${JSON.stringify(FEATURES)}); process.exit(0); }
if (a[0] === "sandbox") {
  fs.appendFileSync(path.join(dir, "sandbox-calls"), "x");
  if (fs.existsSync(path.join(dir, "sandbox-broken"))) { console.error(${JSON.stringify(BWRAP)}); process.exit(1); }
  process.exit(0);
}
if (a[0] === "exec") { fs.writeFileSync(path.join(dir, "exec-started"), "1"); process.exit(0); }
process.exit(9);
`;
  fs.writeFileSync(bin, body, { mode: 0o755 }); // getBuiltinModule: runs as CommonJS or ESM alike
  return bin;
}

test("codex start: a sandbox that can't start fails the run sandbox_unavailable without `codex exec`; a pass is cached, a failure probed again (fake codex)",
  { skip: !posix }, async (t) => {
    const s = setup(t);
    const bin = makeSandboxCodex(s.dir);
    const broken = path.join(s.dir, "sandbox-broken");
    const calls = () => (fs.existsSync(path.join(s.dir, "sandbox-calls")) ? fs.readFileSync(path.join(s.dir, "sandbox-calls"), "utf8").length : 0);
    fs.writeFileSync(broken, "");
    const sink = logSink();
    const a = createCodexAdapter({ bin, env: { HOME: s.dir, PATH: process.env.PATH }, exec: capture, home: s.home, pollMs: 20,
      threadWaitMs: 200, log: createLogger({ stream: sink.stream }) });
    assert.equal((await a.probe()).available, true);
    const ctx = (n) => ({ checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${ids.run(n)}.out`) });
    for (const autonomy of ["auto", "ask"]) {
      await assert.rejects(a.start(batchRun({ autonomy }), ctx("e1")), { code: "sandbox_unavailable", detail_code: "userns_denied" });
    }
    await assert.rejects(a.start(batchRun({}, { kind: "triage" }), ctx("e2")), { code: "sandbox_unavailable" });
    assert.equal(fs.existsSync(path.join(s.dir, "exec-started")), false, "codex exec never ran");
    assert.equal(calls(), 3, "a failure is probed again on the next run");
    assert.ok(sink.events().some((e) => e.event === "codex_sandbox_failed" && e.detail_code === "userns_denied"));
    assertNoCanary(sink.lines);
    assert.ok(!sink.lines.some((l) => l.includes("RTM_NEWADDR")), "the command's output never reaches the log");

    // `full` runs outside the sandbox: no probe.
    const full = await a.start(batchRun({ autonomy: "full" }), ctx("e3"));
    await collect(a.events(full.handle));
    assert.equal(calls(), 3);

    // Fixed (the AppArmor profile loaded): the next run probes, passes, and later runs don't probe again.
    fs.rmSync(broken);
    fs.rmSync(path.join(s.dir, "exec-started"));
    const ok = await a.start(batchRun(), ctx("e4"));
    await collect(a.events(ok.handle));
    assert.equal(fs.existsSync(path.join(s.dir, "exec-started")), true);
    const again = await a.start(batchRun({ autonomy: "ask" }), ctx("e5"));
    await collect(a.events(again.handle));
    assert.equal(calls(), 4, "a pass is cached for the connector's life");
  });

test("the runner reports a sandbox failure as failed sandbox_unavailable, like the other start errors (FU-B 3)",
  { skip: !posix }, async (t) => {
    const s = setup(t);
    const bin = makeSandboxCodex(s.dir);
    fs.writeFileSync(path.join(s.dir, "sandbox-broken"), "");
    const codex = createCodexAdapter({ bin, env: { HOME: s.dir, PATH: process.env.PATH }, exec: capture, home: s.home, pollMs: 20 });
    const run = claimRun("e6", { target: { adapter: "codex", model: "gpt-6.2-sol", reasoning: "medium", plan_mode: false,
      use_subagents: true, autonomy: "auto" } });
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [codex] });
    await h.runner.start();
    await h.runner.claim();
    await h.runner.idle();
    assert.deepEqual(h.posted.map((p) => [p.type, p.error_code, p.detail_code]),
      [["failed", "sandbox_unavailable", "userns_denied"]]);
    assert.ok(h.sink.events().some((e) => e.event === "run_start_failed" && e.code === "sandbox_unavailable"));
    assert.equal(fs.existsSync(path.join(s.dir, "exec-started")), false);
  });

test("codex start: a cancel during the reads stops the start before the spawn; the thread wait ends on a cancel (FU-B 1)",
  { skip: !posix }, async (t) => {
    const s = setup(t);
    let reached = false;
    const exec = async (b, args, opts) => {
      if (args[0] === "mcp" && opts?.cwd === s.checkout) {
        reached = true;
        await new Promise((r) => opts.signal.addEventListener("abort", r, { once: true }));
        return { code: null, stdout: "", stderr: "" };
      }
      return mcpExec(b, args, opts);
    };
    const spawned = [];
    const a = createCodexAdapter({ bin: s.bin, env: { HOME: s.dir }, exec, home: s.home,
      spawn: (...x) => { spawned.push(x); throw new Error("spawned"); } });
    await a.probe();
    const ac = new AbortController();
    const p = a.start(batchRun(), { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, "x.out"), signal: ac.signal });
    while (!reached) await new Promise((r) => setTimeout(r, 5));
    ac.abort();
    await assert.rejects(p, { code: "cancelled" });
    assert.deepEqual(spawned, []);

    // Spawned already, waiting for `thread.started`: a cancel ends the wait (the runner then stops the agent).
    const env = fakeCliEnv(s.dir, { record: s.record, lines: [], linger_ms: 30_000 }, { HOME: s.dir });
    const b = createCodexAdapter({ bin: s.bin, exec: mcpExec, env, home: s.home, pollMs: 20, threadWaitMs: 20_000, graceMs: 100 });
    await b.probe();
    const ac2 = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac2.abort(), 100);
    const started = await b.start(batchRun(), { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, "y.out"), env,
      signal: ac2.signal });
    assert.ok(Date.now() - t0 < 5_000, "didn't wait out threadWaitMs");
    assert.deepEqual(started.external, {});
    await b.cancel(started.handle);
    await collect(b.events(started.handle));
  });

test("codexNativeBin: the native binary behind the npm shim (nested or hoisted); a native binary is itself", (t) => {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  const mk = (file) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, ""); return file; };
  const triple = "x86_64-unknown-linux-musl";
  const nested = path.join(tmp.dir, "a", "lib", "node_modules", "@openai", "codex");
  const shim = mk(path.join(nested, "bin", "codex.js"));
  const native = mk(path.join(nested, "node_modules", "@openai", "codex-linux-x64", "vendor", triple, "bin", "codex"));
  const link = path.join(tmp.dir, "a", "bin", "codex");
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(path.relative(path.dirname(link), shim), link);
  const o = { platform: "linux", arch: "x64" };
  assert.equal(codexNativeBin(link, o), fs.realpathSync(native));
  const hoisted = path.join(tmp.dir, "b", "node_modules", "@openai");
  const shim2 = mk(path.join(hoisted, "codex", "bin", "codex.js"));
  const native2 = mk(path.join(hoisted, "codex-linux-x64", "vendor", triple, "bin", "codex"));
  assert.equal(codexNativeBin(shim2, o), fs.realpathSync(native2));
  assert.equal(codexNativeBin(native, o), fs.realpathSync(native), "already native");
  assert.equal(codexNativeBin(shim2, { platform: "linux", arch: "arm64" }), null, "no arm64 package here");
  assert.equal(codexNativeBin(path.join(tmp.dir, "missing"), o), null);
});

test("doctor: codex's sandbox check, with the AppArmor fix and the native binary's path when it fails (FU-B 3)", async (t) => {
  const failing = sandboxDoctorLines({ ok: false, detail: "userns_denied", stderr: BWRAP },
    { nativeBin: "/opt/node/lib/node_modules/@openai/codex/vendor/x/bin/codex" });
  assert.equal(failing[0].level, "warn");
  assert.match(failing[0].text, /sandbox can't start a command here .*sandbox_unavailable/);
  const more = failing[0].more.join("\n");
  assert.ok(more.includes(`It said: ${BWRAP}`));
  assert.ok(more.includes('profile codex "/opt/node/lib/node_modules/@openai/codex/vendor/x/bin/codex" flags=(unconfined) {'));
  assert.ok(more.includes("/etc/apparmor.d/codex"));
  assert.ok(more.includes("sudo apparmor_parser -r /etc/apparmor.d/codex"));
  assert.deepEqual(apparmorProfile("/x/codex"), ["abi <abi/4.0>,", "include <tunables/global>", "",
    'profile codex "/x/codex" flags=(unconfined) {', "  userns,", "  include if exists <local/codex>", "}"]);
  assert.match(sandboxDoctorLines({ ok: false, detail: null, stderr: "" })[0].more.join(" "), /Troubleshooting/);
  assert.match(sandboxDoctorLines({ ok: false, detail: null }, { restricted: true })[0].more.join(" "), /apparmor_parser/);
  assert.equal(sandboxDoctorLines({ ok: true })[0].level, "ok");
  assert.equal(sandboxDoctorLines({ ok: null, reason: "unsupported" })[0].level, "info");

  // In `tangence doctor`, after the codex line.
  const tmp = tempDir();
  t.after(tmp.cleanup);
  const home = path.join(tmp.dir, "home");
  saveConnector(home, { ...defaultConnector({ label: "Linux" }), adapters: { t3_code: false, claude_code: false, codex: true } });
  const exec = async (b, args) => (args[0] === "sandbox" ? { code: 1, stdout: "", stderr: BWRAP }
    : mcpExec(b, args));
  const registry = createRegistry([createCodexAdapter({ bin: "codex-bin", exec, env: {} })]);
  const lines = [];
  await runDoctor({ home, api: null, registry, out: (l) => lines.push(l), nodeVersion: "24.1.0",
    service: async () => ({ state: "not_installed" }) });
  const text = lines.join("\n");
  assert.match(text, /ok {4}codex 0\.174\.0\n {2}warn {2}codex: its sandbox can't start a command here/);
  assert.ok(text.includes("sudo apparmor_parser -r /etc/apparmor.d/codex"));
  const off = createRegistry([createCodexAdapter({ bin: "codex-bin", env: {}, exec: async (b, args) => {
    assert.notEqual(args[0], "sandbox", "an adapter that is off isn't probed");
    return mcpExec(b, args);
  } })]);
  saveConnector(home, { ...defaultConnector({ label: "Linux" }), adapters: { t3_code: false, claude_code: false, codex: false } });
  await runDoctor({ home, api: null, registry: off, out: () => {}, nodeVersion: "24.1.0", service: async () => ({ state: "not_installed" }) });
});

test("codex checkInId: only a continue run's thread is known before the start (FU-B 6)", () => {
  const a = createCodexAdapter({ bin: "c", env: {} });
  assert.equal(a.checkInId(batchRun()), null, "a new thread's id comes after the prompt");
  assert.deepEqual(a.checkInId(batchRun({}, { kind: "continue", resume: { thread_id: THREAD } })), { client: "codex", id: THREAD });
  assert.equal(a.checkInId(batchRun({}, { kind: "continue" })), null);
});

test("codex triage: -C and the agent's cwd are the owner's checkout; servers read from there", { skip: !posix },
  async (t) => {
    const s = setup(t);
    const env = fakeCliEnv(s.dir, { record: s.record, lines: lines("success") }, { HOME: s.dir });
    const listed = [];
    const exec = async (b, args, opts) => {
      if (args[0] === "mcp") listed.push(opts?.cwd);
      return mcpExec(b, args, opts);
    };
    const a = createCodexAdapter({ bin: s.bin, exec, env, home: s.home, pollMs: 20 });
    await a.probe();
    listed.length = 0;
    const run = batchRun({ autonomy: "full" }, { id: ids.run("c9"), kind: "triage", batch_id: null });
    const started = await a.start(run, { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${run.id}.out`),
      env });
    await collect(a.events(started.handle));
    const rec = JSON.parse(fs.readFileSync(s.record, "utf8"));
    assert.equal(fs.realpathSync(rec.cwd), fs.realpathSync(s.checkout));
    assert.equal(rec.argv[rec.argv.indexOf("-C") + 1], s.checkout);
    assert.equal(rec.argv[rec.argv.indexOf("-s") + 1], "danger-full-access");
    assert.deepEqual(listed, [s.checkout]);
  });

test("codex cleanup: starts like triage, in the owner's checkout, at its autonomy's sandbox, never asks or plans",
  { skip: !posix }, async (t) => {
    const s = setup(t);
    const env = fakeCliEnv(s.dir, { record: s.record, lines: lines("success") }, { HOME: s.dir });
    const a = createCodexAdapter({ bin: s.bin, exec: mcpExec, env, home: s.home, pollMs: 20 });
    await a.probe();
    const run = batchRun({ autonomy: "full", use_subagents: true, plan_mode: true }, { id: ids.run("c1"),
      kind: "cleanup", batch_id: null, task_ids: [], limits: { max_deep_checks: 5, max_turns: 50, wall_minutes: 30 } });
    assert.equal(codexRunMode(run), "triage");
    assert.equal(runSandbox(run), "danger-full-access", "full: the network for git fetch and gh");
    const started = await a.start(run, { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${run.id}.out`),
      env });
    await collect(a.events(started.handle));
    const rec = JSON.parse(fs.readFileSync(s.record, "utf8"));
    assert.equal(fs.realpathSync(rec.cwd), fs.realpathSync(s.checkout), "the owner's checkout");
    assert.equal(rec.argv[rec.argv.indexOf("-C") + 1], s.checkout);
    assert.equal(rec.argv[rec.argv.indexOf("-s") + 1], "danger-full-access");
    assert.ok(rec.argv.includes('approval_policy="never"'));
    assert.ok(!rec.argv.includes("resume"));
    assert.ok(rec.argv.includes("agents.enabled=false"), "never subagents, whatever use_subagents says");
    assert.equal(started.handle.planMode, false, "never plan mode");
  });
