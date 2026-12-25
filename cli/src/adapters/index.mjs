// The adapter registry and the interface every adapter implements (plan R12–R14; 05 adds t3_code, claude_code
// and codex; `fake.mjs` is the reference implementation).
//
// interface Adapter {
//   kind: string                                   // "t3_code" | "claude_code" | "codex" | "fake"
//   probe(ctx?): Promise<Probe>                    // R5: {kind, version, available, tangence_mcp, providers}
//   start(run, ctx): Promise<StartResult>          // launches the agent; within the claim's 90 s lease
//   events(handle): AsyncIterable<RunEvent>        // progress until one final event, then it ends
//   cancel(handle): Promise<void>                  // run.cancel: SIGINT, SIGTERM after the grace period, then SIGKILL
//   reattach(record, ctx): Promise<Handle>         // a restarted connector adopts a live run from its run file
//   finish(record, output): RunEvent | null        // a dead run's final event from its output, else null
//   onCatalogChange?(cb): () => void               // optional: the adapter's catalog changed (re-send the manifest)
//   checkInId?(run): {client, id} | null           // optional: the session id the agent will have, when it is fixed
//                                                  // before the start (`claude_code` session, `t3` thread), for the
//                                                  // prompt's check-in line; null when it is only known later
//   planByMessage?(run): boolean                   // optional: the run plans in a session the owner can write in, but
//                                                  // with no plan to approve there (T3 Code's Antigravity): the prompt
//                                                  // says the review is in Tangence
//   detach?(handle): void                          // optional: let go of a run that ended on the backend without a
//                                                  // cancel (a plan answered: its continue run uses the same session).
//                                                  // The events end; the agent is never stopped. A handle with
//                                                  // `detached` or `superseded` set closes its run file quietly.
//   settle?(record, {turn, attempt, signal}): Promise<{result, code?}>
//                                                  // optional: put the session of a finished triage or cleanup run
//                                                  // away (settler.mjs decides when, and tries again on `retry`).
//                                                  // One try: `settled`, `skipped` (the owner is using it, or put it
//                                                  // away or kept it themselves), `retry` or `failed`, with a fixed
//                                                  // code. `turn`: what the handle had as `turn` with its final event,
//                                                  // the agent's last turn there; `attempt`: 1, 2, …; `signal`
//                                                  // aborts when the try is over (its time is up, the connector stops)
// }
//
// run      the claimed run (02's shape): {id, kind, project_id, batch_id, task_ids, resume_of, slot_id, note,
//          target: {adapter, provider_instance_id, model, reasoning, plan_mode, use_subagents, autonomy},
//          session_key?, external?}; `target.autonomy` is already capped to max_autonomy by the runner.
// ctx      {checkout: string (absolute path), prompt: string, outPath: string (runs/<id>.out), env?: object,
//          log?: Logger, runsDir?: string, onSpawn?: ({pid?, external?}) => void, signal?: AbortSignal}
//          `onSpawn`: call it as soon as the agent exists, before `start` resolves, so the run file holds its pid
//          (or external ids) even if the connector dies before `start` returns.
//          `signal`: aborted when the run is cancelled. Check it (`throwIfCancelled`) after every await on the way
//          to the spawn, and right before it: a run cancelled during start-up must never start its agent.
// Only `external.{thread_id, session_id}`, an opaque `session_key` and a `resume_command` without a path
//          (`/`, `\`, `~`) leave the machine; the runner drops anything else.
// StartResult {external: {session_id?|thread_id?}, session_key: string|null, links: [{kind, url}],
//          resume_command: string|null, handle: Handle, pid: number|null}
// RunEvent {status: "running"|"waiting"|"succeeded"|"failed"|"cancelled", error_code?: string,
//          detail_code?: string, plan?: string (≤ 10,000 chars), session_key?: string, external?: object,
//          resume_command?: string (a progress event may bring it when `start` couldn't: Codex's thread id),
//          offset?: number (bytes of runs/<id>.out consumed, for the run file)}
// record   the run file (runs-store.mjs): {run_id, adapter, pid, pid_started, external, status, offset,
//          pending_events}
import crypto from "node:crypto";

export { ADAPTER_KINDS } from "../config.mjs";
export const RUN_STATUSES = Object.freeze(["running", "waiting", "succeeded", "failed", "cancelled"]);
export const FINAL_STATUSES = Object.freeze(["succeeded", "failed", "cancelled"]);
export const PLAN_MAX_CHARS = 10_000;
const METHODS = ["probe", "start", "events", "cancel", "reattach", "finish"];

/** Throws when `adapter` misses part of the interface. Returns it. */
export function checkAdapter(adapter) {
  if (!adapter || typeof adapter.kind !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(adapter.kind)) {
    throw new TypeError("adapter: kind must be a short lowercase name");
  }
  for (const m of METHODS) {
    if (typeof adapter[m] !== "function") throw new TypeError(`adapter ${adapter.kind}: ${m}() is missing`);
  }
  return adapter;
}

/** `createRegistry([adapters])` → {register, get, has, list, kinds}. One adapter per kind. */
export function createRegistry(adapters = []) {
  const byKind = new Map();
  const registry = {
    register(adapter) {
      checkAdapter(adapter);
      if (byKind.has(adapter.kind)) throw new Error(`adapter ${adapter.kind} is registered twice`);
      byKind.set(adapter.kind, adapter);
      return registry;
    },
    get: (kind) => byKind.get(kind) ?? null,
    has: (kind) => byKind.has(kind),
    list: () => [...byKind.values()],
    kinds: () => [...byKind.keys()],
  };
  for (const a of adapters) registry.register(a);
  return registry;
}

/** The error `start` throws for a run cancelled before its agent was started (the runner reports `cancelled`). */
export function cancelledError() {
  return Object.assign(new Error("cancelled"), { code: "cancelled" });
}

/** Throws `cancelledError()` when `signal` (a start's `ctx.signal`) is aborted. */
export function throwIfCancelled(signal) {
  if (signal?.aborted) throw cancelledError();
}

/** A probe result for an adapter that is off in connector.json or failed to probe. */
export function unavailableProbe(kind, version = null) {
  return { kind, version, available: false, tangence_mcp: null, providers: [] };
}

/** Checks the shape of a run event an adapter yields; returns a clean copy or throws. */
export function cleanEvent(event) {
  if (!event || !RUN_STATUSES.includes(event.status)) throw new TypeError("run event: unknown status");
  const out = { status: event.status };
  for (const k of ["error_code", "detail_code"]) {
    if (event[k] != null) {
      if (typeof event[k] !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(event[k])) {
        throw new TypeError(`run event: ${k} must be a code`);
      }
      out[k] = event[k];
    }
  }
  if (typeof event.plan === "string" && event.plan) out.plan = event.plan.slice(0, PLAN_MAX_CHARS);
  if (typeof event.session_key === "string") out.session_key = event.session_key;
  if (typeof event.resume_command === "string") out.resume_command = event.resume_command;
  if (event.external && typeof event.external === "object") out.external = event.external;
  if (Number.isInteger(event.offset) && event.offset >= 0) out.offset = event.offset;
  return out;
}

// RFC 4122 §4.3 name-based UUID (SHA-1). Claude Code's `--session-id` and T3's `commandId` use uuidv5(run_id).
export const RUN_NAMESPACE = "8f3b5a52-3c6e-5b1e-9a57-6f2c0d4e7a10";

export function uuidv5(name, namespace = RUN_NAMESPACE) {
  const ns = Buffer.from(namespace.replace(/-/g, ""), "hex");
  if (ns.length !== 16) throw new TypeError("uuidv5: bad namespace");
  const hash = crypto.createHash("sha1").update(ns).update(String(name), "utf8").digest();
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
