@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
"%dp0%\node_modules\@openai\codex\vendor\x86_64-pc-windows-msvc\codex\codex.exe"   %*
