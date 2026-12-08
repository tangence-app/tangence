// A stand-in for the `claude` and `codex` binaries in adapter tests. `makeFakeCli(dir)` writes an executable
// wrapper (a shebang to this Node) that runs `fakeCliMain`, scripted by the JSON file named in FAKE_CLI_SCRIPT:
//   {lines: [object | {raw: string} | {delay_ms}], exit_code?: 0, sigint?: "exit" | "ignore", sigint_exit?: 130,
//    linger_ms?: 0, record?: path, last_message?: string}
// It reads stdin to its end first (a test that never sees its record proves stdin wasn't closed), records
// {argv, cwd, stdin_bytes, tangence_env} to `record`, writes `last_message` to the file after `-o`, prints the lines
// and exits. Signals it gets are appended to `<record>.signals`.
import fs from "node:fs";
import path from "node:path";

const SELF = new URL(import.meta.url);

/** Writes `<dir>/<name>` (mode 0755) that runs this module's main. Returns its path. */
export function makeFakeCli(dir, name = "fake-cli") {
  const file = path.join(dir, name);
  const body = `#!${process.execPath}\nimport(${JSON.stringify(SELF.href)}).then((m) => m.fakeCliMain())`
    + ".catch((e) => { console.error(e); process.exit(99); });\n";
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

/** Writes a script for the fake and returns the env that points the fake at it. */
export function fakeCliEnv(dir, script, base = {}) {
  const file = path.join(dir, `script-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(script));
  return { ...base, FAKE_CLI_SCRIPT: file, PATH: process.env.PATH };
}

export async function fakeCliMain() {
  const script = JSON.parse(fs.readFileSync(process.env.FAKE_CLI_SCRIPT, "utf8"));
  const argv = process.argv.slice(2);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const signals = script.record ? `${script.record}.signals` : null;
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      if (signals) fs.appendFileSync(signals, `${sig}\n`);
      if (sig === "SIGINT" && script.sigint === "ignore") return;
      if (sig === "SIGTERM" && script.sigterm === "ignore") return;
      process.exit(sig === "SIGINT" ? script.sigint_exit ?? 130 : 143);
    });
  }
  let bytes = 0;
  for await (const chunk of process.stdin) bytes += chunk.length;
  if (script.record) {
    fs.writeFileSync(script.record, JSON.stringify({
      argv, cwd: process.cwd(), stdin_bytes: bytes,
      tangence_env: Object.keys(process.env).filter((k) => k.startsWith("TANGENCE_")).length,
    }));
  }
  const o = argv.indexOf("-o");
  if (o >= 0 && typeof script.last_message === "string") fs.writeFileSync(argv[o + 1], script.last_message);
  for (const step of script.lines ?? []) {
    if (step.type === undefined && step.delay_ms !== undefined) await sleep(step.delay_ms);
    else if (typeof step.raw === "string") process.stdout.write(step.raw);
    else process.stdout.write(JSON.stringify(step) + "\n");
  }
  if (script.linger_ms) await sleep(script.linger_ms);
  process.exit(script.exit_code ?? 0);
}
