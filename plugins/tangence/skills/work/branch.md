# Get the branch ready

Part of the `work` skill, its step 4.

Only when the batch has a `branch` and one of its `bases` is this checkout's repo (its `repo` matches a remote's
`owner/name`, step 1); otherwise skip this step and work where you are, as before. Below, `<remote>` is that remote
(usually `origin`), `<default>` the entry's `default_branch`, `<branch>` the batch's `branch`.

- **The repo's rules come first.** If `CLAUDE.md` or `AGENTS.md` sets a branch or worktree rule, follow it and
  skip the rest of this step. Note the branch you end up on; step 6 reports it.
- **`target_branch` set** (an existing feature branch the batch belongs on; then `branch` names it too): work on
  that branch whatever the `work_style`, never on a new branch off `<default>`.
  1. `git fetch <remote>`. If `<branch>` is checked out in a worktree already (`git worktree list`), work there.
  2. Else, if this checkout has uncommitted changes or is on another branch, add a worktree beside it:
     `git worktree add ../<repo>-<branch's last segment> <branch>`. Tell the user its path; work there.
  3. Else switch here: `git switch <branch>`. Both track `<remote>/<branch>` when only the remote has it.
  4. If neither this checkout nor `<remote>` has the branch (merged and deleted, say), change nothing: release
     the tasks with route `delegate` and the reason.
  A PR may already be open for that branch: step 6 pushes to it and opens no second one.
- **`work_style: current_branch`:** work on the branch you are on, as before. Note its name.
- **`work_style: branch_per_batch`:**
  1. `git fetch <remote>`. If the entry's `sha` differs from `<remote>/<default>`, base on `<remote>/<default>`
     anyway (Tangence's copy may be minutes old) and say so. Never base the branch on a local branch.
  2. If `<branch>` is checked out in a worktree already (`git worktree list`), work there.
  3. Else, if this checkout has uncommitted changes (`git status --porcelain`) or is on another `tangence/…`
     branch, add a worktree beside it, named after the repo and the branch's last 4 characters:
     `git worktree add ../<repo>-<id4> <branch>` if the branch exists (locally or on `<remote>`), else
     `git worktree add ../<repo>-<id4> -b <branch> <remote>/<default>`. Tell the user its path; work there.
  4. Else switch here: `git switch <branch>` if it exists (a resumed batch), else
     `git switch -c <branch> <remote>/<default>`.

**Check in again** whenever you move to another branch or worktree, here or later: run the step 3b command
where you now work, then `check_in` with `project_id`, `branch` and `worktree` (a field left out keeps its value).
