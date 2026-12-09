// The runner's test harness (runner and restart tests): a temp home with one checkout, the fake adapter, and a fake
// relay API that records every posted event.
import fs from "node:fs";
import path from "node:path";
import { createRunner } from "../src/runner.mjs";
import { createRunsStore } from "../src/runs-store.mjs";
import { createApi } from "../src/api.mjs";
import { createRegistry } from "../src/adapters/index.mjs";
import { createFakeAdapter } from "../src/adapters/fake.mjs";
import { defaultConnector, saveConnector, paths } from "../src/config.mjs";
import { createLogger } from "../src/log.mjs";
import { tempDir, ids, fakeFetch, logSink, CANARIES } from "./index.mjs";

export const SLOT = "s_" + "ab".repeat(6);

/** Waits until `cond()` is true (real time; the fake agents run for real). */
export async function until(cond, { timeoutMs = 5000, what = "condition" } = {}) {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const claimRun = (pair, over = {}) => ({
  run_id: ids.run(pair), kind: "batch", project_id: ids.project(), batch_id: ids.batch(), task_ids: [], slot_id: SLOT,
  target: { adapter: "fake", provider_instance_id: "fake", model: "fake-model", reasoning: "low", plan_mode: false,
    use_subagents: true, autonomy: "auto" },
  note: CANARIES.note, plan_mode: false, resume: null, ...over,
});

/**
 * A runner on a temp home with one checkout, the fake adapter, and a fake relay API.
 * `claims`: a list of claim responses (the last repeats). `eventRoutes`: per run id, a list of responses.
 */
export function harness(t, { claims = [{ runs: [] }], script, maxRuns = 2, maxAutonomy = "auto", adapters,
  eventRoutes = {}, cfg = {}, adapterOpts = {}, extraSlots = {}, home: givenHome } = {}) {
  const tmp = tempDir("tangence-runner-");
  const home = givenHome ?? path.join(tmp.dir, "home");
  const checkout = path.join(tmp.dir, "CANARY-checkout");
  fs.mkdirSync(checkout, { recursive: true });
  saveConnector(home, {
    ...defaultConnector({ label: CANARIES.label }), max_runs: maxRuns, max_autonomy: maxAutonomy,
    slots: { [SLOT]: { path: checkout, repo: "acme/app", project_ids: [], default_branch: "main" }, ...extraSlots }, ...cfg,
  });
  const routes = { "POST /machine/runs/claim": claims.map((body) => ({ body })) };
  const posted = [];
  const handler = (req) => {
    const runId = req.url.pathname.split("/")[3];
    posted.push({ run_id: runId, ...req.body });
    return { status: 200, body: { ok: true } };
  };
  const runIds = new Set([...claims.flatMap((c) => (c.runs ?? []).map((r) => r.run_id)), ...Object.keys(eventRoutes)]);
  for (const runId of runIds) {
    const custom = eventRoutes[runId];
    routes[`POST /machine/runs/${runId}/events`] = custom
      ? custom.map((r) => (req) => { const out = typeof r === "function" ? r(req) : r; if (out.status < 300) handler(req); return out; })
      : handler;
  }
  const fetch = fakeFetch(routes);
  const sink = logSink();
  const log = createLogger({ stream: sink.stream });
  const api = createApi({ relayUrl: "https://relay.example.com", token: CANARIES.token, fetch, log });
  const pids = [];
  const fake = createFakeAdapter({ pollMs: 10, graceMs: 200, script, log, ...adapterOpts });
  const wrapped = { ...fake, start: async (run, ctx) => { const s = await fake.start(run, ctx); pids.push(s.pid); return s; } };
  const registry = createRegistry(adapters ?? [wrapped]);
  const store = createRunsStore({ dir: paths(home).runs });
  const loads = [];
  let revokedWith = null;
  const make = (extra = {}) => createRunner({ api, home, registry, store, log, random: () => 0,
    onLoad: (n) => loads.push(n), onRevoked: (code) => { revokedWith = code; }, ...extra });
  const runner = make();
  t.after(() => {
    runner.stop();
    for (const pid of pids) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } }
    tmp.cleanup();
  });
  const claimBodies = () => fetch.calls.filter((c) => c.url.pathname.endsWith("/claim")).map((c) => c.body);
  return { home, checkout, runner, make, fetch, posted, sink, store, loads, pids, claimBodies, fake,
    revoked: () => revokedWith };
}

