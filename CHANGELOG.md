# Changelog

All notable changes to this repository are listed here. Versions follow [Semantic Versioning](https://semver.org).

## Unreleased

- Claude Code plugin `tangence` in the `tangence` marketplace, connecting to `https://mcp.tangence.app/mcp`.
- Skills `/tangence:triage` (check new tasks against the code and group ready ones into batches) and
  `/tangence:work` (claim a batch, do it, report each task).
- Cursor plugin manifests (`.cursor-plugin/`) for the same plugin, MCP config and skills.
- `server.json` for the official MCP Registry as `app.tangence/tangence`.
- CI: plugin and registry validation, manifest consistency checks and a forbidden-content check.
