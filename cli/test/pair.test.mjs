import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { pair, PairError, verifyUrl, isDesktopSession, terminalSafe, openBrowser, terminalConfirm } from "../src/pair.mjs";
import { createApi } from "../src/api.mjs";
import { loadCredentials, loadConnector, paths } from "../src/config.mjs";
import { createLogger } from "../src/log.mjs";
import { fakeServer, tempDir, ids, logSink, assertNoCanary } from "../testkit/index.mjs";

const token = ids.token();
const machineId = ids.machine();
const START = {
  pairing_id: "mp_" + "ab".repeat(12), user_code: "ABCD-EFGH", poll_secret: "cd".repeat(32),
  verify_url: "https://tangence.app/connect/machine?code=ABCD-EFGH", interval: 3,
  expires_at: "2026-12-08T10:10:00Z",
};
const APPROVED = { status: "approved", machine_id: machineId, token, label: "Linux", account_email: "m•••@g•••.com" };

async function setup(t, poll, { answer = true, isTTY = true, onDelete, confirm } = {}) {
  const srv = await fakeServer({
    "POST /machine/pairings": { status: 201, body: START },
    "POST /machine/pairings/poll": poll,
    "DELETE /machine/me": (req) => { onDelete?.(req); return { status: 204 }; },
  });
  const home = tempDir();
  t.after(async () => { await srv.close(); home.cleanup(); });
  const out = [];
  const questions = [];
  const sleeps = [];
  const sink = logSink();
  const opened = [];
  const run = () => pair({
    api: createApi({ relayUrl: srv.url }), home: home.dir, cliVersion: "2.1.0", platform: "linux", arch: "x64",
    env: {}, io: { isTTY, out: (l) => out.push(l), confirm: confirm ?? (async (q) => { questions.push(q); return answer; }) },
    sleep: async (ms) => { sleeps.push(ms); }, now: () => Date.parse("2026-12-08T10:00:00Z"),
    open: (u) => { opened.push(u); return true; }, log: createLogger({ stream: sink.stream }),
  });
  return { srv, home: home.dir, out, questions, sleeps, sink, opened, run };
}

test("approved: shows the code and link, polls every interval, confirms the account, saves 0600", async (t) => {
  const s = await setup(t, [{ body: { status: "pending", interval: 3 } }, { body: { status: "pending", interval: 5 } },
    { body: APPROVED }]);
  const res = await s.run();
  assert.deepEqual(res, { machine_id: machineId, label: "Linux", account_email: "m•••@g•••.com" });
  const text = s.out.join("\n");
  assert.match(text, /ABCD-EFGH/);
  assert.match(text, /https:\/\/tangence\.app\/connect\/machine\?code=ABCD-EFGH/);
  assert.deepEqual(s.sleeps, [3000, 3000, 5000], "polls after the interval, then the server's new interval");
  assert.deepEqual(s.questions, ["Pair this machine to m•••@g•••.com? [y/N] "]);
  const start = s.srv.calls[0];
  assert.deepEqual(start.body, { label_hint: "Linux", platform: { os: "linux", arch: "x64" }, cli_version: "2.1.0" });
  assert.equal(start.headers.authorization, undefined);
  const poll = s.srv.calls[1];
  assert.deepEqual(poll.body, { pairing_id: START.pairing_id, poll_secret: START.poll_secret });
  const creds = loadCredentials(s.home);
  assert.equal(creds.token, token);
  assert.equal(creds.machine_id, machineId);
  assert.equal(creds.relay_url, s.srv.url);
  assert.equal(loadConnector(s.home).label, "Linux");
  if (process.platform !== "win32") assert.equal(fs.statSync(paths(s.home).credentials).mode & 0o777, 0o600);
  assert.deepEqual(s.opened, [], "no display and no desktop: no browser");
  assertNoCanary(s.sink.lines);
  for (const line of s.sink.lines) {
    assert.ok(!line.includes(token) && !line.includes("ABCD") && !line.includes(START.poll_secret), line);
  }
});

test("\"no\" at the confirmation saves nothing and removes the machine from that account", async (t) => {
  let deletedWith = null;
  const s = await setup(t, { body: APPROVED }, { answer: false, onDelete: (req) => { deletedWith = req.headers.authorization; } });
  await assert.rejects(s.run(), (e) => e instanceof PairError && e.code === "declined");
  assert.equal(loadCredentials(s.home), null);
  assert.ok(!fs.existsSync(paths(s.home).credentials));
  assert.ok(!fs.existsSync(paths(s.home).connector));
  assert.equal(deletedWith, `Bearer ${token}`);
});

test("denied", async (t) => {
  const s = await setup(t, [{ body: { status: "pending", interval: 3 } }, { body: { status: "denied" } }]);
  await assert.rejects(s.run(), { code: "denied" });
  assert.equal(loadCredentials(s.home), null);
  assert.deepEqual(s.questions, []);
});

test("expired, by status or by a 404 on the poll", async (t) => {
  const a = await setup(t, { body: { status: "expired" } });
  await assert.rejects(a.run(), { code: "expired" });
  const b = await setup(t, { status: 404, body: { detail: { code: "pairing_not_found" } } });
  await assert.rejects(b.run(), { code: "expired" });
  assert.equal(loadCredentials(b.home), null);
});

test("refuses without a terminal, before any request", async (t) => {
  const s = await setup(t, { body: APPROVED }, { isTTY: false });
  await assert.rejects(s.run(), { code: "no_tty" });
  assert.equal(s.srv.calls.length, 0);
});

test("retryable poll errors keep polling; 429 slows down", async (t) => {
  const s = await setup(t, [{ status: 502, body: { error: "origin_unreachable" } },
    { status: 429, body: { detail: { code: "rate_limited" } } }, { body: APPROVED }]);
  await s.run();
  assert.deepEqual(s.sleeps, [3000, 3000, 6000]);
});

test("a token of the wrong shape is refused", async (t) => {
  const s = await setup(t, { body: { ...APPROVED, token: "nope" } });
  await assert.rejects(s.run(), { code: "bad_response" });
  assert.equal(loadCredentials(s.home), null);
});

test("verifyUrl keeps tangence.app or loopback links only", () => {
  assert.equal(verifyUrl("ABCD-EFGH"), "https://tangence.app/connect/machine?code=ABCD-EFGH");
  assert.equal(verifyUrl("ABCD-EFGH", "https://evil.example/connect"), "https://tangence.app/connect/machine?code=ABCD-EFGH");
  assert.equal(verifyUrl("ABCD-EFGH", "http://127.0.0.1:3504/connect/machine?code=ABCD-EFGH"),
    "http://127.0.0.1:3504/connect/machine?code=ABCD-EFGH");
});

test("desktop detection: never over SSH; Linux needs a display", () => {
  assert.equal(isDesktopSession({ env: { DISPLAY: ":0" }, platform: "linux" }), true);
  assert.equal(isDesktopSession({ env: { WAYLAND_DISPLAY: "wayland-0" }, platform: "linux" }), true);
  assert.equal(isDesktopSession({ env: {}, platform: "linux" }), false);
  assert.equal(isDesktopSession({ env: { DISPLAY: ":0", SSH_CONNECTION: "x" }, platform: "linux" }), false);
  assert.equal(isDesktopSession({ env: {}, platform: "darwin" }), true);
  assert.equal(isDesktopSession({ env: { SSH_TTY: "/dev/pts/1" }, platform: "darwin" }), false);
});

test("openBrowser spawns without a shell", () => {
  const calls = [];
  const spawn = (bin, args, opts) => { calls.push([bin, args, opts]); return { on() {}, unref() {} }; };
  openBrowser("https://tangence.app/x", { platform: "darwin", spawn });
  openBrowser("https://tangence.app/x", { platform: "linux", spawn });
  assert.deepEqual(calls.map((c) => c[0]), ["open", "xdg-open"]);
  assert.ok(calls.every((c) => !c[2].shell));
});

test("terminalSafe strips control characters", () => {
  assert.equal(terminalSafe("a\u001b[31mb‮c"), "a[31mbc");
});

test("a desktop session opens the browser", async (t) => {
  const s = await setup(t, { body: APPROVED });
  const srvUrl = s.srv.url;
  const opened = [];
  await pair({
    api: createApi({ relayUrl: srvUrl }), home: path.join(s.home, "h2"), cliVersion: "2.1.0", platform: "darwin",
    arch: "arm64", env: {}, io: { isTTY: true, out() {}, confirm: async () => true }, sleep: async () => {},
    now: () => Date.parse("2026-12-08T10:00:00Z"), // START expires at 10:10 that day: a fixed clock, as above
    open: (u) => { opened.push(u); return true; },
  });
  assert.deepEqual(opened, [START.verify_url]);
});

test("Ctrl+C, end of input or an error at the confirmation declines too, and removes the machine (#14)", async (t) => {
  for (const confirm of [async () => { throw Object.assign(new Error("closed"), { code: "ABORT_ERR" }); },
    async () => undefined, async () => "yes"]) {
    let deletedWith = null;
    const s = await setup(t, { body: APPROVED }, { confirm, onDelete: (req) => { deletedWith = req.headers.authorization; } });
    await assert.rejects(s.run(), (e) => e instanceof PairError && e.code === "declined");
    assert.equal(loadCredentials(s.home), null);
    assert.equal(deletedWith, `Bearer ${token}`);
  }
});

test("terminalConfirm: y/yes is a yes; end of input and SIGINT resolve false and leave no listener (#14)", async () => {
  const ask = async (feed) => {
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    const signals = new EventEmitter();
    const p = terminalConfirm("ok? ", { input, output, signals });
    await new Promise((r) => setImmediate(r));
    feed({ input, signals });
    const answer = await p;
    assert.equal(signals.listenerCount("SIGINT"), 0);
    return answer;
  };
  assert.equal(await ask(({ input }) => input.write("yes\n")), true);
  assert.equal(await ask(({ input }) => input.write(" Y \n")), true);
  assert.equal(await ask(({ input }) => input.write("\n")), false);
  assert.equal(await ask(({ input }) => input.end()), false, "end of input");
  assert.equal(await ask(({ signals }) => signals.emit("SIGINT")), false, "Ctrl+C");
});
