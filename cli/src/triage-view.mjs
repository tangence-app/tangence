// What a triage run reads: the project's default branch as the remote has it now, not whatever branch the owner's
// checkout is parked on (it may be days old: a triage that reads old code sets wrong branches and misses work that
// is already done). Before the agent starts, the runner:
// 1. `git fetch`es the checkout's `origin` (bounded; a failure is logged and the run goes on with the refs it has),
// 2. adds a detached worktree at `origin/<default branch>` under <home>/triage/<run_id>, the agent's working folder.
//    It shares the checkout's refs, so `git branch -r` and `git show origin/<branch>:<path>` see the fetched
//    feature branches too.
// The checkout's own branch, index and files are never touched (no switch, reset or stash): agents may have work
// there. No default branch known, no remote ref, or the worktree can't be made: the run reads the checkout as before.
// The worktree goes when the run ends; a connector that died leaves some, removed on the next start (`sweep`).
// Logs carry the run id and fixed codes only, never a path or a branch name.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { RUN_ID_RE } from "./runs-store.mjs";
import { gitDefaultBranch, plainBranch } from "./repos.mjs";
import { ensureDir } from "./config.mjs";
import { silentLogger } from "./log.mjs";

/** The fetch's bound: a slow or unreachable remote costs a triage this much at most, then it reads what it has. */
export const FETCH_TIMEOUT_MS = 30_000;
/** Checking out the worktree (a large repository takes a while). */
export const WORKTREE_TIMEOUT_MS = 60_000;
const GIT_TIMEOUT_MS = 10_000;

/**
 * Runs git without a shell: `{ok, stdout, code}`, `code` null, `timeout` or `git_error`. No prompt for credentials,
 * no LFS download (the agent reads the pointers), and no hook: `core.hooksPath` points at an empty folder, so a repo's
 * post-checkout hook (an install, a build) never runs on the triage's checkout.
 */
export function gitCommand(args, { cwd, timeoutMs = GIT_TIMEOUT_MS, env = process.env, noHooks = null } = {}) {
  const argv = noHooks ? ["-c", `core.hooksPath=${noHooks}`, ...args] : args;
  return new Promise((resolve) => {
    execFile("git", argv, {
      cwd, timeout: timeoutMs, killSignal: "SIGKILL", windowsHide: true, maxBuffer: 4 << 20,
      env: Object.assign({}, env, { GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1" }),
    }, (err, stdout) => {
      if (!err) return resolve({ ok: true, stdout: String(stdout).trim(), code: null });
      resolve({ ok: false, stdout: "", code: err.killed || err.signal === "SIGKILL" ? "timeout" : "git_error" });
    });
  });
}

/** The folder that holds the triage worktrees, one per run id. */
export function viewsDir(home) {
  return path.join(home, "triage");
}

/** Where run `runId`'s worktree goes (the id is checked: it becomes a folder name). */
export function viewPath(home, runId) {
  if (!RUN_ID_RE.test(runId)) throw new TypeError("triage-view: bad run id");
  return path.join(viewsDir(home), runId);
}

function noHooksDir(home) {
  const dir = path.join(viewsDir(home), ".no-hooks");
  ensureDir(viewsDir(home));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Fetches `origin` and adds run `runId`'s worktree at `origin/<default>`. Resolves
 * `{path, branch, commit, fetched}` (`fetched` false: the fetch failed and the ref is as last fetched), or null when
 * the run must read the checkout instead. Never throws.
 * `defaultBranch`: the slot's (`tangence repo add` stores `origin/HEAD`); else git's `origin/HEAD`, `main`, `master`.
 */
export async function openView({ home, checkout, runId, defaultBranch = null, git = gitCommand, log = silentLogger,
  env = process.env, fetchTimeoutMs = FETCH_TIMEOUT_MS, worktreeTimeoutMs = WORKTREE_TIMEOUT_MS }) {
  try {
    const fetch = await git(["fetch", "--quiet", "--prune", "--no-recurse-submodules", "origin"],
      { cwd: checkout, timeoutMs: fetchTimeoutMs, env });
    log.event("triage_fetch", { run_id: runId, code: fetch.ok ? "ok" : fetch.code ?? "git_error" });
    const plain = async (args, o) => {
      const r = await git(args, { cwd: checkout, env, ...o });
      return r.ok ? r.stdout : null;
    };
    const branch = plainBranch(defaultBranch) ?? await gitDefaultBranch(checkout, { git: plain });
    if (!branch) {
      log.event("triage_view", { run_id: runId, code: "no_default_branch" });
      return null;
    }
    const commit = await plain(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}^{commit}`]);
    if (!commit || !/^[0-9a-f]{40,64}$/.test(commit)) {
      log.event("triage_view", { run_id: runId, code: "no_remote_ref" });
      return null;
    }
    const dir = viewPath(home, runId);
    await removeDir(dir); // a leftover of this very run (a start retried after a connector restart)
    // `--force`: git may still list this path from a run whose folder is gone (a crash before `closeView`).
    const added = await git(["worktree", "add", "--detach", "--force", "--quiet", dir, commit],
      { cwd: checkout, timeoutMs: worktreeTimeoutMs, env, noHooks: noHooksDir(home) });
    if (!added.ok) {
      log.event("triage_view", { run_id: runId, code: "worktree_failed", detail_code: added.code ?? undefined });
      await closeView({ home, checkout, runId, git, env });
      return null;
    }
    log.event("triage_view", { run_id: runId, code: "ready" });
    return { path: dir, branch, commit, fetched: fetch.ok };
  } catch {
    log.event("triage_view", { run_id: runId, code: "error" });
    return null;
  }
}

async function removeDir(dir) {
  try { await fs.promises.rm(dir, { recursive: true, force: true }); } catch { /* prune copes with what is left */ }
}

/**
 * Removes run `runId`'s worktree, if any: `git worktree remove --force` from the checkout, else the folder and a
 * `git worktree prune`. Never throws; never touches the checkout's own branch or files.
 */
export async function closeView({ home, checkout, runId, git = gitCommand, env = process.env, log = silentLogger }) {
  let dir;
  try { dir = viewPath(home, runId); } catch { return false; }
  if (!fs.existsSync(dir)) return false;
  const removed = checkout ? await git(["worktree", "remove", "--force", dir], { cwd: checkout, env }) : { ok: false };
  if (!removed.ok || fs.existsSync(dir)) {
    await removeDir(dir);
    if (checkout) await git(["worktree", "prune"], { cwd: checkout, env });
  }
  log.event("triage_view_removed", { run_id: runId });
  return true;
}

/**
 * On the connector's start: removes the worktrees of runs that no agent works in any more (`keep`: the run ids
 * still live here), then `git worktree prune` in each checkout so git forgets them. Returns how many went.
 */
export async function sweepViews({ home, checkouts = [], keep = new Set(), git = gitCommand, env = process.env,
  log = silentLogger }) {
  let names;
  try { names = fs.readdirSync(viewsDir(home)); } catch { return 0; }
  let count = 0;
  for (const name of names) {
    if (!RUN_ID_RE.test(name) || keep.has(name)) continue;
    await removeDir(path.join(viewsDir(home), name));
    count += 1;
  }
  if (count) {
    for (const dir of checkouts) {
      if (typeof dir === "string" && fs.existsSync(dir)) await git(["worktree", "prune"], { cwd: dir, env });
    }
    log.event("triage_views_swept", { count });
  }
  return count;
}
