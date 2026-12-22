// A real git repository for tests: no config but its own, a fixed identity, and a clock that moves one minute per
// command (reflogs and commits are dated by it).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

/** Keeps the machine's git config and any outer repository out of this process, runGit included. */
export function isolateGit(env = process.env) {
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  Object.assign(env, { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "CANARY Author",
    GIT_AUTHOR_EMAIL: "canary@example.com", GIT_COMMITTER_NAME: "CANARY Author", GIT_COMMITTER_EMAIL: "canary@example.com" });
}

let n = 0; // across repositories, so a clone never writes a file the first one has

export function gitRepo(dir, { start = "2026-12-01T00:00:00Z", init = true } = {}) {
  let now = Date.parse(start);
  const run = (cwd, args) => {
    now += 60_000;
    const date = `${now / 1000} +0900`;
    return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }).toString().trim();
  };
  const repo = {
    dir,
    now: () => now,
    git: (...args) => run(dir, args),
    in: (cwd, ...args) => run(cwd, args),
    /** A commit with its own file on what is checked out in `cwd`. */
    commit(message = "CANARY message", cwd = dir) {
      fs.writeFileSync(path.join(cwd, `f${++n}.txt`), `${n}\n`);
      run(cwd, ["add", "-A"]);
      run(cwd, ["commit", "-q", "-m", message]);
      return run(cwd, ["rev-parse", "HEAD"]);
    },
  };
  if (init) {
    fs.mkdirSync(dir, { recursive: true });
    repo.git("init", "-q", "-b", "main");
    repo.commit();
  }
  return repo;
}
