// Read-only CI for a cleanup run (read-only-gh.mjs): the allowlist, the environment, and the `gh` tool of the git
// server (git-mcp.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkGhArgs, ghEnv, resolveGh, runReadOnlyGh, GH_HINT, GH_TIMEOUT_MS } from "../src/read-only-gh.mjs";
import { createGitMcp } from "../src/git-mcp.mjs";

test("run list and run view <id> pass with their reading options", () => {
  for (const args of [
    ["run", "list"],
    ["run", "list", "--branch=main", "--limit=5", "--status=failure", "--workflow=ci.yml", "--json=databaseId,conclusion"],
    ["run", "list", "--commit=abc1234", "--event=push", "--created=>=2026-12-01", "--all"],
    ["run", "view", "123456789"],
    ["run", "view", "123456789", "--log-failed"],
    ["run", "view", "123456789", "--job=987", "--log", "--attempt=2", "--verbose", "--exit-status"],
  ]) {
    const r = checkGhArgs(args);
    assert.ok(r.ok, `${args.join(" ")}: ${r.reason}`);
    assert.deepEqual(r.args, args);
  }
});

test("everything else is refused: other commands, writes, other repos, a browser, shaping, short options", () => {
  for (const [args, why] of [
    [["run", "rerun", "1"], /isn't allowed/],
    [["run", "cancel", "1"], /isn't allowed/],
    [["run", "delete", "1"], /isn't allowed/],
    [["run", "watch", "1"], /isn't allowed/],
    [["pr", "merge", "1"], /isn't allowed/],
    [["api", "repos/x/y"], /isn't allowed/],
    [["workflow", "run", "ci.yml"], /isn't allowed/],
    [["run"], /run list/],
    [["run", "list", "--repo=other/repo"], /isn't allowed/],
    [["run", "list", "-R", "other/repo"], /isn't allowed/],
    [["run", "list", "--hostname=evil.example"], /isn't allowed/],
    [["run", "view", "1", "--web"], /isn't allowed/],
    [["run", "view", "1", "--jq=.jobs"], /isn't allowed/],
    [["run", "view", "1", "--template={{.}}"], /isn't allowed/],
    [["run", "list", "-L", "5"], /isn't allowed/],
    [["run", "list", "--limit"], /--limit=<value>/],
    [["run", "list", "--limit=1000"], /from 1 to 100/],
    [["run", "list", "--branch=../x"], /expects a name/],
    [["run", "list", "--branch=-x"], /expects a name/],
    [["run", "list", "--status=bogus"], /expects one of/],
    [["run", "list", "--json=a;b"], /field names/],
    [["run", "list", "extra"], /takes no argument/],
    [["run", "view"], /needs a run id/],
    [["run", "view", "abc"], /numeric id/],
    [["run", "view", "1", "2"], /takes no argument/],
    [["run", "view", "1", "--job=x"], /numeric id/],
    [["run", "list", "--branch=a\nb"], /control character/],
  ]) {
    const r = checkGhArgs(args);
    assert.equal(r.ok, false, args.join(" "));
    assert.match(r.reason, why, args.join(" "));
  }
});

test("gh's environment: PATH's absolute folders, its sign-in and config, fixed values; nothing else", () => {
  const env = ghEnv({ PATH: "/usr/bin:relative:/opt/bin", HOME: "/srv/someone", GH_TOKEN: "t", GH_CONFIG_DIR: "/c",
    GIT_DIR: "/evil", GIT_CONFIG_GLOBAL: "/evil", GH_REPO: "other/repo", GH_BROWSER: "sh", LD_PRELOAD: "/x.so",
    AWS_SECRET_ACCESS_KEY: "s" });
  assert.equal(env.PATH, ["/usr/bin", "/opt/bin"].join(process.platform === "win32" ? ";" : ":"));
  assert.equal(env.HOME, "/srv/someone");
  assert.equal(env.GH_TOKEN, "t");
  assert.equal(env.GH_CONFIG_DIR, "/c");
  for (const k of ["GIT_DIR", "GIT_CONFIG_GLOBAL", "GH_REPO", "GH_BROWSER", "LD_PRELOAD", "AWS_SECRET_ACCESS_KEY"]) {
    assert.equal(env[k], undefined, k);
  }
  assert.equal(env.GH_PROMPT_DISABLED, "1");
  assert.equal(env.GH_PAGER, "cat");
  assert.equal(env.NO_COLOR, "1");
});

test("resolveGh looks on PATH's absolute folders only", () => {
  const seen = [];
  const found = resolveGh({ PATH: ".:bin:/usr/local/bin:/usr/bin" }, { platform: "linux",
    exists: (f) => { seen.push(f); return f === "/usr/bin/gh"; } });
  assert.equal(found, "/usr/bin/gh");
  assert.deepEqual(seen, ["/usr/local/bin/gh", "/usr/bin/gh"]);
  assert.equal(resolveGh({ PATH: "." }, { platform: "linux", exists: () => true }), null);
});

test("runReadOnlyGh runs the checked call in the view, by gh's full path; refusals and failures say so", async () => {
  const calls = [];
  const exec = async (argv, o) => {
    calls.push({ argv, o });
    if (argv.includes("999")) return { code: 1, stdout: "", stderr: "run 999 not found", cut: false, timedOut: false };
    if (argv.includes("--log")) return { code: 0, stdout: "x".repeat(10), stderr: "", cut: true, timedOut: false };
    return { code: 0, stdout: "completed\tsuccess\tCI\n", stderr: "", cut: false, timedOut: false };
  };
  const at = { dir: "/view", env: { PATH: "/usr/bin", HOME: "/h" }, exec, gh: "/usr/bin/gh" };
  const ok = await runReadOnlyGh({ args: ["run", "list", "--limit=1"] }, at);
  assert.deepEqual(ok, { refused: false, isError: false, text: "completed\tsuccess\tCI\n" });
  assert.deepEqual(calls[0].argv, ["run", "list", "--limit=1"]);
  assert.equal(calls[0].o.git, "/usr/bin/gh");
  assert.equal(calls[0].o.cwd, "/view");
  assert.equal(calls[0].o.timeoutMs, GH_TIMEOUT_MS);
  assert.equal(calls[0].o.env.HOME, "/h");
  const missing = await runReadOnlyGh({ args: ["run", "view", "999"] }, at);
  assert.equal(missing.isError, true);
  assert.match(missing.text, /run 999 not found\n\[gh exited 1\]/);
  assert.match((await runReadOnlyGh({ args: ["run", "view", "1", "--log"] }, at)).text, /output cut at/);
  const refused = await runReadOnlyGh({ args: ["run", "rerun", "1"] }, at);
  assert.equal(refused.refused, true);
  assert.ok(refused.text.endsWith(GH_HINT));
  assert.equal(calls.length, 3, "a refused call runs nothing");
  const none = await runReadOnlyGh({ args: ["run", "list"] }, { ...at, gh: null });
  assert.match(none.text, /gh isn't installed/);
});

test("the git server routes `gh` to its runner with the view and the gh it found", async () => {
  const seen = [];
  const s = createGitMcp({ dir: "/view", env: { PATH: "/bin" }, gh: "/bin/gh",
    run: async () => { throw new Error("git should not run"); },
    runGh: async (call, o) => { seen.push({ call, o }); return { isError: false, text: "ok" }; } });
  const ok = await s.handle({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "gh", arguments: { args: ["run", "list"] } } });
  assert.deepEqual(ok.result, { content: [{ type: "text", text: "ok" }], isError: false });
  assert.deepEqual(seen[0].call, { args: ["run", "list"] });
  assert.equal(seen[0].o.dir, "/view");
  assert.equal(seen[0].o.gh, "/bin/gh");
  const extra = await s.handle({ jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "gh", arguments: { args: ["run", "list"], repo: "x/y" } } });
  assert.equal(extra.result.isError, true);
  assert.equal(seen.length, 1);
});
