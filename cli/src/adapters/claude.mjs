// The Claude Code adapter (plan R13): a headless `claude -p` session per run, its stream-json output in
// runs/<id>.out, the session fixed before launch (`--session-id uuidv5(run_id)`) so it can be resumed later.
//
// Never `--bare` (it would drop the owner's Pro/Max login); never a shell; the prompt on stdin, then stdin closed.
// The Tangence MCP must be live in the session: a `system/init` line without it cancels the run and fails it with
// `tangence_mcp_missing`.
import path from "node:path";
import { createProcessRuns, defaultFinal } from "./process.mjs";
import { unavailableProbe, uuidv5 } from "./index.mjs";
import { CLAUDE_CODE_CATALOG, HEADLESS_AUTONOMY, pickModel, providerFrom } from "./catalog.mjs";
import {
  capture, findBin, isTangenceMcpUrl, parseVersion, asCode, strictMcpRequested,
} from "./cli-tools.mjs";
import { silentLogger } from "../log.mjs";

export const KIND = "claude_code";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** R10: the autonomy scale as Claude Code permission modes. `ask` has no one to approve: nothing beyond the allowlist. */
export const PERMISSION_MODES = Object.freeze({ ask: "dontAsk", edits: "acceptEdits", auto: "auto", full: "bypassPermissions" });
/**
 * Triage's deny list: no file tool and no shell. Under `dontAsk` the owner's own `allow` rules still apply (say
 * `Bash(git:*)`), so Bash is denied outright; deny rules win over allow rules. Read, Grep, Glob and the Tangence tools
 * stay usable.
 */
export const READ_ONLY_DENY = Object.freeze(["Edit", "Write", "NotebookEdit", "Bash"]);
const DEFAULT_NAMES = Object.freeze(["tangence"]);
export const SUBAGENT_TOOLS = Object.freeze(["Agent", "Task", "Workflow"]);
/** `result.subtype` values Claude Code documents for a failed run; anything else is `result_error`. */
export const RESULT_ERRORS = Object.freeze([
  "error_max_turns", "error_during_execution", "error_max_budget_usd", "error_max_structured_output_retries",
]);
const BIN_FALLBACKS = [".local/bin/claude", ".claude/local/claude", ".npm-global/bin/claude"];

function startError(code) {
  return Object.assign(new Error(code), { code });
}

/** The tool-name prefix Claude Code gives an MCP server's tools: `mcp__<name with other characters as _>`. */
export function mcpToolPrefix(name) {
  return `mcp__${String(name).replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

/**
 * `claude mcp list` → `[{name, tangence, connected}]`. Lines look like `<name>: <url or command> [(HTTP)] - <status>`;
 * a name may hold spaces and colons (`claude.ai Gmail`, `plugin:tangence:tangence`), never ": ".
 */
export function parseMcpList(text) {
  const out = [];
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    const sep = line.indexOf(": ");
    const dash = line.lastIndexOf(" - ");
    if (sep <= 0 || dash <= sep) continue;
    const name = line.slice(0, sep);
    const target = line.slice(sep + 2, dash);
    const status = line.slice(dash + 3);
    out.push({
      name,
      tangence: target.split(/\s+/).some(isTangenceMcpUrl),
      connected: /\bconnected\b/i.test(status) && !/fail|not connected/i.test(status),
    });
  }
  return out;
}

/** True when `system/init` shows a live Tangence server: by the probed name, or any live server with its tools. */
export function tangenceInInit(init, names = []) {
  const servers = Array.isArray(init?.mcp_servers) ? init.mcp_servers : [];
  const tools = Array.isArray(init?.tools) ? init.tools : [];
  // "pending": a server still connecting (MCP_CONNECTION_NONBLOCKING); only a missing or failed one stops the run.
  const live = servers.filter((s) => s && typeof s.name === "string" && (s.status === "connected" || s.status === "pending"));
  return live.some((s) => names.includes(s.name) || tools.includes(`${mcpToolPrefix(s.name)}__start_batch`));
}

/** The session a `continue` run resumes: `resume.session_id`, else the id in `claude_code:<uuid>`. */
export function resumeSessionId(run) {
  const fromResume = run?.resume?.session_id;
  if (typeof fromResume === "string" && UUID_RE.test(fromResume)) return fromResume;
  const key = typeof run?.session_key === "string" ? run.session_key : "";
  const id = key.startsWith(`${KIND}:`) ? key.slice(KIND.length + 1) : "";
  return UUID_RE.test(id) ? id : null;
}

/** How a run works: `triage` (read-only), `plan` (headless plan mode, R9) or `work`. */
export function runMode(run) {
  if (run?.kind === "triage") return "triage";
  return run?.target?.plan_mode === true ? "plan" : "work";
}

/**
 * The argv for a run (R13), pure. `servers`: the Tangence server names from `claude mcp list`; `sessionId`: the new
 * session's id (a first run) — a `continue` run resumes `resumeSessionId(run)` instead (`--resume` alone: Claude Code
 * refuses `--session-id` with `--resume` unless forking). Throws `model_unavailable` / `agent_error` (start codes).
 */
export function claudeArgv(run, { servers = [], sessionId = null, strict = false } = {}) {
  const target = run?.target ?? {};
  const picked = pickModel(CLAUDE_CODE_CATALOG, target);
  if (!picked) throw startError("model_unavailable");
  const argv = [
    "-p", "--output-format", "stream-json", "--verbose",
    "--model", picked.model, "--effort", picked.reasoning,
    "--permission-prompts", "none",
    "--allowedTools", servers.map(mcpToolPrefix).join(","),
  ];
  const deny = [];
  const mode = runMode(run);
  if (mode === "triage") {
    argv.push("--permission-mode", "dontAsk");
    deny.push(...READ_ONLY_DENY);
  } else if (mode === "plan") {
    argv.push("--permission-mode", "plan");
  } else {
    argv.push("--permission-mode", PERMISSION_MODES[target.autonomy] ?? PERMISSION_MODES.ask);
  }
  if (target.use_subagents !== true) deny.push(...SUBAGENT_TOOLS);
  if (deny.length) argv.push("--disallowedTools", deny.join(","));
  if (run?.kind === "continue") {
    const resume = resumeSessionId(run);
    if (!resume) throw startError("agent_error");
    argv.push("--resume", resume);
  } else {
    if (typeof sessionId !== "string" || !UUID_RE.test(sessionId)) throw startError("agent_error");
    argv.push("--session-id", sessionId);
  }
  if (strict) argv.push("--strict-mcp-config");
  return argv;
}

/**
 * One stream-json line → a run event or null (lines are matched by `type`/`subtype`, never by position). `handle`
 * keeps the run's state: `mcpNames`, `planMode`, `sessionId`, `onAbort` in; `abort`, `exitPlan` out.
 */
export function mapClaudeLine(obj, handle = {}) {
  if (obj?.type === "system" && obj.subtype === "init") {
    if (!tangenceInInit(obj, handle.mcpNames ?? [])) {
      if (!handle.abort) {
        handle.abort = "tangence_mcp_missing";
        try { handle.onAbort?.(); } catch { /* the run still ends failed */ }
      }
      return { status: "failed", error_code: handle.abort };
    }
    const sid = typeof obj.session_id === "string" && UUID_RE.test(obj.session_id) ? obj.session_id : handle.sessionId;
    if (sid) handle.sessionId = sid;
    return sid
      ? { status: "running", session_key: `${KIND}:${sid}`, external: { session_id: sid } }
      : { status: "running" };
  }
  if (obj?.type === "assistant" && Array.isArray(obj.message?.content)) {
    for (const block of obj.message.content) {
      if (block?.type === "tool_use" && block.name === "ExitPlanMode" && typeof block.input?.plan === "string") {
        handle.exitPlan = block.input.plan;
      }
    }
    return null;
  }
  if (obj?.type === "result") {
    if (handle.abort) return { status: "failed", error_code: handle.abort };
    if (obj.is_error !== true && obj.subtype === "success") {
      if (!handle.planMode) return { status: "succeeded" };
      const text = planText(handle.exitPlan, obj.result);
      return { status: "succeeded", ...(typeof text === "string" && text.trim() ? { plan: text } : {}) };
    }
    const detail = RESULT_ERRORS.includes(obj.subtype) ? obj.subtype : asCode(obj.terminal_reason) ?? "result_error";
    return { status: "failed", error_code: "agent_error", detail_code: detail };
  }
  return null;
}

/**
 * The plan a headless plan-mode run ends with: `ExitPlanMode`'s plan (denied in `-p`, so Claude often closes with a
 * short line like "Plan ready above"), unless the final message is longer (a plan revised after the call).
 */
export function planText(exitPlan, result) {
  const a = typeof exitPlan === "string" && exitPlan.trim() ? exitPlan : null;
  const b = typeof result === "string" && result.trim() ? result : null;
  if (!a) return b;
  if (!b) return a;
  return b.trim().length > a.trim().length ? b : a;
}

/** The end of a run: a missing Tangence server wins over the cancel it caused; else the default rule. */
export function claudeFinal(o) {
  if (o.handle?.abort) return { status: "failed", error_code: o.handle.abort };
  return defaultFinal(o);
}

/**
 * @param {object} [o]
 * @param {object} [o.env]  the connector's environment (the strict-MCP switch reads it; agents get it minus TANGENCE_*)
 * @param {string} [o.bin]  the `claude` binary (default: PATH, then ~/.local/bin/claude…)
 * @param {Function} [o.exec]  `capture`-shaped runner for probe commands (tests)
 */
export function createClaudeAdapter({
  log = silentLogger, env = process.env, bin = null, exec = capture, spawn, pollMs = 250, graceMs = 10_000,
  isRoot = () => typeof process.getuid === "function" && process.getuid() === 0,
} = {}) {
  const runs = createProcessRuns({ mapLine: mapClaudeLine, final: claudeFinal, pollMs, graceMs, log });
  let servers = null; // Tangence server names from the last `claude mcp list`, null before one succeeded
  const resolveBin = () => bin ?? findBin("claude", { env, fallbacks: BIN_FALLBACKS });
  const home = env.HOME ?? env.USERPROFILE;
  const cwd = typeof home === "string" && path.isAbsolute(home) ? home : undefined;

  /**
   * `claude mcp list` → the Tangence servers, or null when it failed. From `dir` (the checkout at start) it also
   * sees the servers added in local or project scope for that checkout, and its `.mcp.json`; the probe runs it from
   * the home folder (user scope), and only the probe's answer is kept for later runs.
   */
  async function readMcp(claude, dir = cwd) {
    const res = await exec(claude, ["mcp", "list"], { env, cwd: dir, timeoutMs: 11_000 });
    if (res.code !== 0) return null;
    return parseMcpList(res.stdout).filter((s) => s.tangence);
  }

  function prepare(handle, { planMode, sessionId, names }) {
    handle.planMode = planMode;
    // Before any `mcp list` (a restarted connector): the name `claude mcp add` gives it; its tools also count.
    handle.mcpNames = names ?? servers ?? DEFAULT_NAMES;
    handle.sessionId = sessionId ?? null;
    handle.onAbort = () => { runs.cancel(handle).catch(() => {}); };
    return handle;
  }

  return {
    kind: KIND,

    async probe() {
      const claude = resolveBin();
      if (!claude) return unavailableProbe(KIND);
      const v = await exec(claude, ["--version"], { env, cwd, timeoutMs: 3_000 });
      const version = v.code === 0 ? parseVersion(v.stdout) : null;
      if (!version) return unavailableProbe(KIND);
      const found = await readMcp(claude);
      if (found) servers = found.map((s) => s.name);
      const autonomy = isRoot() ? HEADLESS_AUTONOMY.filter((l) => l !== "full") : undefined; // refused as root
      return {
        kind: KIND,
        version,
        available: true,
        tangence_mcp: found ? found.some((s) => s.connected) : null,
        providers: [providerFrom(CLAUDE_CODE_CATALOG, { autonomy })],
      };
    },

    async start(run, ctx) {
      const claude = resolveBin();
      if (!claude) throw startError("adapter_unavailable");
      // Listed from the checkout: a server in local or project scope counts. `system/init` has the final word.
      const here = await readMcp(claude, ctx.checkout);
      if (here && here.length === 0) throw startError("tangence_mcp_missing");
      // `mcp list` failed: the probe's names, else the name `claude mcp add` gives it; system/init decides.
      const names = here ? here.map((s) => s.name) : servers ?? DEFAULT_NAMES;
      const first = run.kind !== "continue";
      const sessionId = first ? uuidv5(run.id) : resumeSessionId(run);
      const argv = claudeArgv(run, { servers: names, sessionId, strict: strictMcpRequested(env) });
      const handle = await runs.launch({
        runId: run.id, bin: claude, argv, cwd: ctx.checkout, input: ctx.prompt, outPath: ctx.outPath,
        env: ctx.env ?? env, spawn,
      });
      prepare(handle, { planMode: runMode(run) === "plan", sessionId, names });
      ctx.onSpawn?.({ pid: handle.pid, external: { session_id: sessionId } });
      return {
        external: { session_id: sessionId },
        session_key: `${KIND}:${sessionId}`,
        links: [],
        resume_command: `claude --resume ${sessionId}`,
        handle,
        pid: handle.pid,
      };
    },

    events: (handle) => runs.events(handle),
    cancel: (handle) => runs.cancel(handle),

    async reattach(record, ctx) {
      const handle = runs.adopt(record, { outPath: ctx.outPath });
      const sid = record.external?.session_id;
      return prepare(handle, { planMode: record.plan_headless === true, sessionId: UUID_RE.test(sid ?? "") ? sid : null });
    },

    finish: (record, output) => runs.finishFromOutput(output, {
      planMode: record?.plan_headless === true, mcpNames: servers ?? DEFAULT_NAMES,
    }),
  };
}
