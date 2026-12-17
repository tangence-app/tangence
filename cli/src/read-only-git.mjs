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
// - formats can't verify signatures (`%G…`, `%(signature…)`, `--show-signature`, a `--pretty=<name>` the repo's
//   config could define): that runs gpg; `%g…` (reflog) is fine. Every option value is checked (`--diff-merges=`
//   takes no `remerge`, which writes objects and can run a merge driver);
// - `diff` compares two revisions (or the index, `--cached`), never the working tree, where a clean filter would run;
//   its revisions are always followed by `--`, so git never reads one as a path;
// - `branch` only lists remote branches (`-r` required, `--list` forced: no name creates or renames a branch);
// - `cat-file` has no `--filters`, `--textconv` or `--batch*`; `patch-id` reads the output of another allowed command
//   (`input`), never a file;
// - forced: `--no-ext-diff --no-textconv --no-color` for log, show and diff (and `--no-textconv` for grep), so no
//   external diff or text conversion program runs; `core.pager=cat`, `GIT_PAGER=cat`, `--no-pager`;
//   `core.fsmonitor=false`; `protocol.allow=never` and `GIT_NO_LAZY_FETCH=1` (no network, even for a partial clone);
//   `GIT_OPTIONAL_LOCKS=0` (no index refresh written); `attr.tree` at the empty tree and `core.attributesFile` at the
//   null device, so neither the tree's `.gitattributes` nor a global attributes file applies. `$GIT_DIR/info/attributes`
//   still does, and the repo's `.gitattributes` names drivers that its `.git/config` may define as programs (a
//   `diff.<x>.textconv`, a `filter.<x>.clean`): the forced options keep them out of log, show, diff and grep, but
//   range-diff's inner log takes no `--no-textconv`, so range-diff is refused while the repo's config defines any
//   such program, and refused outright with git before 2.46 (no `attr.tree`);
// - git is found once, on PATH's absolute folders only, and run by its full path from the temp folder (`-C` names the
//   repo), so no `git` planted in the repo or the working folder runs; `GIT_CEILING_DIRECTORIES` is the repo's parent;
// - the environment: PATH (its absolute folders) only (and SystemRoot on Windows), then fixed values. No GIT_* variable of the agent's or the
//   connector's reaches git (GIT_DIR, GIT_CONFIG_*, GIT_EXTERNAL_DIFF, GIT_SSH_COMMAND…); the global and system
//   configs and attributes are off (GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM, GIT_ATTR_NOSYSTEM, HOME and
//   XDG_CONFIG_HOME at the null device), so neither defines a driver, a pager or a hook for this call. The repo's own
//   `.git/config` is the owner's and still applies (see the README's note on cleanup runs).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn as nodeSpawn } from "node:child_process";

/** The MCP server's name in the agent's config and its one tool: Claude Code calls it `mcp__tangence-git__git`. */
export const GIT_SERVER = "tangence-git";
export const GIT_TOOL = "git";

export const ARGS_MAX = 64;
export const ARG_MAX_CHARS = 1000;
/**
 * What one call returns at most; the rest is cut with a line that says so. Claude Code refuses an MCP result over
 * `MAX_MCP_OUTPUT_TOKENS` (25,000 tokens by default) and saves it to a file this session can't read: 40 KB stays well
 * under that, even for text that takes 2 characters a token (hashes, diffs).
 */
export const OUTPUT_MAX_BYTES = 40_000;
export const GIT_TIMEOUT_MS = 30_000;

const NUM = /^\d{1,6}$/;

// ---- value checks --------------------------------------------------------------------------------------------------

const num = (v) => (NUM.test(v) ? null : "expects a number");
const text = (v) => (v.length <= ARG_MAX_CHARS ? null : "is too long");
/** git's own pretty formats; any other plain name is a `pretty.<name>` of the repo's config, which could hold `%G`. */
const PRETTY_NAMES = ["oneline", "short", "medium", "full", "fuller", "reference", "email", "mboxrd", "raw"];
const format = (v) => {
  // `%G…` verifies a signature (gpg), also behind a `+`, `-` or space modifier (`%+G?`); `%g…` is the reflog's, and
  // fine. `%(signature…)`: for-each-ref's, the same, also as `%(*signature…)`. The gpg programs are cut off in
  // FIXED_CONFIG too, should a spelling get past this.
  if (/%[+\- ]?G/.test(v) || /%\(\s*\*?\s*signature/i.test(v)) return "can't verify signatures (that runs gpg)";
  if (!v.includes("%") && !/^t?format:/.test(v) && !PRETTY_NAMES.includes(v)) {
    return `expects a format with %-placeholders or one of ${PRETTY_NAMES.join(", ")}`;
  }
  return text(v);
};
/** A `--sort=` key: a plain field name, never one that verifies a signature. */
const sortKey = (v) => (/^-?[a-z][a-z:-]{0,40}$/.test(v) && !v.includes("signature") ? null
  : "expects a field name, such as -committerdate");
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
  "--decorate=": oneOf("short", "full", "auto", "no"), "--min-parents=": num, "--max-parents=": num,
  // Never `remerge`: it re-merges the parents, which runs the repo's merge drivers.
  "--diff-merges=": oneOf("off", "none", "on", "first-parent", "1", "separate", "m", "combined", "c", "dense-combined",
    "cc"),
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
    forced: ["--no-ext-diff", "--no-textconv", "--no-color"], positional: "refs", paths: true, revsOnly: true,
    // The view is a fresh checkout: the working tree holds nothing two revisions don't, and reading it would run
    // the repo's clean filters.
    needs: (parsed) => (parsed.options.some((o) => o === "--cached" || o === "--staged")
      || parsed.positionals.length >= 2 || parsed.positionals.some((p) => p.includes("..")) ? null
      : "diff compares two revisions (`A B` or `A..B`) or the index (`--cached`), never the working tree") },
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
      "--sort=": sortKey, "--format=": format, "--abbrev=": num },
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
  // `revsOnly`: a `--` always follows the revisions, so git reads none of them as a path.
  const dashes = pathspecs.length || spec.revsOnly ? ["--", ...pathspecs] : [];
  const out = [...(spec.forced ?? []), ...options, ...positionals, ...dashes];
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
  "grep.fallbackToNoIndex=false", "color.ui=false", "submodule.recurse=false", `core.attributesFile=${os.devNull}`,
  // No signature program can run, whatever a format or the repo's config asks for: each points at the null device.
  `gpg.program=${os.devNull}`, `gpg.openpgp.program=${os.devNull}`, `gpg.ssh.program=${os.devNull}`,
  `gpg.x509.program=${os.devNull}`,
]);

/** The empty tree, by object format: `attr.tree` points there, so no in-tree `.gitattributes` applies. */
export const EMPTY_TREES = Object.freeze({
  sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
});

/** The first git that reads `attr.tree`: older ones ignore it and read the tree's `.gitattributes`. */
export const ATTR_TREE_VERSION = Object.freeze([2, 46]);

/**
 * The repo config keys that name a program git may run on file content: a text conversion or external diff, a
 * filter, a merge driver. range-diff is refused while the repo's config defines any (`--get-regexp`).
 */
export const DRIVER_KEYS_RE = "^(diff\\..+\\.(textconv|command)|filter\\..+\\.(clean|smudge|process)|merge\\..+\\.driver)$";

/** git's argv for a checked call in `dir`; `format`: the repo's object format (sha1 when unknown). */
export function gitArgv(dir, sub, args, { format = "sha1" } = {}) {
  const tree = EMPTY_TREES[format] ?? EMPTY_TREES.sha1;
  return ["--no-pager", "-C", dir, ...FIXED_CONFIG.flatMap((c) => ["-c", c]), "-c", `attr.tree=${tree}`, sub, ...args];
}

const formats = new Map();

/** The object format of the repo at `dir` (one `rev-parse` per folder), "sha1" when git can't say. */
async function objectFormat(dir, env, exec, git) {
  if (formats.has(dir)) return formats.get(dir);
  const r = await exec(gitArgv(dir, "rev-parse", ["--show-object-format"]), { env, git });
  const format = r.code === 0 && Object.hasOwn(EMPTY_TREES, r.stdout.trim()) ? r.stdout.trim() : "sha1";
  if (r.code === 0) formats.set(dir, format);
  return format;
}

/** The folders of a PATH value that are absolute (a relative one would be read from wherever git runs). */
export function absolutePath(value, { delimiter = path.delimiter, isAbsolute = path.isAbsolute } = {}) {
  return String(value ?? "").split(delimiter).filter((d) => d && isAbsolute(d));
}

/**
 * git's full path, looked up once on PATH's absolute folders only (`git`, or `git.exe` on Windows), or null. Never the
 * current folder, which Windows would search first and which, for the git server, is the repo itself.
 */
export function resolveGit(env = process.env, { platform = process.platform, exists = isExecutable } = {}) {
  const win = platform === "win32";
  const dirs = absolutePath(env.PATH ?? env.Path, win ? { delimiter: ";", isAbsolute: path.win32.isAbsolute }
    : { delimiter: ":", isAbsolute: path.posix.isAbsolute });
  for (const d of dirs) {
    const file = (win ? path.win32 : path.posix).join(d, win ? "git.exe" : "git");
    if (exists(file)) return file;
  }
  return null;
}

function isExecutable(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** `git version 2.47.1…` → `[2, 47]`, or null. */
export function parseGitVersion(text) {
  const m = /git version (\d+)\.(\d+)/.exec(String(text));
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** True when `version` (`[major, minor]`) reads `attr.tree`; false when older or unknown. */
export function supportsAttrTree(version) {
  if (!Array.isArray(version)) return false;
  const [a, b] = ATTR_TREE_VERSION;
  return version[0] > a || (version[0] === a && version[1] >= b);
}

/**
 * git's environment, built from nothing: PATH's absolute folders (and SystemRoot) of `env`, then fixed values.
 * `dir`: the repo, whose parent is `GIT_CEILING_DIRECTORIES` (git looks for no repo above it).
 */
export function gitEnv(env = process.env, { dir = null } = {}) {
  const out = {};
  const key = typeof env.PATH === "string" ? "PATH" : typeof env.Path === "string" ? "Path" : null;
  if (key) out[key] = absolutePath(env[key]).join(path.delimiter);
  if (typeof env.SystemRoot === "string") out.SystemRoot = env.SystemRoot;
  if (typeof dir === "string" && path.isAbsolute(dir)) out.GIT_CEILING_DIRECTORIES = path.dirname(dir);
  return Object.assign(out, {
    HOME: os.devNull, XDG_CONFIG_HOME: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull,
    GIT_ATTR_NOSYSTEM: "1", GIT_PAGER: "cat", PAGER: "cat", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0", GIT_LFS_SKIP_SMUDGE: "1",
  });
}

/**
 * `buf` cut to at most `max` bytes on a UTF-8 character boundary (a character split by the cap is left out whole).
 */
export function utf8Cut(buf, max) {
  if (buf.length <= max) return buf;
  let end = max;
  // Back to the first byte of the character at `end` (continuation bytes are 10xxxxxx).
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end);
}

let foundGit;
/** `resolveGit` of the connector's own PATH, once: for a caller that didn't pass the git it found. */
function defaultGit() {
  if (foundGit === undefined) foundGit = resolveGit(process.env);
  return foundGit;
}

/** Stops git and anything it started: its process group on POSIX (spawned detached), else git itself. */
function killTree(child) {
  try {
    if (process.platform !== "win32" && Number.isInteger(child.pid)) process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch { /* gone */ }
  }
}

/**
 * Runs git once: `{code, stdout, stderr, cut, timedOut}`. Never a shell. `git`: its full path (`resolveGit`), run
 * from `cwd` (the temp folder by default: `-C` names the repo).
 */
export function execGit(argv, { env, git = null, input = null, timeoutMs = GIT_TIMEOUT_MS, spawn = nodeSpawn,
  maxBytes = OUTPUT_MAX_BYTES, cwd = os.tmpdir() } = {}) {
  return new Promise((resolve) => {
    if (git === null) git = defaultGit();
    if (typeof git !== "string" || !path.isAbsolute(git)) {
      resolve({ code: null, stdout: "", stderr: "git wasn't found on PATH", cut: false, timedOut: false });
      return;
    }
    let child;
    try {
      child = spawn(git, argv, { env, cwd, shell: false, windowsHide: true, detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"] });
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
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    child.stdout.on("data", (b) => {
      if (cut) return;
      if (outBytes + b.length > maxBytes) {
        // One byte past the cap is kept, so `utf8Cut` sees whether the cap splits a character.
        out.push(b.subarray(0, maxBytes - outBytes + 1));
        cut = true;
        killTree(child);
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
      const all = Buffer.concat(out);
      const stdout = (cut ? utf8Cut(all, maxBytes) : all).toString("utf8");
      resolve({ code, stdout, stderr: err.slice(0, 8000), cut, timedOut });
    };
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(cut ? 0 : code));
    child.stdin.on("error", () => { /* git may close stdin first */ });
    child.stdin.end(input ?? undefined);
  });
}

/** What the git server learns once, at its start: git's full path and whether it reads `attr.tree`. */
export async function probeGit(env = process.env, { exec = execGit, resolve = resolveGit } = {}) {
  const git = resolve(env);
  if (!git) return { git: null, version: null, attrTree: false };
  const r = await exec(["--version"], { env: gitEnv(env), git });
  const version = r.code === 0 ? parseGitVersion(r.stdout) : null;
  return { git, version, attrTree: supportsAttrTree(version) };
}

let probed;
const defaultProbe = () => (probed ??= probeGit(process.env));

/**
 * One tool call: checks `args` (and patch-id's `input`), runs git in `dir`, and answers
 * `{refused, text, isError}`: the output, git's stderr and exit code when it failed, or the refusal.
 * `git`: git's full path; `attrTree`: that git reads `attr.tree` (`probeGit`).
 */
export async function runReadOnlyGit({ args, input = null }, { dir, env = process.env, exec = execGit, git = null,
  attrTree = null } = {}) {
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
  // `attrTree` not given (a caller other than the git server): this git, as the connector's PATH finds it.
  if (checked.sub === "range-diff" && !(attrTree ?? (await defaultProbe()).attrTree)) {
    return refusal("range-diff needs git 2.46 or later here (older git reads the repo's .gitattributes, which can "
      + "name a text conversion program); compare with log, cherry or patch-id instead");
  }
  const clean = gitEnv(env, { dir });
  const run = (argv, o = {}) => exec(argv, { env: clean, git, ...o });
  const format = await objectFormat(dir, clean, exec, git);
  if (checked.sub === "range-diff") {
    // Its inner log takes no `--no-textconv`: refused while the repo's config defines a program git could run.
    const drivers = await run(gitArgv(dir, "config", ["--get-regexp", DRIVER_KEYS_RE], { format }));
    if (drivers.code !== 1) {
      return refusal(drivers.code === 0
        ? "range-diff is off in this repo: its git config defines a diff, filter or merge program; compare with log, "
          + "cherry or patch-id instead"
        : "range-diff couldn't check this repo's git config");
    }
  }
  if (from) {
    const first = await run(gitArgv(dir, from.sub, from.args, { format }));
    if (first.code !== 0) return result(first);
    stdin = first.stdout;
  }
  return result(await run(gitArgv(dir, checked.sub, checked.args, { format }), { input: stdin }));
}

function refusal(reason) {
  return { refused: true, isError: true, text: `Refused: ${reason}. ${ALLOWED_HINT}` };
}

function result(r) {
  if (r.timedOut) return { refused: false, isError: true, text: `git took over ${GIT_TIMEOUT_MS / 1000} s and was stopped.` };
  const parts = [r.stdout];
  if (r.cut) parts.push(`[output cut at ${OUTPUT_MAX_BYTES} bytes: narrow the command]`);
  const failed = r.code !== 0;
  // git's stderr always goes through: on a failure, and on an exit 0 that still says something went wrong (a
  // revision it skipped, a warning).
  const err = r.stderr.trim();
  if (err) parts.push(failed ? err : `[git said] ${err}`);
  if (failed) parts.push(`[git exited ${r.code ?? "without a code"}]`);
  const text = parts.filter((p) => p !== "").join("\n");
  // grep and diff --exit-code end 1 on "nothing found / differences": an answer, not an error.
  return { refused: false, isError: failed && !(r.code === 1 && !err), text: text || "(no output)" };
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
