// `tangence doctor` (brief step 6): checks the setup end to end and lists every file the CLI wrote. Prints to the
// owner's terminal only (paths included: they are the owner's own); nothing here is logged or sent.
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { loadConnector, loadCredentials, listFiles, paths, ADAPTER_KINDS } from "./config.mjs";
import { inspectCheckout, runGit } from "./repos.mjs";
import { probeAdapters } from "./manifest.mjs";
import { describeState } from "./service.mjs";
import { terminalSafe } from "./pair.mjs";
import { lockHolder } from "./lock.mjs";
import { cleanupRefusal, probeGit } from "./read-only-git.mjs";

export const MIN_NODE = [22, 4];
/** How to add the Tangence MCP to each agent (05's adapters may return their own `setup_command` in the probe). */
export const MCP_SETUP = Object.freeze({
  claude_code: "claude mcp add --transport http --scope user tangence https://mcp.tangence.app/mcp",
  codex: "codex mcp add tangence --url https://mcp.tangence.app/mcp",
});

export function nodeVersionOk(version) {
  const [major, minor] = String(version).split(".").map(Number);
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
}

/**
 * Opens a WebSocket handshake to `wsUrl` and reports the HTTP status: 101 when the upgrade is accepted (the socket
 * is closed at once), else the refusal's status (a 403 from the edge means Bot Fight Mode or a WAF rule). A plain
 * WebSocket client only sees "error, 1006" for any refusal, so the handshake is done by hand.
 */
export function upgradeProbe(wsUrl, { timeoutMs = 10_000 } = {}) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(wsUrl); } catch { resolve({ status: 0, code: "bad_url" }); return; }
    const secure = u.protocol === "wss:";
    const req = (secure ? https : http).request({
      hostname: u.hostname.replace(/^\[|\]$/g, ""), port: u.port || (secure ? 443 : 80), path: u.pathname + u.search,
      method: "GET", timeout: timeoutMs,
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"), "User-Agent": "tangence-cli" },
    });
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    req.on("upgrade", (res, socket) => { socket.destroy(); finish({ status: 101 }); });
    req.on("response", (res) => { res.resume(); finish({ status: res.statusCode ?? 0 }); });
    req.on("timeout", () => { req.destroy(); finish({ status: 0, code: "timeout" }); });
    req.on("error", () => finish({ status: 0, code: "network" }));
    req.end();
  });
}

const MARK = { ok: "ok  ", warn: "warn", fail: "FAIL", info: "-   " };

/**
 * Runs every check and prints one line each. Returns the exit code: 1 when a check failed, else 0.
 * @param {object} o
 * @param {string} o.home
 * @param {object|null} o.api  createApi() with the stored token (null when not paired)
 * @param {object} o.registry
 * @param {(line: string) => void} o.out
 * @param {() => Promise<{state: string, file: string|null}>} o.service
 * @param {() => Promise<boolean>|boolean} [o.connectorLive]  a connector runs here (its lock, or the service running)
 */
export async function runDoctor({
  home, api, registry, out, service, nodeVersion = process.versions.node, probe = upgradeProbe, git = runGit,
  probeTimeoutMs = 15_000, gitProbe = probeGit,
  connectorLive = async () => lockHolder(home) !== null || (await service().catch(() => null))?.state === "running",
}) {
  let failed = false;
  const line = (level, text, ...more) => {
    if (level === "fail") failed = true;
    out(`  ${MARK[level]}  ${text}`);
    for (const m of more) out(`        ${m}`);
  };

  // 1. Node
  line(nodeVersionOk(nodeVersion) ? "ok" : "fail", `Node.js ${nodeVersion}${nodeVersionOk(nodeVersion) ? "" : " (needs 22.4 or later)"}`);

  // 2. Pairing
  const creds = (() => { try { return loadCredentials(home); } catch { return null; } })();
  let paired = false;
  if (!creds) {
    line("fail", "Not paired.", "Run `tangence pair` in a terminal.");
  } else if (creds.revoked) {
    line("fail", "This machine was removed from Tangence.", "Run `tangence pair` to pair it again.");
  } else if (api) {
    try {
      const me = await api.me();
      if (me?.revoked) {
        line("fail", "This machine was removed from Tangence.", "Run `tangence pair` to pair it again.");
      } else {
        paired = true;
        line("ok", `Paired as "${terminalSafe(me?.label ?? creds.label, 60)}" to ${terminalSafe(me?.account_email ?? creds.account_email, 120)}`);
      }
    } catch (err) {
      if (err?.status === 401) line("fail", "Tangence no longer accepts this machine's token.", "Run `tangence pair` to pair it again.");
      else line("warn", `Couldn't check the pairing with Tangence (${err?.code ?? "error"}).`);
    }
  }

  // 3. Relay health and a WebSocket open
  if (api) {
    const host = new URL(api.origin).host;
    try {
      const h = await api.health();
      line(h?.ok === true ? "ok" : "warn", `Relay ${host} answers`);
    } catch (err) {
      line("fail", `Relay ${host} doesn't answer (${err?.code ?? "error"}).`);
    }
    // A real ticket's socket supersedes this machine's live connector (the relay closes it with 4001, and it exits
    // for good): with a connector running, its own socket is the check.
    const live = paired ? await Promise.resolve().then(connectorLive).catch(() => false) : false;
    if (live) {
      line("info", "WebSocket not checked: a connector is running on this machine, and a second socket would replace it.",
        "`tangence service logs` shows whether it is connected.");
    } else if (paired) {
      let ticket = null;
      try { ticket = await api.ticket(); } catch (err) {
        line("fail", `Couldn't get a socket ticket (${err?.code ?? "error"}).`);
      }
      if (ticket?.ws_url && ticket?.ticket) {
        const url = new URL(ticket.ws_url);
        url.searchParams.set("ticket", ticket.ticket);
        const r = await probe(url.toString());
        if (r.status === 101) line("ok", "WebSocket to the relay opens");
        else if (r.status === 403) line("fail", "WebSocket blocked at the edge: Bot Fight Mode or a WAF rule (HTTP 403).");
        else if (r.status === 401) line("fail", "The relay refused the socket ticket (HTTP 401).");
        else line("fail", `WebSocket to the relay failed (${r.status ? `HTTP ${r.status}` : r.code ?? "error"}).`);
      }
    } else {
      line("info", "WebSocket not checked (not paired).");
    }
  }

  // 4. Checkouts
  const cfg = loadConnector(home);
  const slots = Object.entries(cfg.slots ?? {});
  if (!slots.length) line("warn", "No checkouts.", "Run `tangence repo add` in each checkout agents may work in.");
  for (const [id, slot] of slots) {
    const name = `${slot.repo ?? "(no origin)"} ${slot.path}`;
    let info;
    try { info = await inspectCheckout(slot.path, { git }); } catch {
      line("warn", `${name}: the folder is gone.`, `Runs sent to it fail with repo_missing. Remove it: tangence repo remove ${id}`);
      continue;
    }
    if (info.path !== slot.path) {
      line("warn", `${name}: now inside another repository.`, `Remove it: tangence repo remove ${id}`);
    } else if ((info.repo ?? null) !== (slot.repo ?? null)) {
      line("warn", `${name}: its origin is now ${info.repo ?? "(none)"}.`, "Run `tangence repo add` in it to update it.");
    } else {
      line("ok", `Checkout ${name}`);
    }
  }

  // 5. Adapters
  // Adapter text can carry what a server or a command sent (a version, an origin, an id): no control characters
  // reach the terminal (security review 05 #2).
  const adapterLines = (lines) => {
    for (const l of Array.isArray(lines) ? lines : []) {
      line(MARK[l?.level] ? l.level : "info", terminalSafe(l?.text, 400),
        ...(Array.isArray(l?.more) ? l.more.map((m) => terminalSafe(m, 400)) : []));
    }
  };
  const probes = await probeAdapters({ registry, cfg, timeoutMs: probeTimeoutMs });
  if (!probes.length) line("info", "No agent adapters in this version of tangence.");
  const byKind = new Map(registry.list().map((a) => [a.kind, a]));
  for (const p of probes) {
    if (cfg.adapters?.[p.kind] === false) {
      line("info", `${p.kind}: off`, `Turn it on: tangence config set adapter.${p.kind} on`);
      continue;
    }
    const own = byKind.get(p.kind)?.doctor;
    if (typeof own === "function") {
      // An adapter with its own checks (T3 Code: server, protocol, session) prints them instead.
      let lines = [];
      try { lines = await own({ cfg }); } catch { lines = [{ level: "warn", text: `${p.kind}: its checks failed to run.` }]; }
      adapterLines(lines);
      if (p.available) {
        const n = Array.isArray(p.providers) ? p.providers.length : 0;
        line(n ? "ok" : "warn", `${p.kind}: ${n} provider${n === 1 ? "" : "s"} ready`
          + (n ? "" : " (enable one in T3 Code's settings)"));
      }
      continue;
    }
    if (!p.available) {
      line("warn", `${p.kind}: not found on this machine.`);
      continue;
    }
    if (p.tangence_mcp === false) {
      const raw = await Promise.resolve(byKind.get(p.kind)?.probe?.({ cfg })).catch(() => null);
      const setup = typeof raw?.setup_command === "string" ? raw.setup_command : MCP_SETUP[p.kind];
      line("warn", `${p.kind} ${terminalSafe(p.version ?? "", 64)}`.trimEnd() + ": the Tangence MCP isn't set up for it.",
        ...(setup ? [`Add it: ${terminalSafe(setup, 400)}`] : []));
    } else {
      line("ok", `${p.kind} ${terminalSafe(p.version ?? "", 64)}`.trimEnd());
    }
    // An adapter's own checks after its version (Codex: whether its sandbox starts a command).
    const checks = byKind.get(p.kind)?.doctorChecks;
    if (typeof checks === "function") {
      let lines = [];
      try { lines = await checks({ cfg }); } catch { lines = [{ level: "warn", text: `${p.kind}: its checks failed to run.` }]; }
      adapterLines(lines);
    }
  }
  for (const kind of ADAPTER_KINDS) {
    if (!byKind.has(kind)) line("info", `${kind}: not supported by this version yet.`);
  }
  // Cleanup runs need read-only git and nothing else in a shell: say which agents here can't, and why.
  let cleanupHere = false;
  for (const p of probes) {
    const adapter = byKind.get(p.kind);
    if (!adapter || cfg.adapters?.[p.kind] === false || !p.available) continue;
    const why = cleanupRefusal(adapter);
    if (why) line("info", why);
    else cleanupHere = true;
  }
  // The git the cleanup's `git` tool runs: found on PATH, and new enough to keep range-diff off the repo's attributes.
  if (cleanupHere) {
    let g = null;
    try { g = await gitProbe(process.env); } catch { g = null; }
    if (!g?.git) line("warn", "git wasn't found on PATH: cleanup runs can't read the repo's history.");
    else if (!g.attrTree) {
      line("info", `git ${g.version ? g.version.join(".") : "(version unknown)"}: cleanup runs here can't use range-diff `
        + "(it needs git 2.46 or later, to read attributes from an empty tree).");
    }
  }

  // 6. Service
  try {
    const s = await service();
    line(s.state === "running" ? "ok" : "info", `Service: ${describeState(s.state)}`);
  } catch {
    line("info", "Service: state unknown");
  }

  // 7. Files
  const files = listFiles(home);
  if (!files.length) {
    line("info", `No files yet in ${home}.`);
  } else {
    const logs = paths(home).logs;
    let loose = 0;
    for (const f of files) {
      const want = f.type === "dir" ? "0700" : "0600";
      if (f.type === "symlink" || (f.mode !== want && !(f.path.startsWith(logs) && f.type === "file"))) loose += 1;
    }
    line(loose ? "warn" : "ok", `Files the CLI wrote (${files.length})${loose ? `: ${loose} with a wider mode than expected` : ""}`);
    for (const f of files) out(`        ${f.mode} ${f.type === "dir" ? "dir " : f.type === "symlink" ? "link" : "file"} ${f.path}`);
  }
  return failed ? 1 : 0;
}
