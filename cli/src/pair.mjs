// Pairing from the terminal (plan R2): start a pairing, show the code and the link, open a browser only on a
// desktop session, poll, then ask the owner to confirm the account before anything is saved. Without a terminal
// pairing refuses: the confirmation is the guard against a guessed code approved on someone else's account.
import { spawn as nodeSpawn } from "node:child_process";
import { ApiError } from "./api.mjs";
import { osLabel, saveCredentials, updateConnector, loadConnector } from "./config.mjs";
import { silentLogger } from "./log.mjs";

export const APP_ORIGIN = "https://tangence.app";
const CODE_RE = /^[0-9A-Z]{4}-[0-9A-Z]{4}$/;
const TOKEN_RE = /^tgc_mt_[0-9a-f]{48}$/;
const MACHINE_RE = /^m_[0-9a-f]{24}$/;

export class PairError extends Error {
  /** codes: no_tty, denied, expired, declined, bad_response, already_paired */
  constructor(code, message) {
    super(message);
    this.name = "PairError";
    this.code = code;
  }
}

/** Removes control and invisible characters from server text before it reaches the terminal. */
export function terminalSafe(value, max = 120) {
  return String(value ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, max);
}

/** The link the owner opens: `https://tangence.app/connect/machine?code=ABCD-EFGH`. */
export function verifyUrl(code, serverUrl = null) {
  if (serverUrl) {
    try {
      const u = new URL(serverUrl);
      const loopback = u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
      if ((u.protocol === "https:" && u.hostname === "tangence.app") || loopback) return u.toString();
    } catch { /* fall through */ }
  }
  return `${APP_ORIGIN}/connect/machine?code=${encodeURIComponent(code)}`;
}

/** True on a desktop session where a browser can open: never over SSH; on Linux only with a display. */
export function isDesktopSession({ env = process.env, platform = process.platform } = {}) {
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
  if (platform === "darwin" || platform === "win32") return true;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/** Opens `url` in the default browser without a shell. Errors are swallowed: the link is printed anyway. */
export function openBrowser(url, { platform = process.platform, spawn = nodeSpawn } = {}) {
  const [bin, args] = platform === "darwin" ? ["open", [url]]
    : platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : ["xdg-open", [url]];
  try {
    const child = spawn(bin, args, { stdio: "ignore", detached: true });
    child.on?.("error", () => {});
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

/**
 * Pairs this machine. Resolves `{machine_id, label, account_email}` once the owner said yes and the credentials
 * are saved; rejects with PairError (`no_tty`, `denied`, `expired`, `declined`, `bad_response`) or ApiError.
 *
 * @param {object} o
 * @param {ReturnType<import("./api.mjs").createApi>} o.api  an api without a token (the pairing calls need none)
 * @param {string} o.home  TANGENCE_HOME
 * @param {{out: (line: string) => void, isTTY: boolean, confirm: (question: string) => Promise<boolean>}} o.io
 * @param {string} o.cliVersion
 */
export async function pair({
  api, home, io, cliVersion, platform = process.platform, arch = process.arch, env = process.env,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(),
  open = (url) => openBrowser(url, { platform }), log = silentLogger,
}) {
  if (!io.isTTY) {
    throw new PairError("no_tty", "Pairing needs a terminal: run `tangence pair` in a terminal, where you can "
      + "confirm the account this machine joins.");
  }
  const start = await api.startPairing({
    label_hint: osLabel(platform), platform: { os: platform, arch }, cli_version: cliVersion,
  });
  if (!start || typeof start.pairing_id !== "string" || typeof start.poll_secret !== "string"
    || !CODE_RE.test(start.user_code ?? "")) {
    throw new PairError("bad_response", "Tangence answered the pairing request in a form this CLI doesn't know.");
  }
  log.event("pairing_started");
  const url = verifyUrl(start.user_code, start.verify_url);
  io.out("");
  io.out(`  Your pairing code: ${start.user_code}`);
  io.out("");
  io.out(`  Open ${url}`);
  io.out("  signed in to Tangence, check that it shows the same code, and approve this machine.");
  io.out("");
  if (isDesktopSession({ env, platform }) && open(url)) io.out("  (Opened in your browser.)");
  io.out("  Waiting for approval…");

  let interval = clampInterval(start.interval);
  const expiresAt = Date.parse(start.expires_at);
  // The server says `expired`; this local deadline only guards against a server that never does.
  const deadline = (Number.isFinite(expiresAt) ? expiresAt : now() + 10 * 60_000) + 3 * 60_000;
  let result = null;
  while (!result) {
    if (now() > deadline) throw expired();
    await sleep(interval * 1000);
    let res;
    try {
      res = await api.pollPairing({ pairing_id: start.pairing_id, poll_secret: start.poll_secret });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) throw expired();
      if (err instanceof ApiError && err.status === 429) { interval = Math.min(interval * 2, 30); continue; }
      if (err instanceof ApiError && err.retryable) continue;
      throw err;
    }
    switch (res?.status) {
      case "pending":
        if (res.interval) interval = clampInterval(res.interval);
        break;
      case "approved":
        result = res;
        break;
      case "denied":
        log.event("pairing_denied");
        throw new PairError("denied", "The pairing was denied in Tangence. Nothing was saved.");
      case "expired":
        throw expired();
      default:
        throw new PairError("bad_response", "Tangence answered the poll in a form this CLI doesn't know.");
    }
  }
  if (!TOKEN_RE.test(result.token ?? "") || !MACHINE_RE.test(result.machine_id ?? "")) {
    throw new PairError("bad_response", "Tangence approved the pairing but sent no usable machine token.");
  }

  const email = terminalSafe(result.account_email, 120) || "an unknown account";
  const label = terminalSafe(result.label, 60) || osLabel(platform);
  io.out("");
  io.out(`  Approved on Tangence as ${email}, label "${label}".`);
  // Anything but an explicit yes declines: "no", an empty line, Ctrl+C, end of input, or an error reading it.
  let yes = false;
  try { yes = (await io.confirm(`Pair this machine to ${email}? [y/N] `)) === true; } catch { yes = false; }
  if (!yes) {
    // The machine exists on that account now: revoke it with its own token so it doesn't linger there.
    try {
      api.setToken(result.token);
      await api.unpair();
    } catch { /* the owner of that account can still remove it in Settings */ }
    finally { api.setToken(null); }
    log.event("pairing_declined");
    throw new PairError("declined", "Not paired. Nothing was saved, and the machine was removed from that account.");
  }

  saveCredentials(home, {
    machine_id: result.machine_id, token: result.token, relay_url: api.origin, label,
    account_email: email, paired_at: new Date(now()).toISOString(),
  });
  const cfg = loadConnector(home);
  updateConnector(home, () => ({ ...cfg, label }));
  log.event("paired", { machine_id: result.machine_id });
  return { machine_id: result.machine_id, label, account_email: email };

  function expired() {
    log.event("pairing_expired");
    return new PairError("expired", "The pairing code expired before it was approved. Run the command again.");
  }
}

function clampInterval(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 30) : 3;
}

/**
 * A `confirm` for a real terminal: reads one line from stdin; only `y` or `yes` is a yes. Ctrl+C (as a key in raw
 * mode, or as a SIGINT to the process) and end of input resolve false, so the caller's decline path runs.
 */
export async function terminalConfirm(question, { input = process.stdin, output = process.stdout, signals = process } = {}) {
  const readline = await import("node:readline/promises");
  const rl = readline.createInterface({ input, output });
  const ac = new AbortController();
  let onSignal;
  const interrupted = new Promise((resolve) => {
    onSignal = () => { ac.abort(); resolve(false); };
    rl.once("SIGINT", onSignal);
    rl.once("close", () => resolve(false));
    signals?.once?.("SIGINT", onSignal);
  });
  try {
    const answer = rl.question(question, { signal: ac.signal }).then((a) => /^\s*y(es)?\s*$/i.test(a), () => false);
    return await Promise.race([answer, interrupted]);
  } finally {
    signals?.off?.("SIGINT", onSignal);
    rl.close();
  }
}
