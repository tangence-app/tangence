// Only here to clean up after 2.7. A 2.7 connector ran each triage and cleanup run in a detached worktree of
// `origin/<default branch>` under <home>/triage/<run_id>; since 2.8 they read the owner's checkout itself
// (runner.mjs). On start, the runner removes the worktrees such a connector left behind (a run that ended under it
// had its own removed; one that died left it), and git forgets them (`git worktree prune` in each checkout). The
// checkout's own branch, index and files are never touched. Logs carry fixed codes and counts only, never a path.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { RUN_ID_RE } from "./runs-store.mjs";
import { silentLogger } from "./log.mjs";

const GIT_TIMEOUT_MS = 10_000;

/** Runs git without a shell or a credential prompt: `{ok}`. Never throws. */
export function gitCommand(args, { cwd, timeoutMs = GIT_TIMEOUT_MS, env = process.env } = {}) {
  return new Promise((resolve) => {
    execFile("git", args, {
      cwd, timeout: timeoutMs, killSignal: "SIGKILL", windowsHide: true,
      env: Object.assign({}, env, { GIT_TERMINAL_PROMPT: "0" }),
    }, (err) => resolve({ ok: !err }));
  });
}

/** The folder a 2.7 connector kept its triage and cleanup worktrees in, one per run id. */
export function viewsDir(home) {
  return path.join(home, "triage");
}

async function removeDir(dir) {
  try { await fs.promises.rm(dir, { recursive: true, force: true }); } catch { /* prune copes with what is left */ }
}

/**
 * Removes the 2.7 worktrees no agent reads any more (`keep`: the run ids whose agent is still live here, adopted
 * from a 2.7 connector), its empty hooks folder, and the folder itself once empty; then `git worktree prune` in each
 * checkout so git forgets them. Returns how many worktrees went. Never throws.
 */
export async function sweepViews({ home, checkouts = [], keep = new Set(), git = gitCommand, env = process.env,
  log = silentLogger }) {
  const dir = viewsDir(home);
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let count = 0;
  for (const name of names) {
    if (!RUN_ID_RE.test(name) || keep.has(name)) continue;
    await removeDir(path.join(dir, name));
    count += 1;
  }
  await removeDir(path.join(dir, ".no-hooks"));
  try { fs.rmdirSync(dir); } catch { /* not empty: a kept worktree, or something not ours */ }
  if (count) {
    for (const checkout of checkouts) {
      if (typeof checkout === "string" && fs.existsSync(checkout)) {
        try { await git(["worktree", "prune"], { cwd: checkout, env }); } catch { /* the next start prunes */ }
      }
    }
    log.event("triage_views_swept", { count });
  }
  return count;
}
