#!/usr/bin/env node
// The read-only git MCP server of a cleanup run (read-only-git.mjs): the agent's CLI starts it over stdio for the run
// (`node git-mcp.mjs <view>`). Its tool `git` runs read-only git in that folder, and `gh` (read-only-gh.mjs, 2.7.1)
// reads that repo's CI. JSON-RPC 2.0, one message
// per line; no dependency. Nothing is logged: arguments and output stay between the agent and git.
// Claude Code starts it in the view: at its start it finds git once, on PATH's absolute folders only, and moves to the
// temp folder, so neither a `git` planted in the repo nor the repo as the current folder plays any part.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { GIT_SERVER, GIT_TOOL, ARGS_MAX, ARG_MAX_CHARS, probeGit, runReadOnlyGit } from "./read-only-git.mjs";
import { GH_TOOL, resolveGh, runReadOnlyGh } from "./read-only-gh.mjs";

export const GIT_MCP_PATH = fileURLToPath(import.meta.url);
const PROTOCOL_DEFAULT = "2025-06-18";

export const TOOL = Object.freeze({
  name: GIT_TOOL,
  title: "Read-only git",
  description: "Runs one read-only git command in the run's copy of the repo, as an argument list without `git`: "
    + "[\"log\", \"--oneline\", \"-20\", \"origin/main\"]. Subcommands: log, show, diff, grep, branch -r, cherry, "
    + "patch-id, range-diff, merge-base, rev-parse, rev-list, ls-tree, cat-file. Long options as --name=value. "
    + "patch-id reads `input`, a log, show or diff call.",
  inputSchema: {
    type: "object",
    properties: {
      args: { type: "array", items: { type: "string", maxLength: ARG_MAX_CHARS }, minItems: 1, maxItems: ARGS_MAX,
        description: "The subcommand, then its arguments." },
      input: { type: "array", items: { type: "string", maxLength: ARG_MAX_CHARS }, minItems: 1, maxItems: ARGS_MAX,
        description: "patch-id only: the log, show or diff call whose output it reads." },
    },
    required: ["args"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
});

export const GH_TOOL_DEF = Object.freeze({
  name: GH_TOOL,
  title: "Read-only CI",
  description: "Reads this repo's GitHub Actions runs with gh, as an argument list without `gh`: "
    + "[\"run\", \"list\", \"--branch=main\", \"--limit=5\"] or [\"run\", \"view\", \"<run id>\", \"--log-failed\"]. "
    + "run list: --branch=, --workflow=, --status=, --commit=, --event=, --created=, --user=, --limit=, --json=, --all. "
    + "run view: --log, --log-failed, --verbose, --exit-status, --job=, --attempt=, --json=.",
  inputSchema: {
    type: "object",
    properties: {
      args: { type: "array", items: { type: "string", maxLength: ARG_MAX_CHARS }, minItems: 2, maxItems: ARGS_MAX,
        description: "run list or run view <run id>, then its options." },
    },
    required: ["args"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
});

/**
 * The server's message handler for folder `dir`: `handle(message)` → the response, or null for a notification.
 * `run`: runReadOnlyGit, `runGh`: runReadOnlyGh (tests pass their own); `git`, `attrTree`: what `probeGit` found at
 * the start; `gh`: what `resolveGh` found.
 */
export function createGitMcp({ dir, env = process.env, run = runReadOnlyGit, runGh = runReadOnlyGh, version = "0",
  git = null, attrTree = false, gh = null }) {
  const reply = (id, result) => ({ jsonrpc: "2.0", id, result });
  const error = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
  return {
    async handle(msg) {
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
        return msg && typeof msg === "object" && "id" in msg ? error(msg.id ?? null, -32600, "Invalid request") : null;
      }
      const notification = !("id" in msg);
      const { id, method, params } = msg;
      switch (method) {
        case "initialize":
          return reply(id, {
            protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_DEFAULT,
            capabilities: { tools: {} },
            serverInfo: { name: GIT_SERVER, version },
          });
        case "ping":
          return notification ? null : reply(id, {});
        case "tools/list":
          return reply(id, { tools: [TOOL, GH_TOOL_DEF] });
        case "tools/call": {
          if (params?.name === GH_TOOL) {
            const a = params.arguments;
            if (!a || typeof a !== "object" || Object.keys(a).some((k) => k !== "args")) {
              return reply(id, { content: [{ type: "text", text: "Refused: arguments are {args}." }], isError: true });
            }
            let out;
            try {
              out = await runGh({ args: a.args }, { dir, env, gh });
            } catch {
              out = { isError: true, text: "gh failed to run." };
            }
            return reply(id, { content: [{ type: "text", text: out.text }], isError: out.isError === true });
          }
          if (params?.name !== GIT_TOOL) return error(id, -32602, "Unknown tool");
          const a = params.arguments;
          const extra = a && typeof a === "object" ? Object.keys(a).filter((k) => k !== "args" && k !== "input") : [];
          if (!a || typeof a !== "object" || extra.length) {
            return reply(id, { content: [{ type: "text", text: "Refused: arguments are {args, input?}." }], isError: true });
          }
          let out;
          try {
            out = await run({ args: a.args, input: a.input ?? null }, { dir, env, git, attrTree });
          } catch {
            out = { isError: true, text: "git failed to run." };
          }
          return reply(id, { content: [{ type: "text", text: out.text }], isError: out.isError === true });
        }
        default:
          return notification ? null : error(id, -32601, "Method not found");
      }
    },
  };
}

/** Serves `server` on `input`/`output`, one JSON message per line, answers in order. Resolves when input ends. */
export function serve(server, { input = process.stdin, output = process.stdout } = {}) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    chain = chain.then(async () => {
      let msg;
      try { msg = JSON.parse(line); } catch {
        output.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
        return;
      }
      const res = await server.handle(msg);
      if (res) output.write(`${JSON.stringify(res)}\n`);
    });
  });
  return new Promise((resolve) => rl.on("close", () => { chain.then(resolve); }));
}

async function main() {
  const dir = process.argv[2];
  if (typeof dir !== "string" || !path.isAbsolute(dir) || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    process.stderr.write("tangence-git: the folder to read is missing\n");
    process.exit(2);
  }
  let version = "0";
  try {
    version = JSON.parse(fs.readFileSync(path.join(path.dirname(GIT_MCP_PATH), "..", "package.json"), "utf8")).version;
  } catch { /* "0" */ }
  try { process.chdir(os.tmpdir()); } catch { /* git runs from the temp folder anyway (execGit's cwd) */ }
  const { git, attrTree } = await probeGit(process.env);
  if (!git) process.stderr.write("tangence-git: git wasn't found on PATH's absolute folders\n");
  const gh = resolveGh(process.env);
  serve(createGitMcp({ dir, version, git, attrTree, gh })).then(() => process.exit(0));
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && real(process.argv[1]) === real(GIT_MCP_PATH)) main();
