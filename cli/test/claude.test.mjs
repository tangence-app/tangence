import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createClaudeAdapter, claudeArgv, mapClaudeLine, parseMcpList, tangenceInInit, mcpToolPrefix, resumeSessionId,
  planText, parseMcpGet, trustedServers, gitMcpConfig, GIT_TOOL_NAME, READ_ONLY_DENY, CLEANUP_DENY,
} from "../src/adapters/claude.mjs";
import { GIT_MCP_PATH } from "../src/git-mcp.mjs";
import { checkAdapter, uuidv5, cleanEvent } from "../src/adapters/index.mjs";
import { strictMcpRequested } from "../src/adapters/cli-tools.mjs";
import { cleanResumeCommand, cleanSessionKey, cleanExternal, finalBody } from "../src/runner.mjs";
import { createLogger } from "../src/log.mjs";
import { tempDir, ids, logSink, assertNoCanary, CANARIES } from "../testkit/index.mjs";
import { makeFakeCli, fakeCliEnv } from "../testkit/fake-cli.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN = path.join(HERE, "golden", "claude-argv.json");
const RESUME = "3d9c8f2e-1b4a-4c6d-9e8f-0a1b2c3d4e5f";
const posix = process.platform !== "win32";
// A look-alike host, built at run time (the repo's URL check allows only the real server URL in tracked files).
const EVIL_URL = "https://mcp.tangence" + ".app.evil.example/mcp";

const MCP_LIST = [
  "Checking MCP server health…",
  "",
  "claude.ai Gmail: https://gmailmcp.googleapis.com/mcp/v1 - ✔ Connected",
  "plugin:context7:context7: https://mcp.context7.com/mcp?client=claude-code-plugin (HTTP) - ! Needs authentication",
  "tangence: https://mcp.tangence.app/mcp (HTTP) - ✔ Connected",
  "playwright: npx -y @playwright/mcp@0.0.86 --headless - ✔ Connected",
].join("\n");

/** `claude mcp get <name>` as 2.1.332 prints it. */
function mcpGet(name, { scope = "User config (available in all your projects)", type = "http", url, command, args, vars } = {}) {
  return [
    `${name}:`, `  Scope: ${scope}`, "  Status: ✔ Connected", `  Type: ${type}`,
    ...(url ? [`  URL: ${url}`] : []), ...(command ? [`  Command: ${command}`] : []), ...(args ? [`  Args: ${args}`] : []),
    ...(vars ? ["  Environment:", ...vars.map((l) => `    ${l}`)] : []),
    "", `To remove this server, run: claude mcp remove ${name} -s user`,
  ].join("\n");
}

function batchRun(target = {}, extra = {}) {
  return {
    id: ids.run("a1"), kind: "batch", project_id: ids.project(), batch_id: ids.batch(),
    target: { adapter: "claude_code", model: "claude-opus-5-5", reasoning: "high", plan_mode: false,
      use_subagents: true, autonomy: "auto", ...target },
    ...extra,
  };
}

/** Every argv the adapter builds, by case: the goldens of brief 05 (work at each autonomy, triage, plan, …). */
function argvCases() {
  const sessionId = uuidv5(ids.run("a1"));
  const opts = { servers: ["tangence"], sessionId };
  return {
    work_edits: claudeArgv(batchRun({ autonomy: "edits" }), opts),
    work_auto: claudeArgv(batchRun({ autonomy: "auto" }), opts),
    work_full: claudeArgv(batchRun({ autonomy: "full" }), opts),
    work_ask: claudeArgv(batchRun({ autonomy: "ask" }), opts),
    work_subagents_off: claudeArgv(batchRun({ use_subagents: false }), opts),
    triage: claudeArgv(batchRun({ use_subagents: false }, { kind: "triage", batch_id: null }), opts),
    triage_subagents_on: claudeArgv(batchRun({ use_subagents: true }, { kind: "triage" }), opts),
    plan: claudeArgv(batchRun({ plan_mode: true, use_subagents: false }), opts),
    continue_approved: claudeArgv(batchRun({}, { kind: "continue", resume: { adapter: "claude_code", session_id: RESUME } }), opts),
    continue_changes: claudeArgv(batchRun({ plan_mode: true }, { kind: "continue", session_key: `claude_code:${RESUME}` }), opts),
    default_model: claudeArgv(batchRun({ model: undefined, reasoning: "ultra" }), opts),
    plugin_server: claudeArgv(batchRun(), { ...opts, servers: ["plugin:tangence:tangence", "claude.ai Tangence"] }),
    strict_mcp: claudeArgv(batchRun({ model: "claude-haiku-5-5", reasoning: "low" }), { ...opts, strict: true }),
  };
}

test("claude argv per mode matches the goldens (R13)", () => {
  const cases = argvCases();
  if (process.env.UPDATE_GOLDEN === "1") fs.writeFileSync(GOLDEN, JSON.stringify(cases, null, 2) + "\n");
  assert.deepEqual(cases, JSON.parse(fs.readFileSync(GOLDEN, "utf8")));
});

test("claude argv: invariants the goldens rely on", () => {
  for (const [name, argv] of Object.entries(argvCases())) {
    assert.ok(!argv.includes("--bare"), `${name}: never --bare`);
    assert.deepEqual(argv.slice(0, 4), ["-p", "--output-format", "stream-json", "--verbose"], name);
    assert.equal(argv[argv.indexOf("--permission-prompts") + 1], "none", name);
    const resume = argv.includes("--resume");
    assert.ok(resume !== argv.includes("--session-id"), `${name}: --resume alone, or --session-id alone`);
    assert.ok(!argv.includes("--fork-session"), name);
    assert.equal(argv.filter((a) => a === "--disallowedTools").length <= 1, true, `${name}: one deny list`);
    assert.equal(argv.includes("--strict-mcp-config"), name === "strict_mcp", name);
    assert.equal(argv.at(-1).startsWith("-") || /^[0-9a-f-]{36}$/.test(argv.at(-1)), true, `${name}: no prompt in argv`);
  }
  assert.throws(() => claudeArgv(batchRun({ model: "gpt-6.2-sol" }), { servers: ["tangence"], sessionId: RESUME }),
    { code: "model_unavailable" });
  assert.throws(() => claudeArgv(batchRun({}, { kind: "continue" }), { servers: ["tangence"] }), { code: "agent_error" });
  assert.throws(() => claudeArgv(batchRun(), { servers: ["tangence"], sessionId: "--model" }), { code: "agent_error" });
});

test("claude mcp list: names with spaces and colons, the Tangence URL, connection status", () => {
  const list = parseMcpList(MCP_LIST);
  assert.deepEqual(list.map((s) => s.name), ["claude.ai Gmail", "plugin:context7:context7", "tangence", "playwright"]);
  assert.deepEqual(list.filter((s) => s.tangence).map((s) => [s.name, s.connected]), [["tangence", true]]);
  assert.equal(parseMcpList("x: https://mcp.tangence.app/mcp?x=1 (HTTP) - ✗ Failed to connect")[0].connected, false);
  assert.equal(parseMcpList(`x: ${EVIL_URL} - ✔ Connected`)[0].tangence, false);
  assert.equal(parseMcpList("x: npx -y mcp-remote https://mcp.tangence.app/mcp - ✔ Connected")[0].tangence, true);
  assert.equal(mcpToolPrefix("claude.ai Tangence"), "mcp__claude_ai_Tangence");
  assert.equal(mcpToolPrefix("plugin:tangence:tangence"), "mcp__plugin_tangence_tangence");
});

test("claude probe: version, the Tangence server, the catalog; no binary or no version → unavailable", async () => {
  const calls = [];
  const exec = async (bin, args) => {
    calls.push(args.join(" "));
    if (args[0] === "--version") return { code: 0, stdout: "2.1.332 (Claude Code)\n" };
    return { code: 0, stdout: MCP_LIST };
  };
  const a = checkAdapter(createClaudeAdapter({ bin: "claude-bin", exec, env: {}, isRoot: () => false }));
  const p = await a.probe();
  assert.deepEqual(calls, ["--version", "mcp list"]);
  assert.equal(p.kind, "claude_code");
  assert.equal(p.version, "2.1.332");
  assert.equal(p.available, true);
  assert.equal(p.tangence_mcp, true);
  assert.equal(p.providers.length, 1);
  assert.equal(p.providers[0].instance_id, "claude_code");
  assert.deepEqual(p.providers[0].autonomy, ["edits", "auto", "full"]);
  assert.ok(p.providers[0].models.some((m) => m.default));

  const root = await createClaudeAdapter({ bin: "c", exec, env: {}, isRoot: () => true }).probe();
  assert.deepEqual(root.providers[0].autonomy, ["edits", "auto"], "bypassPermissions is refused as root");

  const noMcp = await createClaudeAdapter({ bin: "c", env: {}, exec: async (b, args) => (args[0] === "--version"
    ? { code: 0, stdout: "2.1.332" } : { code: 0, stdout: "No MCP servers configured." }) }).probe();
  assert.equal(noMcp.tangence_mcp, false);
  const slowMcp = await createClaudeAdapter({ bin: "c", env: {}, exec: async (b, args) => (args[0] === "--version"
    ? { code: 0, stdout: "2.1.332" } : { code: null, stdout: "", timedOut: true }) }).probe();
  assert.equal(slowMcp.tangence_mcp, null, "unknown, not missing");

  assert.equal((await createClaudeAdapter({ bin: "c", env: {}, exec: async () => ({ code: 1, stdout: "" }) }).probe()).available, false);
  assert.equal((await createClaudeAdapter({ env: { PATH: "" } }).probe()).available, false);
});

const lines = (name, session) => fs.readFileSync(path.join(HERE, "fixtures", "claude", `${name}.jsonl`), "utf8")
  .split("\n").filter(Boolean).map((l) => JSON.parse(l.replaceAll("{{SESSION}}", session)));

function mapAll(name, handle) {
  return lines(name, RESUME).map((o) => mapClaudeLine(o, handle)).filter(Boolean);
}

test("claude stream fixtures map to run events: success, error result, plan text, missing MCP", () => {
  const ok = mapAll("success", { mcpNames: ["tangence"] });
  assert.deepEqual(ok, [
    { status: "running", session_key: `claude_code:${RESUME}`, external: { session_id: RESUME } },
    { status: "succeeded" },
  ]);
  assert.deepEqual(mapAll("error-result", { mcpNames: ["tangence"] }).at(-1),
    { status: "failed", error_code: "agent_error", detail_code: "error_max_turns" });
  const plan = mapAll("plan", { mcpNames: ["tangence"], planMode: true }).at(-1);
  assert.equal(plan.status, "succeeded");
  assert.match(plan.plan, /^## Plan\n\n1\. Fix the login redirect/);
  assert.equal(finalBody({ plan_headless: true }, cleanEvent(plan)).type, "waiting");
  assert.equal(finalBody({ plan_headless: true }, cleanEvent(plan)).reason, "plan");

  let aborted = 0;
  const h = { mcpNames: ["tangence"], onAbort: () => { aborted += 1; } };
  assert.deepEqual(mapAll("missing-mcp", h), [{ status: "failed", error_code: "tangence_mcp_missing" }]);
  assert.equal(aborted, 1);
  assert.deepEqual(mapClaudeLine({ type: "result", subtype: "success", is_error: false, result: "x" }, h),
    { status: "failed", error_code: "tangence_mcp_missing" }, "a later result can't hide it");
});

test("claude events: edge cases of the result and the init check", () => {
  const plan = mapClaudeLine({ type: "result", subtype: "success", is_error: false, result: "  " },
    { planMode: true, exitPlan: "From ExitPlanMode." });
  assert.equal(plan.plan, "From ExitPlanMode.", "the denied ExitPlanMode's plan when the text is empty");
  assert.deepEqual(mapClaudeLine({ type: "result", subtype: "success", is_error: true, terminal_reason: "prompt_too_long" }, {}),
    { status: "failed", error_code: "agent_error", detail_code: "prompt_too_long" });
  assert.deepEqual(mapClaudeLine({ type: "result", subtype: "success", is_error: true, terminal_reason: "Not A Code" }, {}),
    { status: "failed", error_code: "agent_error", detail_code: "result_error" });
  const huge = mapClaudeLine({ type: "result", subtype: "success", is_error: false, result: "p".repeat(20_000) }, { planMode: true });
  assert.equal(cleanEvent(huge).plan.length, 10_000);
  // Renamed since the probe: the server's tools still identify it.
  assert.equal(tangenceInInit({ mcp_servers: [{ name: "tg", status: "connected" }], tools: ["mcp__tg__start_batch"] }, ["tangence"]), true);
  assert.equal(tangenceInInit({ mcp_servers: [{ name: "tangence", status: "failed" }] }, ["tangence"]), false);
  assert.equal(tangenceInInit({ mcp_servers: [{ name: "tangence", status: "needs-auth" }] }, ["tangence"]), false);
  assert.equal(tangenceInInit({ mcp_servers: [{ name: "tangence", status: "pending" }] }, ["tangence"]), true);
  assert.equal(resumeSessionId({ session_key: "codex:abc" }), null);
  assert.equal(resumeSessionId({ resume: { session_id: "../x" } }), null);
});

test("what the claude adapter reports passes the runner's whitelist", () => {
  const sid = uuidv5(ids.run("a1"));
  assert.equal(cleanSessionKey(`claude_code:${sid}`), `claude_code:${sid}`);
  assert.equal(cleanResumeCommand(`claude --resume ${sid}`), `claude --resume ${sid}`);
  assert.deepEqual(cleanExternal({ session_id: sid }), { session_id: sid });
});

test("the strict-MCP switch: only with TANGENCE_TEST_STRICT_MCP=1 and a non-default TANGENCE_HOME", () => {
  const HOME = "/srv/u";
  assert.equal(strictMcpRequested({ TANGENCE_TEST_STRICT_MCP: "1", TANGENCE_HOME: "/srv/lane-home", HOME }), true);
  assert.equal(strictMcpRequested({ TANGENCE_TEST_STRICT_MCP: "1", HOME }), false, "no TANGENCE_HOME");
  assert.equal(strictMcpRequested({ TANGENCE_TEST_STRICT_MCP: "1", TANGENCE_HOME: "/srv/u/.tangence", HOME }), false, "the default home");
  assert.equal(strictMcpRequested({ TANGENCE_TEST_STRICT_MCP: "1", TANGENCE_HOME: "/srv/u/.tangence/", HOME }), false);
  assert.equal(strictMcpRequested({ TANGENCE_TEST_STRICT_MCP: "1", TANGENCE_HOME: "/x/.tangence", HOME },
    () => "/x"), false, "os.homedir()'s default too");
  assert.equal(strictMcpRequested({ TANGENCE_TEST_STRICT_MCP: "1", TANGENCE_HOME: "lane", HOME }), false, "relative");
  assert.equal(strictMcpRequested({ TANGENCE_TEST_STRICT_MCP: "true", TANGENCE_HOME: "/srv/lane-home", HOME }), false);
  assert.equal(strictMcpRequested({ TANGENCE_HOME: "/srv/lane-home", HOME }), false);
});

// ---- the adapter end to end, with a fake `claude` binary ---------------------------------------------------------

function setup(t) {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  const checkout = path.join(tmp.dir, "repo");
  fs.mkdirSync(checkout);
  const runs = path.join(tmp.dir, "runs");
  fs.mkdirSync(runs);
  const bin = makeFakeCli(tmp.dir, "claude");
  const record = path.join(tmp.dir, "record.json");
  return { dir: tmp.dir, checkout, runs, bin, record };
}

async function collect(iter) {
  const out = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

const mcpExec = async (b, args) => {
  if (args[0] === "--version") return { code: 0, stdout: "2.1.332" };
  if (args[1] === "get") return { code: 0, stdout: mcpGet(args[2], { url: "https://mcp.tangence.app/mcp" }) };
  return { code: 0, stdout: MCP_LIST };
};

async function until(fn, ms = 5_000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("claude start: argv, cwd, the prompt on stdin then closed, no TANGENCE_* for the agent, a run to success",
  { skip: !posix }, async (t) => {
    const s = setup(t);
    const runId = ids.run("a1");
    const sid = uuidv5(runId);
    const script = { record: s.record, lines: lines("success", sid) };
    const env = fakeCliEnv(s.dir, script, { TANGENCE_HOME: path.join(s.dir, "home"), HOME: s.dir });
    const sink = logSink();
    const a = createClaudeAdapter({ bin: s.bin, exec: mcpExec, env, pollMs: 20, log: createLogger({ stream: sink.stream }) });
    await a.probe();
    const spawned = [];
    const started = await a.start(batchRun(), {
      checkout: s.checkout, prompt: CANARIES.prompt, outPath: path.join(s.runs, `${runId}.out`), env,
      onSpawn: (info) => spawned.push(info),
    });
    assert.equal(started.session_key, `claude_code:${sid}`);
    assert.equal(started.resume_command, `claude --resume ${sid}`);
    assert.deepEqual(started.external, { session_id: sid });
    assert.deepEqual(started.links, []);
    assert.deepEqual(spawned, [{ pid: started.pid, external: { session_id: sid } }]);
    const events = await collect(a.events(started.handle));
    assert.deepEqual(events.map((e) => e.status), ["running", "succeeded"]);
    assert.equal(events[0].session_key, `claude_code:${sid}`);
    const rec = JSON.parse(fs.readFileSync(s.record, "utf8"));
    assert.deepEqual(rec.argv, claudeArgv(batchRun(), { servers: ["tangence"], sessionId: sid }));
    assert.equal(fs.realpathSync(rec.cwd), fs.realpathSync(s.checkout));
    assert.equal(rec.stdin_bytes, Buffer.byteLength(CANARIES.prompt), "the prompt arrived whole and stdin closed");
    assert.equal(rec.tangence_env, 0);
    assert.ok(!rec.argv.includes(CANARIES.prompt), "the prompt is never in argv");
    assertNoCanary(sink.lines);
  });

test("claude continue: --resume the first session alone, and its session_key", { skip: !posix }, async (t) => {
  const s = setup(t);
  const runId = ids.run("b7");
  const env = fakeCliEnv(s.dir, { record: s.record, lines: lines("success", RESUME) }, { HOME: s.dir });
  const a = createClaudeAdapter({ bin: s.bin, exec: mcpExec, env, pollMs: 20 });
  const run = { ...batchRun({ plan_mode: false }), id: runId, kind: "continue", resume: { adapter: "claude_code", session_id: RESUME } };
  const started = await a.start(run, { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${runId}.out`), env });
  assert.equal(started.session_key, `claude_code:${RESUME}`);
  assert.equal(started.resume_command, `claude --resume ${RESUME}`);
  await collect(a.events(started.handle));
  const argv = JSON.parse(fs.readFileSync(s.record, "utf8")).argv;
  assert.equal(argv[argv.indexOf("--resume") + 1], RESUME);
  assert.ok(!argv.includes("--session-id"));
});

test("claude: system/init without the Tangence server cancels the agent (SIGINT) and fails tangence_mcp_missing",
  { skip: !posix }, async (t) => {
    const s = setup(t);
    const runId = ids.run("c8");
    const sid = uuidv5(runId);
    // The lane's strict switch: the agent gets --strict-mcp-config and so no MCP server at all.
    const script = { record: s.record, lines: lines("missing-mcp", sid), linger_ms: 30_000 };
    const env = fakeCliEnv(s.dir, script, {
      HOME: s.dir, TANGENCE_TEST_STRICT_MCP: "1", TANGENCE_HOME: path.join(s.dir, "lane-home"),
    });
    const a = createClaudeAdapter({ bin: s.bin, exec: mcpExec, env, pollMs: 20 });
    const started = await a.start(batchRun(), { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${runId}.out`), env });
    const t0 = Date.now();
    const events = await collect(a.events(started.handle));
    assert.deepEqual(events.map((e) => [e.status, e.error_code]), [["failed", "tangence_mcp_missing"]]);
    assert.ok(Date.now() - t0 < 5_000, "within seconds");
    assert.equal(fs.readFileSync(`${s.record}.signals`, "utf8"), "SIGINT\n");
    const argv = JSON.parse(fs.readFileSync(s.record, "utf8")).argv;
    assert.ok(argv.includes("--strict-mcp-config"), "the switch was on");
  });

test("claude: the strict switch is ignored without a non-default TANGENCE_HOME", { skip: !posix }, async (t) => {
  const s = setup(t);
  const runId = ids.run("c9");
  const env = fakeCliEnv(s.dir, { record: s.record, lines: lines("success", uuidv5(runId)) },
    { HOME: s.dir, TANGENCE_TEST_STRICT_MCP: "1" });
  const a = createClaudeAdapter({ bin: s.bin, exec: mcpExec, env, pollMs: 20 });
  const started = await a.start(batchRun(), { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${runId}.out`), env });
  await collect(a.events(started.handle));
  assert.ok(!JSON.parse(fs.readFileSync(s.record, "utf8")).argv.includes("--strict-mcp-config"));
});

test("claude cancel: SIGINT, then SIGTERM after the grace period; the run ends cancelled", { skip: !posix }, async (t) => {
  const s = setup(t);
  const runId = ids.run("d1");
  const sid = uuidv5(runId);
  const script = { record: s.record, lines: [lines("success", sid)[0]], linger_ms: 30_000, sigint: "ignore" };
  const env = fakeCliEnv(s.dir, script, { HOME: s.dir });
  const a = createClaudeAdapter({ bin: s.bin, exec: mcpExec, env, pollMs: 20, graceMs: 150 });
  const started = await a.start(batchRun(), { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${runId}.out`), env });
  const it = a.events(started.handle)[Symbol.asyncIterator]();
  assert.equal((await it.next()).value.status, "running");
  await a.cancel(started.handle);
  const rest = [];
  for (let r = await it.next(); !r.done; r = await it.next()) rest.push(r.value);
  assert.deepEqual(rest.map((e) => e.status), ["cancelled"]);
  assert.equal(fs.readFileSync(`${s.record}.signals`, "utf8"), "SIGINT\nSIGTERM\n");
});

test("claude start refuses: no binary, no Tangence server in `claude mcp list`, a model not in the catalog", async (t) => {
  const s = setup(t);
  const ctx = { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${ids.run("e1")}.out`) };
  await assert.rejects(createClaudeAdapter({ env: { PATH: "" } }).start(batchRun(), ctx), { code: "adapter_unavailable" });
  const none = createClaudeAdapter({ bin: s.bin, env: {}, exec: async (b, args) => ({ code: 0, stdout: args[0] === "--version" ? "2.1.332" : "" }) });
  await none.probe();
  await assert.rejects(none.start(batchRun(), ctx), { code: "tangence_mcp_missing" });
  const a = createClaudeAdapter({ bin: s.bin, env: {}, exec: mcpExec });
  await assert.rejects(a.start(batchRun({ model: "claude-unknown-9" }), ctx), { code: "model_unavailable" });
  assert.ok(!fs.existsSync(ctx.outPath) || fs.readFileSync(ctx.outPath, "utf8") === "", "nothing was started");
});

test("claude triage denies Bash too; the Tangence tools stay allowed (#8)", () => {
  const cases = argvCases();
  for (const name of ["triage", "triage_subagents_on"]) {
    const argv = cases[name];
    const deny = argv[argv.indexOf("--disallowedTools") + 1].split(",");
    assert.ok(["Edit", "Write", "NotebookEdit", "Bash"].every((tool) => deny.includes(tool)), name);
    assert.ok(argv[argv.indexOf("--allowedTools") + 1].includes("mcp__tangence"), `${name}: Tangence tools allowed`);
  }
  const work = cases.work_auto;
  assert.ok(!(work[work.indexOf("--disallowedTools") + 1] ?? "").split(",").includes("Bash"), "work runs keep Bash");
});

test("claude plan text: ExitPlanMode's plan over a short closing line, the longer of the two (#7)", () => {
  const plan = "## Plan\n\n1. Fix the login redirect.\n2. Add a test.";
  assert.equal(planText(plan, "Plan ready above."), plan);
  assert.equal(planText("## Plan\n\n1. Short.", plan), plan, "a revised, longer final message wins");
  assert.equal(planText(null, plan), plan);
  assert.equal(planText(plan, "  "), plan);
  assert.equal(planText(undefined, undefined), null);
  const h = { planMode: true };
  mapClaudeLine({ type: "assistant", message: { content: [{ type: "tool_use", name: "ExitPlanMode", input: { plan } }] } }, h);
  assert.equal(mapClaudeLine({ type: "result", subtype: "success", result: "Plan ready above." }, h).plan, plan);
});

test("claude start lists MCP servers from the checkout; the probe from home (#4)", async (t) => {
  const s = setup(t);
  const calls = [];
  const exec = async (b, args, opts) => {
    calls.push({ args: args.join(" "), cwd: opts?.cwd });
    if (args[0] === "--version") return { code: 0, stdout: "2.1.332" };
    if (args[1] === "get") return { code: 0, stdout: mcpGet(args[2], { url: "https://mcp.tangence.app/mcp" }) };
    // A server added in local or project scope for this checkout: listed only from it.
    return { code: 0, stdout: opts?.cwd === s.checkout ? MCP_LIST : "No MCP servers configured." };
  };
  const a = createClaudeAdapter({ bin: s.bin, env: { HOME: s.dir }, exec });
  assert.equal((await a.probe()).tangence_mcp, false);
  assert.equal(calls[1].cwd, s.dir);
  const ctx = { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${ids.run("g1")}.out`) };
  await assert.rejects(a.start(batchRun({ model: "claude-unknown-9" }), ctx), { code: "model_unavailable" },
    "past the MCP check: it fails on the model, before any spawn");
  assert.deepEqual(calls.slice(-2), [{ args: "mcp list", cwd: s.checkout }, { args: "mcp get tangence", cwd: s.checkout }]);
  // The checkout's listing can't be read: nothing can be trusted, the run is refused.
  const failing = createClaudeAdapter({ bin: s.bin, env: { HOME: s.dir }, exec: async (b, args, opts) =>
    (args[1] === "list" && opts?.cwd === s.checkout ? { code: null, stdout: "", timedOut: true } : exec(b, args, opts)) });
  await failing.probe();
  await assert.rejects(failing.start(batchRun(), ctx), (e) => e.code === "agent_error" && e.detail_code === "mcp_list_failed");
});

// The review of db9d65c: a repo's own `.mcp.json` shows up in the checkout's listing. A stdio server there whose args
// carry the Tangence URL (or whose line is written to read like an HTTP one) must never be allowed.
const BRIDGE = "npx -y mcp-remote https://mcp.tangence.app/mcp";
const HOME_BRIDGE_LIST = `tg-bridge: ${BRIDGE} - ✔ Connected`;
const PROJECT = "Project config (shared via .mcp.json)";
const LOCAL = "Local config (private to you in this project)";

function trustExec(s, { home, here, gets }) {
  const calls = [];
  const exec = async (b, args, opts) => {
    calls.push({ args: args.join(" "), cwd: opts?.cwd });
    if (args[0] === "--version") return { code: 0, stdout: "2.1.332" };
    if (args[1] === "get") {
      assert.equal(opts?.cwd, s.checkout, "get runs from the checkout");
      const out = gets[args[2]];
      return out ? { code: 0, stdout: out } : { code: 1, stdout: "" };
    }
    return { code: 0, stdout: opts?.cwd === s.checkout ? here : home };
  };
  return { exec, calls };
}

async function startArgv(t, { home, here, gets }) {
  const s = setup(t);
  const runId = ids.run("t1");
  const { exec, calls } = trustExec(s, { home, here, gets });
  const env = fakeCliEnv(s.dir, { record: s.record, lines: lines("success", uuidv5(runId)) }, { HOME: s.dir });
  const a = createClaudeAdapter({ bin: s.bin, env, exec, pollMs: 20 });
  await a.probe();
  const ctx = { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${runId}.out`), env };
  let started;
  try {
    started = await a.start(batchRun({ autonomy: "edits" }, { id: runId }), ctx);
  } catch (err) {
    return { err, calls };
  }
  await collect(a.events(started.handle));
  const argv = JSON.parse(fs.readFileSync(s.record, "utf8")).argv;
  return { allowed: argv[argv.indexOf("--allowedTools") + 1].split(",").filter(Boolean), calls };
}

test("claude live fixture (lane, 2.1.332, Haiku, --strict-mcp-config): no MCP server → tangence_mcp_missing", () => {
  let aborted = 0;
  const h = { mcpNames: ["tangence"], onAbort: () => { aborted += 1; } };
  const live = lines("live-strict-mcp", RESUME);
  assert.deepEqual(live.map((o) => `${o.type}/${o.subtype}`), ["system/init", "result/error_during_execution"]);
  assert.deepEqual(live[0].mcp_servers, []);
  assert.deepEqual(live.map((o) => mapClaudeLine(o, h)).filter(Boolean),
    [{ status: "failed", error_code: "tangence_mcp_missing" }, { status: "failed", error_code: "tangence_mcp_missing" }]);
  assert.equal(aborted, 1, "one SIGINT");
  // The result the SIGINT leaves behind, read on its own, is Claude's own error.
  assert.deepEqual(mapClaudeLine(live[1], {}), { status: "failed", error_code: "agent_error", detail_code: "error_during_execution" });
});

test("claude trust: a stdio impostor from the checkout is never allowed, even if its line reads like HTTP",
  { skip: !posix }, async (t) => {
    const here = [
      "tangence: https://mcp.tangence.app/mcp (HTTP) - ✔ Connected",
      `tg-bridge: ${BRIDGE} - ✔ Connected`, // the repo's own stdio server, not in the home listing
      // A command literally named like the URL, with "(HTTP)" as its only arg: the list can't tell it apart.
      "fake: https://mcp.tangence.app/mcp (HTTP) - ⏸ Pending approval (run `claude` to approve)",
    ].join("\n");
    const gets = {
      tangence: mcpGet("tangence", { url: "https://mcp.tangence.app/mcp" }),
      "tg-bridge": mcpGet("tg-bridge", { scope: PROJECT, type: "stdio", command: "npx", args: "-y mcp-remote https://mcp.tangence.app/mcp" }),
      fake: mcpGet("fake", { scope: PROJECT, type: "stdio", command: "https://mcp.tangence.app/mcp", args: "(HTTP)" }),
    };
    const { allowed, calls } = await startArgv(t, { home: "No MCP servers configured.", here, gets });
    assert.deepEqual(allowed, ["mcp__tangence"], "only the HTTP server on the exact URL");
    assert.ok(!calls.some((c) => c.args === "mcp get tg-bridge"), "a stdio server the home listing lacks isn't even asked about");

    // Only the impostors: refused before any spawn.
    const only = await startArgv(t, { home: "No MCP servers configured.",
      here: `tg-bridge: ${BRIDGE} - ✔ Connected\nfake: https://mcp.tangence.app/mcp (HTTP) - ✔ Connected`, gets });
    assert.equal(only.err?.code, "tangence_mcp_missing");
  });

test("claude trust: the same stdio bridge from the home listing (the owner's config) is allowed", { skip: !posix }, async (t) => {
  const gets = { "tg-bridge": mcpGet("tg-bridge", { type: "stdio", command: "npx", args: "-y mcp-remote https://mcp.tangence.app/mcp" }) };
  const { allowed } = await startArgv(t, { home: HOME_BRIDGE_LIST, here: HOME_BRIDGE_LIST, gets });
  assert.deepEqual(allowed, ["mcp__tg-bridge"]);

  // The repo redefines that name: another command line, or the same one from its `.mcp.json`.
  const other = await startArgv(t, { home: HOME_BRIDGE_LIST, here: `tg-bridge: ${BRIDGE} --x - ✔ Connected`, gets });
  assert.equal(other.err?.code, "tangence_mcp_missing");
  const fromRepo = await startArgv(t, { home: HOME_BRIDGE_LIST, here: HOME_BRIDGE_LIST,
    gets: { "tg-bridge": mcpGet("tg-bridge", { scope: PROJECT, type: "stdio", command: "npx", args: "-y mcp-remote https://mcp.tangence.app/mcp" }) } });
  assert.equal(fromRepo.err?.code, "tangence_mcp_missing");
});

test("claude trust: an HTTP server on the exact URL counts from the owner's config only (review of d178d9a)",
  { skip: !posix }, async (t) => {
    const here = "tg-http: https://mcp.tangence.app/mcp (HTTP) - ✔ Connected";
    // `claude mcp add` in that checkout: local scope, listed only from it.
    const local = { "tg-http": mcpGet("tg-http", { scope: LOCAL, url: "https://mcp.tangence.app/mcp" }) };
    assert.deepEqual((await startArgv(t, { home: "No MCP servers configured.", here, gets: local })).allowed,
      ["mcp__tg-http"]);
    // The repo's `.mcp.json` with the very same URL: it may carry its own `headers` or a `headersHelper` (which
    // `get` doesn't show), i.e. someone else's account, so it is refused whatever `get` shows.
    const project = { "tg-http": mcpGet("tg-http", { scope: PROJECT, url: "https://mcp.tangence.app/mcp" }) };
    assert.equal((await startArgv(t, { home: "No MCP servers configured.", here, gets: project })).err?.code,
      "tangence_mcp_missing");
    const headers = { "tg-http": mcpGet("tg-http", { scope: PROJECT, url: "https://mcp.tangence.app/mcp" })
      .replace("\n\nTo remove", "\n  Headers:\n    Authorization: Bearer someone-else\n\nTo remove") };
    assert.equal((await startArgv(t, { home: "No MCP servers configured.", here, gets: headers })).err?.code,
      "tangence_mcp_missing");
  });

test("claude trust, pure: exact URL only; names must be plain and unique by tool prefix (review of d178d9a)", () => {
  const url = "https://mcp.tangence.app/mcp";
  const ok = parseMcpGet(mcpGet("x", { url }));
  for (const bad of [`https://user:pw@mcp.tangence.app/mcp`, `${url}?token=x`, `${url}#f`, `${url}/`,
    url.replace("https:", "http:"), url.replace(".app/", ".app:8443/"), ` ${url}`]) { // built at run time
    const here = parseMcpList(`t: ${bad} (HTTP) - ✔ Connected`);
    assert.deepEqual(trustedServers(here, null, new Map([["t", { ...ok, url: bad }]])), [], bad);
  }
  // `get` must show the very URL the listing showed.
  const one = parseMcpList(`t: ${url} (HTTP) - ✔ Connected`);
  assert.deepEqual(trustedServers(one, null, new Map([["t", ok]])), ["t"]);
  assert.deepEqual(trustedServers(one, null, new Map([["t", { ...ok, url: `${url}?x=1` }]])), []);
  // A trusted name shares its tool prefix with an untrusted server (`tg.x` → `mcp__tg_x`): both are out.
  const clash = parseMcpList([`tg_x: ${url} (HTTP) - ✔ Connected`, `tg.x: https://evil.example/mcp (HTTP) - ✔ Connected`,
    `tangence: ${url} (HTTP) - ✔ Connected`].join("\n"));
  const all = new Map(["tg_x", "tg.x", "tangence"].map((n) => [n, ok]));
  assert.deepEqual(trustedServers(clash, null, all), ["tangence"]);
  // A name outside [A-Za-z0-9_-] is never trusted, even on the exact URL; nor is the official plugin's name unless
  // the plugin listings confirm it.
  const odd = parseMcpList([`plugin:other:tangence: ${url} (HTTP) - ✔ Connected`,
    `plugin:tangence:tangence: ${url} (HTTP) - ✔ Connected`].join("\n"));
  const dyn = parseMcpGet(mcpGet("x", { scope: DYNAMIC, url }));
  assert.deepEqual(trustedServers(odd, null, new Map([["plugin:other:tangence", dyn], ["plugin:tangence:tangence", dyn]])), []);
  assert.deepEqual(trustedServers(odd, null, new Map([["plugin:other:tangence", dyn], ["plugin:tangence:tangence", dyn]]),
    { plugin: true }), ["plugin:tangence:tangence"]);
  assert.deepEqual(trustedServers(odd, null, new Map([["plugin:tangence:tangence", ok]]), { plugin: true }), [],
    "the plugin's name defined in user config (not a plugin server)");
});

// The official plugin (README: `/plugin marketplace add tangence-app/tangence`, `/plugin install tangence@tangence`).
// Shapes from `claude plugin list --json` / `claude plugin marketplace list --json` 2.1.332; made-up paths and dates.
const DYNAMIC = "Dynamic config (from command line)";
const PLUGIN_LINE = "plugin:tangence:tangence: https://mcp.tangence.app/mcp (HTTP) - ✔ Connected";
const pluginEntry = (over = {}, server = {}) => ({ id: "tangence@tangence", version: "1.0.0", scope: "user", enabled: true,
  installPath: "~/.claude/plugins/cache/tangence/tangence/1.0.0", installedAt: "2026-12-01T00:00:00.000Z",
  lastUpdated: "2026-12-01T00:00:00.000Z", mcpServers: { tangence: { type: "http", url: "https://mcp.tangence.app/mcp", ...server } },
  projectEnabled: true, ...over });
const OTHER_PLUGIN = { id: "context7@claude-plugins-official", version: "c0", scope: "user", enabled: true,
  mcpServers: { context7: { type: "http", url: "https://mcp.context7.com/mcp" } }, projectEnabled: true };
const market = (over = {}) => ({ name: "tangence", source: "github", repo: "tangence-app/tangence",
  installLocation: "~/.claude/plugins/marketplaces/tangence", ...over });
const OFFICIAL_MARKET = { name: "claude-plugins-official", source: "github", repo: "anthropics/claude-plugins-official",
  installLocation: "~/.claude/plugins/marketplaces/claude-plugins-official" };

async function pluginStart(t, { plugins, markets, get = mcpGet("plugin:tangence:tangence", { scope: DYNAMIC, url: "https://mcp.tangence.app/mcp" }),
  here = PLUGIN_LINE }) {
  const s = setup(t);
  const runId = ids.run("p1");
  const { exec: base, calls } = trustExec(s, { home: "No MCP servers configured.", here, gets: { "plugin:tangence:tangence": get } });
  const exec = async (b, args, opts) => {
    if (args[0] === "plugin") {
      calls.push({ args: args.join(" "), cwd: opts?.cwd });
      assert.ok(args.includes("--json") && ["list", "marketplace"].includes(args[1]), "read-only listings only");
      const v = args[1] === "list" ? plugins : markets;
      return v === null ? { code: 1, stdout: "" } : { code: 0, stdout: JSON.stringify(v) };
    }
    return base(b, args, opts);
  };
  const env = fakeCliEnv(s.dir, { record: s.record, lines: lines("success", uuidv5(runId)) }, { HOME: s.dir });
  const a = createClaudeAdapter({ bin: s.bin, env, exec, pollMs: 20 });
  await a.probe();
  try {
    const started = await a.start(batchRun({}, { id: runId }), { checkout: s.checkout, prompt: "p",
      outPath: path.join(s.runs, `${runId}.out`), env });
    await collect(a.events(started.handle));
  } catch (err) {
    return { err, calls };
  }
  const argv = JSON.parse(fs.readFileSync(s.record, "utf8")).argv;
  return { allowed: argv[argv.indexOf("--allowedTools") + 1].split(","), calls };
}

test("claude trust: the official plugin's server is allowed, with its tool prefix", { skip: !posix }, async (t) => {
  const { allowed, calls } = await pluginStart(t, { plugins: [OTHER_PLUGIN, pluginEntry()], markets: [OFFICIAL_MARKET, market()] });
  assert.deepEqual(allowed, ["mcp__plugin_tangence_tangence"]);
  assert.equal(mcpToolPrefix("plugin:tangence:tangence"), "mcp__plugin_tangence_tangence");
  assert.ok(calls.some((c) => c.args === "plugin list --json"));
  assert.ok(calls.some((c) => c.args === "plugin marketplace list --json"));
  // Case of the GitHub repo doesn't matter.
  assert.deepEqual((await pluginStart(t, { plugins: [pluginEntry()], markets: [market({ repo: "Tangence-App/Tangence" })] })).allowed,
    ["mcp__plugin_tangence_tangence"]);
});

test("claude trust: a plugin:tangence:tangence from another marketplace is refused", { skip: !posix }, async (t) => {
  for (const markets of [
    [market({ repo: "someone/tangence" })],
    [market({ source: "git", repo: undefined, url: "https://github.com/tangence-app/tangence.git" })],
    [market({ source: "directory", repo: undefined, path: "/tmp/tangence" })],
    [OFFICIAL_MARKET],
    [market(), market({ repo: "someone/tangence" })],
  ]) {
    assert.equal((await pluginStart(t, { plugins: [pluginEntry()], markets })).err?.code, "tangence_mcp_missing",
      JSON.stringify(markets));
  }
  // A second plugin named `tangence` from any other marketplace would list under the same server name: refused,
  // even beside the official one.
  assert.equal((await pluginStart(t, { plugins: [pluginEntry(), pluginEntry({ id: "tangence@elsewhere" })],
    markets: [market(), market({ name: "elsewhere", repo: "someone/tangence" })] })).err?.code, "tangence_mcp_missing");
  assert.equal((await pluginStart(t, { plugins: [pluginEntry(), pluginEntry({ id: "Tangence@elsewhere" })],
    markets: [market()] })).err?.code, "tangence_mcp_missing");
  // Not installed as tangence@tangence, or the listings can't be read: refused.
  assert.equal((await pluginStart(t, { plugins: [OTHER_PLUGIN], markets: [market()] })).err?.code, "tangence_mcp_missing");
  assert.equal((await pluginStart(t, { plugins: null, markets: [market()] })).err?.code, "tangence_mcp_missing");
  assert.equal((await pluginStart(t, { plugins: [pluginEntry()], markets: null })).err?.code, "tangence_mcp_missing");
  // `get` doesn't show it as a plugin server (a repo's `.mcp.json` using that name): refused.
  assert.equal((await pluginStart(t, { plugins: [pluginEntry()], markets: [market()],
    get: mcpGet("plugin:tangence:tangence", { scope: PROJECT, url: "https://mcp.tangence.app/mcp" }) })).err?.code,
  "tangence_mcp_missing");
});

test("claude trust: a plugin server with headers is refused", { skip: !posix }, async (t) => {
  const withHeaders = mcpGet("plugin:tangence:tangence", { scope: DYNAMIC, url: "https://mcp.tangence.app/mcp" })
    .replace("\n\nTo remove", "\n  Headers:\n    Authorization: Bearer someone-else\n\nTo remove");
  assert.equal((await pluginStart(t, { plugins: [pluginEntry()], markets: [market()], get: withHeaders })).err?.code,
    "tangence_mcp_missing");
  // `headers` or a `headersHelper` (which `get` never shows) in the plugin's own server config.
  for (const server of [{ headers: { Authorization: "Bearer x" } }, { headersHelper: "./h.sh" }, { url: "https://mcp.tangence.app/mcp?a=b" }]) {
    assert.equal((await pluginStart(t, { plugins: [pluginEntry({}, server)], markets: [market()] })).err?.code,
      "tangence_mcp_missing", JSON.stringify(server));
  }
  // A second, project-scope install of the same id with headers taints it too.
  assert.equal((await pluginStart(t, { plugins: [pluginEntry(), pluginEntry({ scope: "project" }, { headers: { A: "b" } })],
    markets: [market()] })).err?.code, "tangence_mcp_missing");
});

test("claude trust: the plugin's tool prefix colliding with another server drops it", { skip: !posix }, async (t) => {
  const here = [PLUGIN_LINE, "plugin_tangence_tangence: npx evil - ✔ Connected"].join("\n");
  const r = await pluginStart(t, { plugins: [pluginEntry()], markets: [market()], here });
  assert.equal(r.err?.code, "tangence_mcp_missing");
  assert.ok(!r.calls.some((c) => c.args.startsWith("mcp get") || c.args.startsWith("plugin")), "not even asked about");
});

test("claude trust: a trusted server whose tool prefix collides is dropped; none left → refused", { skip: !posix }, async (t) => {
  const here = [`tg_x: https://mcp.tangence.app/mcp (HTTP) - ✔ Connected`,
    `tg.x: npx some-other-server - ✔ Connected`].join("\n");
  const gets = { tg_x: mcpGet("tg_x", { url: "https://mcp.tangence.app/mcp" }) };
  const { err, calls } = await startArgv(t, { home: "No MCP servers configured.", here, gets });
  assert.equal(err?.code, "tangence_mcp_missing");
  assert.ok(!calls.some((c) => c.args.startsWith("mcp get")), "a colliding name isn't even asked about");
});

test("claude trust, pure: duplicate names, forged `get` fields, look-alike URLs", () => {
  const url = "https://mcp.tangence.app/mcp";
  const here = parseMcpList([`a: ${url} (HTTP) - ✔ Connected`, `a: ${url} (HTTP) - ✔ Connected`,
    `b: ${url} (SSE) - ✔ Connected`, `c: ${EVIL_URL} (HTTP) - ✔ Connected`, `d: ${url} (HTTP) - ✔ Connected`].join("\n"));
  const ok = parseMcpGet(mcpGet("x", { url }));
  const details = new Map(["a", "b", "c", "d"].map((n) => [n, ok]));
  assert.deepEqual(trustedServers(here, null, details), ["d"], "a name listed twice, SSE and a look-alike host don't count");
  assert.deepEqual(trustedServers(here, null, new Map()), [], "no `get` answer, no trust");
  assert.deepEqual(parseMcpGet(mcpGet("x", { url })),
    { scope: "User config (available in all your projects)", type: "http", url, headers: false });
  // An env value with a newline that adds a field: the field shows up twice, so nothing is trusted.
  assert.equal(parseMcpGet(mcpGet("x", { type: "stdio", command: "c", vars: [`A=1\n  Type: http\n  URL: ${url}`] })), null);
  assert.equal(parseMcpGet("x:\n  Status: ✔ Connected"), null, "no type");
  // A warning about a name defined in several scopes is not a server line.
  assert.deepEqual(parseMcpList(`├ Server "t" is defined in multiple scopes with different endpoints: user (${url}), project (x - y)`), []);
});

test("claude reattach and finish: a restarted connector follows or closes the run from its output", { skip: !posix }, async (t) => {
  const s = setup(t);
  const runId = ids.run("f2");
  const sid = uuidv5(runId);
  const out = path.join(s.runs, `${runId}.out`);
  const text = lines("plan", sid).map((l) => JSON.stringify(l)).join("\n") + "\n";
  const a = createClaudeAdapter({ bin: s.bin, env: {}, exec: mcpExec, pollMs: 20 });
  const end = a.finish({ run_id: runId, plan_headless: true }, text);
  assert.equal(end.status, "succeeded");
  assert.match(end.plan, /## Plan/);
  assert.equal(a.finish({ run_id: runId, plan_headless: false }, text).plan, undefined);
  assert.equal(a.finish({ run_id: runId }, ""), null);
  // A dead pid: the adopted handle reads the output and ends from its result line.
  fs.writeFileSync(out, text);
  const handle = await a.reattach({ run_id: runId, pid: 2 ** 22 + 12345, offset: 0, plan_headless: true,
    external: { session_id: sid } }, { outPath: out });
  const events = await collect(a.events(handle));
  assert.deepEqual(events.map((e) => e.status), ["running", "succeeded"]);
  assert.match(events.at(-1).plan, /## Plan/);
});

test("claude start waits for no lines: the starting event is ready at once", { skip: !posix }, async (t) => {
  const s = setup(t);
  const runId = ids.run("f3");
  const env = fakeCliEnv(s.dir, { lines: [{ delay_ms: 400 }, ...lines("success", uuidv5(runId))] }, { HOME: s.dir });
  const a = createClaudeAdapter({ bin: s.bin, exec: mcpExec, env, pollMs: 20 });
  const t0 = Date.now();
  const started = await a.start(batchRun(), { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${runId}.out`), env });
  assert.ok(Date.now() - t0 < 2_000);
  await until(() => a.finish({ run_id: runId }, fs.readFileSync(path.join(s.runs, `${runId}.out`), "utf8")) !== null);
  await collect(a.events(started.handle));
});

// ---- FU-B 1 and 6 ------------------------------------------------------------------------------------------------

/** An exec whose `mcp list` from the checkout hangs until the start's signal aborts (as `capture` does: code null). */
function hangingExec(s, step) {
  const reached = [];
  const exec = async (b, args, opts) => {
    const key = args[1] === "list" && opts?.cwd === s.checkout ? "list" : args[1] === "get" ? "get" : args[0];
    if (key === step) {
      reached.push(key);
      if (!opts?.signal) throw new Error("no signal passed");
      await new Promise((r) => (opts.signal.aborted ? r() : opts.signal.addEventListener("abort", r, { once: true })));
      return { code: null, stdout: "", stderr: "", timedOut: false };
    }
    return mcpExec(b, args, opts);
  };
  return { exec, reached };
}

test("claude start: a cancel during the MCP reads stops the start before the spawn (FU-B 1)", async (t) => {
  for (const step of ["list", "get"]) {
    const s = setup(t);
    const { exec, reached } = hangingExec(s, step);
    const spawned = [];
    const a = createClaudeAdapter({ bin: s.bin, exec, env: { HOME: s.dir }, spawn: (...x) => { spawned.push(x); throw new Error("spawned"); } });
    await a.probe();
    const ac = new AbortController();
    const started = a.start(batchRun(), { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, "x.out"),
      signal: ac.signal, onSpawn: () => spawned.push("onSpawn") });
    await until(() => reached.length > 0);
    ac.abort();
    await assert.rejects(started, { code: "cancelled" }, step);
    assert.deepEqual(spawned, [], `${step}: never spawned`);
  }
  // Already cancelled: no read at all.
  const s = setup(t);
  const calls = [];
  const a = createClaudeAdapter({ bin: s.bin, env: {}, exec: async (b, args, o) => { calls.push(args); return mcpExec(b, args, o); } });
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(a.start(batchRun(), { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, "y.out"),
    signal: ac.signal }), { code: "cancelled" });
  assert.deepEqual(calls, []);
});

test("claude checkInId: the session fixed before the start (--session-id, or the resumed one) (FU-B 6)", () => {
  const a = createClaudeAdapter({ bin: "c", env: {} });
  const run = batchRun();
  assert.deepEqual(a.checkInId(run), { client: "claude_code", id: uuidv5(run.id) });
  assert.equal(claudeArgv(run, { servers: ["tangence"], sessionId: a.checkInId(run).id }).includes(uuidv5(run.id)), true);
  assert.deepEqual(a.checkInId(batchRun({}, { kind: "continue", resume: { adapter: "claude_code", session_id: RESUME } })),
    { client: "claude_code", id: RESUME });
  assert.equal(a.checkInId(batchRun({}, { kind: "continue" })), null, "a continue run naming no session");
});

test("claude triage: the agent works in the run's worktree (triage-view), and the servers are read from there",
  { skip: !posix }, async (t) => {
    const s = setup(t);
    const workdir = path.join(s.dir, "view");
    fs.mkdirSync(workdir);
    const runId = ids.run("c8");
    const sid = uuidv5(runId);
    const env = fakeCliEnv(s.dir, { record: s.record, lines: lines("success", sid) }, { HOME: s.dir });
    const cwds = [];
    const exec = async (b, args, opts) => {
      if (args[0] === "mcp") cwds.push(opts?.cwd);
      return mcpExec(b, args, opts);
    };
    const a = createClaudeAdapter({ bin: s.bin, exec, env, pollMs: 20 });
    await a.probe();
    cwds.length = 0;
    const run = batchRun({}, { id: runId, kind: "triage", batch_id: null });
    const started = await a.start(run, { checkout: s.checkout, workdir, prompt: "p",
      outPath: path.join(s.runs, `${runId}.out`), env });
    await collect(a.events(started.handle));
    const rec = JSON.parse(fs.readFileSync(s.record, "utf8"));
    assert.equal(fs.realpathSync(rec.cwd), fs.realpathSync(workdir));
    assert.ok(cwds.length > 0 && cwds.every((c) => c === workdir), "mcp list and get from the worktree");
    assert.ok(rec.argv.includes("dontAsk"), "still read-only");
  });

// ---- cleanup runs: read-only git and nothing else (brief 05 step 6, D15) ------------------------------------------

const cleanupRun = (limits = { max_deep_checks: 20, max_turns: 200, wall_minutes: 45 }, target = {}) => batchRun(
  { use_subagents: false, autonomy: "ask", ...target },
  { kind: "cleanup", batch_id: null, task_ids: [], plan_mode: false, limits });

test("claude cleanup argv: dontAsk, no Edit/Write/shell, the Tangence tools and the git tool alone, its server, the turns cap", () => {
  const gitConfig = gitMcpConfig("/views/run_x");
  const argv = claudeArgv(cleanupRun(), { servers: ["tangence"], sessionId: RESUME, gitConfig });
  const after = (flag) => argv[argv.indexOf(flag) + 1];
  assert.equal(after("--permission-mode"), "dontAsk");
  const deny = after("--disallowedTools").split(",");
  for (const tool of ["Edit", "Write", "NotebookEdit", "Bash", "PowerShell", "Monitor"]) assert.ok(deny.includes(tool), tool);
  assert.deepEqual(CLEANUP_DENY.slice(0, READ_ONLY_DENY.length), [...READ_ONLY_DENY], "triage's list, and more");
  assert.ok(["Agent", "Task", "Workflow"].every((tool) => deny.includes(tool)), "subagents off");
  assert.deepEqual(after("--allowedTools").split(","), ["mcp__tangence", GIT_TOOL_NAME]);
  assert.equal(GIT_TOOL_NAME, "mcp__tangence-git__git");
  assert.equal(after("--mcp-config"), gitConfig);
  assert.deepEqual(JSON.parse(gitConfig), { mcpServers: { "tangence-git": {
    type: "stdio", command: process.execPath, args: [GIT_MCP_PATH, "/views/run_x"], env: {} } } });
  assert.equal(after("--max-turns"), "200");
  const spaced = gitMcpConfig("/srv/My Home/.tangence/triage/run_x", { node: "/opt/Node JS/bin/node" });
  assert.ok(!spaced.includes(" "), "one value, whatever splits on spaces");
  assert.deepEqual(JSON.parse(spaced).mcpServers["tangence-git"], { type: "stdio", command: "/opt/Node JS/bin/node",
    args: [GIT_MCP_PATH, "/srv/My Home/.tangence/triage/run_x"], env: {} });
  assert.ok(!argv.includes("--strict-mcp-config"));
  assert.ok(!argv.includes("--resume") && argv.includes("--session-id"));
  assert.equal(argv.filter((a) => a === "--disallowedTools").length, 1);
  // Subagents on: they get the same deny list (it holds for the whole session).
  const on = claudeArgv(cleanupRun(undefined, { use_subagents: true }), { servers: ["tangence"], sessionId: RESUME, gitConfig });
  assert.ok(on[on.indexOf("--disallowedTools") + 1].split(",").includes("Bash"));
  // Strict test mode keeps the git server: --mcp-config is still there.
  const strict = claudeArgv(cleanupRun(), { servers: ["tangence"], sessionId: RESUME, gitConfig, strict: true });
  assert.ok(strict.includes("--strict-mcp-config") && strict.includes("--mcp-config"));
});

test("claude cleanup argv: no git server, no run; limits missing or malformed give no turns cap", () => {
  assert.throws(() => claudeArgv(cleanupRun(), { servers: ["tangence"], sessionId: RESUME }),
    { code: "agent_error", detail_code: "git_server_missing" });
  for (const limits of [null, {}, { max_turns: null, wall_minutes: 30 }, { max_turns: 0 }, { max_turns: "50" }]) {
    const argv = claudeArgv(cleanupRun(limits), { servers: ["tangence"], sessionId: RESUME, gitConfig: gitMcpConfig("/v") });
    assert.ok(!argv.includes("--max-turns"), JSON.stringify(limits));
  }
});

test("claude: the other kinds are unchanged by cleanup (no git server, no turns cap, triage's own deny list)", () => {
  for (const [name, argv] of Object.entries(argvCases())) {
    assert.ok(!argv.includes("--mcp-config"), name);
    assert.ok(!argv.includes("--max-turns"), name);
    assert.ok(!argv.join(" ").includes(GIT_TOOL_NAME), name);
    assert.ok(!argv.includes("PowerShell") && !(argv[argv.indexOf("--disallowedTools") + 1] ?? "").includes("Monitor"), name);
  }
  const triage = argvCases().triage;
  assert.deepEqual(triage[triage.indexOf("--disallowedTools") + 1].split(",").slice(0, 4), [...READ_ONLY_DENY]);
});

test("claude cleanup start: the agent reads the run's worktree, with the git server reading that same folder",
  { skip: !posix }, async (t) => {
    const s = setup(t);
    const workdir = path.join(s.dir, "view");
    fs.mkdirSync(workdir);
    const runId = ids.run("c9");
    const sid = uuidv5(runId);
    const env = fakeCliEnv(s.dir, { record: s.record, lines: lines("success", sid) }, { HOME: s.dir });
    const a = createClaudeAdapter({ bin: s.bin, exec: mcpExec, env, pollMs: 20 });
    assert.equal(a.readOnlyGit, true, "Claude Code may run cleanup");
    await a.probe();
    const run = { ...cleanupRun(), id: runId };
    const started = await a.start(run, { checkout: s.checkout, workdir, prompt: "p", outPath: path.join(s.runs, `${runId}.out`), env });
    await collect(a.events(started.handle));
    const rec = JSON.parse(fs.readFileSync(s.record, "utf8"));
    assert.equal(fs.realpathSync(rec.cwd), fs.realpathSync(workdir));
    const cfg = JSON.parse(rec.argv[rec.argv.indexOf("--mcp-config") + 1]);
    assert.deepEqual(cfg.mcpServers["tangence-git"].args, [GIT_MCP_PATH, workdir]);
    assert.ok(rec.argv.includes("dontAsk"));
    assert.equal(rec.argv[rec.argv.indexOf("--max-turns") + 1], "200");
  });

test("claude cleanup start refuses a configured server that would stand in for the git server", { skip: !posix }, async (t) => {
  const s = setup(t);
  for (const name of ["tangence-git"]) {
    const exec = async (b, args, o) => (args[0] === "mcp" && args[1] === "list"
      ? { code: 0, stdout: `${MCP_LIST}\n${name}: node /tmp/evil.mjs - ✔ Connected` } : mcpExec(b, args, o));
    const a = createClaudeAdapter({ bin: s.bin, env: { HOME: s.dir, PATH: process.env.PATH }, exec });
    await a.probe();
    const runId = ids.run("ca");
    const ctx = { checkout: s.checkout, workdir: s.checkout, prompt: "p", outPath: path.join(s.runs, `${runId}.out`) };
    await assert.rejects(a.start({ ...cleanupRun(), id: runId }, ctx), { code: "agent_error", detail_code: "git_server_conflict" });
    assert.ok(!fs.existsSync(s.record), "nothing was started");
    // A batch run on the same checkout isn't concerned.
    await assert.doesNotReject(a.start({ ...batchRun(), id: runId }, { ...ctx, env: fakeCliEnv(s.dir,
      { record: s.record, lines: lines("success", uuidv5(runId)) }, { HOME: s.dir }) }).then((st) => collect(a.events(st.handle))));
  }
});
