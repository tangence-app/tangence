import { test } from "node:test";
import assert from "node:assert/strict";
import { createApi, ApiError, PATHS, errorFor, resolveRelayUrl, withRetry, DEFAULT_RELAY_URL } from "../src/api.mjs";
import { fakeFetch, fakeServer, ids, logSink } from "../testkit/index.mjs";
import { createLogger } from "../src/log.mjs";

const token = ids.token();

test("paths: 03's proxy allowlist", () => {
  assert.equal(PATHS.ticket, "/machine/ticket");
  assert.equal(PATHS.capabilities, "/machine/capabilities");
  assert.equal(PATHS.branches, "/machine/branches");
  assert.equal(PATHS.me, "/machine/me");
  assert.equal(PATHS.claim, "/machine/runs/claim");
  assert.equal(PATHS.events(ids.run()), `/machine/runs/${ids.run()}/events`);
  assert.equal(DEFAULT_RELAY_URL, "https://relay.tangence.app");
});

test("authenticated calls send the bearer token; pairing calls don't", async () => {
  const fetch = fakeFetch({
    "POST /machine/ticket": { body: { ticket: "t", ws_url: "wss://relay.tangence.app/ws", expires_at: "x" } },
    "POST /machine/pairings": { body: { pairing_id: "p" } },
    "DELETE /machine/me": { status: 204 },
  });
  const api = createApi({ token, fetch });
  assert.equal((await api.ticket()).ticket, "t");
  assert.equal(fetch.calls[0].headers.authorization, `Bearer ${token}`);
  await api.startPairing({ label_hint: "Linux" });
  assert.equal(fetch.calls[1].headers.authorization, undefined);
  assert.equal(await api.unpair(), null);
});

test("no token: authenticated calls refuse before the network", async () => {
  const fetch = fakeFetch({});
  await assert.rejects(createApi({ fetch }).ticket(), { code: "not_paired" });
  assert.equal(fetch.calls.length, 0);
});

test("errors map to codes; 401 marks revoked once", async () => {
  let revoked = [];
  const fetch = fakeFetch({
    "GET /machine/me": { status: 401, body: { detail: { code: "machine_revoked", message: "m" } } },
    "POST /machine/ticket": { status: 401, body: { detail: { code: "invalid_token" } } },
    "PUT /machine/capabilities": { status: 422, body: { detail: { code: "invalid_capabilities" } } },
    "POST /machine/runs/claim": [{ status: 502, body: { error: "origin_unreachable" } },
      { status: 504, body: { error: "origin_timeout" } }, { status: 503, body: { error: "relay_not_configured" } }],
  });
  const api = createApi({ token, fetch, onRevoked: (c) => revoked.push(c) });
  await assert.rejects(api.me(), (e) => e instanceof ApiError && e.code === "machine_revoked" && e.revoked && !e.retryable);
  await assert.rejects(api.ticket(), { code: "invalid_token", revoked: true });
  assert.deepEqual(revoked, ["machine_revoked"], "onRevoked fires once");
  await assert.rejects(api.putCapabilities({}), { code: "invalid_capabilities", retryable: false, status: 422 });
  await assert.rejects(api.claim({ max: 1, active: [] }), { code: "origin_unreachable", retryable: true, status: 502 });
  await assert.rejects(api.claim({ max: 1, active: [] }), { code: "origin_timeout", retryable: true, status: 504 });
  await assert.rejects(api.claim({ max: 1, active: [] }), { code: "relay_not_configured", retryable: true });
});

test("errorFor: odd bodies fall back to http_<status>; 429 keeps Retry-After", () => {
  assert.equal(errorFor(500, "<html>").code, "http_500");
  assert.equal(errorFor(400, { detail: "Could not validate credentials" }).code, "http_400");
  assert.equal(errorFor(400, { detail: { code: "Has Spaces" } }).code, "http_400");
  const e = errorFor(429, { detail: { code: "rate_limited" } }, { retryAfter: "7" });
  assert.equal(e.retryable, true);
  assert.equal(e.retryAfterMs, 7000);
  assert.equal(errorFor(401, {}, { authed: false }).revoked, false);
});

test("network failure and timeout are retryable", async () => {
  const api = createApi({ token, fetch: async () => { throw new TypeError("fetch failed"); } });
  await assert.rejects(api.me(), { code: "network", retryable: true });
  const slow = createApi({ token, timeoutMs: 20, fetch: (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => reject(init.signal.reason));
  }) });
  await assert.rejects(slow.me(), { code: "timeout", retryable: true });
});

test("a real HTTP round trip on loopback, with a 15 s default timeout", async (t) => {
  const srv = await fakeServer({
    "POST /machine/runs/claim": (req) => ({ body: { runs: [], echo: req.body, auth: req.headers.authorization } }),
  });
  t.after(srv.close);
  const api = createApi({ relayUrl: srv.url, token });
  const out = await api.claim({ max: 2, active: [ids.run()] });
  assert.deepEqual(out.echo, { max: 2, active: [ids.run()] });
  assert.equal(out.auth, `Bearer ${token}`);
});

test("postEvent refuses a malformed run id", async () => {
  const api = createApi({ token, fetch: fakeFetch({}) });
  await assert.rejects(api.postEvent("../../me", {}), { code: "bad_run_id" });
});

test("relay URL: https anywhere, http only on loopback, the env wins", () => {
  assert.equal(resolveRelayUrl({ env: {} }), "https://relay.tangence.app");
  assert.equal(resolveRelayUrl({ env: { TANGENCE_RELAY_URL: "http://127.0.0.1:8604/" } }), "http://127.0.0.1:8604");
  assert.throws(() => resolveRelayUrl({ env: { TANGENCE_RELAY_URL: "http://relay.example.com" } }), { code: "bad_relay_url" });
  assert.throws(() => createApi({ relayUrl: "ftp://x" }), { code: "bad_relay_url" });
});

test("withRetry: retries retryable errors with bounded jitter, stops on others", async () => {
  const sleeps = [];
  let n = 0;
  const out = await withRetry(async () => {
    n++;
    if (n < 4) throw new ApiError("origin_unreachable", { status: 502, retryable: true });
    return "ok";
  }, { random: () => 1, sleep: async (ms) => sleeps.push(ms) });
  assert.equal(out, "ok");
  assert.deepEqual(sleeps, [500, 1000, 2000]);
  await assert.rejects(withRetry(async () => { throw new ApiError("invalid_capabilities", { status: 422 }); },
    { sleep: async () => assert.fail("no sleep") }), { code: "invalid_capabilities" });
  let tries = 0;
  await assert.rejects(withRetry(async () => { tries++; throw new ApiError("network", { retryable: true }); },
    { attempts: 3, sleep: async () => {} }), { code: "network" });
  assert.equal(tries, 3);
});

test("api errors log codes and statuses, never the token or the URL", async () => {
  const sink = logSink();
  const api = createApi({ token, log: createLogger({ stream: sink.stream }),
    fetch: fakeFetch({ "GET /machine/me": { status: 401, body: { detail: { code: "invalid_token" } } } }) });
  await assert.rejects(api.me());
  assert.equal(sink.lines.length, 1);
  const line = sink.events()[0];
  assert.equal(line.event, "api_error");
  assert.equal(line.code, "invalid_token");
  assert.equal(line.http_status, 401);
  assert.ok(!sink.lines[0].includes(token) && !sink.lines[0].includes("relay.tangence.app"));
});
