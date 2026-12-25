# Tasks the owner chose to include

Part of the `work` skill. A batch's `included: [{task_id, reason}]` lists the tasks the owner ticked although the send
would have left them out. They are in the batch's `tasks`, and they are yours: don't release one for its `reason`. When
`start_batch` returns no `included`, or an empty one, skip this file. It works the same in a parent's batch, an
orchestrator batch and a batch of one task.

| `reason` | What it is | What you do |
|---|---|---|
| `needs_plan` | Work that needs a plan first | Plan it, then build it (below). Don't stop for an approval |
| `route_idea` | An idea the owner now wants | Build it as a request. When it is vague, plan it first, as `needs_plan` |
| `route_schedule` | It waited on a decision, a date or nothing named | Look for its question (below). None: just do it. A date alone is no question: the owner sent it now |
| `blocking_ask` | An open question to the owner holds it | Get the answer (below), then do it |

A task has one `reason` but can need more: look for an open ask on every included task, and plan any that needs it.

## Plan and build

- **One subagent per task** when your prompt allows subagents: it writes the task's plan, then builds it. It may use
  subagents of its own where the client allows it. Without subagents, or when the batch is this one task, do both
  yourself.
- **Where the plan goes:** in a parent's batch, the task's own section of the parent's plan file (add the heading
  before you start the subagent, which fills in that section only). In any other batch, a plan file on the task's
  branch, linked on the task as `parent-batch.md` step 2 links one.
- The steps stay in the plan file: file no sub-tasks for them, and send no `plan` ask. Subagents still file no tasks. A
  question the plan turns up comes back to you, and you ask it as below.

## Questions

1. **Collect them all first,** after the claim and any checkout check, before any edit. For each `route_schedule` and
   `blocking_ask` task, read its doc, `route_note`, `asks` and linked documents. Drop what the code, the task or an
   answered ask already settles.
2. **Send each as an `ask`** with `blocking: true`, the `batch_id` and the `task_id`: the options, the one you
   recommend, and no `fallback_option`. One ask holds all of a task's questions. A batch can have 3 blocking asks open:
   with more tasks than that, the third takes all the rest, with no `task_id` and each task's link by its question.
3. **An ask that was already open** doesn't hold your claim, and its answer isn't in `batch.answers`. Send its question
   again as yours, with its options and links, on the same task. Once that one is created, withdraw the old one, so the
   owner sees it once. You can't withdraw an approval, a review or an ask to somebody else: don't send those again,
   name them when you end your turn.
4. **In T3 Code** (`T3CODE_THREAD_ID` is set) the owner can reply here: also list every question in one message, numbered,
   with the option you recommend. In Claude Code and Codex the asks are the only way.
5. **Do everything that doesn't depend on the answers,** and report it. Keep the tasks that wait, and those blocked by
   them: don't release them. Then end your turn with the questions still open.

**When the owner replies in T3 Code,** for each question they settled:

1. Call `start_batch` again: closing an ask takes a live claim.
2. Close the ask: `ask` with `project_id` and `withdraw: ["<ask id>"]`. While you hold the claim, you may also withdraw
   another session's question or choice to this owner on a task of the batch, only with subject `other`. An approval,
   a review or an ask to somebody else comes back `not_yours`: it stays open in Tangence. `skipped` with `closed` and
   `status: answered` means they answered in Tangence too: read that with `list_asks`. Withdraw an ask that holds
   several tasks' questions once all are settled.
3. Do the task. Its `complete_tasks` summary starts with the decision: `Decided by the owner: …`.

Questions they didn't settle stay open: end with those again. An answer given in Tangence comes back as for any batch
(step 2, "Resume first").

## When one goes back

Release an included task only for what would stop any task: a checkout you may not touch, a system out of reach, a step
only a person can take. Give it the route it came from, not `delegate`, which could start it with nobody asking:
`schedule` with `hold: "plan"` for `needs_plan`, `idea` for `route_idea`, `schedule` with `hold: "decision"` for a
question still open.

## Plan mode

The plan covers the included tasks too: a section for each one that needs a plan, and every question with the option you
recommend. Send no asks while you plan. If the batch you read has no `included`, its rationale may name these tasks.
Once the plan is approved, take the owner's answers from it; a question they left alone takes your recommended option.
Withdraw the asks it settled after `start_batch`, and go on.
