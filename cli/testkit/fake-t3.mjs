// A stand-in for T3 Code's server in adapter tests: the HTTP routes the adapter uses and a minimal RFC 6455
// WebSocket on /ws speaking Effect RPC's JSON frames. One per test; `close()` stops it and every socket.
//
//   const t3 = await fakeT3({config, projects});
//   t3.url · t3.calls (HTTP) · t3.requests (RPC Request frames) · t3.threads (Map id → {projection, launches,
//   dispatches}) · t3.event(threadId, type, payload): updates the projection and pushes {kind: "event"} to subscribers
//   (run.*, plan.*, runtime-request.*, turn-item.*, message.*). `message.dispatch` starts a run (ordinal + 1, its userMessageId)
//   and `thread.interaction-mode.set` sets the thread's mode, once per commandId (a retry replays the receipt).
//   `thread.auto-settle` settles the thread as T3 Code does: refused when `settledOverride` is set or the thread's
//   `updatedAt` is after `snapshotAt`, and a refused commandId stays refused (`autoSettle: false`: a T3 Code that doesn't
//   know the command). t3.touch(threadId, fields) changes the thread and its `updatedAt`.
//   t3.setConfig(config) · t3.dropSockets() · t3.sendRaw(text) · t3.rpc[tag] = (payload, reply) => …
import http from "node:http";
import crypto from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** A ServerConfig provider with T3's field names. */
export function t3Provider(over = {}) {
  return {
    instanceId: "codex", driver: "codex", displayName: "Codex", enabled: true, installed: true, version: "0.174.0",
    status: "ready", availability: "available", showInteractionModeToggle: true,
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
    models: [
      { slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isDefault: true, capabilities: { optionDescriptors: [
        { id: "reasoningEffort", label: "Reasoning", type: "select", role: "reasoning",
          options: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High", isDefault: true }] },
        { id: "fastMode", label: "Fast", type: "boolean" },
      ] } },
      { slug: "gpt-5.5", name: "GPT-5.5", capabilities: null },
    ],
    ...over,
  };
}

/** Antigravity as T3 Code reports it: no plan toggle. The owner may rename it and give it another instance id. */
export function antigravityProvider(over = {}) {
  return t3Provider({ instanceId: "antigravity", driver: "antigravity", displayName: "Antigravity",
    showInteractionModeToggle: false, models: [{ slug: "gemini-4-pro", name: "Gemini 4 Pro", isDefault: true, capabilities: null }],
    ...over });
}

function encodeFrame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  let head;
  if (body.length < 126) head = Buffer.from([0x80 | opcode, body.length]);
  else if (body.length < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(body.length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(body.length), 2);
  }
  return Buffer.concat([head, body]);
}

/** Parses client frames out of `buf`; returns [{opcode, data}] and the leftover bytes. */
function decodeFrames(buf) {
  const out = [];
  let off = 0;
  while (buf.length - off >= 2) {
    const opcode = buf[off] & 0x0f;
    const masked = (buf[off + 1] & 0x80) !== 0;
    let len = buf[off + 1] & 0x7f;
    let p = off + 2;
    if (len === 126) { if (buf.length < p + 2) break; len = buf.readUInt16BE(p); p += 2; }
    else if (len === 127) { if (buf.length < p + 8) break; len = Number(buf.readBigUInt64BE(p)); p += 8; }
    const maskLen = masked ? 4 : 0;
    if (buf.length < p + maskLen + len) break;
    const mask = masked ? buf.subarray(p, p + 4) : null;
    p += maskLen;
    const data = Buffer.from(buf.subarray(p, p + len));
    if (mask) for (let i = 0; i < data.length; i += 1) data[i] ^= mask[i % 4];
    out.push({ opcode, data });
    off = p + len;
  }
  return { frames: out, rest: buf.subarray(off) };
}

export async function fakeT3({
  environmentId = "env-test-1", protocol = 2, serverVersion = "0.0.30", config = { providers: [t3Provider()] },
  projects = [], token = "t3-session-token", sessionId = "sess-1", sessionExpiresAt = "2027-01-07T10:00:00.000Z",
  ticketRoute = "/api/auth/websocket-ticket/rpc", runAfterLaunch = true, runAfterDispatch = true, autoSettle = true,
} = {}) {
  const calls = [];
  const requests = [];
  const tickets = new Set();
  const tokens = new Set([token]);
  const sockets = new Set();
  const threads = new Map();
  const receipts = new Map(); // commandId → result
  const configSubs = new Set();
  const state = { config, projects: projects.map((p) => ({ ...p })) };
  let seq = 0;

  let clock = Date.parse("2026-12-20T10:00:00.000Z");
  const stamp = () => new Date(clock += 1).toISOString(); // a DateTimeUtc on the wire: ISO, milliseconds, Z

  /** Changes the thread's own fields, as a write in T3 Code does. */
  function touch(id, fields = {}) {
    Object.assign(thread(id).projection.thread, fields, { updatedAt: stamp() });
  }

  function thread(id) {
    if (!threads.has(id)) {
      threads.set(id, { projection: { thread: { id, interactionMode: "default", createdAt: stamp(),
        updatedAt: stamp(), archivedAt: null, deletedAt: null, settledOverride: null, settledAt: null, pinnedAt: null,
        snoozedUntil: null, autoSettleDisabledAt: null }, runs: [], plans: [], runtimeRequests: [],
        turnItems: [], messages: [] }, subs: new Set(), launches: [], dispatches: [] });
    }
    return threads.get(id);
  }

  /**
   * `getThreadProjection` as T3 Code answers it: the newest 77 turn items, and of a long thread only the runs and
   * messages those belong to (a run that still works is always there). A subscription's snapshot is the whole thread.
   */
  function newestHistory(p) {
    if (p.turnItems.length <= 77) return p;
    const items = p.turnItems.slice(-77);
    const runIds = new Set(items.map((i) => i.runId));
    const messageIds = new Set(items.map((i) => i.messageId).filter(Boolean));
    const runs = p.runs.filter((x) => runIds.has(x.id) || !["completed", "failed", "cancelled", "interrupted"].includes(x.status));
    return { ...p, turnItems: items, runs, messages: p.messages.filter((m) => messageIds.has(m.id)) };
  }

  function push(t, item) {
    for (const s of t.subs) s.chunk([item]);
  }

  /** Updates the projection the way the server's would and streams the event. */
  function event(threadId, type, payload) {
    const t = thread(threadId);
    const list = type.startsWith("run.") ? t.projection.runs : type.startsWith("plan.") ? t.projection.plans
      : type.startsWith("runtime-request.") ? t.projection.runtimeRequests
        : type.startsWith("turn-item.") ? t.projection.turnItems
          : type.startsWith("message.") ? t.projection.messages : null;
    if (list) {
      const i = list.findIndex((x) => x.id === payload.id);
      if (i >= 0) list[i] = { ...list[i], ...payload }; else list.push(payload);
    }
    seq += 1;
    push(t, { kind: "event", sequence: seq, event: { type, payload: list ? list.find((x) => x.id === payload.id) : payload } });
  }

  /** A user message and the run it starts. */
  function userTurn(threadId, { messageId, text, creationSource = "web", runId, ordinal, ...run }) {
    event(threadId, "message.updated", { id: messageId, runId, role: "user", text, streaming: false, creationSource });
    event(threadId, "run.created", { id: runId, ordinal, status: "running", userMessageId: messageId, ...run });
  }

  const rpc = {
    "server.getConfig": (_p, r) => r.exit(state.config),
    subscribeServerConfig: (_p, r) => {
      r.chunk([{ version: 1, type: "snapshot", config: state.config }]);
      const sub = { chunk: r.chunk };
      configSubs.add(sub);
      r.onEnd(() => configSubs.delete(sub));
    },
    "orchestration.launchThread": (p, r) => {
      if (receipts.has(p.commandId)) { r.exit({ ...receipts.get(p.commandId), resumed: true }); return; }
      const id = p.threadId ?? crypto.randomUUID();
      const t = thread(id);
      t.launches.push(p);
      t.projection.thread.interactionMode = p.interactionMode ?? "default";
      const providerInstanceId = p.modelSelection?.instanceId;
      t.projection.thread.providerInstanceId = providerInstanceId;
      const result = { threadId: id, projection: t.projection, resumed: false, sequence: seq };
      receipts.set(p.commandId, result);
      r.exit(result);
      if (runAfterLaunch) {
        setImmediate(() => userTurn(id, { messageId: `${id}-msg-1`, text: p.initialMessage?.text ?? "", runId: `${id}-run-1`,
          ordinal: 1, providerInstanceId }));
      }
    },
    "orchestration.subscribeThread": (p, r) => {
      if (!threads.has(p.threadId)) {
        r.fail({ _tag: "Fail", error: { _tag: "OrchestrationThreadNotFoundError", threadId: p.threadId } });
        return;
      }
      const t = thread(p.threadId);
      const sub = { chunk: r.chunk };
      t.subs.add(sub);
      r.onEnd(() => t.subs.delete(sub));
      r.chunk([{ kind: "snapshot", snapshotSequence: seq, projection: t.projection }]);
      r.chunk([{ kind: "synchronized" }]);
    },
    "orchestration.getThreadProjection": (p, r) => {
      if (!threads.has(p.threadId)) {
        r.fail({ _tag: "Fail", error: { _tag: "OrchestrationV2GetThreadProjectionError", threadId: p.threadId } });
        return;
      }
      r.exit(newestHistory(structuredClone(thread(p.threadId).projection)));
    },
    "orchestration.dispatchCommand": (p, r) => {
      if (p.type === "message.dispatch" || p.type === "thread.interaction-mode.set") {
        if (receipts.has(p.commandId)) { r.exit(receipts.get(p.commandId)); return; }
        if (!threads.has(p.threadId)) {
          r.fail({ _tag: "Fail", error: { _tag: "OrchestrationDispatchCommandError", message: "thread not found" } });
          return;
        }
        const t = thread(p.threadId);
        if (p.type === "message.dispatch" && p.sourcePlanRef) {
          const plan = t.projection.plans.find((x) => x.id === p.sourcePlanRef.planId);
          if (!plan || plan.status !== "active") {
            r.fail({ _tag: "Fail", error: { _tag: "OrchestrationDispatchCommandError", message: "Proposed plan is not active." } });
            return;
          }
        }
        t.dispatches.push(p);
        const result = { sequence: seq };
        receipts.set(p.commandId, result);
        r.exit(result);
        if (p.type === "thread.interaction-mode.set") {
          t.projection.thread.interactionMode = p.interactionMode;
          return;
        }
        if (p.sourcePlanRef) setImmediate(() => event(p.threadId, "plan.updated", { id: p.sourcePlanRef.planId, status: "completed" }));
        if (runAfterDispatch) {
          const ordinal = Math.max(0, ...t.projection.runs.map((x) => x.ordinal ?? 0)) + 1;
          setImmediate(() => userTurn(p.threadId, { messageId: p.messageId, text: p.text, creationSource: p.creationSource,
            runId: `${p.threadId}-run-${ordinal}`, ordinal, providerInstanceId: t.projection.thread.providerInstanceId,
            ...(p.sourcePlanRef ? { sourcePlanRef: p.sourcePlanRef } : {}) }));
        }
        return;
      }
      if (p.type === "thread.auto-settle") {
        if (!autoSettle || new Date(p.snapshotAt).toISOString() !== p.snapshotAt) {
          r.fail([{ _tag: "Die", defect: 'Expected "thread.create" | …, got "thread.auto-settle"' }]);
          return;
        }
        const refuse = (cause) => r.fail([{ _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError",
          commandId: p.commandId, commandType: p.type, message: "Failed to dispatch orchestration V2 command", cause } }]);
        const receipt = receipts.get(p.commandId);
        if (receipt?.rejected) { refuse({ _tag: "OrchestratorCommandPreviouslyRejectedError" }); return; }
        if (receipt) { r.exit(receipt); return; }
        const th = thread(p.threadId).projection.thread;
        if (th.settledOverride !== null || Date.parse(th.updatedAt) > Date.parse(p.snapshotAt)) {
          receipts.set(p.commandId, { rejected: true });
          refuse({ _tag: "OrchestratorDispatchError" });
          return;
        }
        touch(p.threadId, { settledOverride: "settled", settledAt: stamp() });
        receipts.set(p.commandId, { sequence: seq });
      }
      r.exit({ sequence: seq });
      if (p.type === "thread.stop" && threads.has(p.threadId)) {
        const t = thread(p.threadId);
        const last = t.projection.runs.at(-1);
        if (last && ["preparing", "queued", "starting", "running", "waiting"].includes(last.status)) {
          setImmediate(() => event(p.threadId, "run.updated", { id: last.id, status: "cancelled" }));
        }
      }
    },
  };

  function onMessage(ws, text) {
    let f;
    try { f = JSON.parse(text); } catch { return; }
    if (f._tag === "Ping") { ws.send({ _tag: "Pong" }); return; }
    if (f._tag === "Ack") return;
    if (f._tag === "Interrupt") { ws.end(String(f.requestId)); return; }
    if (f._tag !== "Request") return;
    requests.push({ tag: f.tag, payload: f.payload });
    const id = String(f.id);
    const ends = [];
    const reply = {
      chunk: (values) => ws.send({ _tag: "Chunk", requestId: id, values }),
      exit: (value) => { ws.open.delete(id); ws.send({ _tag: "Exit", requestId: id, exit: { _tag: "Success", value } }); },
      fail: (cause) => { ws.open.delete(id); ws.send({ _tag: "Exit", requestId: id, exit: { _tag: "Failure", cause } }); },
      onEnd: (fn) => ends.push(fn),
    };
    ws.open.set(id, () => { for (const fn of ends) fn(); });
    const h = rpc[f.tag];
    if (!h) reply.fail({ _tag: "Die", defect: { _tag: "RpcClientError", message: "unknown tag" } });
    else h(f.payload, reply);
  }

  function accept(req, socket) {
    const ws = {
      socket, buf: Buffer.alloc(0), open: new Map(), closed: false,
      send: (frame) => { if (!ws.closed) socket.write(encodeFrame(1, JSON.stringify(frame))); },
      raw: (text) => { if (!ws.closed) socket.write(encodeFrame(1, text)); },
      end: (id) => { const fn = ws.open.get(id); ws.open.delete(id); fn?.(); },
      close: (code = 1001) => {
        if (ws.closed) return;
        const b = Buffer.alloc(2);
        b.writeUInt16BE(code);
        socket.write(encodeFrame(8, b));
        ws.teardown();
        socket.end();
      },
      teardown: () => {
        if (ws.closed) return;
        ws.closed = true;
        for (const fn of ws.open.values()) fn();
        ws.open.clear();
        sockets.delete(ws);
      },
    };
    sockets.add(ws);
    socket.on("data", (chunk) => {
      ws.buf = Buffer.concat([ws.buf, chunk]);
      const { frames, rest } = decodeFrames(ws.buf);
      ws.buf = rest;
      for (const fr of frames) {
        if (fr.opcode === 1) onMessage(ws, fr.data.toString("utf8"));
        else if (fr.opcode === 8) { ws.close(1000); }
        else if (fr.opcode === 9) socket.write(encodeFrame(10, fr.data));
      }
    });
    socket.on("close", () => ws.teardown());
    socket.on("error", () => ws.teardown());
  }

  const bearer = (req) => (req.headers.authorization ?? "").replace(/^Bearer /, "");
  const authed = (req) => tokens.has(bearer(req));

  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => { data += c; });
    req.on("end", () => {
      const u = new URL(req.url, "http://127.0.0.1");
      const key = `${req.method} ${u.pathname}`;
      let body;
      try {
        body = !data ? undefined : (req.headers["content-type"] ?? "").includes("json")
          ? JSON.parse(data) : Object.fromEntries(new URLSearchParams(data));
      } catch { body = data; }
      calls.push({ key, headers: req.headers, body });
      const send = (status, b) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(b ?? {})); };
      if (key === "GET /.well-known/t3/environment") {
        send(200, { environmentId, label: "fake", platform: { os: "linux", arch: "x64" }, serverVersion,
          ...(protocol ? { orchestrationProtocolVersion: protocol } : {}), capabilities: {} });
      } else if (key === `POST ${ticketRoute}`) {
        if (!authed(req)) { send(401, { _tag: "EnvironmentAuthenticationError" }); return; }
        const ticket = crypto.randomUUID();
        tickets.add(ticket);
        send(200, { ticket, expiresAt: new Date(Date.now() + 60_000).toISOString() });
      } else if (key === "GET /api/auth/session") {
        send(200, authed(req) ? { authenticated: true, sessionId, expiresAt: sessionExpiresAt,
          scopes: ["orchestration:read", "orchestration:operate"] } : { authenticated: false });
      } else if (key === "GET /api/projects") {
        if (!authed(req)) { send(401, {}); return; }
        send(200, { projects: state.projects, updatedAt: new Date().toISOString() });
      } else if (key === "POST /api/projects/mutate") {
        if (!authed(req)) { send(401, {}); return; }
        if (body.type === "project.create") {
          const p = { id: body.projectId, title: body.title, workspaceRoot: body.workspaceRoot, archivedAt: null, deletedAt: null };
          state.projects.push(p);
          send(200, p);
        } else if (body.type === "project.update") {
          const p = state.projects.find((x) => x.id === body.projectId);
          if (!p) { send(404, {}); return; }
          if (body.archived === false) p.archivedAt = null;
          send(200, p);
        } else send(400, {});
      } else if (key === "POST /oauth/token") {
        if (body?.subject_token !== "pair-token-ok") { send(400, { error: "invalid_grant" }); return; }
        const access = `pair-access-${tokens.size}`;
        tokens.add(access);
        send(200, { access_token: access, issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "Bearer", expires_in: 30 * 86400, scope: body.scope });
      } else {
        send(404, { error: "not_found" });
      }
    });
  });

  server.on("upgrade", (req, socket) => {
    const u = new URL(req.url, "http://127.0.0.1");
    calls.push({ key: `UPGRADE ${u.pathname}`, query: Object.fromEntries(u.searchParams) });
    const reject = (status, text) => { socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
    if (u.pathname !== "/ws") return reject(404, "Not Found");
    if (u.searchParams.get("orchestrationProtocol") !== String(protocol)) return reject(426, "Upgrade Required");
    const ticket = u.searchParams.get("wsTicket");
    if (!tickets.has(ticket)) return reject(401, "Unauthorized");
    tickets.delete(ticket);
    const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    acceptSocket(req, socket);
  });
  const acceptSocket = accept;

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url, calls, requests, threads, rpc, tokens, state,
    thread, event, userTurn, touch,
    sockets: () => sockets.size,
    setConfig(next) {
      state.config = next;
      for (const s of configSubs) s.chunk([{ version: 1, type: "snapshot", config: next }]);
    },
    dropSockets(code = 1006) { for (const ws of [...sockets]) { ws.teardown(); ws.socket.destroy(); void code; } },
    sendRaw(text) { for (const ws of sockets) ws.raw(text); },
    close: () => new Promise((r) => {
      for (const ws of [...sockets]) { ws.teardown(); ws.socket.destroy(); }
      server.closeAllConnections?.();
      server.close(() => r());
    }),
  };
}
