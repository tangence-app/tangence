// The T3 Code adapter (plan R12): a thread in the machine's T3 Code, started over T3's own socket protocol
// (orchestration protocol 2) with a session the owner issued with `tangence t3 login`.
//
// 1. Find the server: `t3.url` in connector.json; else <T3CODE_HOME or ~/.t3>/userdata/server-runtime.json (its pid
//    alive, its origin); else http://127.0.0.1:3773. Plain http only on a loopback address. `/.well-known/t3/environment`
//    must say protocol 2.
// 2. Sign in: `t3 auth session issue` (re-issued below 7 days left, the old one revoked), or a pairing token
//    exchanged at /oauth/token. Stored in ~/.tangence/t3-session.json (0600) with the origin and environment id it
//    was issued for: the token goes to that exact origin only (the public environment id proves nothing alone).
// 3. Socket: a ticket from /api/auth/websocket-ticket/rpc, then /ws?orchestrationProtocol=2&wsTicket=… (t3rpc.mjs).
// 4. Catalog from `server.getConfig`, kept fresh by `subscribeServerConfig`.
// 5. Project: the T3 project whose root is the checkout itself (unarchived, or created).
// 6. Launch: `orchestration.launchThread`, commandId = uuidv5(run_id), so a retry returns the same thread.
// 7. Watch: `orchestration.subscribeThread`; the thread's last run maps to the run's status.
//    Antigravity has no plan mode in T3 Code: a planning turn is one whose message starts with `/plan `, run in the
//    `default` mode, and its plan is the file the agent links (antigravity.mjs).
// 8. Settle: once a triage or cleanup run is over in Tangence, `thread.auto-settle` takes its thread off the active list.
//    T3 Code refuses it when the thread changed after the read it was decided on.
// 9. Links: the hosted app, the machine's T3 web origin (only a local address), the t3code:// deep link.
//
// Without a session the adapter touches nothing on the network: it reports itself unavailable.
// Logs carry ids and fixed codes only; the checkout's path and the server's origin never leave the machine.
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { PLAN_MAX_CHARS, throwIfCancelled, unavailableProbe, uuidv5 } from "./index.mjs";
import {
  ANTIGRAVITY_DRIVER, antigravityDataDir, isPlanMessage, linkedPlanFiles, planMessage, readPlanFile, withoutLocalPaths,
} from "./antigravity.mjs";
import { connectRpc, T3RpcError } from "./t3rpc.mjs";
import { capture, findBin, parseVersion } from "./cli-tools.mjs";
import { loadConnector, paths, readJson, writeJsonAtomic, ensureDir } from "../config.mjs";
import { gitDefaultBranch, plainBranch, runGit } from "../repos.mjs";

// They live in repos.mjs now; exported here too, where they started.
export { gitDefaultBranch, plainBranch };
import { isAlive } from "../spawn.mjs";
import { terminalSafe } from "../pair.mjs";
import { silentLogger } from "../log.mjs";
import { READ_ONLY_KINDS } from "../prompt.mjs";
import { sessionName } from "../session-name.mjs";

export const KIND = "t3_code";
export const PROTOCOL = 2;
export const DEFAULT_ORIGIN = "http://127.0.0.1:3773";
export const HOSTED_APP = "https://app.t3.codes";
export const SESSION_SCOPES = Object.freeze(["orchestration:read", "orchestration:operate"]);
export const SESSION_LABEL = "Tangence connector";
export const SESSION_TTL = "30d";
export const REISSUE_BELOW_MS = 7 * 24 * 3600_000;
/** A plan waits this long in T3 Code (R7); the backend expires the run then. One hour later the adapter stops too. */
export const PLAN_WAIT_MS = 48 * 3600_000;
export const PLAN_BACKSTOP_MS = PLAN_WAIT_MS + 3600_000;
/** R10: the autonomy scale as T3 Code runtime modes. */
export const RUNTIME_MODES = Object.freeze({
  ask: "approval-required", edits: "auto-accept-edits", auto: "auto", full: "full-access",
});
const LEVELS = ["ask", "edits", "auto", "full"];
const REASONING_IDS = new Set(["reasoningEffort", "effort", "reasoning"]);
const TOKEN_EXCHANGE = {
  grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
  subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
  requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
};
const OPAQUE = /^[A-Za-z0-9._:-]{1,200}$/;
const MAX_MODELS = 60;
const ACTIVE_RUN = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export class T3Error extends Error {
  constructor(code, detail = null) {
    super(detail ? `${code} (${detail})` : code);
    this.name = "T3Error";
    this.code = code;
    this.detail = detail;
  }
}

/** A start error the runner reports as is (index.mjs START_ERROR_CODES). */
function startCode(err) {
  const code = err?.code;
  if (["t3_not_running", "t3_auth", "t3_protocol", "model_unavailable", "adapter_unavailable", "repo_missing"]
    .includes(code)) return code;
  if (code === "t3_closed" || code === "t3_timeout") return "t3_not_running";
  return "agent_error";
}

// ---- discovery ---------------------------------------------------------------------------------------------------

/** T3 Code's data folder: T3CODE_HOME, else ~/.t3 (from the environment's HOME; null without one). */
export function t3Home(env = process.env) {
  const own = typeof env.T3CODE_HOME === "string" ? env.T3CODE_HOME.trim() : "";
  if (own && path.isAbsolute(own)) return own;
  const home = env.HOME ?? env.USERPROFILE;
  return typeof home === "string" && path.isAbsolute(home) ? path.join(home, ".t3") : null;
}

/** The server's runtime state file (built with path.join: never string concatenation). */
export function runtimeStatePath(env = process.env) {
  const home = t3Home(env);
  return home ? path.join(home, "userdata", "server-runtime.json") : null;
}

export function urlOrigin(value) {
  try {
    const u = new URL(String(value));
    if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** True for https, or http on a loopback address: where a bearer token may go (security review 05 #1). */
export function secureOrigin(origin) {
  let u;
  try { u = new URL(origin); } catch { return false; }
  if (u.protocol === "https:") return true;
  if (u.protocol !== "http:") return false;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || (net.isIP(host) === 4 && host.split(".")[0] === "127");
}

/**
 * Where to look for the server, in order: `[{origin, source}]`. `t3.url` alone when it is set (plain http on a
 * non-loopback host is refused: `t3_auth`/`insecure_origin`); else the runtime file's origin when its pid is alive
 * and it is https or loopback, then the default port.
 */
export function candidateOrigins({ env = process.env, cfg = null, alive = isAlive } = {}) {
  const configured = urlOrigin(cfg?.t3?.url);
  if (configured) {
    if (!secureOrigin(configured)) throw new T3Error("t3_auth", "insecure_origin");
    return [{ origin: configured, source: "config" }];
  }
  const out = [];
  const file = runtimeStatePath(env);
  if (file) {
    let state = null;
    try { state = JSON.parse(fs.readFileSync(file, "utf8")); } catch { state = null; }
    const origin = urlOrigin(state?.origin);
    if (origin && secureOrigin(origin) && Number.isInteger(state?.pid) && alive(state.pid)) out.push({ origin, source: "runtime" });
  }
  if (!out.some((c) => c.origin === DEFAULT_ORIGIN)) out.push({ origin: DEFAULT_ORIGIN, source: "default" });
  return out;
}

async function httpJson(fetchFn, origin, pathname, {
  method = "GET", token = null, json, form, headers = {}, timeoutMs = 5_000,
} = {}) {
  const init = { method, redirect: "error",
    headers: { accept: "application/json", "x-t3-orchestration-protocol": String(PROTOCOL), ...headers } };
  if (token) init.headers.authorization = `Bearer ${token}`;
  if (json !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(json);
  } else if (form !== undefined) {
    init.headers["content-type"] = "application/x-www-form-urlencoded";
    init.body = new URLSearchParams(form).toString();
  }
  if (typeof AbortSignal?.timeout === "function") init.signal = AbortSignal.timeout(timeoutMs);
  let res;
  try { res = await fetchFn(origin + pathname, init); } catch { throw new T3Error("t3_not_running"); }
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  return { status: res.status, body };
}

/**
 * Finds the server and reads its environment (no token is sent). `environmentId` and `origin`: the signed-in
 * session's; a server with another id, or at another origin, is skipped (and `t3_auth`/`environment_mismatch` or
 * `origin_mismatch` is thrown when no other answers). Returns `{origin, environmentId, serverVersion, source}`.
 * Throws `t3_not_running`, `t3_auth`/`insecure_origin`, or `t3_protocol`/`protocol_mismatch`.
 */
export async function discover({ env = process.env, cfg = null, fetch: fetchFn = globalThis.fetch, environmentId = null,
  origin: pinned = null, alive = isAlive, timeoutMs = 3_000 } = {}) {
  let mismatch = null;
  let moved = false;
  let protocol = null;
  for (const c of candidateOrigins({ env, cfg, alive })) {
    let res;
    try { res = await httpJson(fetchFn, c.origin, "/.well-known/t3/environment", { timeoutMs }); } catch { continue; }
    const d = res.body;
    if (res.status !== 200 || !d || typeof d.environmentId !== "string" || !OPAQUE.test(d.environmentId)) continue;
    // Only a version number ever reaches a terminal or a log: the field is the server's text.
    const serverVersion = typeof d.serverVersion === "string" ? parseVersion(d.serverVersion) ?? null : null;
    if (d.orchestrationProtocolVersion !== PROTOCOL) {
      protocol ??= { version: Number.isInteger(d.orchestrationProtocolVersion) ? d.orchestrationProtocolVersion : 1,
        serverVersion };
      continue;
    }
    if (environmentId && d.environmentId !== environmentId) {
      mismatch = d.environmentId;
      continue;
    }
    if (pinned && c.origin !== pinned) {
      moved = true;
      continue;
    }
    return { origin: c.origin, environmentId: d.environmentId, source: c.source, serverVersion };
  }
  if (protocol) throw Object.assign(new T3Error("t3_protocol", "protocol_mismatch"), protocol);
  if (moved) throw new T3Error("t3_auth", "origin_mismatch");
  if (mismatch) throw new T3Error("t3_auth", "environment_mismatch");
  throw new T3Error("t3_not_running");
}

/**
 * Finds the server a session was issued for: the same environment at the same origin, or throws (`t3_auth`
 * `origin_unpinned` for a session stored without its origin, `origin_mismatch`, `environment_mismatch`). The token is
 * only ever sent to the origin this returns.
 */
export function discoverFor(s, opts) {
  const pinned = urlOrigin(s?.origin);
  if (!pinned || !secureOrigin(pinned)) return Promise.reject(new T3Error("t3_auth", "origin_unpinned"));
  return discover({ ...opts, environmentId: s.environment_id, origin: pinned });
}

// ---- the session -------------------------------------------------------------------------------------------------

/** `{token, session_id, expires_at, environment_id, origin, method: "cli"|"pair", issued_at}` or null. */
export function loadSession(home) {
  let s;
  try { s = readJson(paths(home).t3Session); } catch { return null; }
  if (!s || typeof s.token !== "string" || !s.token || typeof s.environment_id !== "string") return null;
  return s;
}

export function saveSession(home, session) {
  ensureDir(home);
  writeJsonAtomic(paths(home).t3Session, session);
}

export function deleteSession(home) {
  try { fs.unlinkSync(paths(home).t3Session); return true; } catch { return false; }
}

/** The `t3` command: on PATH, else ~/.t3/bin/t3. */
export function t3Bin(env = process.env) {
  return findBin("t3", { env, fallbacks: [path.join(".t3", "bin", "t3")] });
}

function withBaseDir(env, args) {
  const own = typeof env.T3CODE_HOME === "string" ? env.T3CODE_HOME.trim() : "";
  return own ? [...args, "--base-dir", own] : args;
}

/** The argv of `t3 auth session issue` (R12 step 2). */
export function issueArgv(env = process.env) {
  return withBaseDir(env, [
    "auth", "session", "issue",
    ...SESSION_SCOPES.flatMap((s) => ["--scope", s]),
    "--label", SESSION_LABEL, "--ttl", SESSION_TTL, "--json",
  ]);
}

export function revokeArgv(env, sessionId) {
  return withBaseDir(env, ["auth", "session", "revoke", sessionId]);
}

/** The JSON object in a command's output (logs may come before it). */
function parseJsonOut(text) {
  const s = String(text ?? "");
  const i = s.indexOf("{");
  const j = s.lastIndexOf("}");
  if (i < 0 || j <= i) return null;
  try { return JSON.parse(s.slice(i, j + 1)); } catch { return null; }
}

async function issueWithCli({ exec, env, bin }) {
  const res = await exec(bin, issueArgv(env), { env, timeoutMs: 30_000 });
  const out = res.code === 0 ? parseJsonOut(res.stdout) : null;
  if (!out || typeof out.token !== "string" || !out.token || typeof out.expiresAt !== "string") {
    throw new T3Error("t3_auth", "issue_failed");
  }
  return { token: out.token, session_id: typeof out.sessionId === "string" ? out.sessionId : null,
    expires_at: new Date(out.expiresAt).toISOString(), method: "cli" };
}

async function revokeWithCli({ exec, env, bin, sessionId }) {
  if (!bin || typeof sessionId !== "string" || !OPAQUE.test(sessionId)) return false;
  const res = await exec(bin, revokeArgv(env, sessionId), { env, timeoutMs: 30_000 });
  return res.code === 0;
}

async function exchangePairToken({ fetchFn, origin, pairToken, now }) {
  const res = await httpJson(fetchFn, origin, "/oauth/token", { method: "POST", timeoutMs: 10_000, form: {
    ...TOKEN_EXCHANGE, subject_token: pairToken, scope: SESSION_SCOPES.join(" "), client_label: SESSION_LABEL,
    client_device_type: "bot",
  } });
  const b = res.body;
  if (res.status !== 200 || !b || typeof b.access_token !== "string" || b.token_type !== "Bearer") {
    throw new T3Error("t3_auth", res.status === 200 ? "dpop_required" : "pair_token_refused");
  }
  const seconds = Number.isFinite(b.expires_in) ? b.expires_in : 0;
  return { token: b.access_token, session_id: null, expires_at: new Date(now() + seconds * 1000).toISOString(),
    method: "pair" };
}

/** The server's view of a bearer token: `{sessionId, expiresAt}`; throws `t3_auth` when it isn't accepted. */
async function checkToken(fetchFn, origin, token) {
  const res = await httpJson(fetchFn, origin, "/api/auth/session", { token });
  if (res.status !== 200 || res.body?.authenticated !== true) throw new T3Error("t3_auth", "token_refused");
  return {
    sessionId: typeof res.body.sessionId === "string" && OPAQUE.test(res.body.sessionId) ? res.body.sessionId : null,
    expiresAt: typeof res.body.expiresAt === "string" ? res.body.expiresAt : null,
  };
}

// ---- the catalog -------------------------------------------------------------------------------------------------

const AUTONOMY_OF = Object.fromEntries(Object.entries(RUNTIME_MODES).map(([k, v]) => [v, k]));

function str(v, max = 120) {
  return typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null;
}

/** The reasoning control of a model: a select descriptor with role `reasoning` or a known id. */
export function reasoningDescriptor(model) {
  const list = model?.capabilities?.optionDescriptors;
  if (!Array.isArray(list)) return null;
  return list.find((d) => d && d.type === "select" && Array.isArray(d.options) && typeof d.id === "string"
    && (d.role === "reasoning" || REASONING_IDS.has(d.id))) ?? null;
}

/** A usable provider (R12 step 4): enabled, installed, not unavailable, not in error or disabled. */
export function providerUsable(p) {
  return Boolean(p && p.enabled === true && p.installed === true && p.availability !== "unavailable"
    && p.status !== "error" && p.status !== "disabled" && typeof p.instanceId === "string" && OPAQUE.test(p.instanceId));
}

function plansByMessage(provider) {
  return provider?.driver === ANTIGRAVITY_DRIVER && provider.showInteractionModeToggle !== true;
}

/** The provider instance a run's target names, else the first one with its model; null when there is none. */
export function targetInstance(catalog, target) {
  if (typeof target?.provider_instance_id === "string" && target.provider_instance_id) return target.provider_instance_id;
  for (const [id, p] of catalog.byInstance) if (!target?.model || p.models.has(target.model)) return id;
  return null;
}

/**
 * `server.getConfig` → the app's catalog (R5) and what launching needs. Returns `{providers, byInstance}`:
 * `providers` as the probe reports them, `byInstance` Map(instanceId → {models: Map(slug → {reasoningId,
 * reasoning}), defaultModel, autonomy, planMode, planByMessage}). `planByMessage`: plan mode is a `/plan ` message
 * (Antigravity, recognised by its driver, as long as T3 Code offers no plan toggle for it).
 */
export function catalogFromConfig(config) {
  const providers = [];
  const byInstance = new Map();
  for (const p of Array.isArray(config?.providers) ? config.providers : []) {
    if (!providerUsable(p) || byInstance.has(p.instanceId)) continue;
    const models = [];
    const internal = new Map();
    for (const m of Array.isArray(p.models) ? p.models : []) {
      const id = str(m?.slug);
      if (!id || internal.has(id) || models.length >= MAX_MODELS) continue;
      const d = reasoningDescriptor(m);
      const reasoning = d ? d.options.map((o) => str(o?.id, 64)).filter(Boolean) : [];
      const def = d ? (str(d.options.find((o) => o?.isDefault === true)?.id, 64) ?? str(d.currentValue, 64)) : null;
      const entry = { id, name: str(m?.name) ?? id };
      if (m?.isDefault === true) entry.default = true;
      if (reasoning.length) {
        entry.reasoning = reasoning;
        entry.default_reasoning = def && reasoning.includes(def) ? def : reasoning[0];
      }
      models.push(entry);
      internal.set(id, { reasoningId: d ? d.id : null, reasoning, defaultReasoning: entry.default_reasoning ?? null });
    }
    if (!models.length) continue;
    const modes = Array.isArray(p.supportedRuntimeModes) ? p.supportedRuntimeModes : Object.values(RUNTIME_MODES);
    const autonomy = LEVELS.filter((l) => modes.includes(RUNTIME_MODES[l]));
    const planByMessage = plansByMessage(p);
    const planMode = p.showInteractionModeToggle === true || planByMessage;
    const defaultModel = models.find((m) => m.default)?.id ?? models[0].id;
    providers.push({ instance_id: p.instanceId, name: str(p.displayName) ?? p.instanceId, models, plan_mode: planMode,
      autonomy });
    byInstance.set(p.instanceId, { models: internal, defaultModel, autonomy, planMode, planByMessage });
  }
  return { providers, byInstance };
}

/** The launch choices for a run, or throws `model_unavailable`. */
export function launchChoice(catalog, run) {
  const target = run?.target ?? {};
  const instanceId = targetInstance(catalog, target);
  const p = instanceId ? catalog.byInstance.get(instanceId) : null;
  if (!p) throw new T3Error("model_unavailable", "provider");
  const model = typeof target.model === "string" && target.model ? target.model : p.defaultModel;
  const m = p.models.get(model);
  if (!m) throw new T3Error("model_unavailable", "model");
  const options = [];
  if (m.reasoningId) {
    const value = typeof target.reasoning === "string" && m.reasoning.includes(target.reasoning)
      ? target.reasoning : m.defaultReasoning;
    if (value) options.push({ id: m.reasoningId, value });
  }
  // The level asked (already capped to max_autonomy), else the highest one below it the provider supports. Triage and
  // cleanup only read the board: the highest mode the provider offers, up to `full`, whatever the target says. T3
  // Code no longer sets its agents' permissions by mode, so a lower cap may find no level at all; the prompt holds
  // them to reading (prompt.mjs `readLine`). The runner applies the same policy on every adapter.
  const readOnly = READ_ONLY_KINDS.includes(run?.kind);
  let want = readOnly ? "full" : LEVELS.includes(target.autonomy) ? target.autonomy : "auto";
  const level = LEVELS.slice(0, LEVELS.indexOf(want) + 1).reverse().find((l) => p.autonomy.includes(l));
  if (!level) throw new T3Error("model_unavailable", "autonomy");
  if (readOnly) want = level; // policy, not the owner's level lowered: never `autonomy_lowered`
  const plan = !readOnly && target.plan_mode === true;
  if (plan && !p.planMode) throw new T3Error("model_unavailable", "plan_mode");
  return {
    modelSelection: { instanceId, model, ...(options.length ? { options } : {}) },
    runtimeMode: RUNTIME_MODES[level],
    interactionMode: plan && !p.planByMessage ? "plan" : "default",
    planByMessage: plan && p.planByMessage,
    lowered: level !== want,
  };
}

// ---- the project -------------------------------------------------------------------------------------------------

function realpathOr(p, realpath) {
  try { return realpath(p); } catch { return null; }
}

/**
 * The live project whose real root is the checkout's real path (the repo root: a slot's path is the git top level),
 * `{project, archived}`, or null (one is created). A parent folder registered as a project (e.g. ~/Dev) never
 * captures the checkout (review 05 #13). An unarchived match wins over an archived one.
 */
export function pickProject(projects, checkout, { realpath = fs.realpathSync } = {}) {
  const target = realpathOr(checkout, realpath) ?? checkout;
  let best = null;
  for (const p of Array.isArray(projects) ? projects : []) {
    if (!p || p.deletedAt || typeof p.id !== "string" || typeof p.workspaceRoot !== "string") continue;
    if (realpathOr(p.workspaceRoot, realpath) !== target) continue;
    if (!best || (best.archivedAt && !p.archivedAt)) best = p;
  }
  return best ? { project: best, archived: Boolean(best.archivedAt) } : null;
}

// ---- the thread --------------------------------------------------------------------------------------------------

// Each id escaped as T3's own hosted links do (packages/shared/src/threadLinks.ts `hostedSegment`).
function segment(id) {
  return encodeURIComponent(id).replace(/[.!~*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** True for an origin the backend accepts over http, and that names no host: loopback, private, CGNAT, localhost. */
export function localOrigin(origin) {
  let u;
  try { u = new URL(origin); } catch { return false; }
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost") return true;
  const v = net.isIP(host);
  if (v === 4) {
    const [a, b] = host.split(".").map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (v === 6) return host === "::1" || /^f[cd]/i.test(host) || /^fe[89ab]/i.test(host);
  return false;
}

/** R12 step 8: the hosted app, the machine's own T3 web (a local address only), the deep link. */
export function threadLinks(origin, environmentId, threadId) {
  const tail = `${segment(environmentId)}/${segment(threadId)}`;
  const links = [{ kind: "t3_app", url: `${HOSTED_APP}/threads/${tail}` }];
  if (origin && localOrigin(origin)) links.push({ kind: "t3_server", url: `${origin}/${tail}` });
  links.push({ kind: "t3_deep_link", url: `t3code://threads/${tail}` });
  return links;
}

/**
 * The launch payload (R12 step 6). A batch's worktree starts from `origin/<default branch>`, never the checkout's
 * current HEAD (a feature branch the owner is on isn't the batch's base, review 05 #13): without a default branch
 * it throws `agent_error`/`default_branch_unknown`. A triage or cleanup thread works at the project root, the owner's
 * checkout itself; its prompt holds it to reading.
 */
export function launchPayload(run, { projectId, choice, prompt, defaultBranch = null, threadId }) {
  const readOnly = READ_ONLY_KINDS.includes(run.kind);
  const branch = plainBranch(defaultBranch);
  if (!readOnly && !branch) throw new T3Error("agent_error", "default_branch_unknown");
  const workspaceStrategy = readOnly ? { type: "root" }
    : { type: "worktree", baseRef: `origin/${branch}`, startFromOrigin: true };
  return {
    commandId: uuidv5(run.id),
    threadId,
    projectId,
    title: sessionName(run),
    modelSelection: choice.modelSelection,
    runtimeMode: choice.runtimeMode,
    interactionMode: choice.interactionMode,
    workspaceStrategy,
    initialMessage: { text: choice.planByMessage ? planMessage(prompt) : prompt, attachments: [] },
  };
}

/** The thread a run gets, fixed before launch so a connector that dies mid-launch can still follow it. */
export function threadIdFor(runId) {
  return uuidv5(`${runId}:t3-thread`);
}

/** The user message a continue run sends, fixed from its id: a restarted connector finds its turn by it. */
export function messageIdFor(runId) {
  return uuidv5(`${runId}:t3-message`);
}

/** The thread a continue run resumes (`resume.thread_id`), or null. */
export function resumeThread(run) {
  const id = run?.resume?.thread_id;
  return typeof id === "string" && OPAQUE.test(id) ? id : null;
}

/**
 * A continue run's turn: `message.dispatch` with the continue prompt, as T3 Code's own composer sends it. `plan`: the
 * active plan an approval implements (`sourcePlanRef`: T3 Code marks it implemented).
 */
export function turnPayload(run, { threadId, messageId, prompt, plan = null }) {
  return {
    type: "message.dispatch",
    commandId: uuidv5(run.id),
    threadId,
    messageId,
    text: prompt,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "start_immediately" },
    ...(plan ? { sourcePlanRef: { threadId, planId: plan.id } } : {}),
  };
}

/** A `proposed_plan` turn item's plan id and text, or null. */
function planItem(item) {
  return item && item.type === "proposed_plan" && typeof item.planId === "string" && typeof item.markdown === "string"
    ? item : null;
}

/** What following needs of a message, or null for one that isn't part of a turn's text. */
function messageOf(m) {
  if (!m || typeof m.id !== "string" || typeof m.text !== "string" || (m.role !== "user" && m.role !== "assistant")) return null;
  return { id: m.id, runId: typeof m.runId === "string" ? m.runId : null, role: m.role, text: m.text,
    streaming: m.streaming === true,
    source: typeof m.creationSource === "string" ? m.creationSource : null };
}

/**
 * `{runs, plans, requests, planTexts, messages}` Maps from a thread projection, and the thread's `worktree` (local
 * only); throws `t3_protocol` on a shape it can't read.
 * `planTexts`: plan id → markdown from the `proposed_plan` turn items (a bounded projection sends a plan that isn't
 * `active` without its text, which is then in its turn item).
 */
export function stateFromProjection(projection) {
  if (!projection || !Array.isArray(projection.runs)) throw new T3Error("t3_protocol", "projection");
  const byId = (list) => new Map((Array.isArray(list) ? list : []).filter((x) => x && typeof x.id === "string")
    .map((x) => [x.id, x]));
  const planTexts = new Map();
  for (const item of Array.isArray(projection.turnItems) ? projection.turnItems : []) {
    const p = planItem(item);
    if (p) planTexts.set(p.planId, p.markdown);
  }
  return { runs: byId(projection.runs), plans: byId(projection.plans), requests: byId(projection.runtimeRequests),
    planTexts, messages: byId((Array.isArray(projection.messages) ? projection.messages : []).map(messageOf)),
    worktree: projection.thread?.worktreePath ?? null };
}

/** Applies one `subscribeThread` item to the state. Returns false for an item it ignores. */
export function applyStreamItem(state, item) {
  if (!item || typeof item !== "object") throw new T3Error("t3_protocol", "item");
  if (item.kind === "snapshot") {
    Object.assign(state, stateFromProjection(item.projection));
    state.synced = true;
    return true;
  }
  if (item.kind !== "event" || !item.event || typeof item.event.type !== "string") return false;
  const { type, payload } = item.event;
  if (!payload || typeof payload !== "object" || typeof payload.id !== "string") return false;
  if (type === "run.created" || type === "run.updated") state.runs.set(payload.id, payload);
  else if (type === "plan.updated") state.plans.set(payload.id, payload);
  else if (type === "runtime-request.updated") state.requests.set(payload.id, payload);
  else if (type === "turn-item.updated" && planItem(payload)) (state.planTexts ??= new Map()).set(payload.planId, payload.markdown);
  else if (type === "message.updated" && messageOf(payload)) {
    (state.messages ??= new Map()).set(payload.id, messageOf(payload));
    return payload.streaming !== true;
  } else return false;
  return true;
}

const ordinalOf = (r) => (Number.isFinite(r?.ordinal) ? r.ordinal : 0);

/** The thread's last run (by ordinal), among the runs from `fromOrdinal` on when it is set. */
export function lastRun(runs, fromOrdinal = null) {
  let last = null;
  for (const r of runs.values()) {
    if (fromOrdinal !== null && ordinalOf(r) < fromOrdinal) continue;
    if (!last || ordinalOf(r) >= ordinalOf(last)) last = r;
  }
  return last;
}

/** The newest proposed plan that isn't superseded (an `active` one first), or null. */
export function latestPlan(state, runId = null) {
  let best = null;
  const rank = (p) => [p.status === "active" ? 1 : 0, ordinalOf(state.runs.get(p.runId))];
  for (const p of state.plans.values()) {
    if (p?.kind !== "proposed_plan" || p.status === "superseded" || (runId !== null && p.runId !== runId)) continue;
    if (!best) { best = p; continue; }
    const [a1, a2] = rank(p);
    const [b1, b2] = rank(best);
    if (a1 > b1 || (a1 === b1 && a2 >= b2)) best = p;
  }
  return best;
}

/** A plan's text, cut to PLAN_MAX_CHARS: its own markdown, else its turn item's; null when there is none. */
export function planText(state, plan) {
  if (!plan) return null;
  const own = typeof plan.markdown === "string" && plan.markdown.trim() ? plan.markdown : null;
  const item = state.planTexts?.get(plan.id);
  const text = own ?? (typeof item === "string" && item.trim() ? item : null);
  return text ? text.slice(0, PLAN_MAX_CHARS) : null;
}

const instanceOf = (run) => run?.providerInstanceId ?? run?.modelSelection?.instanceId ?? null;
/** Messages T3 Code sends itself (its restart, a background task that ended): they carry on the turn before them. */
const OWN_SOURCES = new Set(["server", "provider"]);

/**
 * The runs that made a plan by message, oldest first: the turn whose message starts with `/plan `, then T3 Code's own
 * turns after it, up to `run`. Empty when `run` isn't planning, or isn't on one of `instances` (Antigravity's).
 */
export function planTurns(state, run, instances) {
  const chain = [];
  for (let r = run; r && instances.has(instanceOf(r)); r = runBefore(state.runs, r)) {
    const message = state.messages?.get(r.userMessageId);
    chain.unshift(r);
    if (isPlanMessage(message?.text)) return chain;
    if (!OWN_SOURCES.has(message?.source)) break;
  }
  return [];
}

function runBefore(runs, run) {
  let best = null;
  for (const r of runs.values()) if (ordinalOf(r) < ordinalOf(run) && (!best || ordinalOf(r) > ordinalOf(best))) best = r;
  return best;
}

/**
 * The plan of `planTurns`: the newest plan file their messages link to that `read(file)` returns, else their final
 * messages. Null when they say nothing, or while one is still being written.
 */
export function messagePlan(state, turns, read) {
  const own = turns.map((r) => [...(state.messages?.values() ?? [])].filter((m) => m.role === "assistant" && m.runId === r.id));
  if (own.flat().some((m) => m.streaming)) return null;
  const said = own.map((list) => list.map((m) => m.text).filter((text) => text.trim()));
  for (const text of said.flat().reverse()) {
    for (const file of linkedPlanFiles(text)) {
      const plan = read(file);
      if (plan) return plan;
    }
  }
  return said.map((texts) => texts.at(-1)).filter(Boolean).join("\n\n") || null;
}

/**
 * R12 step 7: the thread's last run → the run's status. A proposed plan waiting for review carries its text
 * (`plan`, ≤ 10,000 characters), or no `plan` when T3 Code didn't send it. `fromOrdinal`: a continue run follows only
 * the turns from its own on (no run there yet: still `running`). `planOf(state, run)`: `{text}` when a completed run
 * planned by message (Antigravity), else null.
 */
export function mapThread(state, { fromOrdinal = null, planOf = () => null } = {}) {
  const run = lastRun(state.runs, fromOrdinal);
  if (!run) return { status: "running" };
  switch (run.status) {
    case "preparing": case "queued": case "starting": case "running":
      return { status: "running" };
    case "waiting":
      return [...state.requests.values()].some((q) => q?.status === "pending")
        ? { status: "waiting", detail_code: "input_needed" } : { status: "running" };
    case "completed": {
      const plan = latestPlan(state, run.id);
      const byMessage = plan ? null : planOf(state, run);
      if (!plan && !byMessage) return { status: "succeeded" };
      const text = plan ? planText(state, plan) : byMessage.text;
      return { status: "waiting", detail_code: "plan_ready", ...(text ? { plan: text } : {}) };
    }
    case "failed": return { status: "failed", error_code: "agent_error", detail_code: "t3_run_failed" };
    case "rolled_back": return { status: "failed", error_code: "agent_error", detail_code: "t3_rolled_back" };
    case "cancelled": case "interrupted": return { status: "cancelled" };
    default: return { status: "running" }; // a status this version doesn't know yet
  }
}

const isSet = (v) => v !== undefined && v !== null;
/** Work a subagent or a background item is still doing. */
const WORKING = new Set(["pending", "running", "waiting"]);
const BACKGROUND_ITEMS = new Set(["dynamic_tool", "subagent"]);
/** Background work T3 Code lets a thread settle with, unless the agent said it waits on it (a dev server, a watcher). */
const IDLE_BACKGROUND = new Set(["command", "monitor"]);

/**
 * Why a finished run's thread is left as it is, as a fixed code, or null when it can be settled. `turn`: the last run
 * the Tangence run followed. T3 Code itself checks only `settledOverride` and that nothing changed since the read, so
 * everything else that says the owner wants the thread, or that something still works in it, is checked here.
 * `projection` is the whole thread (`readWholeThread`): `getThreadProjection` holds only the newest history, where a
 * message the owner wrote early in a long run is missing and the oldest turn left can be theirs.
 */
export function settleBlocker(projection, turn) {
  const { thread } = projection;
  const list = (v) => (Array.isArray(v) ? v.filter(Boolean) : []);
  if (isSet(thread.deletedAt) || isSet(thread.archivedAt)) return "archived";
  if (thread.settledOverride === "settled" || isSet(thread.settledAt)) return "already_settled";
  if (isSet(thread.settledOverride)) return "reopened";
  if (isSet(thread.pinnedAt)) return "pinned";
  if (isSet(thread.snoozedUntil)) return "snoozed";
  if (isSet(thread.autoSettleDisabledAt)) return "auto_settle_off";
  const { runs, requests } = stateFromProjection(projection);
  const last = lastRun(runs);
  if (!last || last.id !== turn) return "newer_turn";
  if (last.status !== "completed") return "not_completed";
  if ([...runs.values()].some((r) => ACTIVE_RUN.has(r.status))) return "queued";
  if ([...requests.values()].some((q) => q.status === "pending")
    || list(thread.guestShare?.messages).some((m) => m.status === "pending")) return "request_pending";
  // Any message but the launch's and T3 Code's own (a wake, its restart) is somebody using the thread. What the owner
  // answered or wrote on an approval also comes from `server`, but as `user`; so does T3 Code's own "Continue where
  // you left off." after a usage limit, which its id tells apart.
  const first = [...runs.values()].reduce((a, b) => (ordinalOf(b) < ordinalOf(a) ? b : a));
  const own = (m) => isSet(m) && (m.createdBy === "user" ? String(m.id).startsWith("limit-resume:")
    : OWN_SOURCES.has(m.creationSource) || isSet(m.notification) || isSet(m.delegatedCompletion));
  const messages = list(projection.messages);
  const byId = new Map(messages.map((m) => [m.id, m]));
  if (messages.some((m) => m.role === "user" && m.id !== first.userMessageId && !own(m))
    || [...runs.values()].some((r) => r !== first && !own(byId.get(r.userMessageId)))) return "thread_used";
  const working = list(projection.subagents).some((s) => WORKING.has(s.status)
      || ["pending", "claimed"].includes(s.completionDelivery?.state))
    || list(projection.providerThreads).some((p) => (!isSet(thread.activeProviderThreadId) || p.id === thread.activeProviderThreadId)
      && list(p.pendingBackgroundTasks).some((b) => b.awaited === true || !IDLE_BACKGROUND.has(b.kind)))
    || list(projection.turnItems).some((i) => BACKGROUND_ITEMS.has(i.type) && WORKING.has(i.status)
      && !(i.type === "dynamic_tool" && i.input?.persistent === true))
    || list(thread.pullRequests).some((l) => isSet(l.watch) && l.source !== "stack-dismissed" && l.snapshot?.state !== "merged");
  return working ? "background_work" : null;
}

/**
 * The whole thread as it is now. A subscription's snapshot holds all of it unless the client asks for a bounded one;
 * `getThreadProjection` is always cut to the newest ~75 items. Rejects `t3_closed` when `signal` aborts.
 */
function readWholeThread(client, threadId, { timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    let sub = null;
    let done = false;
    const end = (settle, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      settle(value);
      sub?.cancel();
    };
    const onAbort = () => end(reject, new T3Error("t3_closed"));
    const timer = setTimeout(() => end(reject, new T3Error("t3_timeout")), timeoutMs);
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener("abort", onAbort);
    sub = client.stream("orchestration.subscribeThread", { threadId }, (item) => {
      if (item?.kind === "snapshot") end(resolve, item.projection);
    });
    sub.done.then(() => end(reject, new T3Error("t3_closed")), (err) => end(reject, err));
  });
}

/** `promise`, or a `t3_closed` rejection as soon as `signal` aborts. */
function untilAborted(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new T3Error("t3_closed"));
    if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function isFinal(ev) {
  return ev.status === "succeeded" || ev.status === "failed" || ev.status === "cancelled";
}

// ---- the adapter -------------------------------------------------------------------------------------------------

/**
 * @param {object} [o]
 * @param {string} [o.home]  TANGENCE_HOME (t3-session.json, connector.json)
 * @param {object} [o.env]
 * @param {Function} [o.fetch]  for the HTTP routes (well-known, tickets, projects, auth)
 * @param {Function} [o.WebSocket]
 * @param {Function} [o.exec]  `capture`-shaped runner for the `t3` command
 */
export function createT3Adapter({
  log = silentLogger, home = null, env = process.env, fetch: fetchFn = globalThis.fetch,
  WebSocket = globalThis.WebSocket, exec = capture, now = () => Date.now(), alive = isAlive,
  settleMs = 5_000, restartSettleMs = 60_000, cancelWaitMs = 30_000, reconnectMs = [1_000, 2_000, 5_000, 10_000, 30_000],
  pingMs = 10_000, realpath = fs.realpathSync, git = runGit,
} = {}) {
  let shared = null; // Promise<{client, conn}>
  let opening = false; // `shared` is still connecting: everyone who asks meanwhile gets it, not a socket of their own
  let users = 0;
  let lastConn = null;
  let catalogHash = null;
  const catalogListeners = new Set();
  let lastCatalog = null;
  // Every Antigravity instance seen: one removed or signed out while its plan waits is still recognised.
  const antigravity = new Set();
  let configWatch = null;
  const cfg = () => { try { return loadConnector(home); } catch { return null; } };

  // -- session and connection --

  async function session() {
    const s = home ? loadSession(home) : null;
    if (!s) throw new T3Error("t3_auth", "not_signed_in");
    const left = Date.parse(s.expires_at) - now();
    if (Number.isFinite(left) && left <= 0) throw new T3Error("t3_auth", "session_expired");
    if (s.method === "cli" && Number.isFinite(left) && left < REISSUE_BELOW_MS) return reissue(s);
    return s;
  }

  let reissuing = null;
  function reissue(old) {
    reissuing ??= (async () => {
      const bin = t3Bin(env);
      if (!bin) return old;
      try {
        const fresh = await issueWithCli({ exec, env, bin });
        const next = { ...fresh, environment_id: old.environment_id, origin: old.origin,
          issued_at: new Date(now()).toISOString() };
        saveSession(home, next);
        log.event("t3_session_reissued", { adapter: KIND });
        if (old.session_id) await revokeWithCli({ exec, env, bin, sessionId: old.session_id }).catch(() => false);
        return next;
      } catch (err) {
        log.event("t3_session_reissue_failed", { adapter: KIND, code: err?.code ?? "error" });
        return old;
      }
    })().finally(() => { reissuing = null; });
    return reissuing;
  }

  async function openConnection() {
    const s = await session();
    const conn = await discoverFor(s, { env, cfg: cfg(), fetch: fetchFn, alive });
    let res = await httpJson(fetchFn, conn.origin, "/api/auth/websocket-ticket/rpc", { method: "POST", token: s.token });
    if (res.status === 404) res = await httpJson(fetchFn, conn.origin, "/api/auth/websocket-ticket", { method: "POST", token: s.token });
    if (res.status === 401 || res.status === 403) throw new T3Error("t3_auth", "ticket_refused");
    if (res.status !== 200 || typeof res.body?.ticket !== "string" || !res.body.ticket) throw new T3Error("t3_protocol", "ticket");
    const ws = new URL("/ws", conn.origin);
    ws.protocol = ws.protocol === "https:" ? "wss:" : "ws:";
    ws.searchParams.set("orchestrationProtocol", String(PROTOCOL));
    ws.searchParams.set("wsTicket", res.body.ticket);
    const client = await connectRpc(ws.toString(), { WebSocket, pingMs });
    lastConn = conn;
    client.closed.then(() => { if (shared && current === client) { shared = null; current = null; } });
    current = client;
    return { client, conn };
  }
  let current = null;

  function acquire() {
    users += 1;
    if (!shared || (!opening && !current?.isOpen?.())) {
      current = null; // a socket that just closed: its `closed` handler must not drop the one opened here
      opening = true;
      const mine = openConnection();
      shared = mine;
      mine.then(() => { opening = false; }, () => { opening = false; if (shared === mine) shared = null; });
    }
    return shared;
  }

  function release() {
    users = Math.max(0, users - 1);
    if (users === 0 && current) {
      const c = current;
      current = null;
      shared = null;
      c.close();
    }
  }

  async function withClient(fn) {
    const ref = acquire();
    try {
      const { client, conn } = await ref;
      return await fn(client, conn);
    } finally {
      release();
    }
  }

  async function readCatalog(client) {
    const config = await client.request("server.getConfig", {}, { timeoutMs: 20_000 });
    if (!config || typeof config !== "object" || !Array.isArray(config.providers)) throw new T3Error("t3_protocol", "config");
    const catalog = catalogFromConfig(config);
    lastCatalog = catalog;
    for (const p of config.providers) {
      if (p?.driver === ANTIGRAVITY_DRIVER && typeof p.instanceId === "string") antigravity.add(p.instanceId);
    }
    const hash = crypto.createHash("sha256").update(JSON.stringify(catalog.providers)).digest("hex");
    const changed = catalogHash !== null && hash !== catalogHash;
    catalogHash = hash;
    if (changed) for (const cb of catalogListeners) { try { cb(); } catch { /* the manifest retries */ } }
    return catalog;
  }

  // Kept open while the connector listens: T3's config stream says when providers or models change.
  function watchConfig() {
    if (configWatch || !catalogListeners.size) return;
    const ref = acquire();
    const w = { stream: null, timer: null, stopped: false };
    configWatch = w;
    const stop = () => {
      if (w.stopped) return;
      w.stopped = true;
      if (w.timer) clearTimeout(w.timer);
      w.stream?.cancel();
      if (configWatch === w) configWatch = null;
      release();
    };
    w.stop = stop;
    ref.then(({ client }) => {
      if (w.stopped) return;
      w.stream = client.stream("subscribeServerConfig", { omitKeybindings: true }, () => {
        if (w.timer || w.stopped) return;
        w.timer = setTimeout(() => {
          w.timer = null;
          if (!w.stopped) readCatalog(client).catch(() => {});
        }, 2_000);
      });
      w.stream.done.then(stop, stop);
    }, stop);
  }

  // -- plans by message (Antigravity) --

  function planOf(state, run) {
    const turns = planTurns(state, run, antigravity);
    if (!turns.length) return null;
    const data = antigravityDataDir(t3Home(env));
    const text = messagePlan(state, turns, (file) => readPlanFile(file, data));
    if (!text) return {};
    const home = env.HOME ?? env.USERPROFILE;
    const both = (p) => [p, p ? realpathOr(p, realpath) : null];
    const plan = withoutLocalPaths(text, { t3Home: t3Home(env), homes: both(home),
      checkouts: [state.worktree, ...Object.values(cfg()?.slots ?? {}).map((s) => s?.path)].flatMap(both) });
    return { text: plan.slice(0, PLAN_MAX_CHARS) };
  }

  /** After a restart the instances may not be known yet; they are only read for a thread with a `/plan ` message. */
  async function knowInstances(client, state) {
    if (lastCatalog || ![...state.messages.values()].some((m) => m.role === "user" && isPlanMessage(m.text))) return;
    await readCatalog(client);
  }

  // -- events --

  /**
   * `continued`: a continue run's handle, which follows only the turns from `fromOrdinal` on (null until known: the
   * turn whose user message is `messageId`, else the thread's last). `superseded`: a continue run took over the thread;
   * `detached`: the runner let go of the run. Either way the follow ends quietly and nothing stops the thread.
   */
  function makeHandle({ runId, threadId, planSince = null, origin = null, environmentId = null, continued = false,
    fromOrdinal = null, messageId = null }) {
    let wake = null;
    const handle = {
      runId, threadId, planSince, origin, environmentId, cancelRequested: false, cancelAt: null,
      continued, fromOrdinal, messageId, superseded: false, detached: false,
      turn: null, // the thread's last run when the follow ended (`settle`)
      poke() { const w = wake; wake = null; w?.(); },
      wait(ms) {
        return new Promise((r) => {
          const t = setTimeout(() => { wake = null; r(); }, ms);
          wake = () => { clearTimeout(t); r(); };
        });
      },
    };
    let abandoned = false;
    Object.defineProperty(handle, "abandoned", {
      get: () => abandoned, set: (v) => { abandoned = Boolean(v); if (abandoned) handle.poke(); }, enumerable: true,
    });
    return handle;
  }

  // The handles followed per thread: a continue run's start supersedes the others on its thread (the old waiting run's
  // follower stops; it posts nothing more and never stops the thread).
  const onThread = new Map(); // threadId → Set<handle>

  function register(handle) {
    let set = onThread.get(handle.threadId);
    if (!set) onThread.set(handle.threadId, set = new Set());
    // Reattached after a restart: a batch run is older than any continue run on its thread (between two continue
    // runs, the claim's `ended` list says which one is over).
    if (handle.continued) supersedeOthers(handle, { all: false });
    else if ([...set].some((h) => h.continued && !h.abandoned)) supersede(handle);
    set.add(handle);
  }

  /** A continue run takes the thread over: the other runs followed on it stop following (`all`: continue runs too). */
  function supersedeOthers(handle, { all = true } = {}) {
    for (const other of onThread.get(handle.threadId) ?? []) {
      if (other !== handle && (all || !other.continued)) supersede(other);
    }
  }

  function unregister(handle) {
    const set = onThread.get(handle.threadId);
    set?.delete(handle);
    if (set && !set.size) onThread.delete(handle.threadId);
  }

  function supersede(handle) {
    if (handle.superseded) return;
    handle.superseded = true;
    handle.abandoned = true;
    log.event("t3_follow_superseded", { run_id: handle.runId, adapter: KIND });
  }

  /** A continue handle's first turn, once the thread is read: the one its message started, else the last one. */
  function resolveFrom(handle, state) {
    if (!handle.continued || handle.fromOrdinal !== null) return;
    const mine = handle.messageId ? [...state.runs.values()].find((r) => r?.userMessageId === handle.messageId) : null;
    const from = mine ?? lastRun(state.runs);
    if (from) handle.fromOrdinal = ordinalOf(from);
  }

  async function sendStop(handle, commandId) {
    try {
      await withClient((client) => client.request("orchestration.dispatchCommand", {
        type: "thread.stop", commandId, threadId: handle.threadId, reason: "Cancelled from Tangence",
      }, { timeoutMs: 15_000 }));
    } catch (err) {
      log.event("t3_stop_failed", { run_id: handle.runId, code: typeof err?.code === "string" ? err.code : "error" });
    }
  }

  async function* follow(handle) {
    register(handle);
    try {
      yield* followThread(handle);
    } finally {
      unregister(handle);
    }
  }

  async function* followThread(handle) {
    let failures = 0;
    let lastKey = null;
    // After a dropped connection (T3 Code restarting), an ended run may be followed by its continuation: the settle
    // window is longer until the thread is seen working again (review 05 #12).
    let recovering = false;
    while (!handle.abandoned) {
      const state = { runs: new Map(), plans: new Map(), requests: new Map(), planTexts: new Map(),
        messages: new Map(), synced: false };
      let planHold = null; // a plan without its text yet: until when to wait for it
      let broken = null; // the stream's end: an error, or "ended"
      let changed = false;
      let ref;
      let held = false;
      const letGo = () => { if (held) { held = false; release(); } };
      try {
        ref = acquire();
        held = true;
        const { client } = await ref;
        const sub = client.stream("orchestration.subscribeThread", { threadId: handle.threadId }, (item) => {
          try {
            if (applyStreamItem(state, item)) { changed = true; handle.poke(); }
          } catch (err) {
            broken = err;
            handle.poke();
          }
        });
        sub.done.then(() => { broken ??= new T3Error("t3_closed"); handle.poke(); },
          (err) => { broken ??= err; handle.poke(); });
        let settleUntil = null;
        while (!handle.abandoned && !broken) {
          if (state.synced) {
            resolveFrom(handle, state);
            await knowInstances(client, state);
            if (broken || handle.abandoned) continue; // it happened meanwhile, with nobody waiting for the poke
          }
          const from = { fromOrdinal: handle.fromOrdinal, planOf };
          if (handle.cancelRequested && state.synced) {
            // `cancelled` only once T3 Code shows the run stopped (review 05 #12); a run that ended another way
            // first reports how it ended; one still working after the wait is a failed stop.
            const run = lastRun(state.runs, handle.fromOrdinal);
            const ev = mapThread(state, from);
            let end = null;
            if (!run) {
              // A continue run's turn may not be there yet (its message on its way): wait for it, and stop it too.
              if (!handle.continued || now() - handle.cancelAt >= cancelWaitMs) end = { status: "cancelled" };
              else handle.stopBeforeTurn = true;
            } else if (run.status === "cancelled" || run.status === "interrupted" || ev.detail_code === "plan_ready") {
              end = { status: "cancelled" };
            } else if (!ACTIVE_RUN.has(run.status) && isFinal(ev)) {
              end = ev;
            } else if (now() - handle.cancelAt >= cancelWaitMs) {
              end = { status: "failed", error_code: "agent_error", detail_code: "t3_stop_failed" };
            } else if (handle.stopBeforeTurn && !handle.restopped) {
              handle.restopped = true; // the first stop reached the thread before this turn did
              sendStop(handle, uuidv5(`${handle.runId}:stop:${run.id}`));
            }
            if (end) {
              sub.cancel();
              letGo();
              yield end;
              return;
            }
          } else if (handle.cancelRequested && now() - handle.cancelAt >= cancelWaitMs) {
            sub.cancel();
            letGo();
            yield { status: "failed", error_code: "agent_error", detail_code: "t3_stop_failed" };
            return;
          }
          if (state.synced && (changed || (planHold !== null && now() >= planHold))) {
            changed = false;
            failures = 0;
            const ev = mapThread(state, from);
            if (isFinal(ev)) {
              // A continuation run may follow; wait for a quiet moment (longer just after a reconnect).
              settleUntil ??= now() + (recovering ? restartSettleMs : settleMs);
              planHold = null;
            } else {
              settleUntil = null;
              recovering = false;
              if (ev.detail_code === "plan_ready") handle.planSince ??= now();
              else handle.planSince = null;
              const key = `${ev.status}|${ev.detail_code ?? ""}`;
              // A plan is reported once (the backend makes its review from the first `waiting`): its text may come
              // just after the plan itself, so a plan without one waits a moment for it.
              const holdForText = key !== lastKey && ev.detail_code === "plan_ready" && !ev.plan
                && (planHold === null || now() < planHold);
              if (holdForText) planHold ??= now() + settleMs;
              else if (key !== lastKey) {
                lastKey = key;
                planHold = null;
                yield { ...ev, session_key: `t3:${handle.threadId}`, external: { thread_id: handle.threadId } };
              } else planHold = null;
            }
          }
          if (settleUntil !== null && now() >= settleUntil) {
            const ev = mapThread(state, from);
            if (isFinal(ev)) {
              handle.turn = lastRun(state.runs, handle.fromOrdinal)?.id ?? null;
              sub.cancel();
              letGo();
              yield ev;
              return;
            }
            settleUntil = null;
          }
          if (handle.planSince !== null && now() - handle.planSince >= PLAN_BACKSTOP_MS) {
            sub.cancel();
            letGo();
            yield { status: "failed", error_code: "plan_expired" };
            return;
          }
          const cancelLeft = handle.cancelRequested ? Math.max(10, handle.cancelAt + cancelWaitMs - now()) : Infinity;
          const holdLeft = planHold !== null ? Math.max(10, planHold - now()) : Infinity;
          await handle.wait(Math.min(cancelLeft, holdLeft,
            settleUntil !== null ? Math.max(10, settleUntil - now()) : 60_000));
        }
        sub.cancel();
      } catch (err) {
        broken ??= err;
      } finally {
        letGo();
      }
      if (handle.abandoned) return;
      const code = broken?.code;
      if (code === "t3_auth" || code === "t3_protocol") {
        yield { status: "failed", error_code: code };
        return;
      }
      if (code === "t3_failed" && /NotFound|Missing|Deleted/.test(broken?.tag ?? "")) {
        yield { status: "failed", error_code: "agent_error", detail_code: "t3_thread_missing" };
        return;
      }
      // T3 Code restarting, the socket dropped, the server busy: follow again after a pause.
      const delay = reconnectMs[Math.min(failures, reconnectMs.length - 1)];
      failures += 1;
      recovering = true;
      log.event("t3_watch_retry", { run_id: handle.runId, code: typeof code === "string" ? code : "error", delay_ms: delay });
      await handle.wait(delay);
    }
  }

  // -- the interface --

  return {
    kind: KIND,

    async probe() {
      if (!home || !loadSession(home)) return unavailableProbe(KIND);
      try {
        // Every probe (5 min) renews a CLI session nearing its end, even while the socket stays open (review 05 #6).
        await session();
        return await withClient(async (client, conn) => {
          const catalog = await readCatalog(client);
          watchConfig();
          return { kind: KIND, version: conn.serverVersion, available: true, tangence_mcp: null,
            providers: catalog.providers };
        });
      } catch (err) {
        log.event("t3_probe_failed", { adapter: KIND, code: typeof err?.code === "string" ? err.code : "error" });
        return unavailableProbe(KIND, lastConn?.serverVersion ?? null);
      }
    },

    onCatalogChange(cb) {
      catalogListeners.add(cb);
      return () => {
        catalogListeners.delete(cb);
        if (!catalogListeners.size) configWatch?.stop();
      };
    },

    async start(run, ctx) {
      if (run.kind === "continue") return startContinue(run, ctx);
      const threadId = threadIdFor(run.id);
      // A cancel during these steps ends the start before the thread is launched (`ctx.signal`).
      const signal = ctx.signal;
      throwIfCancelled(signal);
      try {
        return await withClient(async (client, conn) => {
          throwIfCancelled(signal);
          const catalog = await readCatalog(client);
          throwIfCancelled(signal);
          const choice = launchChoice(catalog, run);
          const projects = await httpJson(fetchFn, conn.origin, "/api/projects", { token: (await session()).token, timeoutMs: 10_000 });
          throwIfCancelled(signal);
          if (projects.status === 401 || projects.status === 403) throw new T3Error("t3_auth", "projects");
          if (projects.status !== 200 || !Array.isArray(projects.body?.projects)) throw new T3Error("t3_protocol", "projects");
          const projectId = await ensureProject(conn, projects.body.projects, run, ctx.checkout);
          throwIfCancelled(signal);
          const slot = cfg()?.slots?.[run.slot_id];
          const readOnly = READ_ONLY_KINDS.includes(run.kind);
          const defaultBranch = readOnly ? null
            : plainBranch(slot?.default_branch) ?? await gitDefaultBranch(ctx.checkout, { git });
          throwIfCancelled(signal);
          const payload = launchPayload(run, { projectId, choice, prompt: ctx.prompt, threadId, defaultBranch });
          ctx.onSpawn?.({ external: { thread_id: threadId } });
          let result;
          try {
            result = await client.request("orchestration.launchThread", payload, { timeoutMs: 60_000 });
          } catch (err) {
            if (err?.code !== "t3_timeout" && err?.code !== "t3_closed") throw err;
            // The same commandId returns the same thread: one retry on a fresh socket.
            result = await withClient((c) => c.request("orchestration.launchThread", payload, { timeoutMs: 60_000 }));
          }
          const got = typeof result?.threadId === "string" && OPAQUE.test(result.threadId) ? result.threadId : null;
          if (!got) throw new T3Error("t3_protocol", "launch_result");
          log.event("t3_thread_launched", { run_id: run.id, adapter: KIND, code: result.resumed === true ? "resumed" : "created" });
          const handle = makeHandle({ runId: run.id, threadId: got, origin: conn.origin, environmentId: conn.environmentId });
          return {
            external: { thread_id: got },
            session_key: `t3:${got}`,
            links: threadLinks(conn.origin, conn.environmentId, got),
            resume_command: null,
            handle,
            pid: null,
            // The provider lacks the runtime mode asked: a lower one was launched; the runner reports it.
            ...(choice.lowered ? { detail_code: "autonomy_lowered" } : {}),
          };
        });
      } catch (err) {
        if (err?.code === "cancelled") throw err; // the runner reports the run cancelled
        const code = startCode(err);
        const detail = typeof err?.detail === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(err.detail) ? err.detail : undefined;
        log.event("t3_start_failed", { run_id: run.id, adapter: KIND, code, detail_code: detail });
        throw Object.assign(new Error(code), { code, ...(detail ? { detail_code: detail } : {}) });
      }
    },

    /**
     * The thread id the prompt hands the agent for `check_in`: the thread the connector launches, or for a continue
     * run the thread it resumes.
     */
    checkInId(run) {
      if (run?.kind === "continue") {
        const id = resumeThread(run);
        return id ? { client: "t3", id } : null;
      }
      return typeof run?.id !== "string" ? null : { client: "t3", id: threadIdFor(run.id) };
    },

    /** True when this run plans by message: T3 Code has no plan to approve in the thread (prompt.mjs says so). */
    planByMessage(run) {
      return lastCatalog?.byInstance.get(targetInstance(lastCatalog, run?.target))?.planByMessage === true;
    },

    events: (handle) => follow(handle),

    async cancel(handle) {
      // A run that no longer owns the thread (a continue run took it over, or the runner let go) never stops it.
      if (!handle || handle.cancelRequested || handle.superseded || handle.detached) return;
      handle.cancelRequested = true;
      handle.cancelAt = now();
      try {
        await sendStop(handle, uuidv5(`${handle.runId}:stop`));
      } finally {
        handle.poke();
      }
    },

    /**
     * The runner lets go of a run that ended on the backend without a cancel (a plan answered in Tangence: a continue
     * run now works in the same thread). Its follow ends quietly; the thread is never stopped.
     */
    detach(handle) {
      if (!handle || handle.detached) return;
      handle.detached = true;
      handle.abandoned = true;
    },

    /**
     * One try at settling the thread of a finished run: a fresh read, `settleBlocker`, then `thread.auto-settle` on
     * what was read. Never `thread.settle`: it has no check that the thread is still as read, and it unpins and
     * unsnoozes. T3 Code keeps a refused command's id refused, so each try has its own, fixed from the run id.
     * A refusal, a dropped socket and work still ending are worth another try, on a new read. An older T3 Code answers
     * a command it doesn't know as a payload it can't decode (`t3_protocol`): not tried again, like `t3_auth`.
     * `signal` lets go of the socket at once, so a request T3 Code never answers can't hold up the connector's stop.
     */
    async settle(record, { turn, attempt, signal }) {
      const threadId = record?.external?.thread_id;
      if (typeof threadId !== "string" || !OPAQUE.test(threadId)) return { result: "failed", code: "no_thread" };
      try {
        return await withClient(async (client) => {
          const projection = await readWholeThread(client, threadId, { timeoutMs: 20_000, signal });
          const snapshotAt = projection?.thread?.updatedAt; // an ISO string, sent back as it came
          if (typeof snapshotAt !== "string" || !Number.isFinite(Date.parse(snapshotAt))) throw new T3Error("t3_protocol", "projection");
          const blocker = settleBlocker(projection, turn);
          if (blocker) return { result: blocker === "background_work" ? "retry" : "skipped", code: blocker };
          await untilAborted(client.request("orchestration.dispatchCommand", { type: "thread.auto-settle",
            commandId: uuidv5(`${record.run_id}:t3-settle:${attempt}`), threadId, snapshotAt }, { timeoutMs: 15_000 }), signal);
          return { result: "settled" };
        });
      } catch (err) {
        const code = typeof err?.code === "string" ? err.code : "error";
        return { result: ["t3_failed", "t3_closed", "t3_timeout", "t3_not_running"].includes(code) ? "retry" : "failed", code };
      }
    },

    async reattach(record) {
      const threadId = record?.external?.thread_id;
      if (typeof threadId !== "string" || !OPAQUE.test(threadId)) throw new T3Error("agent_error", "no_thread");
      // When the plan started waiting, as the runner stored it; a record from before plan_since: its last write.
      const since = record.status === "waiting" ? Date.parse(record.plan_since ?? record.updated_at ?? "") : NaN;
      // A continue run follows its own turn on (found again by its message id), else the thread's last one.
      const continued = record.kind === "continue";
      return makeHandle({ runId: record.run_id, threadId, planSince: Number.isFinite(since) ? since : null, continued,
        messageId: continued ? messageIdFor(record.run_id) : null });
    },

    finish: () => null, // nothing to read back: a run that can't be followed is reported connector_restarted

    /** `tangence doctor`'s T3 Code lines: `[{level: ok|warn|fail|info, text, more?}]`. No socket is opened. */
    async doctor() {
      return t3DoctorLines({ home, env, cfg: cfg(), fetch: fetchFn, exec, now, alive });
    },
  };

  /**
   * A continue run (the owner answered the plan in Tangence): a new turn in the thread the plan was made in, with the
   * continue prompt. Approve works the batch (`default` mode, the plan marked implemented when it is still active);
   * Request changes stays in plan mode. On Antigravity both run in `default` mode, there is no plan to mark, and changes
   * are asked with `/plan ` again. A turn newer than the plan already there (approved in T3 Code meanwhile, or
   * this run's own after a restart) is followed instead of starting another. The message's commandId is derived from
   * the run id: a retry replays it.
   */
  async function startContinue(run, ctx) {
    const signal = ctx.signal;
    try {
      const threadId = resumeThread(run);
      if (!threadId) throw new T3Error("agent_error", "resume_missing");
      throwIfCancelled(signal);
      return await withClient(async (client, conn) => {
        const read = () => client.request("orchestration.getThreadProjection", { threadId }, { timeoutMs: 20_000 })
          .catch((err) => {
            if (err?.code === "t3_failed") throw new T3Error("agent_error", "t3_thread_missing");
            throw err;
          });
        const projection = await read();
        throwIfCancelled(signal);
        const state = stateFromProjection(projection);
        // The thread's provider now: the owner may have switched it in T3 Code since the plan.
        const instance = instanceOf(projection.thread) ?? run.target?.provider_instance_id;
        const byMessage = (lastCatalog ?? await readCatalog(client)).byInstance.get(instance)?.planByMessage
          ?? antigravity.has(instance);
        throwIfCancelled(signal);
        const plan = byMessage ? null : latestPlan(state);
        const planRun = plan ? state.runs.get(plan.runId) ?? null : null;
        const last = lastRun(state.runs);
        let fromOrdinal = null;
        let newer = null;
        if (planRun) {
          fromOrdinal = ordinalOf(planRun) + 1;
          newer = lastRun(state.runs, fromOrdinal);
        } else if (last && ACTIVE_RUN.has(last.status)) {
          newer = last; // no plan to place it after: a turn already working is the one to follow
          fromOrdinal = ordinalOf(last);
        } else {
          fromOrdinal = last ? ordinalOf(last) + 1 : null;
        }
        const messageId = messageIdFor(run.id);
        // This run's own turn, sent before a restart: followed, whatever it became.
        const own = [...state.runs.values()].find((r) => r?.userMessageId === messageId);
        if (own) newer = own;
        const handle = makeHandle({ runId: run.id, threadId, origin: conn.origin, environmentId: conn.environmentId,
          continued: true, fromOrdinal: newer ? ordinalOf(newer) : fromOrdinal, messageId });
        // Before anything is sent: the old waiting run's follower on this thread stops (it posts nothing more and
        // never stops the thread), and a connector that dies now finds the thread in the run file.
        supersedeOthers(handle);
        ctx.onSpawn?.({ external: { thread_id: threadId } });
        let code = "followed";
        if (!newer) {
          const planning = run.target?.plan_mode === true;
          const mode = planning && !byMessage ? "plan" : "default";
          const commands = [];
          if (projection.thread?.interactionMode !== mode) {
            commands.push({ type: "thread.interaction-mode.set", commandId: uuidv5(`${run.id}:t3-mode`), threadId,
              interactionMode: mode });
          }
          commands.push(turnPayload(run, { threadId, messageId,
            prompt: planning && byMessage ? planMessage(ctx.prompt) : ctx.prompt,
            plan: mode === "default" && plan?.status === "active" ? plan : null }));
          try {
            await dispatchAll(client, commands);
            code = "dispatched";
          } catch (err) {
            if (err?.code !== "t3_failed") throw err;
            // Refused (the plan approved in T3 Code meanwhile: it is no longer active): a newer turn is followed.
            const again = stateFromProjection(await read());
            const turn = lastRun(again.runs, fromOrdinal ?? 0);
            if (!turn) throw new T3Error("agent_error", "t3_turn_refused");
            handle.fromOrdinal = ordinalOf(turn);
          }
        }
        log.event("t3_turn_started", { run_id: run.id, adapter: KIND, code });
        return {
          external: { thread_id: threadId },
          session_key: `t3:${threadId}`,
          links: threadLinks(conn.origin, conn.environmentId, threadId),
          resume_command: null,
          handle,
          pid: null,
        };
      });
    } catch (err) {
      if (err?.code === "cancelled") throw err;
      const code = startCode(err);
      const detail = typeof err?.detail === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(err.detail) ? err.detail : undefined;
      log.event("t3_start_failed", { run_id: run.id, adapter: KIND, code, detail_code: detail });
      throw Object.assign(new Error(code), { code, ...(detail ? { detail_code: detail } : {}) });
    }
  }

  /** Dispatches the commands in order; one retry of all of them on a fresh socket (their commandIds replay). */
  async function dispatchAll(client, commands) {
    const send = async (c) => {
      for (const cmd of commands) await c.request("orchestration.dispatchCommand", cmd, { timeoutMs: 30_000 });
    };
    try {
      await send(client);
    } catch (err) {
      if (err?.code !== "t3_timeout" && err?.code !== "t3_closed") throw err;
      await withClient(send);
    }
  }

  async function ensureProject(conn, projects, run, checkout) {
    const found = pickProject(projects, checkout, { realpath });
    const token = (await session()).token;
    if (found && !found.archived) return found.project.id;
    const mutation = found
      ? { type: "project.update", commandId: uuidv5(`${run.id}:t3-project-unarchive`), projectId: found.project.id,
        archived: false }
      : { type: "project.create", commandId: uuidv5(`${run.id}:t3-project`), projectId: uuidv5(`${run.id}:t3-project-id`),
        title: path.basename(checkout) || "Tangence", workspaceRoot: realpathOr(checkout, realpath) ?? checkout };
    const res = await httpJson(fetchFn, conn.origin, "/api/projects/mutate", { method: "POST", token, json: mutation,
      timeoutMs: 20_000 });
    if (res.status === 401 || res.status === 403) throw new T3Error("t3_auth", "project_mutate");
    if (res.status !== 200 || typeof res.body?.id !== "string") throw new T3Error("agent_error", "project_mutate");
    log.event("t3_project_ready", { run_id: run.id, adapter: KIND, code: found ? "unarchived" : "created" });
    return res.body.id;
  }
}

// ---- doctor, login, logout -----------------------------------------------------------------------------------------

function day(iso) {
  return typeof iso === "string" ? iso.slice(0, 10) : "?";
}

/** The doctor's T3 Code lines (R12; brief 05 step 4): server, protocol, environment, session, `t3 --version`. */
export async function t3DoctorLines({ home, env = process.env, cfg = null, fetch: fetchFn = globalThis.fetch,
  exec = capture, now = () => Date.now(), alive = isAlive } = {}) {
  const lines = [];
  const s = home ? loadSession(home) : null;
  if (!s) {
    lines.push({ level: "warn", text: "t3_code: not signed in to T3 Code.", more: ["Sign in: tangence t3 login"] });
    return lines;
  }
  let conn;
  try {
    conn = await discoverFor(s, { env, cfg, fetch: fetchFn, alive });
  } catch (err) {
    if (err.detail === "insecure_origin") {
      lines.push({ level: "fail", text: "t3_code: t3.url is plain http on an address that isn't this machine.",
        more: ["Use https, or a loopback address: tangence config set t3.url <url>"] });
    } else if (err.detail === "origin_mismatch" || err.detail === "origin_unpinned") {
      lines.push({ level: "fail", text: "t3_code: T3 Code answers at another address than the one tangence signed in to.",
        more: ["Sign in again: tangence t3 login"] });
    } else if (err.detail === "protocol_mismatch") {
      lines.push({ level: "fail", text: `t3_code ${err.serverVersion ?? ""}`.trimEnd()
        + `: T3 Code speaks orchestration protocol ${err.version}; this tangence needs ${PROTOCOL}.`,
      more: ["Update T3 Code, or a tangence release that supports it."] });
    } else if (err.detail === "environment_mismatch") {
      lines.push({ level: "fail", text: "t3_code: the T3 Code running here isn't the one tangence signed in to.",
        more: ["Sign in again: tangence t3 login"] });
    } else {
      lines.push({ level: "warn", text: "t3_code: T3 Code isn't running (no server answered).",
        more: ["Start T3 Code, or set its address: tangence config set t3.url <url>"] });
    }
    return lines;
  }
  lines.push({ level: "ok", text: `t3_code ${conn.serverVersion ?? ""}`.trimEnd()
    + ` at ${conn.origin}: protocol ${PROTOCOL}, environment ${conn.environmentId}` });
  let tokenOk = true;
  try { await checkToken(fetchFn, conn.origin, s.token); } catch (err) { tokenOk = err?.code !== "t3_auth"; }
  const left = Date.parse(s.expires_at) - now();
  const days = Number.isFinite(left) ? Math.max(0, Math.floor(left / 86_400_000)) : null;
  if (!tokenOk || (Number.isFinite(left) && left <= 0)) {
    lines.push({ level: "fail", text: "T3 Code no longer accepts tangence's session.", more: ["Sign in again: tangence t3 login"] });
  } else if (s.method === "pair" && Number.isFinite(left) && left < REISSUE_BELOW_MS) {
    lines.push({ level: "warn", text: `T3 Code session expires ${day(s.expires_at)} (${days} days left).`,
      more: ["Sign in again before then: tangence t3 login --pair-token <token>"] });
  } else {
    lines.push({ level: "ok", text: `T3 Code session expires ${day(s.expires_at)} (${days} days left)`
      + (s.method === "cli" ? "; renewed automatically" : "") });
  }
  const bin = t3Bin(env);
  if (!bin) {
    lines.push({ level: "info", text: "No t3 command on this machine: the session isn't renewed automatically." });
  } else {
    const v = await exec(bin, ["--version"], { env, timeoutMs: 5_000 });
    const cliVersion = v.code === 0 ? parseVersion(v.stdout) : null;
    if (!cliVersion) lines.push({ level: "warn", text: "The t3 command didn't report a version." });
    else if (conn.serverVersion && cliVersion !== conn.serverVersion) {
      lines.push({ level: "warn", text: `t3 command ${cliVersion}, T3 Code server ${conn.serverVersion}.`,
        more: ["Update the older one so session renewal keeps working."] });
    } else lines.push({ level: "ok", text: `t3 command ${cliVersion}` });
  }
  return lines;
}

/**
 * `tangence t3 login [--pair-token <token>]`: issues a session with the `t3` command (or exchanges the pairing
 * token), checks it against the running server and stores it. A session already stored is revoked once the new one
 * works. Returns the exit code.
 */
export async function t3Login({ home, env = process.env, cfg = null, fetch: fetchFn = globalThis.fetch, exec = capture,
  out: rawOut, pairToken = null, now = () => Date.now(), alive = isAlive }) {
  const out = (line) => rawOut(terminalSafe(line, 400)); // server text (a version, an id) is in some lines
  let conn;
  try {
    conn = await discover({ env, cfg, fetch: fetchFn, alive });
  } catch (err) {
    if (err.detail === "insecure_origin") {
      out("t3.url is plain http on an address that isn't this machine: tangence won't send a session there.");
      out("Use https, or a loopback address: tangence config set t3.url <url>");
    } else if (err.detail === "protocol_mismatch") {
      out(`T3 Code ${err.serverVersion ?? ""} speaks orchestration protocol ${err.version}; this tangence needs ${PROTOCOL}.`.replace("  ", " "));
    } else {
      out("T3 Code isn't running on this machine. Start it, then run `tangence t3 login` again.");
      out("(If it listens elsewhere: tangence config set t3.url <url>)");
    }
    return 1;
  }
  const bin = t3Bin(env);
  let issued;
  try {
    if (typeof pairToken === "string" && pairToken.trim()) {
      issued = await exchangePairToken({ fetchFn, origin: conn.origin, pairToken: pairToken.trim(), now });
    } else if (bin) {
      issued = await issueWithCli({ exec, env, bin });
    } else {
      out("The t3 command isn't on this machine. In a terminal where T3 Code is installed, run:");
      out(`  t3 pair ${SESSION_SCOPES.map((s) => `--scope ${s}`).join(" ")}`);
      out("then, within 5 minutes:");
      out("  tangence t3 login --pair-token <token>");
      return 1;
    }
    const seen = await checkToken(fetchFn, conn.origin, issued.token);
    if (!issued.session_id && seen.sessionId) issued.session_id = seen.sessionId;
    if (seen.expiresAt && issued.method === "pair") issued.expires_at = new Date(seen.expiresAt).toISOString();
  } catch (err) {
    const why = err?.detail === "pair_token_refused" ? "T3 Code refused the pairing token (expired, used, or without both scopes)."
      : err?.detail === "dpop_required" ? "T3 Code issued a key-bound token, which tangence can't use yet."
        : err?.detail === "issue_failed" ? "`t3 auth session issue` failed."
          : "T3 Code didn't accept the new session.";
    out(`Couldn't sign in to T3 Code: ${why}`);
    return 1;
  }
  const old = loadSession(home);
  // Pinned: the token is only ever sent back to this origin and this environment (security review 05 #1).
  saveSession(home, { ...issued, environment_id: conn.environmentId, origin: conn.origin,
    issued_at: new Date(now()).toISOString() });
  if (old?.session_id && old.session_id !== issued.session_id) await revokeWithCli({ exec, env, bin, sessionId: old.session_id }).catch(() => false);
  out(`Signed in to T3 Code ${conn.serverVersion ?? ""} (environment ${conn.environmentId}).`.replace("  ", " "));
  out(issued.method === "cli"
    ? `The session expires ${day(issued.expires_at)}; tangence renews it while it runs.`
    : `The session expires ${day(issued.expires_at)}. Sign in again with a new pairing token before then.`);
  return 0;
}

/** `tangence t3 logout`: revokes the session (with the `t3` command when it has an id) and deletes the file. */
export async function t3Logout({ home, env = process.env, exec = capture, out }) {
  const s = loadSession(home);
  if (!s) {
    out("Not signed in to T3 Code.");
    return 0;
  }
  const bin = t3Bin(env);
  const revoked = await revokeWithCli({ exec, env, bin, sessionId: s.session_id }).catch(() => false);
  deleteSession(home);
  out(revoked ? "Signed out of T3 Code: the session was revoked and its token deleted."
    : "Signed out: the token was deleted. Revoke the \"Tangence connector\" session in T3 Code's settings (Access) too.");
  return 0;
}
