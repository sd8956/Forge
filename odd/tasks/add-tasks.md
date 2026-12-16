# Add tasks to a defined project

Objective: let the person add new requirements and tasks to a project whose definition is already merged, through numbered change requests that reuse the definition flow (agent session, approval gate, validators, PR, merge detection). Branch `feat/add-tasks`. Delivery: ask-on-risk (forecast over 400 lines). Test runner: vitest + Playwright.

## Specs

- S1 User (L1): "tambien nos falta una forma de agregar nuevas tareas a un proyecto existente". Next feature recorded on 2026-12-04: "add tasks to a defined project with hybrid approval (small → one gate, large → staged)". User (L2, 2026-12-13): "si".
- S2 (proposal accepted, L2) A "+ Add tasks" button in the Board's Backlog tab opens a form: the request in the person's words and a choice of path, "Quick" (one session writes the new FRs and tasks, one approval) or "Staged" (requirements → design, optional and skippable with no screen changes → backlog, one approval each). Each request is a numbered change request (CR-001, CR-002…) saved verbatim in `.factory/changes/CR-xxx.md`; every new FR's `Source:` line quotes it.
- S3 (L3) Who chooses the path: "Vos, y el agente escala": the person chooses, with guidance (one or two tasks without new screens → Quick); in Quick, if the agent sees new screens or more than 3 tasks, it stops and proposes switching to Staged, which the person accepts or declines.
- S4 (proposal) What exists on main is untouched: validators know the FR and TASK ids already on the base branch, refuse edits to them, require new ids to continue the numbering, require every new FR to be covered by a new task, and let a new task depend on merged tasks. Summaries count only the new items.
- S5 (proposal) Each change request has its own branch and worktree (`forge/change-001`, `.worktrees/change-001`) and opens a PR "docs: CR-001 <title>"; once merged, its tasks appear in the Backlog with their Launch button. Several change requests may exist over time; the project's original definition record is not touched.

## Tasks

| ID | Specs | Route | Status | Commit |
| --- | --- | --- | --- | --- |
| T1 | S2, S3, S4, S5 (backend) | delegated (context backstop) | done (verifier: no blockers; escalation fix) | 6618f1a, d844fb6 |
| T2 | S2, S3 (panel) | delegated (context backstop) | done (gentle-ai review approved; fixes) | 3d7fce1, 10245ab |
| T3 | S1-S5 (ADR, README) | inline | done (docs: structural readback) | see L5 |

- T1: `change_request` tables and migration; per-request stage list (Quick: one `change` stage; Staged: requirements, design, backlog); `begin`/start/approve/request changes/retry/escalate; branch and worktree per request; `.factory/changes/CR-xxx.md`; baseline-aware validators; stage contracts and a `forge-def-change` agent for the Quick path, change-mode paragraphs for the requirements, design and backlog agents; routes; PR and merge detection.
- T2: "+ Add tasks" in the Backlog tab, the form with the path choice and guidance, a change request page reusing the definition session, documents and gate, the escalation choice, and the list of change requests.
- T3: ADR 0018 and README.

Risk: item 1 (a migration adding tables).

## Log

- L1 (2026-12-04) User: "tambien nos falta una forma de agregar nuevas tareas a un proyecto existente".
- L2 (2026-12-13) User: "si" (start the add-tasks feature). Explorer map: the definition allows one per project (`definition` PK projectId, `begin` refuses a defined project), fixed six stages, fixed branch `forge/definition`, whole-file validators that cannot tell new items from old, and existing-mode backlog forcing a "Connect the project to Forge" TASK-001. Proposal of change requests with Quick and Staged paths.
- L3 (2026-12-13) User on who picks the path: "Vos, y el agente escala".
- L4 T1 (6618f1a): tables `change_request`/`change_request_stage` (migration 0009, additive, upgrade-tested), `nextChangeStage` and request-status transitions in `src/domain/change-request.ts`, shared `startStageSession` for definitions and change requests, `def_change` kind + `forge-def-change` agent, baseline validators (`validateChangeStage`), escalation via `report_stage` blocked + `escalate: {reason}`, routes under `/projects/:id/changes`. Writer decisions: existing FRs are frozen (checked unchanged, not re-validated against intake: hand-written fixtures have no `Source:` lines); projects defined by hand (project.yaml, no definition record) may take change requests; editing `.factory/changes/CR-NNN.md` fails the report; `.factory/runs/` added to `.git/info/exclude`. 701 tests, 15 e2e.
- L5 (2026-12-13) Verifier on T1: no blockers (migration upgrade kept every row; validators, escalation, PR and merge probed); advisory fixed: a failed git cleanup on accept is now refused (d844fb6). T2 panel (3d7fce1): StageFlow shared with the definition page. gentle-ai: the whole change (5004 lines) exceeded the reviewers' budget; user chose "Revisar solo el panel"; panel review (readability, reliability) approved, fixed: silent screen-approval failure, stale poll overwriting an action's view, double-click on PR retry, Board list key (10245ab). T3: ADR 0018, README. Open: a merged request keeps its local branch; a Quick session that reports blocked without escalating leaves its files (same as definitions).
