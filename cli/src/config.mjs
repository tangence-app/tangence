// Local files under ~/.tangence (TANGENCE_HOME overrides): the folder is 0700, every file 0600, every write
// atomic (a temp file in the same folder, fsync, rename), so a crash leaves the old file whole.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const ADAPTER_KINDS = Object.freeze(["t3_code", "claude_code", "codex"]);
export const AUTONOMY_LEVELS = Object.freeze(["ask", "edits", "auto", "full"]);
export const MAX_RUNS_CAP = 8;
export const MAX_SLOTS = 100;
export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

export class ConfigError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ConfigError";
    this.code = code;
  }
}

/** The folder the CLI keeps its files in. */
export function homeDir(env = process.env, homedir = os.homedir) {
  const fromEnv = env.TANGENCE_HOME;
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") return path.resolve(fromEnv);
  return path.join(homedir(), ".tangence");
}

/** Every path the CLI writes, for the commands and for `doctor`. */
export function paths(home) {
  return {
    home,
    credentials: path.join(home, "credentials.json"),
    connector: path.join(home, "connector.json"),
    branches: path.join(home, "branches.json"),
    t3Session: path.join(home, "t3-session.json"),
    runs: path.join(home, "runs"),
    logs: path.join(home, "logs"),
  };
}

/** Creates the folder (0700) if needed and tightens its mode if it exists. Returns it. */
export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  fs.chmodSync(dir, DIR_MODE);
  return dir;
}

/**
 * Writes `text` to `file` atomically with `mode`. `hooks.beforeRename` exists for tests that simulate a crash
 * between the write and the rename.
 */
export function writeFileAtomic(file, text, { mode = FILE_MODE, hooks = {} } = {}) {
  const dir = path.dirname(file);
  ensureDir(dir);
  const tmp = path.join(dir, `.${path.basename(file)}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const fd = fs.openSync(tmp, "wx", mode);
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmp, mode); // the umask may have narrowed or widened it
  try {
    hooks.beforeRename?.(tmp);
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
  try {
    const dfd = fs.openSync(dir, "r");
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch { /* some platforms can't fsync a folder */ }
}

export function writeJsonAtomic(file, value, opts) {
  writeFileAtomic(file, JSON.stringify(value, null, 2) + "\n", opts);
}

/** The parsed file, or null when it doesn't exist. A file that isn't JSON throws ConfigError `corrupt`. */
export function readJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ConfigError("corrupt", `${path.basename(file)} is not valid JSON`);
  }
}

// ---- credentials.json ----------------------------------------------------------------------------------------

/** `{machine_id, token, relay_url, label, account_email, paired_at, revoked?, revoked_code?}` or null. */
export function loadCredentials(home) {
  const creds = readJson(paths(home).credentials);
  if (!creds || typeof creds.token !== "string" || typeof creds.machine_id !== "string") return null;
  return creds;
}

export function saveCredentials(home, creds) {
  ensureDir(home);
  writeJsonAtomic(paths(home).credentials, creds);
}

/** Marks the stored credentials revoked (any 401 from the relay). Returns true when a file was updated. */
export function markRevoked(home, code = "machine_revoked") {
  const creds = loadCredentials(home);
  if (!creds) return false;
  if (creds.revoked && creds.revoked_code === code) return true;
  saveCredentials(home, { ...creds, revoked: true, revoked_code: code });
  return true;
}

export function deleteCredentials(home) {
  try {
    fs.unlinkSync(paths(home).credentials);
    return true;
  } catch (err) {
    if (err.code === "ENOENT") return false;
    throw err;
  }
}

// ---- connector.json ------------------------------------------------------------------------------------------

/** The OS as a label hint: never the hostname. */
export function osLabel(platform = process.platform) {
  return { linux: "Linux", darwin: "macOS", win32: "Windows" }[platform] ?? "Computer";
}

export function defaultConnector({ label = osLabel() } = {}) {
  return {
    label,
    max_runs: 2,
    max_autonomy: "full",
    adapters: { t3_code: true, claude_code: true, codex: true },
    t3: { url: null },
    slots: {},
  };
}

/**
 * The cap a connector.json means. No file yet (`raw` null): the default, `full`. A stored level is kept as it is,
 * `auto` included (the default before 2.10, written at pairing): an upgrade never raises a machine's cap. A file
 * without the field, or with a level this CLI doesn't know: `auto`, failing closed.
 */
export function storedMaxAutonomy(raw) {
  if (raw === null || raw === undefined) return defaultConnector().max_autonomy;
  return AUTONOMY_LEVELS.includes(raw?.max_autonomy) ? raw.max_autonomy : "auto";
}

/**
 * Fills missing or malformed fields with the defaults (but see storedMaxAutonomy); keeps unknown adapter kinds (a
 * newer CLI's).
 */
export function normalizeConnector(raw) {
  const base = defaultConnector();
  const cfg = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const out = { ...cfg, ...base };
  if (typeof cfg.label === "string" && cfg.label.trim()) out.label = cfg.label;
  if (Number.isInteger(cfg.max_runs) && cfg.max_runs >= 1 && cfg.max_runs <= MAX_RUNS_CAP) out.max_runs = cfg.max_runs;
  out.max_autonomy = storedMaxAutonomy(raw);
  if (cfg.adapters && typeof cfg.adapters === "object") {
    for (const [kind, on] of Object.entries(cfg.adapters)) {
      if (typeof on === "boolean") out.adapters[kind] = on;
    }
  }
  if (cfg.t3 && typeof cfg.t3 === "object" && (cfg.t3.url === null || typeof cfg.t3.url === "string")) {
    out.t3 = { ...cfg.t3 };
  }
  out.slots = {};
  if (cfg.slots && typeof cfg.slots === "object") {
    for (const [id, slot] of Object.entries(cfg.slots)) {
      if (/^s_[0-9a-f]{12}$/.test(id) && slot && typeof slot.path === "string") out.slots[id] = slot;
    }
  }
  return out;
}

export function loadConnector(home) {
  return normalizeConnector(readJson(paths(home).connector));
}

export function saveConnector(home, cfg) {
  ensureDir(home);
  writeJsonAtomic(paths(home).connector, normalizeConnector(cfg));
}

/** Reads, changes and saves connector.json in one step. `fn` returns the new config (or mutates and returns it). */
export function updateConnector(home, fn) {
  const next = fn(loadConnector(home)) ?? undefined;
  if (!next) throw new ConfigError("invalid", "updateConnector: fn must return the config");
  saveConnector(home, next);
  return loadConnector(home);
}

// ---- `tangence config get|set` -------------------------------------------------------------------------------

/** The keys `config get|set` know, as the user types them. */
export const CONFIG_KEYS = Object.freeze([
  "label", "max-runs", "max-autonomy", ...ADAPTER_KINDS.map((k) => `adapter.${k}`), "t3.url",
]);

export function getConfigValue(cfg, key) {
  switch (key) {
    case "label": return cfg.label;
    case "max-runs": return cfg.max_runs;
    case "max-autonomy": return cfg.max_autonomy;
    case "t3.url": return cfg.t3?.url ?? null;
    default:
      if (key.startsWith("adapter.") && ADAPTER_KINDS.includes(key.slice(8))) {
        return cfg.adapters?.[key.slice(8)] !== false ? "on" : "off";
      }
      throw new ConfigError("unknown_key", `unknown key ${key}; keys: ${CONFIG_KEYS.join(", ")}`);
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** True for https URLs and for http(s) URLs on loopback. */
export function isSafeHttpUrl(value, { allowHttpLoopback = true } = {}) {
  let u;
  try { u = new URL(value); } catch { return false; }
  if (u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  return allowHttpLoopback && u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname);
}

/**
 * Returns a new config with `key` set to `raw` (a string as typed), or throws ConfigError `invalid_value` or
 * `unknown_key`.
 */
export function setConfigValue(cfg, key, raw) {
  const next = normalizeConnector(structuredClone(cfg));
  const value = String(raw ?? "").trim();
  switch (key) {
    case "label": {
      const clean = value.replace(/\s+/g, " ");
      if (!clean || clean.length > 60 || /[\p{Cc}\p{Cf}]/u.test(clean)) {
        throw new ConfigError("invalid_value", "label: 1 to 60 characters on one line");
      }
      next.label = clean;
      return next;
    }
    case "max-runs": {
      const n = Number(value);
      if (!/^\d+$/.test(value) || n < 1 || n > MAX_RUNS_CAP) {
        throw new ConfigError("invalid_value", `max-runs: a whole number from 1 to ${MAX_RUNS_CAP}`);
      }
      next.max_runs = n;
      return next;
    }
    case "max-autonomy":
      if (!AUTONOMY_LEVELS.includes(value)) {
        throw new ConfigError("invalid_value", `max-autonomy: one of ${AUTONOMY_LEVELS.join(", ")}`);
      }
      next.max_autonomy = value;
      return next;
    case "t3.url":
      if (value === "" || value === "null" || value === "auto") {
        next.t3 = { ...next.t3, url: null };
        return next;
      }
      if (!isSafeHttpUrl(value)) {
        throw new ConfigError("invalid_value", "t3.url: an https URL, or http on 127.0.0.1 or localhost");
      }
      next.t3 = { ...next.t3, url: new URL(value).origin };
      return next;
    default:
      if (key.startsWith("adapter.") && ADAPTER_KINDS.includes(key.slice(8))) {
        if (value !== "on" && value !== "off") throw new ConfigError("invalid_value", `${key}: on or off`);
        next.adapters[key.slice(8)] = value === "on";
        return next;
      }
      throw new ConfigError("unknown_key", `unknown key ${key}; keys: ${CONFIG_KEYS.join(", ")}`);
  }
}

/**
 * Lowers `level` to `cap` on the scale ask < edits < auto < full. An unknown or missing level becomes
 * min("auto", cap), never the cap itself (which may be `full`), and isn't reported as lowered (`unknown: true`).
 */
export function capAutonomy(level, cap) {
  const i = AUTONOMY_LEVELS.indexOf(level);
  let c = AUTONOMY_LEVELS.indexOf(cap);
  if (c < 0) c = AUTONOMY_LEVELS.indexOf("auto");
  if (i < 0) return { level: AUTONOMY_LEVELS[Math.min(AUTONOMY_LEVELS.indexOf("auto"), c)], lowered: false, unknown: true };
  return i > c ? { level: AUTONOMY_LEVELS[c], lowered: true } : { level, lowered: false };
}

/** Every file under `home` with its mode (octal string), for `doctor`. Never follows symlinks. */
export function listFiles(home) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(dir, e.name);
      const st = fs.lstatSync(p);
      out.push({ path: p, type: e.isDirectory() ? "dir" : e.isSymbolicLink() ? "symlink" : "file",
        mode: (st.mode & 0o777).toString(8).padStart(4, "0"), size: st.size });
      if (e.isDirectory()) walk(p);
    }
  };
  try {
    const st = fs.lstatSync(home);
    out.push({ path: home, type: "dir", mode: (st.mode & 0o777).toString(8).padStart(4, "0"), size: st.size });
    walk(home);
  } catch { /* no home yet */ }
  return out;
}
