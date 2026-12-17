import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parse } from "yaml";
import { loadOrCreateToken } from "./auth.js";
import { baseUrl, type ForgeConfig } from "./config.js";
import { openDatabase } from "./db/client.js";
import { RunStore } from "./db/run-store.js";
import { StepStore } from "./db/step-store.js";
import { LoginCodes } from "./http/panel-auth.js";
import { loginUrl } from "./http/panel-routes.js";
import { buildServer } from "./http/server.js";
import { ProjectStore } from "./db/project-store.js";
import { EventBus } from "./events/event-bus.js";
import { PrThreadStore } from "./db/pr-thread-store.js";
import { GhCliClient, type GitHubClient } from "./github/github-client.js";
import { PrWatcher } from "./github/pr-watcher.js";
import { EngramAdapter, type MemoryAdapter } from "./memory/memory-adapter.js";
import { Tmux } from "./runner/tmux.js";
import { archiveDirFor, RunService } from "./runs/run-service.js";
import { SchedulerService } from "./runs/scheduler-service.js";
import { PlanStore } from "./db/plan-store.js";
import { OrchestratorService } from "./orchestrator/orchestrator-service.js";
import { DefinitionService } from "./definition/definition-service.js";
import { DefinitionStore } from "./db/definition-store.js";
import { ChangeRequestStore } from "./db/change-request-store.js";
import { ChangeRequestService } from "./definition/change-request-service.js";
import { routeStepPolicy } from "./steps/policy-router.js";
import { SettingsService } from "./settings/settings-service.js";
import { ConsoleService } from "./console/console-service.js";
import { StepService } from "./steps/step-service.js";
import { forgeRepoRoot, SelfUpdateService, selfUpdateIntervalMs } from "./update/self-update-service.js";

export interface Backend {
  url: string;
  token: string;
  store: StepStore;
  runs: RunStore;
  service: StepService;
  runService: RunService;
  reconciled: { resumed: string[]; orphaned: string[] };
  projects: ProjectStore;
  /** A fresh one-time link that logs a browser into the panel. */
  loginLink: () => string;
  watcher: PrWatcher;
  threads: PrThreadStore;
  plans: PlanStore;
  scheduler: SchedulerService;
  orchestrator: OrchestratorService;
  definition: DefinitionService;
  changes: ChangeRequestService;
  /** Stops the HTTP server and timers. tmux sessions are left running on purpose. */
  close: () => Promise<void>;
}

/** Engram project of a target project: `name` in `.factory/project.yaml`, else the folder name. */
export function memoryProjectFor(projectPath: string): string {
  const file = join(projectPath, ".factory", "project.yaml");
  if (existsSync(file)) {
    const name = (parse(readFileSync(file, "utf8")) as { name?: unknown } | null)?.name;
    if (typeof name === "string" && name) return name;
  }
  return basename(projectPath);
}

export async function startBackend(config: ForgeConfig, opts: { logger?: boolean; memory?: MemoryAdapter; github?: GitHubClient } = {}): Promise<Backend> {
  const token = loadOrCreateToken(config.home);
  const { db, close: closeDb } = openDatabase(join(config.home, "forge.db"));
  const bus = new EventBus();
  const store = new StepStore(db, Date.now, (event) => bus.publish(event));
  const runs = new RunStore(db, Date.now, (event) => bus.publish(event));
  const tmux = new Tmux(config.tmuxSocket);
  const log = (msg: string, extra?: Record<string, unknown>) => {
    if (opts.logger) console.error(`[forge] ${msg}`, extra ?? "");
  };
  let url = baseUrl(config);
  const service = new StepService({ config, store, tmux, token, log, url: () => url });
  const memory = opts.memory ?? new EngramAdapter(config.engramUrl);
  const threads = new PrThreadStore(db);
  // The scheduler is created right after; the run service asks it whether launches are on hold.
  const schedulerRef: { current?: SchedulerService } = {};
  const runService = new RunService({
    config,
    runs,
    steps: service,
    threads,
    memory,
    memoryProject: memoryProjectFor,
    log,
    launchHold: () => schedulerRef.current?.launchHold() ?? null,
  });
  const projects = new ProjectStore(db);
  const plans = new PlanStore(db, Date.now, (event) => bus.publish(event));
  const settings = new SettingsService(config, plans);
  const consoles = new ConsoleService({ config, tmux, plans, token, url: () => url, apiKeyHelper: () => settings.apiKeyHelper() });
  const queue = new SchedulerService({ config, plans, runs, threads, runService, log, limits: () => settings.get() });
  service.apiKeyHelper = () => settings.apiKeyHelper();
  schedulerRef.current = queue;
  const orchestrator = new OrchestratorService({
    config,
    tmux,
    plans,
    token,
    url: () => url,
    apiKeyHelper: () => settings.apiKeyHelper(),
    plugin: () => service.sessionPlugin(),
    projectIds: () => projects.list().map((p) => p.id),
  });
  // Pruning old plugin snapshots spares the ones live orchestrators run from (ADR 0016).
  service.otherPluginsInUse = () => orchestrator.pluginsInUse();
  const definitionStore = new DefinitionStore(db, Date.now, (event) => bus.publish(event));
  const github = opts.github ?? new GhCliClient(config.ghBin);
  const definition = new DefinitionService({ config, store: definitionStore, steps: service, stepStore: store, projects, github, log });
  const changes = new ChangeRequestService({
    config,
    store: new ChangeRequestStore(db, Date.now, (event) => bus.publish(event)),
    definitions: definitionStore,
    steps: service,
    stepStore: store,
    projects,
    plans,
    runs,
    github,
    log,
  });
  service.policy = routeStepPolicy(runService, definition, changes);
  service.onRateLimit = (step) => queue.onRateLimit(step.id);
  const watcher = new PrWatcher({
    runs,
    threads,
    projects,
    github,
    runService,
    onFeedback: () => queue.tick(),
    intervalMs: config.prPollIntervalMs,
    log,
  });
  const codes = new LoginCodes();
  // Forge updates itself from its repository when the clone is on main with no local changes (ADR 0016).
  const updates = new SelfUpdateService({
    repo: forgeRepoRoot(),
    intervalMs: () => selfUpdateIntervalMs(settings.get().selfUpdateMinutes),
    state: { load: () => plans.getSetting("forge.selfUpdate"), save: (value) => plans.setSetting("forge.selfUpdate", value) },
    log,
  });
  let port = config.port;

  // Steps first (orphans are marked but runs do not react yet), then listen, then advance runs,
  // so a relaunched session never starts before its hooks and MCP server can answer.
  const reconciled = await service.reconcile();
  const app = await buildServer({
    token,
    store,
    service,
    runs,
    runService,
    memory,
    memoryProject: memoryProjectFor,
    projects,
    codes,
    port: () => port,
    baseUrl: () => url,
    webDist: config.webDist,
    archiveDir: (runId) => archiveDirFor(config.home, runId),
    threads,
    scheduler: queue,
    plans,
    orchestrator,
    definition,
    changes,
    settings,
    updates,
    console: consoles,
    config,
    bus,
    tmuxSocket: config.tmuxSocket,
    logger: opts.logger ?? false,
  });
  await app.listen({ host: config.host, port: config.port });
  const address = app.server.address();
  port = typeof address === "object" && address ? address.port : config.port;
  url = baseUrl({ host: config.host, port });
  await runService.reconcile();
  definition.reconcile();
  definition.startWatching(config.prPollIntervalMs);
  changes.reconcile();
  changes.startWatching(config.prPollIntervalMs);
  service.startSweeper();
  watcher.start();
  queue.start();
  updates.start();
  // A run that changes status may free a slot or a module.
  const unsubscribe = bus.subscribe((event) => {
    if (event.entity === "run" && event.type === "transition") void queue.tick();
  });

  return {
    url,
    token,
    store,
    runs,
    service,
    runService,
    reconciled,
    projects,
    loginLink: () => loginUrl({ baseUrl: () => url, codes }),
    watcher,
    threads,
    plans,
    scheduler: queue,
    orchestrator,
    definition,
    changes,
    close: async () => {
      unsubscribe();
      // Shutting down never waits for a check that may be installing; the poller just stops.
      void updates.stop();
      await queue.stop();
      await definition.stopWatching();
      await changes.stopWatching();
      await watcher.stop();
      // Shutting down waits for the reports being checked, and their exit commands can take minutes.
      service.interruptReports();
      await app.close();
      await service.shutdown();
      closeDb();
    },
  };
}
