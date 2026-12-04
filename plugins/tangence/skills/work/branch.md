# Get the branch ready

Part of the `work` skill, its step 4.

Only when the batch has a `branch` and one of its `bases` is this checkout's repo (its `repo` matches a remote's
`owner/name`, step 1); otherwise skip this step and work where you are, as before. Below, `<remote>` is that remote
(usually `origin`), `<default>` the entry's `default_branch`, `<branch>` the batch's `branch`.

- **The repo's rules come first.** If `CLAUDE.md` or `AGENTS.md` sets a branch or worktree rule, follow it and
  skip the rest of this step. Note the branch you end up on; step 6 reports it.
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
