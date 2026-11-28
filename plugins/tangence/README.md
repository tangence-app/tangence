# Tangence plugin

This plugin connects your coding agent to Tangence, where you keep every bug, tweak and idea for your product. It
adds the Tangence MCP server (`https://mcp.tangence.app/mcp`) and two skills. Your agent sorts your new tasks
against the code, then works the ready ones in small batches and reports each one back. You keep your attention
on the decisions.

## Skills

- **`/tangence:triage`** sorts the new tasks in a project. For each one, the agent reads the code it touches and
  records a verdict (ready for an agent, needs a plan, or not agent work) with the effort, the files and a short
  note. Then it groups the ready tasks into batches of up to about five. It never edits code while sorting. Run it after
  you've captured a few tasks.
- **`/tangence:work`** takes the next batch, claims it so no other agent takes it too, does each task following
  your repo's rules for tests and commits, and reports each one: done, with what changed, or handed back, with the
  reason. Run it when you want the ready work done. When the project has this repo connected on GitHub, each batch
  gets its own branch and, with the one-branch-per-batch setting, the agent pushes that branch and opens a PR.
  Merging stays yours.

Both skills find the project from a `Tangence project: <id>` line in your repo's `CLAUDE.md` or `AGENTS.md`, or
from the repo's GitHub remote when a project has that repo connected. If neither gives one, the agent asks which
project and offers to add the line.

## Logging in

There's no API key. You log in on first use: in Claude Code, run `/mcp`, pick tangence and authenticate; other
clients prompt you, or have a login command (see the
[repository README](https://github.com/tangence-app/tangence#connect-your-agent)). A browser tab opens on `tangence.app/connect`, where you choose:
- what the agent can do: **Read and write** (the loop needs it) or **Read only**;
- which projects it can see: all of them, or the ones you pick.

Revoke an agent any time in Tangence under **Settings → Account → Connected agents**.

## Install

In Claude Code 2.1.292 or later, from your shell:

```sh
claude plugin install tangence --marketplace tangence-app/tangence
```

The command for every other client (Codex, Cursor, VS Code, claude.ai and more) is in the
[repository README](https://github.com/tangence-app/tangence#connect-your-agent), along with the tool list,
privacy and troubleshooting.

License: [MIT](LICENSE)
