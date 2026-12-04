# A plan batch

Part of the `work` skill. A batch of `kind: plan` holds one task that needs a plan before anyone builds it: its
route is `schedule` with `hold: plan`. Claim it and check in as for any batch (steps 3 and 3b), then write no feature
code:

1. Write the plan in the repo where its rules say (else `docs/<topic>-plan.md`), with one section per step and what
   "done" means for each. Commit it, then link it on the task: `update_tasks` with
   `changes: {links: [{kind: "plan", repo: "<owner/name>", path: "<path>"}]}` (or `{kind: "plan", url}`).
2. File the steps as sub-tasks: `create_tasks` with, per step, `reason: "plan"`, `parent_id` the planned task, route
   `delegate` (or `do` for a step only a person can take), a title and a doc (`description`) ending in "Done when: …".
   Steps of one plan are never each other's duplicates, so `check_similar` won't stop them.
3. `ask` with `project_id`, `kind: "approval"` (or `"review"` when the user should read the plan first),
   `subject: "plan"`, `task_id` the planned task, a one-line `title`, the plan in `links` and a short `body` with
   the steps. Leave out `options` and `fallback_option`: a plan waits for the user's own answer.
4. Stop and report: the plan's path, the steps filed, and that the ask waits on the user. Don't call
   `complete_tasks` on the planned task. Approving the plan routes it to `delegate` and lets its steps start;
   "changes" leaves it for the next plan run, with the user's text on the ask.
