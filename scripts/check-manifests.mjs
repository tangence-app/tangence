#!/usr/bin/env node
// Checks that every JSON file parses and that the names, URLs and rules the
// listings depend on agree across the manifests. No dependencies.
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
check(JSON.stringify(skills) === JSON.stringify(["triage", "work"]), `skills: expected triage and work, found ${skills}`);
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
  check(lines <= 130, `${rel}: ${lines} lines, keep it under ~120`);
}

// 7. README: present and long enough for the plugin directory.
const readme = readFileSync(join(root, "README.md"), "utf8");
check(readme.split(/\s+/).length >= 40, "README.md: at least 40 words");
for (const word of ["Verified", "listed in"]) check(!readme.includes(word), `README.md: must not say "${word}"`);

if (errors.length) {
  for (const e of errors) console.error(`::error::${e}`);
  process.exit(1);
}
console.log(`manifest checks: ${tracked.length} JSON files parse, manifests agree, ${skills.length} skills ok`);
