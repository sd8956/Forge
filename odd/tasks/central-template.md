# Central template

Objective: Forge owns the agents, skills, step settings and default pipeline in its own installation and hands them to every session, instead of copying them into each project; the installation updates itself from its repository. Branch `feat/central-template`. Delivery: ask-on-risk (forecast over 400 lines). Test runner: vitest + Playwright.

## Specs

- S1 User (L1): "no quiero tener que mezclar un pr a todos mis proyectos cada que haga un update en forge si tengo 100 proyectos sera dificil de gestionar, prefiero que forge gestione los skills, agentes, etc. En la isntalación de Forge y los use en lo que tenga local".
- S2 User (L1): "deberia tener un sistema de polling que actualice la instalación de forge con las cosas nuevas del repo".
- S3 Installation (L2): the self-updating installation is "El mismo clon de desarrollo": the service keeps running from the development clone and updates itself only when it is on `main` with no local changes; on another branch it does not update.
- S4 (proposal accepted with S1-S3) Each session uses a fixed template version: the version current when it started, recorded with the step, so an update never changes a skill in the middle of a step.
- S5 (proposal) Projects keep only what is theirs: `.factory/` (definition, optionally their own `pipeline.yaml`) and their `repo-conventions` skill. Template sync PRs stop. Copies of Forge's files left in projects are ignored (the plugin's agents are namespaced `forge:`).
- S6 (proposal) An ADR replaces ADR 0013 and records why.

Assumption A1: the template keeps living in this repository (today `fixtures/demo-project/.claude` and `.factory/steps`), packaged as a Claude Code plugin passed with `--plugin-dir`.

## Tasks

| ID | Specs | Route | Status | Commit |
| --- | --- | --- | --- | --- |
| T1 | S1, S5 | delegated (context backstop) | done (verifier: S1 met, S5 met after B1 fix; gentle-ai review blocked: lens_context_budget_exceeded) | 8a6173f, 5ea4985, 3136866 |
| T2 | S4 | delegated (parallel with T3, disjoint surfaces) | done (verifier: S4 met; gentle-ai review approved) | 78fa58c |
| T3 | S2, S3 | delegated (parallel with T2, disjoint surfaces; parent wires app.ts) | done (verifier: S2, S3 met; gentle-ai review approved) | d584f4e |
| T4 | S6 | inline | done (docs: structural readback) | see L8 |

- T1: package agents, skills, step settings and the default pipeline as the `forge` plugin (`plugin/`); steps, definition stages and orchestrator launch with `--plugin-dir` and `--agent forge:<name>`; agents get the `Skill` tool; Engram moves from agent frontmatter to the per-session `--mcp-config` with the project's name; preflight and permission-mode reading come from the plugin; a project `pipeline.yaml` is optional, Forge's default otherwise; template sync PRs stop and new projects get only their own files.
- T2: snapshot the plugin per Forge commit under Forge home; each step launches with the snapshot current at its start and records its version.
- T3: self-update poller: on `main`, clean tree, behind `origin/main` → fast-forward, install, build, restart the service; otherwise skip and say why; panel shows the version and the last update.
- T4: ADR superseding 0013; docs and CLAUDE.md.

## Log

- L1 (2026-12-04) User: "no quiero tener que mezclar un pr a todos mis proyectos cada que haga un update en forge si tengo 100 proyectos sera dificil de gestionar, prefiero que forge gestione los skills, agentes, etc. En la isntalación de Forge y los use en lo que tenga local, deberia tener un sistema de polling que actualice la instalación de forge con las cosas nuevas del repo"
- L2 (2026-12-04) Installation choice: "El mismo clon de desarrollo".
- L3 Spike (Claude Code 2.1.337): `--plugin-dir <dir> --agent forge:probe --setting-sources project` runs a plugin agent; its skill loads only when the agent has the `Skill` tool. `skills:` frontmatter does not preload skills in an `--agent` main session, even for project-local skills today (Engram `forge/plugin-dir-spike`).
- L4 Agents name the project's Engram memory in their frontmatter (`renameMemoryProject` rewrites them per project); a shared plugin cannot, so Engram moves to the per-session `--mcp-config`. Moving the template breaks template sync and `copyTemplate`, so stopping them moves into T1.
- L5 T1 (8a6173f) by a bounded writer: `plugin/` (agents, skills, `forge/pipeline.yaml`, `forge/steps/`, orchestrator settings, semgrep rules copy), `--plugin-dir` + `--agent forge:<name>` for steps, stages and orchestrator, `Skill` tool everywhere, Engram in each session's mcp.json, preflight from the plugin, template sync and `forge template sync` removed, `writeProjectFiles` for new projects. Real Claude Code check listed `repo-conventions` and the nine `forge:*` skills. Parent: console prompt wording; fix 5ea4985: a project copy identical to any version in Forge's git history is not an override (daily-tasks has such copies, which would have frozen it). 487 tests, 14 e2e.
- L6 Independent verifier: S1 met, guards hold; blocker B1: prompts named Forge's skills bare, so a project's stale `.claude/skills` copy (loaded by `--setting-sources project`) could win. Fixed test-first in 3136866 (`forge:<skill>` everywhere). gentle-ai review START stopped with `lens_context_budget_exceeded` (119 files, the 41 renames count as delete+add); no authority created. Advisories: plugin outside git or shallow clone freezes old copies (no warning); README and ci.yml still mention template sync (T4); synchronous `git log` on first lookup; memory name fallback differs between runs and definition. 488 tests, 14 e2e.
- L7 (2026-12-04) User on the blocked T1 review: "Seguir con T2 y T3": T1 stays covered by the independent verifier; later tasks are reviewed one by one with T1's last commit as the base.
- L8 T2 (78fa58c): content-hashed snapshots in `.forge/plugins/<id>`, launch event records `{id, commit, dirty}`, keeps 20 never pruning live ones; `testConfig` keeps snapshots off. T3 (d584f4e): `src/update/` decision + service + runner, `selfUpdateMinutes` (default 10), `GET /forge/update`, `POST /forge/update/check`, Settings section, `forge update status|check`, rollback with `reset --keep`, restart via `systemctl --user --no-block`; parent wired app.ts/server.ts and set `FORGE_SELF_UPDATE_MS=0` in vitest. 524 tests, 15 e2e. T4: ADR 0016 (supersedes 0013), README, CLAUDE.md, ci.yml comment. Independent verifier running on T2+T3.
- L9 Verifier on T2+T3: no blockers; S2, S3, S4 met (scratch repos with a bare origin; real checkout untouched). gentle-ai review of 77005cd..HEAD (risk, resilience, reliability) approved with warnings. Fixing in a follow-up writer: orchestrator snapshot unprotected from pruning; a failed update retried every interval; empty interval saved as 0 and a stale override note in Settings; restart_needed hidden by a later up_to_date. Follow-ups (not fixed): no check that the new backend boots before restarting; `forge update check` holds one HTTP request through install and build; loose `FORGE_SELF_UPDATE_MS` parsing; INVOCATION_ID inherited by children.
- L10 Review fixes (21d1aa3, bounded writer): orchestrator snapshot counted as in use; `waiting_for_fix` after a failed update (manual check retries, new origin commit clears); Settings rejects empty/fractional intervals and refreshes the override note; status keeps `restartNeeded` while HEAD differs from the running commit. Parent: CSS colour and ADR 0016 text. Assess since 95fffdb: medium, under_budget. 534 tests, 15 e2e.
- L11 (2026-12-05) Follow-up: self-update boot check (branch feat/self-update-boot-check, 36b8acd + guard fix): boots the updated backend on an empty temp home, free port and throwaway tmux socket before restarting; rolls back on failure. Verifier: no blockers. gentle-ai four-lens review approved; fixed: a boot check that throws now rolls back. Open follow-ups: descendants survive when the leader exits on SIGTERM; free-port race; the 12-line tail can drop the error headline; a smoke backend orphaned if the service dies mid-check.
