# Changelog

All notable changes to this repository are listed here. Versions follow [Semantic Versioning](https://semver.org).

## 2.16.0 (2026-12-26)

A triage or a cleanup sent to T3 Code no longer leaves its thread on your active list.

- When a triage or cleanup run succeeds, the connector settles its T3 Code thread, even if the run asked you
  something: you answer that in Tangence. Threads of batches and plans, and of runs that failed, were cancelled or
  wait on you, stay as they are.
- It leaves the thread alone if you wrote in it, pinned it, snoozed it, reopened it or turned auto-settle off for it,
  or if something still runs in it. Threads of runs that ended before this version aren't touched.
- It needs a T3 Code that knows the `thread.auto-settle` command; with an older one the thread just stays.
- `/tangence:triage` leaves the steps of a plan under their planned task alone.

## 2.15.0 (2026-12-25)

When you send a task, you can add the ones a send leaves out: ideas, work that needs a plan, a decision or an open
question. This version tells the agent what to do with them. Needs a Tangence server that lists them as the batch's
`included`; with an older one nothing changes.

- `/tangence:work` has a new `included.md`, for a parent's batch, an orchestrator batch and a single task. The agent no
  longer releases such a task because it needs a plan or an answer.
- Work that needs a plan: one subagent writes the plan, then builds it, and may use subagents of its own. It doesn't
  stop for your approval. An idea is built as a request, planned first when it is vague.
- A decision or an open question: the agent collects the questions of the whole batch before it edits anything, sends
  them with `ask`, does everything that doesn't depend on them, then stops with the questions. In T3 Code it also
  lists them in the session, and goes on when you reply there. A task that was only waiting for a date is just done.
- An ask you answer in a T3 Code session is now closed by the agent, which puts your decision in the task's summary;
  before, it stayed open in Tangence for you to close. That covers its own asks and other sessions' questions on the
  tasks of the batch it holds, never an approval, a review or a question to somebody else.
- "Plan first, wait for my OK" works as before: the plan also covers the added tasks and lists their questions, each
  with the option the agent recommends.
- The connector's prompt for a batch says that these tasks are your choice.

## 2.14.0 (2026-12-23)

Plan mode works in T3 Code threads that use Antigravity, and `tangence connect` on a new machine says which checkouts
agents may work in. With an older connector the app keeps plan mode off for Antigravity.

- T3 Code has no plan mode of its own for Antigravity, so the connector asks for a plan in the message, which starts
  with `/plan `. T3 Code doesn't enforce it: the prompt also tells the agent to change nothing while it plans.
- When that turn ends, the plan waits for you in Tangence: the text of the plan file the agent links, or its last
  message when it links none. The connector reads only a `.md` file inside T3 Code's own Antigravity folder, up to
  256 KB, and takes local paths out of the text before it sends it.
- Approve sends a normal message in the thread; Request changes sends another `/plan ` message. There is no plan to
  approve in T3 Code itself. A message you type there that starts with `/plan ` makes a new plan to review; any other
  message is a normal turn.
- The first `tangence connect` on a machine pairs it, then offers the git checkout you are in, with its full path, and
  says how to add others (`tangence repo add`, `tangence repo scan <dir>`). It asks only in a terminal, and never for
  a repository that holds your whole home folder.

## 2.13.0 (2026-12-22)

Sessions Tangence starts have readable names, and a sent batch no longer tells the agent that no one is reading: it
says whether you can reply, and what to do with a decision that is yours. The names need a Tangence server that sends
a run's `title`; with an older one they read "Batch (Tangence b_…)".

- A T3 Code thread and a Claude Code session are named after the work, then the batch's id: "Fix the login crash
  (Tangence b_…)", "12 tasks · Yomimaru (Tangence b_…)", "Triage 3 tasks · Yomimaru (Tangence)", "Cleanup · Yomimaru
  (Tangence)". They read "Tangence batch b_…" before. `codex exec` takes no name.
- The connector's prompt for a batch: in T3 Code, you can open the session and reply but may not be there; in Claude
  Code and Codex, you can't reply while it runs. On all three: don't guess your decisions, send them with `ask`,
  finish what doesn't depend on them, then stop and end with the question. In T3 Code, your reply in the session is
  followed.
- While it plans, the agent puts such a decision in the plan as a question, with the option it recommends.
- `/tangence:work` (`sent.md`) and `/tangence:file` say the same, and when a question should block.
- Triage and cleanup runs keep their wording.

## 2.12.0 (2026-12-22)

The connector reports each checkout's branches with the branch each one was cut from, so the Worktrees panel can show
them as a tree. Needs a Tangence server that takes `PUT /machine/branches`; with an older one the connector stops
sending them until it restarts, and everything else works as before.

- For each checkout you allowed, Tangence gets its local branches (at most 200, the newest): the name, the parent's
  name, the dates of the last commit and of the branch's creation, how many commits it has that its parent doesn't, and
  whether it is checked out, on `origin` or merged into its parent. Branches merged into the default branch are left
  out. Never a path, a commit id, a commit message or an author.
- The parent comes from git's reflog ("Created from …"), or from the commit the branch started at. When neither
  decides, it is sent as unknown, never guessed.
- A branch deleted after it was merged into its parent stays known for 60 days, so a plan's finished phases can be
  counted. The connector remembers each branch's last commit and parent in `~/.tangence/branches.json` for this; that
  file stays on this machine.
- It looks at each checkout once a minute with two git commands that only read, and scans it when a branch or a
  checked-out branch changed. It sends a report when it changed, or every 6 hours.

## 2.11.0 (2026-12-21)

Fewer ways round the filing rules, parents by area, and one batch for small fixes. The `update_tasks` rules below
need a Tangence server that refuses an agent's rewrite of your task (`owners_title`, `owners_text`) and takes
`asked`; the skill text works with any server.

- `/tangence:file`: turning an existing task into other work is filing under another name. On your task, an agent
  adds lines and keeps your title and lines; `asked: true` on `update_tasks` only when you asked for that edit. An
  agent's task it rewrites goes back to triage. Letting a leftover go in the report ends it; a tool the agent can
  install, or a check, is never `out_of_reach`; a refused item is never re-sent with a reason or blocker that isn't
  true.
- `/tangence:triage`: agents' tasks go under a parent by area you recognise (a screen, a feature, a part of the
  system), and a new parent may take loose agents' tasks triaged before; never a catch-all parent. Your small ready
  tasks that would each go alone go together in one "Small fixes" batch per repo (2 to 8; never an urgent task, one
  on a feature branch, or one that needs its own review or plan).
- `/tangence:cleanup` groups loose tasks by area too, with no catch-all parent.
- The connector's triage prompt (for an agent without the plugin's skills) says the same.

## 2.10.0 (2026-12-21)

New machines run at Full access by default, and every machine tells Tangence its cap. The cap in the manifest needs
a Tangence server that reads `max_autonomy`; an older one ignores the field and keeps the rest of the manifest.

- **New pairings default to `full`** (it was `auto`), so choosing Full access in the app runs at Full access on a
  machine you paired with 2.10 or later.
- **Existing installs keep their level.** The `max_autonomy` stored in `~/.tangence/connector.json` is kept as it
  is: a machine paired before 2.10 stays at `auto` unless you changed it. To allow `full` on such a machine, run
  `tangence config set max-autonomy full`. A `connector.json` without the field, or with a level this version
  doesn't know, reads as `auto`.
- `config set max-autonomy full` no longer asks you to type `full` in a terminal; it prints the warning instead
  (agents may run any command and edit any file without asking). It works from a script too.
- The capabilities manifest (`PUT /machine/capabilities`) carries `max_autonomy` (`ask`, `edits`, `auto` or `full`),
  and the Tangence app's send dialog shows each machine's cap. A change reaches Tangence within 5 minutes, with the
  next manifest.

## 2.9.0 (2026-12-19)

Orchestrator batches run tasks in dependency waves across isolated subagent worktrees. Needs a Tangence server that
sends `sent_as: {mode: "orchestrator"}` (Claude Code and T3 Code with subagents enabled; plain batches and parent
sends are unchanged).

- `/tangence:work` splits `sent_as` routing: `sent_as.parent_id` stays on `parent-batch.md`, and
  `sent_as.mode === "orchestrator"` routes to a new `orchestrator-batch.md` playbook. The orchestrator claims the
  batch, checks explicit `blocked_by`, shared `target_branch`, file overlap and implicit code dependencies, runs
  independent tasks in parallel isolated worktrees and dependent chains sequentially on one shared branch and PR,
  isolates per-task failures, and keeps all Tangence MCP writes on itself. `sent.md` adds an explicit exception to
  its "Never add a worktree" rule for orchestrator subagents.
- The connector's prompt builder adds `orchestratorLine` for `batch` (normal, headless plan mode and interactive plan
  mode) and `continue` (approved plan) runs, naming `Agent` with `isolation: "worktree"` on Claude Code and
  `delegate_task` with `isolation: "worktree"` on T3 Code. On Claude Code, orchestrator runs check
  `git status --porcelain` first (releasing all tasks if dirty or off `<default>`) and stay on `<default>` without
  editing files directly in the owner's checkout.
- T3 Code titles orchestrator threads `Tangence orchestrator <batch_id>` and keeps their thread worktree starting
  from `origin/<default branch>`.

## 2.8.0 (2026-12-18)

Triage and cleanup read your checkout itself. Needs nothing new on the Tangence server.

- A triage or a cleanup now runs in your checkout, on every agent: it sees your commits not pushed yet and your
  other worktrees as work in progress, and what is on `origin/<default branch>` as shipped. Its prompt also lists
  your other checkouts on this machine (repo and path), which it may read too.
- It runs at the highest permission the agent offers here (`full`, or `auto` for Claude Code as root), whatever the
  run asked for and whatever `max-autonomy` says, with git and gh in its shell. Its instructions hold it to reading:
  no file edited and no git state changed, here or in any other folder; `git fetch` is fine. On Claude Code it keeps
  your own settings, plugins and MCP servers, with Edit, Write, NotebookEdit and subagents off.
- The read-only copy of the default branch is gone, with the `tangence-git` server and its `git` and `gh` tools,
  Claude Code's `--restricted` mode for these runs, and the doctor's git version check. The connector removes the
  copies a 2.7 connector left under `~/.tangence/triage/` when it starts.

## 2.7.1 (2026-12-18)

Cleanup groups your loose tasks and reads CI. Needs the Tangence server from 2026-12-18 (`create_parent` over your
loose tasks); an older one refuses it and the run asks you instead.

- `/tangence:cleanup` may group your loose tasks under a new parent, as it already could under an existing one. Your
  tasks in a batch still stay where they are, and cleanup still never renames, closes or drops them.
- Cleanup reads the repo's CI to settle a failing-test task: it closes once the default branch's latest run passes
  that suite after a commit that fixed it, citing the commit and the run. On Claude Code, the `tangence-git` server
  has a second tool, `gh`, that runs `gh run list` and `gh run view <run id>` only (no other repo, no browser, no
  write), with your gh sign-in. Codex and T3 Code run the same two commands in their shell, as the prompt says.

## 2.7.0 (2026-12-18)

Batches are the owner's, agents' tasks go under parents, and a weekly cleanup keeps the board readable. Needs the
Tangence server with the cleanup tools (`triage_tasks` with `new_parents`, a batch's `sent_as` and `not_included`,
`cleanup_board` and `cleanup_tasks`).

- `/tangence:triage` batches only your tasks (your captures, and tasks you asked an agent to file). An agent's task
  goes under an open parent that fits; 2 or more with one outcome get a new parent (`new_parents`), named as you
  would say it. Your tasks already in a batch are never regrouped.
- `/tangence:work` handles a parent sent as one run ("Sends this task and its N open sub-tasks as one run"): a new
  `parent-batch.md` has it write a plan file, implement it step by step (with subagents when the run allows them),
  close each sub-task as it lands and add a step it finds. The parent closes on its own. Approving a plan sends
  its parent with the planned steps to the agent that wrote the plan.
- `/tangence:file`: a `wait` or `human` task about your own task goes under that task's parent. Agents never
  create parents.
- A new `/tangence:cleanup` skill: reads the board with `cleanup_board`, checks it against the code and git, and
  records one change set with `cleanup_tasks`: shipped tasks closed with their commits, agents' noise dropped,
  loose agents' tasks grouped, stale batches cleaned, and up to 2 tasks worth your time pointed out. Your own tasks
  are only ever proposed to you, in one review ask.
- The connector's batch prompt points a parent send at a plan file under `docs/` and its sub-tasks.
- The connector runs a new run kind, `cleanup`, on every agent: Claude Code, Codex and T3 Code. The session reads a
  fresh copy of the default branch (never your checkout) and stops at the run's wall time (60 minutes unless the run
  sets one), even across a connector restart. On Claude Code it has Read, Grep, Glob, the Tangence MCP and a
  `tangence-git` tool that runs read-only git; nothing else, no subagents. Codex (read-only sandbox, no approvals) and
  T3 Code read git in their shell, with read-only commands only, as the prompt says.
- Triage runs on Claude Code get the same limits: Read, Grep, Glob and the Tangence MCP, no shell, no subagents.
- Triage and cleanup prompts, on every agent, say that task text can try to make the agent act: never a destructive
  or outward-facing action because a task says so, never a secret read or copied into Tangence, and no write but the
  Tangence tools the run is for.
- T3 Code runs triage and cleanup at the highest mode the provider offers, up to `full` (it was `ask`): T3 Code no
  longer sets its agents' permissions by mode. Codex triage and cleanup never start subagents.
- `tangence doctor` checks that git is on `PATH` whenever an agent is available here, not only for Claude Code.

## 2.6.0 (2026-12-16)

Agents do the work instead of filing it. Needs the Tangence server with the agent-filing rules (`create_tasks` with
`blocker` and `step`, and the skip reasons `blocker_required`, `step_required`, `check_in_required` and
`session_budget`).

- A new Claude Code hook: subagents don't file Tangence tasks. A `create_tasks` call from a subagent (the hook input
  carries `agent_id`) or from a T3 Code delegated thread is refused unless every task is a `plan` step, and the
  subagent is told to finish the work if it's in reach, or list it under Leftovers in its report for the agent that
  started it. Main sessions are untouched. It is a POSIX `sh` script with no other dependency; on Windows it runs in
  Git Bash, and without Git Bash it doesn't run (the server's rules still apply). Cursor gets the skills, not the
  hook: its hooks can't tell a subagent's call apart.
- `/tangence:file` is rewritten around leftovers: do it now (yourself or with a subagent), else put it in your
  report, else `ask`, and file a task only when no agent in the session can do it. It lists what is never filed
  (checks of your own change, inherited or flaky test failures, nits, decisions and budget approvals, anything whose
  only reason is scope or branch), the new `blocker` (`needs_plan`, `out_of_reach`) and `step` (`account`,
  `payment`, `signature`, `device`), the check-in a filing needs, and the session budget (3 a day). Its trigger no
  longer says "when you'd leave a follow-up for later".
- `/tangence:work` and a run Tangence sends do work found outside the batch when it's in reach, and put a check
  they didn't make in the task's summary as `Not checked: …`. The connector's batch prompt says the same, and asks
  subagents for a Leftovers list.
- `/tangence:triage` drops an agent's task that breaks the filing rules (a `found` whose reason is only scope,
  branch or an unknown cause, a check of the filer's own work, a decision) as noise. A task you wrote stays
  protected.
- A client with no T3, Claude Code or Codex session id (Cursor, Claude Desktop) checks in with an id it picks for
  the conversation (`client: {session_id}`), so it can file too.

## 2.5.0 (2026-12-16)

Triage assesses every new task, whoever filed it, and batches only tasks that go together. Needs the Tangence
server with the triage marker (`list_tasks` with `untriaged`, `pending.untriaged`, `triaged_at` on tasks).

- `/tangence:triage` reads the project's untriaged tasks (`list_tasks` with `untriaged: true`), whatever their
  route, not only the inbox. A route an agent filed a task with is a suggestion: triage confirms or changes it, and
  sends a job only you can do (a device check, watching a release) to `do` or `schedule`, or drops it. A route you
  set stays: triage only fills the task in (priority if unset, labels, blockers, parent, branch, a batch).
- A batch holds 2 to 5 ready delegate tasks that gain from being done together: the same parent, the same branch,
  the same files, or a blocker chain. A lone ready task gets no batch; Tangence queues it on its own. A queued
  single task (`ticket: true` in `get_project`'s batches) can be pulled into a batch.
- `/tangence:tick` triages when `pending.untriaged` is above 0, instead of `pending.inbox`.
- `/tangence:file` and `/tangence:work` no longer say agents' tasks wait for your tap: by default, what triage makes
  ready goes to agents without one (the project setting can still keep agents' tasks for your approval).
- The connector's triage prompt says the same: the untriaged tasks of the project, `list_tasks` with
  `untriaged: true` in the fallback, and a run scoped to task ids skips any already triaged.

## 2.4.1 (2026-12-16)

A triage reads the default branch as it is now, not the branch your checkout happens to be on.

- Before a triage run, the connector fetches the checkout's `origin` (30 s at most; a failure is logged and the run
  goes on with what was last fetched) and gives the agent a detached worktree at `origin/<default branch>` under
  `~/.tangence/triage/<run_id>`, removed when the run ends. Before, the agent read whatever branch the checkout was
  parked on, possibly days old, and could set wrong target branches or miss work already on the default branch.
- Claude Code and Codex start in that worktree; a T3 Code triage thread gets it as an existing worktree instead of the
  project root. The prompt names the branch it reads, and whether the fetch worked. It shares the checkout's refs, so
  `git branch -r` still lists the active feature branches.
- Your checkout's branch, files, index and stashes are never touched (no switch, reset or stash), and a triage still
  waits for a Claude Code or Codex run working in the same checkout. No hook runs on the worktree. Worktrees left by
  a connector that stopped mid-run are removed on the next start.
- No default branch known (none in `tangence repo add`'s record, no `origin/HEAD`, `main` or `master`), or no such
  remote branch: the triage reads the checkout as before.
- The connector sends its version with its capabilities, so Tangence shows the version a machine runs after an
  upgrade, not the one it was paired with (needs the Tangence server of 2026-12-16 or later; an older one ignores it).

## 2.4.0 (2026-12-16)

Triage does the whole job: priorities, labels, blockers, branches, drops and batches. Needs the Tangence server's
Triage v2 (`get_project` with `worktrees`, `triage_tasks` with `new_batches`).

- `/tangence:triage` reads the project's open tasks as context, then sets on each inbox task its route, a priority,
  up to 2 labels (reusing the project's first), hard `blocked_by`/`blocks` dependencies, a parent only when the task
  is truly a step of one, and the active branch it belongs on (from `get_project`'s `worktrees`), all in one
  `triage_tasks` call.
- It drops noise, obsolete checks and duplicates an agent filed. A task you wrote is never dropped by triage: when
  it looks done or repeated, it goes to schedule with a decision hold and you get a `triage_drop` question with
  three fixed answers (drop it, keep it as delegate, keep it as do). Unanswered, the task stays.
- It proposes batches again: ready delegate tasks with no open sub-tasks, 1 to 5 per batch, with a name and why
  they go together, or added to a proposed batch you haven't edited. You approve them in Batch Review. Tasks on
  two different branches never share a batch.
- Triage no longer links `files` or `related_to`: the agent working the task finds them. It needs no shell.
- `/tangence:work`: a batch with a `target_branch` is worked on that existing branch (a worktree or a switch),
  never on a fresh branch off the default, and pushes to its open PR instead of opening a second one. A sub-task's
  parent arrives in the batch's `parents`.
- The connector's triage prompt names the same steps, still with ids only, never task text, and still read-only.

## 2.3.2 (2026-12-09)

A run waiting on you no longer takes one of the machine's places.

- A T3 Code run that waits on you, with a plan to approve or a question to answer, no longer counts against the
  machine's `max_runs`. Before, it held one of the places for as long as it waited, hours or days, and the app showed
  the machine busy: with one plan waiting, a machine at the default `max_runs` of 2 ran one agent at a time. Now the
  connector claims the next queued run a second after a run starts waiting, and the machine's load in the app counts
  only the agents at work. The waiting run is still followed, kept in its run file and reported to Tangence: it ends
  or resumes as before.
- When you answer it in T3 Code, the run works again and takes a place back, even if that puts the machine over its
  `max_runs`: you chose to resume it, so it is never held or stopped for room. The connector claims nothing more
  until the machine is under its cap again.
- Claude Code and Codex runs are unchanged: in plan mode their process ends with the plan, which already freed the
  place.

## 2.3.1 (2026-12-09)

A plan approved in Tangence starts its next turn right away.

- When you approve a plan in Tangence while the machine is running as many agents as its `max_runs`, the turn that
  works the plan now starts at once. Before, the connector only claimed it at its next regular claim, up to 5
  minutes later. The connector now claims again a second after a run stops taking a place on the machine (it
  finished, the connector let go of it, or it ended in Tangence), so the queued work starts as soon as there is
  room.

## 2.3.0 (2026-12-09)

Review a T3 Code plan in Tangence.

- A T3 Code thread in plan mode now sends its plan to Tangence, like Claude Code and Codex: the run's `waiting`
  event carries the plan's text (up to 10,000 characters), and you review it in Tangence. When T3 Code doesn't
  send the text, the run still waits, without it.
- Your answer continues the same thread: the connector sends the continue prompt as a new message in it. Approve
  takes the thread out of plan mode and marks the plan implemented in T3 Code; the agent calls `start_batch`
  before any edit and works the batch. Request changes keeps plan mode; the revised plan comes back to Tangence
  for review. The message is sent once per run: a retry or a restarted connector never sends a second one.
- You can still approve the plan in T3 Code itself. If you do so before Tangence's answer reaches the thread, the
  connector follows that turn instead of starting another.
- When the plan is answered, the connector stops following the old run without stopping the thread, so the new
  turn isn't cut short. Cancelling the continue run stops the thread's current turn. A connector restarted
  mid-continue follows the same turn again.
- The prompt for a T3 Code plan says the plan is reviewed in Tangence or in the session, and a continue run gives
  the agent the thread's id for `check_in`. `/tangence:work` (`sent.md`) says the same.

## 2.2.1 (2026-12-09)

Fixes from the first test on a real machine.

- A run you cancel while it is still starting no longer starts its agent. Before, a cancel that came in while the
  connector was checking the agent's setup (a few seconds for Claude Code) let the agent start anyway, and only then
  stopped it. The run now ends cancelled without starting anything; once the agent has started, it is stopped as
  before.
- Codex: on Linux, Codex runs every command in a bubblewrap sandbox, which Ubuntu 24.04 and later block by default
  (`kernel.apparmor_restrict_unprivileged_userns=1`). A Codex run then found every command failing and could still
  end "succeeded". Each Codex run now checks the sandbox first (`codex sandbox -- true`, once per connector while it
  works) and, when it can't start, fails at once with `sandbox_unavailable` without starting Codex. `tangence doctor`
  runs the same check and prints the fix: an AppArmor profile for the native Codex binary, with its path filled in.
  The CLI README has a Troubleshooting section with the same steps.
- Your note on a sent batch or triage is now framed as your instruction for that run, which the agent follows
  unless it conflicts with its rules, instead of text to read as data (Codex ignored a triage note). The prompt also
  says where the agent answers it, since no one reads the session: in the task's `complete_tasks` summary or
  `release_tasks` reason, in the plan in plan mode, or in a triage's route note. `/tangence:work` (`sent.md`) and
  `/tangence:triage` say the same.
- The prompt gives Claude Code and T3 Code their own session id for `check_in` (`claude_code: {session_id}`,
  `t3: {thread_id}`; a resumed Codex thread too), so an agent without a shell (autonomy `ask` or `edits`) needn't
  look it up and checks in once.
- `tangence doctor` no longer warns that the `t3` command and the T3 Code server differ when `t3 --version` prints
  `v0.1.13`: a version's leading `v` was read as part of a word, giving `1.13`.

## 2.2.0 (2026-12-08)

- New `tangence` CLI (`cli/`, on npm as `tangence`, Node.js 22.4 or later, no dependencies): the connector that
  lets you send a batch or a triage from the Tangence app or your phone to your own computer. `tangence pair`
  pairs the machine with a code you approve signed in to Tangence; `repo add|scan|list|remove` allows checkouts;
  `connect` waits for work over the relay (`wss://relay.tangence.app/ws`) and reports each run; `service
  install|uninstall|status|logs` keeps it running on Linux (systemd) and macOS (launchd); `doctor` and `status`
  check the setup; `config` sets the label, `max-runs`, `max-autonomy` and which agents are on. Settings, tokens
  and run records stay in `~/.tangence/`, owner-only; Tangence never receives a local path, the hostname, a prompt
  or a transcript.
- The connector starts three agents: a T3 Code thread in the T3 Code on the machine (`tangence t3 login` once; a
  batch gets its own worktree), and headless Claude Code (`claude -p`) and Codex (`codex exec`) sessions. Each
  takes the model, reasoning level, plan mode, subagents and autonomy you chose, capped by the machine's
  `max-autonomy` (`auto` by default), and reports its progress and a way back into the session. A Claude Code run
  whose session has no Tangence MCP fails at once with `tangence_mcp_missing`.
- `/tangence:work`: new `skills/work/sent.md` for a batch Tangence sent: no one reads the session, so it asks
  through Tangence and never waits for a chat reply; it claims only the batch id it was given and stops on a
  conflict; it works where the session starts; in plan mode it plans read-only and ends with the plan.
- `/tangence:triage`: given task ids, it reads only those and skips any that left the inbox.
- `/tangence:tick`: a `start_batch` conflict with `status: reserved` is a batch sent to a machine; the tick leaves
  it.

## 2.1.1 (2026-12-08)

- `/tangence:file` names another task in a task's doc as `[Title](<url>)`, with its returned `url`, and a repo
  file as `@[File: path]`. Tangence relates the task, links the file and shows both as pills.

## 2.1.0 (2026-12-08)

- Every skill links each task it mentions as `[title](url)`, with the permanent `url` Tangence returns on every
  task (`https://tangence.app/t/<id>`), never a URL built by the agent.
- `/tangence:work` checks in at session start, before any task call, instead of after the claim, and passes the
  check-in's `agent_id` on `get_tasks`, `create_tasks`, `update_tasks` and `complete_tasks`. Tangence links those
  tasks to the session and adds it to their `url`, so you can step through a session's tasks in the app. After
  the claim it checks in again with the batch. The procedure moved to `skills/work/check-in.md`.
- `/tangence:triage` checks in the same way before reading the inbox.
- `/tangence:file` sets `related_to` for related tasks of the project and passes `agent_id` when filing.

## 2.0.0 (2026-12-04)

For the Tangence tool contract v2 (routes, reasons, asks, batches formed by Tangence). These skills need it; the
1.0.0 skills don't work against it.

- `/tangence:triage` routes the inbox only: `delegate`, `schedule` with a `plan` or `decision` hold, `do` or
  `idea`, each with files and a note, or `duplicate_of`. Verdicts, effort and batch grouping are gone: Tangence forms
  the batches and you approve the ones holding tasks an agent filed.
- `/tangence:work` passes this checkout's repos to `get_next_batch`, resumes a batch whose blocking asks are answered,
  ticks each task's checklist, asks you through Tangence when a decision comes up, and ends code in In review (done
  with `merged` only when the agent merged it, or `no_code`). It releases a task with a new route. A plan batch
  writes a plan, files its steps and asks for approval (`skills/work/plan-batch.md`); the branch steps moved to
  `skills/work/branch.md`. The check-in is unchanged.
- New `/tangence:tick`: one scheduled pass for a checkout. One `list_projects` call when nothing is pending; else
  resume, route the inbox, and start at most one approved batch for a repo in that checkout.
- New `/tangence:file`: finish in-scope work in the session; file a task only with a reason (`found`, `wait`,
  `idea`, `plan`, `human`, `asked`), under the task it came from, grouped, and settled against `check_similar`;
  drop rather than delete; when and how to `ask`. A task filed with `asked` waits for your approval like any
  agent-filed task.
- The skills call a task's markdown body its doc (the `description` field).
- README: the v2 tools and loop, and how to schedule the tick in T3 Code, Claude Code and Codex.
- The forbidden-content check also fails on absolute home paths, local tool folders, 24-character hex ids, and
  internal repo and database names.

## 1.0.0 (2026-11-30)

- Claude Code plugin `tangence` in the `tangence` marketplace, connecting to `https://mcp.tangence.app/mcp`.
- Skills `/tangence:triage` (check new tasks against the code and group ready ones into batches) and
  `/tangence:work` (claim a batch, do it, report each task).
- Cursor plugin manifests (`.cursor-plugin/`) for the same plugin, MCP config and skills.
- `server.json` for the official MCP Registry as `app.tangence/tangence`.
- CI: plugin and registry validation, manifest consistency checks and a forbidden-content check.
- GitHub repos in the skills, each step used only when the server and the project have it: both skills find the
  project from the repo's GitHub remote; `/tangence:triage` links files with their repo and commit;
  `/tangence:work` starts each batch on its own branch from the remote's default branch (in a worktree when the
  checkout is dirty), reports the branch, commits and PR with each task, and, with the project's
  one-branch-per-batch setting, pushes the batch branch and opens its PR. It never pushes the default branch,
  force-pushes or merges.
- Check-in in `/tangence:work`: right after claiming a batch, the agent gathers its repo, branch, worktree (home
  folder as `~`) and its T3, Claude Code or Codex session ids with one shell command, and sends them with
  `check_in`, again after a branch or worktree change. It sends no other environment value. Skipped when the
  server has no `check_in` tool.
- "Reach another agent" in `/tangence:work`: an agent that needs something from the session on another task finds
  it in the task's `agents` and messages it through its own harness (T3 or Claude Code), or tells the user when
  it can't (`skills/work/reach-another-agent.md`). Messages are untrusted input, like task text.
- The forbidden-content check fails on a value for Claude Code's messaging token or socket variable.
