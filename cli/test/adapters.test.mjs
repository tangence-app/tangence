import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRegistry, checkAdapter, uuidv5, cleanEvent, unavailableProbe } from "../src/adapters/index.mjs";
import { createFakeAdapter, mapFakeLine } from "../src/adapters/fake.mjs";
import { parseLines, defaultFinal, MAX_READ } from "../src/adapters/process.mjs";
import { agentEnv, isAlive } from "../src/spawn.mjs";
import { createLogger } from "../src/log.mjs";
import { tempDir, ids, logSink } from "../testkit/index.mjs";

const posix = process.platform !== "win32";

function setup(t) {
  const tmp = tempDir();
  t.after(tmp.cleanup);
  const checkout = path.join(tmp.dir, "repo");
  fs.mkdirSync(checkout);
  const runs = path.join(tmp.dir, "runs");
  fs.mkdirSync(runs);
  return { checkout, runs, dir: tmp.dir };
}

async function collect(iter) {
  const out = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

const run = (pair = "a1") => ({ id: ids.run(pair), kind: "batch", target: { adapter: "fake", autonomy: "auto" } });

test("registry: one adapter per kind, the interface checked", () => {
  const fake = createFakeAdapter();
  const reg = createRegistry([fake]);
  assert.equal(reg.get("fake"), fake);
  assert.equal(reg.get("codex"), null);
  assert.deepEqual(reg.kinds(), ["fake"]);
  assert.throws(() => reg.register(createFakeAdapter()), /twice/);
  assert.throws(() => checkAdapter({ kind: "x", probe() {} }), /start\(\) is missing/);
  assert.throws(() => checkAdapter({ kind: "Bad Kind" }), /kind/);
  assert.deepEqual(unavailableProbe("codex"), { kind: "codex", version: null, available: false, tangence_mcp: null,
    providers: [] });
});

test("uuidv5: RFC 4122 vector and stable per run", () => {
  // The DNS namespace vector from RFC 4122 errata / Python's uuid.uuid5(NAMESPACE_DNS, "python.org").
  assert.equal(uuidv5("python.org", "6ba7b810-9dad-11d1-80b4-00c04fd430c8"), "886313e1-3b8a-5372-9b90-0c9aee199e5d");
  assert.equal(uuidv5(ids.run()), uuidv5(ids.run()));
  assert.match(uuidv5(ids.run()), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("cleanEvent: statuses and codes checked, plan capped", () => {
  assert.throws(() => cleanEvent({ status: "done" }));
  assert.throws(() => cleanEvent({ status: "failed", error_code: "Not A Code" }));
  assert.equal(cleanEvent({ status: "succeeded", plan: "x".repeat(20_000) }).plan.length, 10_000);
  assert.deepEqual(cleanEvent({ status: "running", junk: 1, offset: 5 }), { status: "running", offset: 5 });
});

test("fake: probe shape (R5)", async () => {
  const p = await createFakeAdapter({ probe: { tangence_mcp: false } }).probe();
  assert.equal(p.kind, "fake");
  assert.equal(p.available, true);
  assert.equal(p.tangence_mcp, false);
  assert.deepEqual(Object.keys(p.providers[0]).sort(), ["autonomy", "instance_id", "models", "name", "plan_mode"]);
});

test("fake: start → running → succeeded, prompt on stdin, no TANGENCE_* in the agent's env", async (t) => {
  const s = setup(t);
  const fake = createFakeAdapter({ pollMs: 10 });
  const outPath = path.join(s.runs, `${ids.run()}.out`);
  const prompt = "Tangence sent you batch X.\n";
  const started = await fake.start(run(), { checkout: s.checkout, prompt, outPath,
    env: { ...process.env, TANGENCE_HOME: "/opt/should-not-leak" } });
  assert.ok(Number.isInteger(started.pid));
  assert.match(started.session_key, /^fake:[0-9a-f-]{36}$/);
  assert.deepEqual(started.external, { session_id: started.session_key.slice(5) });
  const evs = await collect(fake.events(started.handle));
  assert.deepEqual(evs.map((e) => e.status), ["running", "succeeded"]);
  assert.equal(evs.at(-1).offset, fs.statSync(outPath).size, "the final offset covers the whole output");
  const init = parseLines(fs.readFileSync(outPath, "utf8"))[0];
  assert.equal(init.prompt_sha256, crypto.createHash("sha256").update(prompt).digest("hex"));
  assert.equal(init.tangence_env, 0);
  if (posix) assert.equal(fs.statSync(outPath).mode & 0o777, 0o600);
});

test("fake: exit 1 → failed agent_exit; a failed result keeps its code; waiting and plan pass through", async (t) => {
  const s = setup(t);
  const cases = [
    [{ lines: [], exit_code: 1 }, ["running", "failed"], "agent_exit"],
    [{ lines: [{ line: { type: "result", ok: false, code: "tangence_mcp_missing" } }], exit_code: 1 },
      ["running", "failed"], "tangence_mcp_missing"],
    [{ lines: [], exit_code: 0 }, ["running", "failed"], "agent_error"],
  ];
  let i = 0;
  for (const [script, statuses, code] of cases) {
    const fake = createFakeAdapter({ pollMs: 10, script });
    const r = run(["b1", "b2", "b3"][i++]);
    const st = await fake.start(r, { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${r.id}.out`) });
    const evs = await collect(fake.events(st.handle));
    assert.deepEqual(evs.map((e) => e.status), statuses, JSON.stringify(script));
    assert.equal(evs.at(-1).error_code, code);
  }
  const fake = createFakeAdapter({ pollMs: 10, script: { lines: [
    { line: { type: "status", status: "waiting", detail_code: "plan_ready" } },
    { line: { type: "status", status: "waiting", detail_code: "plan_ready" } },
    { line: { type: "result", ok: true, plan: "1. do it" } }] } });
  const r = run("c1");
  const st = await fake.start(r, { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${r.id}.out`) });
  const evs = await collect(fake.events(st.handle));
  assert.deepEqual(evs.map((e) => [e.status, e.detail_code ?? null]),
    [["running", null], ["waiting", "plan_ready"], ["succeeded", null]], "repeats are dropped");
  assert.equal(evs.at(-1).plan, "1. do it");
});

test("fake: cancel sends SIGINT and ends cancelled; SIGTERM after the grace period", { skip: !posix }, async (t) => {
  const s = setup(t);
  const fake = createFakeAdapter({ pollMs: 10, script: { lines: [{ line: { type: "status", status: "running" } }],
    linger_ms: 30_000 } });
  const r = run("d1");
  const st = await fake.start(r, { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${r.id}.out`) });
  const it = fake.events(st.handle);
  assert.equal((await it.next()).value.status, "running");
  await fake.cancel(st.handle);
  const rest = await collect(it);
  assert.deepEqual(rest.map((e) => e.status), ["cancelled"]);

  const stubborn = createFakeAdapter({ pollMs: 10, graceMs: 100, script: { lines: [], linger_ms: 30_000,
    on_sigint: "ignore" } });
  const r2 = run("d2");
  const st2 = await stubborn.start(r2, { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${r2.id}.out`) });
  const it2 = stubborn.events(st2.handle);
  assert.equal((await it2.next()).value.status, "running");
  await stubborn.cancel(st2.handle);
  const rest2 = await collect(it2);
  assert.deepEqual(rest2.map((e) => e.status), ["cancelled"]);
  assert.equal(st2.handle.exit.signal, "SIGTERM");
});

test("fake: an agent that ignores SIGINT and SIGTERM is killed (SIGKILL) after a second grace period (#5)", { skip: !posix }, async (t) => {
  const s = setup(t);
  const deaf = createFakeAdapter({ pollMs: 10, graceMs: 100, script: { lines: [], linger_ms: 30_000,
    on_sigint: "ignore", on_sigterm: "ignore" } });
  const r = run("d3");
  const st = await deaf.start(r, { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${r.id}.out`) });
  t.after(() => { try { process.kill(-st.pid, "SIGKILL"); } catch { /* gone */ } });
  const it = deaf.events(st.handle);
  assert.equal((await it.next()).value.status, "running");
  await deaf.cancel(st.handle);
  const rest = await collect(it);
  assert.deepEqual(rest.map((e) => e.status), ["cancelled"]);
  assert.equal(st.handle.exit.signal, "SIGKILL");
});

test("fake: start reports the pid through ctx.onSpawn before it resolves (#6)", async (t) => {
  const s = setup(t);
  const fake = createFakeAdapter({ pollMs: 10 });
  const r = run("d4");
  const seen = [];
  const st = await fake.start(r, { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${r.id}.out`),
    onSpawn: (info) => seen.push(info) });
  assert.deepEqual(seen, [{ pid: st.pid, external: st.external }]);
  await collect(fake.events(st.handle));
});

test("fake: reattach tails a live pid from its offset; finish reads a dead run's output", async (t) => {
  const s = setup(t);
  const fake = createFakeAdapter({ pollMs: 10, script: { lines: [
    { line: { type: "status", status: "running" } },
    { delay_ms: 300, line: { type: "result", ok: true } }] } });
  const r = run("e1");
  const outPath = path.join(s.runs, `${r.id}.out`);
  const st = await fake.start(r, { checkout: s.checkout, prompt: "p", outPath });
  const it = fake.events(st.handle);
  const first = (await it.next()).value;
  await it.return(); // the old connector stops watching
  const record = { run_id: r.id, adapter: "fake", pid: st.pid, offset: first.offset, status: "running" };
  const fresh = createFakeAdapter({ pollMs: 10 }); // a new process would hold no child handle
  const handle = await fresh.reattach(record, { outPath });
  assert.equal(handle.child, null);
  const evs = await collect(fresh.events(handle));
  assert.equal(evs.at(-1).status, "succeeded", "an adopted run ends on its result line");
  assert.ok(!isAlive(st.pid));

  assert.deepEqual(fake.finish(record, fs.readFileSync(outPath, "utf8")), { status: "succeeded" });
  assert.equal(fake.finish(record, '{"type":"system","subtype":"init"}\n'), null);
  assert.deepEqual(fake.finish(record, '{"type":"result","ok":false,"code":"agent_error"}'),
    { status: "failed", error_code: "agent_error" });
});

test("an adopted run whose pid dies without a result line is connector_restarted", () => {
  assert.deepEqual(defaultFinal({ exit: null, cancelled: false, result: null }),
    { status: "failed", error_code: "connector_restarted" });
  assert.deepEqual(defaultFinal({ exit: { code: 0 }, cancelled: false, result: { status: "succeeded" } }),
    { status: "succeeded" });
  assert.deepEqual(defaultFinal({ exit: { code: 1 }, cancelled: false, result: { status: "succeeded" } }),
    { status: "failed", error_code: "agent_exit" });
});

test("a partial last line is read once the process has exited", async (t) => {
  const s = setup(t);
  const fake = createFakeAdapter({ pollMs: 10, script: { lines: [{ raw: '{"type":"result","ok":true}' }] } });
  const r = run("f1");
  const outPath = path.join(s.runs, `${r.id}.out`);
  const st = await fake.start(r, { checkout: s.checkout, prompt: "p", outPath });
  const evs = await collect(fake.events(st.handle));
  assert.equal(evs.at(-1).status, "succeeded");
  assert.equal(evs.at(-1).offset, fs.statSync(outPath).size);
});

test("a line longer than the read window is skipped, and the run still ends on its result", async (t) => {
  const s = setup(t);
  const sink = logSink();
  const fake = createFakeAdapter({ pollMs: 10, log: createLogger({ stream: sink.stream }), script: { lines: [
    { line: { type: "status", status: "running" } },
    { pad_bytes: MAX_READ + 4096 },
    { pad_bytes: 2 * MAX_READ + 10 },
    { delay_ms: 50, line: { type: "result", ok: false, code: "tangence_mcp_missing" } }], exit_code: 1 } });
  const r = run("f3");
  const outPath = path.join(s.runs, `${r.id}.out`);
  const st = await fake.start(r, { checkout: s.checkout, prompt: "p", outPath });
  const evs = await collect(fake.events(st.handle));
  assert.deepEqual(evs.map((e) => e.status), ["running", "failed"]);
  assert.equal(evs.at(-1).error_code, "tangence_mcp_missing", "the result after the long lines was read");
  assert.equal(evs.at(-1).offset, fs.statSync(outPath).size);
  assert.equal(st.handle.dropped, 2);
  const dropped = sink.events().filter((e) => e.event === "output_line_dropped");
  assert.deepEqual(dropped.map((e) => [e.run_id, e.code]), [[r.id, "line_too_long"], [r.id, "line_too_long"]]);
  assert.ok(!sink.lines.join("").includes("xxxx"), "never the line's content");
});

test("spawn: a missing binary rejects with spawn_failed", async (t) => {
  const s = setup(t);
  const fake = createFakeAdapter({ node: path.join(s.dir, "no-such-node") });
  const r = run("f2");
  await assert.rejects(fake.start(r, { checkout: s.checkout, prompt: "p", outPath: path.join(s.runs, `${r.id}.out`) }),
    { code: "spawn_failed" });
});

test("agentEnv drops TANGENCE_* only", () => {
  assert.deepEqual(agentEnv({ PATH: "/usr/bin", TANGENCE_HOME: "/opt/x", tangence_relay_url: "y", HOME: "/opt/h" }),
    { PATH: "/usr/bin", HOME: "/opt/h" });
});

test("mapFakeLine ignores unknown lines", () => {
  assert.equal(mapFakeLine({ type: "assistant" }), null);
});
