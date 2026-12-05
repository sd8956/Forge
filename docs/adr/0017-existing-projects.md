# ADR 0017 — Defining a project that already has code

- Status: accepted
- Date: 2026-12-05
- Amends: ADR 0009 (definition stages) and ADR 0016 (the files a project keeps).

## Context

The definition (ADR 0009) designs a project from an idea in an empty repository. A person with a project that already
has code could not bring it into Forge: the stages would design a stack from scratch, the backlog would start with a
setup task, `project.yaml` would name invented `make` targets, and Forge's own files would replace the project's. The
person asked for both a way to start a new project from anywhere in the panel and an existing-project mode: "intake y
architecture leen el código y documentan lo que hay (stack, comandos, estructura, ADRs implícitos); requirements cubre
solo lo nuevo que querés construir; el backlog arranca desde el estado actual, sin una tarea de setup."

## Decision

- **Two modes.** A definition is `new` or `existing`, chosen in the start form ("New project" / "Existing project (it
  already has code)") and sent as `mode` with `POST /definitions` (default `new`). It is stored in the `definition`
  table (`mode`, default `new`, so older definitions are new) and shown on the Definition page. `GET
  /definitions/mode?path=` suggests the default: `existing` when git tracks any file other than README, LICENSE (or
  COPYING), `.gitignore` and `.github/`; a folder that is not a repository is `new`, and starting says why it cannot
  be used. The person can change the suggestion.
- **Existing projects start from their committed code.** Starting an existing project with no commit is refused: the
  definition worktree branches from `HEAD`, so uncommitted code is invisible to the stages.
- **Stage inputs per mode.** A new project's `input.md` is unchanged. An existing project's says "This is an existing
  project", lists what to read in the code, and replaces goals and write descriptions: intake describes what exists
  (`## What exists`) and treats the idea as what to build next; requirements has FRs only for new behaviour and a
  `## Existing behaviour` section without FR ids; architecture documents the current stack and layout, gives decisions
  already in the code their own ADR with `Status: existing`, and makes `commands` make targets that call the project's
  real scripts (the pipeline runs `make check` and the step settings allow make targets); the test strategy starts from
  the existing test setup; the design describes the UI's current tokens and installed libraries and prototypes only new
  or changed screens; the backlog has no product setup task: its first task, "Connect the project to Forge", adds those
  make targets and the e2e evidence helper without changing how the app behaves (the person chose this over making the
  pipeline read `project.yaml` commands, which would change every project's contract and permissions). Each `forge-def-*` agent has one block for this mode.
- **Design without screens.** In existing mode the design may have no prototype screen when `components.md` has a
  line `No screen changes: <why>` (a reason is required). Without that line, or in new mode, the prototype still needs
  at least one screen. Tokens and the component inventory are checked as before.
- **Design without a UI.** In existing mode, when `project.yaml`'s `platforms` include no UI platform (`web`, `mobile`,
  `android`, `ios`, `desktop`, compared case-insensitively), as for a CLI or an API, the design may be only
  `components.md` with a line `No UI: <why>` (the reason on the same line, bold allowed, as for `No screen changes:`).
  It then needs no `tokens.json`, no `## <Component>` section and no prototype screen, and the stage's summary is
  "no UI". A project with a UI platform, or a new project, gets the full design check whatever `components.md` says.
- **The project's files are its own.** In existing mode Forge never overwrites them: it appends the `.gitignore` lines
  it needs that are missing (leaving the rest of the file as it is), and writes `.semgrep/forge.yml` and the generic
  `repo-conventions` skill only when absent; a project with a `.claude/skills/repo-conventions/` folder keeps it. New
  mode writes them as before.

## Consequences

- An existing project's definition PR adds `.factory/` and, at most, the files it lacked; reviewing it shows only
  additions to the project's own files.
- Validators other than the design's do not know the mode: an existing project's FRs still need `Source:` lines and
  Given/Then criteria, and every FR still needs a task.
- An existing project without any UI platform writes no tokens or component inventory, only the `No UI:` line. The
  rule trusts `platforms` as the intake wrote it: a project that lists none counts as having no UI, and the person
  reviewing the stage is the check on a wrong list.

## Addendum (2026-12-05): setting up a new project from the panel

Starting a new project no longer requires an existing repository. In new mode `begin` validates everything first, then
creates the missing last folder, initialises git with a README and the first commit, optionally marks the folder trusted
in Claude Code, and optionally creates the GitHub repository with gh (private or public, chosen per project). Trust is
written only when the person asks, and only for a folder Forge created in that request or one that was completely
empty: Forge never trusts code it did not set up. The config file is changed atomically with every other key kept.
Existing mode keeps its rules: an existing git repository with its code committed. The folder browser lists
directories only, behind the local token.
