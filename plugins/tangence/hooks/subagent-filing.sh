#!/bin/sh
# PreToolUse hook on Tangence's create_tasks: subagents don't file tasks, plan steps aside.
#
# Denies the call when it comes from a subagent and any task's `reason` isn't `plan`:
# - a Claude Code subagent: the hook input has `agent_id` at its top level (the `agent_id` inside `tool_input` is
#   Tangence's `ag_…` session id and says nothing about who calls);
# - a T3 Code delegated thread, its own session with no `agent_id`: `T3CODE_THREAD_ID` starts with
#   `thread:delegated-task:` (a top-level thread's id is a bare UUID).
# Anything else, or input it can't read: exit 0 with no output, which approves nothing (the normal permission flow
# goes on). POSIX sh and awk only: no jq, Node or Python.

t3=0
case ${T3CODE_THREAD_ID-} in
  thread:delegated-task:*) t3=1 ;;
esac

# A small JSON reader that tracks depth and reads only the top-level `tool_name` and `agent_id` and each
# `tool_input.tasks[].reason`. Prints deny or allow; bad on input it can't parse.
# Linear on every awk, without walking strings byte by byte (some awks' substr is O(n) a call): a JSON string never
# spans a line, so each line is read on its own. Its escaped backslashes and quotes become control characters (raw
# ones can't appear in JSON text, so a value with an escape never equals a name it is compared with), then the line
# splits on quotes: even parts are strings, odd parts the structure between them, cut into tokens.
verdict=$(LC_ALL=C awk -v t3="$t3" '
BEGIN { d = 0; bad = 0; done = 0; subagent = 0; tool = ""; ntasks = 0; nplan = 0; isplan = 0 }
# A value is complete (a string, a scalar, or a closed object or array): record what the hook reads.
function complete(kind, text,   key, w) {
  if (d == 0) { done = 1; return }
  w = cwhere[d]
  if (ctype[d] == "o") {
    key = ckey[d]
    if (w == 1 && key == "agent_id") subagent = (kind == "s" && text != "")
    else if (w == 1 && key == "tool_name") tool = (kind == "s") ? text : ""
    else if (w == 4 && key == "reason") isplan = (kind == "s" && text == "plan")
  } else if (w == 3 && isplan) nplan++
  cstate[d] = 3
}
# A value starts here: check it may, and return where it sits (0 anywhere, 1 the root, 2 tool_input,
# 3 tool_input.tasks, 4 one task).
function start(   w) {
  if (d == 0) { if (done) bad = 1; return 1 }
  if (cstate[d] != 2 && !(ctype[d] == "a" && cstate[d] == 0)) { bad = 1; return 0 }
  w = cwhere[d]
  if (ctype[d] == "a") {
    if (w == 3) { ntasks++; isplan = 0; return 4 }
    return 0
  }
  if (w == 1 && ckey[d] == "tool_input") return 2
  if (w == 2 && ckey[d] == "tasks") return 3
  return 0
}
function token(t,   w) {
  if (t == "{" || t == "[") {
    w = start()
    if (d == 0 && t != "{") bad = 1
    if (bad) return
    d++; ctype[d] = (t == "{") ? "o" : "a"; cwhere[d] = w; cstate[d] = 0; ckey[d] = ""
  } else if (t == "}" || t == "]") {
    if (d == 0 || ctype[d] != ((t == "}") ? "o" : "a") || (cstate[d] != 0 && cstate[d] != 3)) { bad = 1; return }
    d--; complete("c", "")
  } else if (t == ":") {
    if (d == 0 || ctype[d] != "o" || cstate[d] != 1) { bad = 1; return }
    cstate[d] = 2
  } else if (t == ",") {
    if (d == 0 || cstate[d] != 3) { bad = 1; return }
    cstate[d] = (ctype[d] == "o") ? 4 : 2
  } else if (t ~ /^(-?[0-9][-+0-9.eE]*|true|false|null)$/) {
    start(); if (bad) return
    if (d == 0) { bad = 1; return }
    complete("x", t)
  } else bad = 1
}
function string(s) {
  if (d > 0 && ctype[d] == "o" && (cstate[d] == 0 || cstate[d] == 4)) { ckey[d] = s; cstate[d] = 1; return }
  start(); if (bad) return
  if (d == 0) { bad = 1; return }
  complete("s", s)
}
{
  if (bad) next
  line = $0
  gsub(/\\\\/, "\001", line)
  gsub(/\\"/, "\002", line)
  np = split(line, part, "\"")
  if (np % 2 == 0) { bad = 1; next }
  for (i = 1; i <= np && !bad; i++) {
    if (i % 2 == 0) { string(part[i]); continue }
    seg = part[i]
    gsub(/[ \t\r]+/, "\n", seg)
    gsub(/\{/, "\n{\n", seg); gsub(/\}/, "\n}\n", seg); gsub(/\[/, "\n[\n", seg); gsub(/\]/, "\n]\n", seg)
    gsub(/:/, "\n:\n", seg); gsub(/,/, "\n,\n", seg)
    nt = split(seg, tok, "\n")
    for (j = 1; j <= nt && !bad; j++) if (tok[j] != "") token(tok[j])
  }
}
END {
  if (bad || !done || d != 0) { print "bad"; exit }
  if (tool !~ /(^|__)create_tasks$/) { print "allow"; exit }
  print ((subagent || t3 == 1) && ntasks > nplan) ? "deny" : "allow"
}
') || exit 0

[ "$verdict" = deny ] || exit 0
printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Subagents don'"'"'t file Tangence tasks. Finish it now if it'"'"'s in reach; otherwise list it under Leftovers in your report, and the agent that started you decides."}}'
exit 0
