# Tangence for coding agents

Tangence is where a solo founder keeps every bug, tweak and idea for their product. This repo connects your coding
agent to it. Your agent reads your new tasks, checks each one against the code, and sorts them: ready for an agent,
needs a plan, or not agent work. It groups the ready ones into small batches. Then a session takes a batch, does the
work, and reports each task done with a summary of what changed. You keep your attention on the decisions.

It holds the Claude Code plugin (also readable by Codex), the two skills behind that loop, and the entry for the
official MCP Registry. The server itself is remote: `https://mcp.tangence.app/mcp`. You log in through your
browser; there's no API key to copy.

## Connect your agent

**Claude Code, with the plugin** (the MCP server plus the `/tangence:triage` and `/tangence:work` skills):

```
/plugin marketplace add tangence-app/tangence
/plugin install tangence@tangence
```

Or in one command from your shell (Claude Code 2.1.292 or later):

```sh
claude plugin install tangence --marketplace tangence-app/tangence
```

Either way, log in next: run `/mcp` in a Claude Code session, pick tangence and authenticate.

**Claude Code, server only:**

```sh
claude mcp add --transport http --scope user tangence https://mcp.tangence.app/mcp
```

Then log in with `/mcp` in a session, or `claude mcp login tangence`.

**Codex:**

```sh
codex mcp add tangence --url https://mcp.tangence.app/mcp
codex mcp login tangence
```

**Cursor:**

[![Add to Cursor](https://cursor.com/deeplink/mcp-install-dark.png)](https://cursor.com/install-mcp?name=tangence&config=eyJ1cmwiOiJodHRwczovL21jcC50YW5nZW5jZS5hcHAvbWNwIn0%3D)

Or add this to `~/.cursor/mcp.json`:

```json
{ "mcpServers": { "tangence": { "url": "https://mcp.tangence.app/mcp" } } }
```

**VS Code:**

```sh
code --add-mcp '{"name":"tangence","type":"http","url":"https://mcp.tangence.app/mcp"}'
```

**claude.ai and Claude Desktop:** Customize → Connectors → Add custom connector, then paste
`https://mcp.tangence.app/mcp`.

**Any other client:** if it can't reach a remote server with OAuth itself, use the `mcp-remote` bridge:

```sh
npx -y mcp-remote@0.16.7 https://mcp.tangence.app/mcp
```

**One project, shared with your repo:** commit a `.mcp.json` at the repo root. Claude Code, VS Code and Copilot CLI
read it:

```json
{ "mcpServers": { "tangence": { "type": "http", "url": "https://mcp.tangence.app/mcp" } } }
```

## What happens when you log in

1. Your agent connects, and Tangence asks it to sign in. It registers itself; there's nothing to paste.
2. A browser tab opens on `tangence.app/connect`. Log in, or create your account.
3. The page shows which agent is asking and where it will send you back.
4. You choose what it can do: **Read and write** (the default; the loop needs it) or **Read only**.
5. You choose which projects it can see: all of them, including new ones, or the ones you pick.
6. You approve, and the agent gets a token for those projects only.

Every agent you connect shows up in Tangence under **Settings → Account → Connected agents**. Revoke one there and it loses
access on its next call. To change what an agent can do, revoke it and connect again.

Until December 7, creating an account needs an early-access code.

## Tools

Task text comes back inside JSON fields, after a notice that it is user-written data. Write tools appear for every
connection; on a read-only connection they return a message saying how to reconnect with write access.

| Tool | Access | What it does |
|---|---|---|
| `list_projects` | read | Your projects, with task counts and open batches |
| `get_project` | read | One project's context: counts, batches, documents, pinned excerpts |
| `list_tasks` | read | Find tasks by sort verdict, status, quadrant, effort, due date, batch or text |
| `get_tasks` | read | Full details for up to 20 tasks |
| `get_next_batch` | read | The next ready batch, or what to do instead |
| `get_document` | read | Read a project document, in pages |
| `create_tasks` | write | Add up to 50 tasks |
| `update_tasks` | write | Change up to 50 tasks: title, description, status, priority, due date, files |
| `triage_tasks` | write | Record a verdict, effort, files and note per task, and group ready tasks into batches |
| `start_batch` | write | Claim a batch so no other agent takes it |
| `check_in` | write | Record where the session on a batch works (repo, branch, worktree, session ids), so other agents can reach it |
| `complete_tasks` | write | Mark tasks done, each with a summary of what changed |
| `release_tasks` | write | Hand tasks back with a reason and a new verdict |
| `delete_tasks` | write | Delete up to 20 tasks; each needs its current title |

Tools that change or delete existing tasks are marked destructive, so clients that ask for approval ask before
running them. Every write is recorded in Tangence with the agent that made it.

## The loop: sort, then batches

**Sort.** In your repo, run `/tangence:triage` (or ask: "Sort my new Tangence tasks against this repo"). The agent:

1. finds the project from a `Tangence project: <id>` line in `CLAUDE.md` or `AGENTS.md`, or from the repo's GitHub
   remote when the project has that repo connected, or asks you and offers to add that line;
2. reads each new task and the code it touches;
3. records a verdict: `ready` (a clear, bounded change of up to about an hour, no product decision, checkable),
   `needs_plan` (architecture, many files, an unclear requirement or a decision) or `not_agent` (not code work, or
   it needs a human), plus the effort, the files and a short note. In a connected repo, the files are linked with
   the repo and the commit they were read at;
4. groups ready tasks by area into batches of up to about five, each sized for one session or one PR;
5. reports back. It never edits code while sorting.

**Work.** Run `/tangence:work` (or ask: "Work the next Tangence batch"). The agent takes the next batch, claims it so
a parallel agent can't take it too, does each task following your repo's own rules for tests and commits, and
reports each one: completed, with what changed and the commit, or released, with the reason.

When the project has this repo connected on GitHub, the batch comes with its own branch (`tangence/<name>-<id>`).
With the project's default work style, one branch per batch, the agent creates that branch from the remote's
default branch (in a separate worktree if your checkout has uncommitted changes), pushes it when the batch is
done and opens a PR with `gh`. Tangence then follows the PR to merged. Merging stays yours. With the other style,
current branch, the agent works where you are and pushes nothing. Your repo's own branch rules always come first.

Without the plugin, the same prompts work in any connected client; the skills just make the steps explicit.

## Privacy

- The skills send repo-relative file paths, never file contents.
- When `/tangence:work` claims a batch it checks in: the repo, branch and worktree (home folder as `~`), and the
  session ids of T3, Claude Code or Codex, so you and your other agents can see which session is on a task. No
  other environment value is sent.
- Access and refresh tokens are stored as SHA-256 hashes, never in plain text.
- The full policy, including subprocessors: [tangence.app/privacy](https://tangence.app/privacy).

## Troubleshooting

| Problem | Fix |
|---|---|
| The login tab never opened, or every call says unauthorized | Log in again: `/mcp` in Claude Code, pick tangence, then Authenticate (`claude mcp login tangence` only if you added the server without the plugin), or `codex mcp login tangence` |
| You revoked an agent and want it back | Its next call fails. Log in again as above and approve it on `tangence.app/connect` |
| Your client can't connect to remote servers | Use `npx -y mcp-remote@0.16.7 https://mcp.tangence.app/mcp`. To reset its login, delete `~/.mcp-auth` |
| Tangence tools don't show up | Restart the agent or reload plugins. In Cursor, turn the server on in MCP settings |
| Write tools say the connection is read-only | Revoke the agent in Settings → Account → Connected agents, connect again and pick Read and write |
| Claude Code asks you to approve a project server | Expected for a committed `.mcp.json`. Approve it, or reset with `claude mcp reset-project-choices` |
| The agent works in the wrong project | Add `Tangence project: <id>` to the repo's `CLAUDE.md` or `AGENTS.md` (`list_projects` shows the ids) |

Docs: [tangence.app/mcp](https://tangence.app/mcp) · Support: [support@tangence.app](mailto:support@tangence.app) ·
Security: [SECURITY.md](SECURITY.md) · License: [MIT](LICENSE)
