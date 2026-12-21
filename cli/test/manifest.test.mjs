import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { buildManifest, manifestHash, canonicalJson, probeAdapters, createManifestSync, cleanProviders } from "../src/manifest.mjs";
import { createRegistry } from "../src/adapters/index.mjs";
import { createFakeAdapter } from "../src/adapters/fake.mjs";
import { defaultConnector, saveConnector, loadConnector, updateConnector, setConfigValue } from "../src/config.mjs";
import { repoAdd, runGit } from "../src/repos.mjs";
import { createLogger } from "../src/log.mjs";
import { tempDir, ids, manualClock, flush, logSink, assertNoCanary } from "../testkit/index.mjs";

function repo(root, name, remote) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  if (remote) execFileSync("git", ["remote", "add", "origin", remote], { cwd: dir });
  return dir;
}

test("buildManifest: R5 shape, no path anywhere in the body", async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const home = path.join(dir, "home");
  const secretDir = repo(dir, "secret-checkout-name", "https://tok@github.com/acme/app.git");
  const pid = ids.project();
  fs.writeFileSync(path.join(secretDir, "CLAUDE.md"), `Tangence project: ${pid}\n`);
  const { slot_id } = await repoAdd({ home, dir: secretDir });
  const cfg = JSON.parse(fs.readFileSync(path.join(home, "connector.json"), "utf8"));
  cfg.slots[slot_id].extra_private_field = secretDir;
  const probes = await probeAdapters({ registry: createRegistry([createFakeAdapter()]), cfg });
  const m = buildManifest({ cfg, probes });
  assert.deepEqual(m.repos, [{ slot_id, repo: "acme/app", project_ids: [pid], default_branch: null }]);
  assert.equal(m.max_runs, 2);
  assert.equal(m.max_autonomy, "full", "the default cap");
  assert.equal(m.adapters[0].kind, "fake");
  const body = JSON.stringify(m);
  assert.ok(!body.includes(dir) && !body.includes("secret-checkout-name") && !body.includes("tok@"), body);
  assert.ok(!body.includes(path.sep + "tmp") && !body.includes("/opt"), "no path at all");
});

test("buildManifest: max_autonomy is the cap the runner applies (one of ask|edits|auto|full)", () => {
  const m = (cfg) => buildManifest({ cfg, probes: [] }).max_autonomy;
  assert.equal(m(defaultConnector()), "full");
  assert.equal(m({ ...defaultConnector(), max_autonomy: "edits" }), "edits");
  assert.equal(m({ ...defaultConnector(), max_autonomy: "auto" }), "auto", "a stored auto is reported as is");
  assert.equal(m({ ...defaultConnector(), max_autonomy: "yolo" }), "auto", "malformed: auto, failing closed");
  assert.equal(m({ ...defaultConnector(), max_autonomy: undefined }), "auto");
});

test("sync: changing max-autonomy sends the manifest again at the next tick", async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  saveConnector(dir, defaultConnector({ label: "Linux" }));
  const puts = [];
  const api = { putCapabilities: async (m) => { puts.push(m); return { accepted: true, changed: true }; } };
  const clock = manualClock();
  const sync = createManifestSync({ api, home: dir, registry: createRegistry([createFakeAdapter({ kind: "claude_code" })]), clock });
  await sync.start();
  assert.equal(puts.at(-1).max_autonomy, "full");
  updateConnector(dir, (cfg) => setConfigValue(cfg, "max-autonomy", "edits"));
  await clock.advance(5 * 60_000);
  await flush(20);
  assert.equal(puts.length, 2);
  assert.equal(puts.at(-1).max_autonomy, "edits");
  sync.stop();
});

test("probeAdapters: off in config or failing → available false", async () => {
  const broken = { ...createFakeAdapter({ kind: "codex" }), probe: async () => { throw new Error("/opt/leak"); } };
  const slow = { ...createFakeAdapter({ kind: "t3_code" }), probe: () => new Promise(() => {}) };
  const sink = logSink();
  const reg = createRegistry([createFakeAdapter({ kind: "claude_code" }), broken, slow]);
  const cfg = { ...defaultConnector(), adapters: { claude_code: false, codex: true, t3_code: true } };
  const probes = await probeAdapters({ registry: reg, cfg, timeoutMs: 30, log: createLogger({ stream: sink.stream }) });
  assert.deepEqual(probes.map((p) => [p.kind, p.available]), [["claude_code", false], ["codex", false], ["t3_code", false]]);
  assert.deepEqual(sink.events().map((e) => [e.adapter, e.code]), [["codex", "error"], ["t3_code", "timeout"]]);
  assert.ok(!sink.lines.join("").includes("/opt/leak"));
});

test("hash: stable across key order, changes with content", () => {
  assert.equal(canonicalJson({ b: 1, a: [{ d: 2, c: null }] }), '{"a":[{"c":null,"d":2}],"b":1}');
  assert.equal(manifestHash({ a: 1, b: 2 }), manifestHash({ b: 2, a: 1 }));
  assert.notEqual(manifestHash({ a: 1 }), manifestHash({ a: 2 }));
});

test("sync: sent on start, every 5 minutes only when changed, and on a catalog change", async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  saveConnector(dir, defaultConnector({ label: "Linux" }));
  const puts = [];
  const api = { putCapabilities: async (m) => { puts.push(m); return { accepted: true, changed: true } } };
  let version = "1.0.0";
  const fake = createFakeAdapter({ kind: "claude_code" });
  const adapter = { ...fake, probe: async () => ({ ...(await fake.probe()), version }), onCatalogChange: fake.onCatalogChange };
  const clock = manualClock();
  const sync = createManifestSync({ api, home: dir, registry: createRegistry([adapter]), clock });
  await sync.start();
  assert.equal(puts.length, 1, "sent on start");
  await clock.advance(5 * 60_000);
  await flush(20);
  assert.equal(puts.length, 1, "unchanged: not sent");
  version = "1.1.0";
  await clock.advance(5 * 60_000);
  await flush(20);
  assert.equal(puts.length, 2, "changed: sent at the next tick");
  version = "1.2.0";
  fake.emitCatalogChange();
  await flush(20);
  assert.equal(puts.length, 3, "sent when the adapter says its catalog changed");
  assert.equal(sync.probes().get("claude_code").version, "1.2.0");
  sync.stop();
  assert.deepEqual(clock.pending(), []);
});

test("sync: cli_version rides with each send but stays out of the hash", async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  saveConnector(dir, defaultConnector({ label: "Linux" }));
  const puts = [];
  const api = { putCapabilities: async (m) => { puts.push(m); return { accepted: true, changed: true }; } };
  const clock = manualClock();
  const registry = createRegistry([createFakeAdapter({ kind: "claude_code" })]);
  const sync = createManifestSync({ api, home: dir, registry, clock, cliVersion: "9.8.7" });
  const first = await sync.sync({ force: true });
  assert.equal(puts[0].cli_version, "9.8.7");
  const { cli_version: _v, ...manifest } = puts[0];
  assert.equal(first.hash, manifestHash(manifest), "hash covers the manifest only");
  assert.equal((await sync.sync()).sent, false, "same manifest, nothing sent");
  const bare = createManifestSync({ api, home: dir, registry, clock });
  await bare.sync({ force: true });
  assert.ok(!("cli_version" in puts[1]), "no version given, no field");
});

test("sync: a failed send is retried at the next tick; a 401 propagates", async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  let fail = true;
  const puts = [];
  const sink = logSink();
  const api = { putCapabilities: async (m) => {
    puts.push(m);
    if (fail) throw Object.assign(new Error("x"), { code: "origin_unreachable", status: 502 });
    return { changed: true };
  } };
  const clock = manualClock();
  const sync = createManifestSync({ api, home: dir, registry: createRegistry([createFakeAdapter()]), clock,
    log: createLogger({ stream: sink.stream }) });
  await sync.start();
  fail = false;
  await clock.advance(5 * 60_000);
  await flush(20);
  assert.equal(puts.length, 2);
  assert.deepEqual(sink.events().map((e) => e.event), ["manifest_failed", "manifest_sent"]);
  assertNoCanary(sink.lines);
  sync.stop();
  const revoked = createManifestSync({ api: { putCapabilities: async () => {
    throw Object.assign(new Error("x"), { code: "machine_revoked", status: 401, revoked: true });
  } }, home: dir, registry: createRegistry([]), clock });
  await assert.rejects(revoked.sync({ force: true }), { code: "machine_revoked" });
});

test("sync: a config change made while git runs survives; only repo, project_ids and default_branch merge in (#7)", async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const home = path.join(dir, "home");
  const a = repo(dir, "a", "git@github.com:acme/a.git");
  const b = repo(dir, "b", "git@github.com:acme/b.git");
  const slotA = (await repoAdd({ home, dir: a })).slot_id;
  const slotB = (await repoAdd({ home, dir: b })).slot_id;
  const pid = ids.project();
  fs.writeFileSync(path.join(a, "CLAUDE.md"), `Tangence project: ${pid}\n`); // slot A changes
  let touched = false;
  const git = async (...args) => {
    if (!touched) {
      touched = true; // meanwhile, the owner runs `repo remove b` and `config set max-autonomy edits`
      updateConnector(home, (cfg) => { delete cfg.slots[slotB]; cfg.max_autonomy = "edits"; cfg.adapters.codex = false; return cfg; });
    }
    return runGit(...args);
  };
  const puts = [];
  const sync = createManifestSync({ api: { putCapabilities: async (m) => { puts.push(m); return {}; } }, home,
    registry: createRegistry([createFakeAdapter()]), git });
  await sync.sync({ force: true });
  const cfg = loadConnector(home);
  assert.deepEqual(Object.keys(cfg.slots), [slotA], "the removed checkout stays removed");
  assert.equal(cfg.max_autonomy, "edits", "the lowered cap stays lowered");
  assert.equal(cfg.adapters.codex, false);
  assert.deepEqual(cfg.slots[slotA].project_ids, [pid], "git's news merged in");
  assert.deepEqual(puts.at(-1).repos.map((r) => r.slot_id), [slotA]);
});

test("probes are whitelisted before they leave: provider and model fields only, no paths (#9)", async () => {
  const leaky = { ...createFakeAdapter({ kind: "codex" }), probe: async () => ({
    version: "/usr/local/bin/codex 1.0", available: true, tangence_mcp: true, binary: "/usr/local/bin/codex",
    providers: [{ instance_id: "openai", name: "OpenAI", home: "/opt/me/.codex", plan_mode: true, autonomy: ["auto", "root"],
      models: [{ id: "openai/gpt-5", name: "GPT-5", default: true, reasoning: ["low", "~/x"], default_reasoning: "low", path: "/x" },
        { id: "/opt/me/model.bin", name: "local" }] },
    { instance_id: "~/.config/thing", name: "x", models: [] }],
  }) };
  const [p] = await probeAdapters({ registry: createRegistry([leaky]), cfg: defaultConnector() });
  assert.deepEqual(p, { kind: "codex", version: null, available: true, tangence_mcp: true, providers: [{
    instance_id: "openai", name: "OpenAI", plan_mode: true, autonomy: ["auto"],
    models: [{ id: "openai/gpt-5", name: "GPT-5", default: true, reasoning: ["low"], default_reasoning: "low" }] }] });
  assert.deepEqual(cleanProviders("x"), []);
  assert.deepEqual(cleanProviders([{ instance_id: "C:\\x" }, { instance_id: "a", name: "../up", models: "no" }]),
    [{ instance_id: "a", name: "a", models: [], plan_mode: false, autonomy: [] }]);
});
