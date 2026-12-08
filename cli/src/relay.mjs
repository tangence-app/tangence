// The connector's socket to the relay (plan R3, R4; 03's contract): a fresh single-use ticket before every
// connect, `hello` on open, `load` on each change of active runs, the text `ping` every 25 s, reconnects with
// full-jitter backoff. Close 4003 (revoked), 4001 (superseded) and a 401 on the ticket end it for good.
import { silentLogger } from "./log.mjs";

export const PING_INTERVAL_MS = 25_000;
export const STALE_AFTER_MS = 80_000; // no frame (not even a pong) for this long: the socket is dead
export const CONNECT_TIMEOUT_MS = 30_000;
export const STABLE_AFTER_MS = 60_000; // a socket open this long resets the backoff
export const BACKOFF_BASE_MS = 500;
export const BACKOFF_CAP_MS = 30_000;
const RUN_ID = /^run_[0-9a-f]{24}$/;

/** Words for each way the relay ends, for main.mjs to print. All exit 0: the service manager mustn't restart. */
export const EXIT_MESSAGES = Object.freeze({
  revoked: "This machine was removed from Tangence. Run `tangence pair` to pair it again.",
  superseded: "Another connector started as this machine, so this one stopped.",
  unauthorized: "Tangence no longer accepts this machine's token (it was removed, or the account was deleted). "
    + "Run `tangence pair` to pair it again.",
  stopped: "Stopped.",
});

/** Full jitter: random(0, min(30 s, 0.5 s × 2^attempt)). */
export function backoffDelay(attempt, random = Math.random) {
  return random() * Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.min(attempt, 30));
}

/** True for wss URLs, and plain ws only on loopback (local lanes). */
export function isSafeWsUrl(value) {
  let u;
  try { u = new URL(value); } catch { return false; }
  if (u.username || u.password) return false;
  if (u.protocol === "wss:") return true;
  return u.protocol === "ws:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
}

const realClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (id) => clearInterval(id),
};

/**
 * @param {object} o
 * @param {{ticket: () => Promise<{ticket: string, ws_url: string}>}} o.api
 * @param {() => {active_runs: number, max_runs: number}} o.getLoad  what `hello` reports
 * @param {(frame: {type: "run.wake"|"run.cancel", run_id: string}) => void} o.onFrame
 * @param {() => void} [o.onConnected]  after `hello` (the runner claims then)
 * @param {typeof WebSocket} [o.WebSocket]  injected in tests
 * @returns {{start(): Promise<{exitCode: 0, reason: string, message: string}>, stop(): void,
 *   sendLoad(activeRuns: number): boolean, sendHello(): boolean, isOpen(): boolean}}
 */
export function createRelay({
  api, getLoad, onFrame, onConnected = () => {}, WebSocket: WS = globalThis.WebSocket, clock = realClock,
  random = Math.random, log = silentLogger,
}) {
  let ws = null;
  let attempt = 0;
  let stopped = false;
  let openedAt = null;
  let lastRx = 0;
  let pingTimer = null;
  let reconnectTimer = null;
  let connectTimer = null;
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });

  const send = (data) => {
    if (!ws || ws.readyState !== 1) return false;
    try { ws.send(data); return true; } catch { return false; }
  };
  const clampRuns = (n, lo, hi) => Math.max(lo, Math.min(hi, Number.isInteger(n) ? n : lo));

  function sendHello() {
    const { active_runs, max_runs } = getLoad();
    return send(JSON.stringify({ type: "hello", v: 1, active_runs: clampRuns(active_runs, 0, 8),
      max_runs: clampRuns(max_runs, 1, 8) }));
  }

  function clearSocketTimers() {
    if (pingTimer !== null) clock.clearInterval(pingTimer);
    if (connectTimer !== null) clock.clearTimeout(connectTimer);
    pingTimer = null;
    connectTimer = null;
  }

  function finish(reason) {
    if (stopped) return;
    stopped = true;
    clearSocketTimers();
    if (reconnectTimer !== null) clock.clearTimeout(reconnectTimer);
    reconnectTimer = null;
    const old = ws;
    ws = null;
    try { old?.close(1000, "bye"); } catch { /* closed */ }
    log.event("relay_exit", { reason });
    resolveDone({ exitCode: 0, reason, message: EXIT_MESSAGES[reason] ?? EXIT_MESSAGES.stopped });
  }

  function scheduleReconnect(code) {
    if (stopped || reconnectTimer !== null) return;
    const delay = Math.round(backoffDelay(attempt, random));
    log.event("relay_reconnect", { attempt, delay_ms: delay, ...(code ? { close_code: code } : {}) });
    attempt += 1;
    reconnectTimer = clock.setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function dropSocket(socket, code) {
    if (socket !== ws) return; // an old socket's late event
    clearSocketTimers();
    ws = null;
    if (openedAt !== null && clock.now() - openedAt >= STABLE_AFTER_MS) attempt = 0;
    openedAt = null;
    if (code === 4003) return finish("revoked");
    if (code === 4001) return finish("superseded");
    log.event("relay_closed", { close_code: code });
    scheduleReconnect(code);
  }

  async function connect() {
    if (stopped) return;
    let ticket;
    try {
      ticket = await api.ticket();
    } catch (err) {
      if (stopped) return;
      if (err?.status === 401) return finish(err.code === "machine_revoked" ? "revoked" : "unauthorized");
      log.event("relay_ticket_failed", { code: err?.code, http_status: err?.status });
      return scheduleReconnect();
    }
    if (stopped) return;
    if (!ticket || typeof ticket.ticket !== "string" || !isSafeWsUrl(ticket.ws_url)) {
      log.event("relay_ticket_failed", { code: "bad_response" });
      return scheduleReconnect();
    }
    const url = new URL(ticket.ws_url);
    url.searchParams.set("ticket", ticket.ticket);
    let socket;
    try {
      socket = new WS(url.toString());
    } catch {
      log.event("relay_socket_failed", { code: "constructor" });
      return scheduleReconnect();
    }
    ws = socket;
    connectTimer = clock.setTimeout(() => {
      connectTimer = null;
      if (socket.readyState !== 1) {
        try { socket.close(4000, "connect_timeout"); } catch { /* ignore */ }
        dropSocket(socket, 1006);
      }
    }, CONNECT_TIMEOUT_MS);

    socket.addEventListener("open", () => {
      if (socket !== ws) return;
      if (connectTimer !== null) clock.clearTimeout(connectTimer);
      connectTimer = null;
      openedAt = clock.now();
      lastRx = openedAt;
      sendHello(); // presence starts with hello
      log.event("relay_connected", { attempt });
      pingTimer = clock.setInterval(() => {
        if (socket !== ws) return;
        if (clock.now() - lastRx > STALE_AFTER_MS) {
          log.event("relay_stale");
          try { socket.close(4000, "stale"); } catch { /* ignore */ }
          dropSocket(socket, 4000);
          return;
        }
        send("ping");
      }, PING_INTERVAL_MS);
      try { onConnected(); } catch { /* the runner logs its own errors */ }
    });
    socket.addEventListener("message", (ev) => {
      if (socket !== ws) return;
      lastRx = clock.now();
      if (typeof ev.data !== "string" || ev.data === "pong") return;
      let frame;
      try { frame = JSON.parse(ev.data); } catch { return; }
      if (!frame || (frame.type !== "run.wake" && frame.type !== "run.cancel")) return;
      if (typeof frame.run_id !== "string" || !RUN_ID.test(frame.run_id)) return;
      log.event("relay_frame", { frame: frame.type, run_id: frame.run_id });
      try { onFrame({ type: frame.type, run_id: frame.run_id }); } catch { /* the runner logs its own errors */ }
    });
    socket.addEventListener("close", (ev) => dropSocket(socket, Number(ev.code) || 1006));
    socket.addEventListener("error", () => { /* a close event follows */ });
  }

  return {
    start() {
      connect();
      return done;
    },
    stop() { finish("stopped"); },
    sendHello,
    sendLoad(activeRuns) {
      return send(JSON.stringify({ type: "load", active_runs: clampRuns(activeRuns, 0, 8) }));
    },
    isOpen: () => Boolean(ws && ws.readyState === 1),
  };
}
