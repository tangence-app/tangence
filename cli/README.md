# tangence

The Tangence connector. It pairs this computer with your Tangence account, lists the checkouts you allow, and
starts your coding agent on them when you send a batch or a triage from the app or your phone.

Needs Node.js 22.4 or later. No dependencies.

```sh
npm i -g tangence
tangence connect          # pairs this machine on first run, then waits for work
tangence repo add         # allow the checkout you are in
tangence doctor           # check the setup
```

## What it keeps on this machine

Everything lives in `~/.tangence/` (folder mode 0700, files 0600; `TANGENCE_HOME` moves it):

| File | What |
|---|---|
| `credentials.json` | the machine id, its token and the relay URL |
| `connector.json` | the label, `max_runs`, `max_autonomy`, the adapters you turned on, and your checkouts (slot id to path) |
| `t3-session.json` | the T3 Code session token, when you use T3 Code |
| `runs/<run_id>.json`, `runs/<run_id>.out` | each run's record and the agent's output, deleted after 7 days |

Tangence never receives a local path, your hostname, a prompt or a transcript. A checkout is sent as its
`owner/name`, the `Tangence project:` ids in its `CLAUDE.md` or `AGENTS.md`, and its default branch, under a random
slot id.
