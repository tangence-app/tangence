// What a machine tells Tangence (plan R5): its checkouts as `{slot_id, repo, project_ids, default_branch}` (never
// a path), each adapter's probe, `max_runs`, and `max_autonomy` (the local cap, so the app can warn before a send).
// Sent with `PUT /machine/capabilities` on start, every 5 minutes and when an adapter says its catalog changed, but
// only when its hash changed since the last accepted send.
import crypto from "node:crypto";
import { loadConnector, updateConnector, AUTONOMY_LEVELS } from "./config.mjs";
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

const NAME_MAX = 120;
const LIST_MAX = 50;
/** A short display string, or null: one line, no control characters, nothing that looks like a local path. */
function shortText(value, max = NAME_MAX) {
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (!s || s.length > max || /[\p{Cc}\p{Cf}]/u.test(s)) return null;
  // `/Users/…`, `~/…`, `C:\…`, `..`: a path. A model id such as `openai/gpt-5` (no leading slash) is fine.
  if (/^[/~]|\\|\.\.|^[A-Za-z]:|\s[/~]/.test(s)) return null;
  return s;
}

/**
 * An adapter's providers as the manifest may carry them (plan R5/R19: nothing local leaves): only
 * `{instance_id, name, models: [{id, name, default?, reasoning?, default_reasoning?}], plan_mode, autonomy}`, every
 * string short and path-free. A provider or model without a usable id is left out.
 */
export function cleanProviders(providers) {
  if (!Array.isArray(providers)) return [];
  const out = [];
  for (const p of providers.slice(0, LIST_MAX)) {
    const instanceId = shortText(p?.instance_id, 64);
    if (!instanceId) continue;
    const models = [];
    for (const m of Array.isArray(p.models) ? p.models.slice(0, 200) : []) {
      const id = shortText(m?.id);
      if (!id) continue;
      const reasoning = Array.isArray(m.reasoning) ? m.reasoning.map((r) => shortText(r, 32)).filter(Boolean).slice(0, 10) : null;
      const defReasoning = shortText(m.default_reasoning, 32);
      models.push({
        id, name: shortText(m.name) ?? id,
        ...(m.default === true ? { default: true } : {}),
        ...(reasoning ? { reasoning } : {}),
        ...(defReasoning ? { default_reasoning: defReasoning } : {}),
      });
    }
    out.push({
      instance_id: instanceId,
      name: shortText(p.name) ?? instanceId,
      models,
      plan_mode: p.plan_mode === true,
      autonomy: Array.isArray(p.autonomy) ? AUTONOMY_LEVELS.filter((l) => p.autonomy.includes(l)) : [],
    });
  }
  return out;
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
        version: shortText(p?.version, 64),
        available: p?.available === true,
        tangence_mcp: typeof p?.tangence_mcp === "boolean" ? p.tangence_mcp : null,
        providers: cleanProviders(p?.providers),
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
 * Only the four public fields of a slot are copied, so a path can't slip in. `max_autonomy` is one of ask, edits,
 * auto, full: the level the runner caps each run to (`auto` if malformed, failing closed). A backend that doesn't
 * know it drops it (unknown fields are dropped, not refused); it is in the hash, so changing it sends the manifest
 * again at the next tick.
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
  return { repos, adapters: probes, max_runs: cfg.max_runs, max_autonomy: AUTONOMY_LEVELS.includes(cfg.max_autonomy) ? cfg.max_autonomy : "auto" };
}

/**
 * Keeps the backend's copy of the manifest current. `cliVersion` (this package's version) is sent with each manifest
 * but kept out of its hash.
 * @returns {{start(): Promise<void>, stop(): void, sync({force}?): Promise<{sent: boolean, hash: string}>,
 *   probes(): Map<string, object>, missing(): string[], acceptedSlots(): string[]}} `acceptedSlots`: the checkouts
 *   Tangence knows, from the last manifest it took (none before the first).
 */
export function createManifestSync({
  api, home, registry, log = silentLogger, git = runGit, intervalMs = MANIFEST_INTERVAL_MS,
  clock = { setInterval, clearInterval }, probeTimeoutMs = PROBE_TIMEOUT_MS, cliVersion = null,
}) {
  let lastSent = null;
  let latest = new Map();
  let missing = [];
  let acceptedSlots = [];
  let interval = null;
  let inflight = null;
  let again = false;
  const unsubscribe = [];

  async function once({ force = false } = {}) {
    const refreshed = await refreshCheckouts(loadConnector(home), { git });
    if (refreshed.changed.length) {
      // The git calls take a while: a `repo remove`, `config set` or `repo add` made meanwhile must survive. Re-read
      // the file and merge only what git told us, into checkouts that are still there at the same path.
      updateConnector(home, (fresh) => {
        for (const id of refreshed.changed) {
          const now = fresh.slots?.[id];
          const seen = refreshed.cfg.slots[id];
          if (!now || !seen || now.path !== seen.path) continue;
          fresh.slots[id] = { ...now, repo: seen.repo, project_ids: seen.project_ids, default_branch: seen.default_branch };
        }
        return fresh;
      });
    }
    missing = refreshed.missing;
    const probes = await probeAdapters({ registry, cfg: loadConnector(home), log, timeoutMs: probeTimeoutMs });
    latest = new Map(probes.map((p) => [p.kind, p]));
    const manifest = buildManifest({ cfg: loadConnector(home), probes, missing });
    const hash = manifestHash(manifest);
    if (!force && hash === lastSent) return { sent: false, hash };
    try {
      // `cli_version` rides along outside the hash: the backend keeps the machine's version current with it, and the
      // forced send at start carries a fresh version after an upgrade.
      const res = await api.putCapabilities(cliVersion ? { ...manifest, cli_version: cliVersion } : manifest);
      lastSent = hash;
      acceptedSlots = manifest.repos.map((r) => r.slot_id);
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
    acceptedSlots: () => [...acceptedSlots],
  };
}
