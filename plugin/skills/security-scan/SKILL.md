---
name: security-scan
description: Forge security step procedure. Run Semgrep, gitleaks and osv-scanner on the task branch, confirm or discard each finding with a command you ran, mark whether the task introduced it, and write security-report.md. Only critical or high findings the task introduced mean failed.
---

# Security scan

Scope: the changes of the task branch against its base (both named in `input.md`). Save raw tool output
in your output directory (`<out>` below) and cite it in the report.

## 1. Deterministic tools (always, in this order)

Use the literal **base commit** and output directory from `input.md`. Write each command with those
values typed in: no shell variables, no `$(...)`, no `cd`, no pipes. Commands built that way need no
permission prompt; anything else stops the pipeline until a person answers.

```bash
semgrep scan --config p/default --config .semgrep/forge.yml --metrics off --baseline-commit <base-commit> --json --output <out>/semgrep.json --quiet .
gitleaks git --log-opts=<base-commit>..HEAD --report-format json --report-path <out>/gitleaks.json --redact .
osv-scanner scan source --lockfile package-lock.json --format json --output-file <out>/osv.json
```

- `.semgrep/forge.yml` holds the project rules (for example reflected HTML in raw Node responses, which
  `p/default` misses). Registry packs alone are not enough: always review the diff yourself.
- gitleaks exits 1 when it finds leaks; that is a result, not an error.
- osv-scanner exits 1 when it finds vulnerabilities. Pass the lockfile explicitly: a task worktree lives
  under an ignored folder, so a recursive scan (`-r .`) finds nothing. If the project has no lockfile,
  record "no dependencies scanned".
- If a tool cannot run at all (missing, no network for Semgrep rules), report `blocked` and say which.
- Read the JSON reports with the Read tool, not with scripts.

## 2. Review

1. Read `git diff <base-commit>..HEAD` in full.
2. For every tool finding, decide **confirmed** or **discarded** with a one-line reason. Discard only with
   evidence (test file, unreachable code, false-positive pattern).
3. Review the diff yourself against every row of `.factory/threat-model.md` and the OWASP Top 10 (XSS,
   injection, path traversal, missing input limits, secrets, unsafe defaults). Add findings the tools
   missed.
4. **Prove it.** A finding is confirmed only with a command you ran and what it showed: the tool command
   and rule id for a tool hit; for a finding of your own, a test, a request or a one-line script against
   the real code that shows the problem. A finding you could not prove is listed as `unproven`: it is not
   counted and does not block.
5. **Origin.** Mark each confirmed finding `introduced` or `pre-existing`:
   - Semgrep (`--baseline-commit`) and gitleaks (`<base-commit>..HEAD`) report only what this branch adds:
     `introduced`.
   - osv-scanner reads the whole lockfile. A vulnerable package is `introduced` only when this branch adds
     it or changes its version (`git diff <base-commit>..HEAD -- package-lock.json`); otherwise it is
     `pre-existing`.
   - Your own findings are `introduced` when the vulnerable lines are in the diff, or when the diff newly
     exposes existing vulnerable code (a new route to it, a removed check). Otherwise `pre-existing`.
   Pre-existing findings are real but are not this task's to fix: list them for a follow-up.
   The backend checks every pre-existing finding against the base commit (section 5); mark one
   `pre-existing` only when you can name the lockfile entry or the unchanged line it sits on.

## 3. Severity

Use the threat model's "Severity if missing" column when a finding matches a row; otherwise:
critical (remote code execution, auth bypass, secret with write access), high (XSS, path traversal,
committed secret, known exploitable CVE), medium (missing limit, DoS vector, weak default), low (hardening).

## 4. `security-report.md`

```markdown
# Security report — <TASK> (attempt n)

Base: <sha> · Head: <sha> · Tools: semgrep <v>, gitleaks <v>, osv-scanner <v>

| # | Source | File:line | Severity | Origin | Verdict | Proof (command → result) | Reason |
| --- | --- | --- | --- | --- | --- | --- | --- |

## Threat model check
One line per threat-model row: mitigated, not affected, or finding #n.

## For development (only when failed)
Exactly what to change for each introduced critical or high finding, with the command that shows it.

## Follow-ups
Pre-existing findings, one line each, for a separate task.
```

## 5. Outcome

- `findings` in the frontmatter counts **confirmed, introduced** findings by severity (always required).
- `preexisting_findings` lists every confirmed pre-existing finding, one entry each, and `preexisting` counts
  that list by severity (the counts must match the list):

  ```yaml
  preexisting:
    critical: 0
    high: 1
    medium: 0
    low: 1
  preexisting_findings:
    - severity: high
      kind: dependency
      package: lodash
      version: 4.17.20
      lockfile: package-lock.json
      summary: CVE-2021-23337, command injection in template
    - severity: low
      kind: code
      location: src/server.js:12
      summary: Error responses include the stack trace
  ```

- The backend verifies each entry against the base commit before it accepts `done`:
  - `dependency`: `package` at exactly `version` must be an entry of `lockfile` at the base commit
    (`git show <base-commit>:<lockfile>`) and still be in the worktree's lockfile. A package the task added or
    whose version it changed is refused: count it in `findings`.
  - `code`: `location` is `path:line` as it reads in the worktree. The file must exist at the base commit and
    `git diff <base-commit>` must not touch that line (lines that only moved are fine). A line the task added or
    changed, or a file it added, is refused: count it in `findings`.
- Any introduced critical or high: status `failed`. The backend refuses `done` in that case.
- Otherwise `done`; medium and low, and every pre-existing finding, are listed for the PR.
