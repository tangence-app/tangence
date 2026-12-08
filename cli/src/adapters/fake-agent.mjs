#!/usr/bin/env node
// A scripted stand-in for a coding agent (tests and 05's lane). Reads the prompt from stdin, prints NDJSON lines
// with delays, then exits with a chosen code. Usage: node fake-agent.mjs --script '<json>' --session <id>
//
// script: {lines: [{delay_ms?, line?: object, raw?: string, pad_bytes?: number}], exit_code?: 0, linger_ms?: 0,
//          on_sigint?: "exit"|"ignore", on_sigterm?: "ignore"}   (`pad_bytes`: one JSON line of about that many
//          bytes, for tail limits; `on_sigterm: "ignore"` makes only SIGKILL stop it)
// It never echoes the prompt: it prints its length and SHA-256 so a test can check what arrived.
import crypto from "node:crypto";

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const script = JSON.parse(arg("--script") ?? "{}");
const session = arg("--session") ?? null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const print = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

process.on("SIGINT", () => {
  if (script.on_sigint === "ignore") return;
  print({ type: "interrupted" });
  process.exit(130);
});

if (script.on_sigterm === "ignore") process.on("SIGTERM", () => {});

let prompt = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) prompt += chunk;

print({
  type: "system", subtype: "init", session_id: session, cwd_is_set: Boolean(process.cwd()),
  prompt_bytes: Buffer.byteLength(prompt), prompt_sha256: crypto.createHash("sha256").update(prompt).digest("hex"),
  tangence_env: Object.keys(process.env).filter((k) => k.startsWith("TANGENCE_")).length,
});
for (const step of script.lines ?? []) {
  if (step.delay_ms) await sleep(step.delay_ms);
  if (step.pad_bytes) print({ type: "assistant", pad: "x".repeat(step.pad_bytes) });
  else if (step.raw !== undefined) process.stdout.write(step.raw);
  else if (step.line) print(step.line);
}
if (script.linger_ms) await sleep(script.linger_ms);
process.exit(script.exit_code ?? 0);
