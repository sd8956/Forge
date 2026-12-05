# ADR 0016 — Forge hands its agents and skills to every session, and updates itself

- Status: accepted
- Date: 2026-12-04
- Supersedes: ADR 0013 (template sync). Amends ADR 0009 (the definition no longer copies Forge's template into a project).

## Context

Every project kept its own copy of Forge's agents, skills, pipeline and step settings, and ADR 0013 kept those copies
current by opening a "chore: update Forge files" pull request in each project. The person runs many projects: "no
quiero tener que mezclar un pr a todos mis proyectos cada que haga un update en forge si tengo 100 proyectos sera
dificil de gestionar, prefiero que forge gestione los skills, agentes, etc. En la instalación de Forge y los use en lo
que tenga local, deberia tener un sistema de polling que actualice la instalación de forge con las cosas nuevas del
repo". The installation that updates itself is the development clone, updated only on `main` with no local changes.

A spike on Claude Code 2.1.337 showed that `--plugin-dir <dir>` loads a plugin for one session, that
`--agent forge:<name>` runs one of its agents, and that a skill listed in an agent's `skills:` frontmatter is not
preloaded in an `--agent` session: the agent loads it with the `Skill` tool.

## Decision

- **Forge's files are a plugin.** `plugin/` holds the agents, the skills, and under `plugin/forge/` the default
  `pipeline.yaml`, the step settings and the orchestrator settings. Every step, definition stage and orchestrator session
  starts with `--plugin-dir <plugin> --agent forge:<agent>` and keeps `--setting-sources project`. Every agent has the
  `Skill` tool, and prompts name Forge's skills `forge:<skill>`.
- **Projects keep only what is theirs:** `.factory/` (the definition) and the `repo-conventions` skill, plus the Semgrep
  rules and `.gitignore` written when the project is defined. A project's own `.factory/pipeline.yaml` or
  `.factory/steps/<step>.settings.json` overrides Forge's, but only when the project changed it: a copy identical to any
  version in Forge's git history (left by the old template copy or template sync, renames followed) is ignored, so those
  projects follow Forge's updates. Old copies of agents and skills in a project are never the ones run, because Forge's
  are namespaced `forge:`.
- **Engram per session.** Agents no longer declare the Engram MCP server with a project name; each session's MCP config
  adds `engram` with the project's memory name next to `factory`.
- **One version per session.** Each launch copies the plugin into Forge home under a content hash
  (`.forge/plugins/<id>/`, once per version) and the session runs from that copy, so an update or a local edit never
  changes a skill in the middle of a step. The step's launch event records the version (`id`, `commit`, `dirty`). The 20
  most recent copies are kept, never one a live step uses.
- **Forge updates itself.** Every 10 minutes (Settings, or `FORGE_SELF_UPDATE_MS` in milliseconds, digits only: any other
  value turns automatic checks off and the status shows them off; 0 turns them off), "Check now" in Settings
  and `forge update check`: when the clone is on `main`, has no local changes and is behind `origin/main`, Forge
  fast-forwards, runs `pnpm install --frozen-lockfile` and `pnpm build:web`, boots the new backend once as a smoke test,
  and restarts `forge.service` (tmux step sessions survive). The boot check runs `cli.ts serve` from the clone on a fresh
  empty home in a temporary directory, a free port and a throwaway tmux socket, without the service's systemd variables,
  and waits up to 60 s for `/health`. It writes a random token into that home first, and only counts the answer when a
  route behind the token opens with it and refuses without it, so another process that took the port cannot pass for
  the new backend; a backend that exits with `EADDRINUSE` (the port was taken between picking and binding it) gets one
  more try on another port. Then it stops the backend's whole process group (SIGTERM, then SIGKILL after 5 s while any
  member is alive, whether or not the backend itself already exited) and removes its home and tmux server. On an empty
  database it proves that the code imports and the server starts, not that migrations work on existing data. A failed
  install, build or boot check rolls back to the previous commit with `git reset --keep`, restores the old dependencies
  and panel, records `update_failed` (for the boot check, that the new backend did not start and the last 12 lines of its output,
  led by its first error line when those lines miss it)
  and does not restart; automatic checks then wait for a new commit on `origin/main` (`waiting_for_fix`) instead of retrying the same
  one, while "Check now" retries it. On another branch, with local changes or ahead of `origin/main` it only records why
  it skipped. When the code on disk is newer than the running process (no systemd), the status says a restart is needed
  until it happens.
- Template sync, its timer, its routes and `forge template sync` are removed.

## Consequences

- A Forge change reaches every project through `main`, without a pull request per project; the version a step ran with
  is recorded on the step instead of in the project's history.
- A project customizes a pipeline or step settings file by editing its copy in `.factory/`; it cannot customize Forge's
  agents or skills, only add its own skills.
- Recognizing old copies needs Forge's git history; a shallow clone of Forge treats every old copy as customized (CI
  fetches the full history).
- Untracked files in the development clone that git does not ignore block the self-update, as local changes.
- Two projects running the same task id at the same time share a tmux session name (pre-existing, unrelated).
