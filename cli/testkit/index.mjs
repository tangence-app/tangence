// Test helpers (outside test/ so `node --test` doesn't count them as test files).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

/** A fresh TANGENCE_HOME-style folder under the OS temp dir; removed by `cleanup()`. */
export function tempDir(prefix = "tangence-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** Ids built at run time (a 24-hex literal in a tracked file fails check-forbidden.sh). */
export const ids = {
  run: (pair = "a1") => "run_" + pair.repeat(12),
  machine: (pair = "b2") => "m_" + pair.repeat(12),
  project: (pair = "c3") => pair.repeat(12),
  batch: (pair = "d4") => "b_" + pair.repeat(12),
  task: (pair = "e5") => pair.repeat(12),
  token: (pair = "f6") => "tgc_mt_" + pair.repeat(24),
};

/** Canaries: each would be a leak if it reached a log line. Every logging path's test runs them through. */
export const CANARIES = {
  note: "CANARY-NOTE please refactor the billing module",
  path: "/opt/canary-checkout/secret-project",
  token: "tgc_mt_" + "9c".repeat(24),
  url: "https://relay.example.com/ws?ticket=CANARYTICKET",
  label: "CANARY Owner's MacBook",
  prompt: "Tangence sent you batch CANARY",
};

/** Throws when a log line holds a canary (or the word CANARY). */
export function assertNoCanary(lines) {
  for (const line of lines) {
    for (const [name, value] of Object.entries(CANARIES)) {
      if (line.includes(value) || line.includes("CANARY") || line.includes(CANARIES.token)) {
        throw new Error(`${name} leaked into a log line: ${line}`);
      }
    }
  }
}

/** Collects JSON log lines written by log.mjs into an array. */
export function logSink() {
  const lines = [];
  return {
    lines,
    stream: { write: (s) => { for (const l of String(s).split("\n")) if (l) lines.push(l); return true; } },
    events: () => lines.map((l) => JSON.parse(l)),
  };
}

/**
 * A fetch stand-in: `routes` maps "METHOD /path" to a handler `(req) => {status, body, headers}` (or a list of
 * them, used in order, the last one repeating). Records every call in `calls`.
 */
export function fakeFetch(routes) {
  const calls = [];
  const used = {};
  const fn = async (url, init = {}) => {
    const u = new URL(url);
    const key = `${init.method ?? "GET"} ${u.pathname}`;
    const req = {
      url: u, method: init.method ?? "GET", headers: { ...(init.headers ?? {}) },
      body: init.body ? JSON.parse(init.body) : undefined,
    };
    calls.push(req);
    let handler = routes[key];
    if (Array.isArray(handler)) {
      const i = used[key] ?? 0;
      used[key] = i + 1;
      handler = handler[Math.min(i, handler.length - 1)];
    }
    if (!handler) return jsonResponse(404, { error: "not_found" });
    const res = typeof handler === "function" ? await handler(req) : handler;
    if (res instanceof Error) throw res;
    return jsonResponse(res.status ?? 200, res.body, res.headers);
  };
  fn.calls = calls;
  return fn;
}

export function jsonResponse(status, body, headers = {}) {
  return new Response(body === undefined || status === 204 ? null : JSON.stringify(body), {
    status, headers: { "content-type": "application/json", ...headers },
  });
}

/** A real HTTP server on 127.0.0.1 with the same route table as fakeFetch. */
export async function fakeServer(routes) {
  const calls = [];
  const used = {};
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => { data += c; });
    req.on("end", async () => {
      const u = new URL(req.url, "http://127.0.0.1");
      const key = `${req.method} ${u.pathname}`;
      const call = { method: req.method, url: u, headers: req.headers, body: data ? JSON.parse(data) : undefined };
      calls.push(call);
      let handler = routes[key];
      if (Array.isArray(handler)) {
        const i = used[key] ?? 0;
        used[key] = i + 1;
        handler = handler[Math.min(i, handler.length - 1)];
      }
      const out = !handler ? { status: 404, body: { error: "not_found" } }
        : typeof handler === "function" ? await handler(call) : handler;
      res.writeHead(out.status ?? 200, { "content-type": "application/json" });
      res.end(out.body === undefined ? "" : JSON.stringify(out.body));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, calls, close: () => new Promise((r) => server.close(r)) };
}

/**
 * A manual clock: timers fire only when `advance(ms)` passes them. Shape of the `clock` option the modules take.
 */
export function manualClock(start = Date.parse("2026-12-08T10:00:00Z")) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  const clock = {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: now + Math.max(0, ms), every: 0 }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: now + ms, every: ms }); return id; },
    clearInterval: (id) => { timers.delete(id); },
    pending: () => [...timers.values()].map((t) => t.at - now).sort((a, b) => a - b),
    async advance(ms) {
      const until = now + ms;
      for (;;) {
        let next = null;
        for (const [id, t] of timers) if (t.at <= until && (!next || t.at < next[1].at)) next = [id, t];
        if (!next) break;
        const [id, t] = next;
        now = t.at;
        if (t.every) t.at += t.every; else timers.delete(id);
        t.fn();
        await flush();
      }
      now = until;
      await flush();
    },
  };
  return clock;
}

/** Lets pending promise callbacks run. */
export async function flush(times = 5) {
  for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
}

/**
 * A WebSocket stand-in class. Each instance is pushed to `FakeSocket.instances`; tests drive it with `open()`,
 * `receive(text)` and `serverClose(code, reason)`.
 */
export function fakeSocketClass() {
  class FakeSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    static instances = [];
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.closedWith = null;
      FakeSocket.instances.push(this);
    }
    send(data) {
      if (this.readyState !== 1) throw new Error("not open");
      this.sent.push(data);
    }
    close(code = 1000, reason = "") {
      if (this.readyState >= 2) return;
      this.closedWith = { code, reason };
      this.readyState = 2;
    }
    open() {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    }
    receive(data) {
      const ev = new Event("message");
      ev.data = data;
      this.dispatchEvent(ev);
    }
    serverClose(code, reason = "") {
      this.readyState = 3;
      const ev = new Event("close");
      ev.code = code;
      ev.reason = reason;
      ev.wasClean = code !== 1006;
      this.dispatchEvent(ev);
    }
    fail() {
      this.dispatchEvent(new Event("error"));
      this.serverClose(1006);
    }
  }
  return FakeSocket;
}
