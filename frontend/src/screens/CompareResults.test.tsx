// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import {
  api,
  ApiError,
  type ConceptMap,
  type Course,
  type Explanation,
  type Hint,
} from "../lib/api";
import CompareResults, {
  type CompareMemory,
  overlayFor,
  quotesWholeExplanation,
} from "./CompareResults";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const course: Course = { id: 1, name: "CS 639" } as Course;

function explanation(text: string, studentQuote: string): Explanation {
  return {
    id: 7,
    map_id: 5,
    course_id: 1,
    topic: ["n1"],
    created_at: "2026-12-01T10:00:00",
    counts: {
      correct: 1,
      incorrect: 0,
      missing: 0,
      not_covered: 0,
      unjudged: 0,
      disputed: 0,
    },
    text,
    unjudged: [],
    changed_count: 0,
    flags: [
      {
        id: 1,
        node_id: "n1",
        label: "Workflow",
        status: "correct",
        reason: "This matches your slides.",
        citation: {
          passage_id: "p1",
          location: "slides.pdf, page 7",
          quote: "use a workflow when you can write the steps down",
        },
        student_quote: studentQuote,
        confidence: 0.9,
        disputed: false,
      },
    ],
  } as Explanation;
}

function renderResult(result: Explanation) {
  render(
    <CompareResults
      course={course}
      result={result}
      onExplainAgain={() => undefined}
      onNextConcept={() => undefined}
      map={null}
      evidenceRevision={0}
      onSessionExpired={() => undefined}
      onFix={() => undefined}
    />,
  );
  return screen.getByRole("region", { name: "Selected finding" });
}

describe("quotesWholeExplanation", () => {
  it("ignores case, spacing, outer quotes and end punctuation", () => {
    expect(
      quotesWholeExplanation(
        "a workflow  fits written steps",
        "A workflow fits written steps.",
      ),
    ).toBe(true);
    expect(
      quotesWholeExplanation(
        "“A workflow fits written steps”",
        "A workflow fits written steps",
      ),
    ).toBe(true);
  });

  it("is false for an excerpt", () => {
    expect(
      quotesWholeExplanation(
        "a workflow fits written steps",
        "A workflow fits written steps. Agents do not.",
      ),
    ).toBe(false);
  });
});

describe("CompareResults selected finding", () => {
  it("does not repeat the student's words when the quote is the whole explanation", () => {
    const text =
      "A workflow is suitable when the repeatable steps can be written down.";
    const card = renderResult(
      explanation(
        text,
        "a workflow is suitable when the repeatable steps can be written down",
      ),
    );
    expect(card).not.toHaveTextContent("You wrote:");
    expect(card).toHaveTextContent(
      "use a workflow when you can write the steps down",
    );
  });

  it("still shows an excerpt from a longer explanation", () => {
    const text =
      "A workflow is suitable when the steps can be written down. An agent picks its own steps.";
    const card = renderResult(
      explanation(
        text,
        "A workflow is suitable when the steps can be written down",
      ),
    );
    expect(card).toHaveTextContent(
      "You wrote: “A workflow is suitable when the steps can be written down”",
    );
  });
});

function repairResult(
  status: "incorrect" | "missing" | "correct" | "not_covered" = "incorrect",
) {
  const result = explanation(
    "I described a workflow incorrectly.",
    "a workflow",
  );
  result.flags[0].status = status;
  result.counts.correct = 0;
  result.counts[status] = 1;
  return result;
}

function repairProps(result = repairResult()) {
  return {
    course,
    result,
    onExplainAgain: vi.fn(),
    onNextConcept: vi.fn(),
    map: null as ConceptMap | null,
    evidenceRevision: 0,
    onSessionExpired: vi.fn(),
    onFix: vi.fn(),
  };
}

async function reveal() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Get a hint" }));
  await user.click(
    await screen.findByRole("button", { name: "Show the passage" }),
  );
  return user;
}

function successfulHint() {
  return vi.spyOn(api, "getHint").mockResolvedValue({
    flag_id: 1,
    nudge: "Think about repeatable steps.",
    location: "slides.pdf",
    source: "cached",
  });
}

describe("Compare to Fix handoff", () => {
  it.each(["incorrect", "missing"] as const)(
    "opens revealed %s on the result's exact map and preserves the historical record",
    async (status) => {
      const hint = successfulHint();
      const result = repairResult(status);
      const original = structuredClone(result);
      const overlay = overlayFor(result);
      const props = repairProps(result);
      props.map = {
        id: 99,
        nodes: [{ id: "n1", label: "Other map concept" }],
      } as ConceptMap;
      render(<CompareResults {...props} />);
      // Fix is offered at once; the hint and passage stay optional.
      expect(
        screen.getByRole("button", { name: "Fix this concept" }),
      ).toBeVisible();
      if (result.flags[0].citation)
        expect(
          screen.queryByText(`“${result.flags[0].citation.quote}”`),
        ).not.toBeInTheDocument();
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Get a hint" }));
      expect(
        await screen.findByText(/Think about repeatable steps/),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Fix this concept" }),
      ).toBeVisible();
      await user.click(
        screen.getByRole("button", { name: "Show the passage" }),
      );
      await user.click(
        screen.getByRole("button", { name: "Fix this concept" }),
      );
      expect(props.onFix).toHaveBeenCalledWith({
        courseId: 1,
        mapId: 5,
        nodeId: "n1",
        label: "Workflow",
        explanationId: 7,
        flagId: 1,
        origin: "compare",
        reason: result.flags[0].reason,
        citation: result.flags[0].citation,
      });
      expect(hint).toHaveBeenCalledTimes(1);
      expect(result).toEqual(original);
      expect(overlayFor(result)).toEqual(overlay);
    },
  );

  it("keeps the hint and revealed passage after leaving Compare and coming back", async () => {
    const hint = successfulHint();
    const props = repairProps();
    const memory = { current: null as CompareMemory | null };
    const view = render(<CompareResults {...props} memory={memory} />);
    await reveal();
    const quote = `“${props.result.flags[0].citation!.quote}”`;
    expect(screen.getByText(quote)).toBeVisible();
    view.unmount();
    render(<CompareResults {...props} memory={memory} />);
    expect(screen.getByText(/Think about repeatable steps/)).toBeVisible();
    expect(screen.getByText(quote)).toBeVisible();
    expect(hint).toHaveBeenCalledTimes(1);
    cleanup();
    // A different saved result starts fresh.
    const other = repairResult();
    other.id = 8;
    render(<CompareResults {...repairProps(other)} memory={memory} />);
    expect(screen.queryByText(quote)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Get a hint" })).toBeVisible();
  });

  it.each(["correct", "not_covered"] as const)(
    "does not offer Fix for %s",
    (status) => {
      render(<CompareResults {...repairProps(repairResult(status))} />);
      expect(
        screen.queryByRole("button", { name: "Fix this concept" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Get a hint" }),
      ).not.toBeInTheDocument();
    },
  );

  it("does not offer Fix or hints for a disputed finding after revealing its original feedback", async () => {
    const hint = successfulHint();
    const props = repairProps();
    props.result.flags[0].disputed = true;
    props.result.counts.incorrect = 0;
    props.result.counts.disputed = 1;
    render(<CompareResults {...props} />);
    expect(screen.queryByRole("button", { name: "Get a hint" })).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Original feedback" }));
    expect(screen.getByText(/Original status: Contradicts your materials/)).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Fix this concept" }),
    ).not.toBeInTheDocument();
    expect(hint).not.toHaveBeenCalled();
  });

  it("does not offer Fix for an out-of-topic finding even after reveal", async () => {
    successfulHint();
    const props = repairProps();
    props.result.topic = ["n2"];
    render(<CompareResults {...props} />);
    await reveal();
    expect(
      screen.queryByRole("button", { name: "Fix this concept" }),
    ).not.toBeInTheDocument();
  });

  it("does not offer Fix for unjudged concepts", () => {
    const props = repairProps();
    props.result.flags = [];
    props.result.unjudged = ["n1"];
    render(<CompareResults {...props} />);
    expect(
      screen.queryByRole("button", { name: "Fix this concept" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/left unmarked/)).toBeVisible();
  });

  it("retains hint-failure reveal recovery and permits source-context recovery when the flag citation is gone", async () => {
    vi.spyOn(api, "getHint").mockRejectedValue(
      new ApiError("Hint unavailable", 503),
    );
    const props = repairProps();
    props.result.flags[0].citation = null;
    render(<CompareResults {...props} />);
    const user = await reveal();
    expect(screen.getByText(/Source no longer available/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Fix this concept" }));
    expect(props.onFix).toHaveBeenCalledWith(
      expect.objectContaining({ mapId: 5, nodeId: "n1", citation: null }),
    );
  });

  it("rejects old hint replies after source evidence changes", async () => {
    let resolve!: (hint: Hint) => void;
    const pending = new Promise<Hint>((done) => {
      resolve = done;
    });
    const hint = vi.spyOn(api, "getHint").mockReturnValue(pending);
    const props = repairProps();
    const view = render(<CompareResults {...props} />);
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Get a hint" }));
    view.rerender(<CompareResults {...props} evidenceRevision={1} />);
    expect(hint.mock.calls[0][1]?.aborted).toBe(true);
    await act(async () =>
      resolve({
        flag_id: 1,
        nudge: "Deleted-source hint",
        location: "gone.txt",
        source: "cached",
      }),
    );
    expect(screen.queryByText("Deleted-source hint")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Get a hint" })).toBeVisible();
  });
});

describe("Compare disputes", () => {
  it.each(["incorrect", "missing", "correct", "not_covered"] as const)(
    "offers a dispute for a saved %s flag without requiring a map, passage or hint",
    async (status) => {
      const props = repairProps(repairResult(status));
      props.result.flags[0].citation = null;
      props.result.topic = ["outside-this-flag"];
      const onDispute = vi.fn();
      const hint = vi.spyOn(api, "getHint");
      render(<CompareResults {...props} onDispute={onDispute} />);
      await userEvent.setup().click(screen.getByRole("button", { name: "Dispute this flag" }));
      expect(onDispute).toHaveBeenCalledExactlyOnceWith(props.result.flags[0]);
      expect(props.result.flags[0].disputed).toBe(false);
      expect(hint).not.toHaveBeenCalled();
    },
  );

  it("keeps disputed counts, badges, list dots and overlay neutral without changing history", async () => {
    const props = repairProps();
    props.result.flags[0].disputed = true;
    props.result.counts.incorrect = 0;
    props.result.counts.disputed = 1;
    const original = structuredClone(props.result);
    const onDispute = vi.fn();
    const view = render(<CompareResults {...props} onDispute={onDispute} />);
    const note = screen.getByRole("region", { name: "Selected finding" });
    expect(screen.getByText("1 disputed")).toHaveClass("compare-score__disputed");
    expect(screen.getByText("1 disputed").parentElement).not.toHaveClass("compare-score--wrong", "compare-score--correct");
    expect(view.container.querySelector(".finding-dot--disputed")).not.toBeNull();
    expect(note).toHaveClass("finding-note--disputed");
    expect(note).not.toHaveTextContent(props.result.flags[0].reason);
    expect(note).not.toHaveTextContent(props.result.flags[0].citation!.quote);
    expect(note).not.toHaveTextContent("Something here does not match");
    expect(screen.getByRole("button", { name: "Workflow : Disputed" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Dispute this flag" })).not.toBeInTheDocument();
    expect(overlayFor(props.result)).toEqual({ n1: "disputed" });
    const user = userEvent.setup();
    const disclosure = screen.getByRole("button", { name: "Original feedback" });
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await user.click(disclosure);
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    expect(note).toHaveTextContent("Original status: Contradicts your materials. This feedback is disputed.");
    expect(note).toHaveTextContent(props.result.flags[0].citation!.quote);
    await user.click(disclosure);
    expect(note).not.toHaveTextContent(props.result.flags[0].citation!.quote);
    expect(props.result).toEqual(original);
  });

  it("keeps the selected finding when a saved dispute moves it after active findings", () => {
    const props = repairProps();
    props.result.flags.push({ ...props.result.flags[0], id: 2, node_id: "n2", label: "Another topic", status: "missing" });
    props.result.counts.missing = 1;
    const view = render(<CompareResults {...props} onDispute={vi.fn()} />);
    const updated = structuredClone(props.result);
    updated.flags[0].disputed = true;
    updated.counts.incorrect = 0;
    updated.counts.disputed = 1;
    view.rerender(<CompareResults {...props} result={updated} onDispute={vi.fn()} />);
    const buttons = within(screen.getByRole("list", { name: "Flags" })).getAllByRole("button");
    expect(buttons[0]).toHaveAccessibleName("Another topic : Skipped");
    expect(buttons[1]).toHaveAccessibleName("Workflow : Disputed");
    expect(buttons[1]).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("region", { name: "Selected finding" })).toHaveTextContent("Workflow");
  });

  it("shows pending and recoverable errors without reporting an unsaved flag as disputed", async () => {
    const props = repairProps();
    const onDispute = vi.fn();
    const onRetryDisputeRefresh = vi.fn();
    const view = render(<CompareResults {...props} onDispute={onDispute}
      dispute={{ pending: true, flagId: 1, error: "", message: "" }} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Saving dispute…" }));
    expect(onDispute).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "Selected finding" })).not.toHaveTextContent("This flag is disputed");
    view.rerender(<CompareResults {...props} onDispute={onDispute} onRetryDisputeRefresh={onRetryDisputeRefresh}
      dispute={{ pending: false, flagId: 1, error: "Dispute may have been saved. Refresh results.", message: "", recoveryRequired: true }} />);
    expect(screen.getByRole("button", { name: "Dispute this flag" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Get a hint" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Refresh results" }));
    expect(onRetryDisputeRefresh).toHaveBeenCalledTimes(1);
    expect(onDispute).not.toHaveBeenCalled();
    view.rerender(<CompareResults {...props} onDispute={onDispute}
      dispute={{ pending: false, flagId: 1, error: "Could not save dispute. Try again.", message: "" }} />);
    expect(screen.getByRole("button", { name: "Dispute this flag" })).toBeEnabled();
  });

  it("aborts a pending hint and ignores its late answer when the flag becomes disputed", async () => {
    let resolve!: (value: Hint) => void;
    const hint = vi.spyOn(api, "getHint").mockReturnValue(new Promise((done) => { resolve = done; }));
    const props = repairProps();
    const view = render(<CompareResults {...props} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Get a hint" }));
    const updated = structuredClone(props.result);
    updated.flags[0].disputed = true;
    updated.counts.incorrect = 0;
    updated.counts.disputed = 1;
    view.rerender(<CompareResults {...props} result={updated} />);
    expect(hint.mock.calls[0][1]?.aborted).toBe(true);
    await act(async () => resolve({ flag_id: 1, nudge: "A late coaching hint", location: "notes.txt", source: "model" }));
    expect(screen.queryByText(/A late coaching hint/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Get a hint" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Original feedback" })).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps already revealed evidence under the disputed-history label", async () => {
    successfulHint();
    const props = repairProps();
    const view = render(<CompareResults {...props} />);
    await reveal();
    const updated = structuredClone(props.result);
    updated.flags[0].disputed = true;
    updated.counts.incorrect = 0;
    updated.counts.disputed = 1;
    view.rerender(<CompareResults {...props} result={updated} />);
    expect(screen.getByRole("button", { name: "Original feedback" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("region", { name: "Selected finding" })).toHaveTextContent(updated.flags[0].citation!.quote);
    expect(screen.queryByText(/Think about repeatable steps/)).not.toBeInTheDocument();
  });
});
