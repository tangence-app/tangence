// Settling the session of a finished triage or cleanup run (T3 Code: its thread leaves the owner's active list).
//
// Only a run of SETTLE_KINDS that ended `succeeded`, on an adapter with a `settle` method, and only once the backend
// took that end: a run it calls `cancelled` or doesn't know is left as it is, and so is one stopped at its wall time.
// Questions the run asked are answered in Tangence, not in the session, so they don't keep it active.
//
// Best effort, after the run is over in every other way: its status is posted, its place and its checkout are free,
// and the runner no longer tracks it. What is left to do is in the run file (`settle: {turn, attempts, since}`,
// written with the final status), so a restarted connector finishes it. The mark always goes away: after
// SETTLE_ATTEMPTS tries in all (counted before each one, across restarts) or SETTLE_MAX_AGE_MS. A run file without the
// mark (an older connector's) is never settled.
import { READ_ONLY_KINDS } from "./prompt.mjs";
import { silentLogger } from "./log.mjs";

export const SETTLE_KINDS = READ_ONLY_KINDS;
export const SETTLE_ATTEMPTS = 8;
/**
 * The pause after each try: T3 Code still writes to a thread just after its run ends, then may be restarting or on a
 * machine too busy to answer for some minutes. Every try reads the thread again, so a late one is as careful.
 */
export const SETTLE_DELAYS_MS = Object.freeze([1_000, 2_000, 5_000, 15_000, 30_000, 120_000, 300_000]);
/** One try at most (the adapter bounds its own requests; this is for one that never answers). */
export const SETTLE_TIMEOUT_MS = 90_000;
/** A mark older than this is dropped: the owner has seen the thread by then. */
export const SETTLE_MAX_AGE_MS = 24 * 60 * 60_000;

/** The mark for a run that just ended as `ev`, or null when its session is left alone. */
export function settleMark({ record, adapter, handle, ev, at }) {
  if (ev.status !== "succeeded" || !SETTLE_KINDS.includes(record.kind) || record.orphaned) return null;
  if (typeof adapter?.settle !== "function" || typeof handle?.turn !== "string" || !handle.turn) return null;
  // An end found long after the start (the connector was off for days) says little about the thread now.
  if (!(Date.parse(at) - Date.parse(record.created_at) <= SETTLE_MAX_AGE_MS)) return null;
  return { turn: handle.turn, attempts: 0, since: at };
}

/** True when the backend's answer to a run's event says the run didn't end `succeeded` there. */
export function endRefused(body, res) {
  const status = res && typeof res === "object" ? res.status : null;
  return status === "cancelled" || (body.type === "succeeded" && typeof status === "string" && status !== "succeeded");
}

/**
 * @param {object} o
 * @param {object} o.store  runs-store.mjs store
 * @param {object} o.registry  adapters/index.mjs registry
 * @param {{now, setTimeout, clearTimeout}} o.clock
 */
export function createSettler({
  store, registry, clock, log = silentLogger, delaysMs = SETTLE_DELAYS_MS, timeoutMs = SETTLE_TIMEOUT_MS,
}) {
  const running = new Set(); // run ids
  const waits = new Set(); // {timer, resolve}: pauses and timeouts, ended by stop()
  let stopped = false;

  /** Resolves `value` after `ms`, or at stop(). */
  function wait(ms, value) {
    const w = {};
    const promise = new Promise((resolve) => {
      w.resolve = () => { clock.clearTimeout(w.timer); waits.delete(w); resolve(value); };
      w.timer = clock.setTimeout(w.resolve, ms);
      w.timer?.unref?.();
      waits.add(w);
    });
    return { promise, end: w.resolve };
  }

  async function attempt(adapter, record, mark) {
    const limit = wait(timeoutMs, { result: "retry", code: "timeout" });
    const abort = new AbortController(); // the try is over, here or at stop(): the adapter lets go of its request
    try {
      return await Promise.race([
        Promise.resolve().then(() => adapter.settle(record, { turn: mark.turn, attempt: mark.attempts, signal: abort.signal })),
        limit.promise,
      ]);
    } catch {
      return { result: "failed", code: "error" };
    } finally {
      limit.end();
      abort.abort();
    }
  }

  async function settle(first) {
    let record = first;
    const done = (event, fields = {}) => {
      store.write({ ...record, settle: null });
      log.event(event, { run_id: record.run_id, adapter: record.adapter, attempt: record.settle.attempts, ...fields });
    };
    let code = "attempts";
    while (!stopped) {
      const mark = record.settle;
      const age = clock.now() - Date.parse(mark.since);
      if (!(age <= SETTLE_MAX_AGE_MS)) return done("run_settle_failed", { code: "expired" });
      if (!(mark.attempts < SETTLE_ATTEMPTS)) return done("run_settle_failed", { code });
      const adapter = registry.get(record.adapter);
      if (typeof adapter?.settle !== "function") return done("run_settle_failed", { code: "adapter_unavailable" });
      // Counted before the try, so a connector that dies in it can't start over for ever.
      record = store.write({ ...record, settle: { ...mark, attempts: mark.attempts + 1 } });
      const out = await attempt(adapter, record, record.settle);
      if (stopped) return undefined; // the mark stays: the next connector reads the session again
      if (out?.result === "settled") return done("run_settled");
      if (out?.result === "skipped") return done("run_settle_skipped", { reason: out.code });
      if (out?.result !== "retry") return done("run_settle_failed", { code: out?.code ?? "error" });
      code = out.code;
      if (record.settle.attempts < SETTLE_ATTEMPTS) {
        await wait(delaysMs[Math.min(record.settle.attempts, delaysMs.length) - 1]).promise;
      }
    }
    return undefined;
  }

  return {
    /** Settles the session of an ended run that has the mark, in the background. Never throws. */
    start(record) {
      if (stopped || !record?.final || record.orphaned || !record.settle || running.has(record.run_id)) return;
      running.add(record.run_id);
      settle(record).catch(() => {
        log.event("run_settle_failed", { run_id: record.run_id, adapter: record.adapter, code: "error" });
      }).finally(() => running.delete(record.run_id));
    },
    stop() {
      stopped = true;
      for (const w of [...waits]) w.resolve();
    },
  };
}
