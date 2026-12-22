import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { readRefs, reportableName, scanBranches } from "../src/branches.mjs";
import { runGit } from "../src/repos.mjs";
import { tempDir } from "../testkit/index.mjs";
import { gitRepo, isolateGit } from "../testkit/git-repo.mjs";

isolateGit();

/** A repository, and `scan()`, which carries the state from one scan to the next. */
function setup(t, opts) {
  const { dir, cleanup } = tempDir("tangence-branches-");
  t.after(cleanup);
  const repo = gitRepo(path.join(dir, "CANARY-checkout"), opts);
  let previous = null;
  const scan = async (over = {}) => {
    const res = await scanBranches({ checkout: repo.dir, defaultBranch: "main", previous, now: repo.now, ...over });
    previous = res.state;
    return res.report;
  };
  return { dir, repo, scan, git: repo.git, commit: repo.commit };
}
const by = (report) => Object.fromEntries(report.branches.map((b) => [b.name, b]));
/** `{name: "parent source"}` */
const tree = (report) => Object.fromEntries(report.branches.map((b) => [b.name, b.parent && `${b.parent} ${b.parent_source}`]));

test("created from a named branch, three levels; every field; nothing private in the report", async (t) => {
  const { repo, scan, git, commit } = setup(t);
  git("checkout", "-q", "-b", "feat", "main");
  commit();
  git("branch", "p1", "feat");
  git("checkout", "-q", "p1");
  commit();
  commit();
  git("checkout", "-q", "-b", "p1-a", "p1");
  const report = await scan();
  assert.deepEqual(tree(report), { "p1-a": "p1 created", p1: "feat created", feat: "main created" });
  assert.deepEqual(by(report).p1, { name: "p1", parent: "feat", parent_source: "created", head_at: "2026-12-01T00:15:00Z",
    created_at: "2026-12-01T00:09:00Z", ahead: 2, checked_out: false, pushed: false, merged_into: null });
  assert.equal(by(report)["p1-a"].checked_out, true);
  assert.equal(by(report)["p1-a"].ahead, 0, "an empty new branch");
  assert.deepEqual(Object.keys(report).sort(), ["branches", "default_branch", "merged", "truncated"]);
  const text = JSON.stringify(report);
  assert.ok(!text.includes("CANARY") && !text.includes(repo.dir) && !/[0-9a-f]{12}/.test(text), text);
});

test("created from HEAD: the branch the worktree stood on, else worked out from the commit", async (t) => {
  const { dir, repo, scan, git, commit } = setup(t);
  git("checkout", "-q", "-b", "feat");
  git("checkout", "-q", "-b", "early"); // feat is still empty and will have work: git knows where HEAD was
  git("checkout", "-q", "feat");
  commit();
  git("checkout", "-q", "-b", "p1");
  commit();
  git("checkout", "-q", "feat");
  git("worktree", "add", "-q", "-b", "p2", path.join(dir, "p2")); // no switch: only the commit tells
  const report = await scan();
  assert.deepEqual(tree(report), { feat: "main created", early: "feat created", p1: "feat created", p2: "feat nearest" });
  assert.equal(by(report).p2.checked_out, true, "in its own worktree");
  // A switch made in another worktree is in that worktree's reflog, and is remembered once the worktree is gone.
  const wt = path.join(dir, "p2");
  repo.in(wt, "checkout", "-q", "--detach");
  repo.in(wt, "checkout", "-q", "p2");
  commit("x", wt);
  repo.in(wt, "checkout", "-q", "-b", "p2-a");
  assert.equal(tree(await scan())["p2-a"], "p2 created");
  git("worktree", "remove", wt);
  assert.equal(tree(await scan())["p2-a"], "p2 created");
});

test("switched away from a branch nothing was ever done on: its parent is the parent", async (t) => {
  const { scan, git, commit } = setup(t);
  git("branch", "t3/thread", git("rev-parse", "main"));
  git("checkout", "-q", "t3/thread");
  git("checkout", "-q", "-b", "work");
  commit();
  assert.deepEqual(tree(await scan()), { work: "main nearest", "t3/thread": "main nearest" });
});

test("created from a commit: siblings from the same commit, and a parent that moved on", async (t) => {
  const { scan, git, commit } = setup(t);
  git("checkout", "-q", "-b", "feat");
  const f = commit();
  git("branch", "p1", f);
  git("branch", "p2", f); // p1 holds f too, but f was made on feat
  git("checkout", "-q", "p1");
  commit();
  git("checkout", "-q", "feat");
  for (let i = 0; i < 4; i++) commit();
  git("branch", "p3", f);
  git("branch", "from-main", git("rev-parse", "main"));
  assert.deepEqual(tree(await scan()), { feat: "main created", p1: "feat nearest", p2: "feat nearest", p3: "feat nearest",
    "from-main": "main nearest" });
  assert.equal(by(await scan()).p1.ahead, 1);
});

test("a parent rebased since still shows where the branch started; a deleted, unmerged one shows nothing", async (t) => {
  const { scan, git, commit } = setup(t);
  git("checkout", "-q", "-b", "feat");
  const f = commit();
  git("branch", "p1", f);
  git("branch", "p2", f);
  git("checkout", "-q", "main");
  commit();
  git("checkout", "-q", "feat");
  git("rebase", "-q", "main");
  assert.deepEqual(tree(await scan()), { feat: "main created", p1: "feat nearest", p2: "feat nearest" });
  git("checkout", "-q", "main");
  git("branch", "-D", "feat");
  const report = await scan();
  assert.deepEqual(tree(report), { p1: null, p2: null }, "siblings are never each other's parent");
  assert.equal(by(report).p1.parent_source, null);
  assert.equal(by(report).p1.ahead, 1, "against the default branch");
  assert.deepEqual(report.merged, []);
});

test("a rebased branch doesn't own the commits it was put on", async (t) => {
  const { scan, git, commit } = setup(t);
  git("checkout", "-q", "-b", "p0"); // older than feat, later rebased onto it
  commit();
  git("checkout", "-q", "-b", "feat", "main");
  const f = commit();
  git("checkout", "-q", "p0");
  git("rebase", "-q", "feat");
  git("checkout", "-q", "feat");
  commit();
  git("branch", "p1", f);
  assert.equal(tree(await scan()).p1, "feat nearest");
});

test("a child that took its parent's commits in by fast-forward isn't taken for the parent", async (t) => {
  const { scan, git, commit } = setup(t);
  git("checkout", "-q", "-b", "feat");
  commit();
  git("branch", "p0", "feat");
  const f = commit();
  git("checkout", "-q", "p0");
  git("merge", "-q", "--ff-only", "feat");
  commit();
  git("checkout", "-q", "feat");
  commit();
  git("branch", "p1", f);
  assert.equal(tree(await scan()).p1, "feat nearest");
});

test("merged with a merge commit and by fast-forward, then deleted; the record stays 60 days", async (t) => {
  const { repo, scan, git, commit } = setup(t);
  git("checkout", "-q", "-b", "feat");
  commit();
  for (const p of ["p1", "p2", "p3", "p4"]) git("branch", p, "feat");
  git("checkout", "-q", "p1");
  commit();
  git("checkout", "-q", "p2");
  commit();
  git("checkout", "-q", "feat");
  git("merge", "-q", "--ff-only", "p1");
  git("merge", "-q", "--no-edit", "p2");
  git("checkout", "-q", "p3");
  commit();
  let report = await scan();
  assert.deepEqual(report.branches.map((b) => [b.name, b.parent, b.merged_into, b.ahead]).sort(), [
    ["feat", "main", null, 4], ["p1", "feat", "feat", 0], ["p2", "feat", "feat", 0], ["p3", "feat", null, 1],
    ["p4", "feat", null, 0]], "p4 has no commit of its own yet: not merged");
  assert.deepEqual(report.merged, []);
  git("checkout", "-q", "-b", "p5", "feat"); // at p2's merge, created as p1..p4 go: not a rename of any
  git("branch", "-D", "p1", "p2", "p3", "p4");
  report = await scan();
  const at = new Date(repo.now()).toISOString().replace(".000", "");
  assert.deepEqual(report.merged, [{ name: "p1", parent: "feat", at }, { name: "p2", parent: "feat", at }],
    "p3 wasn't merged and p4 never had work");
  assert.deepEqual((await scan()).merged.length, 2, "kept");
  git("branch", "p1", "feat");
  assert.deepEqual((await scan()).merged.map((m) => m.name), ["p2"], "p1 exists again");
  assert.deepEqual((await scan({ now: () => repo.now() + 61 * 86_400_000 })).merged, []);
});

test("a fast-forwarded branch deleted as a new one is cut at the same commit is merged, not renamed", async (t) => {
  const { scan, git, commit } = setup(t);
  git("checkout", "-q", "-b", "feat");
  commit();
  git("checkout", "-q", "-b", "p1", "feat");
  commit();
  await scan();
  git("checkout", "-q", "feat");
  git("merge", "-q", "--ff-only", "p1");
  git("branch", "-d", "p1");
  git("checkout", "-q", "-b", "p2", "feat");
  const report = await scan();
  assert.deepEqual(report.merged.map((m) => [m.name, m.parent]), [["p1", "feat"]]);
  assert.deepEqual(tree(report), { feat: "main created", p2: "feat created" });
});

test("merged into the default branch: left out, its children move up; an empty or just synced one stays", async (t) => {
  const { scan, git, commit } = setup(t);
  git("checkout", "-q", "-b", "feat");
  commit();
  git("checkout", "-q", "-b", "p1", "feat");
  commit();
  git("branch", "empty", "main");
  git("branch", "synced", "main");
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "--no-edit", "feat");
  git("checkout", "-q", "synced");
  git("merge", "-q", "--ff-only", "main");
  let report = await scan();
  assert.deepEqual(tree(report), { p1: "main nearest", synced: "main created", empty: "main created" });
  assert.deepEqual([by(report).p1.ahead, by(report).p1.merged_into], [1, null]);
  // Both go in one go: p1 went into feat, feat into main.
  git("checkout", "-q", "feat");
  git("merge", "-q", "--no-ff", "--no-edit", "p1");
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "--no-edit", "feat");
  git("branch", "-D", "p1", "feat");
  report = await scan();
  assert.deepEqual(report.merged.map((m) => [m.name, m.parent]), [["feat", "main"], ["p1", "feat"]]);
});

test("a branch cut from one that was merged and deleted goes under that one's parent", async (t) => {
  const { scan, git, commit } = setup(t);
  git("checkout", "-q", "-b", "feat");
  commit();
  git("checkout", "-q", "-b", "p1", "feat");
  commit();
  git("checkout", "-q", "-b", "p1-a", "p1");
  commit();
  assert.equal(tree(await scan())["p1-a"], "p1 created");
  git("checkout", "-q", "feat");
  git("merge", "-q", "--no-ff", "--no-edit", "p1");
  git("branch", "-D", "p1");
  assert.equal(tree(await scan())["p1-a"], "feat nearest");
  assert.equal(tree(await scan())["p1-a"], "feat nearest", "at the next scans too");
});

test("a rename isn't a merge, and the children follow the new name", async (t) => {
  const { scan, git, commit } = setup(t);
  git("checkout", "-q", "-b", "feat");
  commit();
  git("branch", "p1", "feat");
  git("checkout", "-q", "p1");
  commit();
  git("checkout", "-q", "feat");
  git("merge", "-q", "--no-ff", "--no-edit", "p1");
  await scan();
  git("branch", "-m", "p1", "phase-1");
  git("branch", "-m", "feat", "feature");
  const report = await scan();
  assert.deepEqual(report.merged, []);
  assert.deepEqual(tree(report), { feature: "main created", "phase-1": "feature created" });
  assert.equal(by(report)["phase-1"].merged_into, "feature");
  git("branch", "-D", "phase-1");
  assert.deepEqual((await scan()).merged.map((m) => [m.name, m.parent]), [["phase-1", "feature"]]);
  // The old name again, for new work: an old rename doesn't hide its merge.
  git("branch", "-m", "feature", "feat");
  git("checkout", "-q", "-b", "feature", "feat");
  commit();
  await scan();
  git("checkout", "-q", "feat");
  git("merge", "-q", "--ff-only", "feature");
  git("branch", "-d", "feature");
  assert.deepEqual((await scan()).merged.map((m) => m.name), ["feature", "phase-1"]);
});

test("no reflog: from the history when another branch made the commit, null when two can't be told apart", async (t) => {
  const { repo, scan, git, commit } = setup(t);
  const forget = (...names) => { for (const n of names) fs.rmSync(path.join(repo.dir, ".git/logs/refs/heads", n)); };
  git("checkout", "-q", "-b", "feat");
  commit();
  git("checkout", "-q", "-b", "p1", "feat");
  commit();
  git("checkout", "-q", "-b", "alone", "main");
  commit();
  git("checkout", "-q", "feat");
  commit();
  git("checkout", "-q", "main");
  forget("p1", "alone");
  let report = await scan();
  assert.deepEqual(tree(report), { feat: "main created", p1: "feat nearest", alone: "main nearest" });
  assert.deepEqual([by(report).p1.created_at, by(report).p1.ahead], [null, 1]);
  forget("feat");
  report = await scan();
  assert.deepEqual(tree(report), { feat: null, p1: null, alone: "main nearest" }, "either could be the other's parent");
  fs.rmSync(path.join(repo.dir, ".git/logs/refs/heads/main"));
  git("branch", "-m", "p1", "renamed");
  assert.deepEqual((await scan()).merged, []);
});

test("checked out from origin: the branch's own copy isn't its parent, and origin counts as the parent's tip", async (t) => {
  const { dir, repo, git, commit } = setup(t);
  git("checkout", "-q", "-b", "feat");
  commit();
  git("checkout", "-q", "-b", "p1", "feat");
  commit();
  git("checkout", "-q", "main");
  const clone = gitRepo(path.join(dir, "clone"), { init: false, start: "2026-12-02T00:00:00Z" });
  clone.in(dir, "clone", "-q", repo.dir, clone.dir);
  clone.git("checkout", "-q", "p1"); // Created from origin/p1 (or refs/remotes/origin/p1)
  clone.git("checkout", "-q", "-b", "p2", "origin/feat");
  clone.commit("x", clone.dir);
  clone.git("checkout", "-q", "-b", "side", "origin/main");
  clone.commit("x", clone.dir);
  const scan = async () => (await scanBranches({ checkout: clone.dir, now: clone.now })).report;
  let report = await scan();
  assert.equal(report.default_branch, "main", "from origin/HEAD");
  assert.deepEqual(tree(report), { side: "main created", p2: "feat created", p1: null },
    "p1 shares a commit with origin/feat: one was cut from the other, and git can't say which");
  assert.deepEqual([by(report).p1.pushed, by(report).p2.pushed], [true, false]);
  // p2 lands in feat on the server: only origin/feat has it.
  git("fetch", "-q", clone.dir, "p2:p2");
  git("checkout", "-q", "feat");
  git("merge", "-q", "--no-ff", "--no-edit", "p2");
  clone.git("fetch", "-q");
  report = await scan();
  assert.equal(by(report).p2.merged_into, "feat");
});

test("names git allows but a shell or git's options would trip on are read as data", async (t) => {
  const { repo, scan, git, commit } = setup(t);
  git("checkout", "-q", "-b", "fix/#12-é$(touch${IFS}CANARY)");
  commit();
  git("branch", "p;1", "fix/#12-é$(touch${IFS}CANARY)");
  git("update-ref", "refs/heads/--output=CANARY", "HEAD");
  git("update-ref", "refs/heads/-x", "HEAD");
  git("tag", "p;1", "main");
  const report = await scan();
  assert.deepEqual(tree(report), { "fix/#12-é$(touch${IFS}CANARY)": "main created", "p;1": "fix/#12-é$(touch${IFS}CANARY) created" });
  assert.ok(!fs.readdirSync(repo.dir).some((f) => f.includes("CANARY")));
  for (const bad of ["", "HEAD", "a b", "a..b", "x.lock", "-x", "/x", "a\\b", "x\u202ey", "@", "a//b", "x".repeat(201), null]) {
    assert.equal(reportableName(bad), null, String(bad));
  }
});

test("reused names never make a circle", async (t) => {
  const { scan, git, commit } = setup(t);
  git("checkout", "-q", "-b", "b");
  commit();
  git("checkout", "-q", "-b", "a", "b");
  commit();
  git("branch", "-D", "b");
  git("checkout", "-q", "-b", "b", "a");
  commit();
  assert.deepEqual(tree(await scan()), { a: null, b: "a created" });
});

test("the cap: the newest branches, truncated; out of time: what is known, truncated, nothing taken for deleted", async (t) => {
  const { scan, git, commit } = setup(t);
  for (let i = 0; i < 5; i++) {
    git("checkout", "-q", "-b", `b${i}`, "main");
    commit();
  }
  let report = await scan({ maxBranches: 3 });
  assert.equal(report.truncated, true);
  assert.deepEqual(report.branches.map((b) => b.name), ["b4", "b3", "b2"]);
  report = await scan({ maxBranches: 5 });
  assert.equal(report.truncated, false);
  const slow = async (args, opts) => (args[0] === "rev-list" ? null : runGit(args, opts));
  report = await scan({ git: slow });
  assert.equal(report.truncated, true);
  assert.deepEqual([report.branches.length, by(report).b1.parent, by(report).b1.ahead], [5, "main", null]);
  assert.equal(await scanBranches({ checkout: "/", git: async () => null }), null, "git fails: no report");
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "--no-edit", "b1");
  git("branch", "-D", "b1");
  let refs = await readRefs(git("rev-parse", "--show-toplevel"));
  report = await scan({ refs, capMs: 0 });
  assert.deepEqual([report.truncated, report.merged], [true, []]);
  assert.deepEqual((await scan()).merged.map((m) => m.name), ["b1"], "asked again when there was time");
});

test("readRefs: the key moves with a commit, a new or deleted branch and a switch, and not otherwise", async (t) => {
  const { repo, git, commit } = setup(t);
  const keys = [];
  const look = async () => keys.push((await readRefs(repo.dir)).key);
  await look();
  await look();
  assert.equal(keys[0], keys[1]);
  for (const step of [() => git("branch", "x"), () => git("checkout", "-q", "x"), () => commit(), () => git("checkout", "-q", "main"),
    () => git("branch", "-D", "x")]) {
    step();
    await look();
    assert.notEqual(keys.at(-1), keys.at(-2));
  }
});
