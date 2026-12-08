// The run loop (plan R6, R10, R15): claim runs, check each against what the owner allowed on this machine, start
// it through its adapter, follow its events to the end, and report every step to Tangence in order. Events are
// queued in the run file first, so a backend outage or a connector restart loses none of them.
//
// Claims: on connect (relay `onConnected`), on each `run.wake`, and every 5 minutes, with
// `{max: max_runs - running, active: [run ids this connector still reports on]}`.
// Per claimed run, within the 90 s lease: the slot exists (`repo_missing`), the adapter is on and available
// (`adapter_unavailable`), the model is in its catalog (`model_unavailable`), the autonomy is lowered to
// `max_autonomy` (`detail_code: autonomy_lowered`); then the prompt, `adapter.start`, `starting` with the external
// ids it returned, and `running` / `waiting` / the end as the adapter reports them.
import fs from "node:fs";
import { loadConnector, capAutonomy } from "./config.mjs";
import { buildPrompt, INTERACTIVE_PLAN_ADAPTERS } from "./prompt.mjs";
import { FINAL_STATUSES, PLAN_MAX_CHARS, cleanEvent } from "./adapters/index.mjs";
import { RUN_ID_RE, sameProcess as defaultSameProcess, pidStartTime as defaultPidStartTime } from "./runs-store.mjs";
import { backoffDelay } from "./relay.mjs";
import { silentLogger } from "./log.mjs";

export const CLAIM_INTERVAL_MS = 5 * 60_000;
export const PROBE_TIMEOUT_MS = 15_000;
/** Codes an adapter may throw from `start()` that the runner reports as they are (plan R20). */
export const START_ERROR_CODES = Object.freeze([
  "repo_missing", "adapter_unavailable", "model_unavailable", "tangence_mcp_missing", "t3_not_running", "t3_auth",
  "t3_protocol", "agent_exit", "agent_error", "read_only",
]);
const WAIT_REASONS = ["plan_ready", "input_needed"];
const LINK_SCHEMES = ["https:", "http:", "t3code:"];
const STOP = Symbol("stop");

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
  probeTimeoutMs = PROBE_TIMEOUT_MS, sameProcess = defaultSameProcess, pidStartTime = defaultPidStartTime,
}) {
  /** run_id → {record, handle, adapter, live, cancelRequested, posting, task} */
  const tracked = new Map();
  let stopped = false;
  let revoked = false;
  let interval = null;
  let claiming = null;
  let claimAgain = false;
  let resolveStop;
  const stopSignal = new Promise((r) => { resolveStop = () => r(STOP); });
  const sleepers = new Set();

  const iso = () => new Date(clock.now()).toISOString();
  const liveCount = () => [...tracked.values()].filter((e) => e.live).length;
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
    try { onLoad(liveCount()); } catch { /* the relay may be closed */ }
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
      try {
        await api.postEvent(runId, body);
        attempt = 0;
        persist(entry, { pending_events: entry.record.pending_events.slice(1) });
        log.event("run_event_posted", { run_id: runId, status: body.type });
      } catch (err) {
        if (stopped) return;
        if (err?.status === 404) {
          // Not this machine's run, or gone: stop reporting it (the agent, if running, is left to finish).
          persist(entry, { orphaned: true, pending_events: [] });
          log.event("run_orphaned", { run_id: runId, http_status: 404 });
          return;
        }
        if (err?.revoked || err?.status === 401) {
          handleRevoked(err.code ?? "machine_revoked");
          return;
        }
        if (err?.retryable || err?.status === undefined) {
          const delay = Math.max(err?.retryAfterMs ?? 0, Math.round(backoffDelay(attempt, random)));
          attempt += 1;
          log.event("run_event_retry", { run_id: runId, status: body.type, code: err?.code, http_status: err?.status,
            attempt, delay_ms: delay });
          await sleep(delay);
          continue;
        }
        // A refusal (4xx): this event can't be taken as sent. Drop it and keep the ones after it.
        log.event("run_event_rejected", { run_id: runId, status: body.type, code: err?.code, http_status: err?.status });
        persist(entry, { pending_events: entry.record.pending_events.slice(1) });
      }
    }
  }

  function forgetIfDone(entry) {
    const rec = entry.record;
    if (entry.live || entry.task || entry.posting) return;
    if (rec.final && (rec.orphaned || !rec.pending_events.length)) tracked.delete(rec.run_id);
  }

  // ---- one run -----------------------------------------------------------------------------------------------

  function finishRun(entry, ev) {
    if (entry.record.final) return;
    const body = finalBody(entry.record, ev);
    enqueue(entry, body, { status: ev.status, final: true, ...(Number.isInteger(ev.offset) ? { offset: ev.offset } : {}) });
    setLive(entry, false);
    log.event("run_finished", { run_id: entry.record.run_id, adapter: entry.record.adapter, status: body.type,
      error_code: body.error_code, detail_code: body.detail_code });
  }

  function progressBody(entry, ev) {
    if (ev.status === "running") {
      return { type: "running", session_key: entry.record.session_key ?? null, links: entry.record.links ?? [],
        resume_command: entry.record.resume_command ?? null };
    }
    const reason = WAIT_REASONS.includes(ev.detail_code) ? ev.detail_code : "input_needed";
    return { type: "waiting", reason, ...(ev.plan ? { plan: ev.plan.slice(0, PLAN_MAX_CHARS) } : {}) };
  }

  function onProgress(entry, ev) {
    const patch = { status: ev.status };
    if (Number.isInteger(ev.offset)) patch.offset = ev.offset;
    if (typeof ev.session_key === "string") patch.session_key = ev.session_key;
    if (ev.external && typeof ev.external === "object") patch.external = { ...(entry.record.external ?? {}), ...ev.external };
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
        r = { done: true };
      }
      if (r === STOP || stopped) {
        if (entry.handle) entry.handle.abandoned = true;
        Promise.resolve().then(() => it.return?.()).catch(() => {});
        return;
      }
      if (r.done) break;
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

  async function startRun(entry, run) {
    const runId = run.id;
    const fail = (code, detail) => finishRun(entry, { status: "failed", error_code: code, ...(detail ? { detail_code: detail } : {}) });
    const cfg = loadConnector(home);
    const kind = run.target.adapter;
    const slot = cfg.slots?.[run.slot_id];
    if (!slot || !isDir(slot.path)) return fail("repo_missing");
    const adapter = typeof kind === "string" ? registry.get(kind) : null;
    if (!adapter || cfg.adapters?.[kind] === false) return fail("adapter_unavailable");
    let probe = probes().get(kind);
    if (!probe) {
      try { probe = await withTimeout(Promise.resolve(adapter.probe({ cfg })), probeTimeoutMs, clock); } catch { probe = null; }
    }
    if (!probe?.available) return fail("adapter_unavailable");
    if (!modelAvailable(probe, run.target)) return fail("model_unavailable");
    const capped = capAutonomy(run.target.autonomy, cfg.max_autonomy);
    if (capped.lowered) {
      run.target = { ...run.target, autonomy: capped.level };
      persist(entry, { detail_code: "autonomy_lowered" });
      log.event("run_autonomy_lowered", { run_id: runId, code: capped.level });
    }
    if (entry.cancelRequested) return finishRun(entry, { status: "cancelled" });
    let prompt;
    try { prompt = buildPrompt(run); } catch { return fail("agent_error", "bad_run"); }
    if (stopped) return; // the record stays "claimed": the next connector reports connector_restarted
    persist(entry, { status: "starting" });
    let started;
    try {
      started = await adapter.start(run, { checkout: slot.path, prompt, outPath: store.outPath(runId), env, log,
        runsDir: store.dir });
    } catch (err) {
      const code = START_ERROR_CODES.includes(err?.code) ? err.code
        : err?.code === "spawn_failed" ? "adapter_unavailable" : "agent_error";
      log.event("run_start_failed", { run_id: runId, adapter: kind, code });
      return fail(code);
    }
    const pid = Number.isInteger(started?.pid) && started.pid > 0 ? started.pid : null;
    entry.handle = started.handle;
    entry.adapter = adapter;
    const external = started.external && typeof started.external === "object" ? started.external : null;
    const fields = {
      pid, pid_started: pid ? pidStartTime(pid) : null, external,
      session_key: typeof started.session_key === "string" ? started.session_key : null,
      links: cleanLinks(started.links),
      resume_command: typeof started.resume_command === "string" ? started.resume_command.slice(0, 500) : null,
    };
    log.event("run_started", { run_id: runId, adapter: kind, pid: pid ?? undefined });
    if (stopped) {
      persist(entry, fields); // the agent runs: the next connector adopts it from here
      return;
    }
    const detail = entry.record.detail_code;
    enqueue(entry, { type: "starting", external: external ?? {}, ...(detail ? { detail_code: detail } : {}) }, fields);
    if (entry.cancelRequested) Promise.resolve().then(() => adapter.cancel(entry.handle)).catch(() => {});
    await follow(entry);
  }

  function runTask(entry, fn) {
    entry.task = (async () => {
      try {
        await fn();
      } catch (err) {
        log.event("run_internal_error", { run_id: entry.record.run_id, code: typeof err?.code === "string" ? err.code : "error" });
        if (!stopped) finishRun(entry, { status: "failed", error_code: "agent_error" });
      }
    })().finally(() => {
      entry.task = null;
      forgetIfDone(entry);
    });
  }

  function launch(claimed) {
    const run = normalizeRun(claimed);
    const adapter = typeof run.target.adapter === "string" ? run.target.adapter : null;
    const entry = { record: null, handle: null, adapter: null, live: true, cancelRequested: false, posting: null,
      task: null, lastProgress: null };
    entry.record = store.create({
      run_id: run.id, adapter, kind: typeof run.kind === "string" ? run.kind : null,
      plan_headless: run.kind !== "triage" && run.target.plan_mode === true && !INTERACTIVE_PLAN_ADAPTERS.includes(adapter),
    });
    tracked.set(run.id, entry);
    try { onLoad(liveCount()); } catch { /* ignore */ }
    log.event("run_claimed", { run_id: run.id, adapter, kind: run.kind });
    runTask(entry, () => startRun(entry, run));
  }

  // ---- claims ------------------------------------------------------------------------------------------------

  async function claimOnce() {
    const cfg = loadConnector(home);
    const max = Math.max(0, cfg.max_runs - liveCount());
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
    log.event("claimed", { count: runs.length, max, active: active.length });
    let room = max;
    for (const run of runs) {
      if (stopped) return;
      if (!run || typeof run.run_id !== "string" || !RUN_ID_RE.test(run.run_id)) {
        log.event("claim_bad_run");
        continue;
      }
      if (tracked.has(run.run_id)) continue; // already ours (a lease renewed under us)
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

  /** `run.cancel`: the adapter's cancel (SIGINT, then SIGTERM); a run not started yet ends `cancelled` before launch. */
  function cancel(runId) {
    const entry = tracked.get(runId);
    if (!entry || entry.record.final) {
      log.event("run_cancel_ignored", { run_id: runId });
      return false;
    }
    entry.cancelRequested = true;
    log.event("run_cancel", { run_id: runId });
    if (entry.handle && entry.adapter) {
      Promise.resolve().then(() => entry.adapter.cancel(entry.handle)).catch(() => {
        log.event("run_cancel_failed", { run_id: runId });
      });
    }
    return true;
  }

  // ---- restart -----------------------------------------------------------------------------------------------

  async function recoverOne(rec) {
    const entry = { record: rec, handle: null, adapter: null, live: false, cancelRequested: false, posting: null,
      task: null, lastProgress: rec.status === "running" || rec.status === "waiting" ? `${rec.status}|` : null };
    tracked.set(rec.run_id, entry);
    if (rec.final) {
      kickPoster(entry);
      return;
    }
    const adapter = registry.get(rec.adapter);
    const outPath = store.outPath(rec.run_id);
    if (adapter) {
      const adoptable = rec.pid ? sameProcess(rec) : Boolean(rec.external && rec.status !== "claimed");
      if (adoptable) {
        try {
          entry.handle = await adapter.reattach(rec, { outPath, log, env });
          entry.adapter = adapter;
          entry.live = true;
          log.event("run_reattached", { run_id: rec.run_id, adapter: rec.adapter });
          kickPoster(entry);
          runTask(entry, () => follow(entry));
          return;
        } catch {
          log.event("run_reattach_failed", { run_id: rec.run_id, adapter: rec.adapter });
        }
      }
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
    try { onLoad(liveCount()); } catch { /* ignore */ }
  }

  return {
    /** Recovers the run files, then claims every 5 minutes (the relay's `onConnected` claims on connect). */
    async start() {
      await recover();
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
    /** What the relay's `hello` reports. */
    load() {
      return { active_runs: liveCount(), max_runs: loadConnector(home).max_runs };
    },
    active: activeIds,
    running: liveCount,
    /** Stops claiming, posting and following. Agents keep running; their run files let the next connector adopt them. */
    stop() {
      if (stopped) return;
      stopped = true;
      if (interval !== null) clock.clearInterval(interval);
      interval = null;
      resolveStop();
      for (const s of sleepers) { clock.clearTimeout(s.timer); s.resolve(); }
      sleepers.clear();
      for (const e of tracked.values()) if (e.handle) e.handle.abandoned = true;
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
