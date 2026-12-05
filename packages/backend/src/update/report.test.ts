import { describe, expect, it } from "vitest";
import { updateReport } from "./report.js";
import type { UpdateStatus } from "./self-update-service.js";

const running = { commit: "0123456789abcdef0123456789abcdef01234567", subject: "feat: central template", date: "2026-12-04T10:00:00Z" };
const base: UpdateStatus = { version: running, lastCheck: null, head: running.commit, restartNeeded: false, checking: false, intervalMs: 600_000 };
const at = Date.parse("2026-12-04T11:00:00Z");

describe("updateReport", () => {
  it("shows the running version, the interval and the last check", () => {
    const report = updateReport({ ...base, lastCheck: { at, outcome: "up_to_date", detail: "main is up to date with origin/main." } });
    expect(report.text).toBe(
      "Running 0123456 feat: central template (2026-12-04T10:00:00Z)\nChecks every 600 s\nLast check 2026-12-04T11:00:00.000Z: up_to_date\nmain is up to date with origin/main.",
    );
    expect(report.exitCode).toBe(0);
    expect(updateReport({ ...base, version: null, intervalMs: 0 }).text).toBe("Running version unknown: not a git clone\nAutomatic checks are off\nNot checked yet.");
  });

  it("says a restart is needed while the code on disk is not the running version, whatever the last check says", () => {
    const report = updateReport({ ...base, head: "fedcba9876543210fedcba9876543210fedcba98", restartNeeded: true, lastCheck: { at, outcome: "up_to_date", detail: "main is up to date with origin/main." } });
    expect(report.text).toContain("Restart needed: the code on disk (fedcba9) is not the running version. Restart Forge to run it.");
    expect(report.exitCode).toBe(0);
  });

  it("fails while an update failed or waits for a fix", () => {
    for (const outcome of ["update_failed", "check_failed", "fetch_failed", "waiting_for_fix"] as const) {
      expect(updateReport({ ...base, lastCheck: { at, outcome, detail: "x" } }).exitCode).toBe(1);
    }
    expect(updateReport({ ...base, lastCheck: { at, outcome: "waiting_for_fix", detail: "x" } }).text).toContain("waiting_for_fix (waiting for a new commit on origin/main)");
  });
});
