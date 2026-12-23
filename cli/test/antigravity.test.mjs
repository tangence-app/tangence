// Plan mode for T3 Code threads on Antigravity: the plan file's trust boundary, the plan text without local paths, and
// a plan's life against a fake T3 server. Local paths are built at run time: no fixture names a real folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tempDir, ids } from "../testkit/index.mjs";
import { fakeT3, t3Provider, antigravityProvider } from "../testkit/fake-t3.mjs";
import { harness, claimRun } from "../testkit/runner-harness.mjs";
import { defaultConnector, saveConnector } from "../src/config.mjs";
import { PLAN_MAX_CHARS } from "../src/adapters/index.mjs";
import {
  PLAN_FILE_MAX_BYTES, antigravityDataDir, isPlanMessage, linkedPlanFiles, planMessage, readPlanFile, withoutLocalPaths,
} from "../src/adapters/antigravity.mjs";
import {
  createT3Adapter, catalogFromConfig, launchChoice, saveSession, threadIdFor, messageIdFor, DEFAULT_ORIGIN,
} from "../src/adapters/t3code.mjs";

const guardFetch = (url, init) => (String(url).startsWith(DEFAULT_ORIGIN)
  ? Promise.reject(new TypeError("fetch failed")) : fetch(url, init));
const SLOT = "s_" + "ab".repeat(6);
const CUSTOM = "my-agy"; // the owner's own instance id
const HOME = path.posix.join("/", "home", "sam");
const MAC = path.posix.join("/", "Users", "sam");

async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("waitFor timed out");
}

test("plan messages: `/plan ` first, ours or typed; another command or a mention isn't one", () => {
  assert.equal(planMessage("Do it"), "/plan Do it");
  for (const yes of ["/plan x", "/plan\nx", "/plan", "  /plan x"]) assert.equal(isPlanMessage(yes), true, yes);
  for (const no of ["/planner x", "/plan-b", "please /plan", "", null]) assert.equal(isPlanMessage(no), false, String(no));
});

test("linked plan files: absolute .md targets only, with spaces, escapes, titles and file URLs", () => {
  const f = `${HOME}/data/plan.md`;
  assert.deepEqual(linkedPlanFiles(`See [plan.md](${f}).`), [f]);
  assert.deepEqual(linkedPlanFiles(`[p](<${HOME}/my data/plan.md>) [q](file://${HOME}/my%20data/q.md "The plan")`),
    [`${HOME}/my data/plan.md`, `${HOME}/my data/q.md`]);
  assert.deepEqual(linkedPlanFiles(`[a](docs/plan.md) [b](https://example.com/plan.md) [c](//host/plan.md) [d](${HOME}/x.txt) ${f}`), []);
  assert.deepEqual(linkedPlanFiles(null), []);
});

test("the plan file: a regular .md file really inside T3 Code's Antigravity data, up to the cap; nothing else", (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const data = antigravityDataDir(path.join(dir, "t3"));
  const brain = path.join(data, "h1", "brain");
  fs.mkdirSync(brain, { recursive: true });
  const put = (file, text) => { fs.writeFileSync(file, text); return file; };
  assert.equal(readPlanFile(put(path.join(brain, "plan.md"), "# Plan"), data), "# Plan");
  assert.equal(readPlanFile(put(path.join(brain, "cap.md"), "x".repeat(PLAN_FILE_MAX_BYTES)), data).length, PLAN_FILE_MAX_BYTES);

  const secret = put(path.join(dir, "secret.md"), "secret");
  const token = put(path.join(data, "h1", "token"), "secret");
  const sibling = path.join(dir, "t3", "userdata", "providers", "antigravity-evil");
  fs.mkdirSync(sibling);
  fs.symlinkSync(secret, path.join(brain, "out.md"));
  fs.symlinkSync(token, path.join(brain, "token.md"));
  fs.symlinkSync(dir, path.join(brain, "up"));
  fs.mkdirSync(path.join(brain, "folder.md"));
  const refused = {
    outside: secret,
    "dot-dot": `${brain}/../../../../../../secret.md`,
    "a sibling folder with the same start": put(path.join(sibling, "plan.md"), "secret"),
    "a link out": path.join(brain, "out.md"),
    "a link to a file that isn't .md": path.join(brain, "token.md"),
    "a linked folder": path.join(brain, "up", "secret.md"),
    "not .md": token,
    "a folder": path.join(brain, "folder.md"),
    "too big": put(path.join(brain, "big.md"), "x".repeat(PLAN_FILE_MAX_BYTES + 1)),
    empty: put(path.join(brain, "empty.md"), " \n"),
    binary: put(path.join(brain, "bin.md"), "a\0b"),
    missing: path.join(brain, "none.md"),
  };
  for (const [what, file] of Object.entries(refused)) assert.equal(readPlanFile(file, data), null, what);
  assert.equal(readPlanFile(path.join(brain, "plan.md"), null), null);
  assert.equal(readPlanFile(path.join(brain, "plan.md"), path.join(dir, "gone")), null);
});

test("no local path: relative inside a checkout or a worktree, the last name elsewhere; routes and URLs stay", () => {
  const t3 = `${HOME}/.t3`;
  const o = { checkouts: [`${HOME}/code/app`, "/data/work/api", "/app"], homes: [HOME], t3Home: t3 };
  const cases = [
    [`Edit ${HOME}/code/app/src/a.ts:12, then`, "Edit src/a.ts:12, then"],
    [`In ${HOME}/code/app.`, "In .."],
    [`[a.ts](${HOME}/code/app/src/a.ts#L3)`, "src/a.ts"],
    [`[the file](file://${HOME}/code/app/src/a.ts)`, "the file"],
    [`[README.md](${t3}/${"worktrees"}/app/wt-1/README.md)`, "README.md"],
    [`${t3}/${"worktrees"}/app/wt-1/app/(shop)/[id]/page.tsx`, "app/(shop)/[id]/page.tsx"],
    [`${t3}/${"userdata"}/x/implementation_plan.md`, "implementation_plan.md"],
    [`${HOME}/code/app-two/x.ts`, "x.ts"],
    [`${HOME}uel/notes.md and ${HOME}`, "notes.md and ~"],
    [`${MAC}/Desktop/shot.png`, "shot.png"],
    ["/data/work/api/main.go and /data/work/web/main.go", "main.go and main.go"],
    ["`/tmp/out/log.txt`", "`log.txt`"],
    [`vscode://file${HOME}/code/app/b.ts`, "b.ts"],
    ["C:\\Users\\sam\\code\\a.ts and D:/work/b.ts", "a.ts and b.ts"],
    ["C:\\Users\\sam", "~"],
    // Left alone.
    ["GET /api/tasks/1, src/app/page.tsx, ./x, ../y, /usr/bin/env, a/b", null],
    ["https://example.com/home/a/b [docs](https://example.com/tmp/x.md) [rel](docs/x.md)", null],
    ["Ratio 1:2, 10:30, http://localhost:3000/app/x", null],
  ];
  for (const [text, want] of cases) assert.equal(withoutLocalPaths(text, o), want ?? text, text);
  assert.equal(withoutLocalPaths(null), "");
});

test("hostile plan text is handled in linear-ish time", () => {
  const n = 256 * 1024;
  const o = { checkouts: ["/data/work/api"], homes: [HOME] };
  for (const part of ["[", "[](", "[]( ", "[a](/x \"", "(", "/tmp/a(", "/tmp/a[", "~/", "C:\\", "C:/a/", "/", "file:///", "[a](<", "a".repeat(50) + "]("]) {
    const text = part.repeat(Math.ceil(n / part.length)).slice(0, n);
    const at = Date.now();
    withoutLocalPaths(text, o);
    linkedPlanFiles(text);
    assert.ok(Date.now() - at < 4000, `${JSON.stringify(part)}: ${Date.now() - at} ms`);
  }
});

test("catalog: Antigravity by its driver, whatever its name or instance id; the app sees only plan_mode", () => {
  const agy = antigravityProvider({ instanceId: CUSTOM, displayName: "Work" });
  const c = catalogFromConfig({ providers: [agy, t3Provider({ instanceId: "antigravity", showInteractionModeToggle: false }), t3Provider()] });
  assert.deepEqual(c.providers.map((p) => [p.instance_id, p.plan_mode]), [[CUSTOM, true], ["antigravity", false], ["codex", true]]);
  assert.deepEqual(Object.keys(c.providers[0]).sort(), ["autonomy", "instance_id", "models", "name", "plan_mode"]);
  const run = (id, plan_mode) => ({ kind: "batch", target: { provider_instance_id: id, plan_mode, autonomy: "edits" } });
  const pick = (cat, r) => { const x = launchChoice(cat, r); return [x.interactionMode, x.planByMessage]; };
  assert.deepEqual(pick(c, run(CUSTOM, true)), ["default", true]);
  assert.deepEqual(pick(c, run(CUSTOM, false)), ["default", false]);
  assert.deepEqual(pick(c, run("codex", true)), ["plan", false]);
  // A later T3 Code that offers its own plan toggle for Antigravity: that one is used.
  const later = catalogFromConfig({ providers: [{ ...agy, showInteractionModeToggle: true }] });
  assert.deepEqual(pick(later, run(CUSTOM, true)), ["plan", false]);
});

// ---- a plan's life ---------------------------------------------------------------------------------------------------

async function world(t) {
  const t3 = await fakeT3({ config: { providers: [t3Provider(), antigravityProvider({ instanceId: CUSTOM })] } });
  t.after(t3.close);
  const { dir, cleanup } = tempDir("tangence-agy-");
  t.after(cleanup);
  const home = path.join(dir, "tangence");
  const user = path.join(dir, "user");
  const checkout = path.join(dir, "repo");
  const brain = path.join(antigravityDataDir(path.join(user, ".t3")), "h1", "brain");
  for (const d of [user, checkout, brain]) fs.mkdirSync(d, { recursive: true });
  const env = { HOME: user, PATH: path.join(dir, "bin") };
  saveConnector(home, { ...defaultConnector({ label: "Test" }), t3: { url: t3.url },
    slots: { [SLOT]: { path: checkout, default_branch: "main" } } });
  saveSession(home, { token: "t3-session-token", session_id: "sess-1", method: "pair", environment_id: "env-test-1",
    origin: t3.url, expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(), issued_at: new Date().toISOString() });
  const adapter = () => createT3Adapter({ home, env, fetch: guardFetch, settleMs: 40, reconnectMs: [20] });
  const file = path.join(brain, "implementation_plan.md");
  const linked = `I have created the implementation plan at [implementation_plan.md](${file}).`;
  const target = { adapter: "t3_code", provider_instance_id: CUSTOM, model: "gemini-4-pro", autonomy: "edits" };
  const batch = (over = {}) => ({ id: ids.run(), kind: "batch", slot_id: SLOT, batch_id: ids.batch(),
    project_id: ids.project(), target: { ...target, plan_mode: true }, ...over });
  const cont = (id, plan_mode, pair = "c1") => batch({ id: ids.run(pair), kind: "continue",
    resume: { adapter: "t3_code", session_id: null, thread_id: id }, target: { ...target, plan_mode } });
  /** The agent's last message, then the end of turn `n`. */
  const end = (id, n, text) => {
    t3.event(id, "message.updated", { id: `${id}-a${n}`, runId: `${id}-run-${n}`, role: "assistant", text, streaming: false,
      creationSource: "provider" });
    t3.event(id, "run.updated", { id: `${id}-run-${n}`, status: "completed" });
  };
  const follow = (a, handle) => {
    const seen = [];
    const done = (async () => { for await (const ev of a.events(handle)) seen.push(ev); })();
    t.after(() => { handle.abandoned = true; return done; });
    return { seen, done };
  };
  /** A batch started in plan mode, its first turn running. */
  const planning = async (a = adapter()) => {
    const run = batch();
    const r = await a.start(run, { checkout, prompt: "Plan the batch." });
    const f = follow(a, r.handle);
    await waitFor(() => f.seen.length === 1);
    return { a, run, r, id: r.external.thread_id, ...f };
  };
  return { t3, dir, home, env, checkout, file, linked, target, batch, cont, end, follow, adapter, planning };
}

const plans = (seen) => seen.filter((e) => e.detail_code === "plan_ready").map((e) => e.plan);

test("start: `/plan ` first, T3 Code's default mode; the plan file waits in Tangence without a local path", async (t) => {
  const w = await world(t);
  const p = await w.planning();
  const [launch] = w.t3.threads.get(p.id).launches;
  assert.equal(launch.initialMessage.text, "/plan Plan the batch.");
  assert.equal(launch.interactionMode, "default");
  assert.equal(p.a.planByMessage(p.run), true);
  assert.equal(p.a.planByMessage(w.batch({ target: { provider_instance_id: "codex" } })), false);
  fs.writeFileSync(w.file, `# Plan\n\n- [a.ts](file://${w.checkout}/src/a.ts)\n- ${w.env.HOME}/notes.md\n`);
  w.end(p.id, 1, w.linked);
  await waitFor(() => p.seen.length === 2);
  assert.deepEqual([p.seen[1].status, p.seen[1].detail_code, p.seen[1].plan], ["waiting", "plan_ready",
    "# Plan\n\n- src/a.ts\n- notes.md\n"]);
});

test("the plan falls back to the last message, without paths; it is cut; a message still being written isn't a plan", async (t) => {
  const w = await world(t);
  const secret = path.join(w.dir, "secret.md");
  fs.writeFileSync(secret, "TOP SECRET");
  const p = await w.planning();
  w.end(p.id, 1, `The plan: see [secret.md](${secret}).`);
  await waitFor(() => p.seen.length === 2);
  assert.equal(p.seen[1].plan, "The plan: see secret.md.");

  fs.writeFileSync(w.file, "x".repeat(PLAN_MAX_CHARS + 50));
  w.t3.userTurn(p.id, { messageId: "m2", text: "/plan again", runId: `${p.id}-run-2`, ordinal: 2, providerInstanceId: CUSTOM });
  await waitFor(() => p.seen.length === 3);
  w.t3.event(p.id, "message.updated", { id: `${p.id}-a2`, runId: `${p.id}-run-2`, role: "assistant", text: "I have", streaming: true });
  w.t3.event(p.id, "run.updated", { id: `${p.id}-run-2`, status: "completed" });
  w.end(p.id, 2, w.linked);
  await waitFor(() => p.seen.length === 4);
  assert.equal(p.seen[3].plan, "x".repeat(PLAN_MAX_CHARS));
});

test("Approve: a normal turn, no prefix, no sourcePlanRef; the run succeeds even though the plan is still linked", async (t) => {
  const w = await world(t);
  fs.writeFileSync(w.file, "# Plan");
  const p = await w.planning();
  w.end(p.id, 1, w.linked);
  await waitFor(() => plans(p.seen).length === 1);
  const run = w.cont(p.id, false);
  const r = await p.a.start(run, { checkout: w.checkout, prompt: "Approved." });
  await p.done;
  const { dispatches } = w.t3.threads.get(p.id);
  assert.deepEqual(dispatches.map((d) => [d.type, d.text, d.sourcePlanRef]), [["message.dispatch", "Approved.", undefined]]);
  const f = w.follow(p.a, r.handle);
  await waitFor(() => f.seen.length === 1);
  w.end(p.id, 2, `Done, as in [the plan](${w.file}).`);
  await f.done;
  assert.deepEqual(f.seen.map((e) => e.status), ["running", "succeeded"]);
  // Started again after a restart: its own turn is there, though it ended; nothing is sent twice.
  const again = await w.adapter().start(run, { checkout: w.checkout, prompt: "Approved." });
  assert.equal(dispatches.length, 1);
  assert.equal(again.handle.fromOrdinal, 2);
});

test("Request changes: `/plan ` again, default mode; the revised plan waits", async (t) => {
  const w = await world(t);
  fs.writeFileSync(w.file, "# Plan v1");
  const p = await w.planning();
  w.end(p.id, 1, w.linked);
  await waitFor(() => plans(p.seen).length === 1);
  const run = w.cont(p.id, true);
  const r = await p.a.start(run, { checkout: w.checkout, prompt: "Split step 2." });
  assert.deepEqual(w.t3.threads.get(p.id).dispatches.map((d) => [d.type, d.messageId, d.text, d.sourcePlanRef]),
    [["message.dispatch", messageIdFor(run.id), "/plan Split step 2.", undefined]]);
  const f = w.follow(p.a, r.handle);
  await waitFor(() => f.seen.length === 1);
  fs.writeFileSync(w.file, "# Plan v2");
  w.end(p.id, 2, w.linked);
  await waitFor(() => plans(f.seen).length === 1);
  assert.deepEqual(plans(f.seen), ["# Plan v2"]);
});

test("the owner types in T3 Code: `/plan …` makes a new plan, T3 Code's own turn carries it on, any other turn is work", async (t) => {
  const w = await world(t);
  fs.writeFileSync(w.file, "# v1");
  const p = await w.planning();
  w.end(p.id, 1, w.linked);
  await waitFor(() => plans(p.seen).length === 1);
  const turn = (n, text, creationSource) => w.t3.userTurn(p.id, { messageId: `m${n}`, text, creationSource,
    runId: `${p.id}-run-${n}`, ordinal: n, providerInstanceId: CUSTOM });
  turn(2, "/plan smaller", "web");
  await waitFor(() => p.seen.at(-1).status === "running");
  fs.writeFileSync(w.file, "# v2");
  w.end(p.id, 2, w.linked);
  await waitFor(() => plans(p.seen).length === 2);
  turn(3, "Background task completed.", "server");
  await waitFor(() => p.seen.at(-1).status === "running");
  w.end(p.id, 3, "Nothing to add.");
  await waitFor(() => plans(p.seen).length === 3);
  assert.deepEqual(plans(p.seen), ["# v1", "# v2", "# v2"]);
  turn(4, "go ahead", "web");
  await waitFor(() => p.seen.at(-1).status === "running");
  w.end(p.id, 4, "Done.");
  await p.done;
  assert.equal(p.seen.at(-1).status, "succeeded");
});

test("cancel while the plan waits; a new connector finds the waiting plan again without a probe", async (t) => {
  const w = await world(t);
  fs.writeFileSync(w.file, "# Plan");
  const p = await w.planning();
  w.end(p.id, 1, w.linked);
  await waitFor(() => plans(p.seen).length === 1);
  p.r.handle.abandoned = true;
  await p.done;
  const b = w.adapter();
  const h = await b.reattach({ run_id: p.run.id, external: { thread_id: p.id }, status: "waiting" });
  const f = w.follow(b, h);
  await waitFor(() => f.seen.length === 1);
  assert.deepEqual(plans(f.seen), ["# Plan"]);
  await b.cancel(h);
  await f.done;
  assert.deepEqual(f.seen.at(-1), { status: "cancelled" });
});

test("a turn without the prefix, or on another provider, never waits as a plan", async (t) => {
  const w = await world(t);
  fs.writeFileSync(w.file, "# Plan");
  const a = w.adapter();
  for (const [pair, target, prompt] of [["d1", { ...w.target, plan_mode: false }, "Work."],
    ["d2", { ...w.target, provider_instance_id: "codex", model: "gpt-6.2-sol", plan_mode: false }, "/plan x"]]) {
    const r = await a.start(w.batch({ id: ids.run(pair), target }), { checkout: w.checkout, prompt });
    const f = w.follow(a, r.handle);
    await waitFor(() => f.seen.length === 1);
    w.end(r.external.thread_id, 1, w.linked);
    await f.done;
    assert.deepEqual(f.seen.map((e) => e.status), ["running", "succeeded"], pair);
  }
});

test("the runner: the prompt says the review is in Tangence, and the plan's event carries no local path", async (t) => {
  const w = await world(t);
  const a = w.adapter();
  const base = claimRun("a7");
  const run = { ...base, plan_mode: true, target: { ...base.target, ...w.target, plan_mode: true } };
  const h = harness(t, { home: w.home, claims: [{ runs: [run] }, { runs: [] }], adapters: [a], cfg: { t3: { url: w.t3.url } } });
  await a.probe(); // the connector probes before it claims
  const runner = h.make({ env: w.env });
  t.after(() => runner.stop());
  await runner.start();
  await runner.claim();
  await waitFor(() => h.posted.some((e) => e.type === "running"));
  const id = threadIdFor(run.run_id);
  const { text } = w.t3.threads.get(id).launches[0].initialMessage;
  assert.ok(text.startsWith("/plan Tangence sent you batch"));
  assert.match(text, /review your plan later, in Tangence\./);
  fs.writeFileSync(w.file, `Edit ${w.env.HOME}/x/a.ts`);
  w.end(id, 1, w.linked);
  await waitFor(() => h.posted.some((e) => e.type === "waiting"));
  const waiting = h.posted.find((e) => e.type === "waiting");
  assert.deepEqual([waiting.reason, waiting.plan], ["plan_ready", "Edit a.ts"]);
  assert.ok(!JSON.stringify(h.posted).includes(w.dir));
  assert.ok(!h.sink.lines.join("").includes("implementation_plan"));
});
