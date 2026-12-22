# Forge

A local software factory that drives Claude Code sessions in tmux. Give it a project and an idea; it defines the
project with you, then turns each backlog task into a pull request that you review and merge.

The full definition is in [`docs/Forge — Project Definition.md`](docs/Forge%20—%20Project%20Definition.md). Where an
ADR in [`docs/adr/`](docs/adr/) disagrees with it, the ADR wins.

## How it works

Each backlog task runs as a pipeline of separate `claude --agent` sessions in tmux:

```text
plan → design → development → security → e2e → code_review → pr
```

- The backend learns each step's result only through hooks and the `report_step` MCP tool. It never reads the screen.
  It checks every result and decides the next step.
- A task ends in `waiting_review` with a pull request. Review comments and failed checks start a review round
  (`review_fix`, then the steps after development again), up to 3 rounds.
- Steps never run with `bypassPermissions`.

What each phase added is in [`docs/runs/`](docs/runs/) (F1 to F5).

## Requirements

| What | Version or note |
|------|-----------------|
| Node, pnpm, tmux, git | Node 22+, pnpm 11 |
| Claude Code | 2.1.322 or newer, signed in |
| `engram` | On the `PATH`; `engram serve` for the memory view in `status` |
| `gh` | Signed in; for pull requests and new GitHub repositories |
| `semgrep`, `gitleaks`, `osv-scanner` | For the security step |
| Playwright browsers | The ones the project's e2e suite uses, installed once in that project, for example `pnpm playwright install chromium firefox` |

## Quick start

```bash
pnpm install
pnpm build:web       # build the panel once
pnpm forge serve     # backend and panel on 127.0.0.1:7420; prints a login link
```

Open the link, then pick **+ New project** in the project picker.

## Use the panel

### Start a project

Give the repository's absolute path and your idea. The definition has six stages, each a Claude Code session you talk
to and approve:

```text
intake → requirements → architecture → test strategy → UI design → backlog
```

It ends in a "docs: project definition" pull request. The folder must not have a `.factory/project.yaml` yet.

| | New project | Existing project (it already has code) |
|---|---|---|
| **When** | An empty or missing folder | Forge suggests it when git tracks files other than README, LICENSE, `.gitignore` and `.github/`. You can change the choice. |
| **Folder** | Pick it with **Browse** (with "New folder") or type it. If it does not exist, Forge creates it (only the last folder of the path), runs `git init -b main` and commits a `README.md` as "chore: start the project". | Commit the code first: the stages read the committed code in the definition worktree. |
| **What the stages do** | Design the project from your idea. | Document what exists (stack, layout, scripts, tests, CI, decisions already in the code) and define only what you want to build next. A project with no UI (a CLI or an API) skips the design with a `No UI: <why>` line. |
| **First task** | — | "Connect the project to Forge" adds make targets that call the project's own scripts and the e2e evidence helper, without changing the app (ADR 0017). |

More about new projects:

- **GitHub repository: None / Private / Public** runs `gh repo create <folder> --private|--public --source <path>
  --remote origin --push` before the stages start. It is refused if the folder already has an `origin`. A `gh` error
  stops the start and leaves the local repository without a remote.
- **Trust this folder in Claude Code** (on by default, for a folder Forge creates or an empty one) adds it to the
  trusted folders in `~/.claude.json`. Otherwise run `claude` there once and accept the trust dialog.
- The form lists what Forge will do before you start.

Forge never overwrites a project's files. It appends the `.gitignore` lines it needs, and adds the Semgrep rules and a
`repo-conventions` skill only when the project has none.

### Run tasks

- **Launch all**, in the Backlog tab, queues every task with no run under way, each after the tasks it depends on.
- A task whose `Depends on:` tasks are not merged into the base branch is refused.
- When a step cannot go on without you, its task says **Needs your decision**. Open it, read what the step asks and
  answer there. The step runs again with your answer and the later steps follow it. Project documents it changes are
  updated in the task's pull request (ADR 0020).
- You merge the code pull requests.

### Add tasks to a defined project

Pick **+ Add tasks** at the top of the Execution page, or in its **Backlog** tab. Write what you want and choose a path:

| Path | For | Approvals |
|------|-----|-----------|
| **Quick** | One or two tasks without new screens. One session writes the new FRs and tasks. | One |
| **Staged** | Anything bigger: requirements, then design if there are new screens, then backlog. | One per stage |

In Quick, the session proposes Staged when it finds new screens or more than three tasks; you accept or keep Quick.

- Each request is numbered (CR-001, CR-002…), saved word for word in `.factory/changes/CR-NNN.md` and quoted by its
  new FRs. It runs on its own branch (`forge/change-NNN`) and ends in a "docs: CR-NNN <title>" pull request.
- Existing FRs and tasks cannot change, numbering continues, and every new FR needs a new task (ADR 0018).
- After your last approval, Forge merges that pull request itself once its checks pass, and queues the new tasks. If
  GitHub does not let it merge, the request's card says why.
- A project takes one open request at a time. **Discard request** drops one you no longer want and keeps its branch
  (ADR 0019). The **Definition** page lists the requests, with the discarded ones folded.

## What a task must pass

| Rule | Detail |
|------|--------|
| `make check` | The development step and each review fix pass only when the project's `make check` does. |
| Whole e2e suite | When the e2e agent reports, Forge runs `make e2e` itself and refuses the report while any case fails, also one that was there before the task. A red suite on `main` stops the next task until it is fixed (ADR 0021). |
| Time limits | 10 minutes for a check command, 30 for the e2e suite, 90 for the e2e step. |
| Permissions | `status` shows, per step, the permission prompts a person answered and the tool calls the backend's guard denied (ADR 0006). |

## Command line

Everything in the panel also works from a terminal:

| Command | Does |
|---------|------|
| `pnpm forge serve` | Starts the backend and the panel on 127.0.0.1:7420, and prints a login link |
| `pnpm forge login` | Prints a new one-time panel login link |
| `pnpm forge run-task --project <path> --task TASK-001` | Runs one task |
| `pnpm forge status [<run-id>]` | Lists runs, or shows one |
| `pnpm forge resume <run-id> [--answer "<text>"]` | Resumes after you fixed what `needs_human` asked for, or answers it |
| `pnpm forge cancel <run-id>` | Cancels a run |
| `pnpm forge update status\|check` | Shows Forge's version and its last self-update, or checks now |
| `tmux -L forge attach -t forge-<key>-TASK-001-plan-1` | Watches a step or answers a prompt (the name is on the step page) |

`run-task` and `resume` exit with 0 for `waiting_review`, 1 for `failed`, 3 for `needs_human` and 4 for `cancelled`.

## Run Forge as a service (Linux)

```bash
pnpm forge service install     # start Forge at login
journalctl --user -u forge     # its log
pnpm forge service uninstall
```

- `install` writes `~/.config/systemd/user/forge.service` and starts it. It captures your current `PATH`, so run it
  from a shell where `claude`, `gh`, `tmux` and `engram` resolve.
- Restarting the service stops only the backend. Step sessions keep running in tmux and the backend picks them up again.
- To start Forge at boot without logging in, also run `loginctl enable-linger $USER`.

### Self-update

Every 10 minutes, if this clone is on `main` with no local changes and behind `origin/main`, Forge:

1. fast-forwards, installs and builds the panel;
2. boots the new backend once on an empty temporary home;
3. restarts the service.

If any step fails, it rolls back and keeps the old version. The boot check proves that the new backend starts, not that
its migrations work on an existing database. Change the interval in Settings, or with `FORGE_SELF_UPDATE_MS` (0 turns
it off).

> [!WARNING]
> The service runs from this clone and reads `plugin/` from it. Develop Forge in a separate git worktree, not here.

## Where things live

| Path | Holds |
|------|-------|
| `plugin/` | Forge's agents, skills, default pipeline and step settings. Every session loads them from here (ADR 0016). |
| `<project>/.factory/` | The project's definition, backlog and runs. A `pipeline.yaml` there overrides Forge's. See `fixtures/demo-project/`. |
| `<project>/.claude/skills/repo-conventions/` | The project's own conventions |
| `.forge/` | Forge's state: database, local token, rendered step settings |

A project must be a git repository with a `.factory/` folder, and must be trusted once in Claude Code.

## Configuration

| Variable | Default | Sets |
|----------|---------|------|
| `FORGE_HOME` | `./.forge` | Where Forge keeps its state |
| `FORGE_PORT` | `7420` | The backend and panel port |
| `FORGE_TMUX_SOCKET` | `forge` | The tmux socket of step sessions |
| `FORGE_CLAUDE_BIN` | `claude` | The Claude Code binary |
| `FORGE_CLAUDE_CONFIG` | `~/.claude.json` | Where trusted folders are read and added |
| `FORGE_CHECK_TRUST` | on | `0` skips the trust check |
| `FORGE_ENGRAM_URL` | `http://127.0.0.1:7437` | The Engram server |
| `FORGE_MAX_STOP_BLOCKS` | `3` | How many times a session that stops without reporting is sent back to work before a person is asked |
| `FORGE_CHECK_TIMEOUT_MS` | 10 minutes | Time limit of a check command such as `make check` |
| `FORGE_SUITE_TIMEOUT_MS` | 30 minutes | Time limit of the whole e2e suite (`make e2e`) |
| `FORGE_SELF_UPDATE_MS` | Settings | Overrides the self-update interval; `0` turns it off |

## Development

```bash
pnpm test        # unit and integration tests (real tmux, fake claude, fake gh)
pnpm test:e2e    # the panel end to end with Playwright
pnpm lint
pnpm typecheck
```

Repository conventions are in [`CLAUDE.md`](CLAUDE.md).
