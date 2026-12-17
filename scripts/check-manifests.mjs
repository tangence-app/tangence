#!/usr/bin/env node
// Checks that every JSON file parses, that the names, URLs and rules the listings
// depend on agree across the Claude Code and Cursor manifests, that public text
// makes no listing claims, and that workflow pins agree. No dependencies.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { execFileSync } from "node:child_process";
import { env } from "node:process";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"]).toString().trim();
const SERVER_URL = "https://mcp.tangence.app/mcp";
const errors = [];
const check = (ok, msg) => { if (!ok) errors.push(msg); };

// 1. Every tracked JSON file parses.
const tracked = execFileSync("git", ["ls-files", "-z", "*.json"], { cwd: root }).toString().split("\0").filter(Boolean);
const json = {};
for (const file of tracked) {
  try { json[file] = JSON.parse(readFileSync(join(root, file), "utf8")); }
  catch (e) { errors.push(`${file}: invalid JSON (${e.message})`); }
}
const load = (f) => json[f] ?? JSON.parse(readFileSync(join(root, f), "utf8"));

// 2. Marketplace.
const market = load(".claude-plugin/marketplace.json");
check(market.name === "tangence", "marketplace.json: name must be tangence");
check(market.plugins?.length === 1, "marketplace.json: exactly one plugin");
const entry = market.plugins?.[0] ?? {};
check(entry.name === "tangence", "marketplace.json: plugin name must be tangence");
check(entry.source === "./plugins/tangence", "marketplace.json: source must be ./plugins/tangence");

// 3. Plugin manifest.
const plugin = load("plugins/tangence/.claude-plugin/plugin.json");
check(plugin.name === "tangence", "plugin.json: name must be tangence");
check(plugin.displayName === "Tangence", "plugin.json: displayName must be Tangence");
check(plugin.license === "MIT", "plugin.json: license must be MIT");
check(plugin.repository === "https://github.com/tangence-app/tangence", "plugin.json: repository");
check(plugin.documentationUrl === "https://tangence.app/mcp", "plugin.json: documentationUrl");
check(plugin.privacyPolicyUrl === "https://tangence.app/privacy", "plugin.json: privacyPolicyUrl");
for (const k of ["icon", "supportUrl", "termsOfServiceUrl", "description", "author", "homepage"]) {
  check(plugin[k], `plugin.json: ${k} is required`);
}
if (plugin.icon) {
  try { statSync(join(root, "plugins/tangence", plugin.icon)); }
  catch { errors.push(`plugin.json: icon ${plugin.icon} not found`); }
}
// Until the first tag, version stays out (plan D14). A tag build sets it on purpose.
const tag = env.GITHUB_REF_TYPE === "tag" ? env.GITHUB_REF_NAME : null;
if (tag) {
  check(plugin.version === tag.replace(/^v/, ""), `plugin.json: version must match tag ${tag}`);
} else if (plugin.version !== undefined) {
  console.log(`note: plugin.json has version ${plugin.version}`);
}

// 4. MCP config: one HTTP server, the public URL.
const mcp = load("plugins/tangence/.mcp.json");
const servers = Object.entries(mcp.mcpServers ?? {});
check(servers.length === 1 && servers[0][0] === "tangence", ".mcp.json: exactly one server named tangence");
check(servers[0]?.[1]?.type === "http" && servers[0]?.[1]?.url === SERVER_URL, `.mcp.json: type http, url ${SERVER_URL}`);

// 5. Registry entry.
const server = load("server.json");
check(server.name === "app.tangence/tangence", "server.json: name must be app.tangence/tangence");
check(server.title === "Tangence", "server.json: title must be Tangence");
check(typeof server.description === "string" && server.description.length <= 100, "server.json: description ≤ 100 characters");
check(/^\d+\.\d+\.\d+$/.test(server.version ?? ""), "server.json: version must be semver");
if (tag) check(server.version === tag.replace(/^v/, ""), `server.json: version must match tag ${tag}`);
check(server.repository?.url === "https://github.com/tangence-app/tangence", "server.json: repository.url");
check(server.remotes?.length === 1 && server.remotes[0].type === "streamable-http" && server.remotes[0].url === SERVER_URL,
  `server.json: one streamable-http remote at ${SERVER_URL}`);

// 6. Skills: frontmatter is name and description only; each stays short.
const skillsDir = join(root, "plugins/tangence/skills");
const skills = readdirSync(skillsDir).filter((d) => statSync(join(skillsDir, d)).isDirectory()).sort();
check(JSON.stringify(skills) === JSON.stringify(["cleanup", "file", "tick", "triage", "work"]), `skills: expected cleanup, file, tick, triage and work, found ${skills}`);
for (const s of skills) {
  const file = join(skillsDir, s, "SKILL.md");
  const text = readFileSync(file, "utf8");
  const m = text.match(/^---\n([\s\S]*?)\n---\n/);
  const rel = relative(root, file);
  if (!m) { errors.push(`${rel}: missing frontmatter`); continue; }
  const keys = m[1].split("\n").filter((l) => /^\S/.test(l)).map((l) => l.split(":")[0]);
  check(JSON.stringify(keys) === JSON.stringify(["name", "description"]), `${rel}: frontmatter must be name and description only (found ${keys})`);
  check(m[1].includes(`name: ${s}\n`), `${rel}: name must be ${s}`);
  const lines = text.split("\n").length;
  check(lines <= 175, `${rel}: ${lines} lines, keep it under ~170`); // work: the batch loop plus its check-in; side procedures go in their own file next to SKILL.md
}

// 7. Cursor manifests: the same plugin, its MCP config and its logo.
const cursorMarket = load(".cursor-plugin/marketplace.json");
check(cursorMarket.name === "tangence", ".cursor-plugin/marketplace.json: name must be tangence");
check(cursorMarket.owner?.name, ".cursor-plugin/marketplace.json: owner.name is required");
check(cursorMarket.plugins?.length === 1, ".cursor-plugin/marketplace.json: exactly one plugin");
const cursorEntry = cursorMarket.plugins?.[0] ?? {};
check(cursorEntry.name === "tangence", ".cursor-plugin/marketplace.json: plugin name must be tangence");
check(cursorEntry.source === "./plugins/tangence", ".cursor-plugin/marketplace.json: source must be ./plugins/tangence");
const cursorPlugin = load("plugins/tangence/.cursor-plugin/plugin.json");
check(cursorPlugin.name === "tangence", "cursor plugin.json: name must be tangence");
for (const k of ["displayName", "description", "homepage", "repository", "license"]) {
  check(cursorPlugin[k] === plugin[k], `cursor plugin.json: ${k} must match the Claude Code plugin.json`);
}
check(cursorPlugin.author?.name === plugin.author?.name && cursorPlugin.author?.email === plugin.author?.email,
  "cursor plugin.json: author name and email must match the Claude Code plugin.json");
// Cursor's schemas (github.com/cursor/plugins, schemas/) set additionalProperties: false on these objects.
const allowed = (obj, keys, what) => {
  const extra = Object.keys(obj ?? {}).filter((k) => !keys.includes(k));
  check(extra.length === 0, `${what}: Cursor's schema does not allow ${extra.join(", ")}`);
};
allowed(cursorPlugin, ["agents", "author", "category", "commands", "description", "displayName", "homepage", "hooks",
  "keywords", "license", "logo", "mcpServers", "minClientVersions", "name", "publisher", "repository", "rules",
  "skills", "tags", "variables", "version"], "cursor plugin.json");
allowed(cursorPlugin.author, ["name", "email"], "cursor plugin.json author");
allowed(cursorMarket, ["metadata", "name", "owner", "plugins"], ".cursor-plugin/marketplace.json");
allowed(cursorMarket.owner, ["name", "email"], ".cursor-plugin/marketplace.json owner");
allowed(cursorEntry, ["description", "minClientVersions", "name", "source"], ".cursor-plugin/marketplace.json plugin entry");
check(cursorPlugin.mcpServers === ".mcp.json", "cursor plugin.json: mcpServers must be .mcp.json");
check(cursorPlugin.logo, "cursor plugin.json: logo is required");
for (const k of ["logo", "mcpServers"]) {
  if (typeof cursorPlugin[k] !== "string") continue;
  try { statSync(join(root, "plugins/tangence", cursorPlugin[k])); }
  catch { errors.push(`cursor plugin.json: ${k} ${cursorPlugin[k]} not found`); }
}
check(cursorPlugin.version === plugin.version, "cursor plugin.json: version must match the Claude Code plugin.json");

// 8. Public text: no listing or review claims before they are true. README, every skill, the changelog.
// The plugin folder carries its own README (40+ words outside code blocks) and the root LICENSE.
const words = (f) => readFileSync(join(root, f), "utf8").replace(/```[\s\S]*?```/g, "").split(/\s+/).filter(Boolean).length;
for (const f of ["README.md", "plugins/tangence/README.md"]) check(words(f) >= 40, `${f}: at least 40 words outside code blocks`);
check(readFileSync(join(root, "plugins/tangence/LICENSE"), "utf8") === readFileSync(join(root, "LICENSE"), "utf8"),
  "plugins/tangence/LICENSE must be a copy of LICENSE");
const CLAIMS = /\bverified\b|\blisted (in|on)\b|scheduled date/i;
const publicText = ["README.md", "CHANGELOG.md", "plugins/tangence/README.md", ...skills.map((s) => `plugins/tangence/skills/${s}/SKILL.md`)];
for (const f of publicText) {
  readFileSync(join(root, f), "utf8").split("\n").forEach((line, i) => {
    const m = line.match(CLAIMS);
    if (m) errors.push(`${f}:${i + 1}: must not say "${m[0]}"`);
  });
}

// 9. The pinned mcp-publisher version is the same in every workflow that installs it.
const pins = {};
for (const wf of [".github/workflows/ci.yml", ".github/workflows/release.yml"]) {
  const found = [...readFileSync(join(root, wf), "utf8").matchAll(/^\s*MCP_PUBLISHER_VERSION:\s*(\S+)/gm)].map((m) => m[1]);
  check(found.length >= 1, `${wf}: MCP_PUBLISHER_VERSION is not set`);
  for (const v of found) pins[v] = [...(pins[v] ?? []), wf];
}
check(Object.keys(pins).length === 1, `MCP_PUBLISHER_VERSION differs across workflows: ${JSON.stringify(pins)}`);

if (errors.length) {
  for (const e of errors) console.error(`::error::${e}`);
  process.exit(1);
}
console.log(`manifest checks: ${tracked.length} JSON files parse, Claude Code and Cursor manifests agree, ${skills.length} skills ok, mcp-publisher ${Object.keys(pins)[0]}`);
