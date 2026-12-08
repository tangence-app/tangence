// Shared machinery for adapters whose agent is a detached process writing NDJSON to runs/<id>.out (the fake
// here; Claude Code and Codex in 05): launch, tail the output from a byte offset, map lines to run events, decide
// the end from the last result line and the exit code, cancel with SIGINT, then SIGTERM, then SIGKILL, adopt a live
// pid after a connector restart.
import fs from "node:fs";
import { spawnDetached, isAlive, signalAgent } from "../spawn.mjs";
import { FINAL_STATUSES, cleanEvent } from "./index.mjs";
import { silentLogger } from "../log.mjs";

export const MAX_READ = 1 << 20;

/** Parses NDJSON text into objects, skipping lines that aren't JSON objects. */
export function parseLines(text) {
  const out = [];
  for (const line of String(text).split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try { out.push(JSON.parse(t)); } catch { /* not JSON: an agent's stray output */ }
  }
  return out;
}

/**
 * The default end rule. `exit` is `{code, signal}` when this connector saw the process exit, null when it only
 * saw the pid disappear (an adopted run). `result` is the last final event the lines mapped to. An adapter's own
 * rule also gets the `handle` (the state its `mapLine` kept).
 */
export function defaultFinal({ exit, cancelled, result }) {
  if (cancelled) return { status: "cancelled" };
  if (!exit) return result ?? { status: "failed", error_code: "connector_restarted" };
  if (exit.code === 0) return result ?? { status: "failed", error_code: "agent_error" };
  if (result?.status === "failed") return result;
  return { status: "failed", error_code: "agent_exit" };
}

/**
 * @param {{mapLine: (obj: object, handle: object) => object|null, final?: typeof defaultFinal, pollMs?: number,
 *   graceMs?: number, platform?: string, sleep?: (ms: number) => Promise<void>, maxRead?: number, log?: object}} o
 *   `mapLine` returns a RunEvent for a line (a final one is held until the process ends) or null.
 */
export function createProcessRuns({
  mapLine, final = defaultFinal, pollMs = 250, graceMs = 10_000, platform = process.platform,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), maxRead = MAX_READ, log = silentLogger,
}) {
  function newHandle({ runId, pid, outPath, offset = 0, child = null }) {
    return { run_id: runId, pid, outPath, offset, child, exit: null, cancelled: false, result: null };
  }

  /** Spawns the agent (see spawn.mjs) and returns its handle. */
  async function launch({ runId, bin, argv, cwd, input, outPath, env, spawn }) {
    const child = await spawnDetached({ bin, argv, cwd, input, outPath, env, spawn });
    const handle = newHandle({ runId, pid: child.pid, outPath, child });
    child.once("exit", (code, signal) => { handle.exit = { code, signal }; });
    return handle;
  }

  /** A handle for a live pid found in a run file after a restart; output is read from `record.offset`. */
  function adopt(record, { outPath }) {
    return newHandle({ runId: record.run_id, pid: record.pid, outPath, offset: record.offset ?? 0 });
  }

  function exited(handle) {
    if (handle.child) return handle.exit !== null;
    return !isAlive(handle.pid);
  }

  /**
   * Reads complete lines written since `handle.offset`; with `all`, a trailing partial line too. A line longer
   * than the read window (a full window with no newline) can't be kept: it is skipped up to its newline, counted in
   * `handle.dropped` and logged as `line_too_long` (never its content), so the tail keeps moving.
   */
  function readNew(handle, { all = false } = {}) {
    let fd;
    try { fd = fs.openSync(handle.outPath, "r"); } catch { return []; }
    try {
      for (;;) {
        const size = fs.fstatSync(fd).size;
        if (size <= handle.offset) return [];
        const buf = Buffer.alloc(Math.min(size - handle.offset, maxRead));
        const n = fs.readSync(fd, buf, 0, buf.length, handle.offset);
        if (n <= 0) return [];
        const chunk = buf.subarray(0, n);
        if (handle.skipping) {
          const nl = chunk.indexOf(0x0a);
          if (nl === -1) { handle.offset += n; continue; } // still inside the oversized line
          handle.offset += nl + 1;
          handle.skipping = false;
          continue;
        }
        const lastNl = chunk.lastIndexOf(0x0a);
        const usable = all && n === size - handle.offset ? n : lastNl + 1;
        if (usable <= 0) {
          if (n < maxRead) return []; // an incomplete line: wait for the rest
          handle.skipping = true;
          handle.dropped = (handle.dropped ?? 0) + 1;
          handle.offset += n;
          log.event("output_line_dropped", { run_id: handle.run_id, code: "line_too_long" });
          continue;
        }
        const out = [];
        let start = 0;
        const text = chunk.subarray(0, usable);
        while (start < usable) {
          let nl = text.indexOf(0x0a, start);
          if (nl === -1) nl = usable - 1;
          const line = text.subarray(start, nl + 1).toString("utf8");
          const objs = parseLines(line);
          out.push({ obj: objs[0] ?? null, end: handle.offset + nl + 1 });
          start = nl + 1;
        }
        handle.offset += usable;
        return out;
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Progress events until one final event. Each carries `offset` for the run file. When the runner stops
   * following (connector shutdown) it sets `handle.abandoned = true`: the loop then ends without a final event and
   * the agent keeps running for the next connector to adopt.
   */
  async function* events(handle) {
    let last = null;
    for (;;) {
      if (handle.abandoned) return;
      const done = exited(handle); // checked before reading: everything written before the exit gets read
      let batch;
      do {
        batch = readNew(handle, { all: done });
        for (const { obj, end } of batch) {
          if (!obj) continue;
          const ev = mapLine(obj, handle);
          if (!ev) continue;
          if (FINAL_STATUSES.includes(ev.status)) { handle.result = ev; continue; }
          const key = `${ev.status}|${ev.detail_code ?? ""}|${ev.session_key ?? ""}`;
          if (key === last) continue;
          last = key;
          yield cleanEvent({ ...ev, offset: end });
        }
      } while (batch.length && done);
      if (done) {
        const end = final({ exit: handle.exit, cancelled: handle.cancelled, result: handle.result, handle });
        yield cleanEvent({ ...end, offset: handle.offset });
        return;
      }
      await sleep(pollMs);
    }
  }

  /**
   * SIGINT to the agent's process group, then SIGTERM after `graceMs` if it is still alive, then SIGKILL after
   * another `graceMs`: an agent that ignores both must not keep its slot and its run open forever.
   */
  async function cancel(handle) {
    handle.cancelled = true;
    if (exited(handle)) return;
    signalAgent(handle.pid, "SIGINT", { platform });
    const later = (signal, ms, next) => {
      const timer = setTimeout(() => {
        if (exited(handle)) return;
        signalAgent(handle.pid, signal, { platform });
        next?.();
      }, ms);
      timer.unref?.();
    };
    later("SIGTERM", graceMs, () => later("SIGKILL", graceMs));
  }

  /**
   * A dead run's end from its whole output: the last final event its lines map to, else null. `init` seeds the
   * handle `mapLine` sees (an adapter's per-run state, e.g. plan mode).
   */
  function finishFromOutput(output, init = {}) {
    let result = null;
    const handle = { ...newHandle({ runId: null, pid: null, outPath: null }), ...init };
    for (const obj of parseLines(output)) {
      const ev = mapLine(obj, handle);
      if (ev && FINAL_STATUSES.includes(ev.status)) result = ev;
    }
    return result ? cleanEvent(result) : null;
  }

  return { launch, adopt, events, cancel, finishFromOutput, exited };
}
