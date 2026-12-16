import type {
  ChangePath,
  ChangeRequestStatus,
  ChangeRequestSummary,
  ChangeRequestView,
  ChangeStage,
  ChangeStageView,
  DefinitionMode,
  DefinitionModeSuggestion,
  DefinitionStage,
  DefinitionStageView,
  DefinitionView,
  FolderEntry,
  FolderListing,
  FolderStatus,
  GitHubVisibility,
  NewRequirement,
  NewTask,
  PlanView,
  ProjectSetupReport,
  QueueView,
  RunView,
  StepView,
} from "@forge/shared";

export type { ChangePath, ChangeRequestStatus, ChangeRequestSummary, ChangeRequestView, ChangeStage, ChangeStageView };
export type { DefinitionMode, DefinitionModeSuggestion, DefinitionStage, DefinitionStageView, DefinitionView, FolderEntry, FolderListing, FolderStatus, GitHubVisibility, NewRequirement, NewTask, PlanView, ProjectSetupReport, QueueView };

export class UnauthorizedError extends Error {}

export interface RunSummary extends RunView {
  latestStep: StepView | null;
}

export interface RunDetail extends RunView {
  task: { id: string; title: string; size: string | null; covers: string[]; dependsOn: string[] } | null;
  steps: StepView[];
  memories: { available: boolean; error?: string; items: { id: number; title: string; ref: string | null }[] };
  prThreads: { id: string; kind: string; author: string | null; path: string | null; line: number | null; url: string | null; handled: boolean; body: string }[];
  events: { id: number; entity: string; entityId: string; type: string; payload: Record<string, unknown>; ts: number }[];
}

export interface Evidence {
  testPlan: { id: string; title: string; covers: string[] }[];
  evidenceDir: string | null;
  cases: { id: string; frs: string[]; result: string; files: string[] }[];
  tests: { total: number; passed: number; failed: number } | null;
  security: { findings: Record<string, number>; status: string; report: string | null } | null;
}

export interface Project {
  id: string;
  name: string;
  repoPath: string;
  remote: string | null;
  defaultBranch: string;
}

export interface BacklogTask {
  id: string;
  title: string;
  size: string | null;
  covers: string[];
  dependsOn: string[];
  latestRun: { id: string; status: RunView["status"] } | null;
}

/** Same-origin requests; the session cookie authenticates them. */
async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, { ...init, headers: { ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers } });
  if (response.status === 401) throw new UnauthorizedError("Not logged in");
  const body = (await response.json().catch(() => ({}))) as T & { message?: string; error?: string };
  if (!response.ok) throw new Error(body.message ?? body.error ?? `HTTP ${response.status}`);
  return body;
}

export const api = {
  projects: () => request<Project[]>("/projects"),
  addProject: (path: string) => request<Project>("/projects", { method: "POST", body: JSON.stringify({ path }) }),
  backlog: (projectId: string) => request<BacklogTask[]>(`/projects/${projectId}/backlog`),
  runs: () => request<RunSummary[]>("/runs"),
  run: (id: string) => request<RunDetail>(`/runs/${id}`),
  evidence: (id: string) => request<Evidence>(`/runs/${id}/evidence`),
  startRun: (projectPath: string, taskId: string) => request<RunView>("/runs", { method: "POST", body: JSON.stringify({ projectPath, taskId }) }),
  resume: (id: string, opts: { mergeBase?: boolean; answer?: string } = {}) =>
    request<{ message: string }>(`/runs/${id}/resume`, { method: "POST", body: JSON.stringify({ mergeBase: opts.mergeBase ?? false, answer: opts.answer }) }),
  cancel: (id: string) => request<{ message: string }>(`/runs/${id}/cancel`, { method: "POST", body: "{}" }),
  /** Queues every task of the backlog, in dependency order. */
  launchAll: (projectId: string) => request<{ queued: string[] }>(`/projects/${projectId}/backlog/launch`, { method: "POST", body: "{}" }),
  queue: () => request<QueueView>("/queue"),
  pauseQueue: (reason = "Paused by a person") => request<QueueView>("/queue/pause", { method: "POST", body: JSON.stringify({ reason }) }),
  resumeQueue: () => request<QueueView>("/queue/resume", { method: "POST", body: "{}" }),
  plans: (projectId: string) => request<PlanView[]>(`/projects/${projectId}/plans`),
  approvePlan: (planId: string) => request<PlanView>(`/plans/${planId}/approve`, { method: "POST", body: "{}" }),
  rejectPlan: (planId: string) => request<PlanView>(`/plans/${planId}/reject`, { method: "POST", body: "{}" }),
  orchestrator: (projectId: string) => request<{ session: OrchestratorSession | null }>(`/projects/${projectId}/orchestrator`),
  startOrchestrator: (projectId: string, prompt?: string) =>
    request<{ session: OrchestratorSession }>(`/projects/${projectId}/orchestrator`, { method: "POST", body: JSON.stringify(prompt ? { prompt } : {}) }),
  stopOrchestrator: (projectId: string) => request<{ stopped: boolean }>(`/projects/${projectId}/orchestrator`, { method: "DELETE" }),
  memories: (projectId: string, filter: { q?: string; ref?: string } = {}) => {
    const params = new URLSearchParams();
    if (filter.q) params.set("q", filter.q);
    if (filter.ref) params.set("ref", filter.ref);
    return request<MemoryList>(`/projects/${projectId}/memories${params.size ? `?${params.toString()}` : ""}`);
  },
  settings: () => request<ForgeSettings>("/settings"),
  console: (projectId: string) => request<{ session: OrchestratorSession | null }>(`/projects/${projectId}/console`),
  startConsole: (projectId: string) => request<{ session: OrchestratorSession }>(`/projects/${projectId}/console`, { method: "POST", body: "{}" }),
  stopConsole: (projectId: string) => request<{ stopped: boolean }>(`/projects/${projectId}/console`, { method: "DELETE" }),
  openProject: (projectId: string, target: "editor" | "files") =>
    request<{ opened: string }>(`/projects/${projectId}/open`, { method: "POST", body: JSON.stringify({ target }) }),
  updateSettings: (patch: Partial<Pick<ForgeSettings, "maxConcurrency" | "usagePausePercent" | "auth" | "editorCommand" | "fileManagerCommand" | "selfUpdateMinutes">>) =>
    request<ForgeSettings>("/settings", { method: "PATCH", body: JSON.stringify(patch) }),
  saveApiKey: (key: string) => request<ForgeSettings>("/settings/api-key", { method: "PUT", body: JSON.stringify({ key }) }),
  removeApiKey: () => request<ForgeSettings>("/settings/api-key", { method: "DELETE" }),
  forgeUpdate: () => request<ForgeUpdateStatus>("/forge/update"),
  checkForgeUpdate: () => request<ForgeUpdateStatus>("/forge/update/check", { method: "POST", body: "{}" }),
  projectSettings: (projectId: string) => request<ProjectSettings>(`/projects/${projectId}/settings`),
  definitions: () => request<{ projectId: string; repoPath: string; prUrl: string | null }[]>("/definitions"),
  definition: (projectId: string) => request<DefinitionView>(`/projects/${projectId}/definition`),
  /** GitHub and trust are sent only when the person asked for them (the backend defaults to neither). */
  beginDefinition: (path: string, idea: string, mode: DefinitionMode, setup: { github?: GitHubVisibility; trust?: boolean } = {}) =>
    request<DefinitionView>("/definitions", {
      method: "POST",
      body: JSON.stringify({ path, idea, mode, ...(setup.github && setup.github !== "none" ? { github: setup.github } : {}), ...(setup.trust ? { trust: true } : {}) }),
    }),
  /** Subfolders of a folder (the person's home without a path), for the start form's folder browser. */
  folders: (path: string | null, hidden: boolean) => {
    const params = new URLSearchParams();
    if (path) params.set("path", path);
    if (hidden) params.set("hidden", "1");
    return request<FolderListing>(`/fs/dirs${params.size ? `?${params.toString()}` : ""}`);
  },
  createFolder: (parent: string, name: string, hidden: boolean) => request<FolderEntry>("/fs/dirs", { method: "POST", body: JSON.stringify({ parent, name, hidden }) }),
  definitionMode: (path: string) => request<DefinitionModeSuggestion>(`/definitions/mode?path=${encodeURIComponent(path)}`),
  approveStage: (projectId: string, stage: DefinitionStage) => request<DefinitionView>(`/projects/${projectId}/definition/${stage}/approve`, { method: "POST", body: "{}" }),
  requestChanges: (projectId: string, stage: DefinitionStage, feedback: string) =>
    request<DefinitionView>(`/projects/${projectId}/definition/${stage}/changes`, { method: "POST", body: JSON.stringify({ feedback }) }),
  retryStage: (projectId: string, stage: DefinitionStage) => request<DefinitionView>(`/projects/${projectId}/definition/${stage}/retry`, { method: "POST", body: "{}" }),
  approveScreen: (projectId: string, screen: string) => request<DefinitionView>(`/projects/${projectId}/definition/screens/approve`, { method: "POST", body: JSON.stringify({ screen }) }),
  changeRequests: (projectId: string) => request<ChangeRequestSummary[]>(`/projects/${projectId}/changes`),
  changeRequest: (projectId: string, number: number) => request<ChangeRequestView>(changePath(projectId, number)),
  beginChangeRequest: (projectId: string, body: { request: string; path: ChangePath }) =>
    request<ChangeRequestView>(`/projects/${projectId}/changes`, { method: "POST", body: JSON.stringify(body) }),
  approveChangeStage: (projectId: string, number: number, stage: ChangeStage) =>
    request<ChangeRequestView>(`${changePath(projectId, number)}/stages/${stage}/approve`, { method: "POST", body: "{}" }),
  requestChangeStageChanges: (projectId: string, number: number, stage: ChangeStage, feedback: string) =>
    request<ChangeRequestView>(`${changePath(projectId, number)}/stages/${stage}/changes`, { method: "POST", body: JSON.stringify({ feedback }) }),
  retryChangeStage: (projectId: string, number: number, stage: ChangeStage) =>
    request<ChangeRequestView>(`${changePath(projectId, number)}/stages/${stage}/retry`, { method: "POST", body: "{}" }),
  approveChangeScreen: (projectId: string, number: number, screen: string) =>
    request<ChangeRequestView>(`${changePath(projectId, number)}/screens/approve`, { method: "POST", body: JSON.stringify({ screen }) }),
  acceptEscalation: (projectId: string, number: number) => request<ChangeRequestView>(`${changePath(projectId, number)}/escalation/accept`, { method: "POST", body: "{}" }),
  declineEscalation: (projectId: string, number: number) => request<ChangeRequestView>(`${changePath(projectId, number)}/escalation/decline`, { method: "POST", body: "{}" }),
  retryChangePullRequest: (projectId: string, number: number) => request<ChangeRequestView>(`${changePath(projectId, number)}/pr`, { method: "POST", body: "{}" }),
  /** Asks Forge to merge the request's pull request now, after it was blocked. */
  discardChangeRequest: (projectId: string, number: number) => request<ChangeRequestView>(`${changePath(projectId, number)}/discard`, { method: "POST", body: "{}" }),
  mergeChangeRequest: (projectId: string, number: number) => request<ChangeRequestView>(`${changePath(projectId, number)}/merge`, { method: "POST", body: "{}" }),
};

/** A change request's base route: number 1 for CR-001. */
function changePath(projectId: string, number: number): string {
  return `/projects/${projectId}/changes/${number}`;
}

/** URL of a file under the change request's .factory/ (its worktree, or the clone once merged; path relative to .factory/). */
export function changeFileUrl(projectId: string, number: number, path: string): string {
  return `${changePath(projectId, number)}/files/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** URL of a file under the definition worktree's .factory/ (path relative to .factory/). */
export function definitionFileUrl(projectId: string, path: string): string {
  return `/projects/${projectId}/definition/files/${path.split("/").map(encodeURIComponent).join("/")}`;
}

export interface OrchestratorSession {
  projectId: string;
  tmuxSession: string;
  startedAt: number;
}

/** URL of a file in a run's handoff folder (screenshots, reports, output.md). */
export function runFileUrl(runId: string, path: string): string {
  return `/runs/${runId}/files?path=${encodeURIComponent(path)}`;
}

export interface MemoryItem {
  id: number;
  title: string;
  type: string;
  content: string;
  createdAt: string;
  ref: string | null;
  runId: string | null;
}

export interface MemoryList {
  available: boolean;
  error?: string;
  items: MemoryItem[];
}

export interface ForgeSettings {
  maxConcurrency: number;
  usagePausePercent: number;
  auth: "subscription" | "api_key";
  apiKey: { configured: boolean; last4: string | null };
  editorCommand: string;
  fileManagerCommand: string;
  /** Minutes between checks of Forge's repository for updates; 0 turns them off. */
  selfUpdateMinutes: number;
}

export type ForgeUpdateOutcome =
  | "not_on_main"
  | "local_changes"
  | "fetch_failed"
  | "diverged"
  | "up_to_date"
  | "updated"
  | "restart_needed"
  | "update_failed"
  | "waiting_for_fix"
  | "check_failed";

/** Forge's own installation: the version it runs and its last self-update check. */
export interface ForgeUpdateStatus {
  version: { commit: string; subject: string; date: string } | null;
  lastCheck: { at: number; outcome: ForgeUpdateOutcome; detail: string; from?: string; to?: string } | null;
  /** The clone's HEAD now; null when it cannot be read. */
  head: string | null;
  /** The code on disk is not the running version: Forge must restart to run it. */
  restartNeeded: boolean;
  checking: boolean;
  /** Effective interval between automatic checks; 0 when off. */
  intervalMs: number;
}

export interface ProjectSettings {
  file: string;
  permissionMode: "auto" | "agent";
  maxConcurrency: number | null;
  allowedAuthors: string[];
  pollIntervalSeconds: number | null;
  commands: Record<string, string>;
}

