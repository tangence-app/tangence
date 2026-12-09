// One JSON line per event on stderr: time, event, and a fixed set of fields whose values must look like ids,
// codes or numbers. Anything else is dropped, so a prompt, note, path, label, URL or token can't reach a log line
// even when a caller passes one by mistake (D12).

// A code is a short lowercase word; a long hex run (a token, a secret) or a `tgc_` prefix never is.
const CODE = { test: (v) => /^[a-z][a-z0-9_.]{0,47}$/.test(v) && !/[0-9a-f]{12,}/.test(v) && !v.startsWith("tgc_") };
const FIELDS = {
  run_id: /^run_[0-9a-f]{24}$/,
  machine_id: /^m_[0-9a-f]{24}$/,
  slot_id: /^s_[0-9a-f]{12}$/,
  adapter: CODE,
  kind: CODE,
  status: CODE,
  code: CODE,
  error_code: CODE,
  detail_code: CODE,
  frame: CODE,
  reason: CODE,
  // numbers
  attempt: "number", count: "number", active: "number", max: "number", ms: "number", delay_ms: "number",
  http_status: "number", close_code: "number", exit_code: "number", signal_code: CODE, pid: "number",
  changed: "boolean", ok: "boolean",
};

/** The cleaned fields of one log line. Exported for the canary test. */
export function cleanFields(fields = {}) {
  const out = {};
  for (const [key, value] of Object.entries(fields)) {
    const rule = FIELDS[key];
    if (!rule || value === undefined || value === null) continue;
    if (rule === "number") {
      if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    } else if (rule === "boolean") {
      if (typeof value === "boolean") out[key] = value;
    } else if (typeof value === "string" && rule.test(value)) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * `createLogger({stream, clock, level})` → `{event(name, fields), child(fixed)}`. `event` names are codes
 * (`relay_connected`, `run_started`); a name that isn't one is logged as `invalid_event`.
 */
export function createLogger({ stream = process.stderr, clock = { now: () => Date.now() }, fixed = {} } = {}) {
  const base = cleanFields(fixed);
  const logger = {
    event(name, fields = {}) {
      const line = {
        time: new Date(clock.now()).toISOString(),
        event: typeof name === "string" && CODE.test(name) ? name : "invalid_event",
        ...base,
        ...cleanFields(fields),
      };
      try { stream.write(JSON.stringify(line) + "\n"); } catch { /* a closed stderr never stops the connector */ }
    },
    child(more = {}) {
      return createLogger({ stream, clock, fixed: { ...fixed, ...more } });
    },
  };
  return logger;
}

/** A logger that writes nothing (the default where a module takes an optional `log`). */
export const silentLogger = { event() {}, child() { return silentLogger; } };
