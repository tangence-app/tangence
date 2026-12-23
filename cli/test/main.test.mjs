import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { main, VERSION, USAGE, defaultRegistry, isLoopbackUrl } from "../src/main.mjs";
import { acquireLock, lockPath } from "../src/lock.mjs";
import { isAlive } from "../src/spawn.mjs";
import { saveCredentials, loadCredentials, loadConnector, saveConnector, defaultConnector } from "../src/config.mjs";
import { repoAdd } from "../src/repos.mjs";
import { tempDir, ids, CANARIES, fakeFetch, fakeSocketClass, logSink, assertNoCanary } from "../testkit/index.mjs";
import { until, claimRun } from "../testkit/runner-harness.mjs";

const RELAY = "https://relay.example.com";
const LANE_RELAY = "http://127.0.0.1:8787"; // the fake adapter is honoured only on a loopback relay (#12)

/** A temp TANGENCE_HOME and deps that never reach the real terminal, network, service manager or home folder. */
function setup(t, { paired = false, routes = {}, isTTY = false, answers = {}, env: extraEnv = {} } = {}) {
  const { dir, cleanup } = tempDir("tangence-main-");
  t.after(cleanup);
  const home = path.join(dir, "home");
  if (paired) {
    saveCredentials(home, { machine_id: ids.machine(), token: CANARIES.token, relay_url: RELAY, label: CANARIES.label,
      account_email: "m•••@e•••.com" });
    saveConnector(home, defaultConnector({ label: CANARIES.label }));
  }
  const lines = [];
  const calls = [];
  const fetch = fakeFetch(routes);
  const d = {
    env: { TANGENCE_HOME: home, TANGENCE_RELAY_URL: RELAY, PATH: "/usr/bin:/bin", ...extraEnv }, fetch, isTTY,
    out: (l) => lines.push(l), stderr: { write: () => true }, homedir: path.join(dir, "owner"), platform: "linux",
    run: async (cmd, args) => { calls.push([cmd, ...args].join(" ")); return { code: 3, stdout: "inactive\n", stderr: "" }; },
    confirm: async () => answers.confirm ?? false, cwd: dir,
    WebSocket: fakeSocketClass(), signals: new EventEmitter(),
  };
  return { dir, home, lines, calls, fetch, d, text: () => lines.join("\n") };
}

function gitRepo(dir, origin) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  if (origin) execFileSync("git", ["remote", "add", "origin", origin], { cwd: dir });
  return fs.realpathSync(dir);
}

test("--version, --help, no command, unknown command", async (t) => {
  const s = setup(t);
  assert.equal(await main(["--version"], s.d), 0);
  assert.equal(s.lines.at(-1), VERSION);
  assert.equal(await main(["--help"], s.d), 0);
  assert.equal(s.lines.at(-1), USAGE);
  for (const cmd of ["connect [--service]", "pair", "unpair", "status", "doctor", "repo add [dir]", "repo scan <dir>",
    "config set <key> <value>", "service install|uninstall|status|logs", "t3 login [--pair-token <token>]", "t3 logout"]) {
    assert.ok(USAGE.includes(cmd), cmd);
  }
  assert.equal(await main([], s.d), 2);
  assert.equal(await main(["nope\u001b[31m"], s.d), 2);
  assert.ok(!s.lines.at(-1).includes("\u001b"), "terminal escapes are stripped");
  assert.equal(await main(["t3", "nope"], s.d), 2, "t3 takes login or logout");
  assert.equal(await main(["t3", "logout"], s.d), 0, "logging out with no session is a no-op");
  assert.match(s.lines.at(-1), /Not signed in to T3 Code/);
});

test("config get/set; max-autonomy is full by default and any level sets without a typed confirmation", async (t) => {
  const s = setup(t);
  assert.equal(await main(["config", "set", "max-runs", "3"], s.d), 0);
  assert.equal(loadConnector(s.home).max_runs, 3);
  assert.equal(await main(["config", "set", "max-runs", "99"], s.d), 2);
  assert.match(s.lines.at(-1), /max-runs: a whole number from 1 to 8/);
  assert.equal(await main(["config", "set", "nope", "1"], s.d), 2);
  assert.equal(await main(["config", "set", "label", "Studio", "Mac"], s.d), 0);
  assert.equal(loadConnector(s.home).label, "Studio Mac");
  assert.equal(loadConnector(s.home).max_autonomy, "full", "the default");

  assert.equal(await main(["config", "set", "max-autonomy", "auto"], s.d), 0, "no terminal needed");
  assert.equal(loadConnector(s.home).max_autonomy, "auto");
  s.lines.length = 0;
  assert.equal(await main(["config", "set", "max-autonomy", "full"], s.d), 0, "full: no terminal, no typed word");
  assert.equal(loadConnector(s.home).max_autonomy, "full");
  assert.deepEqual(s.lines, ["max-autonomy = full",
    "With full, agents on this machine may run any command and edit any file without asking.",
    "A running connector tells Tangence within 5 minutes."]);
  s.lines.length = 0;
  assert.equal(await main(["config", "set", "max-autonomy", "edits"], s.d), 0);
  assert.deepEqual(s.lines, ["max-autonomy = edits", "A running connector tells Tangence within 5 minutes."]);
  assert.equal(await main(["config", "set", "max-autonomy", "root"], s.d), 2);
  assert.equal(loadConnector(s.home).max_autonomy, "edits");

  s.lines.length = 0;
  assert.equal(await main(["config", "get"], s.d), 0);
  assert.deepEqual(s.lines, ["label = Studio Mac", "max-runs = 3", "max-autonomy = edits", "adapter.t3_code = on",
    "adapter.claude_code = on", "adapter.codex = on", "t3.url = "]);
  assert.equal(await main(["config", "get", "max-runs"], s.d), 0);
  assert.equal(s.lines.at(-1), "3");
  assert.equal(await main(["config"], s.d), 2);
});

test("repo add / list / remove, and scan refuses without a terminal", async (t) => {
  const s = setup(t);
  const app = gitRepo(path.join(s.dir, "app"), "git@github.com:acme/app.git");
  assert.equal(await main(["repo", "add", app], s.d), 0);
  assert.match(s.lines.find((l) => l.startsWith("Added")), /^Added acme\/app at .* \(s_[0-9a-f]+\)\.$/);
  const slot = Object.keys(loadConnector(s.home).slots)[0];
  s.d.cwd = app;
  assert.equal(await main(["repo", "add"], s.d), 0, "defaults to the folder you are in");
  assert.match(s.lines.find((l) => l.startsWith("Updated")), /acme\/app/);
  const bare = gitRepo(path.join(s.dir, "bare"));
  assert.equal(await main(["repo", "add", bare], s.d), 0);
  assert.ok(s.lines.some((l) => l.includes("It has no origin remote")));
  s.lines.length = 0;
  assert.equal(await main(["repo", "list"], s.d), 0);
  assert.equal(s.lines.length, 2);
  assert.ok(s.lines.some((l) => l === `${slot}  acme/app  ${app}`), s.lines.join("\n"));
  assert.equal(await main(["repo", "remove", slot], s.d), 0);
  assert.equal(await main(["repo", "remove", slot], s.d), 1);
  assert.equal(await main(["repo", "add", path.join(s.dir, "missing")], s.d), 1);
  assert.match(s.lines.at(-1), /doesn't exist/);
  assert.equal(await main(["repo", "scan", s.dir], s.d), 1);
  assert.equal(await main(["repo", "scan"], s.d), 2);
  assert.equal(await main(["repo"], s.d), 2);
});

test("status is local only; service subcommands go through the injected runner", async (t) => {
  const s = setup(t, { paired: true });
  assert.equal(await main(["status"], s.d), 0);
  assert.match(s.text(), /Paired as "CANARY Owner's MacBook" to m•••@e•••\.com/);
  assert.match(s.text(), /Checkouts: 0/);
  assert.match(s.text(), /Max runs: 2 · Max autonomy: full/);
  assert.match(s.text(), /Service: not installed/);
  assert.match(s.text(), /Runs not reported to the end yet: 0/);
  assert.equal(s.fetch.calls.length, 0, "no network");
  assert.equal(await main(["service", "status"], s.d), 1, "exit 0 only when running");
  assert.equal(await main(["service"], s.d), 2);
  s.d.platform = "win32";
  assert.equal(await main(["service", "install"], s.d), 1);
  assert.ok(s.calls.every((c) => !c.includes("enable")), "nothing installed");
});

test("pair refuses when already paired; unpair deletes the token, keeps it on a network error", async (t) => {
  const s = setup(t, { paired: true, routes: { "DELETE /machine/me": [new TypeError("fetch failed"), { status: 204 }] } });
  assert.equal(await main(["pair"], s.d), 1);
  assert.match(s.text(), /already paired/);
  assert.equal(await main(["unpair"], s.d), 1);
  assert.match(s.lines.at(-1), /Nothing was deleted/);
  assert.ok(loadCredentials(s.home));
  assert.equal(await main(["unpair"], s.d), 0);
  assert.equal(loadCredentials(s.home), null);
  assert.equal(s.fetch.calls.at(-1).headers.authorization, `Bearer ${CANARIES.token}`);
  assert.equal(await main(["unpair"], s.d), 0);
  assert.match(s.lines.at(-1), /isn't paired/);

  const r = setup(t, { paired: true, routes: { "DELETE /machine/me": { status: 401, body: { detail: { code: "machine_revoked" } } } } });
  assert.equal(await main(["unpair"], r.d), 0, "already removed on the server: delete anyway");
  assert.equal(loadCredentials(r.home), null);
});

test("connect without a pairing: a message, exit 0 under the service manager, 1 in a pipe; revoked: a message", async (t) => {
  const s = setup(t);
  assert.equal(await main(["connect", "--service"], s.d), 0);
  assert.match(s.lines.at(-1), /isn't paired yet/);
  assert.equal(await main(["connect"], s.d), 1);
  saveCredentials(s.home, { machine_id: ids.machine(), token: ids.token(), relay_url: RELAY, revoked: true });
  assert.equal(await main(["connect", "--service"], s.d), 0);
  assert.match(s.lines.at(-1), /removed from Tangence/);
  assert.equal(s.fetch.calls.length, 0);
});

/** An unpaired machine on a terminal: `connect` pairs, then connects. `answers`: the confirmations, in order. */
function firstConnect(t, answers) {
  const s = setup(t, { isTTY: true, env: { TANGENCE_FAKE_ADAPTER: "fake", TANGENCE_RELAY_URL: LANE_RELAY }, routes: {
    "POST /machine/pairings": { body: { pairing_id: "p1", poll_secret: "s1", user_code: "ABCD-EFGH", interval: 1,
      verify_url: null, expires_at: new Date(Date.now() + 600_000).toISOString() } },
    "POST /machine/pairings/poll": { body: { status: "approved", token: CANARIES.token, machine_id: ids.machine(),
      label: "Linux", account_email: "m•••@e•••.com" } },
    "PUT /machine/capabilities": { body: { accepted: true, changed: true, manifest_hash: "h" } },
    "PUT /machine/branches": { body: { accepted: true, changed: true } },
    "POST /machine/ticket": { body: { ticket: "tk", ws_url: "ws://127.0.0.1:8787/ws", expires_at: "2026-12-08T10:01:00Z" } },
    "POST /machine/runs/claim": { body: { runs: [] } },
  } });
  const asked = [];
  s.d.sleep = async () => {};
  s.d.open = () => false;
  s.d.confirm = async (q) => { asked.push(q); return answers.shift() ?? false; };
  const run = async () => {
    const exit = main(["connect"], s.d);
    await until(() => s.d.WebSocket.instances.length === 1, { what: "socket" });
    s.d.WebSocket.instances[0].open();
    await until(() => s.lines.some((l) => l.includes("Connected.")), { what: "connected" });
    s.d.signals.emit("SIGINT");
    return exit;
  };
  return { ...s, asked, run };
}

test("connect on a new machine: pairs, offers the checkout it runs in, says how to add others, then connects", async (t) => {
  const yes = firstConnect(t, [true, true]);
  const app = gitRepo(path.join(yes.dir, "app"), "git@github.com:acme/app.git");
  fs.mkdirSync(path.join(app, "src"));
  yes.d.cwd = path.join(app, "src");
  assert.equal(await yes.run(), 0);
  assert.equal(yes.asked[1], `Let agents work in ${app} (acme/app), the whole repository you are in? [y/N] `);
  assert.deepEqual(Object.values(loadConnector(yes.home).slots).map((s) => s.path), [app], "the top level");
  assert.match(yes.text(), /Added acme\/app at /);
  assert.match(yes.text(), /`tangence repo add` in each one, or `tangence repo scan <dir>`/);
  assert.match(yes.text(), /Checkouts: 1 ·/);

  const no = firstConnect(t, [true, false]);
  no.d.cwd = gitRepo(path.join(no.dir, "app"));
  assert.equal(await no.run(), 0, "a no goes on");
  assert.equal(no.asked.length, 2);
  assert.equal(no.asked[1], `Let agents work in ${no.d.cwd}, the folder you are in? [y/N] `);
  assert.deepEqual(loadConnector(no.home).slots, {});
  assert.equal(no.lines.filter((l) => l.includes("tangence repo add")).length, 1, "the hint, once");

  const outside = firstConnect(t, [true]);
  assert.equal(await outside.run(), 0);
  assert.equal(outside.asked.length, 1, "not a git checkout: only the pairing is confirmed");
  assert.match(outside.text(), /tangence repo scan <dir>/);
});

test("connect after a declined pairing, or with a checkout listed already: no offer", async (t) => {
  const declined = firstConnect(t, [false]);
  declined.d.cwd = gitRepo(path.join(declined.dir, "app"));
  assert.equal(await main(["connect"], declined.d), 1);
  assert.equal(declined.asked.length, 1);

  const known = firstConnect(t, [true]);
  known.d.cwd = gitRepo(path.join(known.dir, "app"));
  await repoAdd({ home: known.home, dir: known.d.cwd });
  assert.equal(await known.run(), 0);
  assert.equal(known.asked.length, 1);
  assert.ok(!known.text().includes("tangence repo add"));
});

test("defaultRegistry: the fake adapter only under TANGENCE_FAKE_ADAPTER and a loopback relay (#12)", async () => {
  const real = ["claude_code", "codex", "t3_code"];
  assert.deepEqual((await defaultRegistry({ env: {}, relayUrl: LANE_RELAY })).kinds(), real);
  const swapped = await defaultRegistry({ env: { TANGENCE_FAKE_ADAPTER: "codex" }, relayUrl: LANE_RELAY });
  assert.deepEqual(swapped.kinds(), real);
  assert.equal((await swapped.get("codex").probe()).version, "0.0.0-fake", "the fake replaces the real codex adapter");
  assert.deepEqual((await defaultRegistry({ env: { TANGENCE_FAKE_ADAPTER: "rm -rf" }, relayUrl: LANE_RELAY })).kinds(), real);
  for (const relayUrl of ["http://localhost:8787", "http://[::1]:8787", "ws://127.0.0.1/ws"]) {
    assert.deepEqual((await defaultRegistry({ env: { TANGENCE_FAKE_ADAPTER: "fake" }, relayUrl })).kinds(), [...real, "fake"], relayUrl);
  }
  const sink = logSink();
  const log = (await import("../src/log.mjs")).createLogger({ stream: sink.stream });
  for (const relayUrl of [RELAY, "https://127.0.0.1.example.com", null]) {
    const reg = await defaultRegistry({ env: { TANGENCE_FAKE_ADAPTER: "claude_code" }, relayUrl, log });
    assert.deepEqual(reg.kinds(), real, String(relayUrl));
    assert.equal((await reg.get("claude_code").probe()).available, false, "the real adapter (no claude on an empty PATH)");
  }
  assert.deepEqual(sink.events().map((e) => [e.event, e.code]), Array(3).fill(["fake_adapter_ignored", "relay_not_loopback"]));
  assert.equal(isLoopbackUrl("https://relay.tangence.app"), false);
});

/** The connect integration: manifest, socket, claim on connect, a fake agent run to the end, then a close. */
function connectSetup(t) {
  const runId = ids.run("7a");
  const posted = [];
  const s = setup(t, {
    paired: true, env: { TANGENCE_FAKE_ADAPTER: "fake", TANGENCE_RELAY_URL: LANE_RELAY },
    routes: {
      "PUT /machine/capabilities": { body: { accepted: true, changed: true, manifest_hash: "h" } },
      "PUT /machine/branches": { body: { accepted: true, changed: true } },
      "POST /machine/ticket": { body: { ticket: "tk", ws_url: "ws://127.0.0.1:8787/ws", expires_at: "2026-12-08T10:01:00Z" } },
      "POST /machine/runs/claim": { body: { runs: [] } },
      [`POST /machine/runs/${runId}/events`]: (req) => { posted.push(req.body); return { status: 200, body: { ok: true } }; },
    },
  });
  const sink = logSink();
  s.d.stderr = sink.stream;
  return { ...s, runId, posted, sink };
}

test("connect: manifest, socket, claim, a run to the end, then a 4003 close exits 0 and marks the token revoked", async (t) => {
  const s = connectSetup(t);
  const checkout = gitRepo(path.join(s.dir, "CANARY-checkout"), "git@github.com:acme/app.git");
  const { slot_id } = await repoAdd({ home: s.home, dir: checkout });
  // The claim answers with one run on the first call (a route list can't hold a body built after setup).
  const claim = claimRun("7a", { slot_id });
  let claims = 0;
  s.fetch.calls.length = 0;
  const routesFetch = s.d.fetch;
  s.d.fetch = async (url, init) => {
    if (new URL(url).pathname === "/machine/runs/claim" && claims++ === 0) {
      routesFetch.calls.push({ url: new URL(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ runs: [claim] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return routesFetch(url, init);
  };
  const exit = main(["connect"], s.d);
  await until(() => s.d.WebSocket.instances.length === 1, { what: "socket" });
  const sock = s.d.WebSocket.instances[0];
  assert.equal(sock.url, "ws://127.0.0.1:8787/ws?ticket=tk");
  sock.open();
  await until(() => s.posted.some((e) => e.type === "succeeded"), { what: "run end" });
  assert.deepEqual(s.posted.map((e) => e.type), ["starting", "running", "succeeded"]);
  assert.deepEqual(JSON.parse(sock.sent[0]), { type: "hello", v: 1, active_runs: 0, max_runs: 2 });
  await until(() => sock.sent.map((x) => JSON.parse(x)).some((f) => f.type === "load" && f.active_runs === 0)
    && sock.sent.map((x) => JSON.parse(x)).some((f) => f.type === "load" && f.active_runs === 1), { what: "load frames" });
  await until(() => s.sink.events().some((e) => e.event === "branches_sent"), { what: "branches" });
  sock.serverClose(4003, "machine_revoked");
  assert.equal(await exit, 0);
  assert.equal(loadCredentials(s.home).revoked, true);

  const text = s.text();
  assert.match(text, new RegExp(`^Tangence connector ${VERSION.replace(/\./g, "\\.")}$`, "m"));
  assert.match(text, /Machine "CANARY Owner's MacBook" on m•••@e•••\.com/);
  assert.match(text, /Checkouts: 1 · Agents: fake · Max runs: 2 · Max autonomy: full/);
  const put = s.fetch.calls.find((c) => c.url.pathname === "/machine/capabilities");
  assert.equal(put.body.max_autonomy, "full", "the manifest carries the machine's cap");
  const paths = s.fetch.calls.map((c) => c.url.pathname);
  assert.ok(paths.indexOf("/machine/branches") > paths.indexOf("/machine/capabilities"), "branches after the manifest");
  assert.equal(s.fetch.calls.find((c) => c.url.pathname === "/machine/branches").body.slot_id, slot_id);
  assert.equal(s.lines.filter((l) => l.includes("Connected. Waiting for work.")).length, 1);
  assert.match(s.lines.at(-1), /removed from Tangence/);
  assert.ok(!text.includes(CANARIES.token), "the token is never printed");
  assert.ok(!text.includes(CANARIES.note), "the note is never printed");

  const events = s.sink.events().map((e) => e.event);
  for (const e of ["connector_start", "manifest_sent", "relay_connected", "run_claimed", "run_finished", "connector_exit"]) {
    assert.ok(events.includes(e), e);
  }
  assertNoCanary(s.sink.lines);
  assert.ok(!s.sink.lines.some((l) => l.includes(checkout) || l.includes(s.home) || l.includes("ticket=")));
});

test("connect: SIGINT stops it with exit 0 and leaves the token alone", async (t) => {
  const s = connectSetup(t);
  const exit = main(["connect", "--service"], s.d);
  await until(() => s.d.WebSocket.instances.length === 1, { what: "socket" });
  s.d.WebSocket.instances[0].open();
  await until(() => s.lines.some((l) => l.includes("Connected.")), { what: "connected" });
  s.d.signals.emit("SIGINT");
  assert.equal(await exit, 0);
  assert.equal(loadCredentials(s.home).revoked ?? false, false);
  assert.match(s.lines.at(-1), /^Stopped\. Agents already running keep going/);
  assert.match(s.text(), /No checkouts yet/);
  assert.equal(s.d.signals.listenerCount("SIGINT"), 0, "handlers removed");
  assertNoCanary(s.sink.lines);
});

test("doctor through main: the stored token and relay, the injected probe, no real service manager", async (t) => {
  const s = setup(t, { paired: true, routes: {
    "GET /machine/me": { body: { machine_id: ids.machine(), label: "Linux", revoked: false, account_email: "m•••@e•••.com" } },
    "GET /health": { body: { ok: true } },
    "POST /machine/ticket": { body: { ticket: "tk", ws_url: "wss://relay.example.com/ws" } },
  } });
  const probed = [];
  s.d.upgradeProbe = async (url) => { probed.push(url); return { status: 101 }; };
  assert.equal(await main(["doctor"], s.d), 0, s.text());
  assert.match(s.lines[0], /^tangence doctor \(tangence /);
  assert.match(s.text(), /ok {4}WebSocket to the relay opens/);
  assert.deepEqual(probed, ["wss://relay.example.com/ws?ticket=tk"]);
  assert.ok(!s.text().includes(CANARIES.token));
});

// ---- 04.R ---------------------------------------------------------------------------------------------------------

test("connect --service prints ids and codes only: no label, no email, no home path on a config error (#11)", async (t) => {
  const s = connectSetup(t);
  const exit = main(["connect", "--service"], s.d);
  await until(() => s.d.WebSocket.instances.length === 1, { what: "socket" });
  s.d.WebSocket.instances[0].open();
  await until(() => s.lines.some((l) => l.includes("Connected.")), { what: "connected" });
  s.d.signals.emit("SIGINT");
  assert.equal(await exit, 0);
  const machineId = loadCredentials(s.home).machine_id;
  assert.ok(s.lines.includes(`  Machine ${machineId}`), s.text());
  assert.ok(!s.text().includes(CANARIES.label) && !s.text().includes("m•••@e•••.com"), s.text());

  fs.writeFileSync(path.join(s.home, "connector.json"), "{ not json");
  s.lines.length = 0;
  assert.equal(await main(["connect", "--service"], s.d), 1);
  assert.ok(!s.text().includes(s.home), s.text());
  assert.match(s.text(), /^tangence: config error \(corrupt\)\.$/m);
  assert.equal(fs.existsSync(lockPath(s.home)), false, "the lock is released on the way out");
});

test("a second connect refuses while one runs (its lock); a stale lock is taken over (#10)", async (t) => {
  const s = connectSetup(t);
  const held = acquireLock(s.home); // this test process plays the running connector
  assert.equal(await main(["connect"], s.d), 1);
  assert.match(s.text(), new RegExp(`Another Tangence connector is already running on this machine \\(pid ${process.pid}\\)`));
  assert.equal(await main(["connect", "--service"], s.d), 0, "exit 0 under the service manager: no restart loop");
  assert.equal(s.fetch.calls.length, 0, "refused before any request or recovery");
  held.release();
  assert.equal(fs.existsSync(lockPath(s.home)), false);

  // A lock left by a dead process is taken over.
  fs.writeFileSync(lockPath(s.home), JSON.stringify({ pid: 2 ** 22 + 12345, pid_started: "1" }), { mode: 0o600 });
  const exit = main(["connect"], s.d);
  await until(() => s.d.WebSocket.instances.length === 1, { what: "socket" });
  assert.equal(JSON.parse(fs.readFileSync(lockPath(s.home), "utf8")).pid, process.pid);
  s.d.signals.emit("SIGINT");
  assert.equal(await exit, 0);
  assert.equal(fs.existsSync(lockPath(s.home)), false);
});

test("a revoke (4003) cancels the agents the connector tracks before it exits, with a fixed code (#15)", { skip: process.platform === "win32" }, async (t) => {
  const s = connectSetup(t);
  const checkout = gitRepo(path.join(s.dir, "CANARY-checkout"), "git@github.com:acme/app.git");
  const { slot_id } = await repoAdd({ home: s.home, dir: checkout });
  const claim = claimRun("7a", { slot_id });
  const pids = [];
  const fake = (await import("../src/adapters/fake.mjs")).createFakeAdapter({ pollMs: 10, graceMs: 100,
    script: { lines: [{ line: { type: "status", status: "running" } }], linger_ms: 30_000 } });
  s.d.registry = (await import("../src/adapters/index.mjs")).createRegistry([{ ...fake,
    start: async (r, ctx) => { const st = await fake.start(r, ctx); pids.push(st.pid); return st; } }]);
  t.after(() => { for (const pid of pids) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } } });
  let claims = 0;
  const routesFetch = s.d.fetch;
  s.d.fetch = async (url, init) => {
    if (new URL(url).pathname === "/machine/runs/claim" && claims++ === 0) {
      return new Response(JSON.stringify({ runs: [claim] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return routesFetch(url, init);
  };
  const exit = main(["connect"], s.d);
  await until(() => s.d.WebSocket.instances.length === 1, { what: "socket" });
  const sock = s.d.WebSocket.instances[0];
  sock.open();
  await until(() => s.posted.some((e) => e.type === "running"), { what: "running" });
  assert.ok(isAlive(pids[0]));
  sock.serverClose(4003, "machine_revoked");
  assert.equal(await exit, 0);
  assert.ok(!isAlive(pids[0]), "the agent was stopped");
  assert.match(s.text(), /The agent it was running was stopped\./);
  assert.ok(s.sink.events().some((e) => e.event === "agents_cancelled" && e.code === "machine_revoked" && e.count === 1));
  assertNoCanary(s.sink.lines);
});
