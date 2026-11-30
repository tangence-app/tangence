# Changelog

All notable changes to this repository are listed here. Versions follow [Semantic Versioning](https://semver.org).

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
