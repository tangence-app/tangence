// One connector per machine (per TANGENCE_HOME): `tangence connect` holds `connector.lock` while it runs. A second
// one would recover the first one's runs as `connector_restarted` and write the same run files. The lock holds the
// holder's pid and start time, so a lock left by a crash (pid gone, or reused by another process) is taken over.
import fs from "node:fs";
import path from "node:path";
import { ensureDir } from "./config.mjs";
import { sameProcess as defaultSameProcess, pidStartTime as defaultPidStartTime } from "./runs-store.mjs";

export const LOCK_FILE = "connector.lock";
/** A lock file with no readable content yet is someone writing it right now, for this long. */
const FRESH_MS = 5000;

export class LockError extends Error {
  constructor(pid) {
    super("another connector is running");
    this.name = "LockError";
    this.code = "connector_running";
    this.pid = pid;
  }
}

export const lockPath = (home) => path.join(home, LOCK_FILE);

function readLock(file) {
  try {
    const rec = JSON.parse(fs.readFileSync(file, "utf8"));
    return rec && Number.isInteger(rec.pid) ? rec : null;
  } catch {
    return null;
  }
}

/** The pid of the live connector holding the lock in `home`, or null. */
export function lockHolder(home, { sameProcess = defaultSameProcess, now = () => Date.now() } = {}) {
  const file = lockPath(home);
  const rec = readLock(file);
  if (rec) return sameProcess({ pid: rec.pid, pid_started: rec.pid_started ?? null }) ? rec.pid : null;
  try {
    // Exists but unreadable: a connector between creating and writing it, unless it is old.
    const st = fs.statSync(file);
    return now() - st.mtimeMs < FRESH_MS ? -1 : null;
  } catch {
    return null;
  }
}

/**
 * Takes the lock for this process. Throws LockError when a live connector holds it; takes over a stale one.
 * Returns `{release()}`; release removes the file only while it is still ours.
 */
export function acquireLock(home, {
  pid = process.pid, pidStartTime = defaultPidStartTime, sameProcess = defaultSameProcess, now = () => Date.now(),
} = {}) {
  ensureDir(home);
  const file = lockPath(home);
  const body = JSON.stringify({ pid, pid_started: pidStartTime(pid) });
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      fd = fs.openSync(file, "wx", 0o600);
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const holder = lockHolder(home, { sameProcess, now });
      if (holder !== null) throw new LockError(holder > 0 ? holder : null);
      try { fs.unlinkSync(file); } catch { /* someone else took it over first: the next open decides */ }
      continue;
    }
    try {
      fs.writeSync(fd, body);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        if (readLock(file)?.pid === pid) {
          try { fs.unlinkSync(file); } catch { /* gone */ }
        }
      },
    };
  }
  throw new LockError(lockHolder(home, { sameProcess, now }));
}
