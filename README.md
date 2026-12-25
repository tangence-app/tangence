# Tangence for coding agents

Tangence is where a solo founder keeps every bug, tweak and idea for their product. This repo connects your coding
agent to it. Your agent reads what you captured, checks each task against the code, and routes it: delegate to an
agent, schedule (a plan first, or your decision), do it yourself, or keep as an idea. Tangence groups the delegated
tasks into small batches, and keeps agents' tasks under parents. A session takes a batch, does the work, asks you when a decision comes up, and leaves each
task In review until its PR is merged. You keep your attention on the decisions.

It holds the Claude Code plugin (also readable by Codex), the five skills behind that loop, the `tangence` command
line that lets you send work to your own computer, and the entry for the official MCP Registry. The server itself is remote: `https://mcp.tangence.app/mcp`. You log in through your
browser; there's no API key to copy.

## Connect your agent

**Claude Code, with the plugin** (the MCP server plus the `/tangence:triage`, `/tangence:work`, `/tangence:tick`,
`/tangence:file` and `/tangence:cleanup` skills):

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
| `list_projects` | read | Your projects, with task counts by route and state, and what is pending: untriaged tasks, batches, open asks |
| `get_project` | read | One project's context: counts, settings, live batches, sessions, documents, pinned excerpts |
| `list_tasks` | read | Find tasks by route, hold, state, parent, waiting, due date, batch, text, or not yet triaged |
| `get_tasks` | read | Full details for up to 20 tasks: checklist, links, sub-tasks, waits, asks, delivery |
| `get_next_batch` | read | A batch to resume once its questions are answered, else the next approved one, or what is pending |
| `get_document` | read | Read a project document, in pages |
| `list_asks` | read | Your answers to the agent's asks |
| `create_tasks` | write | Add up to 20 tasks, each with a reason; one like an existing task comes back for a second look |
| `update_tasks` | write | Change up to 50 tasks: text, route, state, checklist ticks, links, dates, parent; drop with a reason |
| `triage_tasks` | write | Assess untriaged tasks with a note, route, priority, labels, blockers and branch; drop agent noise; group agents' tasks under parents; batch your tasks that go together |
| `start_batch` | write | Claim an approved batch so no other agent takes it |
| `check_in` | write | Record where the session on a batch works (repo, branch, worktree, session ids), so other agents can reach it |
| `complete_tasks` | write | Finish tasks with a summary and where the work went: In review until merged, or done |
| `release_tasks` | write | Hand tasks back with a reason and a new route |
| `ask` | write | Ask you a question, a choice, a review or an approval |
| `delete_tasks` | write | Delete up to 20 tasks filed by mistake; each needs its current title |
| `undo_changes` | write | Undo a change set this connection made in the last 7 days |
| `upload_images` | write | Get one upload link per image, to attach screenshots to a task, a completion or an ask |
| `cleanup_board` | read | One project's board for a cleanup: open tasks (yours and agents'), recent closes, batches, asks, and what changed |
| `cleanup_tasks` | write | Record a cleanup as one change set: close shipped tasks, drop or merge agents' noise, group, clean batches, ask you about yours |

Tools that change or delete existing tasks are marked destructive, so clients that ask for approval ask before
running them. Every write is recorded in Tangence with the agent that made it.

## The loop: route, batch, review

**Route.** In your repo, run `/tangence:triage` (or ask: "Route my new Tangence tasks against this repo"). The agent:

1. finds the project from a `Tangence project: <id>` line in `CLAUDE.md` or `AGENTS.md`, or from the repo's GitHub
   remote when the project has that repo connected, or asks you and offers to add that line;
2. reads each task triage hasn't assessed yet, whoever filed it and whatever its route, and the code it touches;
3. routes it with a short note: `delegate` (an agent can start), `schedule` with a plan hold (an agent writes a
   plan for you to approve) or a decision hold (you choose first), `do` (only you can) or `idea`. A route an agent
   filed a task with is a suggestion it confirms or changes; a route you set stays. It also sets a priority,
   labels, hard blockers, the parent task and, for work on an in-flight branch, that branch. Noise an agent filed
   is dropped; a task you wrote that looks done already gets a decision hold and a question to you;
4. puts agents' tasks under a parent that fits, or under a new one named as you'd say it when 2 or more share an
   outcome, and batches your ready delegated tasks that go together (2 to 5: the same parent, branch or files, or a
   blocker chain); a lone ready task needs no batch;
5. reports back. It never edits code while routing.

**Batches.** Triage batches your tasks that go together; Tangence queues each other ready task on its own. Agents'
tasks go one at a time or with their parent: Send on a parent sends it and its open sub-tasks as one run, and
approving a plan sends its parent with the planned steps. Ideas, work that needs a plan, decisions and open questions
stay out of a send unless you add them: the agent then plans, builds or asks you as each one needs. By default, what
triage made ready goes to agents without a tap. The project setting can keep agents' tasks, even ones you asked an
agent to file, for your approval, or hold everything until you send it.

**Work.** Run `/tangence:work` (or ask: "Work the next Tangence batch"). The agent takes the next approved batch for
this repo, claims it so a parallel agent can't take it too, does each task following your repo's own rules for tests
and commits, ticks its checklist, and reports each one: In review with the commits (done once the PR is merged), or
released, with the reason. When it needs a decision, it asks you through Tangence; a blocking question holds the
batch until you answer, and the next run picks it up where it stopped.

**Filing.** Agents finish what an agent can finish in the same session, themselves or with a subagent, and put
the rest in their report. They file a task only when no agent in the session can do it: it waits on a date or
another task, needs your account, money, signature or physical device, needs its own plan, or lives where the
session can't reach. Each filing carries its reason, sits under the task it came from, and is checked against
similar open tasks first; a session files at most 3 a day. Subagents don't file at all, plan steps aside: in Claude
Code the plugin's hook refuses their `create_tasks` calls (a POSIX `sh` script; on Windows it needs Git Bash), and
they report leftovers to the agent that started them. Cursor gets the skills without the hook. `/tangence:file`
holds those rules.

When the project has this repo connected on GitHub, the batch comes with its own branch (`tangence/<name>-<id>`).
With the project's default work style, one branch per batch, the agent creates that branch from the remote's
default branch (in a separate worktree if your checkout has uncommitted changes), pushes it when the batch is
done and opens a PR with `gh`. Tangence then follows the PR to merged. Merging stays yours. With the other style,
current branch, the agent works where you are and pushes nothing. Your repo's own branch rules always come first.

Without the plugin, the same prompts work in any connected client; the skills just make the steps explicit.

## Run the loop on a schedule

`/tangence:tick` is one pass for the checkout it runs in: it triages new tasks, resumes a batch whose questions you
answered, and starts at most one approved batch for that repo. When nothing waits it makes one call and stops, so an
hourly schedule costs little. Run it in each checkout you want worked; it never takes a batch for a repo that isn't
there. Unattended runs need the Tangence tools and the repo's test commands allowed without a prompt.

**T3 Code:** in a thread of the repo's project, ask the agent to schedule the tick, for example "Run
/tangence:tick every hour". T3 Code saves a scheduled task with that prompt on an interval (one minute at the
least) or at fixed times on chosen weekdays, and runs it with no turn active: each run posts in that thread or
opens a new one.

**Claude Code:** in the Desktop app, open the Code tab, then Scheduled → New task. Give it the instructions
`/tangence:tick`, turn on "Only on this computer" under Advanced settings, pick the repo's folder (Worktree keeps
runs apart from your own changes), choose Hourly and a permission mode. Each run is a fresh session; runs happen
while the app is open and the computer awake (Claude Desktop 1.1.5368 or later). In an open terminal session,
`/loop 1h /tangence:tick` does the same until the session ends; recurring loops expire after 30 days.

**Codex:** in the Codex app, ask in a chat of the repo's project to create a scheduled task that runs every hour,
naming the skill with `$` (for example "Run $tick"), and choose to run it on a new worktree or the local project.
Runs need the app open and the project on disk; their results land in the Scheduled view. Runs use your sandbox
settings, so the tick needs write access to the workspace and to the Tangence tools.

## Send work to your computer: the `tangence` CLI

With the connector running on your computer, you can send a batch or a triage from the Tangence app or your phone,
and it starts your agent there: a T3 Code thread (a batch gets its own worktree), or a headless Claude Code or Codex
session. You pick the agent, the model, the reasoning level, plan mode, subagents and how much it may do without
asking; the run's progress and a way back into the session show up in Tangence.

```sh
npm i -g tangence
tangence pair             # pairs this computer with your account
tangence repo add         # in each checkout agents may work in
tangence doctor           # check the setup
tangence service install  # keep it running (Linux systemd, macOS launchd); or `tangence connect` in a terminal
```

- **Pairing** shows a code in the terminal; you approve it signed in to Tangence. `tangence unpair`, or removing the
  machine in the app, ends it.
- **Only the checkouts you add**, and only your own sends: a machine is personal, even in a shared workspace.
- **A cap on autonomy:** `full` (any command, any file, no prompt) on a new pairing; a machine paired before 2.10
  keeps its level. Change it with `tangence config set max-autonomy <ask|edits|auto|full>`. The connector tells
  Tangence the cap.
- **Each agent needs the Tangence MCP** set up and logged in to the same account (see "Connect your agent"). For
  T3 Code, also run `tangence t3 login` once.
- **Plan mode:** the agent plans read-only and sends you the plan in Tangence; approving it starts the work in the
  same session. A T3 Code thread gets your answer as a new message; you can also approve the plan in the thread, except
  with Antigravity, where T3 Code has no plan to approve.

A session Tangence starts follows the `work` skill's [`sent.md`](plugins/tangence/skills/work/sent.md): you may
not be there, so it sends you its questions through Tangence, works only the batch it was sent and stops on a conflict.
A T3 Code session is a thread you can open and reply in; Claude Code and Codex take no reply while they run. Everything
the CLI stores, and how to remove it: [`cli/README.md`](cli/README.md).

## Privacy

- The skills send repo-relative file paths, never file contents. Asks carry the question the agent wrote and the
  links it chose (an artifact, a PR, a preview).
- When `/tangence:work` claims a batch it checks in: the repo, branch and worktree (home folder as `~`), and the
  session ids of T3, Claude Code or Codex, so you and your other agents can see which session is on a task. No
  other environment value is sent.
- The `tangence` CLI sends Tangence each checkout's `owner/name`, its `Tangence project:` ids and its default
  branch, and each run's progress and links. Never a local path, your hostname, a prompt or a transcript; the
  prompt it gives an agent holds ids, settings and your note, never task text. A session is named after its batch (one
  task's batch has the task's title) or project, in T3 Code and Claude Code on that computer.
- In plan mode it sends the agent's plan, for you to review. For Antigravity in T3 Code that can be the text of the plan
  file the agent wrote, with local paths taken out.
- From 2.12.0 it also sends the branches of each checkout you added: their names, the branch each was cut from, dates
  (created, last commit, merged), how many commits each is ahead, and whether it is checked out, pushed or merged.
  Never a commit message, a SHA, an author, code or a local path. Tangence shows them only to you, those you haven't
  pushed included, and deletes them when you remove the checkout or unpair the machine, or 60 days after the last
  report.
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
| The tick or `/tangence:work` finds no batch | A task an agent filed waits for your approval in Tangence when the project says so, and only a batch for a repo in this checkout is taken. `list_projects` shows what is pending |
| A subagent's `create_tasks` is refused by a hook | Expected: subagents don't file tasks, plan steps aside. They list leftovers in their report, and the agent that started them decides |
| Claude Code on Windows shows a hook error on `create_tasks` | The plugin's hook is a `sh` script and needs Git Bash ([Git for Windows](https://git-scm.com/downloads/win)). Without it the call goes on, and the server's rules still apply |
| The agent works in the wrong project | Add `Tangence project: <id>` to the repo's `CLAUDE.md` or `AGENTS.md` (`list_projects` shows the ids) |

Docs: [tangence.app/mcp](https://tangence.app/mcp) · Support: [support@tangence.app](mailto:support@tangence.app) ·
Security: [SECURITY.md](SECURITY.md) · License: [MIT](LICENSE)
