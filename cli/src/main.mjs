// The `tangence` command line (brief step 7). `main(argv, deps)` returns the exit code; every outside effect
// (streams, fetch, WebSocket, the service manager, signals) comes in through `deps` so tests drive it whole.
// Exit codes: 0 done, 1 failed, 2 usage.
import fs from "node:fs";
import { EventEmitter } from "node:events";
import {
  homeDir, paths, ensureDir, loadCredentials, deleteCredentials, markRevoked, loadConnector, updateConnector,
  getConfigValue, setConfigValue, CONFIG_KEYS, ADAPTER_KINDS, ConfigError,
} from "./config.mjs";
import { createApi, resolveRelayUrl, ApiError } from "./api.mjs";
import { pair, PairError, terminalConfirm, terminalSafe } from "./pair.mjs";
import { repoAdd, repoScan, repoRemove, repoOffer, listCheckouts, RepoError } from "./repos.mjs";
import { createManifestSync } from "./manifest.mjs";
import { createBranchSync } from "./branch-sync.mjs";
import { createRelay, EXIT_MESSAGES } from "./relay.mjs";
import { createRunner } from "./runner.mjs";
import { createRunsStore } from "./runs-store.mjs";
import { createRegistry } from "./adapters/index.mjs";
import { createFakeAdapter } from "./adapters/fake.mjs";
import { createLogger, silentLogger } from "./log.mjs";
import { acquireLock, LockError } from "./lock.mjs";
import { runDoctor } from "./doctor.mjs";
import {
  serviceInstall, serviceUninstall, serviceStatus, serviceStatusCommand, serviceLogs, describeState, defaultRun,
} from "./service.mjs";

export const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/**
 * Adapter modules loaded by `connect` and `doctor`: [kind, module path, factory name]; each factory takes
 * `{log, home, env}` and starts nothing until it is probed (t3_code: nothing at all until `tangence t3 login`).
 */
export const ADAPTER_MODULES = Object.freeze([
  ["claude_code", "./adapters/claude.mjs", "createClaudeAdapter"],
  ["codex", "./adapters/codex.mjs", "createCodexAdapter"],
  ["t3_code", "./adapters/t3code.mjs", "createT3Adapter"],
]);

export const USAGE = `tangence ${VERSION}: connect this computer to Tangence and run the work you send from the app or your phone.

Usage: tangence <command>

  connect [--service]             pair on first run, then wait for work (Ctrl+C stops; running agents keep going)
  pair                            pair this machine with your Tangence account
  unpair                          remove this machine from Tangence and delete its token
  status                          what this machine is set up to do
  doctor                          check the setup end to end, and list the files tangence wrote
  repo add [dir]                  allow a checkout (default: the folder you are in)
  repo scan <dir>                 offer each git repository one level below <dir>
  repo list                       the checkouts agents may work in
  repo remove <slot-id|dir>       stop allowing a checkout
  config get [key]                show the settings, or one
  config set <key> <value>        change one: ${CONFIG_KEYS.join(", ")}
  service install|uninstall|status|logs
                                  run the connector as a user service (Linux, macOS)
  t3 login [--pair-token <token>] sign in to T3 Code on this machine (a 30-day session tangence renews)
  t3 logout                       revoke that session and delete its token
  --version, --help

Files: ~/.tangence (TANGENCE_HOME moves it). Docs: https://tangence.app`;

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** True when `url` points at this machine (a local lane's relay). */
export function isLoopbackUrl(url) {
  try { return LOOPBACK.has(new URL(url).hostname); } catch { return false; }
}

/**
 * The adapters this build runs: ADAPTER_MODULES, and the fake one under `TANGENCE_FAKE_ADAPTER=<kind>`, honoured
 * only when the relay is on loopback (a local lane): against a real relay it would quietly replace a real agent with
 * a fake that advertises `full` autonomy and made-up models.
 */
export async function defaultRegistry({ env = process.env, log = silentLogger, home, relayUrl = null } = {}) {
  const list = [];
  for (const [kind, mod, factory] of ADAPTER_MODULES) {
    const m = await import(mod);
    list.push(m[factory]({ log, home, env }));
    if (list.at(-1).kind !== kind) throw new Error(`adapter module for ${kind} built ${list.at(-1).kind}`);
  }
  const fakeKind = env.TANGENCE_FAKE_ADAPTER;
  if (fakeKind && !isLoopbackUrl(relayUrl)) {
    log.event("fake_adapter_ignored", { code: "relay_not_loopback" });
  } else if (typeof fakeKind === "string" && (fakeKind === "fake" || ADAPTER_KINDS.includes(fakeKind))) {
    const i = list.findIndex((a) => a.kind === fakeKind);
    const fake = createFakeAdapter({ kind: fakeKind, log });
    if (i >= 0) list[i] = fake; else list.push(fake);
  }
  return createRegistry(list);
}

function deps(given) {
  const d = {
    env: process.env, stdout: process.stdout, stderr: process.stderr, fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket, platform: process.platform, cwd: process.cwd(), signals: process,
    run: defaultRun, ...given,
  };
  // Touch process.stdin only when no test gave the answers (it opens a stream).
  if (!("isTTY" in given)) d.isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!d.stdin && !given.confirm) d.stdin = process.stdin;
  d.out = given.out ?? ((line) => d.stdout.write(`${line}\n`));
  d.confirm = given.confirm ?? ((q) => terminalConfirm(q, { input: d.stdin, output: d.stdout, signals: d.signals }));
  return d;
}

const userAgent = `tangence-cli/${VERSION}`;

function readCreds(home) {
  try { return loadCredentials(home); } catch { return null; }
}

// ---- commands --------------------------------------------------------------------------------------------------

async function cmdPair(d, { fromConnect = false } = {}) {
  const home = homeDir(d.env);
  const creds = readCreds(home);
  if (creds && !creds.revoked) {
    d.out(`This machine is already paired ("${terminalSafe(creds.label, 60)}", ${terminalSafe(creds.account_email, 120)}).`);
    d.out("Run `tangence unpair` first to pair it with another account.");
    return 1;
  }
  const api = createApi({ relayUrl: resolveRelayUrl({ env: d.env }), fetch: d.fetch, userAgent });
  try {
    const res = await pair({ api, home, io: { out: d.out, isTTY: d.isTTY, confirm: d.confirm }, cliVersion: VERSION,
      platform: d.platform, env: d.env, ...(d.sleep ? { sleep: d.sleep } : {}), ...(d.open ? { open: d.open } : {}) });
    d.out("");
    d.out(`  Paired. This machine is "${res.label}" on Tangence.`);
    if (!fromConnect) {
      d.out("  Next: `tangence repo add` in each checkout agents may work in, then `tangence connect`");
      d.out("  (or `tangence service install` to keep it running).");
    }
    return 0;
  } catch (err) {
    if (err instanceof PairError) d.out(`  ${err.message}`);
    else if (err instanceof ApiError) d.out(`  Couldn't pair: Tangence answered ${err.code}.`);
    else throw err;
    return 1;
  }
}

async function cmdUnpair(d) {
  const home = homeDir(d.env);
  const creds = readCreds(home);
  if (!creds) {
    d.out("This machine isn't paired.");
    return 0;
  }
  if (!creds.revoked) {
    try {
      const api = createApi({ relayUrl: resolveRelayUrl({ env: d.env, stored: creds.relay_url }), token: creds.token,
        fetch: d.fetch, userAgent });
      await api.unpair();
    } catch (err) {
      if (!(err instanceof ApiError) || (err.status !== 401 && err.status !== 404)) {
        d.out(`Couldn't reach Tangence to remove this machine (${err?.code ?? "error"}). Nothing was deleted; try again.`);
        return 1;
      }
    }
  }
  deleteCredentials(home);
  d.out("Unpaired: this machine was removed from Tangence and its token deleted.");
  d.out("Your checkouts and settings stay in connector.json for the next pairing.");
  return 0;
}

async function cmdStatus(d) {
  const home = homeDir(d.env);
  const creds = readCreds(home);
  const cfg = loadConnector(home);
  if (!creds) d.out("Not paired. Run `tangence pair`.");
  else if (creds.revoked) d.out("Removed from Tangence. Run `tangence pair` to pair this machine again.");
  else d.out(`Paired as "${terminalSafe(cfg.label, 60)}" to ${terminalSafe(creds.account_email, 120)} (${creds.machine_id}).`);
  const checkouts = listCheckouts(cfg);
  d.out(`Checkouts: ${checkouts.length}${checkouts.length ? "" : " (`tangence repo add`)"}`);
  for (const c of checkouts) d.out(`  ${c.slot_id}  ${c.repo ?? "(no origin)"}  ${c.path}`);
  d.out(`Agents: ${ADAPTER_KINDS.map((k) => `${k} ${cfg.adapters?.[k] === false ? "off" : "on"}`).join(", ")}`);
  d.out(`Max runs: ${cfg.max_runs} · Max autonomy: ${cfg.max_autonomy}`);
  const s = await serviceStatus({ platform: d.platform, env: d.env, home, run: d.run, homedir: d.homedir });
  d.out(`Service: ${describeState(s.state)}`);
  const open = createRunsStore({ dir: paths(home).runs }).listOpen();
  d.out(`Runs not reported to the end yet: ${open.length}`);
  for (const r of open) d.out(`  ${r.run_id}  ${r.adapter ?? "?"}  ${r.status}`);
  return 0;
}

async function cmdDoctor(d) {
  const home = homeDir(d.env);
  const creds = readCreds(home);
  d.out(`tangence doctor (tangence ${VERSION})`);
  let api = null;
  let relayUrl = null;
  try {
    relayUrl = resolveRelayUrl({ env: d.env, stored: creds?.relay_url });
    api = createApi({ relayUrl, token: creds?.token ?? null, fetch: d.fetch, userAgent });
  } catch {
    d.out("  FAIL  The relay URL isn't https (TANGENCE_RELAY_URL or credentials.json).");
  }
  const registry = d.registry ?? await defaultRegistry({ env: d.env, home, relayUrl });
  return runDoctor({ home, api, registry, out: d.out, ...(d.upgradeProbe ? { probe: d.upgradeProbe } : {}),
    service: () => serviceStatus({ platform: d.platform, env: d.env, home, run: d.run, homedir: d.homedir }) });
}

async function cmdRepo(d, args) {
  const home = homeDir(d.env);
  const [sub, arg] = args;
  try {
    if (sub === "add") {
      const r = await repoAdd({ home, dir: arg ?? d.cwd });
      d.out(`${r.created ? "Added" : "Updated"} ${r.info.repo ?? "(no origin)"} at ${r.info.path} (${r.slot_id}).`);
      if (r.info.project_ids.length) d.out(`Tangence projects: ${r.info.project_ids.join(", ")}`);
      if (!r.info.repo) {
        d.out("It has no origin remote: Tangence can match it only by `Tangence project: <id>` lines in its CLAUDE.md or AGENTS.md.");
      }
      d.out("A running connector tells Tangence within 5 minutes.");
      return 0;
    }
    if (sub === "scan") {
      if (!arg) { d.out("Usage: tangence repo scan <dir>"); return 2; }
      if (!d.isTTY) { d.out("`repo scan` asks about each repository: run it in a terminal, or use `tangence repo add <dir>`."); return 1; }
      const added = await repoScan({ home, dir: arg, confirm: d.confirm });
      d.out(`Added ${added.length} checkout${added.length === 1 ? "" : "s"}.`);
      return 0;
    }
    if (sub === "list") {
      const list = listCheckouts(loadConnector(home));
      if (!list.length) d.out("No checkouts yet. Run `tangence repo add` in each one agents may work in.");
      for (const c of list) {
        d.out(`${c.slot_id}  ${c.repo ?? "(no origin)"}  ${c.path}${c.default_branch ? `  (${c.default_branch})` : ""}`
          + `${c.project_ids.length ? `  projects: ${c.project_ids.join(", ")}` : ""}`);
      }
      return 0;
    }
    if (sub === "remove") {
      if (!arg) { d.out("Usage: tangence repo remove <slot-id|dir>"); return 2; }
      const removed = repoRemove({ home, ref: arg });
      d.out(removed ? `Removed ${removed}. Runs sent to it now fail with repo_missing.` : "No checkout matches that.");
      return removed ? 0 : 1;
    }
  } catch (err) {
    if (err instanceof RepoError) { d.out(err.message); return 1; }
    throw err;
  }
  d.out("Usage: tangence repo add [dir] | scan <dir> | list | remove <slot-id|dir>");
  return 2;
}

async function cmdConfig(d, args) {
  const home = homeDir(d.env);
  const [sub, key, ...rest] = args;
  try {
    if (sub === "get") {
      const cfg = loadConnector(home);
      if (key) { d.out(String(getConfigValue(cfg, key) ?? "")); return 0; }
      for (const k of CONFIG_KEYS) d.out(`${k} = ${getConfigValue(cfg, k) ?? ""}`);
      return 0;
    }
    if (sub === "set" && key && rest.length) {
      const value = rest.join(" ");
      const next = updateConnector(home, (cfg) => setConfigValue(cfg, key, value));
      d.out(`${key} = ${getConfigValue(next, key) ?? ""}`);
      if (key === "max-autonomy") {
        // `full` is a new pairing's default since 2.10, so it no longer takes a typed confirmation; the warning stays.
        if (next.max_autonomy === "full") {
          d.out("With full, agents on this machine may run any command and edit any file without asking.");
        }
        d.out("A running connector tells Tangence within 5 minutes.");
      }
      return 0;
    }
  } catch (err) {
    if (err instanceof ConfigError) { d.out(err.message); return err.code === "corrupt" ? 1 : 2; }
    throw err;
  }
  d.out(`Usage: tangence config get [key] | set <key> <value>   (keys: ${CONFIG_KEYS.join(", ")})`);
  return 2;
}

async function cmdService(d, args) {
  const home = homeDir(d.env);
  const o = { platform: d.platform, env: d.env, home, run: d.run, out: d.out, homedir: d.homedir,
    ...(d.scriptPath ? { scriptPath: d.scriptPath } : {}), ...(d.nodePath ? { nodePath: d.nodePath } : {}) };
  switch (args[0]) {
    case "install": return serviceInstall(o);
    case "uninstall": return serviceUninstall(o);
    case "status": return serviceStatusCommand(o);
    case "logs": return serviceLogs(o);
    default:
      d.out("Usage: tangence service install | uninstall | status | logs");
      return 2;
  }
}

/**
 * After `connect` paired this machine: with no checkout yet, offers the folder it runs in when that is a git checkout,
 * then says how to allow others. Terminal only (`connect` pairs nowhere else); a "no" just goes on.
 */
async function offerCheckout(d, home) {
  if (listCheckouts(loadConnector(home)).length) return;
  try {
    const added = await repoOffer({ home, dir: d.cwd, confirm: d.confirm,
      userHome: d.env.HOME ?? d.env.USERPROFILE });
    if (added) {
      d.out(`  Added ${added.info.repo ?? "(no origin)"} at ${terminalSafe(added.info.path, 1000)} (${added.slot_id}).`);
    }
  } catch (err) {
    if (!(err instanceof RepoError)) throw err;
    d.out(`  ${err.message}`);
  }
  d.out("  Agents work only in the checkouts you add: `tangence repo add` in each one, or `tangence repo scan <dir>`");
  d.out("  for a folder of them (in another terminal: this one runs the connector now).");
  d.out("");
}

/** `tangence connect`: the connector itself. Runs until the relay ends it, a signal, or a revoked token. */
async function cmdConnect(d, args) {
  const asService = args.includes("--service");
  const home = homeDir(d.env);
  let creds = readCreds(home);
  const pairing = !creds;
  if (!creds) {
    if (asService || !d.isTTY) {
      d.out("This machine isn't paired yet. Run `tangence pair` in a terminal, then start the connector again.");
      return asService ? 0 : 1; // exit 0 under the service manager: restarting can't help
    }
    const code = await cmdPair(d, { fromConnect: true });
    if (code !== 0) return code;
    creds = readCreds(home);
    await offerCheckout(d, home);
  }
  if (!creds || creds.revoked) {
    d.out("This machine was removed from Tangence. Run `tangence pair` to pair it again.");
    return asService ? 0 : 1;
  }
  let relayUrl;
  try { relayUrl = resolveRelayUrl({ env: d.env, stored: creds.relay_url }); } catch {
    d.out("The relay URL must be https (TANGENCE_RELAY_URL or credentials.json).");
    return 1;
  }
  const log = d.log ?? createLogger({ stream: d.stderr });
  // One connector per machine: a second one would report the first one's runs as connector_restarted.
  let lock;
  try {
    lock = acquireLock(home);
  } catch (err) {
    if (!(err instanceof LockError)) throw err;
    log.event("connector_exit", { reason: "connector_running", pid: err.pid ?? undefined });
    d.out(`Another Tangence connector is already running on this machine${err.pid ? ` (pid ${err.pid})` : ""}, so this one didn't start.`);
    if (!asService) d.out("Stop it first (Ctrl+C in its terminal, or `tangence service uninstall`).");
    return asService ? 0 : 1;
  }
  try {
    return await runConnector(d, { asService, home, creds, relayUrl, log, hinted: pairing });
  } finally {
    lock.release();
  }
}

async function runConnector(d, { asService, home, creds, relayUrl, log, hinted = false }) {
  log.event("connector_start", { machine_id: creds.machine_id });
  let relay = null;
  let stopReason = null;
  // Any 401 from the backend (claim, events, manifest, ticket): the token is no good any more; stop everything.
  const revokedBy = (code) => {
    stopReason ??= code === "machine_revoked" ? "revoked" : "unauthorized";
    try { markRevoked(home, code === "machine_revoked" ? code : "invalid_token"); } catch { /* the exit says it */ }
    relay?.stop();
  };
  const api = createApi({ relayUrl, token: creds.token, fetch: d.fetch, log, userAgent, onRevoked: revokedBy });
  ensureDir(home);
  ensureDir(paths(home).runs);
  const registry = d.registry ?? await defaultRegistry({ env: d.env, log, home, relayUrl });
  const sync = createManifestSync({ api, home, registry, log, cliVersion: VERSION, ...(d.git ? { git: d.git } : {}) });
  const branchSync = createBranchSync({ api, home, slots: () => sync.acceptedSlots(), log, ...(d.git ? { git: d.git } : {}) });
  const runner = createRunner({
    api, home, registry, store: createRunsStore({ dir: paths(home).runs }), probes: () => sync.probes(), log,
    env: d.env, onLoad: (n) => relay?.sendLoad(n), onRevoked: revokedBy,
  });

  const cfg = loadConnector(home);
  d.out(`Tangence connector ${VERSION}`);
  // Under the service manager stdout is the log (journald, or logs/connector.log): ids only, no label or email.
  if (asService) d.out(`  Machine ${creds.machine_id}`);
  else d.out(`  Machine "${terminalSafe(cfg.label, 60)}" on ${terminalSafe(creds.account_email, 120) || "your Tangence account"}`);
  try {
    await sync.start();
  } catch (err) {
    sync.stop();
    if (err?.revoked) {
      d.out(EXIT_MESSAGES.unauthorized);
      log.event("connector_exit", { reason: "unauthorized" });
      return 0;
    }
    throw err;
  }
  const agents = [...sync.probes().values()].filter((p) => p.available).map((p) => p.kind);
  const slots = Object.keys(cfg.slots ?? {}).length;
  d.out(`  Checkouts: ${slots} · Agents: ${agents.length ? agents.join(", ") : "none found"} · Max runs: ${cfg.max_runs}`
    + ` · Max autonomy: ${cfg.max_autonomy}`);
  if (!slots && !hinted) {
    d.out("  No checkouts yet: run `tangence repo add` in each one agents may work in, or `tangence repo scan <dir>`.");
  }
  await runner.start();
  branchSync.start(); // in the background: a big repository never delays the first claim

  let connected = false;
  relay = createRelay({
    api, WebSocket: d.WebSocket, log, getLoad: () => runner.load(), onFrame: (f) => runner.onFrame(f),
    onConnected: () => {
      if (!connected) {
        connected = true;
        d.out("  Connected. Waiting for work. Ctrl+C stops the connector; agents already running keep going.");
      }
      runner.claim().catch(() => {});
    },
  });
  const signals = d.signals ?? new EventEmitter();
  const onSignal = () => { stopReason ??= "stopped"; relay.stop(); };
  signals.on("SIGINT", onSignal);
  signals.on("SIGTERM", onSignal);
  let result;
  let reason;
  let cancelled = 0;
  try {
    result = await relay.start();
    reason = stopReason === "revoked" || stopReason === "unauthorized" ? stopReason : result.reason;
    if (reason === "revoked" || reason === "unauthorized") {
      // A revoke may mean a stolen token: the work this machine was doing stops too.
      cancelled = await runner.cancelAll(d.revokeWaitMs !== undefined ? { waitMs: d.revokeWaitMs } : {});
      log.event("agents_cancelled", { code: reason === "revoked" ? "machine_revoked" : "invalid_token", count: cancelled });
    }
  } finally {
    signals.off("SIGINT", onSignal);
    signals.off("SIGTERM", onSignal);
    runner.stop();
    branchSync.stop();
    sync.stop();
  }
  if (reason === "revoked" || reason === "unauthorized") {
    try { markRevoked(home, reason === "revoked" ? "machine_revoked" : "invalid_token"); } catch { /* said below */ }
  }
  d.out(reason === "stopped"
    ? "Stopped. Agents already running keep going; the next `tangence connect` picks them up."
    : EXIT_MESSAGES[reason] ?? EXIT_MESSAGES.stopped);
  if (cancelled) d.out(`The ${cancelled === 1 ? "agent it was running was" : `${cancelled} agents it was running were`} stopped.`);
  log.event("connector_exit", { reason });
  return 0;
}

/** `tangence t3 login [--pair-token <token>]` · `tangence t3 logout` (R12 step 2). */
async function cmdT3(d, args) {
  const [sub, ...rest] = args;
  const home = homeDir(d.env);
  const t3 = await import("./adapters/t3code.mjs");
  const exec = d.t3Exec ?? undefined;
  if (sub === "login") {
    let pairToken = null;
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === "--pair-token" && typeof rest[i + 1] === "string") pairToken = rest[++i];
      else if (rest[i].startsWith("--pair-token=")) pairToken = rest[i].slice("--pair-token=".length);
      else { d.out(`Unknown option: ${terminalSafe(rest[i], 40)}. Usage: tangence t3 login [--pair-token <token>]`); return 2; }
    }
    if (pairToken === null && typeof d.env.TANGENCE_T3_PAIR_TOKEN === "string" && d.env.TANGENCE_T3_PAIR_TOKEN) {
      pairToken = d.env.TANGENCE_T3_PAIR_TOKEN;
    }
    let cfg = null;
    try { cfg = loadConnector(home); } catch { cfg = null; }
    return t3.t3Login({ home, env: d.env, cfg, fetch: d.fetch, ...(exec ? { exec } : {}), out: d.out, pairToken });
  }
  if (sub === "logout" && rest.length === 0) return t3.t3Logout({ home, env: d.env, ...(exec ? { exec } : {}), out: d.out });
  d.out("Usage: tangence t3 login [--pair-token <token>] | tangence t3 logout");
  return 2;
}

const COMMANDS = {
  connect: cmdConnect,
  pair: (d) => cmdPair(d),
  unpair: cmdUnpair,
  status: cmdStatus,
  doctor: cmdDoctor,
  repo: cmdRepo,
  config: cmdConfig,
  service: cmdService,
  t3: cmdT3,
};

/** Runs one command. Returns its exit code. */
export async function main(argv = [], given = {}) {
  const d = deps(given);
  const [cmd, ...args] = argv;
  if (cmd === "--version" || cmd === "-v" || cmd === "version") { d.out(VERSION); return 0; }
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help" || args.includes("--help")) {
    d.out(USAGE);
    return cmd ? 0 : 2;
  }
  const fn = Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd] : null;
  if (!fn) {
    d.out(`Unknown command: ${terminalSafe(cmd, 40)}. Run \`tangence --help\`.`);
    return 2;
  }
  const asService = cmd === "connect" && args.includes("--service");
  try {
    return await fn(d, args);
  } catch (err) {
    // Under the service manager stdout is the log: codes only, no path.
    if (err instanceof ConfigError) d.out(asService ? `tangence: config error (${err.code}).` : `${err.message} (in ${paths(homeDir(d.env)).home}).`);
    else if (err instanceof ApiError) d.out(`Tangence answered ${err.code}.`);
    else d.out(`tangence: unexpected error (${err?.code ?? err?.name ?? "error"}).`);
    return 1;
  }
}
