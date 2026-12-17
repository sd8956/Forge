# Forge

A local software factory that drives Claude Code sessions in tmux. The full definition is in
[`docs/Forge — Project Definition.md`](docs/Forge%20—%20Project%20Definition.md).

Current state: **Phase 2** (see [`docs/runs/f2.md`](docs/runs/f2.md)): a local web panel, a PR watcher
and a review loop on top of the Phase 1 pipeline (see [`docs/runs/f1.md`](docs/runs/f1.md)). One backlog task runs the whole
pipeline (plan → design → development → security → e2e → pr) as separate `claude --agent` sessions in
tmux and ends in `waiting_review` with a pull request. The backend learns each result only through hooks
and the `report_step` MCP tool, validates it, and decides the next step.

## Requirements

- Node 22+, pnpm 11, tmux, git
- Claude Code 2.1.322 or newer, signed in
- `engram` on the `PATH`, and `engram serve` for the memory view in `status`
- For the demo project's security and E2E steps: `semgrep`, `gitleaks`, `osv-scanner`, Playwright Chromium, `gh`

## Usage

```bash
pnpm install
pnpm build:web                                     # build the panel once
pnpm forge serve                                   # backend + panel on 127.0.0.1:7420, prints a login link
pnpm forge login                                   # a new one-time panel login link
pnpm forge run-task --project <path> --task TASK-001
pnpm forge status [<run-id>]
pnpm forge resume <run-id> [--answer "<text>"]     # after a person fixed, or to answer, what needs_human asked for
pnpm forge cancel <run-id>
pnpm forge service install                         # start Forge at login (systemd user service, Linux)
pnpm forge update status|check                     # Forge's version and its last self-update; check now
tmux -L forge attach -t forge-<key>-TASK-001-plan-1 # watch a step or answer a prompt (name on the step page)
```

`forge service install` writes `~/.config/systemd/user/forge.service` (it captures your current `PATH`, so run it
from a shell where `claude`, `gh`, `tmux` and `engram` resolve) and starts it; `forge service uninstall` removes it,
and `journalctl --user -u forge` shows its log. Restarting the service stops only the backend: step sessions keep
running in tmux and the backend picks them up again. To start Forge at boot without logging in, also run
`loginctl enable-linger $USER`.

Forge's agents, skills, default pipeline and step settings live in `plugin/` and every session loads them from there
(ADR 0016); projects keep only `.factory/` and their `repo-conventions` skill. Forge updates itself: every 10 minutes
(Settings, `FORGE_SELF_UPDATE_MS`, 0 turns it off), when this clone is on `main` with no local changes and behind
`origin/main`, it fast-forwards, installs, builds the panel, boots the new backend once on an empty temporary home
and restarts the service; if any step fails, it rolls back and keeps running the old version. The boot check proves that
the new backend starts, not that its migrations work on an existing database.

The project must be a git repository with a `.factory/` folder (see `fixtures/demo-project/`; a `pipeline.yaml`
there overrides Forge's), and must be trusted once in Claude Code. A task whose `Depends on:` tasks are not
merged into the base branch is refused. `status` shows, per step, the permission prompts a person answered and
the tool calls the backend's guard denied (ADR 0006). State lives in `./.forge/` (database, local token, rendered step settings).

### Start a project, or bring one that already has code

In the panel, pick **+ New project** in the project picker (from any page, whatever project is selected). Give the
repository's absolute path and your idea, and start the definition: six stages (intake, requirements, architecture,
test strategy, UI design, backlog), each a Claude Code session you talk to and approve, ending in a "docs: project
definition" pull request. The folder must not have a `.factory/project.yaml` yet.

- **New project**: pick the folder with **Browse** (a folder browser served by the local backend, with "New folder")
  or type its path. It may not exist yet or not be a git repository: Forge creates it (only the last folder of the
  path), runs `git init -b main`, adds a `README.md` with the project name and the idea's first line, and commits it as
  "chore: start the project". **GitHub repository: None / Private / Public** has Forge run `gh repo create <folder>
  --private|--public --source <path> --remote origin --push` before the stages start (refused if the folder already
  has an `origin`; a `gh` error stops the start and leaves the local repository without a remote). For a folder Forge
  creates, or an empty one, **Trust this folder in Claude Code** (checked by default) adds it to Claude Code's trusted
  folders in `~/.claude.json`; otherwise run `claude` there once and accept the trust dialog. The form lists what Forge
  will do before you start. The stages design the project from your idea.
- **Existing project (it already has code)**: Forge suggests it when git tracks files other than README, LICENSE,
  `.gitignore` and `.github/`; you can change the choice. Commit the code first: the stages read the committed code
  in the definition worktree, document what exists (stack, layout, scripts, tests, CI and the decisions already in the
  code) and define only what you want to build next; a project with no UI platform (a CLI or an API) skips the design
  with a `No UI: <why>` line. The backlog's first task, "Connect the project to Forge", adds
  make targets that call the project's own scripts (the pipeline runs `make check`) and the e2e evidence helper,
  without changing the app. Forge never overwrites the project's files: it appends the `.gitignore` lines it needs and
  adds the Semgrep rules and a `repo-conventions` skill only when the project has none (ADR 0017).

When a step cannot go on without you, its task says **Needs your decision**. Open it to read what the step asks and
answer there: the step runs again with your answer, the later steps follow it, and the project documents it changes are
updated in the task's pull request (ADR 0020).

The e2e step passes only when the project's whole suite does: when the agent reports, Forge runs `make e2e` itself and
refuses the report while a case fails, also one that was there before the task. A red suite on `main` therefore stops the
next task until it is fixed (ADR 0021).

To add tasks to a project that is already defined, pick **+ Add tasks** at the top of the Execution page (or in its
**Backlog** tab). Write
what you want and choose a path: **Quick** (one or two tasks without new screens: one session writes the new FRs and
tasks, one approval) or **Staged** (requirements, then design if there are new screens, then backlog, one approval
each). In Quick, the session proposes Staged when it finds new screens or more than three tasks, and you accept or
keep Quick. Each request is numbered (CR-001, CR-002...), saved word for word in `.factory/changes/CR-NNN.md` and
quoted by its new FRs; it runs on its own branch (`forge/change-NNN`) and ends in a "docs: CR-NNN <title>" pull
request. Existing FRs and tasks cannot change, numbering continues, and every new FR needs a new task (ADR 0018).

After your last approval Forge merges that pull request itself, once its checks pass, and queues the new tasks; you
follow them on the board and merge their code pull requests as usual. If GitHub does not let Forge merge it, the
request's card says why. A project takes one open request at a time; **Discard request** drops one you no longer want
and keeps its branch (ADR 0019). The **Definition** page lists the project's requests, with the discarded ones folded.

**Launch all**, in the Backlog tab, queues every task that has no run under way, each one after the tasks it depends on.

## Development

```bash
pnpm test        # unit + integration tests (real tmux, fake claude, fake gh)
pnpm test:e2e    # panel end to end with Playwright
pnpm lint
pnpm typecheck
```
