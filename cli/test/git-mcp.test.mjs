// The read-only git MCP server of a cleanup run (git-mcp.mjs): its protocol, its one tool, and the real script over
// stdio, as Claude Code starts it from `--mcp-config`.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { execFileSync, spawn } from "node:child_process";
import { createGitMcp, serve, TOOL, GH_TOOL_DEF, GIT_MCP_PATH } from "../src/git-mcp.mjs";
import { GIT_SERVER, GIT_TOOL, ALLOWED_HINT } from "../src/read-only-git.mjs";
import { tempDir } from "../testkit/index.mjs";

const posix = process.platform !== "win32";

test("initialize, ping, tools/list: read-only `git` and `gh`, of server tangence-git", async () => {
  const s = createGitMcp({ dir: "/view", version: "2.7.0", run: async () => ({ text: "x" }) });
  const init = await s.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.deepEqual(init.result, { protocolVersion: "2025-03-26", capabilities: { tools: {} },
    serverInfo: { name: GIT_SERVER, version: "2.7.0" } });
  assert.equal((await s.handle({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} })).result.protocolVersion,
    "2025-06-18");
  assert.equal(await s.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null, "no answer to a notification");
  assert.deepEqual(await s.handle({ jsonrpc: "2.0", id: 3, method: "ping" }), { jsonrpc: "2.0", id: 3, result: {} });
  const list = await s.handle({ jsonrpc: "2.0", id: 4, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((t) => t.name), [GIT_TOOL, "gh"]);
  assert.equal(TOOL.annotations.readOnlyHint, true);
  assert.equal(GH_TOOL_DEF.annotations.readOnlyHint, true);
  assert.equal(GH_TOOL_DEF.inputSchema.additionalProperties, false);
  assert.deepEqual(TOOL.inputSchema.required, ["args"]);
  assert.equal(TOOL.inputSchema.additionalProperties, false);
  assert.equal(TOOL.inputSchema.properties.args.maxItems, 64);
  assert.match(TOOL.description, /log, show, diff, grep, branch -r, cherry, patch-id, range-diff, merge-base, rev-parse, rev-list, ls-tree, cat-file/);
});

test("tools/call runs the checked call in the server's folder; errors and unknowns answer as such", async () => {
  const seen = [];
  const s = createGitMcp({ dir: "/view", env: { PATH: "/bin" }, run: async (call, o) => {
    seen.push({ call, o });
    return call.args[0] === "show" ? { isError: true, text: "fatal: bad" } : { isError: false, text: "abc123 c1" };
  } });
  const ok = await s.handle({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "git", arguments: { args: ["log", "--oneline"] } } });
  assert.deepEqual(ok.result, { content: [{ type: "text", text: "abc123 c1" }], isError: false });
  assert.deepEqual(seen[0], { call: { args: ["log", "--oneline"], input: null }, o: { dir: "/view", env: { PATH: "/bin" },
    git: null, attrTree: false } });
  const probed = createGitMcp({ dir: "/view", git: "/opt/git/bin/git", attrTree: true, run: async (call, o) => {
    seen.push({ call, o });
    return { isError: false, text: "" };
  } });
  await probed.handle({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "git", arguments: { args: ["log"] } } });
  assert.deepEqual([seen.at(-1).o.git, seen.at(-1).o.attrTree], ["/opt/git/bin/git", true], "what the start found");
  seen.pop();
  const bad = await s.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "git", arguments: { args: ["show"] } } });
  assert.equal(bad.result.isError, true);
  await s.handle({ jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "git", arguments: { args: ["patch-id"], input: ["show", "HEAD"] } } });
  assert.deepEqual(seen[2].call, { args: ["patch-id"], input: ["show", "HEAD"] });

  // Anything but {args, input?} is refused without running; an unknown tool or method is a protocol error.
  const before = seen.length;
  for (const args of [{ args: ["log"], dir: "/" }, { args: ["log"], env: {} }, null, "log"]) {
    const r = await s.handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "git", arguments: args } });
    assert.equal(r.result.isError, true, JSON.stringify(args));
    assert.match(r.result.content[0].text, /^Refused: /);
  }
  assert.equal(seen.length, before, "nothing ran");
  assert.equal((await s.handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "bash", arguments: {} } }))
    .error.code, -32602);
  assert.equal((await s.handle({ jsonrpc: "2.0", id: 6, method: "resources/list" })).error.code, -32601);
  assert.equal((await s.handle({ jsonrpc: "2.0", id: 7 })).error.code, -32600);
  // A run that throws is an error result, never a crash of the server.
  const crashy = createGitMcp({ dir: "/view", run: async () => { throw new Error("boom /secret/path"); } });
  const r = await crashy.handle({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "git", arguments: { args: ["log"] } } });
  assert.deepEqual(r.result, { content: [{ type: "text", text: "git failed to run." }], isError: true });
});

test("serve: one message per line, answers in order, a parse error answered, ends with its input", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  output.on("data", (b) => lines.push(...b.toString().split("\n").filter(Boolean)));
  let resolveSlow;
  const s = createGitMcp({ dir: "/v", run: (call) => (call.args[0] === "log"
    ? new Promise((r) => { resolveSlow = () => r({ text: "slow" }); }) : Promise.resolve({ text: "fast" })) });
  const done = serve(s, { input, output });
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "git", arguments: { args: ["log"] } } })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "git", arguments: { args: ["show"] } } })}\n`);
  input.write("{not json\n\n");
  await new Promise((r) => setTimeout(r, 20));
  resolveSlow();
  input.end();
  await done;
  const msgs = lines.map((l) => JSON.parse(l));
  assert.deepEqual(msgs.map((m) => m.id), [1, 2, null]);
  assert.equal(msgs[0].result.content[0].text, "slow");
  assert.equal(msgs[2].error.code, -32700);
});

function rpc(child) {
  let buf = "";
  const waiting = new Map();
  child.stdout.on("data", (b) => {
    buf += b.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiting.get(msg.id)?.(msg);
    }
  });
  let next = 1;
  return (method, params) => new Promise((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
}

test("the real script over stdio, as Claude Code starts it: reads the folder it was given, refuses escapes",
  { skip: !posix }, async (t) => {
    const tmp = tempDir("tangence-gitmcp-");
    t.after(tmp.cleanup);
    const repo = path.join(tmp.dir, "view");
    fs.mkdirSync(repo);
    const git = (...a) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com",
      "-c", "commit.gpgsign=false", ...a], { cwd: repo, stdio: "pipe" });
    git("init", "--quiet", "-b", "main");
    fs.writeFileSync(path.join(repo, "a.txt"), "hello\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "first commit");
    // Started from elsewhere: the folder is the argument, never the cwd.
    const child = spawn(process.execPath, [GIT_MCP_PATH, repo], { cwd: tmp.dir, stdio: ["pipe", "pipe", "pipe"] });
    t.after(() => child.kill());
    const call = rpc(child);
    const init = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t" } });
    assert.equal(init.result.serverInfo.name, "tangence-git");
    assert.match(init.result.serverInfo.version, /^\d+\.\d+\.\d+/, "the package's version");
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    assert.deepEqual((await call("tools/list")).result.tools.map((x) => x.name), ["git", "gh"]);
    const log = await call("tools/call", { name: "git", arguments: { args: ["log", "--format=%s"] } });
    assert.deepEqual(log.result, { content: [{ type: "text", text: "first commit\n" }], isError: false });
    const refused = await call("tools/call", { name: "git", arguments: { args: ["-c", "core.pager=sh", "log"] } });
    assert.equal(refused.result.isError, true);
    assert.equal(refused.result.content[0].text,
      `Refused: "-c": no option before the subcommand (the folder and config are fixed). ${ALLOWED_HINT}`);
    child.stdin.end();
    const code = await new Promise((r) => child.on("exit", r));
    assert.equal(code, 0);
  });

test("the real script, started in a view holding a `git` with `.` on PATH, runs the real git", { skip: !posix },
  async (t) => {
    const tmp = tempDir("tangence-gitmcp-plant-");
    t.after(tmp.cleanup);
    const repo = path.join(tmp.dir, "view");
    fs.mkdirSync(repo);
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "init",
      "--quiet", "-b", "main"], { cwd: repo, stdio: "pipe" });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit",
      "--quiet", "--allow-empty", "-m", "real"], { cwd: repo, stdio: "pipe" });
    const marker = path.join(tmp.dir, "PLANTED");
    for (const dir of [repo, path.join(repo, "bin")]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "git"), `#!/bin/sh\ntouch "${marker}"\necho planted\n`);
      fs.chmodSync(path.join(dir, "git"), 0o755);
    }
    const child = spawn(process.execPath, [GIT_MCP_PATH, repo], { cwd: repo, stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PATH: `.:bin:${process.env.PATH}` } });
    t.after(() => child.kill());
    const call = rpc(child);
    await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t" } });
    const log = await call("tools/call", { name: "git", arguments: { args: ["log", "--format=%s"] } });
    assert.deepEqual(log.result, { content: [{ type: "text", text: "real\n" }], isError: false });
    assert.equal(fs.existsSync(marker), false, "the planted git never ran");
    child.stdin.end();
    await new Promise((r) => child.on("exit", r));
  });

test("the script refuses to start without an absolute folder", { skip: !posix }, () => {
  for (const args of [[], ["relative/dir"], ["/no/such/folder/anywhere"]]) {
    let status = 0;
    try { execFileSync(process.execPath, [GIT_MCP_PATH, ...args], { stdio: "pipe" }); } catch (err) { status = err.status; }
    assert.equal(status, 2, JSON.stringify(args));
  }
});
