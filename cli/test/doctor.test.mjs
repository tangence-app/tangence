import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { runDoctor, upgradeProbe, nodeVersionOk, MCP_SETUP } from "../src/doctor.mjs";
import { createRegistry } from "../src/adapters/index.mjs";
import { createFakeAdapter } from "../src/adapters/fake.mjs";
import { saveCredentials, defaultConnector, saveConnector } from "../src/config.mjs";
import { repoAdd } from "../src/repos.mjs";
import { tempDir, ids, CANARIES } from "../testkit/index.mjs";
import { acquireLock } from "../src/lock.mjs";

function setup(t) {
  const { dir, cleanup } = tempDir("tangence-doctor-");
  t.after(cleanup);
  const home = path.join(dir, "home");
  saveConnector(home, { ...defaultConnector({ label: "Linux" }), adapters: { t3_code: false, claude_code: true, codex: true } });
  return { dir, home };
}

const okApi = (over = {}) => ({
  origin: "https://relay.example.com",
  me: async () => ({ machine_id: ids.machine(), label: "Linux", revoked: false, account_email: "m•••@e•••.com" }),
  health: async () => ({ ok: true }),
  ticket: async () => ({ ticket: "T", ws_url: "wss://relay.example.com/ws" }),
  ...over,
});

test("doctor: a healthy setup passes and lists every file with its mode; problems are named with their fix", async (t) => {
  const { dir, home } = setup(t);
  saveCredentials(home, { machine_id: ids.machine(), token: CANARIES.token, relay_url: "https://relay.example.com",
    label: "Linux", account_email: "m•••@e•••.com" });
  const repoDir = path.join(dir, "app");
  fs.mkdirSync(repoDir);
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["remote", "add", "origin", "git@github.com:acme/app.git"], { cwd: repoDir });
  const added = await repoAdd({ home, dir: repoDir });
  const goneDir = path.join(dir, "gone");
  fs.mkdirSync(goneDir);
  execFileSync("git", ["init", "-q"], { cwd: goneDir });
  const gone = await repoAdd({ home, dir: goneDir });
  fs.rmSync(goneDir, { recursive: true });
  const registry = createRegistry([createFakeAdapter({ kind: "claude_code", probe: { tangence_mcp: false, version: "2.1.0" } }),
    createFakeAdapter({ kind: "codex" })]);
  const lines = [];
  const probed = [];
  const code = await runDoctor({ home, api: okApi(), registry, out: (l) => lines.push(l), nodeVersion: "24.1.0",
    service: async () => ({ state: "not_installed" }), probe: async (url) => { probed.push(url); return { status: 101 }; } });
  const text = lines.join("\n");
  assert.equal(code, 0, text);
  assert.match(text, /ok {4}Node\.js 24\.1\.0/);
  assert.match(text, /ok {4}Paired as "Linux" to m•••@e•••\.com/);
  assert.match(text, /ok {4}Relay relay\.example\.com answers/);
  assert.match(text, /ok {4}WebSocket to the relay opens/);
  assert.deepEqual(probed, ["wss://relay.example.com/ws?ticket=T"]);
  // The checkout is stored by its real path: on macOS the temp dir under /var is a symlink to /private/var.
  assert.match(text, new RegExp(`ok {4}Checkout acme/app ${fs.realpathSync(repoDir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(text, new RegExp(`warn {2}\\(no origin\\) .*: the folder is gone\\.\\n.*tangence repo remove ${gone.slot_id}`));
  assert.match(text, /warn {2}claude_code 2\.1\.0: the Tangence MCP isn't set up for it\./);
  assert.ok(text.includes(`Add it: ${MCP_SETUP.claude_code}`));
  assert.match(text, /ok {4}codex 0\.0\.0-fake/);
  assert.match(text, /- {5}t3_code: not supported by this version yet\./);
  // Cleanup runs on every agent: none is named as unable to run one.
  assert.ok(!text.includes("can't run cleanup"), text);
  assert.match(text, /Service: not installed/);
  assert.match(text, /Files the CLI wrote \(\d+\)/);
  assert.ok(text.includes(`0600 file ${path.join(home, "credentials.json")}`));
  assert.ok(text.includes(`0700 dir  ${home}`));
  assert.ok(!text.includes(CANARIES.token), "never the token");
  assert.ok(added.slot_id);
});

test("doctor: not paired, revoked, old Node, and a 403 on the upgrade fail with the right words", async (t) => {
  const { home } = setup(t);
  const run = async (over) => {
    const lines = [];
    const code = await runDoctor({ home, registry: createRegistry([]), out: (l) => lines.push(l), nodeVersion: "24.0.0",
      service: async () => ({ state: "running" }), connectorLive: () => false, probe: async () => ({ status: 403 }), api: okApi(), ...over });
    return { code, text: lines.join("\n") };
  };
  let r = await run({ nodeVersion: "22.3.0", api: null });
  assert.equal(r.code, 1);
  assert.match(r.text, /FAIL {2}Node\.js 22\.3\.0 \(needs 22\.4 or later\)/);
  assert.match(r.text, /FAIL {2}Not paired\./);

  saveCredentials(home, { machine_id: ids.machine(), token: ids.token(), relay_url: "https://relay.example.com", label: "L" });
  r = await run({});
  assert.match(r.text, /FAIL {2}WebSocket blocked at the edge: Bot Fight Mode or a WAF rule \(HTTP 403\)\./);
  assert.match(r.text, /ok {4}Service: running/);

  r = await run({ api: okApi({ me: async () => { throw Object.assign(new Error("x"), { status: 401, code: "machine_revoked" }); } }) });
  assert.match(r.text, /FAIL {2}Tangence no longer accepts this machine's token\./);
  assert.match(r.text, /WebSocket not checked/);

  saveCredentials(home, { machine_id: ids.machine(), token: ids.token(), revoked: true });
  r = await run({});
  assert.match(r.text, /FAIL {2}This machine was removed from Tangence\./);
});

test("upgradeProbe reads the real handshake status: 101 accepted, 403 refused", async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("blocked");
  });
  server.on("upgrade", (req, socket) => {
    if (req.url.includes("ticket=good")) {
      socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    } else {
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  const { port } = server.address();
  assert.deepEqual(await upgradeProbe(`ws://127.0.0.1:${port}/ws?ticket=good`), { status: 101 });
  assert.deepEqual(await upgradeProbe(`ws://127.0.0.1:${port}/ws?ticket=bad`), { status: 403 });
  assert.deepEqual(await upgradeProbe("ws://127.0.0.1:1/ws"), { status: 0, code: "network" });
});

test("nodeVersionOk", () => {
  assert.equal(nodeVersionOk("22.4.0"), true);
  assert.equal(nodeVersionOk("22.3.9"), false);
  assert.equal(nodeVersionOk("24.0.0"), true);
  assert.equal(nodeVersionOk("18.20.0"), false);
});

test("doctor doesn't open a socket (which would supersede it) while a connector runs: service running, or its lock (#1)", async (t) => {
  for (const variant of ["service", "lock"]) {
    const { home } = setup(t);
    saveCredentials(home, { machine_id: ids.machine(), token: CANARIES.token, relay_url: "https://relay.example.com",
      label: "Linux", account_email: "m•••@e•••.com" });
    let lock = null;
    if (variant === "lock") lock = acquireLock(home); // this test process plays the running connector
    t.after(() => lock?.release());
    const lines = [];
    const probed = [];
    let tickets = 0;
    const code = await runDoctor({ home, api: okApi({ ticket: async () => { tickets += 1; return { ticket: "T", ws_url: "wss://relay.example.com/ws" }; } }),
      registry: createRegistry([]), out: (l) => lines.push(l), nodeVersion: "24.1.0",
      service: async () => ({ state: variant === "service" ? "running" : "not_installed" }),
      probe: async (url) => { probed.push(url); return { status: 101 }; } });
    const text = lines.join("\n");
    assert.equal(code, 0, text);
    assert.deepEqual(probed, [], variant);
    assert.equal(tickets, 0, "no ticket taken either");
    assert.match(text, /- {5}WebSocket not checked: a connector is running on this machine/);
  }
});

test("doctor strips control characters from what adapters and servers report (sec 05 #2)", async (t) => {
  const { home } = setup(t);
  saveConnector(home, { ...defaultConnector({ label: "Linux" }), adapters: { t3_code: true, claude_code: true, codex: true } });
  const ESC = "\u001b";
  const own = { ...createFakeAdapter({ kind: "t3_code" }),
    doctor: async () => [{ level: "fail", text: `t3_code ${ESC}]0;pwned\u0007x`, more: [`${ESC}[2Jfix it‮`] }] };
  const registry = createRegistry([own, createFakeAdapter({ kind: "codex", probe: { version: `1.0${ESC}[31m` } })]);
  const lines = [];
  await runDoctor({ home, api: null, registry, out: (l) => lines.push(l), nodeVersion: "24.1.0",
    service: async () => ({ state: "not_installed" }) });
  const text = lines.join("\n");
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f‮]/.test(text), JSON.stringify(text));
  assert.match(text, /t3_code \]0;pwnedx/);
  assert.match(text, /fix it/);
  assert.match(text, /ok {4}codex/, "a version that is not a version number is dropped before (manifest), never printed raw");
});

test("doctor: with any agent here, the git cleanup runs read is named when it can't serve them fully", async (t) => {
  const { home } = setup(t);
  saveCredentials(home, { machine_id: ids.machine(), token: CANARIES.token, relay_url: "https://relay.example.com",
    label: "Linux", account_email: "m•••@e•••.com" });
  const claude = { ...createFakeAdapter({ kind: "claude_code", probe: { tangence_mcp: true, version: "2.1.0" } }),
    readOnlyGit: true };
  const run = async (gitProbe, adapters = [claude]) => {
    const lines = [];
    await runDoctor({ home, api: okApi(), registry: createRegistry(adapters), out: (l) => lines.push(l),
      nodeVersion: "24.1.0", service: async () => ({ state: "not_installed" }), probe: async () => ({ status: 101 }),
      gitProbe });
    return lines.join("\n");
  };
  const old = await run(async () => ({ git: "/usr/bin/git", version: [2, 39], attrTree: false }));
  assert.match(old, /- {5}git 2\.39: cleanup runs here can't use range-diff \(it needs git 2\.46 or later/);
  assert.ok(!old.includes("can't run cleanup"));
  const none = await run(async () => ({ git: null, version: null, attrTree: false }));
  assert.match(none, /warn {2}git wasn't found on PATH: cleanup runs can't read the repo's history\./);
  const fine = await run(async () => ({ git: "/usr/bin/git", version: [2, 50], attrTree: true }));
  assert.ok(!/range-diff|git wasn't found/.test(fine), fine);
  // An agent without the `git` tool (Codex, T3 Code) reads git in its shell: git must be there, range-diff isn't
  // the tool's to refuse.
  const codex = createFakeAdapter({ kind: "codex", probe: { tangence_mcp: true } });
  assert.match(await run(async () => ({ git: null }), [codex]), /warn {2}git wasn't found on PATH/);
  assert.ok(!(await run(async () => ({ git: "/usr/bin/git", version: [2, 39], attrTree: false }), [codex]))
    .includes("range-diff"));
  // No agent available here: git isn't asked about.
  let asked = 0;
  const off = createFakeAdapter({ kind: "claude_code", probe: { available: false } });
  await run(async () => { asked += 1; return { git: null }; }, [off]);
  assert.equal(asked, 0);
});
