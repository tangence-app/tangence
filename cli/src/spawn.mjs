// Starting an agent process (brief step 4): `spawn(bin, argv, {cwd, detached: true, stdio: ["pipe", outFd, outFd]})`,
// never a shell, the prompt written to stdin and stdin closed, `unref()` so the agent outlives the connector.
// The agent gets the connector's environment minus every TANGENCE_* variable.
import fs from "node:fs";
import { spawn as nodeSpawn } from "node:child_process";

/**
 * What a session that started the connector leaves in its environment, which a headless agent must not inherit:
 * - TANGENCE_* (paths and lane settings);
 * - T3CODE_THREAD_ID: the work skill reads it as "T3 Code made this worktree" (review 05 #2);
 * - a Claude Code session's markers and its messaging socket and token (`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`,
 *   `CLAUDE_CODE_MESSAGING_TOKEN`, …): `claude -p` would believe it runs nested in that session, and the token is
 *   that session's, not the agent's;
 * - a Codex shell's sandbox markers (`CODEX_SANDBOX`, `CODEX_SANDBOX_NETWORK_DISABLED`) and thread id.
 * The owner's own settings stay: CLAUDE_CONFIG_DIR, CLAUDE_CODE_USE_*, ANTHROPIC_*, CODEX_HOME, T3CODE_HOME and the like.
 */
const SESSION_VARS = [
  /^TANGENCE_/i,
  /^T3CODE_THREAD_ID$/i,
  /^CLAUDECODE$/i,
  /^CLAUDE_(PID|EFFORT|PROJECT_DIR|ENV_FILE|AGENT_SDK_VERSION)$/i,
  /^CLAUDE_CODE_(ENTRYPOINT|EXECPATH|SSE_PORT|SESSION_\w+|MESSAGING_\w+|CHILD_\w+)$/i,
  /^CODEX_(SANDBOX\w*|THREAD_ID)$/i,
];

export function agentEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && !SESSION_VARS.some((re) => re.test(k))) out[k] = v;
  }
  return out;
}

const SHIM_EXT = /\.(cmd|bat)$/i;
const SCRIPT_EXT = /\.(c|m)?js$/i;

/**
 * What an npm `.cmd`/`.bat` shim on Windows runs, read from the shim itself: `{bin, args}` (a `.exe` target alone, a
 * script target with `node`: the shim's own `node.exe` when one sits beside it, else this Node), or null when the
 * shim names no target that exists. Node refuses to spawn a `.cmd` without a shell (EINVAL), and a shell would
 * re-parse the arguments, so the connector starts the shim's target directly. The target path is the last quoted
 * `%dp0%\…` (cmd-shim) or `%~dp0\…` (older shims) in the file that isn't `node.exe`.
 */
export function shimTarget(file, { readFile = fs.readFileSync, exists = fs.existsSync, execPath = process.execPath } = {}) {
  let text;
  try { text = String(readFile(file, "utf8")); } catch { return null; }
  const cut = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
  if (cut <= 0) return null;
  const dir = file.slice(0, cut);
  const sep = file[cut];
  const join = (rel) => [dir, ...rel.split(/[\\/]+/).filter(Boolean)].join(sep);
  const rel = [...text.matchAll(/"%(?:dp0%|~dp0)([^"%]+)"/g)].map((m) => m[1])
    .filter((r) => !/^[\\/]*node(\.exe)?$/i.test(r)).at(-1);
  if (!rel) return null;
  const target = join(rel);
  if (!exists(target)) return null;
  if (/\.exe$/i.test(target)) return { bin: target, args: [] };
  if (!SCRIPT_EXT.test(target)) return null;
  const ownNode = join("node.exe");
  return { bin: exists(ownNode) ? ownNode : execPath, args: [target] };
}

/**
 * The command to start for `bin args`, never through a shell: on Windows a `.cmd`/`.bat` shim becomes its target
 * (`shimTarget`), or null when it can't be resolved (the caller then reports the agent unavailable). Anything else
 * runs as is.
 */
export function launchCommand(bin, args = [], { platform = process.platform, ...shimOpts } = {}) {
  if (platform !== "win32" || !SHIM_EXT.test(String(bin))) return { bin, args };
  const t = shimTarget(bin, shimOpts);
  return t ? { bin: t.bin, args: [...t.args, ...args] } : null;
}

/**
 * Spawns `bin argv` detached with stdout and stderr appended to `outPath` (created 0600). Resolves the
 * ChildProcess once it has started (it has a pid); rejects with `{code: "spawn_failed", cause}` when the binary
 * can't start. The caller keeps the child to watch its `exit`; the parent's copy of the output fd is closed.
 */
export function spawnDetached({ bin, argv = [], cwd, input = "", outPath, env = process.env, spawn = nodeSpawn,
  platform = process.platform }) {
  return new Promise((resolve, reject) => {
    const cmd = launchCommand(bin, argv, { platform });
    if (!cmd) {
      reject(Object.assign(new Error("spawn_failed"), { code: "spawn_failed", cause: new Error("unresolved_shim") }));
      return;
    }
    const outFd = fs.openSync(outPath, "a", 0o600);
    try { fs.fchmodSync(outFd, 0o600); } catch { /* not supported everywhere */ }
    let child;
    try {
      child = spawn(cmd.bin, cmd.args, {
        cwd, detached: true, stdio: ["pipe", outFd, outFd], env: agentEnv(env), shell: false, windowsHide: true,
      });
    } catch (cause) {
      fs.closeSync(outFd);
      reject(Object.assign(new Error("spawn_failed"), { code: "spawn_failed", cause }));
      return;
    }
    let settled = false;
    child.once("error", (cause) => {
      if (settled) return;
      settled = true;
      try { fs.closeSync(outFd); } catch { /* closed */ }
      reject(Object.assign(new Error("spawn_failed"), { code: "spawn_failed", cause }));
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      try { fs.closeSync(outFd); } catch { /* closed */ }
      child.stdin.on("error", () => {}); // EPIPE when the agent exits before reading
      child.stdin.end(input);
      child.unref();
      resolve(child);
    });
  });
}

/** True while `pid` is a live process (EPERM means alive but not ours). */
export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/**
 * Sends `signal` to the process group of a detached agent (POSIX), else to the pid. Returns false when the process
 * is already gone.
 */
export function signalAgent(pid, signal, { platform = process.platform } = {}) {
  try {
    process.kill(platform === "win32" ? pid : -pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}
