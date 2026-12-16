# ADR 0019 — Forge merges an approved change request and queues its tasks

- Status: accepted
- Date: 2026-12-16
- Extends: ADR 0018 (change requests). Makes one exception to "a person merges every pull request".

## Context

The first real change requests showed that the flow stopped in an unclear place. After approving every stage in the
panel, the person had to find and merge a pull request with the same documents they had just approved, and then launch
the tasks; meanwhile Execution showed nothing. A run reads its task from the base branch, so the documents must be
merged, but nothing requires a person to do it. The person agreed: "Si me parece bien así".

Two requests defined at the same time also took the same numbers (both FR-013 and TASK-017), because both branched
from the same base, and their pull requests conflicted.

## Decision

- **Forge merges the change request's pull request** after the last approval in the panel, then queues its new tasks in
  dependency order. Only this pull request: code pull requests, and the first definition of a project, still wait for a
  person.
- **It merges only what was approved.** The pull request's head is the commit of the last approval
  (`--match-head-commit`), its base is the request's base branch, and it touches only `.factory/requirements.md`,
  `backlog/`, `changes/`, `design/` and `prototype/`: never step settings, the pipeline, agents or code. Checks must
  have passed. Forge never uses administrator rights or auto-merge.
- **Each stage changes only its own documents** (requirements; design and prototype; backlog), which are what its gate
  shows. Its session cannot write the others, and the report and the approval are refused when one of them changed, so
  no text is merged that the person did not see at its gate.
- **Anything else is left for the person**, with the reason, on the board and on the request's page, and a "Try the
  merge again" button. Pull requests approved before this decision are not merged until the person asks.
- **The merge and the queue change together**, in one transaction, so a restart neither loses nor repeats a task. A
  paused queue holds them. The tasks queued are the ones GitHub says the pull request added, so they are right even when
  the person renumbered them to solve a conflict.
- **One open change request per project.** Starting another is refused, naming the open one. A request the person no
  longer wants can be discarded: its session stops and its pull request closes; its branch and folder stay.
- **The panel follows the work.** Each gate opens on what its stage produced (the new requirements with assumptions
  first, the prototype, the new tasks). The design cannot be approved before its screens. The last approval goes to
  Execution, where open requests and queued tasks have their own columns.

## Consequences

- From the last approval, the next thing the person decides is a code pull request.
- Two changes cannot be defined in parallel in one project. Their tasks can still run in parallel.
- A check that GitHub lists more than about 15 s after the pull request opens is not waited for, unless the base branch
  requires it.
- A repository whose base branch requires a review keeps the manual merge: Forge reports it and waits.
