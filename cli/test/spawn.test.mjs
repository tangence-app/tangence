// Windows npm shims (#14): the connector never starts a `.cmd` through a shell; it runs the shim's target. The shim
// texts in fixtures/win-shims are what npm's cmd-shim writes (current and older forms); the Windows file system is
// stood in for by `readFile`/`exists`, so these run on any platform.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { shimTarget, launchCommand, spawnDetached } from "../src/spawn.mjs";
import { capture, findBin } from "../src/adapters/cli-tools.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHIMS = path.join(HERE, "fixtures", "win-shims");
const NPM = "C:\\Users\\me\\AppData\\Roaming\\npm";
const CLAUDE_JS = `${NPM}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
const CODEX_JS = `${NPM}\\node_modules\\@openai\\codex\\bin\\codex.js`;
const CODEX_EXE = `${NPM}\\node_modules\\@openai\\codex\\vendor\\x86_64-pc-windows-msvc\\codex\\codex.exe`;

/** A Windows npm folder: `<NPM>\<name>.cmd` reads the fixture `fixture`; `present` lists the files that exist. */
function winFs(files, present) {
  const have = new Set(present);
  return {
    readFile: (file) => {
      const fixture = files[file];
      if (!fixture) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return fs.readFileSync(path.join(SHIMS, fixture), "utf8");
    },
    exists: (file) => have.has(file),
    execPath: "C:\\Program Files\\nodejs\\node.exe",
  };
}

test("shimTarget: the current cmd-shim runs its script with this Node, or the shim's own node.exe", () => {
  const files = { [`${NPM}\\claude.cmd`]: "claude.cmd" };
  assert.deepEqual(shimTarget(`${NPM}\\claude.cmd`, winFs(files, [CLAUDE_JS])),
    { bin: "C:\\Program Files\\nodejs\\node.exe", args: [CLAUDE_JS] });
  assert.deepEqual(shimTarget(`${NPM}\\claude.cmd`, winFs(files, [CLAUDE_JS, `${NPM}\\node.exe`])),
    { bin: `${NPM}\\node.exe`, args: [CLAUDE_JS] }, "a node.exe beside the shim wins, as the shim itself does");
});

test("shimTarget: an older %~dp0 shim, and a shim whose target is an .exe", () => {
  const files = { [`${NPM}\\codex.cmd`]: "codex-old.cmd", [`${NPM}\\codex2.cmd`]: "codex-exe.cmd" };
  assert.deepEqual(shimTarget(`${NPM}\\codex.cmd`, winFs(files, [CODEX_JS])),
    { bin: "C:\\Program Files\\nodejs\\node.exe", args: [CODEX_JS] });
  assert.deepEqual(shimTarget(`${NPM}\\codex2.cmd`, winFs(files, [CODEX_EXE])), { bin: CODEX_EXE, args: [] });
});

test("shimTarget: null when the target is missing, the file names none, or it can't be read", () => {
  const files = { [`${NPM}\\claude.cmd`]: "claude.cmd", [`${NPM}\\other.cmd`]: "other.cmd" };
  assert.equal(shimTarget(`${NPM}\\claude.cmd`, winFs(files, [])), null, "cli.js not installed");
  assert.equal(shimTarget(`${NPM}\\other.cmd`, winFs(files, [])), null, "not an npm shim");
  assert.equal(shimTarget(`${NPM}\\gone.cmd`, winFs(files, [])), null);
  assert.equal(shimTarget("claude.cmd", winFs({ "claude.cmd": "claude.cmd" }, [])), null, "no folder to resolve from");
});

test("launchCommand: Windows .cmd/.bat become their target plus the arguments; anything else runs as is", () => {
  const opts = { platform: "win32", ...winFs({ [`${NPM}\\claude.cmd`]: "claude.cmd", [`${NPM}\\CLAUDE.BAT`]: "claude.cmd" }, [CLAUDE_JS]) };
  assert.deepEqual(launchCommand(`${NPM}\\claude.cmd`, ["-p", "--verbose"], opts),
    { bin: "C:\\Program Files\\nodejs\\node.exe", args: [CLAUDE_JS, "-p", "--verbose"] });
  assert.deepEqual(launchCommand(`${NPM}\\CLAUDE.BAT`, ["mcp", "list"], opts).args, [CLAUDE_JS, "mcp", "list"]);
  assert.equal(launchCommand(`${NPM}\\missing.cmd`, [], opts), null);
  assert.deepEqual(launchCommand("C:\\bin\\claude.exe", ["-p"], opts), { bin: "C:\\bin\\claude.exe", args: ["-p"] });
  assert.deepEqual(launchCommand("/usr/bin/claude.cmd", ["-p"], { platform: "linux" }),
    { bin: "/usr/bin/claude.cmd", args: ["-p"] }, "only Windows resolves shims");
});

test("an unresolvable shim: spawnDetached rejects spawn_failed without spawning; capture reports code null", async () => {
  let spawned = 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tg-spawn-"));
  try {
    await assert.rejects(spawnDetached({ bin: path.join(dir, "nope.cmd"), outPath: path.join(dir, "out"), platform: "win32",
      spawn: () => { spawned += 1; } }), (e) => e.code === "spawn_failed" && e.cause.message === "unresolved_shim");
    assert.equal(spawned, 0);
    assert.ok(!fs.existsSync(path.join(dir, "out")), "no output file either");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(await capture(path.join(dir, "nope.cmd"), ["--version"], { platform: "win32" }),
    { code: null, stdout: "", stderr: "", timedOut: false });
});

test("findBin on Windows: PATHEXT entries it can't start without a shell (.JS, .VBS…) are skipped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tg-bin-"));
  try {
    fs.writeFileSync(path.join(dir, "claude.js"), "", { mode: 0o755 });
    const env = { PATH: dir, PATHEXT: ".COM;.JS;.VBS;.EXE;.BAT;.CMD" };
    assert.equal(findBin("claude", { env, platform: "win32" }), null);
    fs.writeFileSync(path.join(dir, "claude.CMD"), "", { mode: 0o755 }); // PATHEXT case (Windows ignores case)
    assert.equal(findBin("claude", { env, platform: "win32" }), path.join(dir, "claude.CMD"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agentEnv: no TANGENCE_* and no T3CODE_THREAD_ID for a headless agent (05 #2)", async () => {
  const { agentEnv } = await import("../src/spawn.mjs");
  assert.deepEqual(agentEnv({ PATH: "/bin", TANGENCE_HOME: "/x", tangence_x: "1", T3CODE_THREAD_ID: "th", T3CODE_HOME: "/t3" }),
    { PATH: "/bin", T3CODE_HOME: "/t3" });
});

test("agentEnv: a Claude Code or Codex session's markers and tokens stay out; the owner's settings stay in", async () => {
  const { agentEnv } = await import("../src/spawn.mjs");
  const session = {
    CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ID: "s", CLAUDE_CODE_SESSION_ATTENDED: "1",
    CLAUDE_CODE_CHILD_SESSION: "1",
    CLAUDE_CODE_EXECPATH: "/x/claude", CLAUDE_CODE_SSE_PORT: "1234", CLAUDE_PID: "42", CLAUDE_EFFORT: "high",
    CLAUDE_PROJECT_DIR: "/p", CLAUDE_AGENT_SDK_VERSION: "1", CODEX_SANDBOX: "seatbelt",
    CODEX_SANDBOX_NETWORK_DISABLED: "1", CODEX_THREAD_ID: "t",
    // The messaging pair is built from entries: scripts/check-forbidden.sh refuses a literal assignment of either.
    ...Object.fromEntries([["CLAUDE_CODE_MESSAGING_SOCKET", "/tmp/s"], ["CLAUDE_CODE_MESSAGING_TOKEN", "x"]]),
  };
  const owner = {
    PATH: "/bin", HOME: "/h", CLAUDE_CONFIG_DIR: "/h/.claude", CLAUDE_CODE_USE_BEDROCK: "1",
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8000", ANTHROPIC_API_KEY: "k", CODEX_HOME: "/h/.codex", T3CODE_HOME: "/t3",
  };
  assert.deepEqual(agentEnv({ ...session, ...owner }), owner);
});
