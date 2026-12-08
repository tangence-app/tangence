// The model tables for the adapters whose CLI doesn't list its models (plan R5): Claude Code and Codex. Each
// release of `tangence` updates them; `checked` says when they were last compared with the source named.
// T3 Code's catalog comes from its server instead (R12).
//
// A provider is what the probe reports (manifest.mjs `cleanProviders` keeps exactly these fields):
//   {instance_id, name, models: [{id, name, default?, reasoning: [levels], default_reasoning}], plan_mode, autonomy}

/** The autonomy levels a headless run can use: `ask` needs someone to approve, and no one is reading (R10). */
export const HEADLESS_AUTONOMY = Object.freeze(["edits", "auto", "full"]);

const CLAUDE_EFFORT = Object.freeze(["low", "medium", "high", "xhigh", "max"]);

export const CLAUDE_CODE_CATALOG = deepFreeze({
  checked: "2026-12-08",
  source: "claude --help 2.1.332 (--model, --effort choices) and Anthropic's current model list",
  provider: {
    instance_id: "claude_code",
    name: "Claude Code",
    plan_mode: true,
    autonomy: [...HEADLESS_AUTONOMY],
    models: [
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", default: true, reasoning: [...CLAUDE_EFFORT], default_reasoning: "high" },
      { id: "claude-fable-5-2", name: "Claude Fable 5.2", reasoning: [...CLAUDE_EFFORT], default_reasoning: "high" },
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: [...CLAUDE_EFFORT], default_reasoning: "high" },
      { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", reasoning: [...CLAUDE_EFFORT], default_reasoning: "medium" },
    ],
  },
});

const CODEX_FULL = Object.freeze(["low", "medium", "high", "xhigh", "max", "ultra"]);
const CODEX_NO_ULTRA = Object.freeze(["low", "medium", "high", "xhigh", "max"]);

export const CODEX_CATALOG = deepFreeze({
  checked: "2026-12-08",
  source: "openai/codex c4bb39d codex-rs/models-manager/models.json (visibility \"list\", by priority); codex-cli 0.174.0",
  provider: {
    instance_id: "codex",
    name: "Codex",
    plan_mode: true,
    autonomy: [...HEADLESS_AUTONOMY],
    models: [
      { id: "gpt-6.2-sol", name: "GPT-6.2-Sol", default: true, reasoning: [...CODEX_FULL], default_reasoning: "low" },
      { id: "gpt-6.2-astra", name: "GPT-6.2-Astra", reasoning: [...CODEX_FULL], default_reasoning: "low" },
      { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", reasoning: [...CODEX_FULL], default_reasoning: "low" },
      { id: "gpt-6.1-sol", name: "GPT-6.1-Sol", reasoning: [...CODEX_FULL], default_reasoning: "low" },
      { id: "gpt-6-astra", name: "GPT-6-Astra", reasoning: [...CODEX_FULL], default_reasoning: "low" },
      { id: "gpt-6-sol", name: "GPT-6-Sol", reasoning: [...CODEX_FULL], default_reasoning: "medium" },
      { id: "gpt-6-luna", name: "GPT-6-Luna", reasoning: [...CODEX_NO_ULTRA], default_reasoning: "medium" },
      { id: "gpt-5.6-sol", name: "GPT-5.6-Sol", reasoning: [...CODEX_FULL], default_reasoning: "low" },
      { id: "gpt-5.6-terra", name: "GPT-5.6-Terra", reasoning: [...CODEX_FULL], default_reasoning: "medium" },
      { id: "gpt-5.6-luna", name: "GPT-5.6-Luna", reasoning: [...CODEX_NO_ULTRA], default_reasoning: "medium" },
      { id: "gpt-5.5", name: "GPT-5.5", reasoning: ["low", "medium", "high", "xhigh"], default_reasoning: "medium" },
    ],
  },
});

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const LEVEL_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const SAFE_LEVELS = Object.freeze(["low", "medium", "high"]);
// Codex writes `DateTime::<Utc>::MIN_UTC` to mark an invalidated catalog; any time before this is not a fetch.
const EARLIEST_FETCH_MS = Date.UTC(2020, 0, 1);

/**
 * The Codex catalog for this account from Codex's own models cache (`$CODEX_HOME/models_cache.json`), or null to
 * keep CODEX_CATALOG. `cache` is the file's parsed JSON; only `fetched_at`, `client_version` and each model's
 * `slug`, `display_name`, `visibility`, `priority`, `default_reasoning_level` and `supported_reasoning_levels[].effort`
 * are read (never `identity` or `etag`). `version` is the installed codex's (`codex --version`).
 *
 * Codex's rules (codex-rs models-manager `cache.rs` `load_fresh_file`, `manager.rs` `try_load_cache`,
 * protocol `openai_models.rs`): an entry counts only for the same client version (`x.y.z`) and a real `fetched_at`
 * (MIN_UTC = invalidated). The picker shows `visibility: "list"` models sorted by `priority`; the default is the
 * first of them (`mark_default_by_picker_visibility`). Codex's 300 s TTL is not applied: in Codex it only means
 * "revalidate with the server" (ETag, usually the same list), so an older entry is still the account's list.
 * A known model keeps the static entry's levels and names; an unknown one takes the cache's levels (or low/medium/high).
 */
export function codexCatalogFromCache(cache, { version } = {}) {
  if (!cache || typeof cache !== "object" || !Array.isArray(cache.models)) return null;
  const whole = /^(\d+\.\d+\.\d+)/.exec(String(version ?? ""))?.[1];
  if (!whole || cache.client_version !== whole) return null;
  const fetched = typeof cache.fetched_at === "string" ? Date.parse(cache.fetched_at) : NaN;
  if (!Number.isFinite(fetched) || fetched < EARLIEST_FETCH_MS) return null;
  const listed = cache.models
    .filter((m) => m && typeof m === "object" && m.visibility === "list" && typeof m.slug === "string"
      && MODEL_ID_RE.test(m.slug))
    .map((m, i) => ({ m, i, p: Number.isInteger(m.priority) ? m.priority : Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => a.p - b.p || a.i - b.i)
    .map(({ m }) => m);
  const seen = new Set();
  const models = [];
  for (const m of listed) {
    if (seen.has(m.slug)) continue;
    seen.add(m.slug);
    const known = CODEX_CATALOG.provider.models.find((k) => k.id === m.slug);
    if (known) {
      const { default: _d, ...rest } = structuredClone(known);
      models.push(rest);
      continue;
    }
    const efforts = Array.isArray(m.supported_reasoning_levels)
      ? [...new Set(m.supported_reasoning_levels.map((l) => l?.effort).filter((e) => typeof e === "string" && LEVEL_RE.test(e)))]
      : [];
    const reasoning = efforts.length ? efforts.slice(0, 10) : [...SAFE_LEVELS];
    const def = typeof m.default_reasoning_level === "string" && reasoning.includes(m.default_reasoning_level)
      ? m.default_reasoning_level : reasoning.includes("medium") ? "medium" : reasoning[0];
    const name = typeof m.display_name === "string" && /^[^\p{Cc}]{1,80}$/u.test(m.display_name.trim())
      ? m.display_name.trim() : m.slug;
    models.push({ id: m.slug, name, reasoning, default_reasoning: def });
  }
  if (models.length === 0) return null;
  models[0].default = true;
  return deepFreeze({
    checked: CODEX_CATALOG.checked,
    source: "the account's models cache ($CODEX_HOME/models_cache.json)",
    provider: { ...structuredClone(CODEX_CATALOG.provider), models },
  });
}

function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/** A plain (unfrozen) copy of a catalog's provider, with `autonomy` narrowed to `allowed` when given. */
export function providerFrom(catalog, { autonomy } = {}) {
  const p = structuredClone(catalog.provider);
  if (Array.isArray(autonomy)) p.autonomy = p.autonomy.filter((l) => autonomy.includes(l));
  return p;
}

/**
 * The model and reasoning level a run uses: the target's model when the catalog has it (else null: the caller
 * refuses with `model_unavailable`), the catalog's default when the target names none; the target's reasoning when
 * the model offers it, else the model's default.
 */
export function pickModel(catalog, target = {}) {
  const models = catalog.provider.models;
  const model = typeof target.model === "string" && target.model
    ? models.find((m) => m.id === target.model) ?? null
    : models.find((m) => m.default) ?? models[0];
  if (!model) return null;
  const reasoning = typeof target.reasoning === "string" && model.reasoning.includes(target.reasoning)
    ? target.reasoning : model.default_reasoning;
  return { model: model.id, reasoning, levels: model.reasoning };
}
