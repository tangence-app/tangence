// Read-only git for a cleanup run (read-only-git.mjs, brief 05 step 6, D15): every escape refused, every allowed
// subcommand run in its plain form against a real repo, and nothing the repo's config or the environment says
// starts a program.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn as nodeSpawn } from "node:child_process";
import {
  checkGitArgs, checkRef, gitArgv, gitEnv, execGit, runReadOnlyGit, runLimits, cleanupRefusal, FIXED_CONFIG,
  SUBCOMMANDS, ALLOWED_HINT, CLEANUP_REFUSALS, OUTPUT_MAX_BYTES, EMPTY_TREES, resolveGit, absolutePath, utf8Cut,
  parseGitVersion, supportsAttrTree, probeGit,
} from "../src/read-only-git.mjs";
import { isAlive } from "../src/spawn.mjs";
import { tempDir } from "../testkit/index.mjs";

const posix = process.platform !== "win32";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com",
  "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args],
{ cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).toString().trim();

/** A clone of a bare remote with four commits on main, pushed (so `origin/main` exists). */
function makeRepo(t) {
  const tmp = tempDir("tangence-rogit-");
  t.after(tmp.cleanup);
  const remote = path.join(tmp.dir, "remote.git");
  const repo = path.join(tmp.dir, "repo");
  git(tmp.dir, "init", "--quiet", "--bare", "-b", "main", remote);
  git(tmp.dir, "clone", "--quiet", remote, repo);
  for (const [i, line] of ["one", "two", "three", "four"].entries()) {
    fs.appendFileSync(path.join(repo, "a.txt"), `${line}\n`);
    git(repo, "add", ".");
    git(repo, "commit", "--quiet", "-m", `c${i + 1} ${line}`);
  }
  git(repo, "push", "--quiet", "origin", "main");
  return { root: tmp.dir, repo };
}

/** A shell script that leaves `marker` behind when anything runs it. */
function trap(dir, name, marker) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\ntouch "${marker}"\ncat\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

// ---- the escapes: each refused before git runs -----------------------------------------------------------------------

const ESCAPES = {
  "global -c": [["-c", "core.pager=touch x", "log"], ["log", "-c", "core.pager=touch x"], ["grep", "-c", "x"]],
  "a second -C": [["-C", "/", "log"], ["log", "-C", "/tmp"], ["log", "-C"], ["grep", "-C", "3", "x"]],
  "global options": [["--git-dir=/tmp/x", "log"], ["log", "--git-dir=/tmp/x"], ["--work-tree=/", "log"],
    ["log", "--work-tree=/"], ["--namespace=x", "log"], ["log", "--namespace=x"], ["--exec-path=/tmp", "log"],
    ["-p", "log"], ["-P", "log"], ["--paginate", "log"], ["--no-pager", "log"], ["--bare", "log"], ["log", "--paginate"]],
  "output files": [["log", "--output=/tmp/x"], ["diff", "--output=x"], ["log", "--output", "x"], ["log", "-o", "x"],
    ["show", "-ox"], ["log", "--output-directory=x"], ["format-patch", "-o", "x"], ["format-patch", "--output-directory=x"]],
  "pagers": [["grep", "-O", "x"], ["grep", "-Ovim", "x"], ["grep", "--open-files-in-pager", "x"],
    ["grep", "--open-files-in-pager=vim", "x"], ["grep", "-x", "-O"]],
  "external programs": [["diff", "--ext-diff"], ["log", "--ext-diff"], ["show", "--ext-diff"], ["diff", "--textconv"],
    ["show", "--textconv"], ["log", "--textconv"], ["grep", "--textconv", "x"], ["log", "--exec=x"],
    ["rebase", "--exec", "x"], ["grep", "--exec=x", "y"], ["log", "--show-signature"], ["show", "--show-signature"]],
  "abbreviations": [["log", "--out=x"], ["log", "--outp=x"], ["diff", "--ext"], ["diff", "--text"], ["log", "--form=%h"],
    ["log", "--oneli"], ["log", "--max-c=1"], ["grep", "--open", "x"], ["grep", "--open-f", "x"], ["cat-file", "--filt", "HEAD"],
    ["cat-file", "--text", "HEAD"], ["branch", "-r", "--set-up=origin/x"], ["log", "--no-p"], ["log", "--git-d=/x"]],
  "--no-index and paths outside the repo": [["diff", "--no-index", "a", "b"], ["diff", "/etc/passwd", "a.txt"],
    ["diff", "a.txt", "../x"], ["diff", "a/../../x", "a.txt"], ["show", "HEAD:../x"], ["show", "HEAD:a/../../x"],
    ["diff", "~/x", "a.txt"], ["diff", "~root", "a.txt"], ["diff", "C:\\x", "a.txt"], ["diff", "c:/x", "a.txt"],
    ["diff", "\\\\server\\share", "a.txt"], ["diff", "--", "/etc/passwd"], ["diff", "HEAD", "--", "../x"],
    ["log", "--", ":(top)../x"], ["show", ":(top)../x"], ["diff", "HEAD", ":(top)../x"], ["grep", "x", "--", "/etc"],
    ["grep", "x", "/etc"], ["ls-tree", "HEAD", "../x"], ["cat-file", "-p", "HEAD:../x"]],
  "branch writes": [["branch"], ["branch", "--list"], ["branch", "new-branch"], ["branch", "-d", "x"],
    ["branch", "-r", "-d", "origin/x"], ["branch", "-D", "x"], ["branch", "-r", "--delete", "origin/x"],
    ["branch", "-m", "x"], ["branch", "-M", "x"], ["branch", "-c", "x"], ["branch", "-r", "-f", "x"],
    ["branch", "--set-upstream-to=origin/x"], ["branch", "-r", "--set-upstream-to=origin/x"], ["branch", "-r", "-u", "x"],
    ["branch", "-r", "--unset-upstream"], ["branch", "--edit-description"], ["branch", "-r", "--track", "x"],
    ["branch", "-r", "--", "x"]],
  "aliases and other subcommands": [["lg"], ["!sh"], ["!touch x"], ["log!"], ["push"], ["fetch"], ["pull"], ["clone", "x"],
    ["config", "core.pager", "x"], ["checkout", "HEAD"], ["switch", "main"], ["reset", "--hard"], ["commit"],
    ["worktree", "add", "x"], ["submodule", "update"], ["archive", "HEAD"], ["notes", "add"], ["stash"], ["gc"],
    ["format-patch", "HEAD~1"], ["difftool"], ["mergetool"], ["filter-branch"], ["daemon"], ["bundle", "create", "x"],
    ["LOG"], ["Log"], [" log"], ["log "], ["help", "log"], ["version"]],
  "upload and receive packs": [["log", "--upload-pack=x"], ["fetch", "--upload-pack=x"], ["ls-remote", "--upload-pack=x"],
    ["push", "--receive-pack=x"], ["cherry", "--upload-pack=x"], ["archive", "--remote=x"]],
  "cat-file programs and batches": [["cat-file", "--filters", "HEAD:a.txt"], ["cat-file", "--textconv", "HEAD:a.txt"],
    ["cat-file", "--batch"], ["cat-file", "--batch-check"], ["cat-file", "--batch-command"], ["cat-file", "--batch-all-objects"],
    ["cat-file", "--path=a.txt", "HEAD"], ["cat-file", "--filters=x", "HEAD"]],
  "signatures": [["log", "--format=%G?"], ["log", "--pretty=format:%GK"], ["show", "--format=%GS"],
    ["log", "--format=%h %GG"], ["branch", "-r", "--format=%(signature)"], ["ls-tree", "HEAD", "--format=%( signature:key)"],
    ["log", "--pretty=%GT"], ["log", "--format=%%G?"], ["branch", "-r", "--sort=signature"],
    ["branch", "-r", "--sort=-signature:key"], ["log", "--format=%+G?"], ["log", "--format=%-GK"],
    ["log", "--format=% GS"], ["branch", "-r", "--format=%(*signature)"], ["branch", "-r", "--format=%( * signature:key)"]],
  "option values that reach further": [["log", "--diff-merges=remerge"], ["log", "--diff-merges=r"],
    ["show", "--diff-merges=dense"], ["log", "--diff-merges="], ["log", "--pretty=evil"], ["show", "--format=evil"],
    ["log", "--pretty=onelinex"], ["branch", "-r", "--sort=%(refname)"], ["branch", "-r", "--sort="],
    ["ls-tree", "HEAD", "--format=named"]],
  "a diff against the working tree": [["diff"], ["diff", "HEAD"], ["diff", "--stat"], ["diff", "HEAD", "--", "a.txt"],
    ["diff", "--merge-base", "origin/main"], ["diff", "-R", "HEAD~1"], ["diff", "--", "a.txt"]],
  "-- tricks": [["--", "log"], ["log", "--end-of-options", "--output=x"], ["grep", "--", "x"], ["cat-file", "--", "HEAD"],
    ["rev-parse", "--", "x"], ["merge-base", "--", "x"], ["range-diff", "--", "x"], ["cherry", "--", "x"],
    ["ls-tree", "--", "x"], ["log", "--=x"]],
  "bundled short options": [["log", "-pO"], ["grep", "-nO", "x"], ["grep", "-in", "x"], ["log", "-pS"], ["show", "-sp"],
    ["cat-file", "-pt", "HEAD"], ["branch", "-rd", "x"], ["branch", "-rD", "x"]],
  "NUL and control characters": [["log", "a\u0000b"], ["log\u0000", "x"], ["log", "--format=%h\u0000"],
    ["log", "HEAD\n--output=x"], ["show", "HEAD\r"], ["log", "\u001b[31m"]],
  "long options without =": [["log", "--format", "%h"], ["log", "--max-count", "1"], ["grep", "--max-depth", "1", "x"],
    ["log", "--author", "x"]],
  "malformed calls": [[], ["log", 1], ["log", null], [""], ["log", ""], ["log", "x".repeat(1001)],
    ["log", ...Array(64).fill("HEAD")], ["grep"], ["grep", "-n"], ["grep", "-e"], ["grep", "-e", ""], ["log", "-n"],
    ["log", "-n", "x"], ["log", "-nfoo"], ["log", "-U", "x"], ["diff", "-5"], ["log", "--max-count=-1"],
    ["log", "--diff-filter=$(x)"], ["log", "--stat=a"], ["log", "--word-diff=color"], ["log", "--color=always"],
    ["log", "--color"], ["rev-parse", "--short=x"], ["rev-parse", "--git-path", "x"], ["rev-parse", "--local-env-vars"]],
  "patch-id reads only `input`": [["patch-id", "file.patch"], ["patch-id", "--", "x"]],
};

for (const [what, cases] of Object.entries(ESCAPES)) {
  test(`read-only git refuses: ${what}`, () => {
    for (const args of cases) {
      const r = checkGitArgs(args);
      assert.equal(r.ok, false, `${JSON.stringify(args)} must be refused, got ${JSON.stringify(r)}`);
      assert.equal(typeof r.reason, "string");
      assert.ok(r.reason.length > 0 && r.reason.length < 400, JSON.stringify(args));
    }
  });
}

test("a refusal is an error result that says why and what is allowed; git never runs", async () => {
  const calls = [];
  const exec = async (...a) => { calls.push(a); return { code: 0, stdout: "", stderr: "" }; };
  for (const args of [["-c", "core.pager=x", "log"], ["diff", "--ext-diff"], ["branch", "-D", "x"], ["lg"],
    ["cat-file", "--filters", "HEAD:a"], ["log", "--output=x"]]) {
    const r = await runReadOnlyGit({ args }, { dir: "/repo", exec });
    assert.equal(r.refused, true, JSON.stringify(args));
    assert.equal(r.isError, true);
    assert.match(r.text, /^Refused: /);
    assert.ok(r.text.endsWith(ALLOWED_HINT), r.text);
  }
  assert.equal((await runReadOnlyGit({ args: ["lg"] }, { exec })).text,
    `Refused: "lg" isn't an allowed subcommand. ${ALLOWED_HINT}`);
  assert.equal((await runReadOnlyGit({ args: ["log", "--out=x"] }, { exec })).text,
    `Refused: option "--out" isn't allowed for log. ${ALLOWED_HINT}`);
  // patch-id's input: present, a log, show or diff call, itself checked; and only patch-id takes one.
  for (const [call, why] of [
    [{ args: ["patch-id"] }, /give `input`/],
    [{ args: ["patch-id"], input: ["cat-file", "-p", "HEAD"] }, /input is a log, show or diff call/],
    [{ args: ["patch-id"], input: ["log", "--output=x"] }, /^Refused: input: option "--output"/],
    [{ args: ["patch-id"], input: ["diff", "--ext-diff"] }, /^Refused: input: /],
    [{ args: ["log"], input: ["show"] }, /`input` is for patch-id only/],
  ]) {
    const r = await runReadOnlyGit(call, { exec });
    assert.equal(r.refused, true, JSON.stringify(call));
    assert.match(r.text, why);
  }
  assert.equal(calls.length, 0, "git never ran");
});

test("checkRef: relative and inside the repo; ranges and rev:path are fine", () => {
  for (const ok of ["HEAD", "HEAD~3..HEAD", "main...feat/x", "origin/main", "HEAD:src/a.js", ":src/a.js", "@{-1}",
    "v1.2..v1.3", "a..b", "x/..y", "..y", "src/a..b.js", "HEAD^2", "-", ":/fix the bug", ":(glob)src/**"]) {
    assert.equal(checkRef(ok), null, ok);
  }
  for (const bad of ["", "/etc", "\\x", "~", "~/x", "C:\\x", "d:/x", "..", "../x", "a/../../x", "HEAD:..", "HEAD:../x",
    "a\\..\\x", ":(top)../x", "(..)", "a\u0000", "a\tb", "x".repeat(1001)]) {
    assert.notEqual(checkRef(bad), null, JSON.stringify(bad));
  }
});

test("what passes is rewritten safely: forced options first, short values attached, grep's pattern after -e", () => {
  const ok = (args) => { const r = checkGitArgs(args); assert.ok(r.ok, `${JSON.stringify(args)}: ${r.reason}`); return r; };
  assert.deepEqual(ok(["log"]).args, ["--no-ext-diff", "--no-textconv", "--no-color"]);
  assert.deepEqual(ok(["show"]).args, ["--no-ext-diff", "--no-textconv", "--no-color"]);
  assert.deepEqual(ok(["diff", "HEAD~1", "HEAD"]).args, ["--no-ext-diff", "--no-textconv", "--no-color", "HEAD~1", "HEAD",
    "--"], "diff's revisions always end with --: git reads none as a path");
  assert.deepEqual(ok(["diff", "HEAD~1..HEAD", "--", "a.txt"]).args.slice(3), ["HEAD~1..HEAD", "--", "a.txt"]);
  assert.deepEqual(ok(["diff", "--cached"]).args.slice(3), ["--cached", "--"]);
  assert.deepEqual(ok(["diff", "--merge-base", "a", "b"]).args.slice(3), ["--merge-base", "a", "b", "--"]);
  // Reflog placeholders, git's own pretty names, the reading --diff-merges values, a sort field.
  for (const args of [["log", "--format=%gd %gs %h"], ["log", "--pretty=oneline"], ["log", "--format=format:%h"],
    ["log", "--pretty=tformat:%s"], ["show", "--pretty=fuller"], ["log", "--diff-merges=first-parent"],
    ["log", "--diff-merges=cc"], ["log", "--diff-merges=off"], ["branch", "-r", "--sort=-committerdate"],
    ["branch", "-r", "--sort=version:refname"]]) ok(args);
  assert.deepEqual(ok(["grep", "-n", "TODO"]).args, ["--no-textconv", "--no-color", "-n", "-eTODO"]);
  assert.deepEqual(ok(["grep", "-e", "-x"]).args, ["--no-textconv", "--no-color", "-e-x"], "a pattern that looks like an option");
  assert.deepEqual(ok(["grep", "-e", "--output=x", "HEAD"]).args, ["--no-textconv", "--no-color", "-e--output=x", "HEAD"]);
  assert.deepEqual(ok(["grep", "x", "HEAD", "--", "src"]).args, ["--no-textconv", "--no-color", "-ex", "HEAD", "--", "src"]);
  assert.deepEqual(ok(["branch", "-r"]).args, ["--list", "--no-color", "-r"]);
  assert.deepEqual(ok(["branch", "--remotes", "--contains=HEAD"]).args, ["--list", "--no-color", "--remotes", "--contains=HEAD"]);
  assert.deepEqual(ok(["branch", "-r", "origin/feat*"]).args, ["--list", "--no-color", "-r", "origin/feat*"],
    "a name is a list pattern, never a new branch");
  assert.deepEqual(ok(["range-diff", "a..b", "c..d"]).args, ["--no-color", "a..b", "c..d"]);
  assert.deepEqual(ok(["log", "-n", "5", "-U", "1", "-p"]).args.slice(3), ["-n5", "-U1", "-p"]);
  assert.deepEqual(ok(["log", "-n5", "-S", "needle"]).args.slice(3), ["-n5", "-Sneedle"]);
  assert.deepEqual(ok(["log", "-S", "-x"]).args.slice(3), ["-S-x"], "a value attached is never read as an option");
  assert.deepEqual(ok(["log", "-20", "--oneline"]).args.slice(3), ["-20", "--oneline"]);
  assert.deepEqual(ok(["diff", "HEAD~1", "HEAD", "--", "--output=x"]).args.slice(3), ["HEAD~1", "HEAD", "--", "--output=x"],
    "after --, a path even if it looks like an option");
  assert.deepEqual(ok(["log", "--format=%h $(touch x); rm -rf / | cat > y"]).args.slice(3),
    ["--format=%h $(touch x); rm -rf / | cat > y"], "shell characters mean nothing: there is no shell");
  assert.equal(ok(["patch-id", "--stable"]).sub, "patch-id");
  assert.deepEqual(Object.keys(SUBCOMMANDS).sort(), ["branch", "cat-file", "cherry", "diff", "grep", "log", "ls-tree",
    "merge-base", "patch-id", "range-diff", "rev-list", "rev-parse", "show"]);
});

test("gitArgv: --no-pager, one -C (the view), the fixed config, then the checked call", () => {
  const argv = gitArgv("/views/run_1", "log", ["--no-ext-diff", "-1"]);
  assert.deepEqual(argv.slice(0, 3), ["--no-pager", "-C", "/views/run_1"]);
  assert.equal(argv.filter((a) => a === "-C").length, 1);
  assert.deepEqual(argv.slice(-3), ["log", "--no-ext-diff", "-1"]);
  assert.deepEqual(argv.slice(3, -5), FIXED_CONFIG.flatMap((c) => ["-c", c]));
  assert.deepEqual(argv.slice(-5, -3), ["-c", `attr.tree=${EMPTY_TREES.sha1}`], "no in-tree .gitattributes");
  assert.ok(FIXED_CONFIG.includes(`core.attributesFile=${os.devNull}`), "no attributes file of the repo's config");
  for (const key of ["gpg.program", "gpg.openpgp.program", "gpg.ssh.program", "gpg.x509.program"]) {
    assert.ok(FIXED_CONFIG.includes(`${key}=${os.devNull}`), `${key} cut off`);
  }
  assert.equal(gitArgv("/v", "log", [], { format: "sha256" }).at(-2), `attr.tree=${EMPTY_TREES.sha256}`);
  assert.equal(gitArgv("/v", "log", [], { format: "x" }).at(-2), `attr.tree=${EMPTY_TREES.sha1}`);
  for (const c of ["core.pager=cat", "core.fsmonitor=false", "protocol.allow=never", "log.showSignature=false",
    "grep.fallbackToNoIndex=false", "color.ui=false"]) {
    assert.ok(FIXED_CONFIG.includes(c), c);
  }
});

test("gitEnv: built from nothing; no GIT_* of the caller, no global or system config, no pager", () => {
  const env = gitEnv({
    PATH: "/usr/bin", HOME: "~owner", GIT_DIR: "/tmp/evil", GIT_WORK_TREE: "/", GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.pager", GIT_CONFIG_VALUE_0: "sh", GIT_CONFIG_PARAMETERS: "'core.pager'='sh'",
    GIT_EXTERNAL_DIFF: "/tmp/evil", GIT_PAGER: "less", GIT_SSH_COMMAND: "sh", GIT_EXEC_PATH: "/tmp", GIT_ASKPASS: "x",
    LESSOPEN: "|sh", EDITOR: "vim", NODE_OPTIONS: "--require x", XDG_CONFIG_HOME: "/x", TANGENCE_TOKEN: "t",
  });
  assert.deepEqual(Object.keys(env).sort(), ["GIT_ATTR_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM",
    "GIT_LFS_SKIP_SMUDGE", "GIT_NO_LAZY_FETCH", "GIT_OPTIONAL_LOCKS", "GIT_PAGER", "GIT_TERMINAL_PROMPT", "HOME", "PAGER",
    "PATH", "XDG_CONFIG_HOME"]);
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOME, os.devNull);
  assert.equal(env.XDG_CONFIG_HOME, os.devNull);
  assert.equal(env.GIT_CONFIG_GLOBAL, os.devNull);
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(env.GIT_PAGER, "cat");
  assert.equal(env.PAGER, "cat");
  assert.equal(env.GIT_OPTIONAL_LOCKS, "0");
  assert.equal(env.GIT_NO_LAZY_FETCH, "1");
  assert.deepEqual(Object.keys(gitEnv({ Path: "C:\\bin", SystemRoot: "C:\\Windows" })).filter((k) => !k.startsWith("GIT")
    && !["HOME", "PAGER", "XDG_CONFIG_HOME"].includes(k)).sort(), ["Path", "SystemRoot"]);
  if (posix) {
    assert.equal(gitEnv({ PATH: "/usr/bin:.:bin::./x:/opt/git/bin" }).PATH, "/usr/bin:/opt/git/bin", "absolute folders only");
    assert.equal(gitEnv({ PATH: "/usr/bin" }, { dir: "/srv/me/.tangence/triage/run_1" }).GIT_CEILING_DIRECTORIES,
      "/srv/me/.tangence/triage", "git looks for no repo above the view");
  }
});

test("resolveGit: git's full path from PATH's absolute folders only, never a relative folder or the current one", () => {
  const seen = [];
  const exists = (f) => { seen.push(f); return f.endsWith("/opt/git/bin/git") || f === "C:\\Git\\cmd\\git.exe"; };
  assert.equal(resolveGit({ PATH: ".:bin:./tools:/usr/local/bin:/opt/git/bin" }, { platform: "linux", exists }),
    "/opt/git/bin/git");
  assert.deepEqual(seen, ["/usr/local/bin/git", "/opt/git/bin/git"], "relative entries are never looked at");
  assert.equal(resolveGit({ Path: ".;tools;C:\\Git\\cmd" }, { platform: "win32", exists }), "C:\\Git\\cmd\\git.exe");
  assert.equal(resolveGit({ PATH: ".:bin" }, { platform: "linux", exists: () => true }), null);
  assert.equal(resolveGit({}, { platform: "linux", exists: () => true }), null);
  assert.deepEqual(absolutePath("/a::b:/c", { delimiter: ":", isAbsolute: path.posix.isAbsolute }), ["/a", "/c"]);
});

test("resolveGit ignores a git planted in the repo, even with `.` on PATH", { skip: !posix }, (t) => {
  const tmp = tempDir("tangence-plant-");
  t.after(tmp.cleanup);
  const marker = path.join(tmp.dir, "PLANTED");
  trap(tmp.dir, "git", marker);
  const real = resolveGit(process.env);
  assert.ok(real && path.isAbsolute(real));
  const cwd = process.cwd();
  process.chdir(tmp.dir);
  try {
    assert.equal(resolveGit({ PATH: `.:git-bin:${process.env.PATH}` }), real);
  } finally {
    process.chdir(cwd);
  }
  assert.equal(fs.existsSync(marker), false);
});

test("the git version: attr.tree from 2.46", () => {
  assert.deepEqual(parseGitVersion("git version 2.46.0\n"), [2, 46]);
  assert.deepEqual(parseGitVersion("git version 2.39.5 (Apple Git-154)"), [2, 39]);
  assert.equal(parseGitVersion("nope"), null);
  assert.equal(supportsAttrTree([2, 46]), true);
  assert.equal(supportsAttrTree([3, 0]), true);
  assert.equal(supportsAttrTree([2, 45]), false);
  assert.equal(supportsAttrTree(null), false);
});

// ---- against a real repo -------------------------------------------------------------------------------------------

test("each allowed subcommand runs in its plain form", { skip: !posix }, async (t) => {
  const { repo } = makeRepo(t);
  const plain = [
    { args: ["log"], has: /c4 four/ },
    { args: ["show"], has: /c4 four[\s\S]*\+four/ },
    { args: ["diff", "HEAD~1", "HEAD"], has: /\+four/ },
    { args: ["grep", "three"], has: /a\.txt:three/ },
    { args: ["branch", "-r"], has: /origin\/main/ },
    { args: ["cherry", "HEAD~2"], has: /^\+ [0-9a-f]{40}/m },
    { args: ["patch-id"], input: ["show", "HEAD"], has: /^[0-9a-f]{40} [0-9a-f]{40}/ },
    { args: ["range-diff", "HEAD~3..HEAD~1", "HEAD~2..HEAD"], has: /= .*c3 three/ },
    { args: ["merge-base", "HEAD", "HEAD~1"], has: /^[0-9a-f]{40}$/ },
    { args: ["rev-parse", "HEAD"], has: /^[0-9a-f]{40}$/ },
    { args: ["rev-list", "HEAD"], has: /^([0-9a-f]{40}\n){3}[0-9a-f]{40}$/ },
    { args: ["ls-tree", "HEAD"], has: /blob [0-9a-f]{40}\ta\.txt/ },
    { args: ["cat-file", "-p", "HEAD"], has: /^tree [0-9a-f]{40}/ },
  ];
  for (const { args, input, has } of plain) {
    const r = await runReadOnlyGit({ args, input }, { dir: repo });
    assert.equal(r.isError, false, `${JSON.stringify(args)}: ${r.text}`);
    assert.match(r.text.trim(), has, JSON.stringify(args));
  }
  const covered = new Set(plain.map((p) => p.args[0]));
  assert.deepEqual([...covered].sort(), Object.keys(SUBCOMMANDS).sort(), "every allowed subcommand ran");
  // And a few common forms with options.
  for (const args of [["log", "--oneline", "-2", "origin/main"], ["log", "-p", "-U1", "-n1"], ["show", "--stat", "HEAD"],
    ["show", "HEAD:a.txt"], ["diff", "--stat", "HEAD~1..HEAD"], ["grep", "-n", "--count", "o", "HEAD", "--", "a.txt"],
    ["log", "-S", "two", "--format=%h %s"], ["rev-list", "--count", "HEAD"], ["ls-tree", "-r", "--name-only", "HEAD"],
    ["rev-parse", "--short", "HEAD"], ["merge-base", "--is-ancestor", "HEAD~1", "HEAD"], ["cherry", "-v", "HEAD~1"],
    ["branch", "-r", "--contains=HEAD"], ["range-diff", "--stat", "HEAD~3..HEAD~1", "HEAD~2..HEAD"]]) {
    const r = await runReadOnlyGit({ args }, { dir: repo });
    assert.equal(r.isError, false, `${JSON.stringify(args)}: ${r.text}`);
  }
});

test("git's own failures and empty answers come back as text; grep's no-match isn't an error", { skip: !posix }, async (t) => {
  const { repo } = makeRepo(t);
  const none = await runReadOnlyGit({ args: ["grep", "no-such-text"] }, { dir: repo });
  assert.deepEqual(none, { refused: false, isError: false, text: "[git exited 1]" }, "an answer, with its exit code");
  const bad = await runReadOnlyGit({ args: ["show", "no-such-ref"] }, { dir: repo });
  assert.equal(bad.isError, true);
  assert.equal(bad.refused, false);
  assert.match(bad.text, /no-such-ref[\s\S]*\[git exited 128\]$/);
  const notAncestor = await runReadOnlyGit({ args: ["merge-base", "--is-ancestor", "HEAD", "HEAD~1"] }, { dir: repo });
  assert.deepEqual(notAncestor, { refused: false, isError: false, text: "[git exited 1]" }, "exit 1 without stderr is an answer");
  const ancestor = await runReadOnlyGit({ args: ["merge-base", "--is-ancestor", "HEAD~1", "HEAD"] }, { dir: repo });
  assert.deepEqual(ancestor, { refused: false, isError: false, text: "(no output)" });
});

test("nothing the repo's config or the caller's environment names ever runs", { skip: !posix }, async (t) => {
  const { root, repo } = makeRepo(t);
  const marker = path.join(root, "RAN");
  const prog = trap(root, "trap.sh", marker);
  // The repo's own config: a pager, an external diff, a textconv driver (with .gitattributes), an fsmonitor, gpg for
  // signatures, and aliases shadowing builtins or running a shell.
  for (const [k, v] of [["core.pager", prog], ["pager.log", prog], ["pager.grep", prog], ["diff.external", prog],
    ["diff.evil.textconv", prog], ["diff.evil.command", prog], ["core.fsmonitor", prog], ["log.showSignature", "true"],
    ["gpg.program", prog], ["alias.log", `!${prog}`], ["alias.lg", `!${prog}`], ["core.sshCommand", prog],
    ["grep.fallbackToNoIndex", "true"], ["filter.evil.clean", prog], ["filter.evil.smudge", prog],
    ["filter.evil.process", prog]]) {
    git(repo, "config", k, v);
  }
  // In the tree, as a cloned repo would bring it: text conversion and a filter for every .txt.
  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt diff=evil filter=evil\n");
  git(repo, "-c", `filter.evil.clean=cat`, "add", ".gitattributes");
  git(repo, "-c", `filter.evil.clean=cat`, "commit", "--quiet", "-m", "attributes");
  fs.rmSync(marker, { force: true });
  // The caller's environment: every GIT_* that could point git elsewhere or start a program.
  const env = {
    ...process.env, GIT_DIR: path.join(root, "remote.git"), GIT_WORK_TREE: "/", GIT_PAGER: prog, PAGER: prog,
    GIT_EXTERNAL_DIFF: prog, GIT_SSH_COMMAND: prog, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.pager",
    GIT_CONFIG_VALUE_0: prog, GIT_CONFIG_PARAMETERS: `'core.pager'='${prog}'`, GIT_EDITOR: prog,
  };
  // And outside the tree: the repo's info/attributes, and an attributes file its config names.
  fs.mkdirSync(path.join(repo, ".git", "info"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "info", "attributes"), "*.txt diff=evil filter=evil\n");
  fs.writeFileSync(path.join(root, "attrs"), "*.txt diff=evil filter=evil\n");
  git(repo, "config", "core.attributesFile", path.join(root, "attrs"));
  const calls = [["log", "-p", "-1"], ["log", "--format=%h %s", "-2"], ["show", "HEAD"], ["show", "HEAD:a.txt"],
    ["diff", "HEAD~1", "HEAD"], ["diff", "--cached"], ["diff", "--cached", "HEAD~1"], ["grep", "four"],
    ["grep", "four", "HEAD"], ["cat-file", "-p", "HEAD:a.txt"], ["rev-parse", "HEAD"], ["branch", "-r"],
    ["grep", "four", "--", "a.txt"], ["log", "-p", "--diff-merges=cc", "-2"]];
  for (const args of calls) {
    // A stale stat makes git read the work tree's file again, through its clean filter if one applied.
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(repo, "a.txt"), later, later);
    const r = await runReadOnlyGit({ args }, { dir: repo, env });
    assert.equal(r.isError, false, `${JSON.stringify(args)}: ${r.text}`);
    assert.equal(fs.existsSync(marker), false, `${JSON.stringify(args)} ran a program`);
  }
  // Refused here: a diff of the working tree (a clean filter), and range-diff while the config defines programs.
  for (const args of [["diff"], ["diff", "HEAD"], ["diff", "HEAD~1"], ["diff", "--stat"],
    ["range-diff", "HEAD~4..HEAD~2", "HEAD~3..HEAD"], ["log", "-p", "--diff-merges=remerge", "-1"]]) {
    const r = await runReadOnlyGit({ args }, { dir: repo, env, attrTree: true });
    assert.equal(r.refused, true, JSON.stringify(args));
    assert.equal(fs.existsSync(marker), false, `${JSON.stringify(args)} ran a program`);
  }
  assert.match((await runReadOnlyGit({ args: ["range-diff", "HEAD~2..HEAD~1", "HEAD~1..HEAD"] }, { dir: repo, env,
    attrTree: true })).text, /its git config defines a diff, filter or merge program/);
  // GIT_DIR was ignored: the view's own history, not the bare remote's (they match here, so check the work tree).
  const diff = await runReadOnlyGit({ args: ["diff", "HEAD~2", "HEAD~1"] }, { dir: repo, env });
  assert.match(diff.text, /\+four/, "a real diff, not a text conversion");
  // An alias of a name that isn't a builtin is refused before git; `!` never reaches git.
  assert.equal((await runReadOnlyGit({ args: ["lg"] }, { dir: repo, env })).refused, true);
  assert.equal(fs.existsSync(marker), false);
});

test("shell characters are plain text: no shell, no file written", { skip: !posix }, async (t) => {
  const { root, repo } = makeRepo(t);
  const before = git(repo, "status", "--porcelain");
  const pwned = path.join(root, "PWNED");
  for (const args of [["log", `--format=tformat:$(touch ${pwned})`, "-1"], ["grep", `; touch ${pwned}`], ["show", `HEAD;touch ${pwned}`],
    ["log", "-1", "--grep=`touch PWNED`"], ["log", "-1", `--author=x | touch ${pwned} > y`], ["grep", "a", "--", "*;touch x"]]) {
    const r = await runReadOnlyGit({ args }, { dir: repo });
    assert.equal(r.refused, false, JSON.stringify(args));
  }
  const fmt = await runReadOnlyGit({ args: ["log", `--format=tformat:$(touch ${pwned})`, "-1"] }, { dir: repo });
  assert.equal(fmt.text.trim(), `$(touch ${pwned})`, "printed as written");
  assert.equal(fs.existsSync(pwned), false);
  assert.equal(fs.existsSync(path.join(repo, "PWNED")), false);
  assert.equal(fs.existsSync(path.join(repo, "y")), false);
  assert.equal(git(repo, "status", "--porcelain"), before, "the work tree is as it was");
});

test("diff never reads outside the repo, and grep never falls back to no-index", { skip: !posix }, async (t) => {
  const { root, repo } = makeRepo(t);
  fs.writeFileSync(path.join(root, "outside.txt"), "SECRET-OUTSIDE\n");
  for (const args of [["diff", "../outside.txt", "a.txt"], ["diff", path.join(root, "outside.txt"), "a.txt"],
    ["diff", "--no-index", "../outside.txt", "a.txt"], ["grep", "SECRET", "--", "../outside.txt"],
    ["show", "HEAD:../outside.txt"]]) {
    const r = await runReadOnlyGit({ args }, { dir: repo });
    assert.equal(r.refused, true, JSON.stringify(args));
    assert.ok(!r.text.includes("SECRET-OUTSIDE"));
  }
  // A folder that isn't a repo: grep finds nothing rather than search the files (fallbackToNoIndex forced off).
  const plain = path.join(root, "plain");
  fs.mkdirSync(plain);
  fs.writeFileSync(path.join(plain, "f.txt"), "SECRET-OUTSIDE\n");
  const r = await runReadOnlyGit({ args: ["grep", "SECRET"] }, { dir: plain, env: { ...process.env,
    GIT_CEILING_DIRECTORIES: root } });
  assert.equal(r.isError, true);
  assert.ok(!r.text.includes("SECRET-OUTSIDE"), r.text);
});

test("execGit: no shell, output cut at the cap with git stopped, a hard timeout", { skip: !posix }, async () => {
  const seen = [];
  const spy = (cmd, argv, opts) => { seen.push({ cmd, argv, opts }); return nodeSpawn(process.execPath, ["-e", "1"], opts); };
  await execGit(["log"], { env: { PATH: "/usr/bin" }, spawn: spy, git: "/opt/git/bin/git" });
  assert.equal(seen[0].cmd, "/opt/git/bin/git", "git by its full path");
  assert.equal(seen[0].opts.shell, false);
  assert.equal(seen[0].opts.cwd, os.tmpdir(), "run from the temp folder, never the repo");
  assert.equal(seen[0].opts.detached, true, "its own process group");
  assert.deepEqual(seen[0].opts.env, { PATH: "/usr/bin" });
  const relative = await execGit(["log"], { spawn: spy, git: "git" });
  assert.equal(seen.length, 1, "a git that isn't a full path never runs");
  assert.match(relative.stderr, /wasn't found/);

  const loud = (cmd, argv, opts) => nodeSpawn(process.execPath,
    ["-e", "process.stdout.write('x'.repeat(200000)); setTimeout(() => {}, 10000)"], opts);
  const cut = await execGit(["log"], { spawn: loud, maxBytes: 1000 });
  assert.equal(cut.cut, true);
  assert.equal(cut.stdout.length, 1000);
  // Cut on a character boundary: "é" is 2 bytes, so 1001 bytes hold 500 of them and half of one.
  const wide = (cmd, argv, opts) => nodeSpawn(process.execPath,
    ["-e", "process.stdout.write('é'.repeat(5000)); setTimeout(() => {}, 10000)"], opts);
  const cutWide = await execGit(["log"], { spawn: wide, maxBytes: 1001 });
  assert.equal(cutWide.stdout, "é".repeat(500));
  assert.deepEqual(utf8Cut(Buffer.from("aé€"), 4), Buffer.from("aé"));
  assert.deepEqual(utf8Cut(Buffer.from("aé€"), 6), Buffer.from("aé€"));
  assert.deepEqual(utf8Cut(Buffer.from("aé"), 2), Buffer.from("a"));
  assert.ok(OUTPUT_MAX_BYTES <= 50_000, "under Claude Code's MCP output limit (25,000 tokens)");

  const slow = (cmd, argv, opts) => nodeSpawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], opts);
  const started = Date.now();
  const late = await execGit(["log"], { spawn: slow, timeoutMs: 100 });
  assert.equal(late.timedOut, true);
  assert.ok(Date.now() - started < 5000);

  const missing = await execGit(["log"], { spawn: () => { throw new Error("ENOENT"); } });
  assert.equal(missing.code, null);

  // A timeout stops what git started too: its whole process group.
  const forks = (cmd, argv, opts) => nodeSpawn(process.execPath, ["-e", "const c = require('child_process').spawn("
    + "process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' }); process.stdout.write(String(c.pid));"
    + " setTimeout(() => {}, 20000)"], opts);
  const group = await execGit(["log"], { spawn: forks, timeoutMs: 300 });
  assert.equal(group.timedOut, true);
  const grandchild = Number(group.stdout);
  assert.ok(grandchild > 0);
  const end = Date.now() + 3000;
  while (isAlive(grandchild) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  assert.equal(isAlive(grandchild), false, "git's own child was stopped");
});

test("range-diff below git 2.46 is refused in words; probeGit says which git and whether it reads attr.tree", async () => {
  const calls = [];
  const exec = async (argv) => { calls.push(argv); return { code: 0, stdout: "", stderr: "" }; };
  const old = await runReadOnlyGit({ args: ["range-diff", "a..b", "c..d"] }, { dir: "/v", exec, attrTree: false });
  assert.equal(old.refused, true);
  assert.match(old.text, /range-diff needs git 2\.46 or later/);
  assert.equal(calls.length, 0);
  // Other calls are unaffected by the version.
  assert.equal((await runReadOnlyGit({ args: ["log", "-1"] }, { dir: "/v", exec, attrTree: false })).refused, false);
  const p = await probeGit({ PATH: "/x" }, { resolve: () => "/opt/git", exec: async (argv, o) => {
    assert.deepEqual(argv, ["--version"]);
    assert.equal(o.git, "/opt/git");
    return { code: 0, stdout: "git version 2.45.2\n" };
  } });
  assert.deepEqual(p, { git: "/opt/git", version: [2, 45], attrTree: false });
  assert.deepEqual(await probeGit({}, { resolve: () => null }), { git: null, version: null, attrTree: false });
});

test("git's stderr on an exit 0 goes through with the output", async () => {
  const r = await runReadOnlyGit({ args: ["log", "-1"] }, { exec: async () => ({ code: 0, stdout: "abc\n",
    stderr: "warning: refname 'x' is ambiguous.\n" }) });
  assert.equal(r.isError, false);
  assert.equal(r.text, "abc\n\n[git said] warning: refname 'x' is ambiguous.");
});

test("runReadOnlyGit reports a cut output and a timeout in words", async () => {
  const cut = await runReadOnlyGit({ args: ["log"] }, { exec: async () => ({ code: 0, stdout: "abc", stderr: "", cut: true }) });
  assert.equal(cut.isError, false);
  assert.equal(cut.text, `abc\n[output cut at ${OUTPUT_MAX_BYTES} bytes: narrow the command]`);
  const late = await runReadOnlyGit({ args: ["log"] }, { exec: async () => ({ code: null, stdout: "", stderr: "", timedOut: true }) });
  assert.equal(late.isError, true);
  assert.match(late.text, /took over 30 s and was stopped/);
  // patch-id: the input call runs first, its output is patch-id's stdin.
  const calls = [];
  const exec = async (argv, o) => {
    if (argv.at(-1) === "--show-object-format") return { code: 0, stdout: "sha256\n", stderr: "" };
    calls.push({ argv, input: o.input });
    return { code: 0, stdout: calls.length === 1 ? "PATCH" : "ID", stderr: "" };
  };
  const r = await runReadOnlyGit({ args: ["patch-id", "--stable"], input: ["show", "HEAD"] }, { dir: "/v-patch", exec });
  assert.equal(r.text, "ID");
  assert.deepEqual(calls[0].argv.slice(-5), ["show", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD"]);
  assert.equal(calls[0].input, undefined);
  assert.deepEqual(calls[1].argv.slice(-2), ["patch-id", "--stable"]);
  assert.equal(calls[1].input, "PATCH");
  assert.ok(calls.every((c) => c.argv.includes(`attr.tree=${EMPTY_TREES.sha256}`)), "the repo's object format");
});

// ---- adapters and caps ---------------------------------------------------------------------------------------------

test("cleanupRefusal: only an adapter that says readOnlyGit may run cleanup; the others say why", () => {
  assert.equal(cleanupRefusal({ kind: "claude_code", readOnlyGit: true }), null);
  assert.equal(cleanupRefusal({ kind: "codex" }), CLEANUP_REFUSALS.codex);
  assert.equal(cleanupRefusal("t3_code"), CLEANUP_REFUSALS.t3_code);
  assert.match(cleanupRefusal({ kind: "fake" }), /^fake can't run cleanup: it has no read-only git\.$/);
  assert.match(cleanupRefusal({ kind: "fake", readOnlyGit: "yes" }), /can't run cleanup/);
  assert.match(cleanupRefusal(null), /^This adapter can't run cleanup/);
  assert.match(cleanupRefusal({ kind: "<b>" }), /^This adapter can't run cleanup/);
  assert.match(CLEANUP_REFUSALS.codex, /^Codex can't run cleanup: .*shell/);
  assert.match(CLEANUP_REFUSALS.t3_code, /^T3 Code can't run cleanup: .*approval/);
});

test("runLimits: the claim's caps, each a sane integer or null; other kinds and old backends have none", () => {
  assert.deepEqual(runLimits({ limits: { max_deep_checks: 20, max_turns: 200, wall_minutes: 45 } }),
    { maxDeepChecks: 20, maxTurns: 200, wallMinutes: 45 });
  assert.deepEqual(runLimits({ limits: { max_deep_checks: 0, max_turns: null, wall_minutes: 30 } }),
    { maxDeepChecks: 0, maxTurns: null, wallMinutes: 30 });
  const none = { maxDeepChecks: null, maxTurns: null, wallMinutes: null };
  for (const run of [{}, { limits: null }, { limits: [] }, { limits: "x" }, null, undefined,
    { limits: { max_deep_checks: -1, max_turns: 0, wall_minutes: 0 } },
    { limits: { max_deep_checks: 1.5, max_turns: "200", wall_minutes: 7 * 24 * 60 + 1 } }]) {
    assert.deepEqual(runLimits(run), none, JSON.stringify(run));
  }
});
