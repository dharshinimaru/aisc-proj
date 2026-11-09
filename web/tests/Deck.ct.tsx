import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Deck } from "@/components/Deck";
import type { MeAsk } from "@/lib/types";

const asks: MeAsk[] = [
  { decision_id: "dec_1", agent: { id: "agt_travel", name: "Travel agent" }, domain: "travel", ts: "t", questions: [], summary: "Book the 8am nonstop", why: "You like mornings." },
  { decision_id: "dec_2", agent: { id: "agt_pay", name: "Payments agent" }, domain: "payments", ts: "t", questions: [], summary: "Renew the domain", why: "Always ask." },
];
const ok = () => vi.fn().mockResolvedValue({ ok: true });

describe("Deck", () => {
  it("shows the agent, the ask and the why", () => {
    render(<Deck asks={asks} actedToday={3} answer={ok()} />);
    expect(screen.getByText("Book the 8am nonstop")).toBeInTheDocument();
    expect(screen.getByText("You like mornings.")).toBeInTheDocument();
    expect(screen.getByText("Travel agent · travel")).toBeInTheDocument();
  });

  it("Yes reports accepted and advances", async () => {
    const answer = ok();
    render(<Deck asks={asks} actedToday={3} answer={answer} />);
    await userEvent.click(screen.getByRole("button", { name: "Yes" }));
    expect(answer).toHaveBeenCalledWith("dec_1", "yes", undefined, undefined);
    expect(screen.getByText("Renew the domain")).toBeInTheDocument();
  });

  it("keyboard: n rejects", async () => {
    const answer = ok();
    render(<Deck asks={asks} actedToday={3} answer={answer} />);
    await userEvent.keyboard("n");
    expect(answer).toHaveBeenCalledWith("dec_1", "no", undefined, undefined);
  });

  it("'Not like that' offers chips; keyboard 1 picks 'cheaper'", async () => {
    const answer = ok();
    render(<Deck asks={asks} actedToday={3} answer={answer} />);
    await userEvent.keyboard("x");
    expect(screen.getByRole("group", { name: /what's not right/i })).toBeInTheDocument();
    await userEvent.keyboard("1");
    expect(answer).toHaveBeenCalledWith("dec_1", "not_like_that", "cheaper", undefined);
  });

  it("'other…' takes a note", async () => {
    const answer = ok();
    render(<Deck asks={asks} actedToday={3} answer={answer} />);
    await userEvent.click(screen.getByRole("button", { name: "Not like that" }));
    await userEvent.click(screen.getByRole("button", { name: /other…/ }));
    await userEvent.type(screen.getByRole("textbox"), "ask me first");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(answer).toHaveBeenCalledWith("dec_1", "not_like_that", "other", "ask me first");
  });

  it("restores the card and shows an error when saving fails", async () => {
    const answer = vi.fn().mockResolvedValue({ ok: false, error: "nope" });
    render(<Deck asks={asks} actedToday={3} answer={answer} />);
    await userEvent.click(screen.getByRole("button", { name: "Yes" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("nope"));
    expect(screen.getByText("Book the 8am nonstop")).toBeInTheDocument();
  });

  it("empty state reports what agents handled", () => {
    render(<Deck asks={[]} actedToday={17} answer={ok()} />);
    expect(screen.getByText("Nothing needs you.")).toBeInTheDocument();
    expect(screen.getByText("Agents handled 17 things today.")).toBeInTheDocument();
  });

  it("says Saving… (not 'Nothing needs you') until every swipe has landed", async () => {
    let release!: () => void;
    const answer = vi.fn().mockImplementation(() => new Promise((r) => { release = () => r({ ok: true }); }));
    render(<Deck asks={[asks[0]!]} actedToday={3} answer={answer} />);
    await userEvent.click(screen.getByRole("button", { name: "Yes" }));
    expect(screen.getByText("Saving…")).toBeInTheDocument();
    expect(screen.queryByText("Nothing needs you.")).not.toBeInTheDocument();
    release();
    await waitFor(() => expect(screen.getByText("Nothing needs you.")).toBeInTheDocument());
  });
});
