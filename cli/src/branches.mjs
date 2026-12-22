// What a checkout's git says about its branches: each local branch with the branch it was cut from, its dates and
// counts, and the branches that were merged into their parent and then deleted. Read-only, a few git processes per
// scan, and everything about commits is worked out here from one `git rev-list`. Branch names never reach git's
// command line. What leaves (`report`) holds names, dates and counts: never a path, a commit, a message or an author.
//
// Where a parent comes from, in order:
// 1. `created`: the branch's reflog ("branch: Created from X"), or, when it says HEAD, the reflog of the worktree
//    that switched to the new branch ("checkout: moving from X to it").
// 2. `nearest`: from the commit the branch started at. The default branch when that commit is in it, else the branch
//    the commit was made on. A sibling cut from the same commit holds it too, but never counts: it isn't its own.
// 3. null: nothing decides. A guess would put a branch under the wrong one.
import { gitDefaultBranch, runGit } from "./repos.mjs";

export const MAX_BRANCHES = 200;
export const MAX_MERGED = 200;
export const MERGED_DAYS = 60;
export const SCAN_CAP_MS = 20_000;
const GIT_TIMEOUT_MS = 10_000;
const MAX_BUFFER = 64 * 1024 * 1024;
const MAX_COMMITS = 50_000;
const MAX_ASKED = 400; // commits named on one command line (Windows allows 32K characters)
const MAX_WORKTREES = 40;
const PARALLEL = 4;

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A branch name as a report may carry it (Tangence keeps git's own rules), or null. It is never given to git. */
export function reportableName(name) {
  return typeof name === "string" && name.length > 0 && name.length <= 200 && name !== "HEAD" && name !== "@"
    && !/[\s\p{Cc}\p{Cf}\p{Cs}\\~^:?*[\ufffd]|\.\.|@\{|\/\/|^[/.-]|[/.]$|\.lock$/u.test(name) ? name : null;
}

const iso = (seconds) => new Date(seconds * 1000).toISOString().replace(/\.\d+Z$/, "Z");
const lines = (text) => (text ? text.split("\n") : []);

async function pool(items, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

// ---- reading git -----------------------------------------------------------------------------------------------

/**
 * The cheap look, taken every minute: every branch's commit, and which branch each worktree has checked out.
 * `{key, heads: Map name → oid, remotes: [{remote, name, oid}], worktrees: [path], checkedOut: Set}`, or null when
 * git fails. Two reports of a checkout can only differ when `key` differs.
 */
export async function readRefs(checkout, { git = runGit, timeout = GIT_TIMEOUT_MS } = {}) {
  const opts = { cwd: checkout, timeout, maxBuffer: MAX_BUFFER };
  const refs = await git(["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/remotes"], opts);
  if (refs === null) return null;
  const trees = await git(["worktree", "list", "--porcelain"], opts);
  const heads = new Map();
  const remotes = [];
  for (const line of lines(refs)) {
    const at = line.indexOf(" ");
    const oid = line.slice(0, at);
    const ref = line.slice(at + 1);
    if (ref.startsWith("refs/heads/")) heads.set(ref.slice("refs/heads/".length), oid);
    else {
      const [, remote, name] = /^refs\/remotes\/([^/]+)\/(.+)$/.exec(ref) ?? [];
      if (name && name !== "HEAD") remotes.push({ remote, name, oid });
    }
  }
  const worktrees = [];
  const checkedOut = new Set();
  for (const line of lines(trees)) {
    if (line.startsWith("worktree ")) worktrees.push(line.slice("worktree ".length));
    else if (line.startsWith("branch refs/heads/")) checkedOut.add(line.slice("branch refs/heads/".length));
  }
  return { key: `${refs}\n\n${[...checkedOut].sort().join("\n")}`, heads, remotes, worktrees, checkedOut };
}

/** Reflog lines written with `%gD%x00%H%x00%gs` and `--date=raw`, newest first: `[{ref, time, oid, msg}]`. */
function parseReflog(text) {
  const out = [];
  for (const line of lines(text)) {
    const [selector, oid, msg = ""] = line.split("\0");
    const m = /^(.*)@\{(\d+) [+-]\d+\}$/.exec(selector);
    if (m && OID.test(oid)) out.push({ ref: m[1], time: Number(m[2]), oid, msg });
  }
  return out;
}

const REFLOG = ["log", "-g", "--no-show-signature", "--date=raw", "--format=%gD%x00%H%x00%gs"];

/** Every branch's reflog in one process: Map name → entries, oldest first. Null when git fails. */
async function readReflogs(git, heads) {
  const text = await git([...REFLOG, "--branches", "--"]);
  if (text === null) return null;
  const logs = new Map();
  for (const e of parseReflog(text)) {
    // git writes `heads/x` when a tag or a remote is also called x.
    const name = heads.has(e.ref) ? e.ref : e.ref.replace(/^(refs\/)?heads\//, "");
    if (!heads.has(name)) continue;
    if (!logs.has(name)) logs.set(name, []);
    logs.get(name).push(e);
  }
  for (const list of logs.values()) list.reverse();
  return logs;
}

/**
 * The commits on some branch and not on the default one, as arrays: `{index: Map oid → i, parents: [[i]],
 * first: [i], roots: Set}` (`first`: the first parent, -1 when it is outside or there is none). Null when git fails or there are too many.
 */
async function readGraph(git, { tips, not }) {
  const text = await git(["rev-list", "--parents", "--ignore-missing", `--max-count=${MAX_COMMITS + 1}`, ...tips,
    ...(not.length ? ["--not", ...not] : []), "--"]);
  if (text === null) return null;
  const rows = lines(text).map((l) => l.split(" "));
  if (rows.length > MAX_COMMITS) return null;
  const index = new Map(rows.map((r, i) => [r[0], i]));
  const parents = rows.map((r) => r.slice(1).map((p) => index.get(p)).filter((p) => p !== undefined));
  const first = rows.map((r) => index.get(r[1]) ?? -1);
  const roots = new Set(rows.flatMap((r, i) => (r.length === 1 ? [i] : [])));
  return { index, parents, first, roots };
}

// ---- one branch's reflog ---------------------------------------------------------------------------------------

/**
 * Where a branch began, from its reflog (oldest first):
 * - `from`: what it was created from, as git wrote it, or null; `start`: the commit it started at, or null;
 * - `createdAt`: when, in seconds, or null once git has expired that entry;
 * - `entries`: its own entries, the first one being its creation when it is known.
 */
function beginning(entries) {
  // `git branch -c a b` copies a's whole reflog: b begins at the copy.
  const copied = entries.findLastIndex((e) => e.msg.startsWith("Branch: copied "));
  if (copied >= 0) {
    const e = entries[copied];
    const from = /^Branch: copied (\S+) to /.exec(e.msg)?.[1] ?? null;
    return { from, start: e.oid, createdAt: e.time, entries: entries.slice(copied) };
  }
  const first = entries[0];
  if (!first) return { from: null, start: null, createdAt: null, entries };
  const from = /^branch: Created from (\S+)$/.exec(first.msg)?.[1] ?? null;
  if (from) return { from, start: first.oid, createdAt: first.time, entries };
  const born = /^(commit \(initial\)|clone:|fetch\b.*storing head)/.test(first.msg);
  return { from: null, start: null, createdAt: born ? first.time : null, entries };
}

/** The commits a branch was put on by its creation, a rebase or a reset: what is below them isn't its own. */
function bases(b) {
  const out = b.start ? [{ oid: b.start, time: b.createdAt }] : [];
  let before = b.start;
  for (const e of b.entries.slice(b.start ? 1 : 0)) {
    const onto = /\bonto ([0-9a-f]{40,64})$/.exec(e.msg)?.[1];
    const reset = /^(?:reset: moving to|branch: Reset to) (\S+)$/.exec(e.msg)?.[1];
    if (onto) out.push({ oid: onto, time: e.time });
    else if (reset && e.oid !== before && !/^(HEAD|@)([~^]|$)/.test(reset)) out.push({ oid: e.oid, time: e.time });
    before = e.oid;
  }
  return out;
}

/**
 * True when work was done on the branch, false when it only ever followed others (a sync with its parent, a reset).
 * `kind(word)` says what a word of a reflog message stands for: "own" (this branch's remote copy), "base" (its parent
 * or the default branch), "other" (another branch) or null.
 */
function hasOwnWork(b, kind) {
  let own = false;
  let before = b.start;
  const worked = new Set();
  for (const e of b.entries.slice(1)) {
    if (e.oid === before) continue;
    const onto = /\bonto ([0-9a-f]{40,64})$/.exec(e.msg)?.[1];
    const reset = /^(?:reset: moving to|branch: Reset to) (\S+)$/.exec(e.msg)?.[1];
    if (reset) own = worked.has(e.oid) || kind(reset) === "own";
    else if (onto) own = e.oid !== onto;
    else if (/: Fast-forward$/i.test(e.msg)) {
      const words = e.msg.replace(/: Fast-forward$/i, "").split(" ");
      let kinds = words.slice(1).map(kind).filter(Boolean);
      if (words[0] === "pull" && !kinds.length) kinds = b.upstream ? [kind(b.upstream)] : [];
      own ||= kinds.length > 0 && !kinds.includes("base");
    } else own = true;
    if (own) worked.add(e.oid);
    before = e.oid;
  }
  return own;
}

// ---- the scan --------------------------------------------------------------------------------------------------

/**
 * One checkout's report (Contract: `{default_branch, truncated, branches, merged}`) and the state to keep for the
 * next scan. `previous` is the state the last scan returned. Null when git can't list the branches: the caller keeps
 * its state, so a broken checkout never looks like one whose branches were all deleted.
 */
export async function scanBranches({
  checkout, defaultBranch = null, previous = null, refs = null, git: run = runGit, now = () => Date.now(),
  capMs = SCAN_CAP_MS, maxBranches = MAX_BRANCHES,
}) {
  const deadline = Date.now() + capMs;
  let cut = false; // git was too slow or gave nothing: the report says so
  const git = async (args, { cwd = checkout } = {}) => {
    const left = deadline - Date.now();
    if (left <= 0) { cut = true; return null; }
    const out = await run(args, { cwd, timeout: Math.min(GIT_TIMEOUT_MS, left), maxBuffer: MAX_BUFFER });
    if (out === null && Date.now() >= deadline) cut = true;
    return out;
  };
  refs ??= await readRefs(checkout, { git: run, timeout: Math.min(GIT_TIMEOUT_MS, capMs) });
  if (!refs) return null;
  const { heads, remotes, checkedOut } = refs;
  const prev = { branches: previous?.branches ?? {}, merged: previous?.merged ?? [] };

  let def = defaultBranch ?? await gitDefaultBranch(checkout, { git: (args) => git(args) });
  if (!def) def = ["main", "master"].find((n) => heads.has(n)) ?? null; // a repository without a remote
  const remoteTips = new Map(); // name → [oid]
  for (const r of remotes) {
    if (!remoteTips.has(r.name)) remoteTips.set(r.name, []);
    remoteTips.get(r.name).push(r.oid);
  }
  const defTips = def ? [heads.get(def), ...remotes.filter((r) => r.name === def
    && (r.remote === "origin" || r.remote === "upstream")).map((r) => r.oid)].filter(Boolean) : [];
  const exists = (name) => name === def || heads.has(name) || remoteTips.has(name);
  const tipsOf = (name) => (name === def ? defTips : [heads.get(name), ...(remoteTips.get(name) ?? [])].filter(Boolean));

  const info = new Map(); // name → {upstream, headAt}
  for (const line of lines(await git(["for-each-ref", "--format=%(committerdate:unix)|%(refname)|%(upstream)", "refs/heads"]))) {
    const [date, ref, upstream] = line.split("|");
    info.set(ref.slice("refs/heads/".length), { headAt: Number(date) || null, upstream: upstream || null });
  }
  const logs = await readReflogs(git, heads);
  if (!logs) cut = true;

  const branches = new Map();
  for (const [name, head] of heads) {
    if (name === def) continue;
    const b = { name, head, headAt: info.get(name)?.headAt ?? null, upstream: info.get(name)?.upstream ?? null,
      parent: null, source: null, ...beginning(logs?.get(name) ?? []) };
    b.bases = bases(b);
    branches.set(name, b);
  }

  // Renames, from the reflogs that moved with the branch: [{from, to, time}].
  const renames = [];
  for (const [name, entries] of logs ?? []) {
    for (const e of entries) {
      const m = /^Branch: renamed refs\/heads\/(\S+) to refs\/heads\/(\S+)$/.exec(e.msg);
      if (m) renames.push({ from: m[1], to: m[2], time: e.time, now: name });
    }
  }
  /** What the branch called `name` at `time` is called today. */
  const renamed = (name, time = 0) => renames.find((r) => r.from === name && r.time >= time)?.now ?? name;

  const late = () => Date.now() >= deadline;
  const gone = await findMerged({ prev, heads, branches, def, exists, tipsOf, renames, renamed, git, now, late });

  /**
   * The branch a name in a reflog stands for: `feat`, `origin/feat`, `refs/remotes/origin/feat`, `feat~2`. Null for a
   * commit, a tag, HEAD, or a branch nobody has any more.
   */
  const remoteNames = new Set(["origin", ...remotes.map((r) => r.remote)]);
  function branchIn(ref, time = 0) {
    let name = ref.replace(/(?:[~^]\d*|\^\{\w*\})+$/, "");
    if (heads.has(name)) return { name: renamed(name, time), remote: false };
    if (name.startsWith("refs/heads/")) name = name.slice("refs/heads/".length);
    else {
      const m = /^(?:(?:refs\/)?remotes\/)?([^/]+)\/(.+)$/.exec(name);
      if (m && remoteNames.has(m[1])) return exists(m[2]) || goneParent(m[2]) ? { name: m[2], remote: true } : null;
    }
    name = renamed(name, time);
    return exists(name) || goneParent(name) ? { name, remote: false } : null;
  }
  const goneParent = (name) => gone.merged.find((m) => m.name === name)?.parent ?? null;
  /** A parent that was merged and deleted hands its children to its own parent. */
  function living(name) {
    for (let i = 0; name && !exists(name) && i < 20; i++) name = goneParent(name);
    return name && exists(name) ? name : null;
  }

  // 1. What the reflogs name.
  const fromHead = [];
  for (const b of branches.values()) {
    if (!b.from) continue;
    const at = b.from.replace(/[~^]\d*$/, "");
    if (at === "HEAD" || at === "@") {
      const known = prev.branches[b.name];
      if (known && known.created_at === b.createdAt && known.switched_from !== undefined) b.switchedFrom = known.switched_from;
      else fromHead.push(b);
      continue;
    }
    named(b, b.from);
  }
  if (fromHead.length) await findSwitches(fromHead, { git, checkout, worktrees: refs.worktrees, renames, late });
  for (const b of branches.values()) if (b.switchedFrom) named(b, b.switchedFrom);

  function named(b, ref) {
    const hit = branchIn(ref, b.createdAt);
    if (!hit) return;
    if (hit.name === b.name) {
      // A checkout of the branch's own remote copy: the commit it "started" at is only where that copy stood.
      b.start = null;
      b.bases = b.bases.slice(1);
      return;
    }
    const alive = living(hit.name);
    if (!alive || alive === b.name) return;
    b.parent = alive;
    b.source = alive === hit.name ? "created" : "nearest";
  }

  // 2. The commits. Names stay out of the command line: refs by pattern, the rest as commit ids.
  const asked = new Set();
  for (const b of [...branches.values()].sort((x, y) => (y.headAt ?? 0) - (x.headAt ?? 0))) {
    if (asked.size >= MAX_ASKED) break;
    if (b.start) asked.add(b.start);
    if (b.bases.length) asked.add(b.bases.at(-1).oid);
  }
  let graph = await readGraph(git, { tips: ["--branches", "--remotes", ...asked], not: defTips });
  const withRemotes = graph !== null;
  if (!graph) graph = await readGraph(git, { tips: ["--branches", ...asked], not: defTips });
  if (!graph) cut = true;

  const isHead = new Set(heads.values());
  /** True, false, or null when the commit was never asked about. */
  const inDefault = (oid) => {
    if (!graph) return null;
    if (graph.index.has(oid) || !defTips.length) return false;
    return asked.has(oid) || isHead.has(oid) ? true : null;
  };
  const reaches = new Map();
  /** The commits (outside the default branch) these commits hold, as a byte per commit. */
  function reach(key, oids) {
    if (reaches.has(key)) return reaches.get(key);
    const seen = new Uint8Array(graph.parents.length);
    const todo = [];
    const visit = (i) => { if (i !== undefined && !seen[i]) { seen[i] = 1; todo.push(i); } };
    for (const oid of oids) visit(graph.index.get(oid));
    while (todo.length) for (const p of graph.parents[todo.pop()]) visit(p);
    reaches.set(key, seen);
    return seen;
  }

  /** The commits made on the branch itself: down its first parents to where it was put. Null when that isn't known. */
  function ownCommits(b) {
    if (b.ownSet !== undefined) return b.ownSet;
    b.ownSet = null;
    if (!graph || !b.start) return null;
    const stops = new Set(b.bases.map((x) => graph.index.get(x.oid)).filter((i) => i !== undefined));
    const own = new Set();
    let i = graph.index.get(b.head) ?? -1;
    while (i >= 0 && !stops.has(i)) { own.add(i); i = graph.first[i]; }
    if (i >= 0 || inDefault(b.bases.at(-1).oid)) b.ownSet = own;
    return b.ownSet;
  }

  const isAncestor = (a, name) => {
    let at = branches.get(name)?.parent;
    for (let i = 0; at && i < 1000; i++) {
      if (at === a) return true;
      at = branches.get(at)?.parent;
    }
    return false;
  };
  /** The only one, or the one all the others descend from (they took its commits in); else null. */
  const pick = (list) => list.find((c) => list.every((o) => o === c || isAncestor(c.name, o.name))) ?? null;

  /** 3. The branch the commit `b` started at was made on. */
  function fromStart(b) {
    const inDef = inDefault(b.start);
    if (inDef === null) return null;
    if (inDef) return def;
    const others = [...branches.values()].filter((c) => c !== b && (c.createdAt === null || c.createdAt <= b.createdAt)
      && !isAncestor(b.name, c.name));
    // The branches that stood on that commit at that moment, then the ones that have made it since or before.
    const stood = others.filter((c) => !c.bases.some((x) => x.oid === b.start && x.time <= b.createdAt)
      && tipsAt(c, b.createdAt).has(b.start));
    if (stood.length) return pick(stood)?.name ?? null;
    const at = graph.index.get(b.start);
    return pick(others.filter((c) => ownCommits(c)?.has(at)))?.name ?? null;
  }

  /**
   * The same for a branch whose start isn't known: the first commit below its head that another branch made. Sets
   * `follows` when that is its head, so nothing on it is its own.
   */
  function fromHistory(b) {
    if (!graph) return null;
    if (inDefault(b.head)) return def;
    if (!withRemotes) return null;
    const others = [...branches.values()].filter((c) => c !== b && !isAncestor(b.name, c.name));
    const unclear = others.filter((c) => !ownCommits(c));
    const onlyRemote = remotes.filter((r) => r.name !== b.name && r.name !== def && !heads.has(r.name));
    const elsewhere = reach("\0remote", onlyRemote.map((r) => r.oid));
    let i = graph.index.get(b.head);
    for (let next; i >= 0; i = next) {
      const makers = others.filter((c) => ownCommits(c)?.has(i));
      if (makers.length) {
        b.follows = i === graph.index.get(b.head);
        return pick(makers)?.name ?? null;
      }
      // Shared with a branch whose own start isn't known either: which was cut from which can't be told.
      if (elsewhere[i] || unclear.some((c) => reach(c.name, [c.head])[i])) return null;
      next = graph.first[i];
      if (next < 0 && !graph.roots.has(i)) return defTips.length ? def : null;
    }
    return null;
  }

  if (graph) {
    const left = [...branches.values()].filter((b) => !b.parent)
      .sort((x, y) => (x.start ? 0 : 1) - (y.start ? 0 : 1) || (x.createdAt ?? 0) - (y.createdAt ?? 0)
        || (x.name < y.name ? -1 : 1));
    for (const b of left) {
      const parent = b.start ? fromStart(b) : fromHistory(b);
      if (parent) { b.parent = parent; b.source = "nearest"; }
    }
  }
  breakLoops(branches);

  // 4. Work of its own, merged or not.
  for (const b of branches.values()) {
    const kind = (word) => {
      const name = branchIn(word)?.name;
      if (name) return name === b.name ? "own" : name === b.parent || name === def ? "base" : "other";
      // Not a branch any more, or never one: an option, a commit, FETCH_HEAD, a remote, a URL.
      return /^-|^[0-9a-f]{7,64}$|HEAD\b|:|^@/.test(word) || remoteNames.has(word) ? null : "other";
    };
    b.own = b.start ? b.head !== b.start && hasOwnWork(b, kind) : logs !== null && !b.follows;
    // In the default branch: done, and left out, unless nothing was done on it yet.
    b.done = inDefault(b.head) === true && b.own;
  }

  // Switched away from a branch nothing was ever done on (a T3 Code thread's own branch, say): that one only stood in
  // for its parent.
  for (const b of branches.values()) {
    for (let i = 0; b.switchedFrom && i < 1000; i++) {
      const via = branches.get(b.parent);
      if (!via || via.own || !via.parent) break;
      b.parent = via.parent;
      b.source = "nearest";
      if (!via.switchedFrom) break;
    }
  }

  const kept = [...branches.values()].filter((b) => !b.done && reportableName(b.name))
    .sort((x, y) => (y.headAt ?? 0) - (x.headAt ?? 0) || (x.name < y.name ? -1 : 1));
  const rows = kept.slice(0, maxBranches).map((b) => {
    let { parent, source } = b;
    // A parent that is done and left out hands its children on, like a deleted one.
    for (let i = 0; branches.get(parent)?.done && i < 1000; i++) {
      parent = branches.get(parent).parent ?? def;
      source = "nearest";
    }
    if (parent === b.name || !reportableName(parent)) { parent = null; source = null; }
    let ahead = null;
    let mergedInto = null;
    if (graph) {
      const mine = reach(b.name, [b.head]);
      const theirs = parent && parent !== def ? reach(`\0tips ${parent}`, tipsOf(parent)) : null;
      ahead = 0;
      for (let i = 0; i < mine.length; i++) if (mine[i] && !theirs?.[i]) ahead++;
      const head = graph.index.get(b.head);
      if (b.own && head !== undefined && theirs?.[head]) mergedInto = parent;
    }
    return {
      name: b.name, parent, parent_source: source, head_at: b.headAt === null ? null : iso(b.headAt),
      created_at: b.createdAt === null ? null : iso(b.createdAt), ahead, checked_out: checkedOut.has(b.name),
      pushed: remotes.some((r) => r.remote === "origin" && r.name === b.name), merged_into: mergedInto,
    };
  });

  const state = { branches: {}, merged: gone.merged };
  for (const b of branches.values()) {
    state.branches[b.name] = { head: b.head, parent: b.parent, own: b.own, created_at: b.createdAt,
      ...(b.switchedFrom !== undefined ? { switched_from: b.switchedFrom } : {}) };
  }
  for (const [name, rec] of Object.entries(gone.unsettled)) state.branches[name] ??= rec;
  return {
    report: {
      default_branch: reportableName(def), truncated: cut || kept.length > rows.length, branches: rows,
      merged: gone.merged.filter((m) => reportableName(m.name)).map((m) => ({ ...m, parent: reportableName(m.parent) })),
    },
    state,
  };
}

/** Every commit a branch's tip was during the second `time`: the last move before it, and the moves in it. */
function tipsAt(b, time) {
  const out = new Set();
  let before = null;
  for (const e of b.entries) {
    if (e.time < time) before = e.oid;
    else if (e.time === time) out.add(e.oid);
  }
  if (before) out.add(before);
  return out;
}

/**
 * For branches created from HEAD: the branch the worktree was on, from the entry its switch left in that worktree's
 * HEAD reflog. Sets `switchedFrom` (a name, or null: created without a switch, or from no branch).
 */
async function findSwitches(list, { git, checkout, worktrees, renames, late }) {
  const dirs = [...new Set([checkout, ...worktrees])].slice(0, MAX_WORKTREES);
  const texts = await pool(dirs, (cwd) => git([...REFLOG, "--grep-reflog=^checkout: moving from ", "HEAD", "--"], { cwd }));
  const moves = texts.flatMap(parseReflog);
  if (texts[0] === null || late()) return; // look again at the next scan
  for (const b of list) {
    const names = new Set([b.name, ...renames.filter((r) => r.now === b.name).map((r) => r.from)]);
    b.switchedFrom = null;
    for (const e of moves) {
      if (e.oid !== b.start || Math.abs(e.time - b.createdAt) > 2) continue;
      const m = /^checkout: moving from (\S+) to (\S+)$/.exec(e.msg);
      if (m && names.has(m[2]) && !OID.test(m[1])) { b.switchedFrom = m[1]; break; }
    }
  }
}

/** A reused name can make a circle. A `nearest` link in it goes first, else the oldest branch's: it came before. */
function breakLoops(branches) {
  for (const from of branches.values()) {
    const path = [];
    let b = from;
    while (b && !path.includes(b)) { path.push(b); b = branches.get(b.parent); }
    if (!b) continue;
    const loop = path.slice(path.indexOf(b));
    const drop = loop.find((x) => x.source === "nearest")
      ?? loop.reduce((x, y) => ((y.createdAt ?? 0) < (x.createdAt ?? 0) ? y : x));
    drop.parent = null;
    drop.source = null;
  }
}

/**
 * The branches deleted since the last scan whose last commit is in their parent, added to the ones known before:
 * `{merged: [{name, parent, at}], unsettled}`. A renamed branch isn't one of them. `unsettled` holds the records git
 * had no time to answer for; the next scan asks again.
 */
async function findMerged({ prev, heads, branches, def, exists, tipsOf, renames, renamed, git, now, late }) {
  const unsettled = {};
  const lost = Object.entries(prev.branches).filter(([name]) => !heads.has(name) && name !== def);
  const isRename = (name, rec) => renames.some((r) => r.from === name && !(r.now in prev.branches))
    // Without a reflog: the same commit under a name that is new and says nothing of its creation.
    || [...branches.values()].some((b) => !(b.name in prev.branches) && b.head === rec.head && !b.entries.length);
  const found = await pool(lost, async ([name, rec]) => {
    if (!rec?.own || !OID.test(rec.head) || isRename(name, rec)) return null;
    const holds = async (oid) => OID.test(oid) && await git(["merge-base", "--is-ancestor", rec.head, oid]) !== null;
    const parent = rec.parent ? renamed(rec.parent) : def;
    const at = iso(Math.floor(now() / 1000));
    // Its parent may be gone too: ask the commit it last had, then its own parent.
    for (let p = parent, i = 0; p && i < 20; i++) {
      for (const oid of exists(p) ? tipsOf(p) : [prev.branches[p]?.head ?? ""]) if (await holds(oid)) return { name, parent, at };
      if (exists(p)) break;
      p = prev.branches[p]?.parent ?? prev.merged.find((m) => m.name === p)?.parent ?? null;
    }
    // Merged past its parent, straight into the default branch.
    if (def && parent !== def) for (const oid of tipsOf(def)) if (await holds(oid)) return { name, parent: def, at };
    if (late()) unsettled[name] = rec;
    return null;
  });
  return { merged: keepMerged([...found.filter(Boolean), ...prev.merged], { heads, renamed, exists, now }), unsettled };
}

function keepMerged(list, { heads, renamed, exists, now }) {
  const oldest = iso(Math.floor(now() / 1000) - MERGED_DAYS * 86_400);
  const seen = new Set();
  return list.filter((m) => {
    if (typeof m?.name !== "string" || heads.has(m.name) || seen.has(m.name) || !(m.at > oldest)) return false;
    seen.add(m.name);
    return true;
  }).map((m) => (m.parent && !exists(m.parent) ? { ...m, parent: renamed(m.parent) } : m))
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.name < b.name ? -1 : 1)).slice(0, MAX_MERGED);
}
