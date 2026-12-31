// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Course, Notebook, NotebookOpenItem, Review } from "../lib/api";
import type { FixProgress } from "../lib/useCourseFix";
import NotebookScreen from "./NotebookScreen";

// More NotebookScreen cases: wording for counts, history lines, dates,
// loading/error/mismatched states and what "Fix this concept" sends.

const course: Course = { id: 1, name: "Operating Systems", document_count: 3 };

function openItem(overrides: Partial<NotebookOpenItem> = {}): NotebookOpenItem {
  return {
    map_id: 5,
    node_id: "n1",
    label: "TLB",
    color: "red",
    reason: "Your answer mixes up the TLB and the page table.",
    citation: { passage_id: "p3", location: "week6.pdf, page 2", quote: "The TLB caches translations." },
    student_quote: "the TLB stores every page",
    explanation_id: 11,
    opened_at: "2026-11-30T12:00:00",
    times_red: 1,
    times_gray: 0,
    quiz_misses: 0,
    ...overrides,
  };
}

function notebookWith(open: NotebookOpenItem[], fixed: Notebook["fixed"] = []): Notebook {
  return {
    course_id: course.id,
    open_count: open.length,
    fixed_count: fixed.length,
    concept_count: 10,
    correct_count: 3,
    open,
    fixed,
  };
}

function reviewWith(items: Review["items"] = [], extra: Partial<Review> = {}): Review {
  return {
    course_id: course.id,
    open_count: items.length,
    skipped_count: 0,
    items,
    ...extra,
  };
}

function progressWith(overrides: Partial<FixProgress> = {}): FixProgress {
  return {
    notebook: notebookWith([openItem()]),
    review: reviewWith(),
    loading: false,
    stale: false,
    error: "",
    revision: 0,
    ...overrides,
  };
}

function renderScreen(progress: FixProgress) {
  const props = {
    course,
    onStepChange: vi.fn(),
    onFix: vi.fn(),
    onStartReview: vi.fn(),
    onRefresh: vi.fn(),
    progress,
  };
  render(<NotebookScreen {...props} />);
  return props;
}

afterEach(cleanup);

describe("NotebookScreen counts and wording", () => {
  it("says one topic in the singular", () => {
    renderScreen(progressWith());
    expect(screen.getByText("1 topic to review")).toBeVisible();
  });

  it("says several topics in the plural", () => {
    renderScreen(progressWith({
      notebook: notebookWith([openItem(), openItem({ node_id: "n2", label: "Page table" })]),
    }));
    expect(screen.getByText("2 topics to review")).toBeVisible();
  });

  it("shows All caught up when nothing is open", () => {
    renderScreen(progressWith({ notebook: notebookWith([]) }));
    expect(screen.getByText("All caught up")).toBeVisible();
    expect(screen.getByText("Nothing to revisit yet")).toBeVisible();
  });

  it("says everything is fixed when there are fixed topics but none open", () => {
    renderScreen(progressWith({
      notebook: notebookWith([], [{ map_id: 5, node_id: "n9", label: "Paging", fixed_at: "2026-12-01T08:00:00" }]),
    }));
    expect(screen.getByText("Nothing left to revisit")).toBeVisible();
    expect(screen.getByText(/All flagged topics are fixed/)).toBeVisible();
  });

  it("counts fixed concepts in the singular and plural", () => {
    const fixed = (n: number) => Array.from({ length: n }, (_, i) => ({
      map_id: 5, node_id: `f${i}`, label: `Fixed ${i}`, fixed_at: "2026-12-01T08:00:00",
    }));
    renderScreen(progressWith({ notebook: notebookWith([], fixed(1)) }));
    expect(screen.getByText(/Fixed since \(\s*1 concept\s*\)/)).toBeInTheDocument();
    cleanup();
    renderScreen(progressWith({ notebook: notebookWith([], fixed(3)) }));
    expect(screen.getByText(/Fixed since \(\s*3 concepts\s*\)/)).toBeInTheDocument();
  });
});

describe("NotebookScreen open items", () => {
  it("labels red as a wrong idea and gray as missing", () => {
    renderScreen(progressWith({
      notebook: notebookWith([
        openItem(),
        openItem({ node_id: "n2", label: "Page table", color: "gray", student_quote: null }),
      ]),
    }));
    const items = within(screen.getByRole("list", { name: "Topics to review" })).getAllByRole("listitem");
    expect(within(items[0]).getByText("Wrong idea")).toBeVisible();
    expect(within(items[1]).getByText("Missing")).toBeVisible();
  });

  it("hides the student's words when there are none", () => {
    renderScreen(progressWith({ notebook: notebookWith([openItem({ student_quote: null })]) }));
    expect(screen.queryByText("You wrote:")).not.toBeInTheDocument();
  });

  it("explains a deleted source file", () => {
    renderScreen(progressWith({ notebook: notebookWith([openItem({ citation: null })]) }));
    expect(screen.getByText(/Source file deleted/)).toBeVisible();
    expect(screen.queryByText("Earlier source:")).not.toBeInTheDocument();
  });

  it("shows the source location beside its quote", () => {
    renderScreen(progressWith());
    expect(screen.getByText(/The TLB caches translations/)).toBeVisible();
    expect(screen.getByText(/week6\.pdf, page 2/)).toBeVisible();
  });

  it.each([
    [{ times_red: 1 }, "1 wrong answer"],
    [{ times_red: 3 }, "3 wrong answers"],
    [{ times_red: 0, times_gray: 1 }, "1 time missed"],
    [{ times_red: 0, times_gray: 2 }, "2 times missed"],
    [{ times_red: 0, quiz_misses: 1 }, "1 quiz miss"],
    [{ times_red: 0, quiz_misses: 4 }, "4 quiz misses"],
  ])("writes the history %o as %s", (counts, text) => {
    renderScreen(progressWith({ notebook: notebookWith([openItem(counts)]) }));
    expect(screen.getByText(new RegExp(text))).toBeVisible();
  });

  it("joins several history parts with dots", () => {
    renderScreen(progressWith({
      notebook: notebookWith([openItem({ times_red: 2, times_gray: 1, quiz_misses: 1 })]),
    }));
    expect(screen.getByText(/2 wrong answers · 1 time missed · 1 quiz miss · added/)).toBeVisible();
  });

  it("shows only the date added when there is no history", () => {
    renderScreen(progressWith({
      notebook: notebookWith([openItem({ times_red: 0, times_gray: 0, quiz_misses: 0 })]),
    }));
    const foot = screen.getByText(/^added /);
    expect(foot.textContent).not.toContain("·");
  });

  it("formats the date added as month and day", () => {
    renderScreen(progressWith());
    expect(screen.getByText(/added Nov 30/)).toBeVisible();
  });

  it("leaves the date blank rather than showing Invalid Date", () => {
    renderScreen(progressWith({ notebook: notebookWith([openItem({ opened_at: "not a date" })]) }));
    expect(screen.queryByText(/Invalid Date/)).not.toBeInTheDocument();
  });
});

describe("NotebookScreen Fix", () => {
  it("sends the full target with the queued quiz for that concept", async () => {
    const props = renderScreen(progressWith({
      review: reviewWith([{
        map_id: 5, node_id: "n1", label: "TLB", color: "red", quiz_id: 44,
        times_red: 1, times_gray: 0, quiz_misses: 0,
      }]),
    }));
    await userEvent.setup().click(screen.getByRole("button", { name: "Fix this concept" }));
    expect(props.onFix).toHaveBeenCalledWith({
      courseId: 1,
      mapId: 5,
      nodeId: "n1",
      label: "TLB",
      explanationId: 11,
      origin: "notebook",
      quizId: 44,
      reason: "Your answer mixes up the TLB and the page table.",
      citation: { passage_id: "p3", location: "week6.pdf, page 2", quote: "The TLB caches translations." },
    });
  });

  it("sends no quiz when the concept is not queued", async () => {
    const props = renderScreen(progressWith());
    await userEvent.setup().click(screen.getByRole("button", { name: "Fix this concept" }));
    expect(props.onFix.mock.calls[0][0].quizId).toBeUndefined();
  });

  it("fixes the right concept when there are several", async () => {
    const props = renderScreen(progressWith({
      notebook: notebookWith([openItem(), openItem({ node_id: "n7", label: "Swap" })]),
    }));
    const buttons = screen.getAllByRole("button", { name: "Fix this concept" });
    await userEvent.setup().click(buttons[1]);
    expect(props.onFix.mock.calls[0][0]).toMatchObject({ nodeId: "n7", label: "Swap" });
  });

  it("goes to Explain from the empty state", async () => {
    const props = renderScreen(progressWith({ notebook: notebookWith([]) }));
    await userEvent.setup().click(screen.getByRole("button", { name: "Explain a topic" }));
    expect(props.onStepChange).toHaveBeenCalledWith("explain");
  });
});

describe("NotebookScreen review side", () => {
  it("marks queued topics that already have a saved quiz", () => {
    renderScreen(progressWith({
      review: reviewWith([
        { map_id: 5, node_id: "n1", label: "TLB", color: "red", quiz_id: 9, times_red: 1, times_gray: 0, quiz_misses: 0 },
        { map_id: 5, node_id: "n2", label: "Swap", color: "gray", quiz_id: null, times_red: 0, times_gray: 1, quiz_misses: 0 },
      ]),
    }));
    const queue = within(screen.getByRole("list", { name: "Review queue" })).getAllByRole("listitem");
    expect(within(queue[0]).getByText("Saved quiz ready")).toBeVisible();
    expect(within(queue[1]).queryByText("Saved quiz ready")).not.toBeInTheDocument();
  });

  it("starts the review", async () => {
    const props = renderScreen(progressWith({
      review: reviewWith([{ map_id: 5, node_id: "n1", label: "TLB", color: "red", quiz_id: null, times_red: 1, times_gray: 0, quiz_misses: 0 }]),
    }));
    await userEvent.setup().click(screen.getByRole("button", { name: "Start weak topic review" }));
    expect(props.onStartReview).toHaveBeenCalledTimes(1);
  });

  it("says there is nothing to review with an empty queue", () => {
    renderScreen(progressWith());
    expect(screen.getByText("No topics to review right now.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Start weak topic review" })).not.toBeInTheDocument();
  });

  it("explains one skipped topic in the singular", () => {
    renderScreen(progressWith({ review: reviewWith([], { open_count: 1, skipped_count: 1 }) }));
    expect(screen.getByText("No topics to quiz on your newest map.")).toBeVisible();
    expect(screen.getByText(/1 topic is not on your newest map\. Choose it/)).toBeVisible();
  });

  it("explains several skipped topics in the plural", () => {
    renderScreen(progressWith({ review: reviewWith([], { open_count: 3, skipped_count: 3 }) }));
    expect(screen.getByText(/3 topics are not on your newest map\. Choose them/)).toBeVisible();
  });
});

describe("NotebookScreen loading and errors", () => {
  it("shows the error with a reload button", async () => {
    const props = renderScreen(progressWith({ error: "Could not load your notebook." }));
    expect(screen.getByText("Could not load your notebook.")).toBeVisible();
    await userEvent.setup().click(screen.getByRole("button", { name: "Reload notebook" }));
    expect(props.onRefresh).toHaveBeenCalled();
  });

  it("does not refresh by itself while an error is shown", () => {
    const props = renderScreen(progressWith({ error: "Down." }));
    expect(props.onRefresh).not.toHaveBeenCalled();
  });

  it("shows the opening message while loading and does not ask again", () => {
    const props = renderScreen(progressWith({ loading: true }));
    expect(screen.getByRole("status")).toHaveTextContent("Opening your notebook…");
    expect(props.onRefresh).not.toHaveBeenCalled();
  });

  it("asks for data when it is stale", () => {
    const props = renderScreen(progressWith({ stale: true }));
    expect(screen.getByRole("status")).toHaveTextContent("Opening your notebook…");
    expect(props.onRefresh).toHaveBeenCalled();
  });

  it("waits when the data belongs to another course", () => {
    renderScreen(progressWith({ notebook: { ...notebookWith([openItem()]), course_id: 99 } }));
    expect(screen.getByRole("status")).toHaveTextContent("Opening your notebook…");
    expect(screen.queryByText("TLB")).not.toBeInTheDocument();
  });

  it("waits when only the review is missing", () => {
    const props = renderScreen(progressWith({ review: null }));
    expect(screen.getByRole("status")).toHaveTextContent("Opening your notebook…");
    expect(props.onRefresh).toHaveBeenCalled();
  });
});
