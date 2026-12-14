import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { loadPipeline } from "../src/pipeline/pipeline.js";
import { agentPermissionMode } from "../src/steps/agent-file.js";
import { FIXTURE, PLUGIN } from "./helpers.js";

interface Settings {
  permissions: { allow: string[]; deny: string[] };
  attribution?: { commit?: string; pr?: string };
  hooks: Record<string, { matcher?: string; hooks: { type: string; url: string; headers: Record<string, string> }[] }[]>;
}

const agentText = (name: string) => readFileSync(join(PLUGIN, "agents", `${name}.md`), "utf8");
const skillText = (name: string) => readFileSync(join(PLUGIN, "skills", name, "SKILL.md"), "utf8");
const forgeJson = (rel: string) => JSON.parse(readFileSync(join(PLUGIN, "forge", rel), "utf8")) as Settings;
/** Splits a `tools` list on the commas outside parentheses, so `Agent(a, b)` stays one entry. */
const toolsOf = (frontmatter: { tools: string }) => frontmatter.tools.split(/,(?![^(]*\))/).map((t) => t.trim());
const REVIEW_SUBAGENTS = ["risk", "resilience", "readability", "reliability", "refuter"].map((sub) => `forge:forge-review-${sub}`);
// Built-in subagent types of Claude Code 2.1.337 that the code reviewer must never start (general-purpose can write).
const BUILT_IN_SUBAGENTS = ["general-purpose", "Explore", "Plan", "claude", "statusline-setup", "web-fetch", "claude-code-guide"];

// The fixture has no pipeline of its own, so this is Forge's default.
const pipeline = loadPipeline(FIXTURE, PLUGIN);
const steps = [...pipeline.steps, ...(pipeline.review ? [pipeline.review.fix] : [])].map((step) => {
  const settings = forgeJson(step.settings);
  const agent = agentText(step.agent);
  const frontmatter = parse(/^---\n([\s\S]*?)\n---/.exec(agent)?.[1] ?? "") as { tools: string; skills: string[] };
  return { step, settings, frontmatter };
});

describe("forge plugin contract", () => {
  it("is a Claude Code plugin named forge, and the fixture project keeps only its own files", () => {
    expect(JSON.parse(readFileSync(join(PLUGIN, ".claude-plugin", "plugin.json"), "utf8"))).toMatchObject({ name: "forge" });
    expect(readdirSync(join(PLUGIN, "skills"))).not.toContain("repo-conventions");
    expect(readdirSync(join(FIXTURE, ".claude"))).toEqual(["skills"]);
    expect(readdirSync(join(FIXTURE, ".claude", "skills"))).toEqual(["repo-conventions"]);
    for (const path of ["pipeline.yaml", "steps", "orchestrator.settings.json"]) expect(existsSync(join(FIXTURE, ".factory", path)), path).toBe(false);
  });

  it("gives every agent the Skill tool and no MCP server of its own (Engram comes per session)", () => {
    for (const file of readdirSync(join(PLUGIN, "agents"))) {
      const frontmatter = parse(/^---\n([\s\S]*?)\n---/.exec(readFileSync(join(PLUGIN, "agents", file), "utf8"))?.[1] ?? "") as { tools: string; mcpServers?: unknown };
      expect(toolsOf(frontmatter), file).toContain("Skill");
      expect(frontmatter.mcpServers, file).toBeUndefined();
    }
  });

  it.each(steps.map((s) => [s.step.id, s] as const))("%s: may load skills without a prompt", (_id, { settings }) => {
    expect(settings.permissions.allow).toContain("Skill");
  });

  it("defines the review loop and who may trigger it", () => {
    expect(pipeline.review).toMatchObject({ max_rounds: 3, fix: { id: "review_fix", agent: "forge-review-fixer" }, then: ["security", "e2e", "code_review", "pr"] });
  });

  it("reviews the code after e2e and before the PR, with read-only lens subagents and one refuter", () => {
    expect(pipeline.steps.map((s) => s.id)).toEqual(["plan", "design", "development", "security", "e2e", "code_review", "pr"]);
    const review = steps.find((s) => s.step.id === "code_review");
    expect(review?.step).toMatchObject({ agent: "forge-code-reviewer", exit: { requires: ["code-review.md"], review_clean: true }, on_fail: { goto: "development" } });
    expect(toolsOf(review!.frontmatter)).toEqual(expect.arrayContaining(["Write", `Agent(${REVIEW_SUBAGENTS.join(", ")})`]));
    expect(review?.frontmatter.tools).not.toContain("Edit");
    expect(review?.frontmatter.skills).toContain("forge:code-review");
    expect(review?.settings.permissions.allow).toContain("Agent");
    expect(review?.settings.permissions.deny).toEqual(expect.arrayContaining(["Bash(git commit:*)", "Bash(git push:*)"]));
    for (const sub of ["risk", "resilience", "readability", "reliability", "refuter"]) {
      const frontmatter = parse(/^---\n([\s\S]*?)\n---/.exec(agentText(`forge-review-${sub}`))?.[1] ?? "") as { tools: string };
      expect(toolsOf(frontmatter), sub).toEqual(["Read", "Grep", "Glob", "Bash", "Skill"]);
    }
    const skill = skillText("code-review");
    expect(parse(/^---\n([\s\S]*?)\n---/.exec(skill)?.[1] ?? "")).toMatchObject({ name: "code-review" });
    // Plugin subagents are namespaced, so the reviewer launches them as forge:<name>.
    expect(skill).toContain("`forge:forge-review-<lens>`");
    expect(agentText("forge-code-reviewer")).toContain("`forge:forge-review-refuter`");
  });

  it("lets the code reviewer start only Forge's review subagents, never a built-in one that can write", () => {
    const review = steps.find((s) => s.step.id === "code_review")!;
    // `Agent(<types>)` in the agent's tools is an allow-list Claude Code enforces (verified on 2.1.337): any other
    // type fails with "Agent type '<type>' not found". A bare `Agent` would allow every type.
    const agentTools = toolsOf(review.frontmatter).filter((t) => /^Agent\b/.test(t));
    expect(agentTools).toEqual([`Agent(${REVIEW_SUBAGENTS.join(", ")})`]);
    // An allow rule for `Agent(<type>)` does not restrict (the Agent tool needs no permission), but deny rules do.
    expect(review.settings.permissions.deny).toEqual(expect.arrayContaining(BUILT_IN_SUBAGENTS.map((type) => `Agent(${type})`)));
    expect(review.settings.permissions.deny.filter((r) => REVIEW_SUBAGENTS.some((sub) => r.includes(sub)))).toEqual([]);
  });

  it("lets review_fix reply on threads and nothing else on the GitHub API", () => {
    const fixer = steps.find((s) => s.step.id === "review_fix");
    expect(fixer?.settings.permissions.allow).toEqual(
      expect.arrayContaining(["Bash(gh api -X POST repos/*/pulls/*/comments/*/replies -F body=@*)", "Bash(gh api -X POST repos/*/issues/*/comments -F body=@*)"]),
    );
    // A prefix rule ending in ":*" needs a space after it, so it never matched these calls (verified on 2.1.322).
    expect(fixer?.settings.permissions.allow.some((r) => r.startsWith("Bash(gh api -X POST repos/:"))).toBe(false);
  });

  it("lets review_fix merge the base branch to resolve a conflict, never rebase or force push", () => {
    const fixer = steps.find((s) => s.step.id === "review_fix");
    expect(fixer?.settings.permissions.allow).toEqual(expect.arrayContaining(["Bash(git fetch origin *)", "Bash(git merge origin/*)"]));
    expect(fixer?.settings.permissions.deny).toEqual(expect.arrayContaining(["Bash(git push --force:*)", "Bash(git push -f:*)"]));
    expect(skillText("pr-thread-reply")).toContain("conflict:<head>@<base>");
  });

  it("lets the pr step look up an existing PR and development run the e2e suite without a prompt", () => {
    expect(steps.find((s) => s.step.id === "pr")?.settings.permissions.allow).toContain("Bash(gh pr list:*)");
    expect(steps.find((s) => s.step.id === "development")?.settings.permissions.allow).toContain("Bash(make e2e:*)");
  });

  it("names Forge's skills with the forge: prefix, so a project's stale copy of a skill is never the one loaded", () => {
    // Projects defined before the plugin keep un-namespaced copies of these skills in .claude/skills.
    const ours = readdirSync(join(PLUGIN, "skills"));
    const texts = [
      ...readdirSync(join(PLUGIN, "agents")).map((f) => [`agents/${f}`, readFileSync(join(PLUGIN, "agents", f), "utf8")]),
      ...ours.map((name) => [`skills/${name}/SKILL.md`, skillText(name)]),
    ];
    const bare = texts.flatMap(([file, text]) => {
      const body = text!.replace(/^---\n[\s\S]*?\n---/, "");
      const frontmatterSkills = (parse(/^---\n([\s\S]*?)\n---/.exec(text!)?.[1] ?? "") as { skills?: string[] }).skills ?? [];
      return [
        ...ours.filter((name) => new RegExp(`(?<![\\w:-])\`${name}\``).test(body)).map((name) => `${file}: \`${name}\``),
        ...frontmatterSkills.filter((name) => ours.includes(name)).map((name) => `${file} frontmatter: ${name}`),
      ];
    });
    expect(bare).toEqual([]);
  });

  it("has agent files whose frontmatter parses and names the file", () => {
    for (const file of readdirSync(join(PLUGIN, "agents"))) {
      const text = readFileSync(join(PLUGIN, "agents", file), "utf8");
      const frontmatter = parse(/^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "") as { name: string; description: string };
      expect(frontmatter.name).toBe(file.replace(/\.md$/, ""));
      expect(typeof frontmatter.description).toBe("string");
    }
  });

  it("gives definition stages write tools and the factory server, no Bash, and no Stop hook so they can ask the person", () => {
    // `change` is the Quick stage of a change request; it runs with the same tools and settings.
    for (const stage of ["intake", "requirements", "architecture", "test-strategy", "design", "backlog", "change"]) {
      const frontmatter = parse(/^---\n([\s\S]*?)\n---/.exec(agentText(`forge-def-${stage}`))?.[1] ?? "") as { tools: string; permissionMode: string };
      expect(toolsOf(frontmatter)).toEqual(["Read", "Grep", "Glob", "Write", "Edit", "Skill", "mcp__factory"]);
      expect(frontmatter.permissionMode).toBe("acceptEdits");
    }
    // The Staged stages run the definition agents in change mode; the Quick agent proposes Staged when it is not small.
    for (const stage of ["requirements", "design", "backlog"]) expect(agentText(`forge-def-${stage}`)).toContain("When input.md says this is a change request");
    expect(agentText("forge-def-change")).toContain("escalate:");
    const settings = forgeJson("steps/definition.settings.json");
    expect(settings.hooks.Stop).toBeUndefined();
    expect(settings.hooks.PreToolUse?.[0]?.matcher).toContain("Write");
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(["Bash(git commit:*)", "Bash(git push:*)", "Bash(gh:*)"]));
  });

  it("lets the e2e step run Maestro flows with evidence for mobile projects", () => {
    const tester = agentText("forge-tester");
    const frontmatter = parse(/^---\n([\s\S]*?)\n---/.exec(tester)?.[1] ?? "") as { skills: string[] };
    expect(frontmatter.skills).toEqual(expect.arrayContaining(["forge:playwright-evidence", "forge:maestro-evidence", "forge:evidence-manifest"]));
    const skill = skillText("maestro-evidence");
    expect(parse(/^---\n([\s\S]*?)\n---/.exec(skill)?.[1] ?? "")).toMatchObject({ name: "maestro-evidence" });
    expect(skill).toContain("takeScreenshot");
    expect(skill).toContain("evidence/manifest.json");
  });

  it("gives the orchestrator read-only tools and the factory MCP server, never Bash or writes", () => {
    const frontmatter = parse(/^---\n([\s\S]*?)\n---/.exec(agentText("forge-orchestrator"))?.[1] ?? "") as { tools: string };
    expect(toolsOf(frontmatter)).toEqual(["Read", "Grep", "Glob", "Skill", "mcp__factory"]);
    const settings = forgeJson("orchestrator.settings.json");
    expect(settings.permissions.allow).toEqual(["mcp__factory", "Skill"]);
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit", "WebFetch", "Agent", "Read(/{{FORGE_HOME}}/**)"]));
  });

  it("lets the pr step update an existing PR without a prompt", () => {
    const pr = steps.find((s) => s.step.id === "pr");
    expect(pr?.settings.permissions.allow).toEqual(expect.arrayContaining(["Bash(gh pr create:*)", "Bash(gh pr edit:*)"]));
  });

  it.each(steps.map((s) => [s.step.id, s] as const))("%s: can never merge a PR", (_id, { settings }) => {
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(["Bash(gh pr merge:*)", "Bash(gh api -X PUT:*)"]));
  });

  it.each(steps.map((s) => [s.step.id, s] as const))("%s: sees and calls the factory and Engram MCP tools without a prompt", (_id, { settings, frontmatter }) => {
    expect(toolsOf(frontmatter)).toEqual(expect.arrayContaining(["mcp__factory", "mcp__engram"]));
    expect(settings.permissions.allow).toEqual(expect.arrayContaining(["mcp__factory", "mcp__engram"]));
  });

  it.each(steps.map((s) => [s.step.id, s] as const))("%s: sends every lifecycle hook to the backend over HTTP with the token", (_id, { settings }) => {
    expect(Object.keys(settings.hooks).sort()).toEqual(["Notification", "PostToolUse", "PreToolUse", "SessionEnd", "Stop", "UserPromptSubmit"]);
    for (const groups of Object.values(settings.hooks)) {
      for (const hook of groups.flatMap((g) => g.hooks)) {
        expect(hook.type).toBe("http");
        expect(hook.url.startsWith("{{FORGE_URL}}/hooks/")).toBe(true);
        expect(hook.headers["x-forge-token"]).toBe("{{FORGE_TOKEN}}");
      }
    }
    expect(settings.hooks.Notification?.[0]?.matcher).toBe("permission_prompt|idle_prompt");
    expect(settings.hooks.PreToolUse?.[0]?.matcher).toBe("Bash|Read|Write|Edit|MultiEdit|Glob|Grep");
    expect(settings.hooks.PostToolUse?.[0]?.matcher).toBeUndefined();
  });

  it.each(steps.map((s) => [s.step.id, s] as const))("%s: commits and PRs carry no AI attribution", (_id, { settings }) => {
    expect(settings.attribution).toEqual({ commit: "", pr: "" });
  });

  it.each(steps.map((s) => [s.step.id, s] as const))("%s: runs with acceptEdits and the step protocol skill", (_id, { step, frontmatter }) => {
    expect(agentPermissionMode(PLUGIN, step.agent)).toBe("acceptEdits");
    expect(frontmatter.skills).toContain("forge:forge-step-protocol");
  });
});
