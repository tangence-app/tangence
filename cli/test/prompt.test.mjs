// Prompt goldens: `UPDATE_GOLDENS=1 node --test test/prompt.test.mjs` rewrites test/golden/*.txt (read the diff).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPrompt, fenceNote, PromptError, LINES } from "../src/prompt.mjs";

const GOLDEN = path.join(path.dirname(fileURLToPath(import.meta.url)), "golden");
// Fixture ids that aren't 24-hex (check-forbidden.sh rejects those in tracked files).
const P = "prj_golden_1";
const B = "b_golden_1";

function golden(name, text) {
  const file = path.join(GOLDEN, `prompt-${name}.txt`);
  if (process.env.UPDATE_GOLDENS) {
    fs.mkdirSync(GOLDEN, { recursive: true });
    fs.writeFileSync(file, text);
  }
  assert.equal(text, fs.readFileSync(file, "utf8"), `golden ${name}`);
}

const batch = (target, extra = {}) => ({ kind: "batch", project_id: P, batch_id: B, note: null,
  target: { adapter: "claude_code", plan_mode: false, use_subagents: true, ...target }, ...extra });

const CASES = {
  "batch": batch({}),
  "batch-no-subagents": batch({ use_subagents: false }),
  "batch-plan-headless": batch({ plan_mode: true }),
  "batch-plan-t3": batch({ adapter: "t3_code", plan_mode: true, use_subagents: false }),
  "batch-note": batch({ adapter: "codex" }, { note: "Start with the API part.\n\n```js\nconst a = `x`;\n```\nThen ````four```` ticks." }),
  "triage": { kind: "triage", project_id: P, target: { adapter: "claude_code", plan_mode: false, use_subagents: false } },
  "triage-scoped": { kind: "triage", project_id: P, task_ids: ["t_golden_1", "t_golden_2"], note: "Only the bugs.",
    target: { adapter: "t3_code", plan_mode: true, use_subagents: true } },
  "continue-approved": { kind: "continue", project_id: P, batch_id: B, target: { adapter: "claude_code", plan_mode: false,
    use_subagents: true } },
  "continue-changes": { kind: "continue", project_id: P, batch_id: B, note: "Split step 2 into two commits.",
    target: { adapter: "codex", plan_mode: true, use_subagents: false } },
};

for (const [name, run] of Object.entries(CASES)) {
  test(`golden: ${name}`, () => golden(name, buildPrompt(run)));
}

test("every prompt carries exactly one subagents line", () => {
  for (const run of Object.values(CASES)) {
    const p = buildPrompt(run);
    const on = p.includes(LINES.subagentsOn);
    const off = p.includes(LINES.subagentsOff);
    assert.ok(on !== off, p);
    assert.equal(on, run.target.use_subagents === true);
  }
});

test("plan mode: headless never calls start_batch; work mode does; triage ignores plan mode", () => {
  const headless = buildPrompt(CASES["batch-plan-headless"]);
  assert.match(headless, /don't call `start_batch`/);
  assert.match(headless, /final message/);
  assert.ok(!/call `start_batch` with this batch id/.test(headless));
  assert.match(buildPrompt(CASES.batch), /call `start_batch` with this batch id/);
  assert.match(buildPrompt(CASES["batch-plan-t3"]), /approved in this session, call `start_batch`/);
  assert.ok(!buildPrompt(CASES["triage-scoped"]).includes("Plan mode"));
});

test("the note's fence is longer than any backtick run inside it", () => {
  const out = fenceNote("a ```` b ``` c");
  const lines = out.split("\n");
  assert.equal(lines[2], "`````");
  assert.equal(lines.at(-1), "`````");
  assert.equal(fenceNote("plain"), "The sender's note, in their own words:\n\n```\nplain\n```");
  assert.equal(fenceNote("   \n  "), "");
  assert.equal(fenceNote(null), "");
  assert.equal(fenceNote("x".repeat(5000)).split("\n")[3].length, 2000, "capped at 2,000 characters");
});

test("no task text, ever: only ids, settings and the note", () => {
  const p = buildPrompt({ ...CASES.batch, title: "SECRET TITLE", tasks: [{ title: "SECRET TASK" }] });
  assert.ok(!p.includes("SECRET"));
});

test("malformed ids and kinds are refused", () => {
  assert.throws(() => buildPrompt({ ...CASES.batch, batch_id: "b`; rm -rf" }), (e) => e instanceof PromptError && e.code === "bad_id");
  assert.throws(() => buildPrompt({ ...CASES.batch, project_id: undefined }), { code: "bad_id" });
  assert.throws(() => buildPrompt({ ...CASES.triage, task_ids: ["ok", "not ok"] }), { code: "bad_id" });
  assert.throws(() => buildPrompt({ ...CASES.batch, kind: "deploy" }), { code: "bad_kind" });
  assert.throws(() => buildPrompt(null), { code: "bad_run" });
});

test("a headless batch (Claude Code, Codex) is told it runs in the owner's checkout; T3 Code and triage aren't (05 #2)", () => {
  for (const name of ["batch", "batch-no-subagents", "batch-note", "continue-approved"]) {
    assert.ok(buildPrompt(CASES[name]).includes(LINES.ownCheckout), name);
  }
  for (const name of ["batch-plan-t3", "triage", "triage-scoped", "batch-plan-headless", "continue-changes"]) {
    assert.ok(!buildPrompt(CASES[name]).includes(LINES.ownCheckout), name);
  }
  assert.ok(!buildPrompt(batch({ adapter: "t3_code" })).includes(LINES.ownCheckout), "T3 Code works in its own worktree");
});
