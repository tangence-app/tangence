// A small Effect RPC client over the global WebSocket (plan R12 step 3): the JSON frames T3 Code's own client
// speaks on `/ws`, nothing more. Requests carry a string id; the server answers with `Chunk` frames (streams; each
// one acked) and one `Exit`. A ping goes out about every 10 s; a socket silent for three pings is closed. The
// compact wire options are never asked for, and fields this client doesn't know are ignored.
//
// Frames sent:     {_tag: "Request", id, tag, payload, headers: []}, {_tag: "Ack", requestId},
//                  {_tag: "Interrupt", requestId, interruptors: []}, {_tag: "Ping"}
// Frames received: {_tag: "Chunk", requestId, values}, {_tag: "Exit", requestId, exit: {_tag: "Success", value} |
//                  {_tag: "Failure", cause}}, {_tag: "Pong"}, {_tag: "Defect", defect}, {_tag: "ClientProtocolError"}
//
// Errors are T3RpcError with a fixed `code`: `t3_not_running` (the socket didn't open), `t3_closed` (it closed
// with a request open), `t3_timeout`, `t3_protocol` (a frame or a value this client can't read, or the server's
// own decode failure), `t3_auth` (an authorization failure), `t3_failed` (any other failure the server returned;
// `tag` holds its `_tag` when it is a short name).

export class T3RpcError extends Error {
  constructor(code, { tag = null, message } = {}) {
    super(message ?? code);
    this.name = "T3RpcError";
    this.code = code;
    this.tag = tag;
  }
}

const TAG_RE = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
const AUTH_TAG_RE = /Authoriz|Unauthori|Forbidden|Scope|Credential/;
const DECODE_TAG_RE = /Schema|Parse|Decode|RpcClientError|ProtocolError/;

const realClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (id) => clearInterval(id),
};

/** The first failure in an encoded Effect Cause (any shape: a tree of Fail/Die/Interrupt, or a list of them). */
export function causeFailure(cause, depth = 0) {
  if (!cause || typeof cause !== "object" || depth > 8) return null;
  if (Array.isArray(cause)) {
    for (const c of cause) {
      const f = causeFailure(c, depth + 1);
      if (f) return f;
    }
    return null;
  }
  if (cause._tag === "Fail") return { kind: "fail", error: cause.error };
  if (cause._tag === "Die") return { kind: "die", error: cause.defect };
  if (cause._tag === "Interrupt") return { kind: "interrupt", error: null };
  for (const k of ["failures", "reasons", "left", "right", "cause"]) {
    const f = causeFailure(cause[k], depth + 1);
    if (f) return f;
  }
  return null;
}

/** The T3RpcError for an Exit's Failure. */
export function failureError(cause) {
  const f = causeFailure(cause);
  const rawTag = f?.error && typeof f.error === "object" ? f.error._tag : null;
  const tag = typeof rawTag === "string" && TAG_RE.test(rawTag) ? rawTag : null;
  if (!f || f.kind === "die") return new T3RpcError(tag && AUTH_TAG_RE.test(tag) ? "t3_auth" : "t3_protocol", { tag });
  if (f.kind === "interrupt") return new T3RpcError("t3_closed", { tag });
  if (tag && AUTH_TAG_RE.test(tag)) return new T3RpcError("t3_auth", { tag });
  if (tag && DECODE_TAG_RE.test(tag)) return new T3RpcError("t3_protocol", { tag });
  return new T3RpcError("t3_failed", { tag });
}

/**
 * Opens `url` (a WebSocket URL) and resolves a client once the socket is open. Rejects with `t3_not_running` when
 * it doesn't open within `openTimeoutMs`.
 * @returns {Promise<{request, stream, close, closed: Promise<{code: number}>, isOpen: () => boolean}>}
 */
export function connectRpc(url, {
  WebSocket = globalThis.WebSocket, pingMs = 10_000, openTimeoutMs = 10_000, clock = realClock,
} = {}) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== "function") {
      reject(new T3RpcError("t3_not_running", { message: "no WebSocket in this Node.js" }));
      return;
    }
    let ws;
    try { ws = new WebSocket(url); } catch {
      reject(new T3RpcError("t3_not_running"));
      return;
    }
    let nextId = 1;
    let open = false;
    let lastHeard = 0;
    let silentPings = 0;
    let pingTimer = null;
    const pending = new Map(); // id → {onChunk?, resolve, reject}
    let closeResolve;
    const closed = new Promise((r) => { closeResolve = r; });

    const openTimer = clock.setTimeout(() => {
      if (open) return;
      try { ws.close(); } catch { /* not open yet */ }
      fail(new T3RpcError("t3_not_running"), 1006);
      reject(new T3RpcError("t3_not_running"));
    }, openTimeoutMs);

    function send(frame) {
      if (!open) return false;
      try { ws.send(JSON.stringify(frame)); return true; } catch { return false; }
    }

    let ended = false;
    function fail(err, code = 1006) {
      if (ended) return;
      ended = true;
      open = false;
      if (pingTimer) clock.clearInterval(pingTimer);
      clock.clearTimeout(openTimer);
      for (const p of pending.values()) p.reject(err);
      pending.clear();
      closeResolve({ code });
    }

    function onFrame(frame) {
      if (!frame || typeof frame !== "object" || typeof frame._tag !== "string") {
        throw new T3RpcError("t3_protocol");
      }
      const p = frame.requestId != null ? pending.get(String(frame.requestId)) : null;
      switch (frame._tag) {
        case "Chunk": {
          if (!Array.isArray(frame.values)) throw new T3RpcError("t3_protocol");
          if (!p) return;
          send({ _tag: "Ack", requestId: String(frame.requestId) });
          if (p.onChunk) for (const v of frame.values) p.onChunk(v);
          return;
        }
        case "Exit": {
          if (!p) return;
          pending.delete(String(frame.requestId));
          const exit = frame.exit;
          if (exit?._tag === "Success") p.resolve(exit.value);
          else if (exit?._tag === "Failure") p.reject(failureError(exit.cause));
          else p.reject(new T3RpcError("t3_protocol"));
          return;
        }
        case "Defect":
        case "ClientProtocolError":
          throw new T3RpcError("t3_protocol");
        default:
          return; // Pong, and frames this client doesn't know
      }
    }

    ws.addEventListener("open", () => {
      open = true;
      lastHeard = Date.now();
      clock.clearTimeout(openTimer);
      pingTimer = clock.setInterval(() => {
        silentPings = Date.now() - lastHeard >= pingMs ? silentPings + 1 : 0;
        if (silentPings >= 3) {
          try { ws.close(4000, "silent"); } catch { /* closing */ }
          fail(new T3RpcError("t3_timeout"), 4000);
          return;
        }
        send({ _tag: "Ping" });
      }, pingMs);
      resolve(client);
    });
    ws.addEventListener("message", (ev) => {
      lastHeard = Date.now();
      silentPings = 0;
      if (typeof ev.data !== "string") return;
      try {
        onFrame(JSON.parse(ev.data));
      } catch {
        try { ws.close(1002, "protocol"); } catch { /* closing */ }
        fail(new T3RpcError("t3_protocol"), 1002);
      }
    });
    ws.addEventListener("close", (ev) => {
      const wasOpen = open;
      fail(new T3RpcError(wasOpen ? "t3_closed" : "t3_not_running"), Number.isInteger(ev?.code) ? ev.code : 1006);
      if (!wasOpen) reject(new T3RpcError("t3_not_running"));
    });
    ws.addEventListener("error", () => { /* the close event follows */ });

    function start(tag, payload, onChunk, timeoutMs) {
      const id = String(nextId++);
      let timer = null;
      const promise = new Promise((res, rej) => {
        if (!open) { rej(new T3RpcError("t3_closed")); return; }
        const done = (fn) => (v) => { if (timer) clock.clearTimeout(timer); fn(v); };
        pending.set(id, { onChunk, resolve: done(res), reject: done(rej) });
        if (timeoutMs) {
          timer = clock.setTimeout(() => {
            if (!pending.has(id)) return;
            pending.delete(id);
            send({ _tag: "Interrupt", requestId: id, interruptors: [] });
            rej(new T3RpcError("t3_timeout"));
          }, timeoutMs);
        }
        if (!send({ _tag: "Request", id, tag, payload: payload ?? {}, headers: [] })) {
          pending.delete(id);
          rej(new T3RpcError("t3_closed"));
        }
      });
      return { id, promise };
    }

    const client = {
      /** One request; resolves the Exit's value. */
      request(tag, payload, { timeoutMs = 30_000 } = {}) {
        return start(tag, payload, null, timeoutMs).promise;
      },
      /**
       * A streaming request: `onValue` gets each value as it comes (acked). Returns `{done, cancel}`: `done` settles
       * with the stream's Exit; `cancel()` interrupts it.
       */
      stream(tag, payload, onValue) {
        const { id, promise } = start(tag, payload, onValue, 0);
        return {
          done: promise,
          cancel() {
            const p = pending.get(id);
            if (!p) return;
            pending.delete(id);
            send({ _tag: "Interrupt", requestId: id, interruptors: [] });
            p.resolve(undefined);
          },
        };
      },
      close() {
        try { ws.close(1000, "done"); } catch { /* closing */ }
        fail(new T3RpcError("t3_closed"), 1000);
      },
      closed,
      isOpen: () => open,
    };
  });
}
