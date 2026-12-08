// `tangence service install|uninstall|status|logs` (plan R15): the connector as a user service. Linux: a
// `systemd --user` unit; macOS: a LaunchAgent; Windows: foreground `tangence connect` only in v1. The unit and the
// plist are rendered as text from absolute paths; every system command (systemctl, loginctl, launchctl,
// journalctl) goes through the injected `run`, so tests never touch the real service manager.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureDir, paths as homePaths } from "./config.mjs";

export const UNIT_NAME = "tangence-connector.service";
export const PLIST_LABEL = "app.tangence.connector";
export const LOG_FILE = "connector.log";
/** `launchctl bootout` returns before the job is gone: `bootstrap` right after may fail (5/37), so it is retried. */
export const BOOTSTRAP_ATTEMPTS = 5;
export const BOOTSTRAP_RETRY_MS = 500;

/** True when a value would end a unit line or a plist string early (a newline, or any control character). */
export function hasControlChar(value) {
  return /[\u0000-\u001f\u007f]/.test(String(value ?? ""));
}

/** The installed `bin/tangence.mjs` (what the service runs). */
export function cliScriptPath() {
  return fileURLToPath(new URL("../bin/tangence.mjs", import.meta.url));
}

/** True when `p` is inside npx's cache: a service pointing there breaks at the next cache clean. */
export function isNpxPath(p) {
  return /[\\/]_npx[\\/]/.test(String(p));
}

/** A systemd value in double quotes. `exec` also escapes `$` (ExecStart expands variables; Environment doesn't). */
export function systemdQuote(value, { exec = false } = {}) {
  let s = String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  if (exec) s = s.replace(/\$/g, "$$$$");
  return `"${s}"`;
}

/** The systemd user unit. `home` is set only when TANGENCE_HOME was set at install time. */
export function renderUnit({ nodePath, scriptPath, pathEnv, home = null }) {
  const envLines = [`Environment=${systemdQuote(`PATH=${pathEnv}`)}`];
  if (home) envLines.push(`Environment=${systemdQuote(`TANGENCE_HOME=${home}`)}`);
  return [
    "# Installed by `tangence service install`. Remove with `tangence service uninstall`.",
    "[Unit]",
    "Description=Tangence connector",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${systemdQuote(nodePath, { exec: true })} ${systemdQuote(scriptPath, { exec: true })} connect --service`,
    ...envLines,
    "Restart=on-failure",
    "RestartSec=10",
    "# Agents outlive a connector restart: only the connector itself is stopped.",
    "KillMode=process",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function xmlEscape(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** The LaunchAgent plist. Output goes to `<logsDir>/connector.log`. */
export function renderPlist({ nodePath, scriptPath, pathEnv, logsDir, home = null }) {
  const str = (v) => `<string>${xmlEscape(v)}</string>`;
  const logFile = path.posix.join(logsDir, LOG_FILE);
  const envLines = [`    <key>PATH</key>`, `    ${str(pathEnv)}`];
  if (home) envLines.push(`    <key>TANGENCE_HOME</key>`, `    ${str(home)}`);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  ${str(PLIST_LABEL)}`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    ${str(nodePath)}`,
    `    ${str(scriptPath)}`,
    `    ${str("connect")}`,
    `    ${str("--service")}`,
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...envLines,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>AbandonProcessGroup</key>",
    "  <true/>",
    "  <key>ProcessType</key>",
    `  ${str("Standard")}`,
    "  <key>ThrottleInterval</key>",
    "  <integer>10</integer>",
    "  <key>StandardOutPath</key>",
    `  ${str(logFile)}`,
    "  <key>StandardErrorPath</key>",
    `  ${str(logFile)}`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

/** Runs a command without a shell: `{code, stdout, stderr}`; a missing binary is code 127. */
export function defaultRun(cmd, args, { timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      const code = !err ? 0 : err.code === "ENOENT" ? 127 : Number.isInteger(err.code) ? err.code : 1;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

/** Where the unit or plist goes. */
export function serviceFile({ platform = process.platform, homedir = os.homedir(), env = process.env } = {}) {
  if (platform === "linux") {
    const config = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(homedir, ".config");
    return path.join(config, "systemd", "user", UNIT_NAME);
  }
  if (platform === "darwin") return path.join(homedir, "Library", "LaunchAgents", `${PLIST_LABEL}.plist`);
  return null;
}

function context(o = {}) {
  const platform = o.platform ?? process.platform;
  const env = o.env ?? process.env;
  return {
    platform, env,
    homedir: o.homedir ?? os.homedir(),
    home: o.home,
    nodePath: o.nodePath ?? process.execPath,
    scriptPath: o.scriptPath ?? cliScriptPath(),
    realpath: o.realpath ?? ((p) => fs.realpathSync(p)),
    run: o.run ?? defaultRun,
    out: o.out ?? ((line) => process.stdout.write(line + "\n")),
    uid: o.uid ?? (typeof process.getuid === "function" ? process.getuid() : null),
    user: o.user ?? (() => { try { return os.userInfo().username; } catch { return env.USER ?? "$USER"; } })(),
    sleep: o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
  };
}

const WINDOWS_LINES = [
  "On Windows, the connector runs in a terminal in this version: `tangence connect`.",
  "Keep that terminal open while you want to send work to this computer.",
];

function foregroundCommand(c, real) {
  return `${c.nodePath} ${real} connect`;
}

/** `tangence service install`. Returns an exit code. */
export async function serviceInstall(opts) {
  const c = context(opts);
  if (c.platform === "win32") { WINDOWS_LINES.forEach((l) => c.out(l)); return 1; }
  if (c.platform !== "linux" && c.platform !== "darwin") {
    c.out("No service manager this CLI knows here. Run `tangence connect` in a terminal instead.");
    return 1;
  }
  let real;
  try { real = c.realpath(c.scriptPath); } catch { real = c.scriptPath; }
  if (isNpxPath(real) || isNpxPath(c.scriptPath)) {
    c.out("This copy of tangence runs from the npx cache, which npm may clear at any time, so it can't be a service.");
    c.out("Install it first, then install the service:");
    c.out("  npm i -g tangence");
    c.out("  tangence service install");
    return 1;
  }
  const nodeReal = (() => { try { return c.realpath(c.nodePath); } catch { return c.nodePath; } })();
  const pathEnv = c.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  const tangenceHome = c.env.TANGENCE_HOME && c.env.TANGENCE_HOME.trim() ? c.home : null;
  const file = serviceFile(c);
  // A newline in PATH or a path would end the `Environment=` line and add directives of its own: refuse.
  const rendered = { "the node path": nodeReal, "the tangence path": real, PATH: pathEnv, TANGENCE_HOME: tangenceHome,
    "the service file path": file, "the logs folder": c.platform === "darwin" ? homePaths(c.home).logs : null };
  const bad = Object.entries(rendered).filter(([, v]) => v != null && hasControlChar(v)).map(([k]) => k);
  if (bad.length) {
    c.out(`Can't write the service file: ${bad.join(", ")} contains a control character (a line break, for example).`);
    c.out("Nothing was installed. Fix that value, or run `tangence connect` in a terminal instead.");
    return 1;
  }

  if (c.platform === "linux") {
    const probe = await c.run("systemctl", ["--user", "show-environment"]);
    if (probe.code !== 0) {
      c.out("systemd --user isn't available here (WSL or a container, for example), so there is no service to install.");
      c.out("Run the connector in the foreground instead:");
      c.out(`  ${foregroundCommand({ nodePath: nodeReal }, real)}`);
      return 1;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, renderUnit({ nodePath: nodeReal, scriptPath: real, pathEnv, home: tangenceHome }), { mode: 0o644 });
    for (const args of [["--user", "daemon-reload"], ["--user", "enable", "--now", UNIT_NAME]]) {
      const r = await c.run("systemctl", args);
      if (r.code !== 0) {
        c.out(`systemctl ${args.join(" ")} failed (exit ${r.code}). The unit is at ${file}.`);
        return 1;
      }
    }
    c.out(`Installed and started the Tangence connector as a user service (${UNIT_NAME}).`);
    c.out("It starts again at every login and after a crash. Logs: `tangence service logs`.");
    const linger = await c.run("loginctl", ["enable-linger", c.user]);
    if (linger.code !== 0) {
      c.out("To keep it running while you are logged out (a server, a VPS), run once:");
      c.out(`  sudo loginctl enable-linger ${c.user}`);
    }
    return 0;
  }

  // macOS
  if (c.uid === null) { c.out("Couldn't read your user id; run `tangence connect` in a terminal instead."); return 1; }
  const logsDir = homePaths(c.home).logs;
  ensureDir(c.home);
  ensureDir(logsDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, renderPlist({ nodePath: nodeReal, scriptPath: real, pathEnv, logsDir, home: tangenceHome }), { mode: 0o644 });
  await c.run("launchctl", ["bootout", `gui/${c.uid}/${PLIST_LABEL}`]); // a previous install; fails when there is none
  let r;
  for (let i = 0; i < BOOTSTRAP_ATTEMPTS; i++) {
    if (i) await c.sleep(BOOTSTRAP_RETRY_MS);
    r = await c.run("launchctl", ["bootstrap", `gui/${c.uid}`, file]);
    if (r.code === 0) break;
  }
  if (r.code !== 0) {
    c.out(`launchctl bootstrap failed (exit ${r.code}). The LaunchAgent is at ${file}.`);
    return 1;
  }
  c.out(`Installed and started the Tangence connector as a LaunchAgent (${PLIST_LABEL}).`);
  c.out("It starts again at every login and after a crash. Logs: `tangence service logs`.");
  return 0;
}

/** `tangence service uninstall`. Running agents are left to finish. */
export async function serviceUninstall(opts) {
  const c = context(opts);
  if (c.platform === "win32") { WINDOWS_LINES.forEach((l) => c.out(l)); return 1; }
  const file = serviceFile(c);
  if (!file) { c.out("No service to remove here."); return 1; }
  const existed = fs.existsSync(file);
  if (c.platform === "linux") {
    await c.run("systemctl", ["--user", "disable", "--now", UNIT_NAME]);
    if (existed) fs.rmSync(file, { force: true });
    await c.run("systemctl", ["--user", "daemon-reload"]);
  } else {
    if (c.uid !== null) await c.run("launchctl", ["bootout", `gui/${c.uid}/${PLIST_LABEL}`]);
    if (existed) fs.rmSync(file, { force: true });
  }
  c.out(existed ? "Removed the Tangence connector service. Agents already running finish on their own."
    : "The Tangence connector service wasn't installed.");
  return 0;
}

/**
 * The service state: `{supported, installed, state, file}`; state is `running`, `stopped`, `failed`,
 * `not_installed`, `unsupported` or `unknown`.
 */
export async function serviceStatus(opts) {
  const c = context(opts);
  const file = serviceFile(c);
  if (!file) return { supported: false, installed: false, state: "unsupported", file: null };
  const installed = fs.existsSync(file);
  if (!installed) return { supported: true, installed, state: "not_installed", file };
  if (c.platform === "linux") {
    const r = await c.run("systemctl", ["--user", "is-active", UNIT_NAME]);
    const word = r.stdout.trim();
    const state = word === "active" || word === "activating" || word === "reloading" ? "running"
      : word === "failed" ? "failed" : word === "inactive" ? "stopped" : "unknown";
    return { supported: true, installed, state, file };
  }
  if (c.uid === null) return { supported: true, installed, state: "unknown", file };
  const r = await c.run("launchctl", ["print", `gui/${c.uid}/${PLIST_LABEL}`]);
  if (r.code !== 0) return { supported: true, installed, state: "stopped", file };
  const m = /^\s*state = (\w+)/m.exec(r.stdout);
  return { supported: true, installed, state: m && m[1] === "running" ? "running" : "stopped", file };
}

const STATE_WORDS = {
  running: "running", stopped: "installed, not running", failed: "installed, failed (see `tangence service logs`)",
  not_installed: "not installed (`tangence service install`)", unsupported: "not available on this system",
  unknown: "installed, state unknown",
};
export const describeState = (state) => STATE_WORDS[state] ?? state;

/** `tangence service status`: prints the state; exit 0 when running. */
export async function serviceStatusCommand(opts) {
  const c = context(opts);
  if (c.platform === "win32") { WINDOWS_LINES.forEach((l) => c.out(l)); return 1; }
  const s = await serviceStatus(opts);
  c.out(`Service: ${describeState(s.state)}`);
  if (s.file && s.installed) c.out(`File: ${s.file}`);
  return s.state === "running" ? 0 : 1;
}

/** `tangence service logs`: the last lines of the connector's log. */
export async function serviceLogs({ lines = 200, ...opts } = {}) {
  const c = context(opts);
  if (c.platform === "linux") {
    const r = await c.run("journalctl", ["--user", "-u", UNIT_NAME, "-n", String(lines), "--no-pager", "-o", "cat"]);
    if (r.code !== 0) { c.out("No logs from journalctl (is the service installed?)."); return 1; }
    for (const l of r.stdout.replace(/\n$/, "").split("\n")) c.out(l);
    return 0;
  }
  if (c.platform === "darwin") {
    const file = path.join(homePaths(c.home).logs, LOG_FILE);
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch { c.out("No log file yet (is the service installed?)."); return 1; }
    for (const l of text.replace(/\n$/, "").split("\n").slice(-lines)) c.out(l);
    return 0;
  }
  WINDOWS_LINES.forEach((l) => c.out(l));
  return 1;
}
