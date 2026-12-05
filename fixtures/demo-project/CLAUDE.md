# demo-project

A tiny todo web app (Node, no runtime dependencies) used to exercise the Forge pipeline.

- Project definition lives in `.factory/`: requirements, architecture, test strategy, threat model and
  backlog. The pipeline and the per-step settings are Forge's defaults; a `.factory/pipeline.yaml` or
  `.factory/steps/<step>.settings.json` here would override them.
- Pipeline steps run as Forge's `forge:forge-*` agents, from the Forge plugin, and follow its
  `forge-step-protocol` skill.
- Code conventions: `.claude/skills/repo-conventions/SKILL.md`. Keep `make check` green.
- Step handoffs live in `.factory/runs/<TASK>/<step>/<attempt>/` and are never committed.
