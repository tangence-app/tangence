// The fake adapter: the reference implementation of the adapter interface (index.mjs), for tests and 05's lane.
// It spawns `node fake-agent.mjs` detached, which prints scripted NDJSON lines and exits with a chosen code.
//
// Lines it understands (Claude Code's stream-json in miniature):
//   {"type":"system","subtype":"init","session_id"}      → running
//   {"type":"status","status":"running"|"waiting","detail_code"?}
//   {"type":"result","ok":true,"plan"?}                  → succeeded (held until the process exits)
//   {"type":"result","ok":false,"code"?}                 → failed with that code (default agent_error)
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createProcessRuns } from "./process.mjs";
import { throwIfCancelled, uuidv5 } from "./index.mjs";

export const FAKE_AGENT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-agent.mjs");

export const DEFAULT_SCRIPT = Object.freeze({
  lines: [
    { delay_ms: 20, line: { type: "status", status: "running" } },
    { delay_ms: 20, line: { type: "result", ok: true } },
  ],
  exit_code: 0,
});

export const DEFAULT_PROBE = Object.freeze({
  version: "0.0.0-fake",
  available: true,
  tangence_mcp: true,
  providers: [{
    instance_id: "fake",
    name: "Fake agent",
    models: [{ id: "fake-model", name: "Fake model", default: true, reasoning: ["low", "high"], default_reasoning: "low" }],
    plan_mode: true,
    autonomy: ["edits", "auto", "full"],
  }],
});

/** Maps one fake-agent line to a run event, or null. */
export function mapFakeLine(obj) {
  if (obj.type === "system" && obj.subtype === "init") return { status: "running" };
  if (obj.type === "status" && (obj.status === "running" || obj.status === "waiting")) {
    return { status: obj.status, ...(obj.detail_code ? { detail_code: obj.detail_code } : {}) };
  }
  if (obj.type === "result") {
    if (obj.ok) return { status: "succeeded", ...(typeof obj.plan === "string" ? { plan: obj.plan } : {}) };
    return { status: "failed", error_code: typeof obj.code === "string" ? obj.code : "agent_error" };
  }
  return null;
}

/**
 * @param {object} [o]
 * @param {string} [o.kind]  "fake" by default; a lane may register it under a real kind (e.g. "claude_code")
 * @param {object|((run) => object)} [o.script]  the fake agent's script, or a function of the run
 * @param {object} [o.probe]  overrides DEFAULT_PROBE fields
 * @param {(run, ctx) => Promise<void>} [o.prepare]  awaited before the spawn, like a real adapter's reads (tests)
 * @param {string} [o.node]  the node binary (process.execPath)
 * @param {number} [o.pollMs] @param {number} [o.graceMs] @param {Function} [o.spawn] @param {object} [o.log]
 */
export function createFakeAdapter({
  kind = "fake", script = DEFAULT_SCRIPT, probe = {}, node = process.execPath, agentPath = FAKE_AGENT_PATH,
  pollMs = 50, graceMs = 10_000, spawn, log, prepare = null,
} = {}) {
  const runs = createProcessRuns({ mapLine: mapFakeLine, pollMs, graceMs, log });
  const listeners = new Set();
  const sessionFor = (runId) => uuidv5(`fake:${runId}`);

  return {
    kind,
    async probe() {
      return { kind, ...DEFAULT_PROBE, ...probe };
    },
    async start(run, ctx) {
      throwIfCancelled(ctx.signal);
      if (prepare) {
        await prepare(run, ctx);
        throwIfCancelled(ctx.signal);
      }
      const s = typeof script === "function" ? script(run) : script;
      const sessionId = sessionFor(run.id);
      const handle = await runs.launch({
        runId: run.id, bin: node, argv: [agentPath, "--script", JSON.stringify(s), "--session", sessionId],
        cwd: ctx.workdir ?? ctx.checkout, input: ctx.prompt, outPath: ctx.outPath, env: ctx.env, spawn,
      });
      ctx.onSpawn?.({ pid: handle.pid, external: { session_id: sessionId } });
      return {
        external: { session_id: sessionId },
        session_key: `${kind}:${sessionId}`,
        links: [],
        resume_command: null,
        handle,
        pid: handle.pid,
      };
    },
    events: (handle) => runs.events(handle),
    cancel: (handle) => runs.cancel(handle),
    async reattach(record, ctx) {
      return runs.adopt(record, { outPath: ctx.outPath });
    },
    finish: (record, output) => runs.finishFromOutput(output),
    onCatalogChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    /** Test hook: pretend the catalog changed. */
    emitCatalogChange() {
      for (const cb of listeners) cb();
    },
  };
}
