# ADR 0021 — The e2e step passes only when the project's whole suite does

- Status: accepted
- Date: 2026-12-16
- Amends: ADR 0004 (exit criteria of the e2e step and how a report is answered)

## Context

The e2e step proved the cases of its own task. In daily-tasks, TASK-020 added a field to an API answer and left an older
case that compares the whole answer failing. The e2e step never ran that case, the code review reported it as a WARNING
(it read the code and did not run it), the project has no CI, and the pull request was merged with a red suite. A task
could break something that worked and still reach the person as green.

Running a suite from a report also hit a limit. Measured on Claude Code 2.1.351 with a tool that answers late:

| Server answer | Result |
| --- | --- |
| JSON, 90 s or more | Claude Code gives up after 60 s |
| Stream without progress, 420 s | gives up after 300 s |
| Stream with a progress message every 15 s, 420 s | gets the answer |

`make check` had the same 60 s limit: the agent saw a timeout while the backend went on and closed the step.

## Decision

- **The backend runs the whole suite.** The e2e step's `exit` has `command: make e2e`, next to `all_cases_pass`. It runs
  when the step reports `done` and everything else is valid. While a case fails, also one that was there before, the
  report is refused with the output. The agent's word is not the proof.
- **Who fixes it.** The tester updates an older spec only when the task changes what it expects on purpose, and says so in
  `test-report.md`. When the app is wrong it reports `failed` and development fixes it. When the cause is neither, it
  reports `blocked` and the person decides. It never deletes, skips or loosens a case.
- **Its own evidence directory.** The suite runs with `EVIDENCE_DIR` set to a scratch directory that is removed
  afterwards, because older cases share ids (`TC-01`) with the task's.
- **Its own time.** The suite gets 30 minutes (`FORGE_SUITE_TIMEOUT_MS`) and the step 90. Other commands keep
  `FORGE_CHECK_TIMEOUT_MS` (10 minutes). It is not a `pipeline.yaml` option on purpose: during a self-update the running
  backend reads the new file before it restarts, and refuses every report while the file has a key it does not know.
- **Reports answer as a stream with progress** every 15 s, so a check of any length reaches the agent.
- **A check nobody waits for stops.** When the session goes away, the backend stops or the time is up, the command gets
  SIGINT, as with Ctrl+C, and SIGKILL 5 s later. Playwright runs the app's server in another process group, so killing
  the command outright left that server holding its port and the next report was refused. An interrupted check is
  recorded as `report_interrupted`, not as a refused report, and the agent can report again. A step's reports are checked
  one at a time, so a second suite never starts while the first is closing.
- The Stop hook does not run the suite: it takes longer than the hook waits.

## Consequences

- Every e2e step takes as long as the suite more, also after a fix: about 4 minutes in daily-tasks today, and growing with
  it.
- A suite that was already red on the base branch stops the next task until someone fixes it. That is intended.
- An unstable case can refuse a good task, at the cost of one more run of the suite. Seen while testing this: 1 of 329
  cases failed because Firefox crashed, and passed 10 of 10 times alone. The tester runs it alone, reports again and names
  it in `test-report.md`; after a second failure in the suite it reports `blocked`.
- Two tasks that pass alone can still break each other once merged. Only running the suite on the base branch after a
  merge would show it; that is not part of this decision.
- A project with its own `.factory/pipeline.yaml` keeps what that file says.
