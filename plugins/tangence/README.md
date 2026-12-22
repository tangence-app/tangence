# Tangence plugin

This plugin connects your coding agent to Tangence, where you keep every bug, tweak and idea for your product. It
adds the Tangence MCP server (`https://mcp.tangence.app/mcp`) and five skills. Your agent routes what you captured
against the code, works the delegated tasks in small batches, asks you when a decision comes up, and leaves each
task In review until its PR is merged. You keep your attention on the decisions.

## Skills

- **`/tangence:triage`** assesses every new task in a project, whoever filed it. For each one, the agent reads the
  code it touches and picks a route (delegate to an agent, a plan or a decision first, yours to do, or an idea), or
  confirms the one an agent filed it with, and keeps a route you set. It adds a short note, a priority, labels,
  hard blockers and, when it belongs there, an active branch. It drops noise an agent filed, asks you before
  dropping a task you wrote, puts agents' tasks under parents, and batches your ready tasks that go together. It never edits code while routing.
- **`/tangence:work`** takes the next approved batch for this repo, or resumes one whose questions you answered,
  claims it so no other agent takes it too, does each task following your repo's rules for tests and commits, and
  reports each one: In review with its commits, or handed back with the reason. When the project has this repo
  connected on GitHub, each batch gets its own branch and, with the one-branch-per-batch setting, the agent pushes
  that branch and opens a PR. Merging stays yours; the merge moves the tasks to done. A parent you send runs as
  one: a plan file first, then each open sub-task, closed as it lands.
- **`/tangence:tick`** is one scheduled pass for this checkout: triage new tasks, resume or start at most one batch.
  When nothing waits it makes one call and stops. The repository README says how to schedule it.
- **`/tangence:file`** holds the rules for leftovers: finish what an agent can finish now, put the rest in the
  report, ask you through Tangence when you may not be there, file a task only when no agent in the session can do it,
  and drop a duplicate rather than delete it.
- **`/tangence:cleanup`** reads the board against the code and git and records one change set: shipped tasks
  closed with their commits, agents' noise dropped, loose agents' tasks grouped, stale batches cleaned, and up to 2
  tasks worth your time pointed out. Your own tasks are only proposed to you, in one review ask. It never edits code.

## Subagents don't file tasks

The plugin adds one hook, in Claude Code: when a subagent calls `create_tasks`, it is refused unless every task is
a `plan` step, and the subagent is told to finish the work if it's in reach, or list it under Leftovers in its
report. The agent that started it decides. A T3 Code delegated thread counts as a subagent. Your main session files
as before, under the `file` skill's rules.

- The hook is a POSIX `sh` script ([`hooks/subagent-filing.sh`](hooks/subagent-filing.sh)), with no `jq`, Node or
  Python. On Windows, Claude Code runs hooks in Git Bash ([hooks reference](https://code.claude.com/docs/en/hooks));
  without Git Bash it falls back to PowerShell, the script doesn't run, and the Tangence server's own rules still
  apply.
- It covers the plugin's own server and a user-level server named `tangence`. A Tangence server you added under
  another name isn't covered; the server's own rules still apply there.
- Cursor gets the skills, not the hook: its hook input marks no subagent's tool call, and on Windows it runs hooks
  through PowerShell ([Cursor hooks](https://cursor.com/docs/agent/hooks)).

The skills find the project from a `Tangence project: <id>` line in your repo's `CLAUDE.md` or `AGENTS.md`, or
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
