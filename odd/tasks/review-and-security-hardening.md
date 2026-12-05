# Review and security hardening

Objective: close the optional improvements left from the template-quality and central-template features. Branch `feat/review-and-security-hardening`. Delivery: one PR unless over budget. Test runner: vitest + Playwright.

## Specs

User (L1): "haz las mejoras opcionales 2 a 5", referring to this list (quoted as proposed):

- S2 "Más archivos que hoy no reciben code review: `.claude/commands/`, `CLAUDE.md`, `.claude/hooks/` y `.mcp.json`, que también cambian el comportamiento de los agentes."
- S3 "Restringir los subagentes del code review a los revisores `forge:forge-review-*`, porque hoy puede lanzar cualquiera."
- S4 "Verificar en el backend que un hallazgo de seguridad marcado como \"ya existía\" realmente estaba en la base. Para dependencias se puede comprobar con el diff del lockfile."
- S5 "Proyectos existentes sin UI (una CLI o una API): hoy igual tienen que escribir tokens de diseño y al menos un componente."

- S6 User (L2): "al iniciar un nuevo poryecto no solo este la opción de darle un folder, que yo pueda elegir interactivamnete el folder y el haga el setup inicial de git y lo que haga falta". GitHub (L2): asked whether Forge also creates the GitHub repository, the user answered "Se podria elegi si hacerlo privado o publico?": a per-project choice of none, private or public. Proposal accepted with it: a folder browser in the panel (served by the local backend), create the folder, `git init` and an initial commit, and mark Claude Code trust only for a folder Forge just created, behind a visible checkbox.

## Tasks

| ID | Specs | Route | Status | Commit |
| --- | --- | --- | --- | --- |
| T1 | S2 | delegated, writer A (context backstop; parallel with B, disjoint surfaces) | pending | |
| T2 | S3 | delegated, writer A | pending | |
| T3 | S5 | delegated, writer A | pending | |
| T4 | S4 | delegated, writer B (parallel with A) | pending | |
| T5 | S6 | delegated, writer C (parallel with A and B, disjoint surfaces) | pending | |

## Log

- L1 (2026-12-05) User: "haz las mejoras opcionales 2 a 5".
- L2 (2026-12-05) User: "otra mejora que veo es que al iniciar un nuevo poryecto no solo este la opción de darle un folder, que yo pueda elegir interactivamnete el folder y el haga el setup inicial de git y lo que haga falta". On GitHub creation: "Se podria elegi si hacerlo privado o publico?"
