// The relay's HTTPS paths (03's proxy allowlist), called with the machine token. Every call has a 15 s timeout;
// errors come back as ApiError with a fixed code; a 401 on an authenticated call means the token is no longer
// good (revoked machine, deleted account) and calls `onRevoked(code)` once.
import { isSafeHttpUrl } from "./config.mjs";
import { silentLogger } from "./log.mjs";

export const DEFAULT_RELAY_URL = "https://relay.tangence.app";
export const TIMEOUT_MS = 15_000;

export const PATHS = Object.freeze({
  pairings: "/machine/pairings",
  poll: "/machine/pairings/poll",
  ticket: "/machine/ticket",
  capabilities: "/machine/capabilities",
  branches: "/machine/branches",
  me: "/machine/me",
  claim: "/machine/runs/claim",
  events: (runId) => `/machine/runs/${runId}/events`,
  health: "/health",
});

const RUN_ID = /^run_[0-9a-f]{24}$/;

export class ApiError extends Error {
  /**
   * @param {string} code  fixed string: the backend's `detail.code`, the relay's `error`, or one of `network`,
   *   `timeout`, `http_<status>`, `bad_response`
   * @param {{status?: number, retryable?: boolean, revoked?: boolean}} info
   */
  constructor(code, { status = 0, retryable = false, revoked = false, retryAfterMs = null } = {}) {
    super(`tangence api: ${code}${status ? ` (${status})` : ""}`);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.revoked = revoked;
    this.retryAfterMs = retryAfterMs;
  }
}

/** The relay URL to use: TANGENCE_RELAY_URL (https, or http on loopback for local lanes), else the stored one. */
export function resolveRelayUrl({ env = process.env, stored = null } = {}) {
  const candidate = env.TANGENCE_RELAY_URL || stored || DEFAULT_RELAY_URL;
  if (!isSafeHttpUrl(candidate)) throw new ApiError("bad_relay_url");
  return new URL(candidate).origin;
}

function codeFromBody(body) {
  if (!body || typeof body !== "object") return null;
  const d = body.detail;
  if (d && typeof d === "object" && typeof d.code === "string") return d.code;
  if (typeof body.error === "string") return body.error;
  if (typeof body.code === "string") return body.code;
  return null;
}

const SAFE_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/** Maps an HTTP status and body to an ApiError. */
export function errorFor(status, body, { authed = true, retryAfter = null } = {}) {
  const raw = codeFromBody(body);
  const code = raw && SAFE_CODE.test(raw) ? raw : `http_${status}`;
  const retryAfterMs = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : null;
  if (status === 401) return new ApiError(code, { status, revoked: authed });
  if (status === 429) return new ApiError(code, { status, retryable: true, retryAfterMs });
  if (status === 408 || status >= 500) return new ApiError(code, { status, retryable: true, retryAfterMs });
  return new ApiError(code, { status });
}

/**
 * @param {{relayUrl?: string, token?: string|null, fetch?: typeof fetch, timeoutMs?: number,
 *   onRevoked?: (code: string) => void, log?: object, userAgent?: string}} opts
 */
export function createApi({
  relayUrl = DEFAULT_RELAY_URL, token = null, fetch: fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS,
  onRevoked = () => {}, log = silentLogger, userAgent = "tangence-cli",
} = {}) {
  if (!isSafeHttpUrl(relayUrl)) throw new ApiError("bad_relay_url");
  const origin = new URL(relayUrl).origin;
  let revokedSignalled = false;

  async function request(method, path, { body, auth = true } = {}) {
    if (auth && !token) throw new ApiError("not_paired");
    const headers = { accept: "application/json", "user-agent": userAgent };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (auth) headers.authorization = `Bearer ${token}`;
    const started = Date.now();
    // A referenced timer (AbortSignal.timeout's is unref'd) covers the request and the body.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), timeoutMs);
    let res;
    let text;
    try {
      res = await fetchImpl(origin + path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal, redirect: "manual",
      });
      text = await res.text();
    } catch (err) {
      const timeout = controller.signal.aborted || err?.name === "TimeoutError" || err?.name === "AbortError";
      const e = new ApiError(timeout ? "timeout" : "network", { retryable: true });
      log.event("api_error", { code: e.code, ms: Date.now() - started });
      throw e;
    } finally {
      clearTimeout(timer);
    }
    let parsed = null;
    if (text) {
      try { parsed = JSON.parse(text); } catch { parsed = null; }
    }
    if (res.status >= 200 && res.status < 300) {
      if (text && parsed === null) throw new ApiError("bad_response", { status: res.status });
      return parsed;
    }
    const e = errorFor(res.status, parsed, { authed: auth, retryAfter: res.headers.get("retry-after") });
    log.event("api_error", { code: e.code, http_status: res.status, ms: Date.now() - started });
    if (e.revoked && !revokedSignalled) {
      revokedSignalled = true;
      try { onRevoked(e.code); } catch { /* the caller's problem */ }
    }
    throw e;
  }

  return {
    origin,
    request,
    setToken(next) { token = next; revokedSignalled = false; },
    /** R2 step 1 (no auth): `{label_hint, platform: {os, arch}, cli_version}` → `PairingStartOut`. */
    startPairing: (body) => request("POST", PATHS.pairings, { body, auth: false }),
    /** `{pairing_id, poll_secret}` → `PairingPollOut`. */
    pollPairing: (body) => request("POST", PATHS.poll, { body, auth: false }),
    /** → `{ticket, ws_url, expires_at}`; single use, 60 s: fetch one before every connect. */
    ticket: () => request("POST", PATHS.ticket),
    /** The R5 manifest → `{accepted, changed, manifest_hash}`. */
    putCapabilities: (manifest) => request("PUT", PATHS.capabilities, { body: manifest }),
    /** One checkout's branches (branches.mjs) → `{accepted, changed}`; 404 from a server without the route. */
    putBranches: (report) => request("PUT", PATHS.branches, { body: report }),
    /** → `{machine_id, label, revoked, revoked_at, account_email, created_at}`. */
    me: () => request("GET", PATHS.me),
    /** Revokes this machine (`tangence unpair`): 204, empty. */
    unpair: () => request("DELETE", PATHS.me),
    /** `{max, active: [run_id]}` → 02's claim response (passed through as parsed JSON). */
    claim: (body) => request("POST", PATHS.claim, { body }),
    /** One run event (02's shape, passed through) → its response. */
    postEvent: async (runId, event) => {
      if (!RUN_ID.test(runId)) throw new ApiError("bad_run_id");
      return request("POST", PATHS.events(runId), { body: event });
    },
    /** GET /health (no auth) → `{ok: true}`. */
    health: () => request("GET", PATHS.health, { auth: false }),
  };
}

/** Retries `fn` while it throws a retryable ApiError, with full-jitter backoff. For event posts and claims. */
export async function withRetry(fn, {
  attempts = 6, baseMs = 500, capMs = 30_000, random = Math.random, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  shouldStop = () => false,
} = {}) {
  for (let i = 0; ; i++) {
    try {
      return await fn(i);
    } catch (err) {
      if (!(err instanceof ApiError) || !err.retryable || i + 1 >= attempts || shouldStop()) throw err;
      const delay = Math.max(err.retryAfterMs ?? 0, random() * Math.min(capMs, baseMs * 2 ** i));
      await sleep(delay);
    }
  }
}
