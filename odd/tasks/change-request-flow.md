# Change request flow

Objective: make a change request clear from the first gate to its tasks running on the board. Branch `feat/change-request-flow` (on top of `feat/add-tasks-header`, PR #25). Delivery: ask-on-risk. Test runner: vitest + Playwright.

## Specs

- S1 Requirements gate (L1): "En el paso de requerimientos me deja aquí y no me es claro que agrego". The gate opened on `components.md`. Each gate opens on what its stage produced: Requirements on a view of only the new requirements (assumptions marked), UI design on the Prototype, Backlog and Quick on the new tasks. The whole documents stay available as tabs.
- S2 UI design gate (L1): "el boton de aprobar pantalla no resalta mucho ... ese [Approve and continue] deberia estar desactivado hasta que todo se apruebe y el boton de aprobar pantalla ser mas visible"; "solo puedo hacer click en el texto de la pantalla no en todo el boton al rededor"; "deberia dejarme en prototipo". Also applies to the project definition's design gate (same component).
- S3 After the last approval (L1): "quiero que me lleve a la pantalla principal y ver la tarea en la linea de tiempo que tenemos para ver como se planea, se ejecuta, pasa a pr". The last approval goes to Execution. The board shows open change requests as cards in a first column "Definition" and queued tasks in a column "Queued"; each of the two columns appears only when it has cards.
- S4 Merge and queue (L2, accepted L3): "cuando aprobás el backlog, Forge abre el PR, lo mezcla él mismo y encola las tareas" in dependency order; they start when there is room; a paused queue holds them. Code PRs are still merged by a person. "Si GitHub no deja mezclarlo (rama protegida, conflicto o un check que falla), queda abierto y Execution te avisa que falta ese paso". The exception covers only these document PRs, after the person's approval in the panel.
- S5 (found, L4) Two requests defined at once took the same ids (CR-001 and CR-002 both FR-013.. and TASK-017..) and their PRs conflict. One change request is open per project at a time: starting another is refused, naming the open one. Requests already open when this ships are not touched.
- S6 (safety, derived from S4) Forge merges only what was approved: the PR head is the approved commit, and the diff only touches definition documents (`.factory/` requirements, backlog, changes, design, prototype). Anything else is left for the person. Never `--admin`, never bypass checks.

## API contract (shared types)

- `ChangeRequestView.newRequirements: { id, title, body, assumption: string | null }[]` and `newTasks: { id, title, size, covers: string[], dependsOn: string[] }[]`, computed against the base commit and still available after the merge.
- `ChangeRequestSummary.mergeBlocked: string | null`: why Forge could not merge the PR; null while waiting or when merged.
- `ChangeRequestSummary.needsPerson: boolean`: a gate in review, a proposed escalation, a failed stage or PR, or a blocked merge.
- `POST /projects/:id/changes/:number/merge` retries the merge now and returns the view.
- `POST /projects/:id/changes` while another request is open: 409 `change_refused`, message naming it.

## Tasks

| ID | Specs | Route | Status | Commit |
| --- | --- | --- | --- | --- |
| T1 | S4, S5, S6, contract (backend) | delegated (parallel with T2, disjoint surfaces) | implemented | bf94f2e |
| T2 | S1, S2, S3 (panel) | delegated (parallel with T1, disjoint surfaces) | implemented | 0e0d007 |
| T3 | ADR 0019, README | inline | done | see L5 |
| T4 | Rescue CR-002 in daily-tasks | inline, with the person | pending | |

Risk: item 2 (Forge merges PRs on its own), item 1 if a migration is needed.

## Log

- L1 (2026-12-16) User, with screenshots of CR-002: "Exacto el flujo no es tan claro: 1. En el paso de requerimientos me deja aquí y no me es claro que agrego 2. Luego en ui desing puedo facilmente ver el cambio en el prototipo aquí considero que esta bien, lo unico es que el boton de aprobar pantalla no resalta mucho entonces la primera vez intente ir directo al inferior de aprobar y continuar ese deberia estar desactivado hasta que todo se apruebe y el boton de aprobar pantalla ser mas visible, aqupi ademas solo puedo hacer click en el texto de la pantalla no en todo el boton al rededor, ademas ahora me dejo en componentes para revisar deberia dejarme en prototipo 3. cuando apruebo pasa a esta pesataña pero quiero que me lleve a la pantalla principal y ver la tarea en la linea de tiempo que tenemos para ver como se planea, se ejecuta, pasa a pr, etc. porque al salir no la veo"
- L2 (2026-12-16) Asked what happens to the tasks on merge; user: "pero esto necesita un pr para entrar en la cola?". Answered: the spec must be on main, a person merging it is not needed; proposed that Forge merges the document PR after the last approval.
- L3 (2026-12-16) User: "Si me parece bien así".
- L4 (2026-12-16) CR-001 (PR #21) and CR-002 (PR #22) of daily-tasks, both open, use the same FR and TASK ids and conflict in requirements, components, the prototype and the backlog.
- L5 (2026-12-16) T1 bf94f2e, T2 0e0d007. Added by the parent because S5 could lock a project: discard a request (session stopped, PR closed, branch and folder kept). Also: the merge is looked at ~16 s after the PR opens instead of at the next 120 s poll (no automated test: it would add the wait to the suite), and new NFRs are listed with the new requirements. Root cause of the flaky console e2e fixed (9fe9646): the terminal was not measured again when its web font loaded late. PRs opened before this ships (CR-001, CR-002) are not merged by polling.
- L6 (2026-12-16) Discard, sooner merge and NFRs: a7adafe; ADR and README: 90ab7a4. Independent verifier on 90ab7a4: S1, S2, S3, S5 met; S4 partly; S6 not met. Three blockers, fixed in one batch with a regression test each: (1) an approval committed all of `.factory/` but checked only its stage, so a later stage could change approved requirements or add a screen and Forge merged it; (2) tasks were queued by the approved ids, so a renumbered task was lost or someone else's was queued; (3) a discard during the last approval left its PR open. Also fixed from its advisories: a PR merged into another branch locked the project; a stop during a discard left the session running; a hung `gh` had no timeout. Not fixed: checks that GitHub lists late (ADR 0019). After a renumbering, the merged request's page still shows the approved ids.
- L7 (2026-12-16) Recheck of 9aa0336 by the same verifier: the three blockers are fixed, no new blocker. Its minor notes are closed: each stage may change only the files its gate shows (`TASK-xxx.md`, `design/*.md`, `design/tokens.json`, `prototype/*.html`), the panel shows `tokens.json`, `gh pr create` has a timeout, and the answer to an action already says whether the request needs the person. CR-001's PR #21 was merged by the person, so T4 (CR-002) can start.
- L8 (2026-12-16) Native review: the whole branch exceeds its context budget, so it covered 0e0d007..b6262b6 (678 lines; risk, resilience, reliability): approved and acknowledged, no blocker. Fixed from its advisories: a pull request GitHub created without answering is found again (retry and discard), and each request has its own early merge look. The rest of the branch was covered by the independent verifier only.
