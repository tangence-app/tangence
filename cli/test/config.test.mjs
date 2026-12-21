import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  homeDir, paths, ensureDir, writeJsonAtomic, readJson, loadConnector, saveConnector, defaultConnector,
  saveCredentials, loadCredentials, markRevoked, deleteCredentials, setConfigValue, getConfigValue, capAutonomy,
  listFiles, normalizeConnector, osLabel, isSafeHttpUrl, updateConnector, storedMaxAutonomy,
} from "../src/config.mjs";
import { tempDir, ids } from "../testkit/index.mjs";

const mode = (p) => fs.statSync(p).mode & 0o777;
const posix = process.platform !== "win32";

test("homeDir: TANGENCE_HOME wins, else ~/.tangence", () => {
  assert.equal(homeDir({ TANGENCE_HOME: "/opt/th" }), "/opt/th");
  assert.equal(homeDir({ TANGENCE_HOME: "  " }, () => "/opt/u"), path.join("/opt/u", ".tangence"));
  assert.equal(homeDir({}, () => "/opt/u"), path.join("/opt/u", ".tangence"));
});

test("modes: the folder is 0700 and every file 0600, even under a loose umask", { skip: !posix }, (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const home = path.join(dir, "home");
  const old = process.umask(0o000);
  try {
    saveConnector(home, defaultConnector({ label: "Linux" }));
    saveCredentials(home, { machine_id: ids.machine(), token: ids.token(), relay_url: "https://relay.tangence.app" });
  } finally {
    process.umask(old);
  }
  assert.equal(mode(home), 0o700);
  assert.equal(mode(paths(home).connector), 0o600);
  assert.equal(mode(paths(home).credentials), 0o600);
  fs.chmodSync(home, 0o755);
  ensureDir(home);
  assert.equal(mode(home), 0o700, "ensureDir tightens an existing folder");
});

test("atomic write: a crash between the write and the rename leaves the old file whole", (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const file = path.join(dir, "connector.json");
  writeJsonAtomic(file, { v: 1, big: "x".repeat(10_000) });
  assert.throws(() => writeJsonAtomic(file, { v: 2 }, { hooks: { beforeRename: () => { throw new Error("crash"); } } }),
    /crash/);
  assert.deepEqual(readJson(file), { v: 1, big: "x".repeat(10_000) });
  assert.deepEqual(fs.readdirSync(dir), ["connector.json"], "no temp file left behind");
  writeJsonAtomic(file, { v: 3 });
  assert.deepEqual(readJson(file), { v: 3 });
});

test("atomic write: a temp file left by a killed process doesn't hide the real one", (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const file = path.join(dir, "credentials.json");
  writeJsonAtomic(file, { a: 1 });
  let tmpSeen;
  assert.throws(() => writeJsonAtomic(file, { a: 2 }, { hooks: { beforeRename: (tmp) => {
    tmpSeen = tmp;
    assert.deepEqual(JSON.parse(fs.readFileSync(tmp, "utf8")), { a: 2 }, "the temp file is complete before rename");
    throw new Error("killed");
  } } }));
  assert.equal(path.dirname(tmpSeen), dir, "the temp file is in the same folder (same filesystem for rename)");
  assert.deepEqual(readJson(file), { a: 1 });
});

test("readJson: null when missing, corrupt when not JSON", (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  assert.equal(readJson(path.join(dir, "nope.json")), null);
  fs.writeFileSync(path.join(dir, "bad.json"), "{");
  assert.throws(() => readJson(path.join(dir, "bad.json")), { code: "corrupt" });
});

test("connector.json: defaults, normalised fields", (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const cfg = loadConnector(dir);
  assert.deepEqual(cfg, {
    label: osLabel(), max_runs: 2, max_autonomy: "full",
    adapters: { t3_code: true, claude_code: true, codex: true }, t3: { url: null }, slots: {},
  });
  const n = normalizeConnector({ max_runs: 99, max_autonomy: "yolo", adapters: { codex: false, future: true },
    slots: { s_0123456789ab: { path: "/opt/a" }, bad: { path: "/opt/b" } } });
  assert.equal(n.max_runs, 2);
  assert.equal(n.max_autonomy, "auto", "an unknown level fails closed");
  assert.deepEqual(n.adapters, { t3_code: true, claude_code: true, codex: false, future: true });
  assert.deepEqual(Object.keys(n.slots), ["s_0123456789ab"]);
});

test("connector.json: a new config defaults to full; a stored level is kept; missing or unknown fails closed to auto",
  (t) => {
    const { dir, cleanup } = tempDir();
    t.after(cleanup);
    const file = paths(dir).connector;
    assert.equal(loadConnector(dir).max_autonomy, "full", "no file yet: a new pairing gets full");
    const old = { label: "Linux", max_runs: 2, max_autonomy: "auto", adapters: { codex: true }, t3: { url: null }, slots: {} };
    writeJsonAtomic(file, old);
    assert.equal(loadConnector(dir).max_autonomy, "auto", "a stored auto (the pre-2.10 default) stays auto");
    updateConnector(dir, (cfg) => ({ ...cfg, label: "Studio" }));
    assert.equal(readJson(file).max_autonomy, "auto", "and a save keeps it: an upgrade never raises the cap");
    for (const level of ["ask", "edits", "full"]) {
      writeJsonAtomic(file, { ...old, max_autonomy: level });
      assert.equal(loadConnector(dir).max_autonomy, level, `${level} is kept`);
    }
    const { max_autonomy: _m, ...noField } = old;
    writeJsonAtomic(file, noField);
    assert.equal(loadConnector(dir).max_autonomy, "auto", "an existing file without the field: auto");
    for (const bad of ["yolo", "FULL", 3, null, ["full"]]) {
      writeJsonAtomic(file, { ...old, max_autonomy: bad });
      assert.equal(loadConnector(dir).max_autonomy, "auto", `unknown ${JSON.stringify(bad)}: auto`);
    }
    writeJsonAtomic(file, []);
    assert.equal(loadConnector(dir).max_autonomy, "auto", "a file that isn't an object: auto");
    assert.equal(storedMaxAutonomy(null), "full");
    assert.equal(storedMaxAutonomy(undefined), "full");
    assert.equal(storedMaxAutonomy({}), "auto");
  });

test("credentials: save, mark revoked, delete", (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  assert.equal(loadCredentials(dir), null);
  assert.equal(markRevoked(dir), false);
  saveCredentials(dir, { machine_id: ids.machine(), token: ids.token(), relay_url: "https://relay.tangence.app" });
  assert.equal(markRevoked(dir, "invalid_token"), true);
  assert.equal(loadCredentials(dir).revoked, true);
  assert.equal(loadCredentials(dir).revoked_code, "invalid_token");
  assert.equal(deleteCredentials(dir), true);
  assert.equal(deleteCredentials(dir), false);
});

test("config set: each key, its bounds", () => {
  let cfg = defaultConnector({ label: "Linux" });
  cfg = setConfigValue(cfg, "label", "  Studio   iMac ");
  assert.equal(cfg.label, "Studio iMac");
  assert.throws(() => setConfigValue(cfg, "label", "x".repeat(61)), { code: "invalid_value" });
  assert.throws(() => setConfigValue(cfg, "label", ""), { code: "invalid_value" });
  cfg = setConfigValue(cfg, "max-runs", "8");
  assert.equal(cfg.max_runs, 8);
  for (const bad of ["0", "9", "2.5", "two", "-1"]) {
    assert.throws(() => setConfigValue(cfg, "max-runs", bad), { code: "invalid_value" }, bad);
  }
  cfg = setConfigValue(cfg, "max-autonomy", "full");
  assert.equal(getConfigValue(cfg, "max-autonomy"), "full");
  assert.throws(() => setConfigValue(cfg, "max-autonomy", "root"), { code: "invalid_value" });
  cfg = setConfigValue(cfg, "adapter.codex", "off");
  assert.equal(cfg.adapters.codex, false);
  assert.equal(getConfigValue(cfg, "adapter.codex"), "off");
  assert.throws(() => setConfigValue(cfg, "adapter.codex", "maybe"), { code: "invalid_value" });
  assert.throws(() => setConfigValue(cfg, "adapter.cursor", "on"), { code: "unknown_key" });
  cfg = setConfigValue(cfg, "t3.url", "http://127.0.0.1:3773/some/path");
  assert.equal(cfg.t3.url, "http://127.0.0.1:3773");
  assert.throws(() => setConfigValue(cfg, "t3.url", "http://example.com"), { code: "invalid_value" });
  cfg = setConfigValue(cfg, "t3.url", "auto");
  assert.equal(cfg.t3.url, null);
  assert.throws(() => getConfigValue(cfg, "nope"), { code: "unknown_key" });
});

test("updateConnector persists through normalisation", (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const out = updateConnector(dir, (c) => ({ ...c, max_runs: 3 }));
  assert.equal(out.max_runs, 3);
  assert.equal(loadConnector(dir).max_runs, 3);
});

test("isSafeHttpUrl: https anywhere, http on loopback only, no credentials", () => {
  assert.ok(isSafeHttpUrl("https://relay.tangence.app"));
  assert.ok(isSafeHttpUrl("http://127.0.0.1:8604"));
  assert.ok(isSafeHttpUrl("http://localhost:8604"));
  assert.ok(!isSafeHttpUrl("http://relay.example.com"));
  assert.ok(!isSafeHttpUrl("https://u:p@relay.example.com"));
  assert.ok(!isSafeHttpUrl("file:///opt/x"));
  assert.ok(!isSafeHttpUrl("not a url"));
});

test("capAutonomy: lowered to the cap, never raised", () => {
  assert.deepEqual(capAutonomy("full", "auto"), { level: "auto", lowered: true });
  assert.deepEqual(capAutonomy("edits", "auto"), { level: "edits", lowered: false });
  assert.deepEqual(capAutonomy("auto", "auto"), { level: "auto", lowered: false });
  assert.deepEqual(capAutonomy("full", "full"), { level: "full", lowered: false });
  // #8: an unknown or missing level never becomes a `full` cap, and isn't reported as lowered.
  assert.deepEqual(capAutonomy("weird", "edits"), { level: "edits", lowered: false, unknown: true });
  assert.deepEqual(capAutonomy("weird", "full"), { level: "auto", lowered: false, unknown: true });
  assert.deepEqual(capAutonomy(undefined, "full"), { level: "auto", lowered: false, unknown: true });
  assert.deepEqual(capAutonomy(undefined, "ask"), { level: "ask", lowered: false, unknown: true });
});

test("listFiles: every file with its mode", { skip: !posix }, (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const home = path.join(dir, "h");
  saveConnector(home, defaultConnector());
  const files = listFiles(home);
  assert.deepEqual(files.map((f) => [path.relative(home, f.path), f.mode]), [["", "0700"], ["connector.json", "0600"]]);
});
