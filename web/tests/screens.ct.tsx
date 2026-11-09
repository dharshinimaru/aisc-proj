import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Dial } from "@/components/Dial";
import { TrustMeter } from "@/components/TrustMeter";
import { Agents } from "@/components/Agents";
import { Settings } from "@/components/Settings";
import type { MeGrant } from "@/lib/types";

describe("Dial", () => {
  it("saves the chosen level and never shows numbers", async () => {
    const save = vi.fn().mockResolvedValue({ ok: true });
    const { container } = render(<Dial initial={[{ domain: "travel", level: "low" }]} save={save} />);
    expect(screen.getByText("How much can my agents do without asking?")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("radio", { name: "A lot" }));
    expect(save).toHaveBeenCalledWith("travel", "high");
    expect(screen.getByRole("radio", { name: "A lot" })).toHaveAttribute("aria-checked", "true");
    expect(container.textContent).not.toMatch(/0\.\d|%/);
  });
  it("reverts and alerts when the save fails", async () => {
    const save = vi.fn().mockResolvedValue({ ok: false, error: "nope" });
    render(<Dial initial={[{ domain: "travel", level: "low" }]} save={save} />);
    await userEvent.click(screen.getByRole("radio", { name: "A lot" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("nope"));
    expect(screen.getByRole("radio", { name: "Little" })).toHaveAttribute("aria-checked", "true");
  });
});

describe("TrustMeter", () => {
  const trust = { today: { acted: 17, asked: 4 }, weeks: [
    { week_start: "2026-10-12", acted: 80, asked: 31 }, { week_start: "2026-10-19", acted: 90, asked: 26 },
    { week_start: "2026-10-26", acted: 100, asked: 22 }, { week_start: "2026-11-02", acted: 120, asked: 14 } ] };
  it("shows today's counts and the week-over-week trend", () => {
    render(<TrustMeter trust={trust} />);
    expect(screen.getByText("Agents acted 17 times today.")).toBeInTheDocument();
    expect(screen.getByText("Asked you 4.")).toBeInTheDocument();
    expect(screen.getByText("Asking you 8 fewer than last week.")).toBeInTheDocument();
  });
});

const grants: MeGrant[] = [
  { user: "u", agent: "agt_a", agent_name: "Travel agent", domains: ["travel", "payments"], expires_at: null, created_at: "2026-10-01T00:00:00Z", revoked_at: null },
  { user: "u", agent: "agt_b", agent_name: "Old agent", domains: ["email"], expires_at: null, created_at: "2026-09-01T00:00:00Z", revoked_at: "2026-09-02T00:00:00Z" },
];
describe("Agents", () => {
  it("lists active grants only and revokes in one tap", async () => {
    const revoke = vi.fn().mockResolvedValue({ ok: true });
    render(<Agents grants={grants} revoke={revoke} />);
    expect(screen.getByText("travel, payments · Until you revoke")).toBeInTheDocument();
    expect(screen.queryByText("Old agent")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Revoke Travel agent" }));
    expect(revoke).toHaveBeenCalledWith("agt_a", ["travel", "payments"]);
    expect(screen.getByText("No agents have access.")).toBeInTheDocument();
  });
});

describe("Settings", () => {
  it("only enables delete after the exact phrase", async () => {
    const onDelete = vi.fn().mockResolvedValue({ ok: true });
    const onDone = vi.fn();
    render(<Settings onDelete={onDelete} onDone={onDone} onSignOut={() => {}} />);
    const btn = screen.getByRole("button", { name: "Delete everything" });
    expect(btn).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/type/i), "delete everything");
    expect(btn).toBeEnabled();
    await userEvent.click(btn);
    expect(onDelete).toHaveBeenCalledWith("delete everything");
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });
  it("links to the export download", () => {
    render(<Settings onDelete={vi.fn()} onDone={() => {}} onSignOut={() => {}} />);
    expect(screen.getByRole("link")).toHaveAttribute("href", "/export");
  });
});
