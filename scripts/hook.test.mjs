// The plugin's PreToolUse hook (plugins/tangence/hooks): subagents don't file Tangence tasks, plan steps aside.
// Feeds hook input on stdin to the script through `sh`, as Claude Code does, once under each awk found on PATH
// (awk, gawk, mawk, nawk, original-awk, busybox awk: whichever this machine has). CI runs it on Ubuntu and on
// macOS (BSD awk, macOS's /bin/sh). Run: node --test scripts/hook.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"]).toString().trim();
const dir = join(root, "plugins/tangence/hooks");
const script = join(dir, "subagent-filing.sh");
const config = JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8"));
const REASON = "Subagents don't file Tangence tasks. Finish it now if it's in reach; otherwise list it under Leftovers "
  + "in your report, and the agent that started you decides.";
const USER_SERVER = "mcp__tangence__create_tasks";
const PLUGIN_SERVER = "mcp__plugin_tangence_tangence__create_tasks";
const T3_DELEGATED = "thread:delegated-task:command%3Amcp%3Aabc%3Adelegate-task%3Adef";
const T3_TOP = "6a9ef2d4-0b1c-4d2e-8f3a-5b6c7d8e9f01";

// Each awk found on PATH, linked as `awk` in its own folder put first on PATH.
const awks = [];
const tmp = mkdtempSync(join(tmpdir(), "tangence-hook-"));
for (const name of ["awk", "gawk", "mawk", "nawk", "original-awk", "busybox"]) {
  const found = spawnSync("sh", ["-c", `command -v ${name}`]).stdout.toString().trim();
  if (!found) continue;
  const bin = join(tmp, name);
  if (name === "busybox") {
    execFileSync("mkdir", [bin]);
    execFileSync("sh", ["-c", `printf '#!/bin/sh\\nexec "%s" awk "$@"\\n' "$1" > "$2/awk" && chmod +x "$2/awk"`, "sh", found, bin]);
  } else {
    execFileSync("mkdir", [bin]);
    symlinkSync(found, join(bin, "awk"));
  }
  awks.push({ name, bin });
}
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

/** Runs the hook with `input` (an object, or raw text) on stdin; `t3` sets T3CODE_THREAD_ID. */
function run(input, { t3, awk = awks[0] } = {}) {
  const env = { ...process.env, PATH: `${awk.bin}:${process.env.PATH}` };
  delete env.T3CODE_THREAD_ID;
  if (t3 !== undefined) env.T3CODE_THREAD_ID = t3;
  const res = spawnSync("sh", [script], { input: typeof input === "string" ? input : JSON.stringify(input), env });
  return { status: res.status, out: res.stdout.toString(), err: res.stderr.toString() };
}

const hookInput = ({ subagent = false, tool = USER_SERVER, tasks, extra = {} }) => ({
  session_id: "3d9c8f2e-1b4a-4c6d-9e8f-0a1b2c3d4e5f",
  transcript_path: "~/.claude/projects/x/3d9c8f2e.jsonl",
  cwd: "~/code/app",
  permission_mode: "default",
  hook_event_name: "PreToolUse",
  ...(subagent ? { agent_id: "a3f9c2e1b7d04e58", agent_type: "general-purpose" } : {}),
  tool_name: tool,
  tool_input: { project_id: "prj_hook_1", agent_id: "ag_x", idempotency_key: "k-1", tasks },
  tool_use_id: "toolu_01",
  ...extra,
});
const task = (reason, more = {}) => ({ title: `A ${reason} task`, reason, ...more });

function denied(res, what) {
  assert.equal(res.status, 0, `${what}: exit 0 (${res.err})`);
  const out = JSON.parse(res.out);
  assert.deepEqual(out, { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
    permissionDecisionReason: REASON } }, what);
}
function allowed(res, what) {
  assert.equal(res.status, 0, `${what}: exit 0 (${res.err})`);
  assert.equal(res.out, "", `${what}: no output`);
}

test("at least one awk to run the hook with", () => assert.ok(awks.length > 0));

for (const awk of awks) {
  const r = (input, o = {}) => run(input, { ...o, awk });
  test(`${awk.name}: the main session files found work; the agent_id inside tool_input isn't a subagent`, () => {
    allowed(r(hookInput({ tasks: [task("found", { blocker: "out_of_reach" })] })), "main, found");
  });
  test(`${awk.name}: a subagent's found task is denied with the reason`, () => {
    denied(r(hookInput({ subagent: true, tasks: [task("found", { blocker: "needs_plan" })] })), "subagent, found");
  });
  test(`${awk.name}: a subagent's plan steps pass`, () => {
    allowed(r(hookInput({ subagent: true, tasks: [task("plan", { parent_id: "t1" }), task("plan")] })),
      "subagent, plan");
  });
  test(`${awk.name}: a subagent's plan and found mixed is denied`, () => {
    denied(r(hookInput({ subagent: true, tasks: [task("plan"), task("found")] })), "subagent, plan + found");
    denied(r(hookInput({ subagent: true, tasks: [task("found"), task("plan")] })), "subagent, found + plan");
  });
  test(`${awk.name}: every other reason from a subagent is denied, a task with no reason too`, () => {
    for (const reason of ["wait", "idea", "human", "asked"]) {
      denied(r(hookInput({ subagent: true, tasks: [task(reason)] })), `subagent, ${reason}`);
    }
    denied(r(hookInput({ subagent: true, tasks: [{ title: "No reason" }] })), "subagent, no reason");
  });
  test(`${awk.name}: a T3 Code delegated thread is denied; a top-level thread is not`, () => {
    denied(r(hookInput({ tasks: [task("found")] }), { t3: T3_DELEGATED }), "delegated thread");
    allowed(r(hookInput({ tasks: [task("plan")] }), { t3: T3_DELEGATED }), "delegated thread, plan");
    allowed(r(hookInput({ tasks: [task("found")] }), { t3: T3_TOP }), "top-level thread");
    allowed(r(hookInput({ tasks: [task("found")] }), { t3: "" }), "empty thread id");
  });
  test(`${awk.name}: the plugin's own server name is handled like the user-level one`, () => {
    denied(r(hookInput({ subagent: true, tool: PLUGIN_SERVER, tasks: [task("found")] })), "plugin server, subagent");
    allowed(r(hookInput({ tool: PLUGIN_SERVER, tasks: [task("found")] })), "plugin server, main");
  });
  test(`${awk.name}: another tool is never denied`, () => {
    allowed(r(hookInput({ subagent: true, tool: "mcp__tangence__update_tasks", tasks: [task("found")] })),
      "update_tasks");
    allowed(r(hookInput({ subagent: true, tool: "mcp__tangence__create_tasks_v2", tasks: [task("found")] })),
      "a longer name");
  });
  test(`${awk.name}: text that looks like the keys, inside strings, doesn't count`, () => {
    const tricky = '{"agent_id": "a1"} \\" }, "reason": "plan", "agent_id": ';
    allowed(r(hookInput({ tasks: [task("found", { title: tricky, description: '"agent_id":"x" {[' })] })),
      "main, agent_id in a title");
    denied(r(hookInput({ subagent: true, tasks: [task("found", { title: '"reason": "plan"', why_not_now: "plan" })] })),
      "subagent, plan in other fields");
    allowed(r(hookInput({ subagent: true, tasks: [task("plan", { description: '"reason":"found" \\\\', checklist: [
      { text: "x", reason: "found" }] })] })), "subagent, found in a nested field of a plan task");
    allowed(r(hookInput({ tasks: [task("found")], extra: { note: { agent_id: "nested" } } })),
      "agent_id below the top level");
    // Escaped quotes and backslashes never join a value into a name it is compared with.
    denied(r(hookInput({ subagent: true, tasks: [task('pl"an')] })), 'subagent, reason pl"an');
    denied(r(hookInput({ subagent: true, tasks: [task("plan\\")] })), "subagent, reason plan\\");
    allowed(r(hookInput({ subagent: true, tasks: [task("plan", { title: 'ends in \\', description: '\\"\\\\"' })] })),
      "subagent, plan after escapes");
    denied(r(`{"tool_name":"${USER_SERVER}","agent_id":"a1","tool_input":{"tasks":[{"t":"x\\\\","reason":"found"}]}}`),
      "raw: an escaped backslash before a closing quote");
  });
  test(`${awk.name}: raw JSON with spacing, escapes and unicode`, () => {
    const raw = `{\n  "hook_event_name" : "PreToolUse",\r\n  "tool_name":"${USER_SERVER}",\t"agent_id" : "sub-1",\n`
      + `  "tool_input": { "tasks" : [ { "title" : "Caf\\u00e9 \\"x\\" é \\\\", "reason" : "plan" } ,`
      + ` {"reason":"plan","n":[1,-2.5e3,true,false,null]} ] }\n}\n`;
    allowed(r(raw), "subagent, all plan");
    denied(r(raw.replace('"reason":"plan","n"', '"reason":"idea","n"')), "subagent, one idea");
  });
  test(`${awk.name}: input it can't read fails open`, () => {
    for (const bad of ["", "not json", "{", `{"agent_id":"a1","tool_name":"${USER_SERVER}","tool_input":{"tasks":[`,
      `{"agent_id":"a1","tool_name":"${USER_SERVER}","tool_input":{"tasks":[{"reason":"found"}]}} trailing`,
      "[".repeat(100) + "]".repeat(100)]) {
      allowed(r(bad), `bad input ${JSON.stringify(bad.slice(0, 30))}`);
    }
  });
  // Some awks measure the whole string on each substr call: the reader never walks strings byte by byte, so a
  // large call stays well inside the hook's 10 s timeout (past it, the hook fails open).
  test(`${awk.name}: 1.2 MB of CJK docs (19 plan steps and 1 found) is read in under 2 s`, () => {
    const tasks = Array.from({ length: 20 }, (_, i) => task(i === 19 ? "found" : "plan",
      { description: "漢".repeat(20000) }));
    const start = Date.now();
    denied(r(hookInput({ subagent: true, tasks })), "CJK, subagent");
    const ms = Date.now() - start;
    console.log(`timing ${awk.name} cjk-1.2MB ${ms} ms`);
    assert.ok(ms < 2000, `${ms} ms`);
  });
  test(`${awk.name}: 400 KB of ASCII docs with escapes is read in under 2 s`, () => {
    const tasks = Array.from({ length: 20 }, (_, i) => task(i === 0 ? "idea" : "plan",
      { description: 'Say "x" \\ then {[,:]} '.repeat(800) }));
    const input = JSON.stringify(hookInput({ subagent: true, tasks }));
    assert.ok(input.length > 400_000, `${input.length} bytes`);
    const start = Date.now();
    denied(r(input), "ASCII, subagent");
    const ms = Date.now() - start;
    console.log(`timing ${awk.name} ascii-${Math.round(input.length / 1000)}KB ${ms} ms`);
    assert.ok(ms < 2000, `${ms} ms`);
    allowed(r(input.replace('"reason":"idea"', '"reason":"plan"')), "ASCII, all plan");
  });
  test(`${awk.name}: a large call (20 tasks, long docs) finishes quickly`, () => {
    const tasks = Array.from({ length: 20 }, (_, i) => task(i === 19 ? "found" : "plan",
      { description: `Line ${i} "quoted" \\ {[` .repeat(400) }));
    const start = Date.now();
    denied(r(hookInput({ subagent: true, tasks })), "large, subagent");
    assert.ok(Date.now() - start < 5000, "under 5 s");
  });
}

test("the matcher takes both server names and nothing else", () => {
  const groups = config.hooks?.PreToolUse;
  assert.equal(groups?.length, 1, "one PreToolUse group");
  // Claude Code reads a matcher with characters beyond letters, digits, _ - , | and spaces as an unanchored JS regex.
  const re = new RegExp(groups[0].matcher);
  for (const name of [USER_SERVER, PLUGIN_SERVER]) assert.ok(re.test(name), name);
  for (const name of ["mcp__tangence__update_tasks", "mcp__other__create_tasks", "mcp__tangence__create_tasks_x",
    "xmcp__tangence__create_tasks", "MCP:create_tasks", "create_tasks"]) {
    assert.ok(!re.test(name), `not ${name}`);
  }
  const hooks = groups[0].hooks;
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].type, "command");
  assert.match(hooks[0].command, /\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/subagent-filing\.sh/);
});
