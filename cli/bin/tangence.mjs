#!/usr/bin/env node
// The `tangence` command. Checks the Node version before loading anything that needs a newer one.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 4)) {
  process.stderr.write(`tangence needs Node.js 22.4 or later (this is ${process.versions.node}).\n`);
  process.exit(1);
}

const { main } = await import("../src/main.mjs");
const code = await main(process.argv.slice(2));
if (typeof code === "number") process.exitCode = code;
