import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionName } from "../src/session-name.mjs";

const B = "b_golden_1";

test("the work first, then the batch's id", () => {
  assert.equal(sessionName({ kind: "batch", batch_id: B, title: "Fix the login crash" }), "Fix the login crash (Tangence b_golden_1)");
  assert.equal(sessionName({ kind: "batch", batch_id: B, title: "12 tasks · Yomimaru" }), "12 tasks · Yomimaru (Tangence b_golden_1)");
  assert.equal(sessionName({ kind: "triage", batch_id: null, title: "Triage · Yomimaru" }), "Triage · Yomimaru (Tangence)");
});

test("no title (an older server): the kind, and the id when there is one", () => {
  assert.equal(sessionName({ kind: "batch", batch_id: B }), "Batch (Tangence b_golden_1)");
  assert.equal(sessionName({ kind: "triage", batch_id: null }), "Triage (Tangence)");
  assert.equal(sessionName({ kind: "cleanup" }), "Cleanup (Tangence)");
  for (const title of [null, 7, {}, "", " \n\t "]) {
    assert.equal(sessionName({ kind: "batch", batch_id: B, title }), "Batch (Tangence b_golden_1)", JSON.stringify(title));
  }
  assert.equal(sessionName({ kind: "constructor", batch_id: "a b" }), "Batch (Tangence)", "a malformed id is left out");
});

test("one line, no control or invisible characters, a long title cut and the id kept", () => {
  assert.equal(sessionName({ kind: "batch", batch_id: B, title: " Fix\n the\u0000\u001b[31m\u202e login " }),
    "Fix the [31m login (Tangence b_golden_1)");
  const long = sessionName({ kind: "batch", batch_id: B, title: "x".repeat(300) });
  assert.equal(long, `${"x".repeat(99)}… (Tangence b_golden_1)`);
  assert.ok(sessionName({ kind: "batch", title: "🎉".repeat(150) }).startsWith("🎉".repeat(99) + "…"), "no split emoji");
});
