// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, type Passage } from "../../lib/api";
import SourcePanel from "./SourcePanel";

afterEach(cleanup);
const citations = [
  {
    passage_id: "p1",
    location: "notes.txt, lines 1–4",
    quote: "A source with its own wording.",
  },
  {
    passage_id: "p2",
    location: "slides.pdf, page 7",
    quote: "A second source for this relationship.",
  },
];

describe("reference-map sources", () => {
  it("shows every quote and returned location, independently of full passage loading", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "getPassage")
      .mockRejectedValueOnce(new ApiError("Temporary failure", 503))
      .mockResolvedValueOnce({
        id: "p2",
        document_id: 2,
        location: citations[1].location,
        unit: 7,
        text: "Full text whose punctuation differs from the cited quote.",
      });
    render(
      <SourcePanel
        title="supports"
        direction="First → Second"
        confidence={0.8}
        citations={citations}
        onSessionExpired={vi.fn()}
      />,
    );
    expect(screen.getByText("First → Second")).toBeInTheDocument();
    expect(screen.getByText("Model confidence: 80%")).not.toBeVisible();
    await user.click(screen.getByText("Confidence", { exact: true }));
    expect(screen.getByText("Model confidence: 80%")).toBeVisible();
    citations.forEach((citation) => {
      expect(screen.getByText(citation.quote)).toBeInTheDocument();
      expect(screen.getByText(citation.location)).toBeInTheDocument();
    });
    await user.click(
      screen.getByRole("button", { name: "Read full passage 2" }),
    );
    expect(await screen.findByText("Temporary failure")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry passage" }));
    expect(
      await screen.findByText(
        "Full text whose punctuation differs from the cited quote.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(citations[1].quote)).toBeInTheDocument();
    expect(api.getPassage).toHaveBeenCalledTimes(2);
  });

  it("labels empty citations and passage 404s as unavailable", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "getPassage").mockRejectedValue(
      new ApiError("Not found", 404),
    );
    const { rerender } = render(
      <SourcePanel title="First" citations={[]} onSessionExpired={vi.fn()} />,
    );
    expect(screen.getByText(/Source no longer available/)).toBeInTheDocument();
    rerender(
      <SourcePanel
        title="Second"
        citations={citations}
        onSessionExpired={vi.fn()}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: "Read full passage 1" }),
    );
    expect(
      await screen.findByText(/Source no longer available/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Retry passage" }),
    ).toBeInTheDocument();
  });

  it("ignores delayed full-passage results after the source selection is reset", async () => {
    let resolve!: (passage: Passage) => void;
    const pending = new Promise<Passage>((done) => {
      resolve = done;
    });
    const load = vi.spyOn(api, "getPassage").mockReturnValue(pending);
    const user = userEvent.setup();
    const { rerender } = render(
      <SourcePanel
        key="before-delete"
        title="First"
        citations={citations}
        onSessionExpired={vi.fn()}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: "Read full passage 1" }),
    );
    await waitFor(() => expect(load).toHaveBeenCalled());
    const signal = load.mock.calls[0][1]!;
    rerender(
      <SourcePanel
        key="after-delete"
        title="First"
        citations={[]}
        onSessionExpired={vi.fn()}
      />,
    );
    expect(signal.aborted).toBe(true);
    resolve({
      id: "p1",
      document_id: 1,
      location: "old",
      unit: 1,
      text: "Deleted full passage",
    });
    await waitFor(() =>
      expect(
        screen.queryByText("Deleted full passage"),
      ).not.toBeInTheDocument(),
    );
    expect(screen.queryByText(citations[0].quote)).not.toBeInTheDocument();
  });

  it("reads full passages through a given loader instead of the owner's route", async () => {
    const user = userEvent.setup();
    const owned = vi.spyOn(api, "getPassage");
    const loader = vi.fn().mockResolvedValue({
      id: "p1",
      document_id: 1,
      location: citations[0].location,
      unit: 1,
      text: "Shared full passage text.",
    } satisfies Passage);
    render(
      <SourcePanel
        title="Cache"
        citations={citations.slice(0, 1)}
        loadPassage={loader}
        onSessionExpired={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Read full passage 1" }));
    expect(await screen.findByText("Shared full passage text.")).toBeVisible();
    expect(loader).toHaveBeenCalledWith("p1", expect.any(AbortSignal));
    expect(owned).not.toHaveBeenCalled();
  });
});
