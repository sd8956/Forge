import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { STATE_FILE, type E2eState } from "./global-setup.js";

const state = JSON.parse(readFileSync(STATE_FILE, "utf8")) as E2eState;
const shots = join(import.meta.dirname, "..", "..", "..", ".forge-e2e", "screenshots");

async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${state.url}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-forge-token": state.token, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return (await res.json()) as T;
}

async function login(page: Page) {
  const { url } = await api<{ url: string }>("/auth/login-link", {});
  await page.goto(url);
  await expect(page.getByRole("heading", { name: "Execution" })).toBeVisible();
}

test.describe.configure({ mode: "serial" });

test("asks for a login link without a session", async ({ page }) => {
  await page.goto(state.url);
  await expect(page.getByText("Open the login link")).toBeVisible();
});

test("adds a project from the empty panel", async ({ page }) => {
  const { url } = await api<{ url: string }>("/auth/login-link", {});
  await page.goto(url);
  await expect(page.getByRole("heading", { name: "Add a project" })).toBeVisible();
  await page.getByLabel("Repository path").fill(`${state.project}/missing`);
  await page.getByRole("button", { name: "Add project" }).click();
  await expect(page.getByRole("alert")).toContainText("Not a git repository");
  await page.getByLabel("Repository path").fill(state.project);
  await page.getByRole("button", { name: "Add project" }).click();
  await expect(page.getByRole("heading", { name: "Execution" })).toBeVisible();
  await page.getByRole("tab", { name: /Backlog/ }).click();
  await expect(page.getByText("Add and list todos")).toBeVisible();
});

test("shows a run moving across the board live, ending in Awaiting review", async ({ page }) => {
  // The panel never asks for resources that do not exist (such as a definition of a project defined by hand).
  const missing: string[] = [];
  page.on("response", (r) => {
    if (r.status() === 404) missing.push(r.url());
  });
  await login(page);
  await api("/runs", { projectPath: state.project, taskId: "TASK-001" });
  const card = page.getByTestId("run-card-TASK-001");
  await expect(card).toBeVisible();
  await page.getByRole("tab", { name: /Pull requests/ }).click();
  const prs = page.getByRole("tabpanel", { name: "Pull requests" });
  await expect(prs.getByTestId("pr-row-TASK-001")).toBeVisible({ timeout: 40_000 });
  await expect(prs.getByText("Awaiting review")).toBeVisible();
  await expect(prs.getByText("PR #7")).toBeVisible();
  // The card stays on the board, in the Review column.
  await expect(page.getByRole("region", { name: "Review" }).getByTestId("run-card-TASK-001")).toContainText("Awaiting review");
  await page.screenshot({ path: join(shots, "board.png"), fullPage: true });
  expect(missing).toEqual([]);
});

test("shows the pipeline, the evidence and the artifacts of a run", async ({ page }) => {
  await login(page);
  await page.getByRole("region", { name: "Review" }).getByTestId("run-card-TASK-001").click();
  await expect(page.getByRole("heading", { name: "Add and list todos" })).toBeVisible();
  await expect(page.getByText(/Covers FR-001, FR-002 · size S/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Pipeline" })).toBeVisible();
  for (const label of ["Plan + test plan", "Technical design", "Development", "Security", "E2E tests", "Code review", "Pull request"]) {
    await expect(page.locator(".timeline").getByText(label)).toBeVisible();
  }
  await page.getByRole("tab", { name: "Test plan and evidence" }).click();
  await expect(page.getByRole("cell", { name: "TC-01" })).toBeVisible();
  await expect(page.getByRole("row", { name: /TC-04/ }).getByText("Passed")).toBeVisible();
  await page.screenshot({ path: join(shots, "run-evidence.png"), fullPage: true });
  // A screenshot opens full size; the arrows move through every case's screenshots and Escape closes it.
  await page.getByRole("button", { name: "Enlarge the evidence of TC-01" }).click();
  const lightbox = page.getByRole("dialog", { name: "Evidence" });
  await expect(lightbox).toContainText("TC-01 · step 1 of 1 · 01-step.png");
  await page.keyboard.press("ArrowRight");
  await expect(lightbox).toContainText("TC-02 · step 1 of 1");
  await page.keyboard.press("Escape");
  await expect(lightbox).toBeHidden();

  await page.getByRole("tab", { name: "Artifacts" }).click();
  await page.getByRole("button", { name: "plan/1/output.md" }).click();
  await expect(page.getByRole("group", { name: "Fields" })).toContainText("plan");
  await expect(page.getByText("No blockers")).toBeVisible();
});

test("refuses to launch a task whose dependency is not merged", async ({ page }) => {
  await login(page);
  await page.getByRole("tab", { name: /Backlog/ }).click();
  await expect(page.getByText("Waits for TASK-001 merge")).toBeVisible();
  await page.getByRole("button", { name: "Launch TASK-002" }).click();
  await expect(page.getByRole("alert")).toContainText("TASK-002 depends on TASK-001, which is not merged into main yet");
});

test("watches a live session read-only, takes control explicitly, and cancels the run", async ({ page }) => {
  await login(page);
  await page.getByRole("tab", { name: /Backlog/ }).click();
  await page.getByRole("button", { name: "Launch TASK-003" }).click();
  const card = page.getByRole("region", { name: "Plan + test plan" }).getByTestId("run-card-TASK-003");
  await expect(card).toBeVisible();
  await card.click();
  await expect(page.getByTestId("terminal")).toContainText("fake claude ready: plan attempt 1", { timeout: 20_000 });
  await expect(page.getByText("read-only")).toBeVisible();
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "Take control" }).click();
  await expect(page.getByText("you have control")).toBeVisible();
  await expect(page.getByTestId("terminal")).toContainText("fake claude ready");
  await page.screenshot({ path: join(shots, "terminal.png"), fullPage: true });
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByText("Run cancelled.")).toBeVisible();
});

test("shows what a blocked step asks and continues with the person's answer", async ({ page }) => {
  await login(page);
  await page.getByRole("tab", { name: /Backlog/ }).click();
  await page.getByRole("button", { name: "Launch TASK-003" }).click();
  const card = page.getByRole("region", { name: "Plan + test plan" }).getByTestId("run-card-TASK-003");
  await expect(card).toContainText("Needs your decision", { timeout: 20_000 });
  await card.click();
  const decision = page.getByRole("region", { name: "Your decision" });
  await expect(decision).toContainText("Plan + test plan needs your decision");
  await expect(decision).toContainText("Fake plan attempt 2: blocked");
  await decision.getByLabel("Your answer").fill("Accept the exception, on this route only.");
  await page.screenshot({ path: join(shots, "decision.png"), fullPage: true });
  await decision.getByRole("button", { name: "Answer and continue" }).click();
  await expect(decision).toBeHidden();
  await expect(page.getByTestId("terminal")).toContainText("fake claude ready: plan attempt 3", { timeout: 20_000 });
  await expect(page.getByRole("region", { name: "Decisions" })).toContainText("Accept the exception, on this route only.");
  await page.screenshot({ path: join(shots, "decision-made.png"), fullPage: true });
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByText("Run cancelled.")).toBeVisible();
});

test("answers a review comment and shows the thread as answered", async ({ page }) => {
  await login(page);
  const gh = JSON.parse(readFileSync(state.ghState, "utf8")) as { prs: Record<string, { comments: unknown[] }> };
  gh.prs["7"]?.comments.push({ id: 51, login: "sd8956", body: "Please rename createTodo", path: "src/server.js", line: 3, url: "https://github.com/example/demo-project/pull/7#discussion_r51" });
  writeFileSync(state.ghState, JSON.stringify(gh));
  await page.getByRole("tab", { name: /Pull requests/ }).click();
  await expect(page.getByRole("tabpanel", { name: "Pull requests" }).getByText(/review round 1/)).toBeVisible({ timeout: 40_000 });
  await page.getByRole("region", { name: "Review" }).getByTestId("run-card-TASK-001").click();
  await page.getByRole("tab", { name: "Review" }).click();
  await expect(page.getByRole("row", { name: /review_comment:51/ }).getByText("Answered")).toBeVisible();
  await expect(page.locator(".timeline").getByText("Review fix")).toBeVisible();
  await page.screenshot({ path: join(shots, "review.png"), fullPage: true });
});

/** Calls one tool of the orchestrator's `factory` MCP server, as the orchestrator session would. */
async function orchestratorTool(projectId: string, name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; content: { text: string }[] }> {
  const res = await fetch(`${state.url}/mcp/orchestrator/${projectId}`, {
    method: "POST",
    headers: { "x-forge-token": state.token, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return ((await res.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result;
}

test("approves a proposed plan in the panel, shows why it waits, and pauses and resumes the queue", async ({ page }) => {
  await login(page);
  const projects = await api<{ id: string; repoPath: string }[]>("/projects");
  const projectId = projects.find((p) => p.repoPath === state.project)!.id;
  await page.getByRole("button", { name: "Pause queue" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Queue paused." })).toBeVisible();

  // A long module list, like real plans have, must not squeeze the title.
  const modules = ["package.json", "pnpm-lock.yaml", "tsconfig.json", "tsconfig.server.json", "eslint.config.js", "playwright.config.ts", "vitest.config.ts", "Makefile", "src/server/platform/app.ts", "src/server/main.ts", "src/web", "test/e2e", "test/unit/support"];
  const proposed = await orchestratorTool(projectId, "propose_plan", { rationale: "Health endpoint on its own", waves: [{ tasks: [{ id: "TASK-003", modules: ["src/server", ...modules] }] }] });
  expect(proposed.isError).toBeFalsy();
  const plan = page.getByRole("region", { name: "Proposed plan" });
  await expect(plan.getByTestId("plan-task-TASK-003")).toContainText("src/server");
  const title = await plan.getByTestId("plan-task-TASK-003").getByText("Health endpoint").boundingBox();
  expect(title?.width ?? 0).toBeGreaterThan(150);
  await expect(plan.getByText("Wave 1")).toBeVisible();
  await page.screenshot({ path: join(shots, "plan.png"), fullPage: true });
  await plan.getByRole("button", { name: "Approve plan" }).click();
  await expect(plan).toBeHidden();

  await page.getByRole("tab", { name: /Queued/ }).click();
  const queued = page.getByRole("tabpanel", { name: "Queued" });
  await expect(queued.getByTestId("queued-TASK-003")).toContainText("Queue paused: Paused by a person");
  await page.getByRole("button", { name: "Resume queue" }).click();
  await expect(page.getByRole("region", { name: "Plan + test plan" }).getByTestId("run-card-TASK-003")).toBeVisible({ timeout: 20_000 });
  await expect(queued.getByText("Nothing queued.")).toBeVisible();
  await expect(page.getByTestId("active-sessions")).toHaveText("1");
});

test("shows the usage window the status line reports", async ({ page }) => {
  await login(page);
  await expect(page.getByTestId("usage-percent")).toHaveText("—");
  const resetsAt = Math.floor(Date.now() / 1000) + 2 * 3600 + 14 * 60 + 30;
  await fetch(`${state.url}/hooks/usage`, {
    method: "POST",
    headers: { "x-forge-token": state.token, "content-type": "application/json" },
    body: JSON.stringify({ rate_limits: { five_hour: { used_percentage: 62, resets_at: resetsAt } } }),
  });
  await page.reload();
  await expect(page.getByTestId("usage-percent")).toHaveText("62%");
  await expect(page.getByText("Resets in 2 h 14 min")).toBeVisible();
});

test("opens the orchestrator from Launch tasks and types into its session", async ({ page }) => {
  await login(page);
  await page.getByRole("button", { name: "Launch tasks" }).click();
  const pane = page.getByRole("region", { name: "Orchestrator" });
  await expect(pane.getByText("Connected")).toBeVisible();
  await expect(pane.getByTestId("orchestrator-terminal")).toContainText("fake claude ready", { timeout: 20_000 });
  await pane.getByLabel("Message the orchestrator").fill("plan the remaining tasks");
  await pane.getByRole("button", { name: "Send" }).click();
  await expect(pane.getByLabel("Message the orchestrator")).toHaveValue("");
  await expect
    .poll(() => readFileSync(join(state.root, "trace.jsonl"), "utf8").includes("plan the remaining tasks"), { timeout: 10_000 })
    .toBe(true);
  await page.screenshot({ path: join(shots, "orchestrator.png"), fullPage: true });
  await pane.getByRole("button", { name: "Stop" }).click();
  await expect(pane).toBeHidden();
});

test("defines a new project stage by stage: changes, an isolated prototype approved screen by screen, and the definition PR", async ({ page }) => {
  test.setTimeout(120_000);
  await login(page);
  // A project without a definition shows the form on its Definition page...
  await page.getByRole("link", { name: "Definition" }).click();
  await expect(page.getByRole("heading", { name: "Define a new project" })).toBeVisible();
  // ...and "+ New project" in the picker opens it from any page, whatever project is selected.
  await page.getByRole("link", { name: "Execution" }).click();
  await page.getByRole("button", { name: /^Project/ }).click();
  await page.getByRole("option", { name: "+ New project" }).click();
  await expect(page).toHaveURL(/#\/definition\/new$/);
  // The folder browser: a new folder is created and selected, and Forge says what it would set up there.
  await page.getByLabel("Repository path").fill(state.root);
  await page.getByRole("button", { name: "Browse" }).click();
  const browser = page.getByRole("region", { name: "Folder browser" });
  await expect(browser.getByRole("option", { name: "newapp", exact: true })).toBeVisible();
  await browser.getByRole("button", { name: "New folder" }).click();
  await browser.getByLabel("New folder name").fill("other-app");
  await browser.getByRole("button", { name: "Create" }).click();
  await expect(page.getByLabel("Repository path")).toHaveValue(join(state.root, "other-app"));
  await expect(page.getByRole("checkbox", { name: "Trust this folder in Claude Code" })).toBeChecked();
  await expect(page.getByRole("list", { name: "What Forge will do" })).toContainText("Run git init (branch main)");
  // Then back up, into the empty clone, and use it.
  await page.getByRole("button", { name: "Browse" }).click();
  await browser.getByRole("button", { name: "Parent folder" }).click();
  await browser.getByRole("option", { name: "newapp", exact: true }).click();
  await expect(browser.getByTestId("folder-browser-path")).toHaveText(state.newApp);
  await browser.getByRole("button", { name: "Use this folder" }).click();
  await expect(page.getByLabel("Repository path")).toHaveValue(state.newApp);
  await expect(page.getByRole("checkbox", { name: "Trust this folder in Claude Code" })).toHaveCount(0);
  await page.getByLabel("The idea, in your words").fill("A link shortener for a small team: paste a URL, get a short link.");
  // An empty clone has no code: Forge suggests a new project.
  await expect(page.getByText("The repository has no code yet")).toBeVisible();
  await expect(page.getByRole("radio", { name: "New project" })).toBeChecked();
  await page.getByRole("button", { name: "Start the definition" }).click();
  await expect(page.getByRole("heading", { name: "Definition" })).toBeVisible();
  await expect(page.getByTestId("definition-mode")).toHaveText("New project");

  const gate = page.getByRole("region", { name: "Gate" });
  const approve = async (stage: string) => {
    await expect(page.getByTestId(`stage-${stage}`)).toContainText("In review", { timeout: 20_000 });
    await gate.getByRole("button", { name: "Approve and continue" }).click();
    await expect(page.getByTestId(`stage-${stage}`)).not.toContainText("In review");
  };

  // Intake: ask for a change, and the relaunched session takes it into account.
  await expect(page.getByTestId("stage-intake")).toContainText("In review", { timeout: 20_000 });
  await expect(page.getByTestId("definition-document")).toContainText("A link shortener for a small team");
  await gate.getByRole("button", { name: "Request changes" }).click();
  await gate.getByLabel("What should change").fill("Say it is web only");
  await gate.getByRole("button", { name: "Send the changes" }).click();
  await expect(page.getByTestId("definition-document")).toContainText("Changed after review: Say it is web only", { timeout: 20_000 });
  await approve("intake");
  await expect(page.getByTestId("stage-intake")).toContainText("shortener · web");
  await expect(page.getByLabel(".factory files")).toContainText("✓ intake.md");

  for (const stage of ["requirements", "architecture", "test_strategy"]) await approve(stage);

  await expect(page.getByTestId("stage-design")).toContainText("In review", { timeout: 20_000 });
  // The design gate opens on the prototype, on the first screen to approve.
  await expect(page.getByRole("tab", { name: "Prototype" })).toHaveAttribute("aria-selected", "true");
  const frame = page.frameLocator('iframe[title="Prototype index.html"]');
  await expect(frame.getByRole("heading", { name: "Shorten a link" })).toBeVisible();
  const iframe = page.locator('iframe[title="Prototype index.html"]');
  await expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
  // Its scripts run, but in an opaque origin: it cannot reach the panel.
  const inner = page.frames().find((f) => f.url().includes("/prototype/index.html"));
  if (!inner) throw new Error("prototype frame not found");
  // Expressions as strings: they run inside the frame, and the e2e tsconfig has no DOM types.
  expect(await inner.evaluate("document.title")).toBe("prototype ran");
  expect(await inner.evaluate("(() => { try { return window.parent.document.title; } catch { return 'blocked'; } })()")).toBe("blocked");
  await page.screenshot({ path: join(shots, "definition.png"), fullPage: true });

  // Asking for a change reloads the open prototype by itself once the new session rewrites it.
  await expect(frame.getByText("Design attempt 1")).toBeVisible();
  await gate.getByRole("button", { name: "Request changes" }).click();
  await gate.getByLabel("What should change").fill("Make the form wider");
  await gate.getByRole("button", { name: "Send the changes" }).click();
  await expect(page.getByTestId("stage-design")).toContainText("In review", { timeout: 20_000 });
  await expect(page.frameLocator('iframe[title="Prototype index.html"]').getByText("Design attempt 2")).toBeVisible({ timeout: 20_000 });

  // The stage waits for every screen: the gate says so and leads back to the prototype from another tab.
  const approveStage = gate.getByRole("button", { name: "Approve and continue" });
  await expect(approveStage).toBeDisabled();
  await expect(gate).toContainText("Approve every screen first: 0 of 2 approved.");
  await page.getByRole("tab", { name: "components.md" }).click();
  await gate.getByRole("button", { name: "Review the screens" }).click();
  // Anywhere on the chip selects the screen, not only its text.
  const screens = page.getByRole("group", { name: "Screens" });
  await screens.getByRole("button", { name: /stats\.html/ }).click({ position: { x: 3, y: 3 } });
  await expect(page.locator('iframe[title="Prototype stats.html"]')).toBeVisible();
  await screens.getByRole("button", { name: /index\.html/ }).click({ position: { x: 3, y: 3 } });
  await page.getByRole("button", { name: "Approve screen index.html" }).click();
  // Approving one shows the next one to approve.
  await expect(page.locator('iframe[title="Prototype stats.html"]')).toBeVisible();
  await expect(page.getByText("1 of 2 screens approved")).toBeVisible();
  await expect(approveStage).toBeDisabled();
  await page.screenshot({ path: join(shots, "design-gate.png"), fullPage: true });
  await page.getByRole("button", { name: "Approve screen stats.html" }).click();
  await expect(page.getByText("2 of 2 screens approved")).toBeVisible();
  await approve("design");
  await expect(page.getByTestId("stage-backlog")).toContainText("In review", { timeout: 20_000 });
  // Tabs follow the order the stages wrote them.
  const tabs = await page.getByRole("tab").allTextContents();
  expect(tabs.slice(-2)).toEqual(["Prototype", "backlog"]);
  await approve("backlog");
  await expect(page.getByRole("link", { name: "Definition PR" })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("Definition approved.")).toBeVisible();

  // The person merges the PR on GitHub; Forge notices, pulls main into the clone and says so.
  const prNumber = (await page.getByRole("link", { name: "Definition PR" }).getAttribute("href"))!.split("/").at(-1)!;
  execFileSync("git", ["-C", `${state.newApp}-origin.git`, "update-ref", "refs/heads/main", "refs/heads/forge/definition"]);
  const gh = JSON.parse(readFileSync(state.ghState, "utf8")) as { prs: Record<string, { state: string }> };
  gh.prs[prNumber]!.state = "MERGED";
  writeFileSync(state.ghState, JSON.stringify(gh));
  await expect(page.getByText("Definition merged.")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("link", { name: "Plan the backlog in Execution" })).toBeVisible();
});

test("shows what the steps saved in Engram, filtered by task or step, with a link to the run", async ({ page }) => {
  await login(page);
  await page.getByRole("link", { name: "Memory" }).click();
  await expect(page.getByRole("heading", { name: "Memory" })).toBeVisible();
  const list = page.getByRole("region", { name: "Memories" }).or(page.getByLabel("Memories"));
  await expect(list.getByText("Todo store seam")).toBeVisible();
  await expect(list.getByText("E2E evidence layout")).toBeVisible();
  await page.getByLabel("Task or step").fill("TASK-001/review");
  await expect(list.getByText("Reviewers ask for addTodo naming")).toBeVisible();
  await expect(list.getByText("Todo store seam")).toBeHidden();
  await list.getByText("Reviewers ask for addTodo naming").click();
  await expect(page.getByText("Rename createTodo to addTodo.")).toBeVisible();
  await page.getByRole("link", { name: "Open the run of TASK-001" }).click();
  await expect(page.getByRole("heading", { name: "Add and list todos" })).toBeVisible();
  await page.goBack();
  await page.getByLabel("Task or step").fill("");
  await page.getByLabel("Search").fill("evidence");
  await expect(list.getByText("E2E evidence layout")).toBeVisible();
  await expect(list.getByText("Todo store seam")).toBeHidden();
  await page.screenshot({ path: join(shots, "memory.png"), fullPage: true });
});

test("changes Forge's limits and authentication in Settings, and shows the project's settings from project.yaml", async ({ page }) => {
  await login(page);
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  const limits = page.getByRole("region", { name: "Sessions and usage" });
  await limits.getByLabel("Max sessions").fill("2");
  await limits.getByRole("button", { name: "Save" }).click();
  await expect(limits.getByRole("status")).toHaveText("Saved.");

  const auth = page.getByRole("region", { name: "Claude authentication" });
  await auth.getByLabel("Anthropic API key").fill("sk-ant-api03-e2e-ABCDEFGHIJKLMNOPQRSTUVWXYZ-wxyz");
  await auth.getByRole("button", { name: "Save key" }).click();
  await expect(auth.getByTestId("api-key-status")).toHaveText("Key ending in wxyz");
  // The choice is the backend's state: the radio turns on once the backend confirms it.
  await auth.getByRole("radio", { name: "API key" }).click();
  await expect(auth.getByRole("radio", { name: "API key" })).toBeChecked();
  await expect(auth.getByRole("status")).toHaveText("Sessions use the API key.");
  await auth.getByRole("button", { name: "Remove key" }).click();
  await expect(auth.getByRole("alert")).toHaveText("Switch back to the subscription before removing the key in use");
  await auth.getByRole("radio", { name: "Subscription" }).click();
  await expect(auth.getByRole("radio", { name: "Subscription" })).toBeChecked();
  await auth.getByRole("button", { name: "Remove key" }).click();
  await expect(auth.getByTestId("api-key-status")).toHaveText("No API key saved.");

  const projectSettings = page.getByRole("region", { name: "Project settings" });
  await expect(projectSettings).toContainText(".factory/project.yaml");
  await expect(projectSettings).toContainText("auto");
  // Each command on its own row, its name apart from the command.
  await expect(projectSettings.getByRole("table", { name: "Commands" }).getByRole("row", { name: "check make check" })).toBeVisible();
  await page.screenshot({ path: join(shots, "settings.png"), fullPage: true });

  // The project buttons run the commands set here (a harmless program in the e2e).
  const apps = page.getByRole("region", { name: "Apps" });
  await apps.getByLabel("Editor command").fill("/usr/bin/true");
  await apps.getByLabel("File manager command").fill("/usr/bin/true");
  await apps.getByRole("button", { name: "Save" }).click();
  await expect(apps.getByRole("status")).toHaveText("Saved.");
  // Opening shows no message; a command that cannot start says why.
  await page.getByRole("button", { name: "Open in editor" }).click();
  await page.getByRole("button", { name: "Open folder" }).click();
  await expect(page.locator(".project-actions").getByRole("alert")).toHaveCount(0);
  await apps.getByLabel("Editor command").fill("forge-no-such-editor");
  await apps.getByRole("button", { name: "Save" }).click();
  await page.getByRole("button", { name: "Open in editor" }).click();
  await expect(page.locator(".project-actions").getByRole("alert")).toContainText("Could not start forge-no-such-editor");
});

test("shows Forge's version and checks for an update now", async ({ page }) => {
  await login(page);
  await page.getByRole("link", { name: "Settings" }).click();
  const updates = page.getByRole("region", { name: "Forge updates" });
  await expect(updates).toContainText("e2e forge version");
  await expect(updates).toContainText("Not checked yet.");
  await expect(updates).toContainText("FORGE_SELF_UPDATE_MS overrides this setting: automatic checks are off.");
  await updates.getByRole("button", { name: "Check now" }).click();
  await expect(updates.getByTestId("update-outcome")).toContainText("Up to date.");
  await expect(updates).toContainText("main is up to date with origin/main.");
  await expect(updates.getByRole("alert")).toHaveCount(0);
});

test("opens the project console from any page, talks to it, and stops it", async ({ page }) => {
  // The web font arrives after the terminal opened, as on a slow network: the terminal must measure it again.
  await page.route("**/fonts.gstatic.com/**", async (route) => {
    await new Promise((r) => setTimeout(r, 1_500));
    await route.continue().catch(() => undefined);
  });
  await login(page);
  await page.getByRole("link", { name: "Memory" }).click();
  await page.getByRole("button", { name: "Console" }).click();
  const drawer = page.getByRole("region", { name: "Console" });
  await expect(drawer).toContainText("Claude Code on demo-project");
  await drawer.getByRole("button", { name: "Start console" }).click();
  await expect(drawer.getByTestId("console-terminal")).toContainText("fake claude ready", { timeout: 20_000 });
  // The person types straight into the terminal, which has the focus when the console opens.
  await expect(drawer.getByLabel("Ask the console")).toHaveCount(0);
  await page.keyboard.type("why is TASK-002 blocked?");
  await page.keyboard.press("Enter");
  // Keystrokes reach the session in chunks; join what the fake claude received.
  const typed = () =>
    readFileSync(join(state.root, "trace.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { type: string; data?: string })
      .filter((t) => t.type === "stdin")
      .map((t) => t.data ?? "")
      .join("");
  await expect.poll(typed, { timeout: 10_000 }).toContain("why is TASK-002 blocked?");
  // Selecting with the mouse copies to the clipboard: tmux selects, then hands the text over (OSC 52).
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate("navigator.clipboard.writeText('')");
  const screenBox = await drawer.locator(".xterm-screen").boundingBox();
  if (!screenBox) throw new Error("no terminal screen");
  const firstRow = screenBox.y + 6;
  await page.mouse.move(screenBox.x + 2, firstRow);
  await page.mouse.down();
  await page.mouse.move(screenBox.x + 90, firstRow, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate<string>("navigator.clipboard.readText()")).toContain("fake claude");
  // The wheel must not scroll the panel's own copy of the screen (tmux keeps the history).
  await drawer.getByTestId("console-terminal").hover();
  await page.mouse.wheel(0, -600);
  await page.mouse.wheel(0, -600);
  expect(await drawer.locator(".xterm-viewport").evaluate((el: { scrollHeight: number; clientHeight: number }) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  await expect(drawer.getByTestId("console-terminal")).toContainText("fake claude ready");
  // Dragging the top edge up makes the console taller, and tmux gets the new size.
  await page.evaluate("document.fonts.load('13px \\\"JetBrains Mono\\\"')");
  await page.waitForTimeout(300);
  const rows = () => Number(execFileSync("tmux", ["-L", state.socket, "list-clients", "-F", "#{session_name} #{client_height}"], { encoding: "utf8" }).split("\n").find((l) => l.startsWith("forge-console-"))?.split(" ")[1]);
  const before = { box: (await drawer.getByTestId("console-terminal").boundingBox())?.height ?? 0, rows: rows() };
  const handle = drawer.getByRole("separator", { name: "Resize the console" });
  const edge = await handle.boundingBox();
  if (!edge) throw new Error("no resize handle");
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2, edge.y - 150, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await drawer.getByTestId("console-terminal").boundingBox())?.height ?? 0).toBeGreaterThan(before.box + 100);
  await expect.poll(rows).toBeGreaterThan(before.rows + 5);
  // The keyboard works too: the arrows shrink and grow it.
  const tall = (await drawer.getByTestId("console-terminal").boundingBox())?.height ?? 0;
  await handle.focus();
  await page.keyboard.press("ArrowDown");
  await expect.poll(async () => (await drawer.getByTestId("console-terminal").boundingBox())?.height ?? 0).toBeLessThan(tall);
  await page.screenshot({ path: join(shots, "console.png"), fullPage: true });
  await drawer.getByRole("button", { name: "Stop" }).click();
  await expect(drawer.getByRole("button", { name: "Start console" })).toBeVisible();
  await drawer.getByRole("button", { name: "Close the console" }).click();
  await expect(drawer).toBeHidden();
});

test("adds tasks to a defined project through a Quick change request, from its gate to the queue on the board", async ({ page }) => {
  test.setTimeout(90_000);
  await login(page);
  const definition = page.getByRole("region", { name: "Definition", exact: true });
  // The Definition column appears only with an open change request.
  await expect(definition).toHaveCount(0);
  await page.getByRole("tab", { name: /Backlog/ }).click();
  await page.getByRole("tabpanel", { name: "Backlog" }).getByRole("button", { name: "+ Add tasks" }).click();
  await expect(page).toHaveURL(/#\/changes\/new$/);
  await expect(page.getByText("One or two tasks without new screens → Quick. New screens or more tasks → Staged.")).toBeVisible();
  // An empty request never reaches the backend.
  await page.getByRole("button", { name: "Start the change request" }).click();
  await expect(page.getByRole("alert")).toHaveText("Describe what you want to add.");
  await page.getByLabel("What do you want to add?").fill("Export the todos as a CSV file. One button on the list.");
  await page.getByRole("radio", { name: "Quick" }).check();
  await page.getByRole("button", { name: "Start the change request" }).click();
  await expect(page).toHaveURL(/#\/changes\/1$/);
  await expect(page.getByRole("heading", { name: "CR-001 · Export the todos as a CSV file" })).toBeFocused();

  // One Quick stage: the session writes the new FR and task, then waits at the gate, which opens on the new tasks.
  await expect(page.getByTestId("stage-change")).toContainText("In review", { timeout: 20_000 });
  await expect(page.getByRole("tab", { name: "New tasks" })).toHaveAttribute("aria-selected", "true");
  const newTasks = page.getByTestId("new-tasks");
  await newTasks.getByRole("button", { name: /TASK-004.*Export the todos as CSV/ }).click();
  await expect(newTasks).toContainText("A button that downloads the list.");
  await page.screenshot({ path: join(shots, "change-new-tasks.png"), fullPage: true });
  await page.getByRole("tab", { name: "New requirements" }).click();
  await expect(page.getByTestId("new-requirements").getByRole("heading", { name: /^FR-\d+ · Export the todos$/ })).toBeVisible();
  await expect(page.getByTestId("new-requirements").getByRole("article")).toHaveCount(1);
  await page.getByRole("tab", { name: "CR-001.md" }).click();
  await expect(page.getByTestId("change-document")).toContainText("Export the todos as a CSV file. One button on the list.");

  // Meanwhile the board shows the request first, waiting for the person.
  await page.getByRole("link", { name: "Execution" }).click();
  const card = definition.getByTestId("change-card-CR-001");
  await expect(card).toContainText("Requirements and tasks · waiting for your review");
  await page.screenshot({ path: join(shots, "change-on-board.png"), fullPage: true });

  // Only one request is open at a time: a second one is refused, with a link to the first.
  await page.getByRole("button", { name: "+ Add tasks" }).first().click();
  await page.getByLabel("What do you want to add?").fill("Sort the todos by name");
  await page.getByRole("button", { name: "Start the change request" }).click();
  await expect(page.getByRole("alert")).toContainText("CR-001");
  await page.getByRole("alert").getByRole("link", { name: "Open CR-001" }).click();

  // The last approval goes back to Execution; Forge merges the pull request and queues the new task.
  const gate = page.getByRole("region", { name: "Gate" });
  await expect(gate).toContainText("Approving opens the pull request");
  await gate.getByRole("button", { name: "Approve and continue" }).click();
  await expect(page).toHaveURL(/#\/$/, { timeout: 20_000 });
  await expect(page.getByRole("heading", { name: "Execution" })).toBeVisible();
  // TASK-001 is not merged yet, so the new task waits for it in the Queued column.
  const queued = page.getByRole("region", { name: "Queued", exact: true }).getByTestId("queued-card-TASK-004");
  await expect(queued).toContainText("TASK-001", { timeout: 30_000 });
  await expect(definition).toHaveCount(0);
  await page.screenshot({ path: join(shots, "change-queued.png"), fullPage: true });

  // The Definition page keeps the merged request, and its page says where the tasks are.
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Definition" }).click();
  const row = page.getByRole("region", { name: "Change requests" }).getByTestId("change-row-CR-001");
  await expect(row).toContainText("Merged");
  await page.screenshot({ path: join(shots, "change-list.png") });
  await row.click();
  await expect(page.getByText("Merged: its tasks are in Execution.")).toBeVisible();
  await expect(page.getByTestId("stage-change")).toContainText("1 new FR");
  await page.screenshot({ path: join(shots, "change-request.png"), fullPage: true });
});
