// Plan mode for T3 Code threads that run on Antigravity (t3code.mjs). T3 Code has no plan mode of its own there and
// makes no `proposed_plan`: a turn plans when its message starts with `/plan `, and the plan is a Markdown file the
// agent writes in T3 Code's data folder and links in its last message.
//
// Two trust boundaries:
// - The link comes from an agent's message, so it is a claim. `readPlanFile` reads only a regular `.md` file whose
//   real path is inside `<T3 Code's data>/userdata/providers/antigravity`, up to PLAN_FILE_MAX_BYTES.
// - The plan goes to Tangence, which never gets a local path (cli/README.md): `withoutLocalPaths` takes them out.
import fs from "node:fs";
import path from "node:path";

/** T3 Code's driver id for Antigravity in `server.getConfig` (the instance id and the display name are the owner's). */
export const ANTIGRAVITY_DRIVER = "antigravity";
export const PLAN_FILE_MAX_BYTES = 256 * 1024;

const PLAN_COMMAND = /^\s*\/plan(?:\s|$)/;

/** The message that makes Antigravity plan: the command must be its very first characters. */
export function planMessage(prompt) {
  return `/plan ${prompt}`;
}

/** True for a message that starts a planning turn, ours or one typed in T3 Code (`/plan-something` isn't one). */
export function isPlanMessage(text) {
  return typeof text === "string" && PLAN_COMMAND.test(text);
}

// ---- the plan file -----------------------------------------------------------------------------------------------

// A Markdown link; its target may hold one level of parentheses. Every part is bounded: the text is an agent's.
const LINK = /\[((?:[^[\]]|\[[^[\]]{0,200}\]){0,500})\]\( {0,4}(<[^<>\n]{0,2000}>|(?:[^()\n]|\([^()\n]{0,200}\)){0,2000}?)(?: {1,4}"[^"\n]{0,500}")? {0,4}\)/g;

function decoded(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** A link target as a local path (`file://` and escapes undone, no fragment), or null when it isn't an absolute one. */
function localTarget(target) {
  let t = target.trim().replace(/^<|>$/g, "");
  if (/^file:\/\//i.test(t)) t = t.replace(/^file:\/\/(?:localhost)?/i, "");
  t = decoded(t.replace(/#.*$/, ""));
  if (/^\/[A-Za-z]:[\\/]/.test(t)) t = t.slice(1); // file:///C:/…
  return /^(?:\/(?!\/)|~[\\/]|[A-Za-z]:[\\/])/.test(t) ? t : null;
}

/** The absolute `.md` paths a message links to, in order. */
export function linkedPlanFiles(text) {
  const out = [];
  for (const m of String(text ?? "").matchAll(LINK)) {
    const p = localTarget(m[2]);
    if (p && path.isAbsolute(p) && /\.md$/i.test(p) && !p.includes("\0")) out.push(p);
  }
  return out;
}

/** Antigravity's data in T3 Code's data folder (`t3Home`), one folder per provider instance. Null without a home. */
export function antigravityDataDir(t3Home) {
  return t3Home ? path.join(t3Home, "userdata", "providers", "antigravity") : null;
}

/** The text of the plan file at `file`, or null for anything that isn't a plan file of T3 Code's Antigravity. */
export function readPlanFile(file, dataDir) {
  if (!dataDir) return null;
  let fd = null;
  try {
    const root = fs.realpathSync(dataDir);
    const real = fs.realpathSync(file);
    if (!real.startsWith(root + path.sep) || !/\.md$/i.test(real)) return null;
    // The real path has no link left in it: one put there since is refused, and a pipe never blocks the open.
    fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > PLAN_FILE_MAX_BYTES) return null;
    const buf = Buffer.alloc(PLAN_FILE_MAX_BYTES + 1);
    let n = 0;
    for (;;) {
      const got = fs.readSync(fd, buf, n, buf.length - n, null);
      if (!got) break;
      n += got;
      if (n > PLAN_FILE_MAX_BYTES) return null; // it grew
    }
    const text = buf.toString("utf8", 0, n);
    return text.trim() && !text.includes("\0") ? text : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

// ---- local paths ---------------------------------------------------------------------------------------------------

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// One path segment's characters; `(group)` and `[id]` folders are part of a path.
const CHARS = String.raw`(?:[^\s\\/\x60"'<>()[\]{}|,;]|\([^\s()]*\)|\[[^\s[\]]*\])+`;
// Folders that hold people's files. `/usr`, `/etc` and the like are the same on every machine, and `/api/…` is a route.
const PLACES = "home|Users|root|tmp|private|var|opt|mnt|media|srv|Volumes|workspaces?";
const UNIX_PATH = new RegExp(String.raw`(?:(?<![\w./])/(?:${PLACES})|~)(?:/+${CHARS})+/?`, "g");
const WINDOWS_PATH = new RegExp(String.raw`(?<![A-Za-z])[A-Za-z]:(?:\\+|/(?!/))${CHARS}(?:[\\/]+${CHARS})*`, "g");
const FILE_URL = /\b(?:file|vscode(?:-insiders)?|cursor|windsurf|zed):\/\/(?:localhost|file)?(\/[^\s`"'<>()]*)/gi;

/** A local path's last name; `~` when it is a home folder itself. */
function lastName(p) {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  const at = /^[A-Za-z]:$/.test(parts[0] ?? "") ? 1 : 0;
  return parts.slice(at + (/^(?:home|users)$/i.test(parts[at] ?? "") ? 2 : 1 - at)).at(-1) ?? "~";
}

/**
 * `text` without local paths: a path inside a checkout (`checkouts`) or a T3 Code worktree becomes relative to it, any
 * other keeps its last name, and a link to a local file keeps its words. `homes`: the owner's home folders. Paths are
 * found by those roots, the folders next to the checkouts, and the places people keep files (PLACES).
 */
export function withoutLocalPaths(text, { checkouts = [], homes = [], t3Home = null } = {}) {
  const usable = (list) => [...new Set(list.filter((p) => typeof p === "string" && path.isAbsolute(p))
    .map((p) => p.replace(/[\\/]+$/, "")).filter((p) => p.length > 1))].sort((a, b) => b.length - a.length);
  const START = String.raw`(?<![\w.)\]~-])`;
  const END = String.raw`(?![\w-]|\.\w)`;
  const roots = usable(checkouts).map(escapeRe);
  const data = usable([t3Home]).map(escapeRe);
  const inside = [...data.map((d) => String.raw`${d}/worktrees/[^\s/]+/[^\s/\x60"'<>()[\]{}|,;]+`), ...roots]
    .map((r) => new RegExp(String.raw`${START}${r}${END}(/+(?=[^\s/]))?`, "g"));
  const home = usable([...homes, t3Home, ...usable(checkouts).map((c) => path.dirname(c))])
    .map((h) => new RegExp(START + escapeRe(h) + END, "g"));

  const plain = (s) => {
    let out = s;
    for (const re of inside) out = out.replace(re, (m, slash) => (slash ? "" : "."));
    for (const re of home) out = out.replace(re, "~");
    return out.replace(WINDOWS_PATH, lastName).replace(UNIX_PATH, lastName);
  };
  return plain(String(text ?? "")
    .replace(LINK, (m, words, target) => {
      const p = localTarget(target);
      if (!p) return m;
      const short = plain(p);
      return short.endsWith(`/${words}`) ? short : words || short;
    })
    .replace(FILE_URL, (m, p) => decoded(p).replace(/^\/(?=[A-Za-z]:)/, "")));
}
