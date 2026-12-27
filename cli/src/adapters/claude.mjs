// The Claude Code adapter (plan R13): a headless `claude -p` session per run, its stream-json output in
// runs/<id>.out, the session fixed before launch (`--session-id uuidv5(run_id)`) so it can be resumed later.
//
// Never `--bare` (it would drop the owner's Pro/Max login); never a shell; the prompt on stdin, then stdin closed.
// The Tangence MCP must be live in the session: a `system/init` line without it cancels the run and fails it with
// `tangence_mcp_missing`.
import path from "node:path";
import { createProcessRuns, defaultFinal } from "./process.mjs";
import { throwIfCancelled, unavailableProbe, uuidv5 } from "./index.mjs";
import { CLAUDE_CODE_CATALOG, HEADLESS_AUTONOMY, pickModel, providerFrom } from "./catalog.mjs";
import {
  capture, distinctNames, findBin, isTangenceMcpUrl, parseVersion, asCode, strictMcpRequested, TRUSTED_NAME_RE,
} from "./cli-tools.mjs";
import { silentLogger } from "../log.mjs";
import { runLimits } from "../prompt.mjs";
import { sessionName } from "../session-name.mjs";

export const KIND = "claude_code";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** R10: the autonomy scale as Claude Code permission modes. `ask` has no one to approve: nothing beyond the allowlist. */
export const PERMISSION_MODES = Object.freeze({ ask: "dontAsk", edits: "acceptEdits", auto: "auto", full: "bypassPermissions" });
export const SUBAGENT_TOOLS = Object.freeze(["Agent", "Task", "Workflow"]);
/**
 * Tools a read-only run (triage, cleanup) never gets: no file write and no subagent (whatever `use_subagents` says).
 * It has the rest, a shell included, and its prompt holds it to reading (prompt.mjs `readLine`).
 */
export const READ_ONLY_DENY = Object.freeze(["Edit", "Write", "NotebookEdit", ...SUBAGENT_TOOLS]);
const DEFAULT_NAMES = Object.freeze(["tangence"]);
/** `result.subtype` values Claude Code documents for a failed run; anything else is `result_error`. */
export const RESULT_ERRORS = Object.freeze([
  "error_max_turns", "error_during_execution", "error_max_budget_usd", "error_max_structured_output_retries",
]);
const BIN_FALLBACKS = [".local/bin/claude", ".claude/local/claude", ".npm-global/bin/claude"];
/**
 * `claude mcp list` and `mcp get` connect to every server they print, to show its status, and wait up to 30 s for a
 * slow one. A start reads only what the config says (names, targets, scopes), so it gives each connection 1 ms
 * (`MCP_TIMEOUT`, documented in Claude Code's environment variables): the same lines, without the wait. Only for
 * these reads, never for the agent's own session; whether Tangence is live there is `system/init`'s to say.
 */
const CONFIG_ONLY = Object.freeze({ MCP_TIMEOUT: "1" });

function startError(code, detail = null) {
  return Object.assign(new Error(code), { code, ...(detail ? { detail_code: detail } : {}) });
}

/** The tool-name prefix Claude Code gives an MCP server's tools: `mcp__<name with other characters as _>`. */
export function mcpToolPrefix(name) {
  return `mcp__${String(name).replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

/**
 * `claude mcp list` → `[{name, target, transport, url, tangence, connected}]`. Lines look like
 * `<name>: <url> (HTTP) - <status>` or `<name>: <command> <args…> - <status>`; a name may hold spaces and colons
 * (`claude.ai Gmail`, `plugin:tangence:tangence`), never ": ". The text is not proof of anything: a stdio server's
 * args are printed as they are (newlines as spaces), so a config can make its line read like an HTTP one.
 * `transport` is `http`, `sse` or `stdio`; `tangence`: an HTTP server on the Tangence URL, or a stdio bridge
 * (`mcp-remote` and the like) with that URL among its args.
 */
export function parseMcpList(text) {
  const out = [];
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    const sep = line.indexOf(": ");
    const dash = line.lastIndexOf(" - ");
    if (sep <= 0 || dash <= sep) continue;
    const name = line.slice(0, sep);
    if (/[\u0000-\u001f\u007f]/.test(name) || /^[├└│]/.test(name)) continue; // a warning's continuation
    const target = line.slice(sep + 2, dash);
    const status = line.slice(dash + 3);
    const m = / \((HTTP|SSE)\)$/.exec(target);
    const transport = m ? m[1].toLowerCase() : "stdio";
    const url = m ? target.slice(0, m.index) : null;
    out.push({
      name,
      target,
      transport,
      url,
      tangence: transport === "http" ? isTangenceMcpUrl(url)
        : transport === "stdio" && target.split(/\s+/).some(isTangenceMcpUrl),
      connected: /\bconnected\b/i.test(status) && !/fail|not connected/i.test(status),
    });
  }
  return out;
}

/**
 * `claude mcp get <name>` → `{scope, type, url, headers}`, or null when a field shows up twice (a config's env or
 * args written to look like one of them) or the type is missing. Output: `<name>:`, then `  Scope: …`,
 * `  Status: …`, `  Type: http|stdio|sse`, `  URL: …` or `  Command: …` / `  Args: …`, `  Environment:` and its
 * lines; an HTTP server's `  Headers:` (one indented line each, `headers: true`) and `  OAuth: …`, but not a
 * `headersHelper` (Claude Code 2.1.332): a clean `get` doesn't prove a server sends no credentials of its own.
 */
export function parseMcpGet(text) {
  const out = { scope: null, type: null, url: null, headers: false };
  for (const raw of String(text).split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (/^ {2}Headers:/.test(line)) out.headers = true;
    const m = /^ {2}(Scope|Type|URL): ?(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (out[key] !== null) return null;
    out[key] = m[2].trim();
  }
  return out.type ? out : null;
}

/**
 * The official plugin (the README's first install path: `/plugin marketplace add tangence-app/tangence`, then
 * `/plugin install tangence@tangence`). Its `.mcp.json` defines the HTTP server `tangence`, which Claude Code lists
 * as `plugin:tangence:tangence` (tools `mcp__plugin_tangence_tangence__…`).
 */
export const OFFICIAL_PLUGIN = Object.freeze({
  server: "plugin:tangence:tangence", id: "tangence@tangence", marketplace: "tangence", repo: "tangence-app/tangence",
});

const parseJsonArray = (text) => {
  try {
    const v = JSON.parse(String(text));
    return Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : null;
  } catch { return null; }
};

/**
 * True when `claude plugin list --json` and `claude plugin marketplace list --json` (2.1.332, read from the
 * checkout, so a repo's own settings count) show the official plugin: every `tangence@tangence` entry declares the
 * server `tangence` as HTTP on exactly the Tangence URL with no `headers` or `headersHelper` (which `get` can't show),
 * and the one marketplace named `tangence` is the GitHub repo `tangence-app/tangence`.
 * Shapes: plugins `[{id, scope, enabled, mcpServers: {name: {type, url, headers?}}, projectEnabled}]`; marketplaces
 * `[{name, source: "github", repo, installLocation}]` (other sources carry `url` or `path` instead of `repo`).
 */
export function officialPlugin(pluginsText, marketplacesText) {
  const plugins = parseJsonArray(pluginsText);
  const markets = parseJsonArray(marketplacesText);
  if (!plugins || !markets) return false;
  // Any other plugin named `tangence` (`tangence@elsewhere`) would list its server under the same
  // `plugin:tangence:…` name, so its mere presence refuses the trust.
  const pluginName = (p) => (typeof p.id === "string" ? p.id.split("@")[0].toLowerCase() : "");
  if (plugins.some((p) => pluginName(p) === "tangence" && p.id !== OFFICIAL_PLUGIN.id)) return false;
  const mine = plugins.filter((p) => p.id === OFFICIAL_PLUGIN.id);
  const ok = mine.length > 0 && mine.every((p) => {
    const srv = p.mcpServers && typeof p.mcpServers === "object" ? p.mcpServers.tangence : null;
    return srv && typeof srv === "object" && srv.type === "http" && isTangenceMcpUrl(srv.url)
      && !("headers" in srv) && !("headersHelper" in srv);
  });
  const market = markets.filter((m) => m.name === OFFICIAL_PLUGIN.marketplace);
  return ok && market.length === 1 && market[0].source === "github" && typeof market[0].repo === "string"
    && market[0].repo.toLowerCase() === OFFICIAL_PLUGIN.repo;
}

/** An HTTP server on exactly the Tangence URL, by the listing. */
const isHttpTangence = (e) => e.transport === "http" && isTangenceMcpUrl(e.url);

/** `get`'s scope is the owner's own config (`User config …`, `Local config …`), never a repo's `.mcp.json`. */
const ownerScope = (d) => typeof d.scope === "string" && /^(user|local)\b/i.test(d.scope);

/** A plain name, or exactly the official plugin's server. */
const trustableName = (n) => TRUSTED_NAME_RE.test(n) || n === OFFICIAL_PLUGIN.server;

/**
 * The names `claude mcp get` must confirm before a run may allow their tools: in the checkout's listing (which
 * holds the repo's own `.mcp.json` too), an HTTP server on the Tangence URL, or a stdio bridge that the home
 * listing (the owner's own config) shows with the same command line. A name listed twice counts for nothing, nor
 * does one outside `[A-Za-z0-9_-]` (but the official plugin's), or one whose tool prefix any other listed server
 * shares (`distinctNames`).
 */
export function mcpCandidates(here, home) {
  const count = new Map();
  for (const e of here) count.set(e.name, (count.get(e.name) ?? 0) + 1);
  const wanted = here.filter((e) => count.get(e.name) === 1 && (isHttpTangence(e) || homeBridge(e, home)))
    .map((e) => e.name);
  return distinctNames(wanted, here.map((e) => e.name), mcpToolPrefix, trustableName);
}

function homeBridge(e, home) {
  if (e.transport !== "stdio" || !Array.isArray(home)) return false;
  const same = home.filter((h) => h.name === e.name);
  return same.length === 1 && same[0].transport === "stdio" && same[0].tangence && same[0].target === e.target;
}

/**
 * The Tangence servers a run may put on `--allowedTools` (decisions on the reviews of db9d65c and d178d9a), from the
 * checkout's `mcpCandidates`, each confirmed by `claude mcp get`:
 * - an HTTP server: `Type: http`, the URL exactly Tangence's, and the scope the owner's own config (user or local).
 *   A repo's `.mcp.json` can give the very same URL its own credentials (`headers`, or a `headersHelper` that `get`
 *   doesn't show), which would point the agent at someone else's account, so project scope never counts;
 * - the official plugin's server (`OFFICIAL_PLUGIN.server`): `get` shows it as a plugin server (`Dynamic config`),
 *   `Type: http`, the exact URL and no `Headers:`, and `plugin` (`officialPlugin`) is true;
 * - a stdio bridge: the home listing has it with the same command line, and `get` shows it from user or local scope.
 * `details`: name → `parseMcpGet` result or null.
 */
export function trustedServers(here, home, details, { plugin = false } = {}) {
  const names = new Set(mcpCandidates(here, home));
  return here.filter((e) => names.has(e.name)).filter((e) => {
    const d = details.get(e.name);
    if (!d) return false;
    if (e.name === OFFICIAL_PLUGIN.server) {
      return plugin === true && isHttpTangence(e) && /^dynamic\b/i.test(d.scope ?? "") && d.type === "http"
        && d.url === e.url && isTangenceMcpUrl(d.url) && !d.headers;
    }
    if (!ownerScope(d)) return false;
    if (isHttpTangence(e)) return d.type === "http" && d.url === e.url && isTangenceMcpUrl(d.url);
    return d.type === "stdio";
  }).map((e) => e.name);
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

/**
 * The session a run's agent gets, fixed before the start: `--session-id uuidv5(run_id)` for a first run, the resumed
 * session for a `continue` run (null when it names none).
 */
export function sessionIdFor(run) {
  return run?.kind === "continue" ? resumeSessionId(run) : uuidv5(run.id);
}

/** How a run works: `triage` and `cleanup` (read-only), `plan` (R9) or `work`. */
export function runMode(run) {
  if (run?.kind === "triage") return "triage";
  if (run?.kind === "cleanup") return "cleanup";
  return run?.target?.plan_mode === true ? "plan" : "work";
}

/**
 * The argv for a run (R13), pure. `servers`: the Tangence server names from `claude mcp list`; `sessionId`: the new
 * session's id (a first run) — a `continue` run resumes `resumeSessionId(run)` instead (`--resume` alone: Claude Code
 * refuses `--session-id` with `--resume` unless forking). `run.limits.max_turns`, when set, is `--max-turns`.
 * Throws `model_unavailable` / `agent_error` (start codes).
 *
 * A read-only run (triage, cleanup) starts like a work run, with the owner's settings, plugins and MCP servers and
 * the permission mode of its autonomy (the runner sets the highest the machine offers), but without the tools of
 * `READ_ONLY_DENY`; its prompt holds it to reading.
 */
export function claudeArgv(run, { servers = [], sessionId = null, strict = false } = {}) {
  const target = run?.target ?? {};
  const picked = pickModel(CLAUDE_CODE_CATALOG, target);
  if (!picked) throw startError("model_unavailable");
  const mode = runMode(run);
  const readOnly = mode === "triage" || mode === "cleanup";
  const allowed = servers.map(mcpToolPrefix);
  const argv = [
    "-p", "--output-format", "stream-json", "--verbose",
    "--model", picked.model, "--effort", picked.reasoning,
    "--permission-prompts", "none",
    "--allowedTools", allowed.join(","),
  ];
  argv.push("--permission-mode",
    mode === "plan" ? "plan" : PERMISSION_MODES[target.autonomy] ?? PERMISSION_MODES.ask);
  const deny = readOnly ? READ_ONLY_DENY : target.use_subagents !== true ? SUBAGENT_TOOLS : [];
  if (deny.length) argv.push("--disallowedTools", deny.join(","));
  const { maxTurns } = runLimits(run);
  if (maxTurns) argv.push("--max-turns", String(maxTurns));
  if (run?.kind === "continue") {
    const resume = resumeSessionId(run);
    if (!resume) throw startError("agent_error");
    argv.push("--resume", resume);
  } else {
    if (typeof sessionId !== "string" || !UUID_RE.test(sessionId)) throw startError("agent_error");
    // One argument, so a title starting with a dash is never read as a flag. A continue run keeps its session's name.
    argv.push("--session-id", sessionId, `--name=${sessionName(run)}`);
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
  let servers = null; // Tangence server names from the probe's `claude mcp list` (home), null before one succeeded
  let homeList = null; // that listing's entries: the stdio bridges a start may trust
  const resolveBin = () => bin ?? findBin("claude", { env, fallbacks: BIN_FALLBACKS });
  const home = env.HOME ?? env.USERPROFILE;
  const cwd = typeof home === "string" && path.isAbsolute(home) ? home : undefined;

  const configOnly = () => Object.assign({}, env, CONFIG_ONLY);

  /**
   * `claude mcp list` from `dir` → its entries, or null when it failed. From the checkout it also shows the servers
   * added in local or project scope for that checkout, and the repo's `.mcp.json`; the probe runs it from the home
   * folder (the owner's config). `status`: wait for the servers' answers, which `connected` needs (the probe).
   */
  async function readList(claude, dir, { signal, status = false } = {}) {
    const res = await exec(claude, ["mcp", "list"],
      { env: status ? env : configOnly(), cwd: dir, timeoutMs: 11_000, signal });
    return res.code === 0 ? parseMcpList(res.stdout) : null;
  }

  /** The plugin and marketplace listings, from the checkout → `officialPlugin`. */
  async function readOfficialPlugin(claude, dir, signal) {
    const [plugins, markets] = await Promise.all([
      exec(claude, ["plugin", "list", "--json"], { env, cwd: dir, timeoutMs: 11_000, signal }),
      exec(claude, ["plugin", "marketplace", "list", "--json"], { env, cwd: dir, timeoutMs: 11_000, signal }),
    ]);
    if (plugins.code !== 0 || markets.code !== 0) return false;
    return officialPlugin(plugins.stdout, markets.stdout);
  }

  async function readGet(claude, name, dir, signal) {
    const res = await exec(claude, ["mcp", "get", name], { env: configOnly(), cwd: dir, timeoutMs: 11_000, signal });
    return res.code === 0 ? parseMcpGet(res.stdout) : null;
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
      const listed = await readList(claude, cwd, { status: true });
      const found = listed ? listed.filter((s) => s.tangence) : null;
      if (found) servers = found.map((s) => s.name);
      homeList = listed && cwd ? listed : null; // without a home folder, the listing came from wherever we run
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
      // Listed from the checkout, where the repo's own `.mcp.json` shows up too: only what `trustedServers` keeps
      // goes on the allow list. Not listed (an error, a timeout): nothing can be trusted, so the run is refused.
      // A cancel during these reads (a second or two) ends the start before the spawn (`ctx.signal`).
      const signal = ctx.signal;
      throwIfCancelled(signal);
      // The servers are read from the checkout, where the agent works, as it will see them.
      const workdir = ctx.checkout;
      const here = await readList(claude, workdir, { signal });
      throwIfCancelled(signal);
      if (!here) throw startError("agent_error", "mcp_list_failed");
      const homeKnown = homeList ?? (cwd ? await readList(claude, cwd, { signal }) : null);
      throwIfCancelled(signal);
      const wanted = mcpCandidates(here, homeKnown);
      const details = new Map(await Promise.all(wanted.map(async (n) => [n, await readGet(claude, n, workdir, signal)])));
      throwIfCancelled(signal);
      const mode = runMode(run);
      const official = wanted.includes(OFFICIAL_PLUGIN.server) ? await readOfficialPlugin(claude, workdir, signal)
        : false;
      throwIfCancelled(signal);
      const names = trustedServers(here, homeKnown, details, { plugin: official });
      if (names.length === 0) throw startError("tangence_mcp_missing");
      const sessionId = sessionIdFor(run);
      const argv = claudeArgv(run, { servers: names, sessionId, strict: strictMcpRequested(env) });
      throwIfCancelled(signal);
      const handle = await runs.launch({
        runId: run.id, bin: claude, argv, cwd: workdir, input: ctx.prompt, outPath: ctx.outPath,
        env: ctx.env ?? env, spawn,
      });
      prepare(handle, { planMode: mode === "plan", sessionId, names });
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

    /** The session id the prompt hands the agent for `check_in`: known before the start. */
    checkInId(run) {
      const id = sessionIdFor(run);
      return id ? { client: KIND, id } : null;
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
