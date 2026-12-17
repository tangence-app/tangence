// The run loop (plan R6, R10, R15): claim runs, check each against what the owner allowed on this machine, start
// it through its adapter, follow its events to the end, and report every step to Tangence in order. Events are
// queued in the run file first, so a backend outage or a connector restart loses none of them.
//
// Claims: on connect (relay `onConnected`), on each `run.wake`, every 5 minutes, and a second after a run stops
// taking a place here (it finished, was detached or ended elsewhere: queued work, a plan's continue run, starts now,
// not at the next 5-minute claim; a burst of ends makes one claim), with
// `{max: max_runs - running - held, active: [run ids this connector still reports on]}`. One live Claude Code or
// Codex run per checkout (they work in the owner's checkout, review 05 #2): another one for it is held, claimed and
// reported in `active`, until the first ends.
// A T3 Code run waiting on its owner (a plan to approve, a question) is idle in its thread, for hours or days: it
// takes no place (not counted in `running` above, nor in the relay's `active_runs`) until it runs again, but stays
// followed and in `active`. Going to `waiting` frees its place (a claim a second later); going back to `running`
// takes one again, even past `max_runs`, since the owner chose to resume it.
// Per claimed run, within the 90 s lease: the slot exists (`repo_missing`), the adapter is on and available
// (`adapter_unavailable`), the model is in its catalog (`model_unavailable`), the autonomy is lowered to
// `max_autonomy` (`detail_code: autonomy_lowered`); then the prompt, `adapter.start`, `starting` with the external
// ids it returned, and `running` / `waiting` / the end as the adapter reports them.
// A `run.cancel` before the agent exists never starts it: every await on the way (the checkout, the probe, the
// adapter's own reads, which watch `ctx.signal`) is followed by a check, and the run ends `cancelled` with nothing
// else posted. Once the agent exists, `starting` is queued before the cancel's `cancelled`.
// A triage run reads the default branch as the remote has it now (triage-view.mjs): the checkout is fetched and the
// agent works in a detached worktree at `origin/<default>`, removed when the run ends; the checkout's own branch is
// never touched. It still takes the checkout like any headless run.
// A cleanup run reads the same view, on an adapter that can hold it to read-only git (read-only-git.mjs; any other
// fails `agent_error`/`bad_kind` before anything starts), at `ask` like triage. Its caps (`limits`, from the claim):
// `max_deep_checks` goes into the prompt, `max_turns` to the adapter, and `wall_minutes` (60 when missing) is a hard
// stop: the agent is cancelled that long after its start and the run ends failed `timed_out`/`wall_time` (also after
// a restart). With no view of the default branch, a cleanup run fails `agent_error`/`no_view`: never the checkout.
import fs from "node:fs";
import { loadConnector, capAutonomy } from "./config.mjs";
import { buildPrompt, INTERACTIVE_PLAN_ADAPTERS, READ_ONLY_KINDS } from "./prompt.mjs";
import { cleanupRefusal, runLimits } from "./read-only-git.mjs";
import { FINAL_STATUSES, PLAN_MAX_CHARS, cleanEvent } from "./adapters/index.mjs";
import { RUN_ID_RE, sameProcess as defaultSameProcess, pidStartTime as defaultPidStartTime } from "./runs-store.mjs";
import { isAlive as defaultIsAlive, signalAgent as defaultSignalAgent } from "./spawn.mjs";
import { backoffDelay } from "./relay.mjs";
import { silentLogger } from "./log.mjs";
import { openView, closeView, sweepViews, viewPath } from "./triage-view.mjs";

export const CLAIM_INTERVAL_MS = 5 * 60_000;
/** How long after a run frees its place the follow-up claim waits (the other ends of a burst join it). */
export const FREED_CLAIM_MS = 1_000;
export const PROBE_TIMEOUT_MS = 15_000;
/** A minute of a run's `limits.wall_minutes` (tests shorten it). */
export const WALL_MINUTE_MS = 60_000;
/** A cleanup run's hard stop when the claim gives no `limits.wall_minutes` (an older backend). */
export const CLEANUP_WALL_MINUTES = 60;
/** Codes an adapter may throw from `start()` that the runner reports as they are (plan R20). */
export const START_ERROR_CODES = Object.freeze([
  "repo_missing", "adapter_unavailable", "model_unavailable", "tangence_mcp_missing", "t3_not_running", "t3_auth",
  "t3_protocol", "agent_exit", "agent_error", "read_only", "sandbox_unavailable",
]);
const WAIT_REASONS = ["plan_ready", "input_needed"];
const LINK_SCHEMES = ["https:", "http:", "t3code:"];
const STOP = Symbol("stop");
const THREW = Symbol("threw");
/** A `run.cancel` for a run this connector doesn't track yet (its claim answer is still on the way) is kept this long. */
export const EARLY_CANCEL_MS = 120_000;
export const EARLY_CANCEL_MAX = 64;
/** Backoff attempts are capped here (the delay is capped at 30 s anyway); retry logs thin out after the first few. */
const MAX_ATTEMPT = 30;
/** How long a revoke waits for the cancelled agents to exit (SIGINT, SIGTERM and SIGKILL fit in it). */
export const REVOKE_WAIT_MS = 25_000;
const EXTERNAL_KEYS = ["thread_id", "session_id"];
const LEVELS = ["ask", "edits", "auto", "full"];
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
/**
 * Adapters whose agent works in the owner's checkout itself (no worktree of its own): at most one live run of these
 * per checkout, so two agents never switch one folder between two branches. T3 Code makes a worktree per thread.
 */
export const CHECKOUT_EXCLUSIVE_ADAPTERS = Object.freeze(["claude_code", "codex"]);
const OPAQUE_ID = /^[A-Za-z0-9._:-]{1,200}$/;

const realClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (id) => clearInterval(id),
};

/** Links an adapter returned, kept only when they look like links (the backend checks R18's schemes again). */
export function cleanLinks(links) {
  if (!Array.isArray(links)) return [];
  const out = [];
  for (const l of links) {
    if (!l || typeof l.kind !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(l.kind)) continue;
    if (typeof l.url !== "string" || l.url.length > 2048) continue;
    let u;
    try { u = new URL(l.url); } catch { continue; }
    if (!LINK_SCHEMES.includes(u.protocol) || u.username || u.password) continue;
    out.push({ kind: l.kind, url: l.url });
    if (out.length >= 10) break;
  }
  return out;
}

/**
 * What an adapter returned as external ids, kept only as `{thread_id?, session_id?}` opaque ids (plan R5/R19:
 * nothing local leaves the machine; the backend strips again). Null when nothing usable is left.
 */
export function cleanExternal(external) {
  if (!external || typeof external !== "object") return null;
  const out = {};
  for (const k of EXTERNAL_KEYS) if (typeof external[k] === "string" && OPAQUE_ID.test(external[k])) out[k] = external[k];
  return Object.keys(out).length ? out : null;
}

/** A session key is an opaque id (`<kind>:<id>`), never a path. */
export function cleanSessionKey(value) {
  return typeof value === "string" && OPAQUE_ID.test(value) ? value : null;
}

/** A resume command is a short command line with no path in it (`/`, `\`, `~`) and no control character. */
export function cleanResumeCommand(value) {
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (!s || s.length > 500 || /[\\/~]/.test(s) || /\p{Cc}/u.test(s)) return null;
  return s;
}

/** True when the target's model is in the adapter's catalog, or when the catalog lists no models to check. */
export function modelAvailable(probe, target = {}) {
  if (typeof target.model !== "string" || !target.model) return true;
  const providers = Array.isArray(probe?.providers) ? probe.providers : [];
  if (!providers.length) return true;
  const pool = target.provider_instance_id
    ? providers.filter((p) => p?.instance_id === target.provider_instance_id)
    : providers;
  return pool.some((p) => Array.isArray(p?.models) && p.models.some((m) => m?.id === target.model));
}

/**
 * The provider a run targets in a probe: by `provider_instance_id`, else the probe's only (or first) provider.
 */
function targetProvider(probe, target = {}) {
  const providers = Array.isArray(probe?.providers) ? probe.providers : [];
  if (target.provider_instance_id) return providers.find((p) => p?.instance_id === target.provider_instance_id) ?? null;
  return providers[0] ?? null;
}

/**
 * Lowers `level` to the highest level at or below it that the provider offers (R10: Claude Code as root has no
 * `full`). `{level, lowered}`; unchanged when the provider lists no levels or none at or below `level` (the
 * adapter then decides, e.g. `ask` on a headless agent).
 */
export function capToProvider(level, provider) {
  const offered = Array.isArray(provider?.autonomy) ? provider.autonomy : null;
  const i = LEVELS.indexOf(level);
  if (!offered || i < 0 || offered.includes(level)) return { level, lowered: false };
  const below = LEVELS.slice(0, i).reverse().find((l) => offered.includes(l));
  return below ? { level: below, lowered: true } : { level, lowered: false };
}

/** The backend event for an adapter's final event (02's shapes). Headless plan mode ends `waiting` on the plan. */
export function finalBody(record, ev) {
  if (ev.status === "succeeded") {
    if (!record.plan_headless) return { type: "succeeded" };
    if (typeof ev.plan === "string" && ev.plan.trim()) {
      return { type: "waiting", reason: "plan", plan: ev.plan.slice(0, PLAN_MAX_CHARS) };
    }
    return { type: "failed", error_code: "agent_error", detail_code: "plan_missing" };
  }
  if (ev.status === "cancelled") return { type: "cancelled" };
  const detail = ev.detail_code ?? record.detail_code ?? null;
  return { type: "failed", error_code: ev.error_code ?? "agent_error", ...(detail ? { detail_code: detail } : {}) };
}

function normalizeRun(claimed) {
  const target = { ...(claimed.target && typeof claimed.target === "object" ? claimed.target : {}) };
  if (typeof target.plan_mode !== "boolean" && typeof claimed.plan_mode === "boolean") target.plan_mode = claimed.plan_mode;
  return { ...claimed, id: claimed.run_id, target };
}

function isDir(p) {
  try { return typeof p === "string" && fs.statSync(p).isDirectory(); } catch { return false; }
}

function withTimeout(promise, ms, clock) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = clock.setTimeout(() => reject(new Error("timeout")), ms); }),
  ]).finally(() => clock.clearTimeout(timer));
}

/**
 * @param {object} o
 * @param {object} o.api  createApi(): `claim(body)`, `postEvent(runId, body)`
 * @param {string} o.home  TANGENCE_HOME (connector.json is re-read for every claim and launch)
 * @param {object} o.registry  adapters/index.mjs registry
 * @param {object} o.store  runs-store.mjs store
 * @param {() => Map<string, object>} [o.probes]  the latest probes (manifest sync); an adapter missing there is probed
 * @param {(activeRuns: number) => void} [o.onLoad]  the number of running agents changed (relay `load`)
 * @param {(code: string) => void} [o.onRevoked]  a 401 from the backend: the connector must stop
 */
export function createRunner({
  api, home, registry, store, probes = () => new Map(), log = silentLogger, env = process.env, clock = realClock,
  random = Math.random, onLoad = () => {}, onRevoked = () => {}, claimIntervalMs = CLAIM_INTERVAL_MS,
  freedClaimMs = FREED_CLAIM_MS, probeTimeoutMs = PROBE_TIMEOUT_MS, sameProcess = defaultSameProcess,
  pidStartTime = defaultPidStartTime, isAlive = defaultIsAlive, signalAgent = defaultSignalAgent,
  exclusiveAdapters = CHECKOUT_EXCLUSIVE_ADAPTERS, views = { openView, closeView, sweepViews },
  wallMinuteMs = WALL_MINUTE_MS,
}) {
  /** run_id → {record, handle, adapter, live, waiting, cancelRequested, posting, task} */
  const tracked = new Map();
  /** run_id → expiry: cancels that arrived before the claim answer that hands this connector the run. */
  const earlyCancels = new Map();
  let stopped = false;
  let revoked = false;
  let interval = null;
  let claiming = null;
  let claimAgain = false;
  /** The follow-up claim after a run freed its place (one for a burst; dropped when a claim starts first). */
  let freedTimer = null;
  let resolveStop;
  const stopSignal = new Promise((r) => { resolveStop = () => r(STOP); });
  const sleepers = new Set();
  /** checkout (real path) → the run id of its live headless run; runs waiting for it are `held` (not live). */
  const checkoutOwners = new Map();

  const iso = () => new Date(clock.now()).toISOString();
  /** Runs whose agent is live here: followed, cancelled on a revoke, kept until they end. */
  const liveCount = () => [...tracked.values()].filter((e) => e.live).length;
  /**
   * Places on this machine: live runs, less those idle waiting on their owner (`setWaiting`). What claims are bounded
   * by (with the held runs) and what the relay reports as `active_runs`.
   */
  const placesTaken = () => [...tracked.values()].filter((e) => e.live && !e.waiting).length;
  const activeIds = () => [...tracked.entries()]
    .filter(([, e]) => !e.record.orphaned && (!e.record.final || e.record.pending_events.length))
    .map(([id]) => id);

  function sleep(ms) {
    return new Promise((resolve) => {
      const s = { resolve };
      s.timer = clock.setTimeout(() => { sleepers.delete(s); resolve(); }, ms);
      sleepers.add(s);
    });
  }

  function setLive(entry, live) {
    if (entry.live === live) return;
    entry.live = live;
    try { onLoad(placesTaken()); } catch { /* the relay may be closed */ }
    // A run becoming held still takes its place; a run that was waiting on its owner had freed its place already.
    if (!live && !entry.heldFor && !entry.waiting) placeFreed();
  }

  /**
   * A run on an adapter whose session the owner answers in (T3 Code) reported `waiting` (a plan to approve, a
   * question) or `running` again. Waiting, it is idle, maybe for days: it frees its place (claims, relay load) but
   * stays tracked, followed and in `active` (the backend's keep-alive and `connector_lost` sweep need it there).
   * Running again (the owner answered in T3 Code), it takes its place back even when that puts the machine past
   * `max_runs`: the owner chose to resume it, so it is never held, delayed or cancelled for capacity; the claims just
   * take nothing more until the machine is under its cap again. Headless runs (Claude Code, Codex) end their process
   * when their plan waits, so they never come here.
   */
  function setWaiting(entry, waiting) {
    if (Boolean(entry.waiting) === waiting) return;
    if (waiting && !INTERACTIVE_PLAN_ADAPTERS.includes(entry.record.adapter)) return;
    entry.waiting = waiting;
    if (!entry.live) return;
    try { onLoad(placesTaken()); } catch { /* the relay may be closed */ }
    if (waiting) placeFreed();
  }

  /**
   * A run stopped taking a place on this machine: claim again shortly, since the claim that freed it (its `ended`) or
   * the last one counted it. Only a real change of places schedules one, so an `ended` the backend repeats for a run
   * already closed claims nothing more.
   */
  function placeFreed() {
    if (stopped || revoked || freedTimer !== null) return;
    freedTimer = clock.setTimeout(() => {
      freedTimer = null;
      claim().catch(() => {});
    }, freedClaimMs);
    freedTimer?.unref?.();
  }

  function persist(entry, patch) {
    entry.record = store.write({ ...entry.record, ...patch });
  }

  function handleRevoked(code) {
    if (revoked) return;
    revoked = true;
    log.event("runner_revoked", { code });
    try { onRevoked(code); } catch { /* main stops everything */ }
  }

  // ---- reporting ---------------------------------------------------------------------------------------------

  /** Queues one backend event in the run file (with `patch` in the same write), then posts the queue in order. */
  function enqueue(entry, body, patch = {}) {
    if (entry.record.orphaned) {
      persist(entry, patch);
      return;
    }
    persist(entry, { ...patch, pending_events: [...entry.record.pending_events, { at: iso(), ...body }] });
    kickPoster(entry);
  }

  function kickPoster(entry) {
    if (entry.posting || stopped) return;
    entry.posting = drain(entry).catch((err) => {
      log.event("run_post_error", { run_id: entry.record.run_id, code: typeof err?.code === "string" ? err.code : "error" });
    }).finally(() => {
      entry.posting = null;
      if (!stopped && !revoked && !entry.record.orphaned && entry.record.pending_events.length) kickPoster(entry);
      else forgetIfDone(entry);
    });
  }

  async function drain(entry) {
    const runId = entry.record.run_id;
    let attempt = 0;
    while (!stopped && !revoked && !entry.record.orphaned && entry.record.pending_events.length) {
      const body = entry.record.pending_events[0];
      let res;
      try {
        res = await api.postEvent(runId, body);
      } catch (err) {
        if (stopped) return;
        if (err?.revoked || err?.status === 401) {
          handleRevoked(err.code ?? "machine_revoked");
          return;
        }
        if ((err?.status === 404 && err?.code === "run_not_found") || err?.code === "bad_run_id") {
          // The backend doesn't know this run for this machine: stop reporting it (a running agent is left to finish).
          persist(entry, { orphaned: true, pending_events: [] });
          log.event("run_orphaned", { run_id: runId, code: err.code, http_status: err.status || undefined });
          return;
        }
        if (err?.status === 422) {
          // The backend refused this event as sent (`invalid_event`): drop it and keep the ones after it.
          log.event("run_event_rejected", { run_id: runId, status: body.type, code: err?.code, http_status: 422 });
          persist(entry, { pending_events: entry.record.pending_events.slice(1) });
          continue;
        }
        // Everything else is retried: 5xx, 429, network, a 404 or 403 from an edge or proxy, a 2xx that isn't JSON.
        const delay = Math.max(err?.retryAfterMs ?? 0, Math.round(backoffDelay(Math.min(attempt, MAX_ATTEMPT), random)));
        attempt += 1;
        if (attempt <= 5 || attempt % 50 === 0) {
          log.event("run_event_retry", { run_id: runId, status: body.type, code: err?.code, http_status: err?.status,
            attempt, delay_ms: delay });
        }
        await sleep(delay);
        continue;
      }
      attempt = 0;
      persist(entry, { pending_events: entry.record.pending_events.slice(1) });
      log.event("run_event_posted", { run_id: runId, status: body.type });
      // 02's RunEventOut: a connector that reads `cancelled` stops the agent (a cancel it missed while offline).
      if (res && typeof res === "object" && res.status === "cancelled" && !entry.record.final) {
        log.event("run_cancel", { run_id: runId, code: "event_response" });
        cancelAgent(entry);
      }
    }
  }

  /**
   * Asks the adapter to stop the agent (once a handle exists; before that, the launch checks `cancelRequested` and the
   * adapter's start its `signal`).
   */
  function cancelAgent(entry) {
    entry.cancelRequested = true;
    entry.abort?.abort(); // an adapter still starting stops before its spawn
    entry.wake?.(); // a run held for its checkout ends now
    if (!entry.handle || !entry.adapter || entry.record.final) return Promise.resolve();
    const runId = entry.record.run_id;
    return Promise.resolve().then(() => entry.adapter.cancel(entry.handle)).catch(() => {
      log.event("run_cancel_failed", { run_id: runId });
    });
  }

  /**
   * The claim answer listed this run in `ended`: it is over on the backend (cancelled, or ended another way). Stop the
   * agent and close the record without posting anything more. A run that `succeeded` there (a plan answered in
   * Tangence) on an adapter that can let go of it (`detach`: T3 Code) is left alone instead: its continue run works
   * in the same thread, which a stop would end.
   */
  function endedElsewhere(entry, status) {
    const runId = entry.record.run_id;
    log.event("run_ended_elsewhere", { run_id: runId, status: typeof status === "string" ? status : undefined });
    persist(entry, { orphaned: true, pending_events: [], ...(entry.live ? {} : { final: true }) });
    entry.wake?.();
    if (entry.live && status === "succeeded" && entry.handle && typeof entry.adapter?.detach === "function") {
      try { entry.adapter.detach(entry.handle); } catch { cancelAgent(entry); }
    } else if (entry.live) cancelAgent(entry); // the follow loop ends the record; nothing is posted (orphaned)
    else forgetIfDone(entry);
  }

  /** The adapter let go of the run (detached, or another run took its session over): closed, nothing posted. */
  function closeDetached(entry) {
    releaseCheckout(entry);
    persist(entry, { orphaned: true, final: true, pending_events: [] });
    setLive(entry, false);
    log.event("run_detached", { run_id: entry.record.run_id, adapter: entry.record.adapter });
  }

  function forgetIfDone(entry) {
    const rec = entry.record;
    if (entry.live || entry.task || entry.posting) return;
    if (rec.final && (rec.orphaned || !rec.pending_events.length)) tracked.delete(rec.run_id);
  }

  // ---- one run -----------------------------------------------------------------------------------------------

  /**
   * A run's hard stop (`limits.wall_minutes`): at `deadline` (ms since the epoch) the agent is cancelled, and its end
   * is reported failed `timed_out`/`wall_time` (`finishRun`). Kept in the run file, so a restarted connector that
   * adopts the agent keeps the same deadline.
   */
  function armWallTime(entry, deadline) {
    clearWallTime(entry);
    if (!Number.isFinite(deadline)) return;
    entry.wallTimer = clock.setTimeout(() => {
      entry.wallTimer = null;
      if (stopped || entry.record.final || !entry.live) return;
      entry.wallTimedOut = true;
      persist(entry, { wall_timed_out: true });
      log.event("run_wall_time", { run_id: entry.record.run_id, adapter: entry.record.adapter });
      cancelAgent(entry);
    }, Math.max(0, deadline - clock.now()));
    entry.wallTimer?.unref?.();
  }

  function clearWallTime(entry) {
    if (entry.wallTimer == null) return;
    clock.clearTimeout(entry.wallTimer);
    entry.wallTimer = null;
  }

  function finishRun(entry, ev) {
    clearWallTime(entry);
    if ((entry.wallTimedOut || entry.record.wall_timed_out) && ev.status !== "succeeded") {
      // Stopped at its wall time: whatever the cancel made of the end, the run failed for that reason.
      ev = { status: "failed", error_code: "timed_out", detail_code: "wall_time",
        ...(Number.isInteger(ev.offset) ? { offset: ev.offset } : {}) };
    }
    releaseCheckout(entry);
    if (entry.record.final) {
      setLive(entry, false);
      return;
    }
    const body = finalBody(entry.record, ev);
    enqueue(entry, body, { status: ev.status, final: true, ...(Number.isInteger(ev.offset) ? { offset: ev.offset } : {}) });
    setLive(entry, false);
    log.event("run_finished", { run_id: entry.record.run_id, adapter: entry.record.adapter, status: body.type,
      error_code: body.error_code, detail_code: body.detail_code });
  }

  function progressBody(entry, ev) {
    if (ev.status === "running") {
      // `external` too: a Codex thread id that came after `starting` (review 05 #5) reaches the backend here.
      const external = cleanExternal(entry.record.external);
      return { type: "running", session_key: entry.record.session_key ?? null, links: entry.record.links ?? [],
        resume_command: entry.record.resume_command ?? null, ...(external ? { external } : {}) };
    }
    const reason = WAIT_REASONS.includes(ev.detail_code) ? ev.detail_code : "input_needed";
    return { type: "waiting", reason, ...(ev.plan ? { plan: ev.plan.slice(0, PLAN_MAX_CHARS) } : {}) };
  }

  function onProgress(entry, ev) {
    setWaiting(entry, ev.status === "waiting");
    const patch = { status: ev.status };
    if (Number.isInteger(ev.offset)) patch.offset = ev.offset;
    const sessionKey = cleanSessionKey(ev.session_key);
    if (sessionKey) patch.session_key = sessionKey;
    const resumeCommand = cleanResumeCommand(ev.resume_command);
    if (resumeCommand) patch.resume_command = resumeCommand;
    const external = cleanExternal(ev.external);
    if (external) patch.external = { ...(entry.record.external ?? {}), ...external };
    // When a plan started waiting (T3 Code): kept in the run file so a restarted connector's 49-hour backstop counts
    // from then, not from the file's last write.
    if (ev.status === "waiting" && ev.detail_code === "plan_ready") patch.plan_since = entry.record.plan_since ?? iso();
    else if (entry.record.plan_since) patch.plan_since = null;
    const key = `${ev.status}|${ev.detail_code ?? ""}`;
    if (key === entry.lastProgress) {
      persist(entry, patch);
      return;
    }
    entry.lastProgress = key;
    entry.record = { ...entry.record, ...patch };
    enqueue(entry, progressBody(entry, ev), patch);
    log.event("run_progress", { run_id: entry.record.run_id, status: ev.status, detail_code: ev.detail_code });
  }

  /** Follows the adapter's events to the final one. Returns early (leaving the agent running) on stop(). */
  async function follow(entry) {
    const it = entry.adapter.events(entry.handle)[Symbol.asyncIterator]();
    for (;;) {
      let r;
      try {
        r = await Promise.race([it.next(), stopSignal]);
      } catch {
        r = THREW;
      }
      if (r === STOP || stopped) {
        if (entry.handle) entry.handle.abandoned = true;
        Promise.resolve().then(() => it.return?.()).catch(() => {});
        return;
      }
      if (r === THREW) {
        // The adapter can't follow the agent any more: stop it rather than leave it working unsupervised.
        log.event("run_events_failed", { run_id: entry.record.run_id, code: "events_error" });
        await cancelAgent(entry);
        finishRun(entry, { status: "failed", error_code: "agent_error" });
        return;
      }
      if (r.done) {
        if (entry.handle?.detached || entry.handle?.superseded) return closeDetached(entry);
        break;
      }
      let ev;
      try { ev = cleanEvent(r.value); } catch { continue; }
      if (FINAL_STATUSES.includes(ev.status)) {
        finishRun(entry, ev);
        return;
      }
      onProgress(entry, ev);
    }
    finishRun(entry, { status: "failed", error_code: "agent_error" }); // the events ended without a final one
  }

  // ---- one checkout, one headless agent ------------------------------------------------------------------------

  function checkoutKey(dir) {
    try { return fs.realpathSync(dir); } catch { return dir; }
  }

  function wakeHeld(key) {
    for (const e of tracked.values()) if (e.heldFor === key) e.wake?.();
  }

  function releaseCheckout(entry) {
    const key = entry.checkoutKey;
    if (!key) return;
    entry.checkoutKey = null;
    if (checkoutOwners.get(key) === entry.record.run_id) checkoutOwners.delete(key);
    wakeHeld(key);
  }

  /**
   * Takes the checkout for a headless run, waiting while another live headless run has it (review 05 #2). A held run
   * stays claimed on the backend and listed in `active` (its lease and batch hold are renewed by every claim; a lapsed
   * lease is taken back by its late `starting`), isn't counted as running, and starts when the checkout is free.
   * False when it must not start: cancelled, ended elsewhere, or the connector is stopping.
   */
  async function takeCheckout(entry, key) {
    const runId = entry.record.run_id;
    for (;;) {
      if (stopped || entry.cancelRequested || entry.record.final || entry.record.orphaned) return false;
      const owner = checkoutOwners.get(key);
      if (!owner || owner === runId || !tracked.has(owner)) {
        checkoutOwners.set(key, runId);
        entry.checkoutKey = key;
        if (entry.heldFor) {
          entry.heldFor = null;
          setLive(entry, true);
          log.event("run_checkout_free", { run_id: runId });
        }
        return true;
      }
      if (!entry.heldFor) {
        entry.heldFor = key;
        setLive(entry, false);
        log.event("run_held", { run_id: runId, code: "checkout_busy" });
      }
      await new Promise((resolve) => {
        entry.wake = () => { entry.wake = null; resolve(); };
        if (stopped) entry.wake();
      });
    }
  }

  async function startRun(entry, run) {
    const runId = run.id;
    const fail = (code, detail) => finishRun(entry, { status: "failed", error_code: code, ...(detail ? { detail_code: detail } : {}) });
    // After each await before the spawn: a cancel that came meanwhile ends the run here, with nothing started.
    const cancelledBeforeSpawn = (step) => {
      if (!entry.cancelRequested) return false;
      log.event("run_cancelled_before_spawn", { run_id: runId, code: step });
      finishRun(entry, { status: "cancelled" });
      return true;
    };
    const kind0 = run.target.adapter;
    if (exclusiveAdapters.includes(kind0)) {
      const slot0 = loadConnector(home).slots?.[run.slot_id];
      if (slot0 && isDir(slot0.path) && !(await takeCheckout(entry, checkoutKey(slot0.path)))) {
        entry.heldFor = null;
        if (stopped) return; // still claimed: the next connector reports it
        placeFreed(); // a held run took a place too
        // Cancelled while held: posted. Ended elsewhere: the record is already closed and nothing is posted.
        return finishRun(entry, { status: "cancelled" });
      }
    }
    const cfg = loadConnector(home);
    const kind = run.target.adapter;
    const slot = cfg.slots?.[run.slot_id];
    if (!slot || !isDir(slot.path)) return fail("repo_missing");
    const adapter = typeof kind === "string" ? registry.get(kind) : null;
    if (!adapter || cfg.adapters?.[kind] === false) return fail("adapter_unavailable");
    if (run.kind === "cleanup" && cleanupRefusal(adapter)) {
      // An adapter that can't hold the session to read-only git never runs cleanup (read-only-git.mjs).
      log.event("run_kind_unsupported", { run_id: runId, adapter: kind, kind: run.kind, code: "read_only_git" });
      return fail("agent_error", "bad_kind");
    }
    let probe = probes().get(kind);
    if (!probe) {
      try { probe = await withTimeout(Promise.resolve(adapter.probe({ cfg })), probeTimeoutMs, clock); } catch { probe = null; }
      if (cancelledBeforeSpawn("probe")) return;
    }
    if (!probe?.available) return fail("adapter_unavailable");
    if (!modelAvailable(probe, run.target)) return fail("model_unavailable");
    const capped = capAutonomy(run.target.autonomy, cfg.max_autonomy);
    if (capped.lowered) {
      run.target = { ...run.target, autonomy: capped.level };
      persist(entry, { detail_code: "autonomy_lowered" });
      log.event("run_autonomy_lowered", { run_id: runId, code: capped.level });
    } else if (capped.unknown) {
      // A level this CLI doesn't know (or none): run at min(auto, cap), not at the cap, and say so only in the log.
      run.target = { ...run.target, autonomy: capped.level };
      log.event("run_autonomy_unknown", { run_id: runId, code: capped.level });
    }
    if (READ_ONLY_KINDS.includes(run.kind)) {
      // Triage and cleanup only read and route: never above `ask` on any adapter (review 05 #9). Policy, not the
      // owner's choice lowered, so the run doesn't say `autonomy_lowered`.
      const t = capAutonomy(run.target.autonomy, "ask");
      if (t.level !== run.target.autonomy) {
        run.target = { ...run.target, autonomy: t.level };
        log.event("run_autonomy_triage", { run_id: runId, code: t.level });
      }
    } else {
      // What this machine's provider offers (Claude Code as root: no `full`): lowered and said, like the cap.
      const offered = capToProvider(run.target.autonomy, targetProvider(probe, run.target));
      if (offered.lowered) {
        run.target = { ...run.target, autonomy: offered.level };
        persist(entry, { detail_code: "autonomy_lowered" });
        log.event("run_autonomy_lowered", { run_id: runId, code: offered.level });
      }
    }
    let view = null;
    if (READ_ONLY_KINDS.includes(run.kind)) {
      // The default branch as fetched now, in a worktree of its own; null: the checkout as it is (the old way).
      entry.view = { checkout: slot.path };
      view = await views.openView({ home, checkout: slot.path, runId, defaultBranch: slot.default_branch ?? null,
        log, env });
      if (!view) entry.view = null;
      if (cancelledBeforeSpawn("triage_view")) return;
      // Triage falls back to the checkout as it is; cleanup never does: the live checkout holds what the copy
      // doesn't (gitignored secrets, uncommitted work), and it reads with git as well as files.
      if (!view && run.kind === "cleanup") {
        log.event("run_start_failed", { run_id: runId, adapter: kind, code: "agent_error", detail_code: "no_view" });
        return fail("agent_error", "no_view");
      }
    }
    if (cancelledBeforeSpawn("launch")) return;
    // The session id the agent will have, when the adapter fixes it before the start: the prompt hands it over for
    // `check_in` (a run at `ask` or `edits` has no shell to look it up).
    let session = null;
    try { session = typeof adapter.checkInId === "function" ? adapter.checkInId(run) : null; } catch { session = null; }
    let prompt;
    const readFrom = view ? { branch: view.branch, fetched: view.fetched } : null;
    try { prompt = buildPrompt(run, { session, view: readFrom }); } catch { return fail("agent_error", "bad_run"); }
    if (stopped) return; // the record stays "claimed": the next connector reports connector_restarted
    persist(entry, { status: "starting" });
    // A cleanup run's hard stop, fixed before the start (60 minutes when the claim gives none) and saved with the pid,
    // so a connector restarted before `start` returns adopts the agent with its deadline.
    const wallMinutes = runLimits(run).wallMinutes ?? (run.kind === "cleanup" ? CLEANUP_WALL_MINUTES : null);
    const wallDeadline = wallMinutes ? clock.now() + wallMinutes * wallMinuteMs : null;
    // The adapter calls this as soon as the agent exists, before `start` resolves: a connector that dies in between
    // still finds the pid (or the external ids) in the run file and can adopt or stop the agent.
    const onSpawn = (info = {}) => {
      try {
        const patch = wallDeadline ? { wall_deadline: wallDeadline } : {};
        if (Number.isInteger(info?.pid) && info.pid > 0) {
          patch.pid = info.pid;
          patch.pid_started = pidStartTime(info.pid);
        }
        const ext = cleanExternal(info?.external);
        if (ext) patch.external = ext;
        if (Object.keys(patch).length) persist(entry, patch);
      } catch { /* the full record is written when start returns */ }
    };
    let started;
    try {
      // `checkout`: the owner's checkout (the T3 project, the MCP config); `workdir`: where the agent works.
      started = await adapter.start(run, { checkout: slot.path, workdir: view?.path ?? slot.path, prompt,
        outPath: store.outPath(runId), env, log, runsDir: store.dir, onSpawn, signal: entry.abort.signal });
    } catch (err) {
      // Cancelled while the adapter was starting: whatever it threw (its `cancelled`, or a read the cancel cut short),
      // nothing was spawned, and the run is cancelled, not failed.
      if (err?.code === "cancelled" || entry.cancelRequested) {
        if (!entry.cancelRequested) {
          // An adapter's own `cancelled` without a cancel here can't happen; report it as the error it is.
          log.event("run_start_failed", { run_id: runId, adapter: kind, code: "agent_error" });
          return fail("agent_error");
        }
        cancelledBeforeSpawn("adapter_start");
        return;
      }
      const code = START_ERROR_CODES.includes(err?.code) ? err.code
        : err?.code === "spawn_failed" ? "adapter_unavailable" : "agent_error";
      const detail = typeof err?.detail_code === "string" && CODE_RE.test(err.detail_code) ? err.detail_code : undefined;
      log.event("run_start_failed", { run_id: runId, adapter: kind, code, detail_code: detail });
      return fail(code, detail);
    }
    const pid = Number.isInteger(started?.pid) && started.pid > 0 ? started.pid : null;
    entry.handle = started.handle;
    entry.adapter = adapter;
    const external = cleanExternal(started.external) ?? entry.record.external ?? null;
    const fields = {
      ...(wallDeadline ? { wall_deadline: wallDeadline } : {}),
      pid,
      pid_started: !pid ? null : pid === entry.record.pid && entry.record.pid_started != null
        ? entry.record.pid_started : pidStartTime(pid),
      external,
      session_key: cleanSessionKey(started.session_key),
      links: cleanLinks(started.links),
      resume_command: cleanResumeCommand(started.resume_command),
      starting_queued: true,
    };
    // An adapter may lower the run itself (T3 Code: a runtime mode the provider lacks) and say so.
    if (started.detail_code === "autonomy_lowered" && !entry.record.detail_code) {
      persist(entry, { detail_code: "autonomy_lowered" });
      log.event("run_autonomy_lowered", { run_id: runId, code: "adapter" });
    }
    log.event("run_started", { run_id: runId, adapter: kind, pid: pid ?? undefined });
    // Queued even when the connector is stopping: the next one posts it before anything else about this run.
    const detail = entry.record.detail_code;
    enqueue(entry, { type: "starting", external: external ?? {}, ...(detail ? { detail_code: detail } : {}) }, fields);
    if (wallDeadline) armWallTime(entry, wallDeadline);
    if (entry.cancelRequested) cancelAgent(entry);
    if (stopped) return; // the agent runs: the next connector adopts it from the run file
    await follow(entry);
  }

  /**
   * Removes a triage run's worktree once no agent works in it: the run ended, or never started one. An agent a
   * stopping connector leaves running keeps it (the next connector adopts the run, or sweeps the worktree).
   */
  async function closeViewIfDone(entry) {
    if (!entry.view || (entry.live && entry.handle && !entry.record.final)) return;
    const { checkout } = entry.view;
    entry.view = null;
    try { await views.closeView({ home, checkout, runId: entry.record.run_id, env, log }); } catch { /* swept later */ }
  }

  function runTask(entry, fn) {
    entry.task = (async () => {
      try {
        await fn();
      } catch (err) {
        log.event("run_internal_error", { run_id: entry.record.run_id, code: typeof err?.code === "string" ? err.code : "error" });
        if (!stopped) finishRun(entry, { status: "failed", error_code: "agent_error" });
      }
      await closeViewIfDone(entry);
    })().finally(() => {
      entry.task = null;
      forgetIfDone(entry);
    });
  }

  function launch(claimed) {
    const run = normalizeRun(claimed);
    const adapter = typeof run.target.adapter === "string" ? run.target.adapter : null;
    const entry = { record: null, handle: null, adapter: null, live: true, waiting: false, cancelRequested: false,
      posting: null, task: null, lastProgress: null, abort: new AbortController() };
    entry.record = store.create({
      run_id: run.id, adapter, kind: typeof run.kind === "string" ? run.kind : null,
      slot_id: typeof run.slot_id === "string" ? run.slot_id : null,
      plan_headless: !READ_ONLY_KINDS.includes(run.kind) && run.target.plan_mode === true
        && !INTERACTIVE_PLAN_ADAPTERS.includes(adapter),
    });
    tracked.set(run.id, entry);
    try { onLoad(placesTaken()); } catch { /* ignore */ }
    log.event("run_claimed", { run_id: run.id, adapter, kind: run.kind });
    runTask(entry, () => startRun(entry, run));
  }

  // ---- claims ------------------------------------------------------------------------------------------------

  async function claimOnce() {
    if (freedTimer !== null) {
      // This claim counts the freed place already.
      clock.clearTimeout(freedTimer);
      freedTimer = null;
    }
    const cfg = loadConnector(home);
    // A run held for its checkout takes a place too: max_runs bounds the runs this machine takes off the queue. A run
    // waiting on its owner takes none (`setWaiting`); one resumed past the cap makes this 0, never negative.
    const held = [...tracked.values()].filter((e) => e.heldFor).length;
    const max = Math.max(0, cfg.max_runs - placesTaken() - held);
    const active = activeIds();
    let res;
    try {
      res = await api.claim({ max, active });
    } catch (err) {
      if (err?.revoked || err?.status === 401) return handleRevoked(err.code ?? "machine_revoked");
      log.event("claim_failed", { code: err?.code, http_status: err?.status });
      return;
    }
    const runs = Array.isArray(res?.runs) ? res.runs : [];
    // Runs from `active` that already ended on the backend (cancelled while this machine was offline, or otherwise).
    const ended = Array.isArray(res?.ended) ? res.ended : [];
    log.event("claimed", { count: runs.length, max, active: active.length, ended: ended.length || undefined });
    for (const e of ended) {
      if (!e || typeof e.run_id !== "string" || !RUN_ID_RE.test(e.run_id)) continue;
      const entry = tracked.get(e.run_id);
      if (entry && !entry.record.orphaned) endedElsewhere(entry, e.status);
    }
    let room = max;
    for (const run of runs) {
      if (stopped) return;
      if (!run || typeof run.run_id !== "string" || !RUN_ID_RE.test(run.run_id)) {
        log.event("claim_bad_run");
        continue;
      }
      if (tracked.has(run.run_id)) continue; // already ours (a lease renewed under us)
      if (takeEarlyCancel(run.run_id)) {
        log.event("run_cancel_before_launch", { run_id: run.run_id });
        continue;
      }
      if (room <= 0) {
        log.event("claim_over_capacity", { run_id: run.run_id, max });
        continue;
      }
      room -= 1;
      try {
        launch(run);
      } catch (err) {
        log.event("run_launch_failed", { run_id: run.run_id, code: typeof err?.code === "string" ? err.code : "error" });
      }
    }
  }

  /** Claims now; calls during a claim coalesce into one more after it. */
  function claim() {
    if (stopped || revoked) return Promise.resolve();
    if (claiming) {
      claimAgain = true;
      return claiming;
    }
    claiming = (async () => {
      try {
        do {
          claimAgain = false;
          await claimOnce();
        } while (claimAgain && !stopped && !revoked);
      } finally {
        claiming = null;
      }
    })();
    return claiming;
  }

  function rememberEarlyCancel(runId) {
    earlyCancels.delete(runId);
    earlyCancels.set(runId, clock.now() + EARLY_CANCEL_MS);
    for (const [id, exp] of earlyCancels) if (exp < clock.now()) earlyCancels.delete(id);
    while (earlyCancels.size > EARLY_CANCEL_MAX) earlyCancels.delete(earlyCancels.keys().next().value);
  }

  function takeEarlyCancel(runId) {
    const exp = earlyCancels.get(runId);
    if (exp === undefined) return false;
    earlyCancels.delete(runId);
    return exp >= clock.now();
  }

  /**
   * `run.cancel`: the adapter's cancel (SIGINT, then SIGTERM, then SIGKILL); a run not started yet ends `cancelled`
   * before launch. A cancel for a run not tracked yet is kept briefly: the claim answer may still be on its way, and
   * that run is then not launched.
   */
  function cancel(runId) {
    if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) return false;
    const entry = tracked.get(runId);
    if (!entry) {
      rememberEarlyCancel(runId);
      log.event("run_cancel_early", { run_id: runId });
      return false;
    }
    if (entry.record.final) {
      log.event("run_cancel_ignored", { run_id: runId });
      return false;
    }
    log.event("run_cancel", { run_id: runId });
    cancelAgent(entry);
    return true;
  }

  // ---- restart -----------------------------------------------------------------------------------------------

  async function recoverOne(rec) {
    const entry = { record: rec, handle: null, adapter: null, live: false, cancelRequested: false, posting: null,
      task: null, lastProgress: rec.status === "running" || rec.status === "waiting" ? `${rec.status}|` : null,
      // A run that was waiting on its owner when the connector stopped still takes no place once adopted again.
      waiting: rec.status === "waiting" && !rec.final && INTERACTIVE_PLAN_ADAPTERS.includes(rec.adapter) };
    tracked.set(rec.run_id, entry);
    if (rec.final) {
      kickPoster(entry);
      return;
    }
    if (rec.status === "starting" && !rec.starting_queued && (rec.pid || rec.external)) {
      // The agent was started but its `starting` never got queued (the connector died or stopped inside start):
      // queue it now, so the backend can take the events after it.
      const detail = rec.detail_code;
      enqueue(entry, { type: "starting", external: cleanExternal(rec.external) ?? {}, ...(detail ? { detail_code: detail } : {}) },
        { starting_queued: true });
    }
    const adapter = registry.get(rec.adapter);
    const outPath = store.outPath(rec.run_id);
    const ours = rec.pid ? sameProcess(rec) : false;
    if (rec.pid && !ours && isAlive(rec.pid)) log.event("run_pid_reused", { run_id: rec.run_id });
    if (adapter) {
      const adoptable = rec.pid ? ours : Boolean(rec.external && rec.status !== "claimed");
      if (adoptable) {
        try {
          entry.handle = await adapter.reattach(rec, { outPath, log, env });
          entry.adapter = adapter;
          entry.live = true;
          const slotOf = rec.slot_id ? loadConnector(home).slots?.[rec.slot_id] : null;
          // A headless agent still working in its checkout keeps it: runs claimed later for it wait.
          const slot = exclusiveAdapters.includes(rec.adapter) ? slotOf : null;
          if (slot?.path) {
            entry.checkoutKey = checkoutKey(slot.path);
            checkoutOwners.set(entry.checkoutKey, rec.run_id);
          }
          // A triage or cleanup agent still reading its worktree keeps it until it ends.
          if (READ_ONLY_KINDS.includes(rec.kind) && slotOf?.path && fs.existsSync(viewPath(home, rec.run_id))) {
            entry.view = { checkout: slotOf.path };
          }
          // Its hard stop holds across the restart.
          if (Number.isFinite(rec.wall_deadline)) armWallTime(entry, rec.wall_deadline);
          log.event("run_reattached", { run_id: rec.run_id, adapter: rec.adapter });
          kickPoster(entry);
          runTask(entry, () => follow(entry));
          return;
        } catch {
          log.event("run_reattach_failed", { run_id: rec.run_id, adapter: rec.adapter });
        }
      }
    }
    if (ours && rec.pid_started != null) {
      // Our agent is alive but can't be followed (its adapter is gone, or reattach failed): stop it rather than
      // leave it working while the run is reported as ended. Only with a matching start time: without one, the pid
      // may have been reused by an unrelated process, so it is never signalled.
      signalAgent(rec.pid, "SIGTERM");
      log.event("run_unadoptable_stopped", { run_id: rec.run_id, adapter: rec.adapter });
    } else if (ours) {
      log.event("run_unadoptable_unverified", { run_id: rec.run_id, adapter: rec.adapter });
    }
    let ev = null;
    if (adapter && (rec.pid || rec.external)) {
      try {
        const out = adapter.finish(rec, store.readOutput(rec.run_id));
        ev = out ? cleanEvent(out) : null;
      } catch { ev = null; }
    }
    if (!ev || !FINAL_STATUSES.includes(ev.status)) ev = { status: "failed", error_code: "connector_restarted" };
    log.event("run_recovered", { run_id: rec.run_id, adapter: rec.adapter, status: ev.status, error_code: ev.error_code });
    finishRun(entry, ev);
  }

  /** Re-reads every open run file: live agents are followed again, dead ones finished, queued events posted. */
  async function recover() {
    try {
      const n = store.prune({ keep: new Set(tracked.keys()) });
      if (n) log.event("runs_pruned", { count: n });
    } catch { /* pruning never blocks a start */ }
    for (const rec of store.listOpen()) {
      if (tracked.has(rec.run_id)) continue;
      try {
        await recoverOne(rec);
      } catch {
        log.event("run_recover_failed", { run_id: rec.run_id });
      }
    }
    try { onLoad(placesTaken()); } catch { /* ignore */ }
  }

  return {
    /** Recovers the run files, then claims every 5 minutes (the relay's `onConnected` claims on connect). */
    async start() {
      await recover();
      // Worktrees of triage runs no agent reads any more (a connector that died mid-run).
      try {
        const keep = new Set([...tracked.entries()].filter(([, e]) => e.view).map(([id]) => id));
        const checkouts = Object.values(loadConnector(home).slots ?? {}).map((s) => s?.path).filter(Boolean);
        await views.sweepViews({ home, checkouts, keep, env, log });
      } catch { /* a sweep never blocks a start */ }
      interval = clock.setInterval(() => {
        try { store.prune({ keep: new Set(tracked.keys()) }); } catch { /* ignore */ }
        claim().catch(() => {});
      }, claimIntervalMs);
      interval?.unref?.();
    },
    recover,
    claim,
    /** A relay frame: `run.wake` claims, `run.cancel` cancels that run if this connector has it. */
    onFrame(frame) {
      if (frame?.type === "run.wake") claim().catch(() => {});
      else if (frame?.type === "run.cancel") cancel(frame.run_id);
    },
    cancel,
    /**
     * Cancels every agent this connector tracks and waits (at most `waitMs`) for them to end. For a revoked machine:
     * its token may be stolen, so the work it was doing stops too. Returns how many runs were cancelled.
     */
    async cancelAll({ waitMs = REVOKE_WAIT_MS } = {}) {
      const live = [...tracked.values()].filter((e) => e.live && !e.record.final);
      for (const e of live) cancelAgent(e);
      const end = clock.now() + waitMs;
      while (!stopped && liveCount() > 0 && clock.now() < end) await sleep(50);
      return live.length;
    },
    /** What the relay's `hello` reports: a run waiting on its owner takes no place, so it isn't an active run here. */
    load() {
      return { active_runs: placesTaken(), max_runs: loadConnector(home).max_runs };
    },
    active: activeIds,
    /** Live agents, waiting ones included (`placesTaken` leaves those out). */
    running: liveCount,
    placesTaken,
    /** Stops claiming, posting and following. Agents keep running; their run files let the next connector adopt them. */
    stop() {
      if (stopped) return;
      stopped = true;
      if (interval !== null) clock.clearInterval(interval);
      interval = null;
      if (freedTimer !== null) clock.clearTimeout(freedTimer);
      freedTimer = null;
      resolveStop();
      for (const s of sleepers) { clock.clearTimeout(s.timer); s.resolve(); }
      sleepers.clear();
      for (const e of tracked.values()) {
        if (e.handle) e.handle.abandoned = true;
        clearWallTime(e);
        e.wake?.();
      }
      log.event("runner_stopped", { count: liveCount() });
    },
    /** Resolves when no run is being started, followed or reported (tests). */
    async idle() {
      for (;;) {
        const busy = [...tracked.values()].flatMap((e) => [e.task, e.posting]).filter(Boolean);
        if (!busy.length) return;
        await Promise.allSettled(busy);
      }
    },
  };
}
