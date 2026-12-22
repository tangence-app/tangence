// Keeps Tangence's copy of each checkout's branches current (branches.mjs reads them). Every minute it takes a cheap
// look at each checkout's refs, scans the ones that changed, and sends a report when it differs from the last one
// Tangence took, or after 6 hours unchanged. One checkout at a time. `branches.json` keeps, on this machine only, what
// the next scan compares with: each branch's last commit and parent, and the merged ones.
import crypto from "node:crypto";
import { FILE_MODE, loadConnector, paths, readJson, writeJsonAtomic } from "./config.mjs";
import { readRefs, scanBranches } from "./branches.mjs";
import { canonicalJson } from "./manifest.mjs";
import { runGit } from "./repos.mjs";
import { silentLogger } from "./log.mjs";

export const BRANCHES_INTERVAL_MS = 60_000;
export const BRANCHES_RESEND_MS = 6 * 60 * 60_000;
export const BACKOFF_CAP_MS = 30 * 60_000;
/** A checkout that takes long to scan is scanned less often: at most 5% of the time. */
const REST_FACTOR = 20;

const hashOf = (text) => crypto.createHash("sha256").update(text).digest("hex");

/** The saved state per checkout, `{slot_id: {branches, merged}}`. Unreadable or from another version: empty. */
export function loadBranchState(home) {
  let raw = null;
  try { raw = readJson(paths(home).branches); } catch { /* corrupt: start again */ }
  const out = {};
  if (raw?.version !== 1 || !raw.slots || typeof raw.slots !== "object") return out;
  for (const [id, s] of Object.entries(raw.slots)) {
    if (s && typeof s.branches === "object" && s.branches && !Array.isArray(s.branches) && Array.isArray(s.merged)) out[id] = s;
  }
  return out;
}

/**
 * @param {{api: object, home: string, slots: () => string[], log?: object, git?: Function, intervalMs?: number,
 *   resendMs?: number, clock?: object, scan?: Function}} opts  `slots`: the ids Tangence knows (from the manifest it
 *   took), so nothing is sent before the first one.
 * @returns {{start(): void, stop(): void, tick(): Promise<void>, stopped(): boolean}}
 */
export function createBranchSync({
  api, home, slots, log = silentLogger, git = runGit, intervalMs = BRANCHES_INTERVAL_MS, resendMs = BRANCHES_RESEND_MS,
  clock = { setInterval, clearInterval, now: () => Date.now() }, scan = scanBranches,
}) {
  const seen = new Map(); // slot id → {key, report, hash, scannedAt, restUntil, sentHash, sentAt, refusedHash}
  let state = null;
  let interval = null;
  let inflight = null;
  let stopped = false;
  let failures = 0;
  let waitUntil = 0;

  function saveState(next) {
    if (canonicalJson(next) === canonicalJson(state)) return;
    writeJsonAtomic(paths(home).branches, { version: 1, slots: next }, { mode: FILE_MODE });
    state = next;
  }

  /** Scans the checkout when its refs changed (or 6 hours passed). Returns what is known of it, or null. */
  async function look(id, slot) {
    const s = seen.get(id) ?? {};
    const now = clock.now();
    if (s.report && now < s.restUntil) return s;
    const refs = await readRefs(slot.path, { git });
    if (!refs) return s.report ? s : null;
    const key = hashOf(JSON.stringify([slot.path, slot.repo ?? null, slot.default_branch ?? null, refs.key]));
    if (key === s.key && now - s.scannedAt < resendMs) return s;
    const started = Date.now();
    const res = await scan({ checkout: slot.path, defaultBranch: slot.default_branch ?? null, previous: state[id] ?? null,
      refs, git, now: clock.now });
    if (stopped || !res) return s.report ? s : null;
    const ms = Date.now() - started;
    saveState({ ...state, [id]: res.state });
    const report = { slot_id: id, repo: slot.repo ?? null, ...res.report };
    const next = { ...s, key, report, hash: hashOf(canonicalJson(report)), scannedAt: now, restUntil: now + ms * REST_FACTOR };
    seen.set(id, next);
    return next;
  }

  async function send(id, s) {
    try {
      const res = await api.putBranches(s.report);
      Object.assign(s, { sentHash: s.hash, sentAt: clock.now(), refusedHash: null });
      failures = 0;
      log.event("branches_sent", { slot_id: id, changed: res?.changed === true, count: s.report.branches.length });
    } catch (err) {
      if (err?.status === 404) {
        log.event("branches_off", { code: "not_supported", http_status: 404 }); // an older server: until a restart
        stop();
        return;
      }
      log.event("branches_failed", { slot_id: id, code: err?.code, http_status: err?.status });
      if (err?.revoked) { stop(); return; }
      if (err?.status && !err.retryable) {
        // Refused as it is: the same report would be refused again. After 6 hours, or once it changed, it goes again.
        Object.assign(s, { refusedHash: s.hash, sentAt: clock.now() });
        return;
      }
      failures += 1;
      waitUntil = clock.now() + Math.max(err?.retryAfterMs ?? 0, Math.min(BACKOFF_CAP_MS, intervalMs * 2 ** (failures - 1)));
    }
  }

  async function once() {
    const cfg = loadConnector(home);
    const known = slots().filter((id) => cfg.slots[id]);
    // Tangence drops a checkout's report with the checkout: one that comes back is sent again.
    for (const [id, s] of seen) if (!known.includes(id)) s.sentHash = s.refusedHash = null;
    if (!known.length) return;
    state ??= loadBranchState(home);
    for (const id of seen.keys()) if (!cfg.slots[id]) seen.delete(id);
    if (Object.keys(state).some((id) => !cfg.slots[id])) {
      saveState(Object.fromEntries(Object.entries(state).filter(([id]) => cfg.slots[id])));
    }
    for (const id of known) {
      if (stopped) return;
      const s = await look(id, cfg.slots[id]);
      if (stopped || !s || clock.now() < waitUntil) continue;
      const settled = s.hash === s.sentHash || s.hash === s.refusedHash;
      if (!settled || clock.now() - s.sentAt >= resendMs) await send(id, s);
    }
  }

  /** One pass over the checkouts; a pass still running is the one returned. */
  function tick() {
    if (stopped) return Promise.resolve();
    inflight ??= once()
      .catch(() => { log.event("branches_failed", { code: "error" }); })
      .finally(() => { inflight = null; });
    return inflight;
  }

  function stop() {
    stopped = true;
    if (interval !== null) clock.clearInterval(interval);
    interval = null;
  }

  return {
    start() {
      if (stopped || interval !== null) return;
      interval = clock.setInterval(() => { tick(); }, intervalMs);
      interval?.unref?.();
      tick();
    },
    stop,
    tick,
    stopped: () => stopped,
  };
}
