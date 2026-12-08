// What a machine tells Tangence (plan R5): its checkouts as `{slot_id, repo, project_ids, default_branch}` (never
// a path), each adapter's probe, and `max_runs`. Sent with `PUT /machine/capabilities` on start, every 5 minutes
// and when an adapter says its catalog changed, but only when its hash changed since the last accepted send.
import crypto from "node:crypto";
import { loadConnector, saveConnector } from "./config.mjs";
import { refreshCheckouts, runGit } from "./repos.mjs";
import { unavailableProbe } from "./adapters/index.mjs";
import { silentLogger } from "./log.mjs";

export const MANIFEST_INTERVAL_MS = 5 * 60_000;
export const PROBE_TIMEOUT_MS = 15_000;

/** JSON with keys sorted at every level (the backend hashes the same way, after its own normalisation). */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function manifestHash(manifest) {
  return crypto.createHash("sha256").update(canonicalJson(manifest)).digest("hex");
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("probe_timeout")), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** One probe per registered adapter, in registry order. Off in connector.json or failing: `available: false`. */
export async function probeAdapters({ registry, cfg, log = silentLogger, timeoutMs = PROBE_TIMEOUT_MS }) {
  const out = [];
  for (const adapter of registry.list()) {
    const kind = adapter.kind;
    if (cfg.adapters?.[kind] === false) {
      out.push(unavailableProbe(kind));
      continue;
    }
    try {
      const p = await withTimeout(Promise.resolve(adapter.probe({ cfg })), timeoutMs);
      out.push({
        kind,
        version: typeof p?.version === "string" ? p.version : null,
        available: p?.available === true,
        tangence_mcp: typeof p?.tangence_mcp === "boolean" ? p.tangence_mcp : null,
        providers: Array.isArray(p?.providers) ? p.providers : [],
      });
    } catch (err) {
      log.event("adapter_probe_failed", { adapter: kind, code: err?.message === "probe_timeout" ? "timeout" : "error" });
      out.push(unavailableProbe(kind));
    }
  }
  return out;
}

/**
 * The capabilities body. `missing` lists slot ids whose folder is gone; they are left out until they come back.
 * Only the four public fields of a slot are copied, so a path can't slip in.
 */
export function buildManifest({ cfg, probes, missing = [] }) {
  const repos = Object.entries(cfg.slots ?? {})
    .filter(([id]) => !missing.includes(id))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([slot_id, s]) => ({
      slot_id,
      repo: typeof s.repo === "string" ? s.repo : null,
      project_ids: Array.isArray(s.project_ids) ? s.project_ids.filter((p) => typeof p === "string") : [],
      default_branch: typeof s.default_branch === "string" ? s.default_branch : null,
    }));
  return { repos, adapters: probes, max_runs: cfg.max_runs };
}

/**
 * Keeps the backend's copy of the manifest current.
 * @returns {{start(): Promise<void>, stop(): void, sync({force}?): Promise<{sent: boolean, hash: string}>,
 *   probes(): Map<string, object>, missing(): string[]}}
 */
export function createManifestSync({
  api, home, registry, log = silentLogger, git = runGit, intervalMs = MANIFEST_INTERVAL_MS,
  clock = { setInterval, clearInterval }, probeTimeoutMs = PROBE_TIMEOUT_MS,
}) {
  let lastSent = null;
  let latest = new Map();
  let missing = [];
  let interval = null;
  let inflight = null;
  let again = false;
  const unsubscribe = [];

  async function once({ force = false } = {}) {
    let cfg = loadConnector(home);
    const refreshed = await refreshCheckouts(cfg, { git });
    if (refreshed.changed.length) {
      saveConnector(home, refreshed.cfg);
      cfg = loadConnector(home);
    }
    missing = refreshed.missing;
    const probes = await probeAdapters({ registry, cfg, log, timeoutMs: probeTimeoutMs });
    latest = new Map(probes.map((p) => [p.kind, p]));
    const manifest = buildManifest({ cfg, probes, missing });
    const hash = manifestHash(manifest);
    if (!force && hash === lastSent) return { sent: false, hash };
    try {
      const res = await api.putCapabilities(manifest);
      lastSent = hash;
      log.event("manifest_sent", { changed: res?.changed === true, count: manifest.repos.length });
      return { sent: true, hash };
    } catch (err) {
      log.event("manifest_failed", { code: err?.code, http_status: err?.status });
      if (err?.revoked) throw err;
      return { sent: false, hash };
    }
  }

  /** Runs one sync; calls during a sync coalesce into one more after it. */
  function sync(opts) {
    if (inflight) {
      again = true;
      return inflight;
    }
    inflight = (async () => {
      try {
        let res = await once(opts);
        while (again) {
          again = false;
          res = await once();
        }
        return res;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  return {
    async start() {
      for (const a of registry.list()) {
        if (typeof a.onCatalogChange === "function") {
          unsubscribe.push(a.onCatalogChange(() => { sync().catch(() => {}); }));
        }
      }
      interval = clock.setInterval(() => { sync().catch(() => {}); }, intervalMs);
      interval?.unref?.();
      await sync({ force: true });
    },
    stop() {
      if (interval !== null) clock.clearInterval(interval);
      interval = null;
      for (const u of unsubscribe.splice(0)) { try { u?.(); } catch { /* ignore */ } }
    },
    sync,
    probes: () => latest,
    missing: () => [...missing],
  };
}
