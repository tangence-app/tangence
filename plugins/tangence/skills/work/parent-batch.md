# A parent sent as one run

Part of the `work` skill. A batch with `sent_as: {parent_id}` is a parent sent with its open sub-tasks: "Sends this
task and its N open sub-tasks as one run". The parent leads the batch's `parents` and frames the work; the batch's
`tasks` (its open leaf sub-tasks) are yours to do. `not_included` lists the open sub-tasks left out, each with a
`reason` (`needs_plan`, `route_do`, `waiting`…): the app's "Left out for now". Leave them alone. `included` lists the
ones the owner chose to add: they are in `tasks`, yours to do as [`included.md`](included.md) says.

1. **Claim and check in** as for any batch (steps 3 and 1b).
2. **Write a plan file** in the repo, where its rules say (else `docs/<topic>-plan.md`): a few lines per step, the
   order, and the sub-task each step closes. Commit it and link it on the parent: `update_tasks` with
   `changes: {links: [{kind: "plan", repo: "<owner/name>", path: "<path>"}]}`. A plan already linked on the parent
   (an approved plan) is the plan: save it as a file if it isn't one, and follow it. Collect the `included` tasks'
   questions before you write it.
3. **Implement it step by step.** When your prompt allows subagents, give each one a step or a group of steps that
   go together, with the plan's section, the task ids and the repo's rules; run them one after another when they
   touch the same files. Without subagents, do the steps yourself, in order. Step 5 applies to each sub-task.
4. **Close each sub-task as it lands:** `complete_tasks` (step 6) right after its commit, not at the end. A sub-task
   you can't finish is released with the reason (step 6); one that waits on the owner's answer to an `included`
   question stays in the batch.
5. **A step you find on the way** that the parent needs: `create_tasks` with `reason: "plan"`, `parent_id` the
   parent (or the sub-task it belongs under), route `delegate`, a title and a doc ending in "Done when: …". It joins
   this batch: do it in this run, and add it to the plan file.
6. **The parent closes on its own** once its sub-tasks close. Don't call `complete_tasks` on it. Sub-tasks land In
   review, so the parent waits for the merges.

**Plan mode** ("Plan first, wait for my OK"): read the parent, its open tree and the code; change no file and don't
call `start_batch`. End with the plan as your last message: the steps, their order, what each closes. Once it is
approved, call `start_batch`, save the plan as step 2 says, then go on from step 3.

Report (step 7): the plan file, each sub-task's state, the steps you added, the questions still open, and what
`not_included` left out.
