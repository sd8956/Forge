import { join, resolve } from "node:path";
import { z } from "zod";
import { UNIT_NAME } from "../service/systemd.js";
import { decideUpdate, preflight, UPDATE_BRANCH, UPDATE_OUTCOMES } from "./decision.js";
import { systemRunner, type CommandResult, type CommandRunner } from "./runner.js";

const lastCheckSchema = z.object({
  at: z.number().int(),
  outcome: z.enum(UPDATE_OUTCOMES),
  detail: z.string(),
  from: z.string().optional(),
  to: z.string().optional(),
});
export type LastCheck = z.infer<typeof lastCheckSchema>;

export interface ForgeVersion {
  commit: string;
  subject: string;
  /** Committer date, ISO 8601. */
  date: string;
}

export interface UpdateStatus {
  /** The commit the running backend started from; null when the installation is not a git clone. */
  version: ForgeVersion | null;
  lastCheck: LastCheck | null;
  checking: boolean;
  /** Effective interval between automatic checks; 0 when they are off. */
  intervalMs: number;
}

export interface SelfUpdateOptions {
  /** The git clone that holds the running Forge. */
  repo: string;
  /** Interval between automatic checks, read on every tick so a settings change applies at once; 0 turns them off. */
  intervalMs: () => number;
  runner?: CommandRunner;
  /** Restart through systemd after an update. Defaults to whether this process runs under systemd. */
  systemd?: boolean;
  systemctl?: string;
  unit?: string;
  /** Delay before the restart, so the HTTP answer to "Check now" gets out first. */
  restartDelayMs?: number;
  /** How often the poller looks at the clock. */
  tickMs?: number;
  /** Keeps the last check across restarts (an update restarts the service). Read values are validated. */
  state?: { load: () => unknown; save: (value: LastCheck) => void };
  now?: () => number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** Interval in ms from the `selfUpdateMinutes` setting; `FORGE_SELF_UPDATE_MS` overrides it (0 turns checks off). */
export function selfUpdateIntervalMs(minutes: number, env: NodeJS.ProcessEnv = process.env): number {
  const override = env.FORGE_SELF_UPDATE_MS;
  if (override !== undefined && override !== "") {
    const ms = Number.parseInt(override, 10);
    if (!Number.isFinite(ms) || ms < 0) throw new Error(`Invalid FORGE_SELF_UPDATE_MS: ${override}`);
    return ms;
  }
  return minutes * 60_000;
}

/** Forge's own clone: `FORGE_SELF_UPDATE_REPO` (tests and e2e point it at a scratch clone) or the repository this code runs from. */
export function forgeRepoRoot(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.FORGE_SELF_UPDATE_REPO || join(import.meta.dirname, "..", "..", "..", ".."));
}

const GIT_TIMEOUT_MS = 60_000;
const BUILD_TIMEOUT_MS = 15 * 60_000;
const INSTALL = ["install", "--frozen-lockfile"];
const BUILD = ["build:web"];

class StepFailed extends Error {}

const tail = (r: CommandResult, lines = 12) =>
  `${r.stdout}\n${r.stderr}`
    .split("\n")
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .slice(-lines)
    .join("\n");
const firstLine = (r: CommandResult) => (r.stderr || r.stdout).split("\n").map((l) => l.trim()).find(Boolean) ?? `exit ${r.code}`;
const short = (commit: string) => commit.slice(0, 7);

/**
 * Keeps the development clone Forge runs from up to date with `origin/main`. It only ever fast-forwards a clean `main`;
 * on another branch, with local changes or with commits of its own it does nothing and says why. After an update it
 * installs dependencies and rebuilds the panel; if either fails, `main` goes back to the old commit. A successful update
 * restarts the systemd service (`KillMode=process`, so step sessions in tmux keep running and are reattached).
 */
export class SelfUpdateService {
  private readonly runner: CommandRunner;
  private readonly now: () => number;
  private inFlight: Promise<LastCheck> | null = null;
  private last: LastCheck | null;
  private version: Promise<ForgeVersion | null> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private lastStartedAt = 0;

  constructor(private readonly opts: SelfUpdateOptions) {
    this.runner = opts.runner ?? systemRunner;
    this.now = opts.now ?? Date.now;
    const stored = lastCheckSchema.safeParse(opts.state?.load());
    this.last = stored.success ? stored.data : null;
  }

  start(): void {
    if (this.timer) return;
    this.lastStartedAt = this.now();
    void this.runningVersion();
    this.timer = setInterval(() => {
      try {
        const interval = this.opts.intervalMs();
        if (interval > 0 && !this.inFlight && this.now() - this.lastStartedAt >= interval) void this.check();
      } catch (error) {
        // A bad interval (an invalid FORGE_SELF_UPDATE_MS) must not take the backend down from a timer.
        this.opts.log?.("self-update: no interval", { error: error instanceof Error ? error.message : String(error) });
      }
    }, this.opts.tickMs ?? 30_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async status(): Promise<UpdateStatus> {
    let intervalMs = 0;
    try {
      intervalMs = this.opts.intervalMs();
    } catch {
      // An invalid override turns automatic checks off; the poller logs it.
    }
    return { version: await this.runningVersion(), lastCheck: this.last, checking: this.inFlight !== null, intervalMs };
  }

  /** Runs a check now; a check already running is joined, never started twice. */
  check(): Promise<LastCheck> {
    if (this.inFlight) return this.inFlight;
    this.lastStartedAt = this.now();
    this.inFlight = this.runCheck()
      .catch((error: unknown) => this.result({ outcome: "check_failed", detail: error instanceof Error ? error.message : String(error) }))
      .then((result) => {
        this.last = result;
        this.opts.state?.save(result);
        this.opts.log?.(`self-update: ${result.outcome}`, { detail: result.detail });
        return result;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  /** The commit this process started from, read once: after an update the code on disk is newer until the restart. */
  private runningVersion(): Promise<ForgeVersion | null> {
    this.version ??= this.exec("git", ["log", "-1", "--format=%H%x00%s%x00%cI"], GIT_TIMEOUT_MS).then((r) => {
      if (r.code !== 0) return null;
      const [commit = "", subject = "", date = ""] = r.stdout.trim().split("\0");
      return commit ? { commit, subject, date } : null;
    });
    return this.version;
  }

  private result(fields: Omit<LastCheck, "at">): LastCheck {
    return { at: this.now(), ...fields };
  }

  private exec(cmd: string, args: string[], timeoutMs: number): Promise<CommandResult> {
    return this.runner.run(cmd, args, { cwd: this.opts.repo, timeoutMs });
  }

  private async git(...args: string[]): Promise<string> {
    const r = await this.exec("git", args, GIT_TIMEOUT_MS);
    if (r.code !== 0) throw new StepFailed(`git ${args.join(" ")} failed: ${firstLine(r)}`);
    return r.stdout.trim();
  }

  private async runCheck(): Promise<LastCheck> {
    const branchResult = await this.exec("git", ["symbolic-ref", "--short", "-q", "HEAD"], GIT_TIMEOUT_MS);
    const branch = branchResult.code === 0 ? branchResult.stdout.trim() : null;
    // Not trimmed: porcelain lines start with a status column that may be a space.
    const status = await this.exec("git", ["status", "--porcelain"], GIT_TIMEOUT_MS);
    if (status.code !== 0) throw new StepFailed(`git status failed: ${firstLine(status)}`);
    const dirty = status.stdout.split("\n").filter(Boolean);
    const early = preflight({ branch, dirty });
    if (early?.action === "skip") return this.result({ outcome: early.outcome, detail: early.detail });

    const fetched = await this.exec("git", ["fetch", "--quiet", "origin", UPDATE_BRANCH], GIT_TIMEOUT_MS);
    if (fetched.code !== 0) return this.result({ outcome: "fetch_failed", detail: `git fetch origin ${UPDATE_BRANCH} failed: ${firstLine(fetched)}` });
    const [ahead = 0, behind = 0] = (await this.git("rev-list", "--left-right", "--count", `HEAD...origin/${UPDATE_BRANCH}`)).split(/\s+/).map(Number);
    const decision = decideUpdate({ branch, dirty, ahead, behind });
    if (decision.action === "skip") return this.result({ outcome: decision.outcome, detail: decision.detail });
    return this.update(decision.behind);
  }

  private async update(behind: number): Promise<LastCheck> {
    const from = await this.git("rev-parse", "HEAD");
    const merged = await this.exec("git", ["merge", "--ff-only", `origin/${UPDATE_BRANCH}`], GIT_TIMEOUT_MS);
    if (merged.code !== 0) return this.failed(from, `git merge --ff-only origin/${UPDATE_BRANCH}`, merged);
    const to = await this.git("rev-parse", "HEAD");
    for (const args of [INSTALL, BUILD]) {
      const r = await this.exec("pnpm", args, BUILD_TIMEOUT_MS);
      if (r.code !== 0) return this.failed(from, `pnpm ${args.join(" ")}`, r, to);
    }
    const commits = `${behind} commit${behind === 1 ? "" : "s"}`;
    const range = `${short(from)} → ${short(to)}`;
    const systemd = this.opts.systemd ?? Boolean(process.env.INVOCATION_ID);
    if (!systemd) return this.result({ outcome: "restart_needed", detail: `Updated ${commits} (${range}). Restart Forge to run the new version.`, from, to });
    const unit = this.opts.unit ?? UNIT_NAME;
    setTimeout(() => this.runner.spawnDetached(this.opts.systemctl ?? "systemctl", ["--user", "--no-block", "restart", unit]), this.opts.restartDelayMs ?? 1000).unref();
    return this.result({ outcome: "updated", detail: `Updated ${commits} (${range}); restarting ${unit}.`, from, to });
  }

  /**
   * Puts `main` back on the old commit and restores its dependencies and panel build. `reset --keep` is safe here: the
   * tree was clean before the update, and it refuses rather than overwrite a change.
   */
  private async failed(from: string, command: string, r: CommandResult, to?: string): Promise<LastCheck> {
    const notes: string[] = [];
    const head = await this.exec("git", ["rev-parse", "HEAD"], GIT_TIMEOUT_MS);
    if (head.stdout.trim() !== from) {
      const reset = await this.exec("git", ["reset", "--keep", from], GIT_TIMEOUT_MS);
      if (reset.code !== 0) notes.push(`Rolling back to ${short(from)} failed: ${firstLine(reset)}`);
      else {
        notes.push(`Rolled back to ${short(from)}.`);
        // The failed step may have changed node_modules or emptied the panel build: rebuild the old version's.
        for (const args of [INSTALL, BUILD]) {
          const restored = await this.exec("pnpm", args, BUILD_TIMEOUT_MS);
          if (restored.code !== 0) {
            notes.push(`Restoring with pnpm ${args.join(" ")} failed too: ${firstLine(restored)}`);
            break;
          }
        }
      }
    }
    return this.result({ outcome: "update_failed", detail: `${command} failed (exit ${r.code}). ${notes.join(" ")}\n${tail(r)}`.trim(), from, ...(to ? { to } : {}) });
  }
}
