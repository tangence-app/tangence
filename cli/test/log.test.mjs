import { test } from "node:test";
import assert from "node:assert/strict";
import { createLogger, cleanFields } from "../src/log.mjs";
import { logSink, ids, CANARIES } from "../testkit/index.mjs";


test("one JSON line per event with time and event", () => {
  const sink = logSink();
  const log = createLogger({ stream: sink.stream, clock: { now: () => Date.parse("2026-12-08T10:00:00Z") } });
  log.event("run_started", { run_id: ids.run(), adapter: "claude_code", status: "starting", code: null });
  assert.deepEqual(sink.events(), [{ time: "2026-12-08T10:00:00.000Z", event: "run_started", run_id: ids.run(),
    adapter: "claude_code", status: "starting" }]);
});

test("canaries never reach a line, whatever field they are passed in", () => {
  const sink = logSink();
  const log = createLogger({ stream: sink.stream }).child({ machine_id: ids.machine(), label: CANARIES.label });
  const fields = ["run_id", "machine_id", "slot_id", "adapter", "kind", "status", "code", "error_code", "detail_code",
    "frame", "reason", "signal_code", "note", "path", "prompt", "url", "token", "label", "message", "error", "cwd"];
  for (const value of Object.values(CANARIES)) {
    log.event(value, Object.fromEntries(fields.map((f) => [f, value])));
    log.event("run_event", { run_id: value, code: value, ms: value, count: value });
  }
  assert.ok(sink.lines.length > 0);
  for (const line of sink.lines) {
    for (const [name, value] of Object.entries(CANARIES)) {
      assert.ok(!line.includes(value), `${name} leaked: ${line}`);
      assert.ok(!line.includes("CANARY"), `canary leaked: ${line}`);
    }
  }
  assert.ok(sink.events().every((e) => e.machine_id === ids.machine()), "the child's fixed id stays");
  assert.ok(sink.events().some((e) => e.event === "invalid_event"));
});

test("cleanFields keeps ids, codes and numbers only", () => {
  assert.deepEqual(cleanFields({ run_id: ids.run(), code: "repo_missing", attempt: 3, ms: Infinity, ok: true,
    status: "Running!", adapter: "codex", extra: "x", slot_id: "s_0123456789ab" }),
  { run_id: ids.run(), code: "repo_missing", attempt: 3, ok: true, adapter: "codex", slot_id: "s_0123456789ab" });
  assert.deepEqual(cleanFields({ run_id: "run_" + "A1".repeat(12) }), {}, "uppercase isn't a run id");
});

test("a broken stream never throws", () => {
  const log = createLogger({ stream: { write() { throw new Error("EPIPE"); } } });
  log.event("x", {});
});
