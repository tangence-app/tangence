// Run files (plan R15): runs/<run_id>.json holds what a restarted connector needs to pick a run up again, and
// runs/<run_id>.out the agent's stdout and stderr (runs/<run_id>.last: Codex's last message, `-o`). All 0600 in a
// 0700 folder, written atomically, pruned together after 7 days, never uploaded.
//
// record {run_id, adapter, kind, plan_headless, detail_code, pid, pid_started, external, session_key, links,
//         resume_command, status, final, offset, pending_events, orphaned, starting_queued, settle?, created_at,
//         updated_at}
//   status          "claimed" | "starting" | the adapter's last RunEvent status
//   final           true once the agent's run ended (its last event is queued in pending_events)
//   pending_events  the backend events not posted yet, oldest first ({type, at, ...}, 02's shapes)
//   orphaned        true once the backend said 404 run_not_found, or listed the run in a claim's `ended`: nothing
//                   more is posted
//   settle          {turn, attempts, since} while the ended run's session is still to settle (settler.mjs), else null
//                   or missing (a run that isn't settled, an older connector's file)
//   starting_queued true once `starting` is queued (a restarted connector queues it for a started agent otherwise)
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ensureDir, readJson, writeJsonAtomic } from "./config.mjs";
import { isAlive } from "./spawn.mjs";

export const RUN_ID_RE = /^run_[0-9a-f]{24}$/;
export const RETENTION_MS = 7 * 24 * 60 * 60_000;
export const OUTPUT_TAIL_BYTES = 8 << 20;
const FILE_RE = /^(run_[0-9a-f]{24})\.(json|out|last)$/;

/**
 * The start time of `pid` as an opaque string, or null when it can't be read: Linux `/proc/<pid>/stat` field 22
 * (clock ticks since boot), macOS `LC_ALL=C ps -o lstart=`. Two different processes with the same pid never share it.
 */
export function pidStartTime(pid, { platform = process.platform, readFile = fs.readFileSync, execFile = execFileSync } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (platform === "linux") {
      const text = String(readFile(`/proc/${pid}/stat`, "utf8"));
      // Field 2 (the command) is in parentheses and may hold spaces: count from the last ")".
      const rest = text.slice(text.lastIndexOf(")") + 2).split(" ");
      return /^\d+$/.test(rest[19] ?? "") ? rest[19] : null;
    }
    if (platform === "darwin") {
      // LC_ALL=C: `lstart` is printed in the locale's words, and the connector that reads it back (the launchd
      // service, C locale) may not share the locale of the one that wrote it (a terminal in, say, fr_FR).
      const out = String(execFile("ps", ["-o", "lstart=", "-p", String(pid)],
        { encoding: "utf8", timeout: 5000, env: { ...process.env, LC_ALL: "C", LANG: "C" } })).trim();
      return out || null;
    }
  } catch { /* gone, or not readable */ }
  return null;
}

/**
 * True when the process in `record` is still the one the connector started: alive, and with the same start time
 * (a pid reused by another process isn't adopted). Where the start time can't be read, liveness alone decides.
 */
export function sameProcess(record, { alive = isAlive, startTime = pidStartTime } = {}) {
  if (!record || !Number.isInteger(record.pid) || !alive(record.pid)) return false;
  if (record.pid_started == null) return true;
  return startTime(record.pid) === record.pid_started;
}

/** `createRunsStore({dir, now})` → the run files under `dir` (`<home>/runs`). */
export function createRunsStore({ dir, now = () => Date.now() }) {
  const file = (runId) => {
    if (!RUN_ID_RE.test(runId)) throw new TypeError("runs-store: bad run id");
    return path.join(dir, `${runId}.json`);
  };
  const outPath = (runId) => {
    if (!RUN_ID_RE.test(runId)) throw new TypeError("runs-store: bad run id");
    return path.join(dir, `${runId}.out`);
  };

  function read(runId) {
    try {
      const rec = readJson(file(runId));
      return rec && rec.run_id === runId ? rec : null;
    } catch {
      return null; // a corrupt record is treated as missing
    }
  }

  function write(record) {
    ensureDir(dir);
    const rec = { ...record, updated_at: new Date(now()).toISOString() };
    writeJsonAtomic(file(record.run_id), rec);
    return rec;
  }

  /** A new record for a claimed run. */
  function create(fields) {
    const at = new Date(now()).toISOString();
    return write({
      adapter: null, kind: null, plan_headless: false, detail_code: null, pid: null, pid_started: null,
      external: null, session_key: null, links: [], resume_command: null, status: "claimed", final: false,
      offset: 0, pending_events: [], orphaned: false, starting_queued: false, created_at: at, ...fields,
    });
  }

  /** Every record that isn't orphaned, by run id. */
  function listKnown() {
    let names;
    try { names = fs.readdirSync(dir); } catch { return []; }
    const out = [];
    for (const name of names.sort()) {
      const m = FILE_RE.exec(name);
      if (!m || m[2] !== "json") continue;
      const rec = read(m[1]);
      if (rec && !rec.orphaned) out.push(rec);
    }
    return out;
  }

  const isOpen = (rec) => !rec.final || (Array.isArray(rec.pending_events) && rec.pending_events.length > 0);

  /** Every record that still needs work: a run not ended, or events not posted yet. */
  const listOpen = () => listKnown().filter(isOpen);

  /** The runs reported to the end whose session is still to settle (settler.mjs). */
  const listToSettle = () => listKnown().filter((rec) => !isOpen(rec) && rec.settle && typeof rec.settle === "object");

  /**
   * Deletes run files older than 7 days (by last write), except the runs in `keep`. A record goes with its
   * output. Returns the number of files deleted.
   */
  function prune({ keep = new Set(), maxAgeMs = RETENTION_MS } = {}) {
    let names;
    try { names = fs.readdirSync(dir); } catch { return 0; }
    const cutoff = now() - maxAgeMs;
    const old = new Set();
    const seen = new Map();
    for (const name of names) {
      const m = FILE_RE.exec(name);
      if (!m || keep.has(m[1])) continue;
      let st;
      try { st = fs.lstatSync(path.join(dir, name)); } catch { continue; }
      const latest = Math.max(seen.get(m[1]) ?? 0, st.mtimeMs);
      seen.set(m[1], latest);
    }
    for (const [runId, mtime] of seen) if (mtime < cutoff) old.add(runId);
    let count = 0;
    for (const runId of old) {
      for (const ext of ["json", "out", "last"]) {
        try { fs.unlinkSync(path.join(dir, `${runId}.${ext}`)); count += 1; } catch { /* not there */ }
      }
    }
    return count;
  }

  /** The output's last `maxBytes` (whole lines only): where a dead run's final result line is. */
  function readOutput(runId, { maxBytes = OUTPUT_TAIL_BYTES } = {}) {
    let fd;
    try { fd = fs.openSync(outPath(runId), "r"); } catch { return ""; }
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - maxBytes);
      const buf = Buffer.alloc(size - start);
      const n = fs.readSync(fd, buf, 0, buf.length, start);
      let chunk = buf.subarray(0, n);
      if (start > 0) chunk = chunk.subarray(chunk.indexOf(0x0a) + 1); // drop the cut first line
      return chunk.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  }

  return { dir, file, outPath, read, write, create, listOpen, listToSettle, prune, readOutput };
}
