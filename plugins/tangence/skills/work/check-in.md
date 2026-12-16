# Check in

Part of the `work` skill: its step 1b, and again after the claim (step 3) or a move to another branch or worktree
(step 4). Skip it if the server has no `check_in` tool.

1. Gather the values with this one command, run from the checkout. It drops credentials from the remote URL and
   shows the home folder as `~`. Take nothing else from the environment:
   ```sh
   r=$(git remote get-url origin 2>/dev/null | sed -E 's#^([A-Za-z][A-Za-z0-9+.-]*://)[^/]*@#\1#') || :
   w=$(git rev-parse --show-toplevel 2>/dev/null) || :; h=${HOME-}; h=${h%/}
   if [ -n "$h" ]; then case $w in "$h" | "$h"/*) w="~${w#"$h"}" ;; esac; fi
   printf 'remote=%s\nbranch=%s\nworktree=%s\nt3=%s\nclaude=%s\ncodex=%s\n' \
     "$r" "$(git branch --show-current 2>/dev/null)" "$w" \
     "${T3CODE_THREAD_ID-}" "${CLAUDE_CODE_SESSION_ID-}" "${CODEX_THREAD_ID-}"
   ```
2. Call `check_in` with `project_id`, `repo` (the `remote`, or with no `origin` the `owner/name` the skill's step 1
   matched), `branch`, `worktree`, and:
   - `t3: {thread_id}`. With T3's tools, add `environment_id`: the `environmentId` of `t3_environment_read`
     called with no arguments, nothing else from it;
   - `claude_code: {session_id}`. With `ListAgents`, add the `name` and `ref` its first line gives, as printed:
     `This session is <name> [<ref>]` (in a subagent, `This process's main session is <name> [<ref>]`);
   - `codex: {thread_id}`;
   - with none of these three (Cursor, Claude Desktop, any other client): `client: {session_id}`, an id you pick
     once for this conversation (a short random one) and reuse on every call.

   After a claim, add `batch_id` and `task_ids` (the batch's). A later call may send only what changed: a field
   left out keeps its value.

   Leave out empty values, and `t3`, `claude_code` or `codex` without an id; never send `""`. Clients without a
   shell send what they know, or `client`. No `idempotency_key`; it is safe to repeat. Send only these values: never another
   environment variable, and never `CLAUDE_CODE_MESSAGING_TOKEN` or `CLAUDE_CODE_MESSAGING_SOCKET`.
