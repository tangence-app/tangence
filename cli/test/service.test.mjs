import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  renderUnit, renderPlist, isNpxPath, systemdQuote, serviceInstall, serviceUninstall, serviceStatus, serviceLogs,
  serviceFile, UNIT_NAME, PLIST_LABEL, cliScriptPath,
} from "../src/service.mjs";
import { tempDir } from "../testkit/index.mjs";

const GOLDEN = path.join(path.dirname(fileURLToPath(import.meta.url)), "golden");
// Fixture paths live under /opt: a home path in a tracked file fails check-forbidden.sh.
const FIX = {
  nodePath: "/opt/node/bin/node",
  scriptPath: "/opt/npm-global/lib/node_modules/tangence/bin/tangence.mjs",
  pathEnv: "/opt/node/bin:/usr/local/bin:/usr/bin:/bin",
  logsDir: "/opt/owner/.tangence/logs",
};

function golden(name, actual) {
  const file = path.join(GOLDEN, name);
  if (process.env.UPDATE_GOLDENS === "1") fs.writeFileSync(file, actual);
  assert.equal(actual, fs.readFileSync(file, "utf8"), `${name} differs from its golden (UPDATE_GOLDENS=1 rewrites)`);
}

test("the systemd unit for fixed paths matches its golden", () => {
  const unit = renderUnit(FIX);
  golden("service-unit.txt", unit);
  for (const line of ["Restart=on-failure", "RestartSec=10", "KillMode=process", "WantedBy=default.target"]) {
    assert.ok(unit.split("\n").includes(line), line);
  }
  assert.match(unit, /^ExecStart="\/opt\/node\/bin\/node" "\/opt\/npm-global\/.*\/tangence\.mjs" connect --service$/m);
  assert.ok(!unit.includes("TANGENCE_HOME"), "only when it was set");
  assert.match(renderUnit({ ...FIX, home: "/opt/lane home" }), /^Environment="TANGENCE_HOME=\/opt\/lane home"$/m);
});

test("the LaunchAgent plist for fixed paths matches its golden", () => {
  const plist = renderPlist(FIX);
  golden("service-plist.txt", plist);
  assert.match(plist, /<key>AbandonProcessGroup<\/key>\n  <true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key>\n  <dict>\n    <key>SuccessfulExit<\/key>\n    <false\/>/);
  assert.match(plist, /<key>ProcessType<\/key>\n  <string>Standard<\/string>/);
  assert.match(renderPlist({ ...FIX, pathEnv: "/opt/a&b<c>" }), /<string>\/opt\/a&amp;b&lt;c&gt;<\/string>/);
});

test("systemd quoting: spaces, quotes, % and $ can't break out", () => {
  assert.equal(systemdQuote('/opt/a b"c%d$e\\f'), '"/opt/a b\\"c%%d$e\\\\f"');
  assert.equal(systemdQuote("/opt/$HOME", { exec: true }), '"/opt/$$HOME"');
});

test("npx cache paths are recognised", () => {
  assert.equal(isNpxPath("/opt/cache/.npm/_npx/0a1b/node_modules/tangence/bin/tangence.mjs"), true);
  assert.equal(isNpxPath("C:\\cache\\npm-cache\\_npx\\0a1b\\node_modules\\tangence\\bin\\tangence.mjs"), true);
  assert.equal(isNpxPath(FIX.scriptPath), false);
  assert.ok(cliScriptPath().endsWith(path.join("bin", "tangence.mjs")));
});

function setup(t, results = {}) {
  const { dir, cleanup } = tempDir("tangence-service-");
  t.after(cleanup);
  const calls = [];
  const lines = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    const key = [cmd, ...args].join(" ");
    const hit = Object.entries(results).find(([k]) => key.startsWith(k));
    return hit ? { stdout: "", stderr: "", ...hit[1] } : { code: 0, stdout: "", stderr: "" };
  };
  const base = { homedir: path.join(dir, "owner"), home: path.join(dir, "owner", ".tangence"), env: { PATH: FIX.pathEnv },
    nodePath: FIX.nodePath, scriptPath: FIX.scriptPath, realpath: (p) => p, run, out: (l) => lines.push(l), uid: 501,
    user: "owner" };
  return { dir, calls, lines, base };
}

test("install refuses from the npx cache and says to npm i -g first; nothing is run or written", async (t) => {
  const s = setup(t);
  const code = await serviceInstall({ ...s.base, platform: "linux", scriptPath: "/opt/cache/_npx/ab/node_modules/tangence/bin/tangence.mjs" });
  assert.equal(code, 1);
  assert.ok(s.lines.some((l) => l.includes("npm i -g tangence")));
  assert.deepEqual(s.calls, []);
  assert.equal(fs.existsSync(path.join(s.dir, "owner")), false);
  // A global path that is a symlink into the npx cache is refused too.
  const s2 = setup(t);
  assert.equal(await serviceInstall({ ...s2.base, platform: "darwin", realpath: () => "/opt/x/_npx/1/tangence.mjs" }), 1);
});

test("linux install: unit written, daemon-reload, enable --now, linger; the sudo hint when linger is refused", async (t) => {
  const s = setup(t, { "loginctl enable-linger": { code: 1 } });
  const code = await serviceInstall({ ...s.base, platform: "linux" });
  assert.equal(code, 0);
  const file = serviceFile({ platform: "linux", homedir: s.base.homedir, env: {} });
  assert.equal(file, path.join(s.base.homedir, ".config", "systemd", "user", UNIT_NAME));
  assert.equal(fs.readFileSync(file, "utf8"), renderUnit(FIX));
  assert.deepEqual(s.calls, ["systemctl --user show-environment", "systemctl --user daemon-reload",
    `systemctl --user enable --now ${UNIT_NAME}`, "loginctl enable-linger owner"]);
  assert.ok(s.lines.includes("  sudo loginctl enable-linger owner"));
});

test("linux without systemd --user (WSL, containers): the foreground command, nothing written", async (t) => {
  const s = setup(t, { "systemctl --user show-environment": { code: 1 } });
  assert.equal(await serviceInstall({ ...s.base, platform: "linux" }), 1);
  assert.ok(s.lines.includes(`  ${FIX.nodePath} ${FIX.scriptPath} connect`));
  assert.deepEqual(s.calls, ["systemctl --user show-environment"]);
  assert.equal(fs.existsSync(path.join(s.base.homedir, ".config")), false);
});

test("macOS install: plist written, logs under the Tangence folder, bootstrap gui/<uid>; uninstall boots it out", async (t) => {
  const s = setup(t);
  assert.equal(await serviceInstall({ ...s.base, platform: "darwin" }), 0);
  const file = path.join(s.base.homedir, "Library", "LaunchAgents", `${PLIST_LABEL}.plist`);
  assert.equal(fs.readFileSync(file, "utf8"), renderPlist({ ...FIX, logsDir: path.join(s.base.home, "logs") }));
  assert.equal(fs.statSync(path.join(s.base.home, "logs")).mode & 0o777, 0o700);
  assert.deepEqual(s.calls, [`launchctl bootout gui/501/${PLIST_LABEL}`, `launchctl bootstrap gui/501 ${file}`]);
  s.calls.length = 0;
  assert.equal(await serviceUninstall({ ...s.base, platform: "darwin" }), 0);
  assert.deepEqual(s.calls, [`launchctl bootout gui/501/${PLIST_LABEL}`]);
  assert.equal(fs.existsSync(file), false);
});

test("status reads the service manager; logs come from journalctl or the log file", async (t) => {
  const s = setup(t, { "systemctl --user is-active": { code: 0, stdout: "active\n" },
    journalctl: { code: 0, stdout: '{"event":"relay_connected"}\n' } });
  assert.equal((await serviceStatus({ ...s.base, platform: "linux" })).state, "not_installed");
  await serviceInstall({ ...s.base, platform: "linux" });
  assert.equal((await serviceStatus({ ...s.base, platform: "linux" })).state, "running");
  assert.equal(await serviceLogs({ ...s.base, platform: "linux" }), 0);
  assert.ok(s.lines.includes('{"event":"relay_connected"}'));
  assert.ok(s.calls.includes(`journalctl --user -u ${UNIT_NAME} -n 200 --no-pager -o cat`));
  assert.equal((await serviceStatus({ ...s.base, platform: "win32" })).state, "unsupported");

  const m = setup(t, { "launchctl print": { code: 0, stdout: "\tstate = running\n" } });
  await serviceInstall({ ...m.base, platform: "darwin" });
  assert.equal((await serviceStatus({ ...m.base, platform: "darwin" })).state, "running");
  fs.writeFileSync(path.join(m.base.home, "logs", "connector.log"), "a\nb\n");
  assert.equal(await serviceLogs({ ...m.base, platform: "darwin", lines: 1 }), 0);
  assert.equal(m.lines.at(-1), "b");
});

test("Windows: foreground `tangence connect` is the v1 way", async (t) => {
  const s = setup(t);
  assert.equal(await serviceInstall({ ...s.base, platform: "win32" }), 1);
  assert.ok(s.lines[0].includes("`tangence connect`"));
  assert.deepEqual(s.calls, []);
});

test("install refuses when PATH or a path holds a newline or another control character; nothing run or written (#13)", async (t) => {
  for (const [platform, over] of [["linux", { env: { PATH: "/usr/bin\nExecStartPre=/opt/evil" } }],
    ["linux", { env: { PATH: FIX.pathEnv, TANGENCE_HOME: "/opt/x\ny" }, home: "/opt/x\ny" }],
    ["darwin", { nodePath: "/opt/node\u0007/bin/node" }]]) {
    const s = setup(t);
    assert.equal(await serviceInstall({ ...s.base, platform, ...over }), 1, JSON.stringify(over));
    assert.match(s.lines.join("\n"), /contains a control character/);
    assert.deepEqual(s.calls, []);
    assert.equal(fs.existsSync(path.join(s.base.homedir, ".config")), false);
    assert.equal(fs.existsSync(path.join(s.base.homedir, "Library")), false);
  }
});

test("macOS install retries bootstrap briefly after bootout (#16)", async (t) => {
  const s = setup(t);
  let bootstraps = 0;
  const sleeps = [];
  const run = async (cmd, args) => {
    s.calls.push([cmd, ...args].join(" "));
    if (args[0] === "bootstrap") return { code: ++bootstraps < 3 ? 5 : 0, stdout: "", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  assert.equal(await serviceInstall({ ...s.base, platform: "darwin", run, sleep: async (ms) => { sleeps.push(ms); } }), 0);
  assert.equal(bootstraps, 3);
  assert.deepEqual(sleeps, [500, 500]);

  // It gives up after a bounded number of tries.
  const s2 = setup(t);
  const run2 = async (cmd, args) => { s2.calls.push(args[0]); return { code: args[0] === "bootstrap" ? 37 : 0, stdout: "", stderr: "" }; };
  assert.equal(await serviceInstall({ ...s2.base, platform: "darwin", run: run2, sleep: async () => {} }), 1);
  assert.equal(s2.calls.filter((c) => c === "bootstrap").length, 5);
  assert.match(s2.lines.at(-1), /launchctl bootstrap failed \(exit 37\)/);
});
