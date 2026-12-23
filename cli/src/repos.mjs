// The checkouts the owner allows (plan R5). connector.json maps an opaque slot id (`s_` + 12 hex) to a local path;
// Tangence only ever gets `{slot_id, repo: "owner/name", project_ids, default_branch}`.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { MAX_SLOTS, loadConnector, saveConnector } from "./config.mjs";
import { terminalSafe } from "./pair.mjs";

export class RepoError extends Error {
  /** codes: not_a_repo, not_found, too_many, not_a_dir */
  constructor(code, message) {
    super(message);
    this.name = "RepoError";
    this.code = code;
  }
}

/** Runs git without a shell; resolves stdout trimmed, or null when git fails, runs too long or prints too much. */
export function runGit(args, { cwd, timeout = 10_000, maxBuffer = 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, timeout, maxBuffer, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (err, stdout) => resolve(err ? null : String(stdout).trim()));
  });
}

/** A branch name safe to put in a ref (`origin/<name>`), or null. */
export function plainBranch(name) {
  return typeof name === "string" && /^[A-Za-z0-9._/-]{1,200}$/.test(name) && !name.includes("..")
    && !name.startsWith("-") ? name : null;
}

/**
 * The checkout's default branch from git, for a slot that has none: `origin/HEAD`, else `origin/main` or
 * `origin/master` when that remote branch exists. Null when none is known.
 */
export async function gitDefaultBranch(checkout, { git = runGit } = {}) {
  const head = await git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { cwd: checkout });
  if (typeof head === "string" && head.startsWith("origin/")) {
    const b = plainBranch(head.slice("origin/".length));
    if (b) return b;
  }
  for (const b of ["main", "master"]) {
    if (await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${b}`], { cwd: checkout })) return b;
  }
  return null;
}

const SEGMENT = /^[A-Za-z0-9_.-]+$/;

/**
 * The `origin` remote as `owner/name`, or null. Credentials, the scheme, the host, a trailing `/` and `.git` go;
 * case is kept (Tangence matches without case). The same rule as the work skill's remote line.
 */
export function normalizeRemote(remote) {
  if (typeof remote !== "string") return null;
  const raw = remote.trim();
  if (!raw) return null;
  let pathPart;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(raw);
  if (scheme) {
    if (scheme[1].toLowerCase() === "file") return null;
    let u;
    try { u = new URL(raw); } catch {
      // `ssh://git@host:owner/name` isn't a valid URL; take what follows the host.
      const rest = raw.slice(scheme[0].length).replace(/^[^@/]*@/, "");
      pathPart = rest.replace(/^[^/:]*[:/]/, "");
    }
    if (u) pathPart = decodeURIComponent(u.pathname);
  } else {
    // scp-like `[user@]host:owner/name`; a local path has no colon before its first slash.
    const m = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(raw);
    if (!m || /^[A-Za-z]$/.test(m[1])) return null; // a Windows drive letter, not a host
    pathPart = m[2];
  }
  const parts = pathPart.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").split("/");
  if (parts.length !== 2) return null;
  if (!parts.every((p) => SEGMENT.test(p) && p !== "." && p !== "..")) return null;
  return parts.join("/");
}

const PROJECT_LINE = /Tangence project:\s*[`*_"']*([0-9a-fA-F]{24})(?![0-9A-Za-z])/g;

/** Project ids from `Tangence project: <id>` lines in CLAUDE.md and AGENTS.md at the top level (≤ 20). */
export function readProjectIds(top) {
  const ids = [];
  for (const name of ["CLAUDE.md", "AGENTS.md"]) {
    let text;
    try { text = fs.readFileSync(path.join(top, name), "utf8"); } catch { continue; }
    for (const m of text.matchAll(PROJECT_LINE)) {
      const id = m[1].toLowerCase();
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return ids.slice(0, 20);
}

/**
 * What a checkout reports: `{path, repo, project_ids, default_branch}`. `path` is the real path of the git top
 * level and stays on this machine. Throws RepoError `not_a_repo`.
 */
export async function inspectCheckout(dir, { git = runGit } = {}) {
  let real;
  try { real = fs.realpathSync(dir); } catch { throw new RepoError("not_found", `${dir} doesn't exist`); }
  if (!fs.statSync(real).isDirectory()) throw new RepoError("not_a_dir", `${dir} isn't a folder`);
  const top = await git(["rev-parse", "--show-toplevel"], { cwd: real });
  if (!top) throw new RepoError("not_a_repo", `${dir} isn't inside a git repository`);
  const topReal = fs.realpathSync(top);
  const remote = await git(["remote", "get-url", "origin"], { cwd: topReal });
  const head = await git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { cwd: topReal });
  const branch = head && head.startsWith("origin/") ? head.slice("origin/".length) : null;
  return {
    path: topReal,
    repo: normalizeRemote(remote),
    project_ids: readProjectIds(topReal),
    default_branch: branch || null,
  };
}

export function newSlotId(randomBytes = crypto.randomBytes) {
  return "s_" + randomBytes(6).toString("hex");
}

/** Adds (or refreshes) a checkout in `cfg`. Returns `{cfg, slot_id, created}`. Pure apart from the random id. */
export function addCheckout(cfg, info, { randomBytes = crypto.randomBytes, now = () => Date.now() } = {}) {
  const slots = { ...cfg.slots };
  const existing = Object.entries(slots).find(([, s]) => s.path === info.path);
  const fields = { path: info.path, repo: info.repo ?? null, project_ids: [...(info.project_ids ?? [])],
    default_branch: info.default_branch ?? null };
  if (existing) {
    slots[existing[0]] = { ...existing[1], ...fields };
    return { cfg: { ...cfg, slots }, slot_id: existing[0], created: false };
  }
  if (Object.keys(slots).length >= MAX_SLOTS) {
    throw new RepoError("too_many", `This machine already lists ${MAX_SLOTS} checkouts; remove one first.`);
  }
  let id;
  do { id = newSlotId(randomBytes); } while (slots[id]);
  slots[id] = { ...fields, added_at: new Date(now()).toISOString() };
  return { cfg: { ...cfg, slots }, slot_id: id, created: true };
}

/** Removes a checkout by slot id or by path (any folder inside it). Returns `{cfg, removed: slot_id|null}`. */
export function removeCheckout(cfg, ref) {
  const slots = { ...cfg.slots };
  let id = slots[ref] ? ref : null;
  if (!id && typeof ref === "string") {
    let real = path.resolve(ref);
    try { real = fs.realpathSync(ref); } catch { /* a folder that is gone: match the stored path as typed */ }
    id = Object.keys(slots).find((k) => slots[k].path === real || real.startsWith(slots[k].path + path.sep)) ?? null;
  }
  if (!id) return { cfg, removed: null };
  delete slots[id];
  return { cfg: { ...cfg, slots }, removed: id };
}

/** `[{slot_id, path, repo, project_ids, default_branch}]`, by repo then path. Local only (paths included). */
export function listCheckouts(cfg) {
  return Object.entries(cfg.slots ?? {})
    .map(([slot_id, s]) => ({ slot_id, path: s.path, repo: s.repo ?? null, project_ids: s.project_ids ?? [],
      default_branch: s.default_branch ?? null }))
    .sort((a, b) => String(a.repo ?? "~").localeCompare(String(b.repo ?? "~")) || a.path.localeCompare(b.path));
}

/** Git repositories one level below `dir` (folders holding a `.git` folder or file), sorted. */
export function findRepos(dir) {
  let real;
  try { real = fs.realpathSync(dir); } catch { throw new RepoError("not_found", `${dir} doesn't exist`); }
  const out = [];
  for (const e of fs.readdirSync(real, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const p = path.join(real, e.name);
    if (fs.existsSync(path.join(p, ".git"))) out.push(p);
  }
  return out.sort();
}

/**
 * Re-reads each checkout (project lines and the default branch change; folders disappear). Returns
 * `{cfg, missing: [slot_id], changed: [slot_id]}`; a missing checkout keeps its stored fields.
 */
export async function refreshCheckouts(cfg, { git = runGit } = {}) {
  const slots = { ...cfg.slots };
  const missing = [];
  const changed = [];
  for (const [id, slot] of Object.entries(slots)) {
    let info;
    try {
      info = await inspectCheckout(slot.path, { git });
    } catch {
      missing.push(id);
      continue;
    }
    if (info.path !== slot.path) { missing.push(id); continue; } // now inside another repository
    const next = { ...slot, repo: info.repo, project_ids: info.project_ids, default_branch: info.default_branch };
    if (JSON.stringify(next) !== JSON.stringify(slot)) changed.push(id);
    slots[id] = next;
  }
  return { cfg: { ...cfg, slots }, missing, changed };
}

// ---- the commands' bodies (main.mjs prints) ------------------------------------------------------------------

/** `tangence repo add [dir]`: returns `{slot_id, created, info}`. */
export async function repoAdd({ home, dir = process.cwd(), git = runGit, randomBytes, now }) {
  const info = await inspectCheckout(dir, { git });
  const res = addCheckout(loadConnector(home), info, { randomBytes, now });
  saveConnector(home, res.cfg);
  return { slot_id: res.slot_id, created: res.created, info };
}

/**
 * `tangence repo scan <dir>`: asks per repository found one level down (already listed ones are skipped).
 * `confirm(question)` resolves a boolean. Returns `[{slot_id, info}]` added.
 */
export async function repoScan({ home, dir, confirm, git = runGit, randomBytes, now }) {
  const added = [];
  for (const repoDir of findRepos(dir)) {
    const cfg = loadConnector(home);
    let info;
    try { info = await inspectCheckout(repoDir, { git }); } catch { continue; }
    if (Object.values(cfg.slots).some((s) => s.path === info.path)) continue;
    const name = terminalSafe(path.basename(info.path), 120); // a folder's name may hold escape sequences
    const yes = await confirm(`Add ${name}${info.repo ? ` (${info.repo})` : ""}? [y/N] `);
    if (!yes) continue;
    const res = addCheckout(cfg, info, { randomBytes, now });
    saveConnector(home, res.cfg);
    added.push({ slot_id: res.slot_id, info });
  }
  return added;
}

/**
 * Offers the checkout `dir` is in (`connect`, right after pairing). The question names the folder agents would get: the
 * repository's top level, which may be above `dir`. Asks nothing outside a git repository, nor for one that holds the
 * owner's whole home folder (`userHome`; `tangence repo add` still takes it). Returns `{slot_id, info}`, or null when
 * there was nothing to offer or the answer was no.
 */
export async function repoOffer({ home, dir, confirm, userHome = null, git = runGit, randomBytes, now }) {
  let info;
  try { info = await inspectCheckout(dir, { git }); } catch { return null; }
  if (userHome) {
    let real = path.resolve(userHome);
    try { real = fs.realpathSync(userHome); } catch { /* as given */ }
    const rel = path.relative(info.path, real);
    if (!rel || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel))) return null;
  }
  const where = info.path === fs.realpathSync(dir) ? "the folder you are in" : "the whole repository you are in";
  const what = `${terminalSafe(info.path, 1000)}${info.repo ? ` (${info.repo})` : ""}`;
  if (!(await confirm(`Let agents work in ${what}, ${where}? [y/N] `))) return null;
  const res = addCheckout(loadConnector(home), info, { randomBytes, now });
  saveConnector(home, res.cfg);
  return { slot_id: res.slot_id, info };
}

/** `tangence repo remove <slot_id|dir>`: returns the removed slot id or null. */
export function repoRemove({ home, ref }) {
  const res = removeCheckout(loadConnector(home), ref);
  if (res.removed) saveConnector(home, res.cfg);
  return res.removed;
}
