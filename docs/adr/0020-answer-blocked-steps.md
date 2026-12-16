# ADR 0020 — A person answers a blocked step in the panel

- Status: accepted
- Date: 2026-12-16
- Extends: ADR 0005 (a blocked step puts the run in `needs_human`).

## Context

The design step of a real task stopped because the approved task needed a 256 KB body and the project's ADR-0004 allows
4 KB. Stopping was right, but the panel showed only `blocked:design`: not the question, and no place to answer. Resume
ran the step again with the same input, so it would have stopped again. The person asked to see and do all of it from
the panel.

## Decision

- The task page shows what the step asks (its summary, as text, with links to its files) and takes a written answer.
  `POST /runs/:id/resume` accepts `answer`; `forge resume --answer` does the same. A step that used up its attempts
  shows the same card.
- The answer is stored in the run's `resume` transition, so it is recorded exactly when the run goes on. An answer
  nobody would read (a live session, a run that is not waiting) is refused.
- Every later step of the run gets it in `input.md`, under "Decisions by the person". **It wins over the task and the
  project documents.** It never changes a step's tools or permissions.
- Development updates the documents an answer contradicts, in the task's branch, so the person sees the change in the
  pull request. This is the one case where it edits `.factory/` outside its output directory.
- Change requests now read the ADRs and the threat model, and a task that needs an exception names it.

## Consequences

- An answer belongs to its run: cancelling and launching the task again asks again.
- The agent decides whether a document contradicts an answer; the pull request is where a person checks it.
