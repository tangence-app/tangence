import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  normalizeRemote, readProjectIds, inspectCheckout, addCheckout, removeCheckout, listCheckouts, findRepos,
  refreshCheckouts, repoAdd, repoScan, repoRemove, repoOffer, newSlotId, RepoError,
} from "../src/repos.mjs";
import { defaultConnector, loadConnector } from "../src/config.mjs";
import { tempDir, ids } from "../testkit/index.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();

function makeRepo(root, name, { remote, head, claude, agents } = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  if (remote) git(dir, "remote", "add", "origin", remote);
  if (head) git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${head}`);
  if (claude) fs.writeFileSync(path.join(dir, "CLAUDE.md"), claude);
  if (agents) fs.writeFileSync(path.join(dir, "AGENTS.md"), agents);
  return dir;
}

test("remotes normalised to owner/name: ssh, https with credentials, .git, case kept", () => {
  const cases = {
    "git@github.com:tangence-app/tangence.git": "tangence-app/tangence",
    "git@github.com:Owner/Repo.GIT": "Owner/Repo",
    "ssh://git@github.com/owner/name.git": "owner/name",
    "ssh://git@github.com:2222/owner/name.git": "owner/name",
    "ssh://git@github.com:owner/name.git": "owner/name",
    "https://github.com/Owner/Name": "Owner/Name",
    "https://github.com/owner/name/": "owner/name",
    "https://user:ghp_secret@github.com/owner/name.git": "owner/name",
    "https://x-access-token:abc@github.com/owner/name.git": "owner/name",
    "HTTPS://GITHUB.COM/OWNER/NAME.git": "OWNER/NAME",
    "git://github.com/owner/name.git": "owner/name",
    "github.com:owner/name": "owner/name",
  };
  for (const [input, want] of Object.entries(cases)) assert.equal(normalizeRemote(input), want, input);
  for (const bad of [null, "", "/opt/repos/name", "file:///opt/repos/owner/name.git", "C:/repos/owner/name",
    "https://gitlab.com/group/sub/name.git", "https://github.com/owner", "https://github.com/../name",
    "git@github.com:owner/na me.git"]) {
    assert.equal(normalizeRemote(bad), null, String(bad));
  }
});

test("project lines read from CLAUDE.md and AGENTS.md, deduplicated, lowercased", (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const a = ids.project("c3");
  const b = ids.project("d4");
  fs.writeFileSync(path.join(dir, "CLAUDE.md"), `# X\nTangence project: ${a}\nTangence project: \`${b.toUpperCase()}\`\n`);
  fs.writeFileSync(path.join(dir, "AGENTS.md"), `**Tangence project:** ${a}\nTangence project: ${a}0\n`);
  assert.deepEqual(readProjectIds(dir), [a, b]);
});

test("inspectCheckout: top level, remote, project ids, default branch from origin/HEAD", async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const pid = ids.project("ab");
  const repo = makeRepo(dir, "app", { remote: "https://tok@github.com/Acme/App.git", head: "trunk",
    claude: `Tangence project: ${pid}\n` });
  fs.mkdirSync(path.join(repo, "src", "deep"), { recursive: true });
  const info = await inspectCheckout(path.join(repo, "src", "deep"));
  assert.deepEqual(info, { path: fs.realpathSync(repo), repo: "Acme/App", project_ids: [pid], default_branch: "trunk" });
  const bare = makeRepo(dir, "bare");
  assert.deepEqual(await inspectCheckout(bare), { path: fs.realpathSync(bare), repo: null, project_ids: [],
    default_branch: null });
});

test("a non-repo is refused", async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const plain = path.join(dir, "plain");
  fs.mkdirSync(plain);
  const notRepo = async (cwd) => null; // git rev-parse failing, as outside any repository
  await assert.rejects(inspectCheckout(plain, { git: notRepo }), (e) => e instanceof RepoError && e.code === "not_a_repo");
  await assert.rejects(inspectCheckout(path.join(dir, "nope")), { code: "not_found" });
  await assert.rejects(repoAdd({ home: path.join(dir, "home"), dir: plain, git: notRepo }), { code: "not_a_repo" });
  assert.ok(!fs.existsSync(path.join(dir, "home", "connector.json")), "nothing saved");
});

test("slots: random s_ + 12 hex ids, add is idempotent per path, remove by id or path", () => {
  assert.match(newSlotId(), /^s_[0-9a-f]{12}$/);
  let cfg = defaultConnector();
  const info = { path: "/opt/src/app", repo: "acme/app", project_ids: [], default_branch: "main" };
  const a = addCheckout(cfg, info);
  assert.equal(a.created, true);
  const again = addCheckout(a.cfg, { ...info, default_branch: "trunk" });
  assert.equal(again.slot_id, a.slot_id);
  assert.equal(again.created, false);
  assert.equal(again.cfg.slots[a.slot_id].default_branch, "trunk");
  const b = addCheckout(again.cfg, { ...info, path: "/opt/src/api", repo: "acme/api" });
  assert.deepEqual(listCheckouts(b.cfg).map((c) => c.repo), ["acme/api", "acme/app"]);
  assert.equal(removeCheckout(b.cfg, b.slot_id).removed, b.slot_id);
  assert.equal(removeCheckout(b.cfg, "/opt/src/app").removed, a.slot_id);
  assert.equal(removeCheckout(b.cfg, "/opt/src/app/sub/dir").removed, a.slot_id);
  assert.equal(removeCheckout(b.cfg, "/opt/elsewhere").removed, null);
});

test("100 checkouts at most", () => {
  let cfg = defaultConnector();
  for (let i = 0; i < 100; i++) cfg = addCheckout(cfg, { path: `/opt/r/${i}` }).cfg;
  assert.throws(() => addCheckout(cfg, { path: "/opt/r/x" }), { code: "too_many" });
});

test("repo add, scan (asks per repo), list, remove, on disk", async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const home = path.join(dir, "home");
  const code = path.join(dir, "code");
  makeRepo(code, "one", { remote: "git@github.com:acme/one.git" });
  makeRepo(code, "two", { remote: "git@github.com:acme/two.git" });
  makeRepo(code, "three");
  fs.mkdirSync(path.join(code, "not-a-repo"));
  assert.deepEqual(findRepos(code).map((p) => path.basename(p)), ["one", "three", "two"]);

  const first = await repoAdd({ home, dir: path.join(code, "one") });
  assert.equal(first.created, true);
  const asked = [];
  const added = await repoScan({ home, dir: code, confirm: async (q) => { asked.push(q); return q.includes("two"); } });
  assert.deepEqual(asked, ["Add three? [y/N] ", "Add two (acme/two)? [y/N] "], "one is already listed");
  assert.deepEqual(added.map((a) => a.info.repo), ["acme/two"]);
  assert.deepEqual(listCheckouts(loadConnector(home)).map((c) => c.repo), ["acme/one", "acme/two"]);
  assert.equal(repoRemove({ home, ref: first.slot_id }), first.slot_id);
  assert.deepEqual(listCheckouts(loadConnector(home)).map((c) => c.repo), ["acme/two"]);
});

test("the questions about a checkout: its whole path, no terminal escapes; never the home folder's own repository", async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const home = path.join(dir, "home");
  const real = fs.realpathSync(dir);
  const asked = [];
  const no = async (q) => { asked.push(q); return false; };
  const odd = makeRepo(dir, "code/a\u001b[2Kb");
  assert.equal(await repoOffer({ home, dir: odd, confirm: no }), null);
  await repoScan({ home, dir: path.join(dir, "code"), confirm: no });
  assert.deepEqual(asked, [`Let agents work in ${real}/code/a[2Kb, the folder you are in? [y/N] `, "Add a[2Kb? [y/N] "]);

  // Dotfiles kept in git: the repository around `src` is the whole home folder.
  const user = makeRepo(dir, "user");
  fs.mkdirSync(path.join(user, "src"));
  asked.length = 0;
  const yes = async (q) => { asked.push(q); return true; };
  assert.equal(await repoOffer({ home, dir: path.join(user, "src"), confirm: yes, userHome: user }), null);
  assert.equal(await repoOffer({ home, dir: user, confirm: yes, userHome: path.join(user, "src") }), null, "nor one around it");
  assert.deepEqual(asked, []);
  const app = makeRepo(user, "app");
  assert.equal((await repoOffer({ home, dir: app, confirm: yes, userHome: user })).info.path, fs.realpathSync(app));
});

test("refreshCheckouts picks up new project lines and notices a removed folder", async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const one = makeRepo(dir, "one", { remote: "git@github.com:acme/one.git" });
  const two = makeRepo(dir, "two");
  let cfg = defaultConnector();
  const a = addCheckout(cfg, await inspectCheckout(one));
  const b = addCheckout(a.cfg, await inspectCheckout(two));
  const pid = ids.project("ef");
  fs.writeFileSync(path.join(one, "AGENTS.md"), `Tangence project: ${pid}\n`);
  fs.rmSync(two, { recursive: true });
  const res = await refreshCheckouts(b.cfg);
  assert.deepEqual(res.changed, [a.slot_id]);
  assert.deepEqual(res.missing, [b.slot_id]);
  assert.deepEqual(res.cfg.slots[a.slot_id].project_ids, [pid]);
});
