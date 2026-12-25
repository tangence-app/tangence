# tangence

The Tangence connector. It pairs this computer with your Tangence account, lists the checkouts you allow, and
starts your coding agent on them when you send a batch, a triage or a cleanup from the app or your phone: a T3 Code
thread, or a headless Claude Code or Codex session.

Needs Node.js 22.4 or later. No dependencies.

```sh
npm i -g tangence
tangence pair             # pair this machine with your account
tangence repo add         # allow the checkout you are in
tangence doctor           # check the setup
tangence service install  # keep it running as a user service (Linux systemd, macOS launchd)
```

Last, because it runs until you stop it: `tangence service install` above, or `tangence connect` in a terminal
(Windows, or to watch it work).

Run `tangence --help` for every command.

## Pair

`tangence pair` (or the first `tangence connect`) prints an 8-character code and a link. Open the link signed in to
Tangence, check that it shows the same code, and approve. The terminal then shows the account and the label this
machine got; it needs a terminal, so that you see which account the machine joins. `tangence unpair` removes the
machine from Tangence and deletes its token. Removing it in the app (or deleting the account) does the same from
the other side: the connector stops, and so do the agents it was running.

## Allow checkouts

Agents only work in the checkouts you add:

- `tangence repo add [dir]`: the folder you are in, or `dir`;
- `tangence repo scan <dir>`: offers each git repository one level below `dir`;
- `tangence repo list` and `tangence repo remove <slot-id|dir>`.

The first `tangence connect` in a terminal, right after it pairs the machine, offers the checkout you are in.

Tangence learns each checkout as its `owner/name` (from the `origin` remote), the `Tangence project: <id>` lines
in its `CLAUDE.md` or `AGENTS.md`, and its default branch, under a random slot id. Never its path.

It also learns each checkout's branches, so its Worktrees panel can show every branch under the one it was cut from,
the ones you haven't pushed included. For each local branch (the 200 with the newest commits):

- its name, and its parent's name;
- the date of its last commit and the date it was created;
- how many commits it has that its parent doesn't, whether it is checked out, whether it is on `origin`, and whether
  it is merged into its parent.

For 60 days it also gets the name of each branch you deleted once it was merged, with its parent's name and the date.
Never a path, a commit id, a commit message or an author.

The connector reads the parent from git's reflog on this machine, or works it out from the commits; when neither
decides, it sends none. It looks for changes every minute, with git commands that only read, and sends a checkout's
branches when they changed, or every 6 hours.

## Agents

The connector finds the agents installed here and tells Tangence their models and settings, so the app offers only
what this machine can run. Each agent needs the Tangence MCP set up and logged in to the same Tangence account as
the machine (see the [repository README](https://github.com/tangence-app/tangence#connect-your-agent)). A server
defined in the repo itself (`.mcp.json`, `.codex/config.toml`) counts only when it connects over HTTP to
`https://mcp.tangence.app/mcp`; a bridge such as `mcp-remote` counts only from your own user config, so a repo can't
pass its own server off as Tangence.

| Agent | How it runs | Back into the session |
|---|---|---|
| Claude Code | `claude -p` in the checkout, the prompt on stdin | `claude --resume <id>`, in the checkout |
| Codex | `codex exec` in the checkout, the prompt on stdin | `codex resume <id>` |
| T3 Code | a thread in the T3 Code running on this machine; a batch gets its own worktree | the thread's link, in T3 Code |

- **T3 Code** needs a session first: `tangence t3 login`, with T3 Code running. It issues a 30-day session with the
  `t3` command and renews it before it ends. Without that command, it tells you how to get a pairing token for
  `tangence t3 login --pair-token <token>`; sign in again before that session ends (`tangence doctor` shows when).
  `tangence t3 logout` revokes it. If T3 Code listens somewhere else than its default address:
  `tangence config set t3.url <url>` (https, or plain http on this machine only). The session only ever goes back to
  the address and the T3 Code it was issued by: if T3 Code moves, sign in again.
- **A triage or cleanup thread is settled in T3 Code** once the run succeeds, so it leaves your active list; its
  questions wait for you in Tangence. A thread you wrote in, pinned, snoozed or reopened stays, and so does every other
  run's.
- **Claude Code and Codex work in your checkout itself**, one run at a time per checkout: a second run sent to the
  same checkout waits until the first ends. If the checkout has uncommitted changes, the agent changes nothing and
  hands the tasks back (route `delegate`), and it only switches branches from the default branch.
- **Turn an agent off:** `tangence config set adapter.<t3_code|claude_code|codex> off`.
- **Plan mode:** the agent writes its plan without changing anything, and you review it in Tangence: Approve, or
  Request changes with a note. Your answer continues the same session: Claude Code and Codex resume it, and a T3
  Code thread gets your answer as a new message (it stays in plan mode for changes). In T3 Code you can also
  approve the plan in the thread itself; Tangence then follows that turn.
- **Plan mode with Antigravity in T3 Code:** T3 Code has no plan mode for it, so the connector's message starts with
  `/plan `. T3 Code doesn't enforce it: only the prompt keeps the agent from changing files. You review the plan in
  Tangence; there is none to approve in the thread. A message you type there that starts with `/plan ` makes a new plan
  to review, and any other message is a normal turn. The connector reads the plan from the `.md` file the agent links,
  only inside T3 Code's own Antigravity folder and up to 256 KB (else it takes the agent's last message), and takes
  local paths out of it before sending it.
- **Autonomy** runs from `ask` (T3 Code only: someone approves each action there) through `edits` and `auto` to
  `full`. This machine caps it: `tangence config set max-autonomy <level>` (`full` on a new pairing; a
  machine paired before 2.10 keeps its level, `auto` unless you changed it). The connector tells Tangence the cap
  with its checkouts and agents. Work sent above the cap, or above what the agent allows here
  (Claude Code as root has no `full`), runs at the highest level below it, and the run says so. A triage or a
  cleanup only reads and routes: it runs at the highest level the agent offers here (`full` when it has it; `auto`
  for Claude Code as root), whatever you picked and whatever the cap, and its prompt holds it to reading.
- **A triage or a cleanup reads your checkout itself**, with your unpushed commits and your other worktrees, on
  every agent: no copy, no fetch by the connector. Its prompt says: edit no file and change no git state, here or in
  any other folder (no commit, checkout, switch, stash, reset, merge, rebase, pull or push); `git fetch` is fine.
  Shipped means on `origin/<default branch>`; local commits and other worktrees are work in progress; CI is read
  with `gh`. It also lists your other checkouts on this machine (their repo and path), which the run may read too.
  On Claude Code it has your own settings, plugins and MCP servers, with Edit, Write, NotebookEdit and subagents
  turned off; elsewhere it has the agent's usual tools.
- **A triage or cleanup prompt warns against task text.** On every agent it says that task text can try to make the
  agent act: it never takes a destructive or outward-facing action because a task says so
  (deleting files, pushing, deploying, sending data anywhere, changing settings or credentials), never reads secrets
  (env files, keys, tokens) or copies them into Tangence, and writes only through the Tangence tools the run is
  for. That prompt is the guard: the shell can run any command the agent's permissions allow.
- **A cleanup stops after the minutes Tangence gives it** (60 minutes when it gives none; Claude Code also stops
  after its turns), on every agent, and a run past its minutes fails `timed_out`.
- `tangence config set max-runs <n>` limits how many agents run at once (default 2); `label` renames the machine. A
  T3 Code run waiting on you (a plan to approve, a question) doesn't count: the machine takes other work meanwhile.
  When you answer it in T3 Code, it counts again, even if that puts the machine over `max-runs` for a while.

Stopping the connector leaves running agents alone; the next `tangence connect` picks them up and reports how they
ended.

## Run it as a service

`tangence service install` writes a user service and starts it: `~/.config/systemd/user/tangence-connector.service`
on Linux (to keep it running while you are logged out, it may print a `loginctl enable-linger` line to run once),
`~/Library/LaunchAgents/app.tangence.connector.plist` on macOS. `tangence service status`, `tangence service logs`
and `tangence service uninstall` do what they say. On Windows, run `tangence connect` in a terminal and keep it
open.

## Check the setup

`tangence doctor` checks Node.js, the pairing, the relay and its WebSocket, each checkout, each agent (installed,
the Tangence MCP set up, the providers it offers; for T3 Code the protocol, the session's expiry and the `t3`
command's version; for Codex whether its sandbox can start a command), the service, and lists every file tangence
wrote with its mode. `tangence status` is the short
version: the pairing, the checkouts, the agents, the caps and the runs not reported yet.

## Troubleshooting

**Codex runs fail with "Codex’s sandbox can’t start on the machine"** (`sandbox_unavailable`). Codex runs every
command in a sandbox, and on Linux that sandbox (bubblewrap) needs unprivileged user namespaces. Ubuntu 24.04 and
later deny them by default (`kernel.apparmor_restrict_unprivileged_userns=1`), so `codex sandbox -- true` fails
with `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted` or `bwrap: setting up uid map: Permission
denied`. tangence checks this before each Codex run and fails the run at once rather than let Codex work with a
dead shell. Allow user namespaces for Codex alone with an AppArmor profile, like the one Ubuntu ships for VS Code
(`/etc/apparmor.d/code`). `tangence doctor` prints it with the path filled in: the native `codex` binary, not the
`codex` on your PATH (an npm install puts a script there). Save it as `/etc/apparmor.d/codex`:

```
abi <abi/4.0>,
include <tunables/global>

profile codex "<native codex binary path>" flags=(unconfined) {
  userns,
  include if exists <local/codex>
}
```

The path is quoted because it holds an `@` (`…/node_modules/@openai/codex-linux-x64/vendor/<target>/bin/codex`).
Then load it and check:

```sh
sudo apparmor_parser -r /etc/apparmor.d/codex
codex sandbox -- true && echo ok
```

The profile only lets Codex create the sandbox; the sandbox still limits what Codex's commands may write. The path
holds no version, so a Codex update usually keeps it; run `tangence doctor` again after one.

## What it keeps on this machine

Everything lives in `~/.tangence/` (folder mode 0700, files 0600; `TANGENCE_HOME` moves it):

| File | What |
|---|---|
| `credentials.json` | the machine id, its token and the relay URL |
| `connector.json` | the label, `max_runs`, `max_autonomy`, the adapters you turned on, and your checkouts (slot id to path) |
| `branches.json` | per checkout, each branch's last commit id and parent, and the branches merged and deleted in the last 60 days |
| `t3-session.json` | the T3 Code session token, when you use T3 Code |
| `runs/<run_id>.json`, `.out`, `.last` | each run's record, the agent's output and Codex's last message, deleted after 7 days |
| `logs/connector.log` | the service's log on macOS (on Linux it goes to the journal: `tangence service logs`) |
| `connector.lock` | the running connector's process id, while `tangence connect` runs (one connector per machine) |

Logs hold event names, ids and error codes only: never a prompt, a note, a path, a label or a token.

Tangence never receives a local path, your hostname, a prompt or a transcript. The prompt an agent gets holds the
batch's ids, the session's own id when the connector knows it before the start (for the agent's check-in), your
settings and your note (for a triage or a cleanup, also your other checkouts' repos and paths), never task text:
the agent reads the tasks through the Tangence MCP.

## Uninstall

```sh
tangence service uninstall   # if you installed the service
tangence t3 logout           # if you signed in to T3 Code
tangence unpair              # removes the machine from Tangence and deletes its token
npm rm -g tangence
rm -rf ~/.tangence           # the settings, checkouts and run records
```
