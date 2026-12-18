// A triage run reads origin/<default branch> as of the run, in a worktree of its own; the checkout's branch, files
// and index stay as they were (triage-view.mjs, runner.mjs). Real git repos: a bare remote, the owner's checkout
// parked on an old branch with work in progress, and a newer default branch pushed from elsewhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createFakeAdapter } from "../src/adapters/fake.mjs";
import { openView, closeView, sweepViews, viewPath, viewsDir } from "../src/triage-view.mjs";
import { harness, claimRun, SLOT } from "../testkit/runner-harness.mjs";
import { tempDir, ids, assertNoCanary } from "../testkit/index.mjs";
import { loadConnector, saveConnector } from "../src/config.mjs";

const posix = process.platform !== "win32";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com",
  "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args],
{ cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).toString().trim();

function write(dir, file, text) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
}

/**
 * `checkout` (an existing empty folder) becomes a clone of a bare remote, parked on `old-feature` (Dec 13's code)
 * with a modified file and an untracked one. Then main moves on in another clone: `app.txt` "new", `NEW.md`, and a
 * feature branch `feat/live`. The checkout hasn't fetched any of it.
 */
function parkedCheckout(root, checkout) {
  const remote = path.join(root, "remote.git");
  git(root, "init", "--quiet", "--bare", "-b", "main", remote);
  git(root, "clone", "--quiet", remote, checkout);
  write(checkout, "app.txt", "old\n");
  git(checkout, "add", ".");
  git(checkout, "commit", "--quiet", "-m", "v1");
  git(checkout, "push", "--quiet", "origin", "main");
  git(checkout, "remote", "set-head", "origin", "main");
  git(checkout, "switch", "--quiet", "-c", "old-feature");
  write(checkout, "feature.txt", "dec 13\n");
  git(checkout, "add", ".");
  git(checkout, "commit", "--quiet", "-m", "old feature");
  write(checkout, "app.txt", "my work in progress\n");
  write(checkout, "wip.txt", "untracked\n");

  const other = path.join(root, "other");
  git(root, "clone", "--quiet", remote, other);
  write(other, "app.txt", "new\n");
  write(other, "NEW.md", "landed on main after the checkout's last fetch\n");
  git(other, "add", ".");
  git(other, "commit", "--quiet", "-m", "v2");
  git(other, "push", "--quiet", "origin", "main");
  git(other, "switch", "--quiet", "-c", "feat/live");
  write(other, "live.txt", "in flight\n");
  git(other, "add", ".");
  git(other, "commit", "--quiet", "-m", "live feature");
  git(other, "push", "--quiet", "origin", "feat/live");
  return { remote, main: git(other, "rev-parse", "main") };
}

/** What must never change in the owner's checkout. */
function snapshot(checkout) {
  return {
    branch: git(checkout, "symbolic-ref", "--short", "HEAD"),
    head: git(checkout, "rev-parse", "HEAD"),
    status: git(checkout, "status", "--porcelain"),
    app: fs.readFileSync(path.join(checkout, "app.txt"), "utf8"),
    wip: fs.readFileSync(path.join(checkout, "wip.txt"), "utf8"),
    stashes: git(checkout, "stash", "list"),
  };
}

const worktrees = (checkout) => git(checkout, "worktree", "list", "--porcelain").split("\n")
  .filter((l) => l.startsWith("worktree ")).length;

/** The fake adapter, recording what each start saw in its working folder (while it exists). */
function spyAdapter(kind = "fake", script) {
  const fake = createFakeAdapter({ kind, pollMs: 10, script });
  const seen = [];
  const adapter = {
    ...fake,
    start: async (run, ctx) => {
      const at = (...a) => { try { return git(ctx.workdir, ...a); } catch { return null; } };
      seen.push({
        run_id: run.id, kind: run.kind, checkout: ctx.checkout, workdir: ctx.workdir, prompt: ctx.prompt,
        app: fs.readFileSync(path.join(ctx.workdir, "app.txt"), "utf8"),
        hasNew: fs.existsSync(path.join(ctx.workdir, "NEW.md")),
        head: at("rev-parse", "HEAD"), detached: at("symbolic-ref", "--quiet", "HEAD") === null,
        remotes: at("branch", "-r"), at: Date.now(),
      });
      return fake.start(run, ctx);
    },
  };
  return { adapter, seen };
}

const triageRun = (pair, over = {}) => claimRun(pair, { kind: "triage", batch_id: null, ...over });

test("a triage on a checkout parked on an old branch reads origin/<default> as of the run; the checkout is untouched",
  { skip: !posix }, async (t) => {
    const { adapter, seen } = spyAdapter();
    const run = triageRun("7a");
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [adapter] });
    const { main } = parkedCheckout(path.dirname(h.checkout), h.checkout);
    // A post-checkout hook in the owner's repo never runs for the triage's worktree.
    write(h.checkout, ".git/hooks/post-checkout", `#!/bin/sh\ntouch "${path.join(h.home, "HOOK-RAN")}"\n`);
    fs.chmodSync(path.join(h.checkout, ".git/hooks/post-checkout"), 0o755);
    const before = snapshot(h.checkout);
    assert.equal(git(h.checkout, "rev-parse", "origin/main") === main, false, "the checkout hasn't fetched v2");

    await h.runner.start();
    await h.runner.claim();
    await h.runner.idle();

    assert.equal(seen.length, 1);
    const s = seen[0];
    assert.equal(s.checkout, h.checkout, "the adapter still gets the owner's checkout (MCP config, T3 project)");
    assert.equal(s.workdir, viewPath(h.home, run.run_id), "the agent works in the run's worktree");
    assert.equal(s.app, "new\n", "origin/main as of the run, not the checkout's branch or files");
    assert.ok(s.hasNew);
    assert.equal(s.head, main);
    assert.ok(s.detached, "a detached HEAD: no branch made for it");
    assert.match(s.remotes, /origin\/feat\/live/, "the fetched feature branches are visible");
    assert.match(s.prompt, /read-only copy of `origin\/main`, the default branch, fetched for this run/);
    assert.equal(h.posted.at(-1).type, "succeeded");

    assert.deepEqual(snapshot(h.checkout), before, "branch, HEAD, files, index and stashes as they were");
    assert.equal(git(h.checkout, "rev-parse", "origin/main"), main, "only the remote refs moved (the fetch)");
    assert.equal(fs.existsSync(s.workdir), false, "the worktree is removed after the run");
    assert.equal(worktrees(h.checkout), 1, "and git forgot it");
    assert.equal(fs.existsSync(path.join(h.home, "HOOK-RAN")), false, "no hook ran");
    const events = h.sink.events();
    assert.ok(events.some((e) => e.event === "triage_fetch" && e.code === "ok"));
    assert.ok(events.some((e) => e.event === "triage_view" && e.code === "ready"));
    assert.ok(events.some((e) => e.event === "triage_view_removed" && e.run_id === run.run_id));
    assertNoCanary(h.sink.lines);
  });

test("a failed fetch never fails the run: it reads origin/<default> as last fetched, and says so", { skip: !posix },
  async (t) => {
    const { adapter, seen } = spyAdapter();
    const h = harness(t, { claims: [{ runs: [triageRun("7b")] }, { runs: [] }], adapters: [adapter] });
    parkedCheckout(path.dirname(h.checkout), h.checkout);
    git(h.checkout, "remote", "set-url", "origin", path.join(path.dirname(h.checkout), "gone.git"));
    await h.runner.start();
    await h.runner.claim();
    await h.runner.idle();
    assert.equal(seen.length, 1);
    assert.equal(seen[0].app, "old\n", "origin/main as last fetched");
    assert.match(seen[0].prompt, /as last fetched \(this run's fetch failed\)/);
    assert.ok(h.sink.events().some((e) => e.event === "triage_fetch" && e.code === "git_error"));
    assert.equal(h.posted.at(-1).type, "succeeded");
    assert.equal(worktrees(h.checkout), 1);
  });

test("no remote default branch: the triage reads the checkout as before (no worktree)", { skip: !posix }, async (t) => {
  const { adapter, seen } = spyAdapter();
  const h = harness(t, { claims: [{ runs: [triageRun("7c")] }, { runs: [] }], adapters: [adapter] });
  parkedCheckout(path.dirname(h.checkout), h.checkout);
  const cfg = loadConnector(h.home);
  saveConnector(h.home, { ...cfg, slots: { [SLOT]: { ...cfg.slots[SLOT], default_branch: "trunk" } } });
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  assert.equal(seen[0].workdir, h.checkout);
  assert.equal(seen[0].app, "my work in progress\n");
  assert.doesNotMatch(seen[0].prompt, /read-only copy/);
  assert.ok(h.sink.events().some((e) => e.event === "triage_view" && e.code === "no_remote_ref"));
  assert.equal(h.posted.at(-1).type, "succeeded");
});

test("a batch run is unchanged: the owner's checkout, no fetch, no worktree", { skip: !posix }, async (t) => {
  const { adapter, seen } = spyAdapter();
  const h = harness(t, { claims: [{ runs: [claimRun("7d")] }, { runs: [] }], adapters: [adapter] });
  parkedCheckout(path.dirname(h.checkout), h.checkout);
  const before = git(h.checkout, "rev-parse", "origin/main");
  await h.runner.start();
  await h.runner.claim();
  await h.runner.idle();
  assert.equal(seen[0].workdir, h.checkout);
  assert.equal(seen[0].app, "my work in progress\n");
  assert.equal(git(h.checkout, "rev-parse", "origin/main"), before, "not fetched");
  assert.ok(!h.sink.events().some((e) => e.event.startsWith("triage_")));
  assert.equal(fs.existsSync(viewsDir(h.home)), false);
});

test("one headless run per checkout still holds: a triage waits for the batch in its checkout, then reads its worktree",
  { skip: !posix }, async (t) => {
    const slow = { lines: [{ delay_ms: 20, line: { type: "status", status: "running" } },
      { delay_ms: 300, line: { type: "result", ok: true } }], exit_code: 0 };
    const quick = { lines: [{ delay_ms: 10, line: { type: "result", ok: true } }], exit_code: 0 };
    const { adapter, seen } = spyAdapter("claude_code", (run) => (run.kind === "batch" ? slow : quick));
    const target = { ...claimRun("7e").target, adapter: "claude_code" };
    const batch = claimRun("7e", { target });
    const triage = triageRun("7f", { target });
    const h = harness(t, { claims: [{ runs: [batch, triage] }, { runs: [] }], adapters: [adapter] });
    parkedCheckout(path.dirname(h.checkout), h.checkout);
    await h.runner.start();
    await h.runner.claim();
    await h.runner.idle();
    assert.deepEqual(seen.map((s) => s.kind), ["batch", "triage"]);
    assert.ok(h.sink.events().some((e) => e.event === "run_held" && e.run_id === triage.run_id));
    const batchEnd = h.sink.events().find((e) => e.event === "run_finished" && e.run_id === batch.run_id);
    assert.ok(batchEnd && Date.parse(batchEnd.time) <= seen[1].at, "the triage started after the batch ended");
    assert.equal(seen[0].workdir, h.checkout);
    assert.equal(seen[1].workdir, viewPath(h.home, triage.run_id));
    assert.equal(seen[1].app, "new\n");
    assert.equal(worktrees(h.checkout), 1);
  });

test("on start, worktrees no agent reads any more are removed and git forgets them", { skip: !posix }, async (t) => {
  const h = harness(t, { claims: [{ runs: [] }] });
  parkedCheckout(path.dirname(h.checkout), h.checkout);
  const stale = viewPath(h.home, ids.run("8a"));
  fs.mkdirSync(viewsDir(h.home), { recursive: true });
  git(h.checkout, "worktree", "add", "--quiet", "--detach", stale, "origin/main");
  const other = path.join(viewsDir(h.home), "not-a-run");
  fs.mkdirSync(other);
  assert.equal(worktrees(h.checkout), 2);
  await h.runner.start();
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(other), true, "only run folders are swept");
  assert.equal(worktrees(h.checkout), 1);
  assert.equal(git(h.checkout, "symbolic-ref", "--short", "HEAD"), "old-feature");
  assert.ok(h.sink.events().some((e) => e.event === "triage_views_swept" && e.count === 1));
});

test("openView/closeView: a leftover of the same run is replaced; close is idempotent; a bad run id is refused",
  { skip: !posix }, async (t) => {
    const tmp = tempDir("tangence-view-");
    t.after(tmp.cleanup);
    const checkout = path.join(tmp.dir, "repo");
    fs.mkdirSync(checkout);
    const { main } = parkedCheckout(tmp.dir, checkout);
    const home = path.join(tmp.dir, "home");
    const runId = ids.run("9a");
    const v1 = await openView({ home, checkout, runId, defaultBranch: "main" });
    assert.equal(v1.commit, main);
    assert.equal(v1.fetched, true);
    fs.rmSync(v1.path, { recursive: true, force: true }); // a crash left git's record of it behind
    const v2 = await openView({ home, checkout, runId, defaultBranch: null });
    assert.equal(v2.branch, "main", "from origin/HEAD when the slot has none");
    assert.equal(fs.readFileSync(path.join(v2.path, "app.txt"), "utf8"), "new\n");
    assert.equal(await closeView({ home, checkout, runId }), true);
    assert.equal(await closeView({ home, checkout, runId }), false);
    assert.equal(worktrees(checkout), 1);
    assert.throws(() => viewPath(home, "../../etc"), TypeError);
    assert.equal(await sweepViews({ home: path.join(tmp.dir, "nowhere") }), 0);
  });

// ---- a cleanup run reads the same view (brief 05 step 5) -----------------------------------------------------------

test("a cleanup reads origin/<default> as of the run in its own worktree; git through its tool; the checkout untouched",
  { skip: !posix }, async (t) => {
    const { adapter, seen } = spyAdapter();
    const run = claimRun("7c", { kind: "cleanup", batch_id: null, task_ids: [], plan_mode: false,
      limits: { max_deep_checks: 5, max_turns: 100, wall_minutes: 30 } });
    const h = harness(t, { claims: [{ runs: [run] }, { runs: [] }], adapters: [{ ...adapter, readOnlyGit: true }] });
    const { main } = parkedCheckout(path.dirname(h.checkout), h.checkout);
    const before = snapshot(h.checkout);

    await h.runner.start();
    await h.runner.claim();
    await h.runner.idle();

    assert.equal(seen.length, 1);
    const s = seen[0];
    assert.equal(s.kind, "cleanup");
    assert.equal(s.workdir, viewPath(h.home, run.run_id), "the agent works in the run's worktree");
    assert.equal(s.app, "new\n");
    assert.equal(s.head, main);
    assert.ok(s.detached);
    assert.match(s.remotes, /origin\/feat\/live/);
    assert.match(s.prompt, /read-only copy of `origin\/main`, the default branch, fetched for this run/);
    assert.match(s.prompt, /with the `git` tool, `\["branch", "-r"\]` lists the remote ones/);
    assert.ok(!s.prompt.includes("with a shell"));
    assert.equal(h.posted.at(-1).type, "succeeded");
    assert.deepEqual(snapshot(h.checkout), before, "branch, HEAD, files, index and stashes as they were");
    assert.equal(fs.existsSync(s.workdir), false, "the worktree is removed after the run");
    assert.equal(worktrees(h.checkout), 1);
    assertNoCanary(h.sink.lines);
  });
