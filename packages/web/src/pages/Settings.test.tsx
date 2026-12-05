import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ForgeSettings, ForgeUpdateStatus } from "../api.js";
import { SettingsPage } from "./Settings.js";

const settings: ForgeSettings = {
  maxConcurrency: 3,
  usagePausePercent: 90,
  auth: "subscription",
  apiKey: { configured: false, last4: null },
  editorCommand: "code",
  fileManagerCommand: "xdg-open",
  selfUpdateMinutes: 10,
};
const version = { commit: "0123456789abcdef0123456789abcdef01234567", subject: "feat: central template", date: "2026-12-04T10:00:00Z" };
const status = (lastCheck: ForgeUpdateStatus["lastCheck"], extra: Partial<ForgeUpdateStatus> = {}): ForgeUpdateStatus => ({
  version,
  lastCheck,
  head: version.commit,
  restartNeeded: false,
  checking: false,
  intervalMs: 600_000,
  ...extra,
});

/** Answers the panel's requests from a table and records them. */
function stubApi(routes: Record<string, () => { status?: number; body: unknown }>) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init: RequestInit = {}) => {
      const key = `${init.method ?? "GET"} ${path}`;
      calls.push(typeof init.body === "string" ? `${key} ${init.body}` : key);
      const route = routes[key];
      const answer = route ? route() : { status: 404, body: { error: "not_found" } };
      return Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 }));
    }),
  );
  return calls;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Forge updates in Settings", () => {
  it("shows the running version and the last check's outcome in words", async () => {
    stubApi({
      "GET /settings": () => ({ body: settings }),
      "GET /forge/update": () => ({ body: status({ at: Date.parse("2026-12-04T11:00:00Z"), outcome: "not_on_main", detail: "On branch feat/x, not main: Forge updates itself only on main." }) }),
    });
    render(<SettingsPage project={null} />);
    const section = await screen.findByRole("region", { name: "Forge updates" });
    expect(await within(section).findByText(/0123456/)).toBeTruthy();
    expect(within(section).getByText(/feat: central template/)).toBeTruthy();
    expect(within(section).getByTestId("update-outcome").textContent).toContain("Not on main");
    expect(within(section).getByText(/On branch feat\/x/)).toBeTruthy();
    expect(within(section).getByLabelText<HTMLInputElement>("Check every (minutes)").value).toBe("10");
  });

  it("checks now through the API and shows the new outcome", async () => {
    let checked = false;
    const calls = stubApi({
      "GET /settings": () => ({ body: settings }),
      "GET /forge/update": () => ({ body: status(null) }),
      "POST /forge/update/check": () => {
        checked = true;
        return { body: status({ at: Date.now(), outcome: "up_to_date", detail: "main is up to date with origin/main." }) };
      },
    });
    render(<SettingsPage project={null} />);
    const section = await screen.findByRole("region", { name: "Forge updates" });
    expect(await within(section).findByText("Not checked yet.")).toBeTruthy();
    fireEvent.click(within(section).getByRole("button", { name: "Check now" }));
    expect((await within(section).findByTestId("update-outcome")).textContent).toContain("Up to date");
    expect(checked).toBe(true);
    expect(calls).toContain("POST /forge/update/check {}");
  });

  it("saves the interval, and shows a failed check as an alert", async () => {
    const calls = stubApi({
      "GET /settings": () => ({ body: settings }),
      "GET /forge/update": () => ({ body: status(null) }),
      "PATCH /settings": () => ({ body: { ...settings, selfUpdateMinutes: 0 } }),
      "POST /forge/update/check": () => ({ status: 500, body: { error: "internal", message: "git is not installed" } }),
    });
    render(<SettingsPage project={null} />);
    const section = await screen.findByRole("region", { name: "Forge updates" });
    fireEvent.change(await within(section).findByLabelText("Check every (minutes)"), { target: { value: "0" } });
    fireEvent.click(within(section).getByRole("button", { name: "Save" }));
    expect(await within(section).findByText("Saved. Automatic checks are off.")).toBeTruthy();
    expect(calls).toContain('PATCH /settings {"selfUpdateMinutes":0}');
    fireEvent.click(within(section).getByRole("button", { name: "Check now" }));
    expect((await within(section).findByRole("alert")).textContent).toContain("git is not installed");
  });

  it("says when the environment overrides the interval", async () => {
    stubApi({
      "GET /settings": () => ({ body: settings }),
      "GET /forge/update": () => ({ body: status(null, { intervalMs: 0 }) }),
    });
    render(<SettingsPage project={null} />);
    const section = await screen.findByRole("region", { name: "Forge updates" });
    expect(await within(section).findByText(/FORGE_SELF_UPDATE_MS/)).toBeTruthy();
  });

  it("rejects an empty or fractional interval without saving it", async () => {
    const calls = stubApi({
      "GET /settings": () => ({ body: settings }),
      "GET /forge/update": () => ({ body: status(null) }),
      "PATCH /settings": () => ({ body: settings }),
    });
    render(<SettingsPage project={null} />);
    const section = await screen.findByRole("region", { name: "Forge updates" });
    const input = await within(section).findByLabelText("Check every (minutes)");
    for (const value of ["", "2.5"]) {
      fireEvent.change(input, { target: { value } });
      fireEvent.click(within(section).getByRole("button", { name: "Save" }));
      expect((await within(section).findByRole("alert")).textContent).toContain("whole number of minutes");
    }
    expect(calls.some((c) => c.startsWith("PATCH /settings"))).toBe(false);
  });

  it("does not claim an environment override after saving a new interval", async () => {
    let minutes = 10;
    stubApi({
      "GET /settings": () => ({ body: settings }),
      "GET /forge/update": () => ({ body: status(null, { intervalMs: minutes * 60_000 }) }),
      "PATCH /settings": () => {
        minutes = 5;
        return { body: { ...settings, selfUpdateMinutes: 5 } };
      },
    });
    render(<SettingsPage project={null} />);
    const section = await screen.findByRole("region", { name: "Forge updates" });
    expect(await within(section).findByText("Not checked yet.")).toBeTruthy();
    fireEvent.change(within(section).getByLabelText("Check every (minutes)"), { target: { value: "5" } });
    fireEvent.click(within(section).getByRole("button", { name: "Save" }));
    expect(await within(section).findByText("Saved. Forge checks every 5 min.")).toBeTruthy();
    expect(within(section).queryByText(/FORGE_SELF_UPDATE_MS/)).toBeNull();
  });

  it("keeps saying a restart is needed after an up-to-date check while the running version is not the code on disk", async () => {
    stubApi({
      "GET /settings": () => ({ body: settings }),
      "GET /forge/update": () => ({
        body: status({ at: Date.now(), outcome: "up_to_date", detail: "main is up to date with origin/main." }, { head: "fedcba9876543210fedcba9876543210fedcba98", restartNeeded: true }),
      }),
    });
    render(<SettingsPage project={null} />);
    const section = await screen.findByRole("region", { name: "Forge updates" });
    expect((await within(section).findByTestId("restart-needed")).textContent).toContain("Restart Forge to run fedcba9");
    expect(within(section).getByTestId("update-outcome").textContent).toContain("Up to date");
  });

  it("says when an update waits for a new commit after failing", async () => {
    stubApi({
      "GET /settings": () => ({ body: settings }),
      "GET /forge/update": () => ({ body: status({ at: Date.now(), outcome: "waiting_for_fix", detail: "The update to abc1234 failed." }) }),
    });
    render(<SettingsPage project={null} />);
    const section = await screen.findByRole("region", { name: "Forge updates" });
    expect((await within(section).findByTestId("update-outcome")).textContent).toContain("waiting for a new commit");
    expect(within(section).queryByTestId("restart-needed")).toBeNull();
  });
});
