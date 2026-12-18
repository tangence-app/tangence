// Triage and cleanup read the owner's checkout itself since 2.8 (runner.mjs): no fetch and no worktree of their own,
// and the connector leaves the checkout's branch, files and index as they were. What a 2.7 connector left under
// <home>/triage/ is swept on start (triage-view.mjs). Real git repos: a bare remote and the owner's checkout parked
// on a feature branch with work in progress.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createFakeAdapter } from "../src/adapters/fake.mjs";
import { sweepViews, viewsDir } from "../src/triage-view.mjs";
import { harness, claimRun, until } from "../testkit/runner-harness.mjs";
import { tempDir, ids, assertNoCanary } from "../testkit/index.mjs";

const posix = process.platform !== "win32";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com",
  "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args],
{ cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).toString().trim();

function write(dir, file, text) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
}

/**
 * `checkout` (an existing empty folder) becomes a clone of a bare remote, parked on `feature` with a commit not
 * pushed yet, a modified file and an untracked one.
 */
function parkedCheckout(root, checkout) {
  const remote = path.join(root, "remote.git");
  git(root, "init", "--quiet", "--bare", "-b", "main", remote);
  git(root, "clone", "--quiet", remote, checkout);
  write(checkout, "app.txt", "v1\n");
  git(checkout, "add", ".");
  git(checkout, "commit", "--quiet", "-m", "v1");
  git(checkout, "push", "--quiet", "origin", "main");
  git(checkout, "switch", "--quiet", "-c", "feature");
  write(checkout, "feature.txt", "not pushed\n");
  git(checkout, "add", ".");
  git(checkout, "commit", "--quiet", "-m", "local feature");
  write(checkout, "app.txt", "my work in progress\n");
  write(checkout, "wip.txt", "untracked\n");
}

/** What the connector must never change in the owner's checkout. */
function snapshot(checkout) {
  return {
    branch: git(checkout, "symbolic-ref", "--short", "HEAD"),
    head: git(checkout, "rev-parse", "HEAD"),
    origin: git(checkout, "rev-parse", "origin/main"),
    status: git(checkout, "status", "--porcelain"),
    app: fs.readFileSync(path.join(checkout, "app.txt"), "utf8"),
    stashes: git(checkout, "stash", "list"),
  };
}

const worktrees = (checkout) => git(checkout, "worktree", "list", "--porcelain").split("\n")
  .filter((l) => l.startsWith("worktree ")).length;

/** A worktree as a 2.7 connector made one for run `runId`, with its hooks folder. */
function leftover(home, checkout, runId) {
  const dir = path.join(viewsDir(home), runId);
  fs.mkdirSync(path.join(viewsDir(home), ".no-hooks"), { recursive: true });
  git(checkout, "worktree", "add", "--quiet", "--detach", dir, "origin/main");
  return dir;
}

test("a triage and a cleanup read the owner's checkout itself: no worktree, nothing changed by the connector",
  { skip: !posix }, async (t) => {
    const fake = createFakeAdapter({ pollMs: 10 });
    const seen = [];
    const adapter = { ...fake, start: async (run, ctx) => {
      seen.push({ kind: run.kind, ctx, app: fs.readFileSync(path.join(ctx.checkout, "app.txt"), "utf8") });
      return fake.start(run, ctx);
    } };
    const triage = claimRun("7a", { kind: "triage", batch_id: null });
    const cleanup = claimRun("7b", { kind: "cleanup", batch_id: null, limits: { max_deep_checks: 3 } });
    const h = harness(t, { claims: [{ runs: [triage, cleanup] }, { runs: [] }], adapters: [adapter] });
    parkedCheckout(path.dirname(h.checkout), h.checkout);
    const before = snapshot(h.checkout);
    await h.runner.start();
    await h.runner.claim();
    await h.runner.idle();
    assert.deepEqual(seen.map((s) => s.kind).sort(), ["cleanup", "triage"]);
    for (const s of seen) {
      assert.equal(s.ctx.checkout, h.checkout, s.kind);
      assert.equal(s.ctx.workdir, undefined, `${s.kind}: no working folder of its own`);
      assert.equal(s.app, "my work in progress\n", `${s.kind}: the checkout as the owner left it`);
      assert.match(s.ctx.prompt, /You run in the owner's own checkout/, s.kind);
    }
    assert.deepEqual(snapshot(h.checkout), before, "no fetch, switch, stash or edit by the connector");
    assert.equal(worktrees(h.checkout), 1, "no worktree made");
    assert.equal(fs.existsSync(viewsDir(h.home)), false);
    assertNoCanary(h.sink.lines);
  });

test("on start, the worktrees a 2.7 connector left are removed, git forgets them, and their folder goes",
  { skip: !posix }, async (t) => {
    const h = harness(t, { claims: [{ runs: [] }] });
    parkedCheckout(path.dirname(h.checkout), h.checkout);
    const before = snapshot(h.checkout);
    const stale = [leftover(h.home, h.checkout, ids.run("8a")), leftover(h.home, h.checkout, ids.run("8b"))];
    assert.equal(worktrees(h.checkout), 3);
    await h.runner.start();
    for (const dir of stale) assert.equal(fs.existsSync(dir), false);
    assert.equal(worktrees(h.checkout), 1, "pruned");
    assert.equal(fs.existsSync(viewsDir(h.home)), false, "the hooks folder and the folder itself are gone");
    assert.deepEqual(snapshot(h.checkout), before);
    assert.ok(h.sink.events().some((e) => e.event === "triage_views_swept" && e.count === 2));
  });

test("the sweep keeps the worktree of a triage still live here", { skip: !posix },
  async (t) => {
    // A 2.7 connector's triage agent, still running when 2.8 starts: adopted, it keeps reading its worktree.
    const run = claimRun("9a", { kind: "triage", batch_id: null });
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], script: { lines: [
      { line: { type: "status", status: "running" } },
      { delay_ms: 1500, line: { type: "result", ok: true } }] } });
    parkedCheckout(path.dirname(h.checkout), h.checkout);
    const first = h.make();
    await first.start();
    await first.claim();
    await until(() => h.posted.some((p) => p.type === "running"), { what: "running" });
    first.stop();
    const live = leftover(h.home, h.checkout, run.run_id);
    const stale = leftover(h.home, h.checkout, ids.run("9b"));

    const second = h.make();
    t.after(() => second.stop());
    await second.start();
    assert.equal(second.running(), 1, "adopted");
    assert.equal(fs.existsSync(live), true, "its agent still reads there");
    assert.equal(fs.existsSync(stale), false);
    assert.equal(worktrees(h.checkout), 2);
    await second.idle();
  });

test("sweepViews: run folders only, never `keep`; prune only after a removal; nothing there, nothing done",
  { skip: !posix }, async (t) => {
    const tmp = tempDir("tangence-sweep-");
    t.after(tmp.cleanup);
    const home = path.join(tmp.dir, "home");
    const pruned = [];
    const fakeGit = async (args, { cwd }) => { pruned.push([args.join(" "), cwd]); return { ok: true }; };
    assert.equal(await sweepViews({ home, checkouts: ["/srv/someone/app"], git: fakeGit }), 0, "no folder");
    assert.deepEqual(pruned, []);

    const kept = ids.run("aa");
    for (const name of [kept, ids.run("ab"), "not-a-run", ".no-hooks"]) {
      fs.mkdirSync(path.join(viewsDir(home), name), { recursive: true });
    }
    const checkout = path.join(tmp.dir, "repo");
    fs.mkdirSync(checkout);
    const count = await sweepViews({ home, checkouts: [checkout, "/srv/someone/gone", 7], keep: new Set([kept]),
      git: fakeGit });
    assert.equal(count, 1);
    assert.deepEqual(fs.readdirSync(viewsDir(home)).sort(), [kept, "not-a-run"].sort());
    assert.deepEqual(pruned, [["worktree prune", checkout]], "only an existing checkout");

    pruned.length = 0;
    assert.equal(await sweepViews({ home, checkouts: [checkout], keep: new Set([kept]), git: fakeGit }), 0);
    assert.deepEqual(pruned, [], "nothing removed, nothing to prune");
  });
