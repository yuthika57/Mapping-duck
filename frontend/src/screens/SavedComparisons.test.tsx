// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, type ExplanationSummary } from "../lib/api";
import SavedComparisons from "./SavedComparisons";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const summary = (id: number): ExplanationSummary => ({
  id,
  map_id: 5,
  course_id: 1,
  topic: ["n1"],
  created_at: "2026-12-03T10:00:00",
  counts: { correct: 2, incorrect: 1, missing: 0, not_covered: 0, unjudged: 0, disputed: 0 },
});

describe("SavedComparisons", () => {
  it("opens the newest comparison and lets the student reopen an earlier one", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "listExplanations").mockResolvedValue([
      summary(9),
      summary(4),
    ]);
    const onOpen = vi.fn();
    render(
      <SavedComparisons mapId={5} onOpen={onOpen} onSessionExpired={vi.fn()} />,
    );
    await screen.findByRole("list", { name: "Saved comparisons" });
    expect(onOpen).toHaveBeenCalledWith(9, 5);
    await user.click(
      screen.getByRole("button", { name: "Open explanation #4" }),
    );
    expect(onOpen).toHaveBeenLastCalledWith(4, 5);
  });

  it("shows the disputed count when every saved finding is disputed", async () => {
    const disputed = summary(9);
    disputed.counts = {
      correct: 0, incorrect: 0, missing: 0, not_covered: 0, unjudged: 0, disputed: 3,
    };
    vi.spyOn(api, "listExplanations").mockResolvedValue([disputed]);
    render(
      <SavedComparisons mapId={5} onOpen={vi.fn()} onSessionExpired={vi.fn()} />,
    );
    const list = await screen.findByRole("list", { name: "Saved comparisons" });
    expect(list).toHaveTextContent("3 disputed");
    expect(screen.getByRole("button", { name: "Open explanation #9" })).toBeEnabled();
  });

  it("shows nothing when the map has no saved comparisons", async () => {
    const list = vi.spyOn(api, "listExplanations").mockResolvedValue([]);
    const onOpen = vi.fn();
    render(
      <SavedComparisons mapId={5} onOpen={onOpen} onSessionExpired={vi.fn()} />,
    );
    await vi.waitFor(() => expect(list).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(screen.queryByRole("status")).not.toBeInTheDocument(),
    );
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("retries after a failed load and signs out on an expired session", async () => {
    const user = userEvent.setup();
    const list = vi
      .spyOn(api, "listExplanations")
      .mockRejectedValueOnce(new Error("Network down"))
      .mockResolvedValueOnce([summary(9)]);
    const onOpen = vi.fn();
    render(
      <SavedComparisons mapId={5} onOpen={onOpen} onSessionExpired={vi.fn()} />,
    );
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByRole("list", { name: "Saved comparisons" });
    expect(list).toHaveBeenCalledTimes(2);
    expect(onOpen).toHaveBeenCalledWith(9, 5);
    cleanup();

    vi.spyOn(api, "listExplanations").mockRejectedValue(
      new ApiError("Signed out", 401),
    );
    const expired = vi.fn();
    render(
      <SavedComparisons
        mapId={5}
        onOpen={vi.fn()}
        onSessionExpired={expired}
      />,
    );
    await vi.waitFor(() => expect(expired).toHaveBeenCalledOnce());
  });
});
