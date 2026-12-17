// Read-only git for a cleanup run (forge-ai cleanup agent D15, brief 05 step 6). The session has no shell: it reads
// history through one MCP tool, `git`, served by git-mcp.mjs, which the adapter starts for the run and allows alone.
// Each call is an argument list (never a command line, so no shell metacharacter means anything), checked here
// against an allowlist, then run as `git --no-pager -C <view> -c … <subcommand> <forced options> <args>` with an
// environment built from nothing.
//
// The rules, each a refusal with its reason:
// - the first argument is the subcommand, one of SUBCOMMANDS: no global option (`-c`, `-C`, `--git-dir`,
//   `--work-tree`, `--namespace`, `--exec-path`, `-p`…) and no alias (git runs a builtin before any alias of its name);
// - every option is matched exactly against that subcommand's allowlist, so an abbreviation git would accept (`--out`
//   for `--output`, `--ext` for `--ext-diff`) is unknown here; a short option takes its value attached (`-n5`) or as the
//   next argument where listed, and is passed on attached; a long one takes it as `--name=value`, so every other argument is a revision or a path;
//   bundled short options (`-pO`) are refused;
// - revisions and paths are relative and stay inside the repo: no leading `/`, `\`, `~` or drive, no `..` segment;
//   after `--`, pathspecs follow the same rule. So `diff` never falls back to `--no-index` (which reads files outside
//   the repo when a path points outside it), and `grep.fallbackToNoIndex` is off;
// - formats can't verify signatures (`%G…`, `%(signature…)`, `--show-signature`): that runs gpg;
// - `branch` only lists remote branches (`-r` required, `--list` forced: no name creates or renames a branch);
// - `cat-file` has no `--filters`, `--textconv` or `--batch*`; `patch-id` reads the output of another allowed command
//   (`input`), never a file;
// - forced: `--no-ext-diff --no-textconv --no-color` for log, show and diff (and `--no-textconv` for grep), so no
//   external diff or text conversion program runs; `core.pager=cat`, `GIT_PAGER=cat`, `--no-pager`;
//   `core.fsmonitor=false`; `protocol.allow=never` and `GIT_NO_LAZY_FETCH=1` (no network, even for a partial clone);
//   `GIT_OPTIONAL_LOCKS=0` (no index refresh written); `attr.tree` at the empty tree, so the repo's `.gitattributes`
//   name no text conversion or filter program (range-diff's inner log takes no `--no-textconv`, and a worktree diff
//   would run a clean filter); git before 2.46 ignores that key;
// - the environment: PATH only (and SystemRoot on Windows), then fixed values. No GIT_* variable of the agent's or the
//   connector's reaches git (GIT_DIR, GIT_CONFIG_*, GIT_EXTERNAL_DIFF, GIT_SSH_COMMAND…); the global and system
//   configs and attributes are off (GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM, GIT_ATTR_NOSYSTEM, HOME and
//   XDG_CONFIG_HOME at the null device), so neither defines a driver, a pager or a hook for this call. The repo's own
//   `.git/config` is the owner's and still applies (see the README's note on cleanup runs).
import os from "node:os";
import { spawn as nodeSpawn } from "node:child_process";

/** The MCP server's name in the agent's config and its one tool: Claude Code calls it `mcp__tangence-git__git`. */
export const GIT_SERVER = "tangence-git";
export const GIT_TOOL = "git";

export const ARGS_MAX = 64;
export const ARG_MAX_CHARS = 1000;
/** What one call returns at most; the rest is cut with a line that says so. */
export const OUTPUT_MAX_BYTES = 400_000;
export const GIT_TIMEOUT_MS = 30_000;

const NUM = /^\d{1,6}$/;
const WORD = /^[a-z][a-z-]{0,30}$/;

// ---- value checks --------------------------------------------------------------------------------------------------

const num = (v) => (NUM.test(v) ? null : "expects a number");
const word = (v) => (WORD.test(v) ? null : "expects a plain word");
const text = (v) => (v.length <= ARG_MAX_CHARS ? null : "is too long");
const format = (v) => (/%G|%\(\s*signature/i.test(v) ? "can't verify signatures (that runs gpg)" : text(v));
const rev = (v) => checkRef(v);
const stat = (v) => (/^\d{1,5}(,\d{1,5}){0,2}$/.test(v) ? null : "expects <width>[,<name-width>[,<count>]]");
const filter = (v) => (/^[ACDMRTUXBacdmrtuxb*]{1,16}$/.test(v) ? null : "expects diff-filter letters");
const oneOf = (...ok) => (v) => (ok.includes(v) ? null : `expects one of ${ok.join(", ")}`);

/**
 * A revision or a path as an argument: relative, inside the repo. Refuses a leading `/`, `\` or `~`, a drive (`C:\`),
 * a `..` path segment (`../x`, `a/../../b`; a range `a..b` is fine), NUL and control characters. Null when fine,
 * else the reason.
 */
export function checkRef(arg) {
  if (typeof arg !== "string" || !arg) return "is empty";
  if (arg.length > ARG_MAX_CHARS) return "is too long";
  if (/[\u0000-\u001f\u007f]/.test(arg)) return "holds a control character";
  if (/^[/\\~]/.test(arg) || /^[A-Za-z]:[/\\]/.test(arg)) return "points outside the repo";
  // `rev:path` and `:path` read a path in a tree, and `:(top)path` is pathspec magic: the same rule for the path part.
  if (arg.split(/[/\\:()]/).some((seg) => seg === "..")) return "points outside the repo";
  return null;
}

// ---- the allowlists ------------------------------------------------------------------------------------------------

const flags = (...names) => Object.fromEntries(names.map((n) => [n, true]));

/** Diff output options (log, show, diff). */
const DIFF = {
  ...flags("-p", "-u", "--patch", "-s", "--no-patch", "--raw", "--stat", "--numstat", "--shortstat",
    "--compact-summary", "--summary", "--name-only", "--name-status", "--word-diff", "-w", "--ignore-all-space", "-b",
    "--ignore-space-change", "--ignore-blank-lines", "--ignore-space-at-eol", "--find-renames", "--find-copies", "-M",
    "--no-renames", "--full-index", "--minimal", "--patience", "--histogram", "-R", "--no-prefix",
    "--function-context", "-W", "--pickaxe-all", "--pickaxe-regex", "--relative", "-z", "--exit-code", "--quiet",
    "--abbrev", "--no-abbrev"),
  "--diff-filter=": filter, "--unified=": num, "--stat=": stat, "--word-diff=": oneOf("plain", "porcelain", "none"),
  "--abbrev=": num, "--color=": oneOf("never"),
};
const DIFF_SHORT = { "-U": num, "-S": text, "-G": text };

/** Revision walking and commit formatting (log, rev-list; show takes them too). */
const WALK = {
  ...flags("--oneline", "--graph", "--decorate", "--no-decorate", "--all", "--branches", "--remotes", "--tags",
    "--merges", "--no-merges", "--first-parent", "--reverse", "--date-order", "--topo-order", "--author-date-order",
    "--follow", "--cherry-pick", "--cherry-mark", "--cherry", "--left-right", "--left-only", "--right-only",
    "--boundary", "--ancestry-path", "--full-history", "--simplify-by-decoration", "--abbrev-commit",
    "--no-abbrev-commit", "--source", "--parents", "--children", "-i", "--regexp-ignore-case", "--all-match",
    "--invert-grep", "-E", "--extended-regexp", "-F", "--fixed-strings", "--full-diff", "-m", "--cc", "--no-walk",
    "--pretty", "--no-notes", "--timestamp"),
  "--format=": format, "--pretty=": format, "--date=": text, "--since=": text, "--after=": text, "--until=": text,
  "--before=": text, "--author=": text, "--committer=": text, "--grep=": text, "--max-count=": num, "--skip=": num,
  "--decorate=": oneOf("short", "full", "auto", "no"), "--diff-merges=": word, "--min-parents=": num,
  "--max-parents=": num,
};
const WALK_SHORT = { "-n": num };

/**
 * Per subcommand: `opts` (a flag, or `--name=` with its value check), `short` (`-x` with its value check, attached or
 * next), `numeric` (`-<n>`), `forced` (options always passed), `positional` (`refs`; `grep`: the first is the pattern
 * unless `-e` gives it; `none`), `paths` (a `--` and pathspecs after it), `needs` (a check of the whole call).
 */
export const SUBCOMMANDS = Object.freeze({
  log: { opts: { ...WALK, ...DIFF }, short: { ...WALK_SHORT, ...DIFF_SHORT }, numeric: true,
    forced: ["--no-ext-diff", "--no-textconv", "--no-color"], positional: "refs", paths: true },
  show: { opts: { ...WALK, ...DIFF }, short: { ...WALK_SHORT, ...DIFF_SHORT }, numeric: true,
    forced: ["--no-ext-diff", "--no-textconv", "--no-color"], positional: "refs", paths: true },
  diff: { opts: { ...DIFF, ...flags("--cached", "--staged", "--merge-base") }, short: DIFF_SHORT,
    forced: ["--no-ext-diff", "--no-textconv", "--no-color"], positional: "refs", paths: true },
  grep: {
    opts: {
      ...flags("-n", "--line-number", "-i", "--ignore-case", "-w", "--word-regexp", "-v", "--invert-match", "-l",
        "--files-with-matches", "-L", "--files-without-match", "--count", "-E", "--extended-regexp", "-F",
        "--fixed-strings", "-G", "--basic-regexp", "-P", "--perl-regexp", "-h", "-H", "--full-name", "-I",
        "--name-only", "--and", "--or", "--not", "--all-match", "-p", "--show-function", "-W", "--function-context",
        "--heading", "--break", "--cached", "-z", "--column", "-q", "--quiet"),
      "--max-depth=": num, "--context=": num, "--after-context=": num, "--before-context=": num,
      "--max-count=": num,
    },
    // No `-c` (count) or `-C` (context): `--count` and `--context=` say the same, and `-c`/`-C` stay refused everywhere.
    short: { "-e": text, "-A": num, "-B": num, "-m": num },
    forced: ["--no-textconv", "--no-color"], positional: "grep", paths: true,
  },
  branch: {
    opts: { ...flags("-r", "--remotes", "--list", "-v", "-vv", "--verbose", "--no-color", "--no-abbrev"),
      "--contains=": rev, "--no-contains=": rev, "--merged=": rev, "--no-merged=": rev, "--points-at=": rev,
      "--sort=": text, "--format=": format, "--abbrev=": num },
    short: {}, forced: ["--list", "--no-color"], positional: "refs", paths: false,
    needs: (parsed) => (parsed.options.some((o) => o === "-r" || o === "--remotes") ? null
      : "branch is read-only here: `branch -r`, listing the remote branches"),
  },
  cherry: { opts: flags("-v", "--abbrev"), short: {}, positional: "refs", paths: false,
    extra: { "--abbrev=": num } },
  "patch-id": { opts: flags("--stable", "--unstable", "--verbatim"), short: {}, positional: "none", paths: false,
    input: true },
  "range-diff": {
    opts: { ...flags("--no-dual-color", "--left-only", "--right-only", "--stat", "-s", "--no-patch", "--no-notes"),
      "--creation-factor=": num },
    short: {}, forced: ["--no-color"], positional: "refs", paths: false,
  },
  "merge-base": { opts: flags("--is-ancestor", "--all", "--octopus", "--fork-point", "--independent"), short: {},
    positional: "refs", paths: false },
  "rev-parse": {
    opts: { ...flags("--verify", "--quiet", "-q", "--short", "--abbrev-ref", "--symbolic", "--symbolic-full-name",
      "--is-inside-work-tree", "--is-shallow-repository", "--show-toplevel", "--all", "--branches", "--remotes",
      "--tags"), "--short=": num, "--abbrev-ref=": oneOf("strict", "loose") },
    short: {}, positional: "refs", paths: false,
  },
  "rev-list": { opts: { ...WALK, ...flags("--count") }, short: WALK_SHORT, numeric: true, positional: "refs",
    paths: true },
  "ls-tree": {
    opts: { ...flags("-r", "-t", "-d", "-l", "--long", "--name-only", "--name-status", "--object-only", "--full-name",
      "--full-tree", "--abbrev", "-z"), "--abbrev=": num, "--format=": format },
    short: {}, positional: "refs", paths: false,
  },
  "cat-file": { opts: flags("-t", "-s", "-p", "-e"), short: {}, positional: "refs", paths: false },
});

/** The subcommands `input` (patch-id's stdin) may come from. */
const INPUT_SUBCOMMANDS = ["log", "show", "diff"];

/** The refusal's tail: what the session can do instead. */
export const ALLOWED_HINT = "Read-only git: log, show, diff, grep, branch -r, cherry, patch-id (with input), "
  + "range-diff, merge-base, rev-parse, rev-list, ls-tree, cat-file, with their reading options; long options as "
  + "--name=value; paths relative to the repo.";

class Refused extends Error {}
const refuse = (reason) => { throw new Refused(reason); };
const show = (arg) => JSON.stringify(String(arg).slice(0, 80));

/**
 * Checks one call's arguments. `{ok: true, sub, args}` (the arguments to pass after the subcommand, forced options
 * first) or `{ok: false, reason}`.
 */
export function checkGitArgs(args) {
  try {
    return { ok: true, ...parse(args) };
  } catch (err) {
    if (err instanceof Refused) return { ok: false, reason: err.message };
    throw err;
  }
}

function parse(args) {
  if (!Array.isArray(args) || args.length === 0) refuse("no subcommand");
  if (args.length > ARGS_MAX) refuse(`more than ${ARGS_MAX} arguments`);
  for (const a of args) {
    if (typeof a !== "string") refuse("every argument is a string");
    if (a.length > ARG_MAX_CHARS) refuse(`argument ${show(a)} is too long`);
    if (a.includes("\u0000")) refuse("an argument holds a NUL");
  }
  const [sub, ...rest] = args;
  if (sub.startsWith("-")) refuse(`${show(sub)}: no option before the subcommand (the folder and config are fixed)`);
  if (!Object.hasOwn(SUBCOMMANDS, sub)) refuse(`${show(sub)} isn't an allowed subcommand`);
  const spec = SUBCOMMANDS[sub];
  const opts = { ...spec.opts, ...(spec.extra ?? {}) };
  const options = [];
  const positionals = [];
  const pathspecs = [];
  let pattern = false; // grep: a pattern was given with -e
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === "--") {
      if (!spec.paths) refuse(`${sub} takes no paths after --`);
      for (const p of rest.slice(i + 1)) {
        const why = checkRef(p);
        if (why) refuse(`path ${show(p)} ${why}`);
        pathspecs.push(p);
      }
      break;
    }
    if (a.startsWith("-") && a !== "-") {
      if (spec.numeric && /^-\d{1,6}$/.test(a)) { options.push(a); continue; }
      if (a.startsWith("--")) {
        const eq = a.indexOf("=");
        if (eq < 0) {
          if (opts[a] === true) { options.push(a); continue; }
          if (typeof opts[`${a}=`] === "function") refuse(`${show(a)} takes its value as ${a}=<value>`);
          refuse(`option ${show(a)} isn't allowed for ${sub}`);
        }
        const name = a.slice(0, eq + 1);
        const check = opts[name];
        if (typeof check !== "function") refuse(`option ${show(a.slice(0, eq))} isn't allowed for ${sub}`);
        const why = check(a.slice(eq + 1));
        if (why) refuse(`${a.slice(0, eq)} ${why}`);
        options.push(a);
        continue;
      }
      // A short option: exactly a listed flag, or a listed value option with its value attached or next.
      if (opts[a] === true) { options.push(a); continue; }
      const key = a.slice(0, 2);
      const check = spec.short?.[key];
      if (typeof check !== "function") refuse(`option ${show(a)} isn't allowed for ${sub}`);
      let value = a.slice(2);
      if (!value) {
        if (i + 1 >= rest.length) refuse(`${key} needs a value`);
        value = rest[i + 1];
        i += 1;
      }
      if (!value) refuse(`${key} needs a value`);
      const why = check(value);
      if (why) refuse(`${key} ${why}`);
      if (sub === "grep" && key === "-e") pattern = true;
      // Attached: git takes `-U<n>` only that way, and a value attached is never read as an option or a revision.
      options.push(`${key}${value}`);
      continue;
    }
    if (spec.positional === "none") refuse(`${sub} takes no arguments here`);
    if (spec.positional === "grep" && !pattern && positionals.length === 0) {
      // The pattern: any text (a regex), passed after `-e` so git never reads it as an option.
      if (a.length > ARG_MAX_CHARS) refuse("the pattern is too long");
      if (!a) refuse("the pattern is empty");
      pattern = true;
      options.push(`-e${a}`);
      continue;
    }
    const why = checkRef(a);
    if (why) refuse(`${show(a)} ${why}`);
    positionals.push(a);
  }
  if (sub === "grep" && !pattern) refuse("grep needs a pattern");
  const parsed = { options, positionals, pathspecs };
  const need = spec.needs?.(parsed);
  if (need) refuse(need);
  const out = [...(spec.forced ?? []), ...options, ...positionals, ...(pathspecs.length ? ["--", ...pathspecs] : [])];
  return { sub, args: out };
}

/** Checks patch-id's `input`: one call of log, show or diff whose output patch-id reads. */
export function checkInput(input) {
  const r = checkGitArgs(input);
  if (!r.ok) return { ok: false, reason: `input: ${r.reason}` };
  if (!INPUT_SUBCOMMANDS.includes(r.sub)) return { ok: false, reason: "input is a log, show or diff call" };
  return r;
}

// ---- running it ----------------------------------------------------------------------------------------------------

/** The config every call carries (`-c`), whatever the repo's own config says. */
export const FIXED_CONFIG = Object.freeze([
  "core.pager=cat", "core.fsmonitor=false", "protocol.allow=never", "log.showSignature=false",
  "grep.fallbackToNoIndex=false", "color.ui=false", "submodule.recurse=false",
]);

/** The empty tree, by object format: `attr.tree` points there, so no in-tree `.gitattributes` applies. */
export const EMPTY_TREES = Object.freeze({
  sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
});

/** git's argv for a checked call in `dir`; `format`: the repo's object format (sha1 when unknown). */
export function gitArgv(dir, sub, args, { format = "sha1" } = {}) {
  const tree = EMPTY_TREES[format] ?? EMPTY_TREES.sha1;
  return ["--no-pager", "-C", dir, ...FIXED_CONFIG.flatMap((c) => ["-c", c]), "-c", `attr.tree=${tree}`, sub, ...args];
}

const formats = new Map();

/** The object format of the repo at `dir` (one `rev-parse` per folder), "sha1" when git can't say. */
async function objectFormat(dir, env, exec) {
  if (formats.has(dir)) return formats.get(dir);
  const r = await exec(gitArgv(dir, "rev-parse", ["--show-object-format"]), { env });
  const format = r.code === 0 && Object.hasOwn(EMPTY_TREES, r.stdout.trim()) ? r.stdout.trim() : "sha1";
  if (r.code === 0) formats.set(dir, format);
  return format;
}

/** git's environment, built from nothing: PATH (and SystemRoot) of `env`, then fixed values. */
export function gitEnv(env = process.env) {
  const out = {};
  if (typeof env.PATH === "string") out.PATH = env.PATH;
  else if (typeof env.Path === "string") out.Path = env.Path;
  if (typeof env.SystemRoot === "string") out.SystemRoot = env.SystemRoot;
  return Object.assign(out, {
    HOME: os.devNull, XDG_CONFIG_HOME: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull,
    GIT_ATTR_NOSYSTEM: "1", GIT_PAGER: "cat", PAGER: "cat", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0", GIT_LFS_SKIP_SMUDGE: "1",
  });
}

/** Runs git once: `{code, stdout, stderr, cut, timedOut}`. Never a shell. */
export function execGit(argv, { env, input = null, timeoutMs = GIT_TIMEOUT_MS, spawn = nodeSpawn,
  maxBytes = OUTPUT_MAX_BYTES } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("git", argv, { env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      resolve({ code: null, stdout: "", stderr: "git couldn't start", cut: false, timedOut: false });
      return;
    }
    const out = [];
    let outBytes = 0;
    let err = "";
    let cut = false;
    let timedOut = false;
    let done = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill("SIGKILL"); } catch { /* gone */ } }, timeoutMs);
    child.stdout.on("data", (b) => {
      if (cut) return;
      if (outBytes + b.length > maxBytes) {
        out.push(b.subarray(0, maxBytes - outBytes));
        outBytes = maxBytes;
        cut = true;
        try { child.kill("SIGKILL"); } catch { /* gone */ }
        return;
      }
      out.push(b);
      outBytes += b.length;
    });
    child.stderr.on("data", (b) => { if (err.length < 8000) err += b.toString("utf8"); });
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: err.slice(0, 8000), cut, timedOut });
    };
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(cut ? 0 : code));
    child.stdin.on("error", () => { /* git may close stdin first */ });
    child.stdin.end(input ?? undefined);
  });
}

/**
 * One tool call: checks `args` (and patch-id's `input`), runs git in `dir`, and answers
 * `{refused, text, isError}`: the output, git's stderr and exit code when it failed, or the refusal.
 */
export async function runReadOnlyGit({ args, input = null }, { dir, env = process.env, exec = execGit } = {}) {
  const checked = checkGitArgs(args);
  if (!checked.ok) return refusal(checked.reason);
  let stdin = null;
  let from = null;
  if (checked.sub === "patch-id") {
    if (input == null) return refusal("patch-id reads a patch: give `input`, the log, show or diff call it reads");
    from = checkInput(input);
    if (!from.ok) return refusal(from.reason);
  } else if (input != null) {
    return refusal("`input` is for patch-id only");
  }
  const clean = gitEnv(env);
  const format = await objectFormat(dir, clean, exec);
  if (from) {
    const first = await exec(gitArgv(dir, from.sub, from.args, { format }), { env: clean });
    if (first.code !== 0) return result(first);
    stdin = first.stdout;
  }
  return result(await exec(gitArgv(dir, checked.sub, checked.args, { format }), { env: clean, input: stdin }));
}

function refusal(reason) {
  return { refused: true, isError: true, text: `Refused: ${reason}. ${ALLOWED_HINT}` };
}

function result(r) {
  if (r.timedOut) return { refused: false, isError: true, text: `git took over ${GIT_TIMEOUT_MS / 1000} s and was stopped.` };
  const parts = [r.stdout];
  if (r.cut) parts.push(`[output cut at ${OUTPUT_MAX_BYTES} bytes: narrow the command]`);
  const failed = r.code !== 0;
  if (failed && r.stderr.trim()) parts.push(r.stderr.trim());
  if (failed) parts.push(`[git exited ${r.code ?? "without a code"}]`);
  const text = parts.filter((p) => p !== "").join("\n");
  // grep and diff --exit-code end 1 on "nothing found / differences": an answer, not an error.
  return { refused: false, isError: failed && !(r.code === 1 && !r.stderr.trim()), text: text || "(no output)" };
}

// ---- which adapters can run cleanup -----------------------------------------------------------------------------------

/**
 * Why an adapter can't run a cleanup run (it can't hold the session to this git and nothing else), by adapter kind.
 * Claude Code can: no Bash, Edit or Write, and the `git` tool allowed alone (adapters/claude.mjs).
 */
export const CLEANUP_REFUSALS = Object.freeze({
  codex: "Codex can't run cleanup: its shell can't be limited to read-only git (a read-only sandbox still runs any "
    + "command).",
  t3_code: "T3 Code can't run cleanup: its threads take tools by approval in the app, so the shell can't be limited "
    + "to read-only git and no one answers the approvals.",
});

/** Null when `adapter` (an adapter object, or a kind) can run cleanup, else the reason in words. */
export function cleanupRefusal(adapter) {
  if (adapter && typeof adapter === "object" && adapter.readOnlyGit === true) return null;
  const kind = typeof adapter === "string" ? adapter : adapter?.kind;
  return Object.hasOwn(CLEANUP_REFUSALS, kind ?? "") ? CLEANUP_REFUSALS[kind]
    : `${typeof kind === "string" && /^[a-z0-9_]{1,32}$/.test(kind) ? kind : "This adapter"} can't run cleanup: it `
      + "has no read-only git.";
}

// ---- the caps a run carries ------------------------------------------------------------------------------------------

const capInt = (v, max) => (Number.isInteger(v) && v > 0 && v <= max ? v : null);

/**
 * A claimed run's hard caps (`run.limits`, cleanup runs; null or absent on other kinds and from an older backend):
 * `{maxDeepChecks, maxTurns, wallMinutes}`, each a positive integer or null when missing or malformed.
 */
export function runLimits(run) {
  const l = run?.limits;
  if (!l || typeof l !== "object" || Array.isArray(l)) return { maxDeepChecks: null, maxTurns: null, wallMinutes: null };
  return {
    maxDeepChecks: Number.isInteger(l.max_deep_checks) && l.max_deep_checks >= 0 && l.max_deep_checks <= 10_000
      ? l.max_deep_checks : null,
    maxTurns: capInt(l.max_turns, 100_000),
    wallMinutes: capInt(l.wall_minutes, 7 * 24 * 60),
  };
}
