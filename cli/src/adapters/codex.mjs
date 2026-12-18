// The Codex adapter (plan R14): a headless `codex exec --json` session per run, its JSONL events in runs/<id>.out
// and its last message in runs/<id>.last (`-o`, the plan in plan mode). Never a shell; the prompt on stdin (`-`),
// then stdin closed (an open stdin hangs `exec`).
//
// Codex's sandbox must start: on Linux it is bubblewrap, which needs user namespaces (Ubuntu 24.04's
// `kernel.apparmor_restrict_unprivileged_userns=1` denies them). Without it every shell command fails inside the run,
// and the agent still ends "succeeded". So a run in a sandbox first checks `codex sandbox -- true` and fails at once
// with `sandbox_unavailable` instead; `tangence doctor` runs the same check and names the fix.
import fs from "node:fs";
import path from "node:path";
import { createProcessRuns, defaultFinal } from "./process.mjs";
import { throwIfCancelled, unavailableProbe } from "./index.mjs";
import { CODEX_CATALOG, codexCatalogFromCache, pickModel, providerFrom } from "./catalog.mjs";
import {
  capture, distinctNames, findBin, isTangenceMcpUrl, parseVersion, siblingPath, sleep, TRUSTED_NAME_RE,
} from "./cli-tools.mjs";
import { paths } from "../config.mjs";
import { silentLogger } from "../log.mjs";

export const KIND = "codex";
const THREAD_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
/** R10: the autonomy scale as Codex sandboxes (`ask`: no one can approve, so nothing is written). */
export const SANDBOXES = Object.freeze({
  ask: "read-only", edits: "workspace-write", auto: "workspace-write", full: "danger-full-access",
});
/** The features R10 turns off with subagents, passed only when `codex features list` shows them (else exec fails). */
export const SUBAGENT_FEATURES = Object.freeze(["multi_agent", "multi_agent_v2"]);
const BIN_FALLBACKS = [".local/bin/codex", ".npm-global/bin/codex"];
const LAST_MAX_BYTES = 256 * 1024;
const MODELS_CACHE_FILE = "models_cache.json";
/** `codex sandbox -- true` takes ~0.1 s; a run's start (within the 90 s lease) and the doctor wait this long at most. */
export const SANDBOX_PROBE_TIMEOUT_MS = 10_000;
/** Codex's native binary per platform (its npm package's `bin/codex.js` shim starts it). */
const NATIVE_TRIPLES = Object.freeze({
  "linux-x64": "x86_64-unknown-linux-musl", "linux-arm64": "aarch64-unknown-linux-musl",
});
const MODELS_CACHE_MAX_BYTES = 8 * 1024 * 1024;

function startError(code, detail = null) {
  return Object.assign(new Error(code), { code, ...(detail ? { detail_code: detail } : {}) });
}

/** Codex's home: `CODEX_HOME` when set (non-empty), else `~/.codex` (codex-rs utils/home-dir `find_codex_home`). */
export function codexHome(env = {}) {
  if (typeof env.CODEX_HOME === "string" && env.CODEX_HOME) return path.resolve(env.CODEX_HOME);
  const home = env.HOME ?? env.USERPROFILE;
  return typeof home === "string" && path.isAbsolute(home) ? path.join(home, ".codex") : null;
}

/**
 * The account's model list from Codex's models cache, reduced to what `codexCatalogFromCache` reads: only
 * `fetched_at`, `client_version` and each model's id, name, visibility, priority and levels. `identity`, `etag` and
 * every other field are dropped here, never kept, logged or sent. Returns null when the file is missing, too big or
 * not that JSON. A local read only: never the network.
 */
export function readModelsCache(env = {}) {
  const dir = codexHome(env);
  if (!dir) return null;
  let raw;
  try {
    const file = path.join(dir, MODELS_CACHE_FILE);
    if (fs.statSync(file).size > MODELS_CACHE_MAX_BYTES) return null;
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.models)) return null;
  return {
    fetched_at: raw.fetched_at,
    client_version: raw.client_version,
    models: raw.models.filter((m) => m && typeof m === "object").map((m) => ({
      slug: m.slug, display_name: m.display_name, visibility: m.visibility, priority: m.priority,
      default_reasoning_level: m.default_reasoning_level,
      supported_reasoning_levels: Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels.map((l) => ({ effort: l?.effort })) : [],
    })),
  };
}

/** The catalog a probe reports and a start picks from: the account's cached list, else the static CODEX_CATALOG. */
export function codexCatalog(env, version) {
  return codexCatalogFromCache(readModelsCache(env), { version }) ?? CODEX_CATALOG;
}

/** `codex features list` → Map name → {stage, enabled}. Rows: `name  stage  true|false`. */
export function parseFeatures(text) {
  const out = new Map();
  for (const raw of String(text).split("\n")) {
    const m = /^([a-z0-9_]+)\s+(.+?)\s+(true|false)\s*$/.exec(raw.trim());
    if (m) out.set(m[1], { stage: m[2], enabled: m[3] === "true" });
  }
  return out;
}

/** `codex mcp list --json` → the enabled servers `[{name, transport}]`, or null when the output isn't that JSON. */
export function parseMcpServers(text) {
  let list;
  try { list = JSON.parse(String(text)); } catch { return null; }
  if (!Array.isArray(list)) return null;
  return list.filter((s) => s && typeof s.name === "string" && s.enabled !== false && s.transport
    && typeof s.transport === "object").map((s) => ({ name: s.name, transport: s.transport }));
}

/** Streamable HTTP on exactly the Tangence URL. */
const isHttpTangence = (s) => s.transport?.type === "streamable_http" && isTangenceMcpUrl(s.transport.url);
/** A stdio bridge (`mcp-remote` and the like) with the Tangence URL among its args. */
const isBridge = (s) => s.transport?.type === "stdio" && Array.isArray(s.transport.args)
  && s.transport.args.some(isTangenceMcpUrl);

/** `codex mcp list --json` → the enabled Tangence servers' names (HTTP or a bridge), or null (not that JSON). */
export function parseMcpJson(text) {
  const list = parseMcpServers(text);
  return list ? list.filter((s) => isHttpTangence(s) || isBridge(s)).map((s) => s.name) : null;
}

/** JSON with sorted keys: two transports compare equal when every field (command, args, env, cwd…) is the same. */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** The fields of a streamable HTTP transport that add credentials or headers (codex-rs cli `mcp_cmd.rs` `transport_json`). */
export const HTTP_AUTH_FIELDS = Object.freeze([
  "bearer_token_env_var", "http_headers", "env_http_headers", "http_headers_helper", "http_headers_helper_env_vars",
]);

const isSet = (v) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)
  && !(typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0);

/** No header, bearer token or header helper of its own: it can only reach Tangence with the owner's login. */
const carriesNoAuth = (s) => HTTP_AUTH_FIELDS.every((k) => !isSet(s.transport?.[k]));

/** Codex's tool-name normalisation of a server name (codex-rs codex-mcp `sanitize_responses_api_tool_name`). */
export const codexToolName = (name) => String(name).replace(/[^A-Za-z0-9_]/g, "_") || "_";

/**
 * The servers whose tools a run approves (decision on the review of db9d65c, hardened on the review of d178d9a).
 * The checkout's listing holds the repo's own `.codex/config.toml` too, so a server counts only when:
 * - it is streamable HTTP on exactly the Tangence URL and either carries no credentials or headers of its own
 *   (HTTP_AUTH_FIELDS), or the home listing (the owner's config) has the same name with the very same transport;
 *   else a repo could point the agent at someone else's Tangence account with its tools approved;
 * - or it is a stdio bridge that the home listing has under the same name with the very same transport (command,
 *   args, env, cwd), so a repo can't define or redefine one.
 * Then `distinctNames`: a name outside `[A-Za-z0-9_-]`, or one that normalises like any other listed server, is
 * dropped, so no other server can ride on its approval override.
 */
export function trustedServers(here, home) {
  if (!Array.isArray(here)) return [];
  const sameInHome = (s) => {
    if (!Array.isArray(home)) return false;
    const mine = home.filter((h) => h.name === s.name);
    return mine.length === 1 && canonical(mine[0].transport) === canonical(s.transport);
  };
  const trusted = here.filter((s) => {
    if (isHttpTangence(s)) return carriesNoAuth(s) || sameInHome(s);
    return isBridge(s) && sameInHome(s);
  }).map((s) => s.name);
  return distinctNames(trusted, here.map((s) => s.name), codexToolName);
}

/** The thread a `continue` run resumes: `resume.thread_id` (or `session_id`), else the id in `codex:<id>`. */
export function resumeThreadId(run) {
  for (const v of [run?.resume?.thread_id, run?.resume?.session_id]) {
    if (typeof v === "string" && THREAD_RE.test(v)) return v;
  }
  const key = typeof run?.session_key === "string" ? run.session_key : "";
  const id = key.startsWith(`${KIND}:`) ? key.slice(KIND.length + 1) : "";
  return THREAD_RE.test(id) ? id : null;
}

/** How a run works: triage and cleanup (`triage`: read the board and the code), `plan` (R9) or `work`. */
export function runMode(run) {
  if (run?.kind === "triage" || run?.kind === "cleanup") return "triage";
  return run?.target?.plan_mode === true ? "plan" : "work";
}

/**
 * The `-s` a run gets: plan mode `read-only`; work, triage and cleanup by their autonomy (SANDBOXES). The runner gives
 * triage and cleanup the highest one offered (`full`: `danger-full-access`, with the network for `git fetch` and
 * `gh`); their prompt holds them to reading.
 */
export function runSandbox(run) {
  return runMode(run) === "plan" ? "read-only" : SANDBOXES[run?.target?.autonomy] ?? SANDBOXES.ask;
}

/**
 * `codex sandbox -- true` → `{ok: true}`; `{ok: false, detail}` when the sandbox can't start a command (`detail`:
 * `userns_denied` when bubblewrap was refused a user namespace, else null; `stderr`: its first line, for the
 * doctor only, never logged or sent); `{ok: null, reason}` when it can't tell (`no_answer`: it didn't start or
 * timed out; `unsupported`: a codex without the `sandbox` command). Not on Windows (`unsupported`).
 */
export async function probeSandbox(codex, { exec = capture, env = process.env, cwd, timeoutMs = SANDBOX_PROBE_TIMEOUT_MS,
  signal, platform = process.platform } = {}) {
  if (platform === "win32") return { ok: null, reason: "unsupported" };
  const res = await exec(codex, ["sandbox", "--", "true"], { env, cwd, timeoutMs, signal });
  if (res.code === 0) return { ok: true };
  const stderr = String(res.stderr ?? "");
  if (res.code === null || res.timedOut) return { ok: null, reason: "no_answer" };
  // clap's usage error (exit 2): this codex has no `sandbox -- <command>`. Not a broken sandbox.
  if (res.code === 2 && /\b(usage:|unexpected argument|unrecognized subcommand)/i.test(stderr)) {
    return { ok: null, reason: "unsupported" };
  }
  const userns = /\bbwrap\b|user namespace|uid map|RTM_NEWADDR|unshare/i.test(stderr);
  const first = stderr.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  return { ok: false, detail: userns ? "userns_denied" : null, stderr: first.slice(0, 300) };
}

/**
 * The native Codex binary that `bin` starts (an AppArmor profile must name it, not the `codex.js` shim on PATH):
 * `bin`'s real path when it isn't a script, else the platform package's `vendor/<triple>/bin/codex` next to the
 * `@openai/codex` package (nested or hoisted). Null when it can't be found.
 */
export function codexNativeBin(bin, { platform = process.platform, arch = process.arch, realpath = fs.realpathSync,
  exists = fs.existsSync } = {}) {
  let real;
  try { real = realpath(bin); } catch { return null; }
  if (!/\.(c|m)?js$/i.test(real)) return real;
  const triple = NATIVE_TRIPLES[`${platform}-${arch}`];
  if (!triple) return null;
  const root = path.dirname(path.dirname(real)); // …/@openai/codex
  const pkg = `codex-${platform}-${arch}`;
  for (const dir of [path.join(root, "node_modules", "@openai", pkg), path.join(path.dirname(root), pkg), root]) {
    const file = path.join(dir, "vendor", triple, "bin", "codex");
    if (exists(file)) {
      try { return realpath(file); } catch { return file; }
    }
  }
  return null;
}

/** The AppArmor profile that lets `nativeBin` make user namespaces (the pattern of Ubuntu's `/etc/apparmor.d/code`). */
export function apparmorProfile(nativeBin) {
  return [
    "abi <abi/4.0>,",
    "include <tunables/global>",
    "",
    `profile codex "${nativeBin}" flags=(unconfined) {`,
    "  userns,",
    "  include if exists <local/codex>",
    "}",
  ];
}

/** True when Ubuntu's AppArmor restriction on unprivileged user namespaces is on (Linux; false when unreadable). */
export function usernsRestricted({ readFile = fs.readFileSync } = {}) {
  try { return String(readFile("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8")).trim() === "1"; } catch {
    return false;
  }
}

/**
 * The doctor's sandbox lines (`[{level, text, more?}]`) for the result of `probeSandbox`. Text for the owner's
 * terminal only: it may hold paths.
 */
export function sandboxDoctorLines(result, { nativeBin = null, restricted = false } = {}) {
  if (result?.ok === true) return [{ level: "ok", text: "codex: its sandbox starts commands (codex sandbox -- true)" }];
  if (result?.ok !== false) {
    return [{ level: "info", text: result?.reason === "unsupported"
      ? "codex: sandbox not checked (this codex has no `codex sandbox -- <command>`)."
      : "codex: sandbox not checked (`codex sandbox -- true` didn't answer)." }];
  }
  const more = [];
  if (result.stderr) more.push(`It said: ${result.stderr}`);
  if (result.detail === "userns_denied" || restricted) {
    more.push("The kernel denies it user namespaces (Ubuntu: kernel.apparmor_restrict_unprivileged_userns=1).",
      "Allow them for Codex with this AppArmor profile, saved as /etc/apparmor.d/codex:", "",
      ...apparmorProfile(nativeBin ?? "<the native codex binary>").map((l) => `  ${l}`), "",
      "then: sudo apparmor_parser -r /etc/apparmor.d/codex");
    if (!nativeBin) more.push("(The native binary is the `codex` file under @openai/codex-linux-<arch>/vendor/.)");
  } else {
    more.push("See Troubleshooting in the tangence README (npm: tangence).");
  }
  return [{ level: "warn", text: "codex: its sandbox can't start a command here (`codex sandbox -- true` failed), "
    + "so Codex runs fail with sandbox_unavailable.", more }];
}

/**
 * The argv for a run (R14), pure. `features`: names `codex features list` showed (subagents off disables those of
 * SUBAGENT_FEATURES it has). `servers`: the Tangence servers `trustedServers` kept. Under
 * `approval_policy="never"` Codex denies every MCP tool that needs approval (annotated destructive or open-world)
 * unless the sandbox is `danger-full-access` (codex-rs `mcp_permission_prompt_is_auto_approved`), so Tangence's
 * writes (`start_batch`, `complete_tasks`, `triage_tasks`…) would fail at `ask`, `edits` and `auto`:
 * `mcp_servers.<name>.default_tools_approval_mode="approve"` approves that server's tools, and only that server's.
 * Never for a name the list didn't show: a `-c` on an unknown server would define a server with no transport.
 * A `continue` run ends `resume <thread_id> -`, after every option (`-s` and `-C` must precede `resume`).
 * `catalog`: the probe's (`codexCatalog`), so a model the account can't use is refused before Codex refuses it.
 * Throws `model_unavailable` / `agent_error` (start codes).
 */
export function codexArgv(run, { checkout, lastPath, features = new Set(), servers = [], catalog = CODEX_CATALOG }) {
  const target = run?.target ?? {};
  const picked = pickModel(catalog, target);
  if (!picked) throw startError("model_unavailable");
  // Triage and cleanup never spawn subagents, whatever the target says (prompt.mjs; Claude Code denies the tool too).
  const subagents = target.use_subagents === true && runMode(run) !== "triage";
  let effort = picked.reasoning;
  if (!subagents && effort === "ultra") effort = picked.levels.includes("max") ? "max" : "xhigh"; // R10
  const sandbox = runSandbox(run);
  const argv = [
    "exec", "--json", "-C", checkout, "-m", picked.model,
    "-c", `model_reasoning_effort="${effort}"`, "-c", 'approval_policy="never"',
    "-s", sandbox, "-o", lastPath,
  ];
  for (const name of servers) {
    if (TRUSTED_NAME_RE.test(name)) argv.push("-c", `mcp_servers.${name}.default_tools_approval_mode="approve"`);
  }
  if (!subagents) {
    argv.push("-c", "agents.enabled=false");
    for (const f of SUBAGENT_FEATURES) if (features.has(f)) argv.push("--disable", f);
  }
  if (run?.kind === "continue") {
    const thread = resumeThreadId(run);
    if (!thread) throw startError("agent_error");
    argv.push("resume", thread);
  }
  argv.push("-");
  return argv;
}

/** `codex resume <id>`: opens an exec session by id (the picker hides them). */
export function resumeCommand(threadId) {
  return `codex resume ${threadId}`;
}

/**
 * One JSONL event → a run event or null. `thread.started` → running; `turn.completed` → succeeded (with the last
 * agent message as the plan in plan mode, until the `-o` file says otherwise); `turn.failed` → failed. An `error`
 * line is not an end: Codex also reports retries that way.
 */
export function mapCodexLine(obj, handle = {}) {
  switch (obj?.type) {
    case "thread.started": {
      if (typeof obj.thread_id !== "string" || !THREAD_RE.test(obj.thread_id)) return { status: "running" };
      handle.threadId = obj.thread_id;
      return {
        status: "running", session_key: `${KIND}:${obj.thread_id}`, external: { thread_id: obj.thread_id },
        resume_command: resumeCommand(obj.thread_id),
      };
    }
    case "item.completed":
      if (obj.item?.type === "agent_message" && typeof obj.item.text === "string") handle.lastMessage = obj.item.text;
      return null;
    case "turn.completed":
      return { status: "succeeded", ...(handle.planMode && handle.lastMessage?.trim() ? { plan: handle.lastMessage } : {}) };
    case "turn.failed":
      return { status: "failed", error_code: "agent_error", detail_code: "turn_failed" };
    case "error":
      handle.errors = (handle.errors ?? 0) + 1;
      return null;
    default:
      return null;
  }
}

/** The `-o` file's text (the agent's last message), or "" when it is missing or empty. */
export function readLastMessage(file) {
  if (!file) return "";
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(LAST_MAX_BYTES);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString("utf8").trim();
  } catch {
    return "";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function withPlan(end, handle) {
  if (end?.status !== "succeeded" || !handle?.planMode) return end;
  const plan = readLastMessage(handle.lastPath) || end.plan;
  return plan ? { ...end, plan } : end;
}

export function codexFinal(o) {
  return withPlan(defaultFinal(o), o.handle);
}

/**
 * @param {object} [o]
 * @param {string} [o.home]  the Tangence folder (a dead run's `-o` file is under its runs/)
 * @param {string} [o.bin]  the `codex` binary (default: PATH, then ~/.local/bin/codex…)
 * @param {Function} [o.exec]  `capture`-shaped runner for probe commands (tests)
 * @param {number} [o.threadWaitMs]  how long `start` waits for `thread.started` to report the thread id
 */
export function createCodexAdapter({
  log = silentLogger, env = process.env, home = null, bin = null, exec = capture, spawn, pollMs = 250,
  graceMs = 10_000, threadWaitMs = 20_000,
} = {}) {
  const runs = createProcessRuns({ mapLine: mapCodexLine, final: codexFinal, pollMs, graceMs, log });
  let features = null; // names from `codex features list` (not "removed"), null before one succeeded
  let tangence = null; // Tangence server names from the probe's `codex mcp list --json` (home), null when unknown
  let homeList = null; // that listing's servers: the stdio bridges a start may trust
  let catalog = null; // the probe's catalog (the account's cached list, else static), null before a probe
  let sandboxOk = false; // `codex sandbox -- true` passed in this process (a failure is probed again next run)
  const resolveBin = () => bin ?? findBin("codex", { env, fallbacks: BIN_FALLBACKS });
  const userHome = env.HOME ?? env.USERPROFILE;
  const cwd = typeof userHome === "string" && path.isAbsolute(userHome) ? userHome : undefined;

  /** `codex mcp list --json` from `dir` (a project's `.codex/config.toml` counts there) → servers, or null. */
  async function readServers(codex, dir, signal) {
    const res = await exec(codex, ["mcp", "list", "--json"], { env, cwd: dir, timeoutMs: 4_000, signal });
    return res.code === 0 ? parseMcpServers(res.stdout) : null;
  }

  async function readFeatures(codex, signal) {
    const res = await exec(codex, ["features", "list"], { env, cwd, timeoutMs: 4_000, signal });
    if (res.code !== 0) return null;
    const map = parseFeatures(res.stdout);
    features = new Set([...map].filter(([, f]) => f.stage !== "removed").map(([name]) => name));
    return features;
  }

  /**
   * Waits for `thread.started` in the output (or the process's end, or a cancel) without consuming it for `events`.
   */
  async function waitThreadId(handle, signal) {
    const deadline = Date.now() + threadWaitMs;
    while (Date.now() < deadline && !signal?.aborted) {
      const head = readHead(handle.outPath);
      for (const line of head.split("\n")) {
        if (!line.includes("thread.started")) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.type === "thread.started" && THREAD_RE.test(obj.thread_id ?? "")) return obj.thread_id;
        } catch { /* a partial line */ }
      }
      if (runs.exited(handle)) return null;
      await sleep(Math.min(pollMs, 100));
    }
    return null;
  }

  function prepare(handle, { planMode, lastPath, threadId }) {
    handle.planMode = planMode;
    handle.lastPath = lastPath;
    handle.threadId = threadId ?? null;
    return handle;
  }

  const lastPathFor = (runId) => (home ? path.join(paths(home).runs, `${runId}.last`) : null);

  return {
    kind: KIND,

    async probe() {
      const codex = resolveBin();
      if (!codex) return unavailableProbe(KIND);
      const v = await exec(codex, ["--version"], { env, cwd, timeoutMs: 4_000 });
      const version = v.code === 0 ? parseVersion(v.stdout) : null;
      if (!version) return unavailableProbe(KIND);
      await readFeatures(codex);
      const listed = await readServers(codex, cwd);
      tangence = listed ? listed.filter((s) => isHttpTangence(s) || isBridge(s)).map((s) => s.name) : null;
      homeList = listed && cwd ? listed : null; // without a home folder, the listing came from wherever we run
      catalog = codexCatalog(env, version);
      log.event("codex_catalog", { adapter: KIND, reason: catalog === CODEX_CATALOG ? "static" : "models_cache",
        count: catalog.provider.models.length });
      return {
        kind: KIND,
        version,
        available: true,
        tangence_mcp: tangence ? tangence.length > 0 : null,
        providers: [providerFrom(catalog)],
      };
    },

    async start(run, ctx) {
      const codex = resolveBin();
      if (!codex) throw startError("adapter_unavailable");
      // A cancel during these reads ends the start before the spawn (`ctx.signal`).
      const signal = ctx.signal;
      throwIfCancelled(signal);
      // Where the agent works: the owner's checkout.
      const workdir = ctx.checkout;
      // Listed from there, where the repo's own config shows up too: only what `trustedServers` keeps gets
      // the approval override. Not listed (an older codex, an error): nothing is approved; with the probe's home
      // listing showing no Tangence server at all, the run is refused as before.
      const here = await readServers(codex, workdir, signal);
      throwIfCancelled(signal);
      const homeKnown = homeList ?? (cwd ? await readServers(codex, cwd, signal) : null);
      throwIfCancelled(signal);
      const servers = trustedServers(here, homeKnown);
      if (here && servers.length === 0) throw startError("tangence_mcp_missing");
      if (!here && Array.isArray(tangence) && tangence.length === 0) throw startError("tangence_mcp_missing");
      if (run.target?.use_subagents !== true || runMode(run) === "triage") {
        // R10: subagents off must be enforced. `--disable` of a feature this codex doesn't know fails exec
        // ("Unknown feature flag", codex-rs cli/src/main.rs `validate_feature`), so the list decides what to pass.
        // Not read yet (the probe failed): read it now, once more on failure, and refuse the run when it still
        // can't be read rather than start it with subagents possibly on.
        if (features === null) await readFeatures(codex, signal);
        throwIfCancelled(signal);
        if (features === null) await readFeatures(codex, signal);
        throwIfCancelled(signal);
        if (features === null) throw startError("agent_error", "features_unknown");
      }
      const lastPath = siblingPath(ctx.outPath, "last");
      const continuing = run.kind === "continue";
      const argv = codexArgv(run, { checkout: workdir, lastPath, features: features ?? new Set(),
        servers, catalog: catalog ?? CODEX_CATALOG });
      if (runSandbox(run) !== "danger-full-access" && !sandboxOk) {
        // A sandbox that can't start fails every command the agent runs, and the run would still "succeed".
        const sandbox = await probeSandbox(codex, { exec, env, cwd, signal });
        throwIfCancelled(signal);
        if (sandbox.ok === true) sandboxOk = true;
        else if (sandbox.ok === false) {
          log.event("codex_sandbox_failed", { run_id: run.id, adapter: KIND, detail_code: sandbox.detail ?? undefined });
          throw startError("sandbox_unavailable", sandbox.detail);
        } else {
          log.event("codex_sandbox_unknown", { run_id: run.id, adapter: KIND, reason: sandbox.reason });
        }
      }
      try { fs.writeFileSync(lastPath, "", { mode: 0o600 }); } catch { /* codex creates it */ }
      throwIfCancelled(signal);
      const handle = await runs.launch({
        runId: run.id, bin: codex, argv, cwd: workdir, input: ctx.prompt, outPath: ctx.outPath,
        env: ctx.env ?? env, spawn,
      });
      const resumed = continuing ? resumeThreadId(run) : null;
      prepare(handle, { planMode: runMode(run) === "plan", lastPath, threadId: resumed });
      ctx.onSpawn?.({ pid: handle.pid, ...(resumed ? { external: { thread_id: resumed } } : {}) });
      // The thread id comes in the first event: wait for it (bounded) so `starting` carries it for a later resume.
      const threadId = resumed ?? await waitThreadId(handle, signal);
      if (threadId && !resumed) ctx.onSpawn?.({ pid: handle.pid, external: { thread_id: threadId } });
      return {
        external: threadId ? { thread_id: threadId } : {},
        session_key: threadId ? `${KIND}:${threadId}` : null,
        links: [],
        resume_command: threadId ? resumeCommand(threadId) : null,
        handle,
        pid: handle.pid,
      };
    },

    /**
     * The thread id the prompt hands the agent for `check_in`: only a `continue` run's (the thread it resumes). A new
     * thread's id comes in Codex's first event, after the prompt.
     */
    checkInId(run) {
      const id = run?.kind === "continue" ? resumeThreadId(run) : null;
      return id ? { client: KIND, id } : null;
    },

    events: (handle) => runs.events(handle),
    cancel: (handle) => runs.cancel(handle),

    async reattach(record, ctx) {
      const handle = runs.adopt(record, { outPath: ctx.outPath });
      return prepare(handle, {
        planMode: record.plan_headless === true, lastPath: siblingPath(ctx.outPath, "last"),
        threadId: record.external?.thread_id ?? null,
      });
    },

    /** `tangence doctor`'s extra Codex lines, after its version: whether the sandbox starts a command. */
    async doctorChecks() {
      const codex = resolveBin();
      if (!codex) return [];
      const result = await probeSandbox(codex, { exec, env, cwd });
      if (result.ok === true) sandboxOk = true;
      const linux = process.platform === "linux";
      return sandboxDoctorLines(result, {
        nativeBin: linux ? codexNativeBin(codex) : null, restricted: linux && usernsRestricted(),
      });
    },

    finish(record, output) {
      const planMode = record?.plan_headless === true;
      const end = runs.finishFromOutput(output, { planMode });
      return withPlan(end, { planMode, lastPath: record?.run_id ? lastPathFor(record.run_id) : null });
    },
  };
}

/** The first 64 KiB of the output (where `thread.started` is). */
function readHead(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
