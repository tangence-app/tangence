// Helpers shared by the Claude Code and Codex adapters: finding the agent's binary, running its read-only commands
// (`--version`, `mcp list`, `features list`) with a timeout, recognising the Tangence MCP server, and the test-only
// strict-MCP switch.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { agentEnv, launchCommand } from "../spawn.mjs";

export const TANGENCE_MCP_URL = "https://mcp.tangence.app/mcp";
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** True when `value` is the Tangence MCP endpoint (https, that host, path /mcp; a trailing slash or query is fine). */
export function isTangenceMcpUrl(value) {
  let u;
  try { u = new URL(String(value)); } catch { return false; }
  return u.protocol === "https:" && u.hostname === "mcp.tangence.app" && u.pathname.replace(/\/+$/, "") === "/mcp";
}

function isExecutable(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The agent's binary: `name` on the environment's PATH, else one of `fallbacks` (paths under the user's home,
 * relative to `env.HOME`: a service manager's PATH often lacks ~/.local/bin). Null when none is there.
 */
export function findBin(name, { env = process.env, fallbacks = [], platform = process.platform } = {}) {
  // Windows: only what the connector can start without a shell (an .exe, or a .cmd/.bat shim it resolves).
  const exts = platform === "win32"
    ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter((e) => /^\.(exe|cmd|bat)$/i.test(e)) : [""];
  for (const dir of String(env.PATH ?? "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const file = path.join(dir, name + ext);
      if (isExecutable(file)) return file;
    }
  }
  const home = env.HOME ?? env.USERPROFILE;
  if (home && path.isAbsolute(home)) {
    for (const rel of fallbacks) {
      for (const ext of platform === "win32" ? ["", ...exts] : [""]) {
        const file = path.join(home, rel + ext);
        if (isExecutable(file)) return file;
      }
    }
  }
  return null;
}

/**
 * Runs `bin args` (never a shell; a Windows `.cmd` shim runs its target, see spawn.mjs `launchCommand`) and resolves
 * `{code, stdout, stderr, timedOut}`; `code` is null when it couldn't start or was killed. Output is capped at
 * `maxBytes`. Never rejects.
 */
export function capture(bin, args, { env = process.env, cwd, timeoutMs = 12_000, maxBytes = 1 << 20,
  platform = process.platform } = {}) {
  return new Promise((resolve) => {
    const cmd = launchCommand(bin, args, { platform });
    if (!cmd) {
      resolve({ code: null, stdout: "", stderr: "", timedOut: false });
      return;
    }
    let child;
    try {
      child = execFile(cmd.bin, cmd.args, {
        env: agentEnv(env), cwd, timeout: timeoutMs, maxBuffer: maxBytes, windowsHide: true, shell: false,
        encoding: "utf8",
      }, (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout, stderr, timedOut: false });
        const timedOut = Boolean(err.killed && err.signal);
        resolve({ code: Number.isInteger(err.code) ? err.code : null, stdout: stdout ?? "", stderr: stderr ?? "", timedOut });
      });
    } catch {
      resolve({ code: null, stdout: "", stderr: "", timedOut: false });
      return;
    }
    child.stdin?.end();
  });
}

/** The first dotted version number in a `--version` line ("2.1.332 (Claude Code)", "codex-cli 0.174.0"). */
export function parseVersion(text) {
  const m = /\b(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]{1,32})?)\b/.exec(String(text));
  return m ? m[1] : null;
}

/** `value` when it is a fixed code (`^[a-z][a-z0-9_]{0,63}$`), else null. */
export function asCode(value) {
  return typeof value === "string" && CODE_RE.test(value) ? value : null;
}

/**
 * The lane's test-only switch (brief 05, step 1): honoured only with `TANGENCE_TEST_STRICT_MCP=1` and a
 * `TANGENCE_HOME` that is set and isn't the default `~/.tangence`, so a real machine can't trip it by accident.
 */
export function strictMcpRequested(env = process.env, homedir = os.homedir) {
  if (env.TANGENCE_TEST_STRICT_MCP !== "1") return false;
  const home = env.TANGENCE_HOME;
  if (typeof home !== "string" || !home.trim() || !path.isAbsolute(home)) return false;
  const defaults = [env.HOME, env.USERPROFILE, homedir()].filter((h) => typeof h === "string" && h)
    .map((h) => path.resolve(h, ".tangence"));
  return !defaults.includes(path.resolve(home));
}

/** A path next to the run's output file: `runs/<id>.out` → `runs/<id>.<ext>`. */
export function siblingPath(outPath, ext) {
  return outPath.replace(/\.out$/, "") + `.${ext}`;
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
