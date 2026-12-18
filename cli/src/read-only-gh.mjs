// Read-only CI for a cleanup run on Claude Code (2.7.1): the `gh` tool of the `tangence-git` server (git-mcp.mjs). A
// failing-test task can close once the default branch's CI passes that suite after a fix, and only CI says so. Codex
// and T3 Code run the same two commands in their shell, held by the prompt.
//
// The rules, each a refusal with its reason:
// - two commands only: `run list` and `run view <run id>`; every option is matched exactly against its allowlist,
//   long ones as `--name=value` (short ones and abbreviations are refused);
// - never `--repo`/`-R` or `--hostname`: gh reads the repo from the run's view (its `origin`), so a call reaches only
//   the repo the run is about; never `--web` (a browser), `--jq` or `--template` (their output is ours to shape);
// - gh is found once, on PATH's absolute folders only, and run by its full path with the view as its folder;
// - the environment: PATH's absolute folders, the home folder and gh's own config and token variables (gh signs in
//   with the owner's account, read-only here), the proxy and certificate variables, then fixed values: no prompt, no
//   pager, no colour, no update check. Output is cut at OUTPUT_MAX_BYTES, like git's.
import path from "node:path";
import fs from "node:fs";
import { absolutePath, execGit, OUTPUT_MAX_BYTES, ARGS_MAX, ARG_MAX_CHARS } from "./read-only-git.mjs";

export const GH_TOOL = "gh";
export const GH_TIMEOUT_MS = 60_000;

const num = (max) => (v) => (/^\d{1,6}$/.test(v) && Number(v) >= 1 && Number(v) <= max ? null
  : `expects a number from 1 to ${max}`);
const id = (v) => (/^\d{1,20}$/.test(v) ? null : "expects a numeric id");
const word = (v) => (/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(v) && !v.split("/").includes("..") ? null
  : "expects a name (letters, digits, . _ / -)");
const sha = (v) => (/^[0-9a-f]{7,64}$/i.test(v) ? null : "expects a commit sha");
const date = (v) => (/^[<>]?=?\d{4}-\d{2}-\d{2}(\.\.[<>]?=?\d{4}-\d{2}-\d{2})?$/.test(v) || /^\d{4}-\d{2}-\d{2}\.\.\*$/.test(v)
  ? null : "expects a date (2026-12-01, >=2026-12-01 or 2026-12-01..2026-12-18)");
const fields = (v) => (/^[A-Za-z]+(,[A-Za-z]+){0,30}$/.test(v) ? null : "expects field names, comma separated");
const STATUSES = ["queued", "completed", "in_progress", "requested", "waiting", "pending", "action_required",
  "cancelled", "failure", "neutral", "skipped", "stale", "startup_failure", "success", "timed_out"];
const status = (v) => (STATUSES.includes(v) ? null : `expects one of ${STATUSES.join(", ")}`);

/** Per command: `opts` (a flag, or `--name=` with its value check) and `id` (run view's run id, required). */
export const GH_COMMANDS = Object.freeze({
  "run list": {
    opts: { "--all": true, "--branch=": word, "--workflow=": word, "--status=": status, "--limit=": num(100),
      "--commit=": sha, "--event=": word, "--created=": date, "--user=": word, "--json=": fields },
    id: false,
  },
  "run view": {
    opts: { "--log": true, "--log-failed": true, "--verbose": true, "--exit-status": true, "--job=": id,
      "--attempt=": num(100), "--json=": fields },
    id: true,
  },
});

export const GH_HINT = "Read-only CI: [\"run\", \"list\", \"--branch=main\", \"--limit=5\"] or [\"run\", \"view\", "
  + "\"<run id>\", \"--log-failed\"]; long options as --name=value.";

/** Checks one call's arguments: `{ok: true, args}` (gh's argv) or `{ok: false, reason}`. */
export function checkGhArgs(args) {
  const no = (reason) => ({ ok: false, reason });
  if (!Array.isArray(args) || args.length < 2) return no("a command is `run list` or `run view <run id>`");
  if (args.length > ARGS_MAX) return no(`more than ${ARGS_MAX} arguments`);
  for (const a of args) {
    if (typeof a !== "string") return no("every argument is a string");
    if (a.length > ARG_MAX_CHARS) return no("an argument is too long");
    if (/[\u0000-\u001f\u007f]/.test(a)) return no("an argument holds a control character");
  }
  const command = `${args[0]} ${args[1]}`;
  if (!Object.hasOwn(GH_COMMANDS, command)) return no(`${JSON.stringify(command.slice(0, 80))} isn't allowed`);
  const spec = GH_COMMANDS[command];
  const out = [args[0], args[1]];
  let runId = null;
  for (const a of args.slice(2)) {
    if (a.startsWith("-")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq + 1);
      const check = spec.opts[name];
      if (eq < 0 && check !== true) {
        return no(typeof spec.opts[`${a}=`] === "function" ? `${a} takes its value as ${a}=<value>`
          : `option ${JSON.stringify(a.slice(0, 80))} isn't allowed for ${command}`);
      }
      if (eq >= 0) {
        if (typeof check !== "function") return no(`option ${JSON.stringify(a.slice(0, eq))} isn't allowed for ${command}`);
        const why = check(a.slice(eq + 1));
        if (why) return no(`${a.slice(0, eq)} ${why}`);
      }
      out.push(a);
      continue;
    }
    if (!spec.id || runId !== null) return no(`${command} takes no argument ${JSON.stringify(a.slice(0, 80))}`);
    const why = id(a);
    if (why) return no(`the run id ${why}`);
    runId = a;
    out.push(a);
  }
  if (spec.id && runId === null) return no("run view needs a run id (from run list)");
  return { ok: true, args: out };
}

/** gh's full path on PATH's absolute folders (`gh`, or `gh.exe` on Windows), or null. */
export function resolveGh(env = process.env, { platform = process.platform, exists = isExecutable } = {}) {
  const win = platform === "win32";
  const dirs = absolutePath(env.PATH ?? env.Path, win ? { delimiter: ";", isAbsolute: path.win32.isAbsolute }
    : { delimiter: ":", isAbsolute: path.posix.isAbsolute });
  for (const d of dirs) {
    const file = (win ? path.win32 : path.posix).join(d, win ? "gh.exe" : "gh");
    if (exists(file)) return file;
  }
  return null;
}

function isExecutable(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The variables gh may read from the agent's environment: its sign-in and config, the home folder, the network. */
export const GH_PASS = Object.freeze(["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot",
  "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "GH_CONFIG_DIR", "GH_TOKEN", "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_HOST", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY",
  "http_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"]);

/** gh's environment, built from `env`'s PATH (absolute folders) and GH_PASS, then fixed values. */
export function ghEnv(env = process.env) {
  const out = {};
  const key = typeof env.PATH === "string" ? "PATH" : typeof env.Path === "string" ? "Path" : null;
  if (key) out[key] = absolutePath(env[key]).join(path.delimiter);
  for (const k of GH_PASS) if (typeof env[k] === "string") out[k] = env[k];
  return Object.assign(out, {
    GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1", GH_SPINNER_DISABLED: "1",
    GH_PAGER: "cat", PAGER: "cat", NO_COLOR: "1", CLICOLOR: "0", GIT_TERMINAL_PROMPT: "0",
  });
}

/**
 * One tool call: checks `args`, runs gh in `dir` (the view, whose `origin` names the repo), and answers
 * `{refused, text, isError}`. `gh`: its full path (`resolveGh`), null when not installed.
 */
export async function runReadOnlyGh({ args }, { dir, env = process.env, exec = execGit, gh = null } = {}) {
  const checked = checkGhArgs(args);
  if (!checked.ok) return { refused: true, isError: true, text: `Refused: ${checked.reason}. ${GH_HINT}` };
  if (typeof gh !== "string" || !path.isAbsolute(gh)) {
    return { refused: false, isError: true, text: "gh isn't installed on this machine: decide without CI." };
  }
  const r = await exec(checked.args, { env: ghEnv(env), git: gh, cwd: dir, timeoutMs: GH_TIMEOUT_MS });
  if (r.timedOut) return { refused: false, isError: true, text: `gh took over ${GH_TIMEOUT_MS / 1000} s and was stopped.` };
  const parts = [r.stdout];
  if (r.cut) parts.push(`[output cut at ${OUTPUT_MAX_BYTES} bytes: narrow it with --log-failed, --job= or --json=]`);
  const err = r.stderr.trim();
  if (err) parts.push(r.code === 0 ? `[gh said] ${err}` : err);
  if (r.code !== 0) parts.push(`[gh exited ${r.code ?? "without a code"}]`);
  const text = parts.filter((p) => p !== "").join("\n");
  return { refused: false, isError: r.code !== 0, text: text || "(no output)" };
}
