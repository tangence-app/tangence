import { test } from "node:test";
import assert from "node:assert/strict";
import { createRelay, backoffDelay, isSafeWsUrl, EXIT_MESSAGES } from "../src/relay.mjs";
import { ApiError } from "../src/api.mjs";
import { createLogger } from "../src/log.mjs";
import { manualClock, flush, fakeSocketClass, ids, logSink, assertNoCanary, CANARIES } from "../testkit/index.mjs";

function setup({ tickets, random = () => 1, load = { active_runs: 0, max_runs: 2 } } = {}) {
  const clock = manualClock();
  const WS = fakeSocketClass();
  const frames = [];
  const sink = logSink();
  let n = 0;
  const api = {
    ticketCalls: 0,
    async ticket() {
      api.ticketCalls++;
      n++;
      const next = tickets?.[Math.min(n - 1, tickets.length - 1)];
      if (next instanceof Error) throw next;
      return next ?? { ticket: `tk${n}`, ws_url: "wss://relay.example.com/ws", expires_at: "x" };
    },
  };
  let connected = 0;
  const relay = createRelay({ api, getLoad: () => load, onFrame: (f) => frames.push(f), onConnected: () => connected++,
    WebSocket: WS, clock, random, log: createLogger({ stream: sink.stream, clock }) });
  return { clock, WS, frames, sink, api, relay, load, connected: () => connected };
}

const sentJson = (sock) => sock.sent.filter((s) => s !== "ping").map((s) => JSON.parse(s));

test("connect: fresh ticket in the URL, hello right after open, then onConnected", async () => {
  const s = setup();
  s.relay.start();
  await flush();
  assert.equal(s.WS.instances.length, 1);
  const sock = s.WS.instances[0];
  assert.equal(sock.url, "wss://relay.example.com/ws?ticket=tk1");
  assert.deepEqual(sock.sent, []);
  sock.open();
  assert.deepEqual(sentJson(sock), [{ type: "hello", v: 1, active_runs: 0, max_runs: 2 }]);
  assert.equal(s.connected(), 1);
  assert.equal(s.relay.isOpen(), true);
});

test("ping every 25 s; load on change; hello again on capacity change", async () => {
  const s = setup();
  s.relay.start();
  await flush();
  const sock = s.WS.instances[0];
  sock.open();
  await s.clock.advance(24_999);
  assert.equal(sock.sent.filter((x) => x === "ping").length, 0);
  sock.receive("pong");
  await s.clock.advance(1);
  assert.equal(sock.sent.filter((x) => x === "ping").length, 1);
  sock.receive("pong");
  await s.clock.advance(25_000);
  assert.equal(sock.sent.filter((x) => x === "ping").length, 2);
  assert.equal(s.relay.sendLoad(1), true);
  s.load.max_runs = 3;
  s.relay.sendHello();
  assert.deepEqual(sentJson(sock).slice(1), [{ type: "load", active_runs: 1 }, { type: "hello", v: 1, active_runs: 0,
    max_runs: 3 }]);
});

test("frames: run.wake and run.cancel reach the runner; junk is ignored", async () => {
  const s = setup();
  s.relay.start();
  await flush();
  const sock = s.WS.instances[0];
  sock.open();
  const id = ids.run();
  sock.receive(JSON.stringify({ type: "run.wake", run_id: id }));
  sock.receive(JSON.stringify({ type: "run.cancel", run_id: id, extra: 1 }));
  sock.receive(JSON.stringify({ type: "run.wake", run_id: "../me" }));
  sock.receive(JSON.stringify({ type: "machine.updated", machine_id: ids.machine() }));
  sock.receive("not json");
  sock.receive("pong");
  assert.deepEqual(s.frames, [{ type: "run.wake", run_id: id }, { type: "run.cancel", run_id: id }]);
});

test("backoff: full jitter within 0.5 s × 2^n, capped at 30 s", () => {
  for (let n = 0; n < 12; n++) {
    assert.equal(backoffDelay(n, () => 0), 0);
    assert.equal(backoffDelay(n, () => 1), Math.min(30_000, 500 * 2 ** n));
    const d = backoffDelay(n);
    assert.ok(d >= 0 && d <= Math.min(30_000, 500 * 2 ** n));
  }
  assert.equal(backoffDelay(1000, () => 1), 30_000);
});

test("4002 and network errors reconnect with a fresh ticket and growing delays", async () => {
  const s = setup();
  s.relay.start();
  await flush();
  s.WS.instances[0].open();
  s.WS.instances[0].serverClose(4002, "heartbeat_timeout");
  assert.deepEqual(s.clock.pending(), [500], "first reconnect after random × 0.5 s");
  await s.clock.advance(500);
  assert.equal(s.api.ticketCalls, 2);
  assert.equal(s.WS.instances[1].url, "wss://relay.example.com/ws?ticket=tk2");
  s.WS.instances[1].fail(); // refused upgrade or network loss: 1006
  assert.ok(s.clock.pending().includes(1000));
  await s.clock.advance(1000);
  s.WS.instances[2].serverClose(1009, "frame_too_big");
  assert.ok(s.clock.pending().includes(2000));
  await s.clock.advance(2000);
  assert.equal(s.api.ticketCalls, 4);
  s.WS.instances[3].open();
  assert.equal(sentJson(s.WS.instances[3])[0].type, "hello");
});

test("a socket open for a minute resets the backoff", async () => {
  const s = setup();
  s.relay.start();
  await flush();
  s.WS.instances[0].fail();
  await s.clock.advance(500);
  s.WS.instances[1].fail();
  await s.clock.advance(1000);
  s.WS.instances[2].open();
  for (let i = 0; i < 3; i++) { await s.clock.advance(25_000); s.WS.instances[2].receive("pong"); }
  s.WS.instances[2].serverClose(1006);
  assert.ok(s.clock.pending().includes(500));
});

for (const [code, reason] of [[4003, "revoked"], [4001, "superseded"]]) {
  test(`close ${code}: exit 0 (${reason}), no reconnect`, async () => {
    const s = setup();
    const done = s.relay.start();
    await flush();
    s.WS.instances[0].open();
    s.WS.instances[0].serverClose(code, reason);
    assert.deepEqual(await done, { exitCode: 0, reason, message: EXIT_MESSAGES[reason] });
    assert.deepEqual(s.clock.pending(), [], "no timers left");
    await s.clock.advance(60_000);
    assert.equal(s.api.ticketCalls, 1);
  });
}

test("a 401 on the ticket: exit 0; other ticket errors retry", async () => {
  const s = setup({ tickets: [new ApiError("origin_unreachable", { status: 502, retryable: true }),
    new ApiError("machine_revoked", { status: 401, revoked: true })] });
  const done = s.relay.start();
  await flush();
  assert.equal(s.WS.instances.length, 0);
  await s.clock.advance(500);
  assert.equal((await done).reason, "revoked");
  const s2 = setup({ tickets: [new ApiError("invalid_token", { status: 401, revoked: true })] });
  assert.equal((await s2.relay.start()).reason, "unauthorized");
  assert.equal(s2.WS.instances.length, 0);
});

test("a silent socket is dropped and reconnected", async () => {
  const s = setup();
  s.relay.start();
  await flush();
  const sock = s.WS.instances[0];
  sock.open();
  await s.clock.advance(100_000); // pings go out, nothing comes back
  assert.deepEqual(sock.closedWith, { code: 4000, reason: "stale" });
  assert.equal(s.api.ticketCalls >= 2 || s.clock.pending().length > 0, true);
  const events = s.sink.events().map((e) => e.event);
  assert.ok(events.includes("relay_stale"));
});

test("a socket that never opens times out and reconnects", async () => {
  const s = setup();
  s.relay.start();
  await flush();
  await s.clock.advance(30_000);
  assert.deepEqual(s.WS.instances[0].closedWith, { code: 4000, reason: "connect_timeout" });
  await s.clock.advance(500);
  assert.equal(s.WS.instances.length, 2);
});

// A plain-text socket URL to a public host, built at run time (check-forbidden.sh rejects it in a tracked file).
const PLAIN_PUBLIC = "ws:" + "//relay.example.com/ws";

test("ws_url must be wss, or plain ws on loopback", async () => {
  assert.ok(isSafeWsUrl("wss://relay.tangence.app/ws"));
  assert.ok(isSafeWsUrl("ws://127.0.0.1:8604/ws"));
  assert.ok(!isSafeWsUrl(PLAIN_PUBLIC));
  assert.ok(!isSafeWsUrl("https://relay.tangence.app/ws"));
  const s = setup({ tickets: [{ ticket: "t", ws_url: PLAIN_PUBLIC }] });
  s.relay.start();
  await flush();
  assert.equal(s.WS.instances.length, 0);
  assert.equal(s.clock.pending().length, 1);
});

test("stop(): closes, resolves stopped, leaves no timers", async () => {
  const s = setup();
  const done = s.relay.start();
  await flush();
  s.WS.instances[0].open();
  s.relay.stop();
  assert.equal((await done).reason, "stopped");
  assert.equal(s.WS.instances[0].closedWith.code, 1000);
  assert.deepEqual(s.clock.pending(), []);
});

test("logs: ids and codes only, no ticket, URL or canary", async () => {
  const s = setup({ tickets: [{ ticket: CANARIES.token, ws_url: "wss://relay.tangence.app/ws" }] });
  s.relay.start();
  await flush();
  const sock = s.WS.instances[0];
  sock.open();
  sock.receive(JSON.stringify({ type: "run.wake", run_id: ids.run(), note: CANARIES.note }));
  sock.serverClose(4002);
  for (const l of s.sink.lines) assert.ok(!l.includes("relay.") && !l.includes("ticket"), l);
  assertNoCanary(s.sink.lines);
  assert.deepEqual(s.sink.events().map((e) => e.event), ["relay_connected", "relay_frame", "relay_closed", "relay_reconnect"]);
});
