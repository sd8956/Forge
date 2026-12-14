# New and existing projects

Objective: start a new project from anywhere in the panel, and bring a project that already has code into Forge with the same guided definition, documenting what exists instead of designing from scratch. Branch `feat/new-and-existing-projects`. Delivery: one PR unless over budget (ask-on-risk). Test runner: vitest + Playwright.

## Specs

- S1 (proposal accepted, L1) A direct "+ New project" entry in the project picker leads to the "Define a new project" form whatever project is selected. Today the form only shows on the Definition page when the selected project has no definition of its own.
- S2 (proposal accepted, L1) An "existing project" mode for the definition, quoted as proposed: "intake y architecture leen el código y documentan lo que hay (stack, comandos, estructura, ADRs implícitos); requirements cubre solo lo nuevo que querés construir; el backlog arranca desde el estado actual, sin una tarea de setup."
- S3 (proposal, amended L2) In existing mode `project.yaml` commands are make targets that call the project's real scripts, added by the first task "Connect the project to Forge" (no product setup task), and files Forge writes into the project (`.gitignore`, Semgrep rules, `repo-conventions`) never overwrite the project's own.

## Tasks

| ID | Specs | Route | Status | Commit |
| --- | --- | --- | --- | --- |
| T1 | S1 | delegated (context backstop) | done (merged in PR #22) | f086930 |
| T2 | S2, S3 | delegated (context backstop) | done (merged in PR #22) | f086930, d81c279, 55b995d |

## Log

- L1 (2026-12-05) User: "Si falta esa funcionalidad para proyectos existentes, pero por ejemplo como tengo forge ahora mismo como inicio un nuevo proyecto desde la interfaz?" then, on the proposal of a "+ New project" entry and an existing-project mode: "si, agrega ambos".
- L2 (2026-12-05) Verifier: B1 the pipeline runs `make check` and step settings allow only make targets, so an existing project without a Makefile could not finish development; B2 uncommitted code accepted; B3 empty reason passed. B2/B3 fixed (d81c279). User on B1: "Tarea de integración": the first existing-mode task "Connect the project to Forge" adds make targets wrapping the real scripts and the e2e evidence helper, instead of making the pipeline read project.yaml commands.
