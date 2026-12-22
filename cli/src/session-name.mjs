// The name a run's session gets in the agent's own app (T3 Code's sidebar, Claude Code's /resume): what the work is
// first, in the owner's words, then the batch's id, which an agent can search for. `run.title` comes with the claim: the
// batch's name, or "Triage · <project>". It is a display name only: never in the prompt, never logged.
const TITLE_MAX = 100;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const FALLBACKS = Object.freeze({ triage: "Triage", cleanup: "Cleanup" });

/** "Fix the login crash (Tangence b_…)", "Triage · Yomimaru (Tangence)"; without a title, "Batch (Tangence b_…)". */
export function sessionName(run) {
  const title = (typeof run?.title === "string" ? run.title : "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ").trim();
  const chars = [...title];
  const words = chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX - 1).join("").trimEnd()}…` : title;
  const id = typeof run?.batch_id === "string" && ID.test(run.batch_id) ? ` ${run.batch_id}` : "";
  return `${words || (Object.hasOwn(FALLBACKS, run?.kind) ? FALLBACKS[run.kind] : "Batch")} (Tangence${id})`;
}
