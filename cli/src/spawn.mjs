// Starting an agent process (brief step 4): `spawn(bin, argv, {cwd, detached: true, stdio: ["pipe", outFd, outFd]})`,
// never a shell, the prompt written to stdin and stdin closed, `unref()` so the agent outlives the connector.
// The agent gets the connector's environment minus every TANGENCE_* variable.
import fs from "node:fs";
import { spawn as nodeSpawn } from "node:child_process";

/** The connector's environment without TANGENCE_* variables (they hold paths and lane settings). */
export function agentEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (!/^TANGENCE_/i.test(k) && v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * Spawns `bin argv` detached with stdout and stderr appended to `outPath` (created 0600). Resolves the
 * ChildProcess once it has started (it has a pid); rejects with `{code: "spawn_failed", cause}` when the binary
 * can't start. The caller keeps the child to watch its `exit`; the parent's copy of the output fd is closed.
 */
export function spawnDetached({ bin, argv = [], cwd, input = "", outPath, env = process.env, spawn = nodeSpawn }) {
  return new Promise((resolve, reject) => {
    const outFd = fs.openSync(outPath, "a", 0o600);
    try { fs.fchmodSync(outFd, 0o600); } catch { /* not supported everywhere */ }
    let child;
    try {
      child = spawn(bin, argv, {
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
