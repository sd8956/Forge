# New and existing projects

Objective: start a new project from anywhere in the panel, and bring a project that already has code into Forge with the same guided definition, documenting what exists instead of designing from scratch. Branch `feat/new-and-existing-projects`. Delivery: one PR unless over budget (ask-on-risk). Test runner: vitest + Playwright.

## Specs

- S1 (proposal accepted, L1) A direct "+ New project" entry in the project picker leads to the "Define a new project" form whatever project is selected. Today the form only shows on the Definition page when the selected project has no definition of its own.
- S2 (proposal accepted, L1) An "existing project" mode for the definition, quoted as proposed: "intake y architecture leen el código y documentan lo que hay (stack, comandos, estructura, ADRs implícitos); requirements cubre solo lo nuevo que querés construir; el backlog arranca desde el estado actual, sin una tarea de setup."
- S3 (proposal) In existing mode `project.yaml` commands map to the project's real scripts, and files Forge writes into the project (`.gitignore`, Semgrep rules, `repo-conventions`) never overwrite the project's own.

## Tasks

| ID | Specs | Route | Status | Commit |
| --- | --- | --- | --- | --- |
| T1 | S1 | delegated (context backstop) | pending | |
| T2 | S2, S3 | delegated (context backstop) | pending | |

## Log

- L1 (2026-12-05) User: "Si falta esa funcionalidad para proyectos existentes, pero por ejemplo como tengo forge ahora mismo como inicio un nuevo proyecto desde la interfaz?" then, on the proposal of a "+ New project" entry and an existing-project mode: "si, agrega ambos".
