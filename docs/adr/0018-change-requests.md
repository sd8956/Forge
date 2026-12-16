# ADR 0018 — Change requests add tasks to a defined project

- Status: accepted
- Date: 2026-12-13
- Extends: ADR 0009 (the definition panel) and ADR 0017 (existing projects).

## Context

A project's definition runs once: `begin` refuses a project that already has `.factory/project.yaml`, a project has a
single definition record, the six stages are fixed, and the validators check whole files without knowing what was
already there. Adding a task meant writing an FR and a TASK file by hand and opening a pull request. The person asked
for "una forma de agregar nuevas tareas a un proyecto existente", with a quick path for small changes and stages for
larger ones, and chose who picks the path: "Vos, y el agente escala".

## Decision

- **Change requests.** "+ Add tasks", in the Execution page's header and its Backlog tab, starts a change request: CR-001, CR-002... per
  project, with its own records (`change_request`, `change_request_stage`; migration 0009 only adds tables), branch
  `forge/change-NNN` and worktree `.worktrees/change-NNN` from the base branch. The request is saved word for word in
  `.factory/changes/CR-NNN.md` and committed first. The project's definition record is never touched. A project defined
  by hand (it has `.factory/project.yaml` and no definition record) can take change requests; one still being defined
  cannot.
- **Two paths, chosen by the person.** Quick runs one `change` stage (agent `forge-def-change`) that writes the new FRs
  and tasks, with one approval. Staged runs requirements, design and backlog in change mode, each approved; design
  passes with the existing `No screen changes:` line. In Quick, when the agent sees new screens or more than three
  tasks it reports `blocked` with `escalate: { reason }` instead of writing; the person accepts (the request continues
  in Staged from requirements, the Quick session's files dropped) or declines (Quick runs again, told to continue).
- **What exists is frozen.** Change-mode validators get the base branch's `.factory` files: existing FRs, NFRs and
  tasks must stay byte-for-byte; new ids continue after the highest existing one; every new FR is covered by a new
  task; new tasks may depend on existing ones; a new FR's `Source:` quotes the request (`Source: change CR-NNN
  "<words>"`) or is an assumption; the request file cannot change. Existing FRs are not re-validated against the
  intake, because projects defined by hand have no `Source:` lines. Summaries count only new items.
- **One stage runner.** Definitions and change requests share one stage-session runner; change request sessions use
  task ids `CR-NNN` (step session names already carry a project key).
- **Pull request and merge.** The last approval opens "docs: CR-NNN <title>" with the request and the new items; a
  failed PR can be retried. Merge detection syncs the base branch and removes the worktree; the new tasks then appear
  in the Backlog, which reads `.factory/backlog` from the clone.

## Consequences

- Adding work to a defined project goes through the same approvals and validation as the definition, with a quick
  path for small changes.
- Existing requirements and tasks cannot be edited through a change request; changing them stays a manual edit.
- The local `forge/change-NNN` branch is kept after the merge, like `forge/definition`.
