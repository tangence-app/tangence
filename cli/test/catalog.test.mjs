import { test } from "node:test";
import assert from "node:assert/strict";
import { CLAUDE_CODE_CATALOG, CODEX_CATALOG, HEADLESS_AUTONOMY, providerFrom, pickModel } from "../src/adapters/catalog.mjs";
import { cleanProviders } from "../src/manifest.mjs";

const LEVELS = ["low", "medium", "high", "xhigh", "max", "ultra"];

for (const [label, catalog, kind] of [["claude_code", CLAUDE_CODE_CATALOG, "claude_code"], ["codex", CODEX_CATALOG, "codex"]]) {
  test(`${label} catalog: dated, sourced, one provider for the probe`, () => {
    assert.match(catalog.checked, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(typeof catalog.source, "string");
    assert.equal(catalog.provider.instance_id, kind);
    assert.equal(catalog.provider.plan_mode, true);
    assert.deepEqual(catalog.provider.autonomy, HEADLESS_AUTONOMY, "`ask` is never offered headless");
    assert.ok(Object.isFrozen(catalog.provider.models[0].reasoning), "deep-frozen");
    assert.equal(catalog.provider.models.filter((m) => m.default === true).length, 1, "exactly one default model");
    assert.equal(new Set(catalog.provider.models.map((m) => m.id)).size, catalog.provider.models.length, "unique ids");
  });

  for (const m of catalog.provider.models) {
    test(`${label} catalog: ${m.id}`, () => {
      assert.match(m.id, /^[a-z0-9][a-z0-9.-]{1,63}$/);
      assert.equal(typeof m.name, "string");
      assert.ok(m.name.length > 0 && m.name.length <= 80);
      assert.ok(m.reasoning.length > 0);
      for (const r of m.reasoning) assert.ok(LEVELS.includes(r), r);
      assert.deepEqual([...m.reasoning], LEVELS.filter((l) => m.reasoning.includes(l)), "in scale order");
      assert.ok(m.reasoning.includes(m.default_reasoning), "the default reasoning is offered");
    });
  }

  test(`${label} catalog: the probe's provider passes the manifest's cleanProviders unchanged`, () => {
    const p = providerFrom(catalog);
    assert.deepEqual(cleanProviders([p]), [p]);
    const root = providerFrom(catalog, { autonomy: ["edits", "auto"] });
    assert.deepEqual(root.autonomy, ["edits", "auto"]);
    root.models[0].reasoning.push("x");
    assert.ok(!catalog.provider.models[0].reasoning.includes("x"), "a copy, not the frozen table");
  });
}

test("pickModel: the run's model and reasoning, else the defaults; an unknown model → null", () => {
  assert.deepEqual(pickModel(CLAUDE_CODE_CATALOG, { model: "claude-haiku-5-5", reasoning: "low" }).reasoning, "low");
  assert.equal(pickModel(CLAUDE_CODE_CATALOG, { model: "claude-haiku-5-5" }).reasoning, "medium");
  assert.equal(pickModel(CLAUDE_CODE_CATALOG, { model: "claude-sonnet-5-5", reasoning: "ultra" }).reasoning, "high",
    "a level the model lacks falls back to its default");
  assert.equal(pickModel(CLAUDE_CODE_CATALOG, {}).model, "claude-opus-5-5");
  assert.equal(pickModel(CODEX_CATALOG, {}).model, "gpt-6.2-sol");
  assert.equal(pickModel(CODEX_CATALOG, { model: "gpt-6-luna", reasoning: "ultra" }).reasoning, "medium");
  assert.equal(pickModel(CODEX_CATALOG, { model: "gpt-5.5", reasoning: "xhigh" }).reasoning, "xhigh");
  assert.equal(pickModel(CODEX_CATALOG, { model: "claude-opus-5-5" }), null);
  assert.equal(pickModel(CLAUDE_CODE_CATALOG, { model: "nope" }), null);
});
