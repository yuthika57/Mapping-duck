// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Course, Notebook, Review } from "../lib/api";
import type { FixProgress } from "../lib/useCourseFix";
import NotebookScreen from "./NotebookScreen";

const course: Course = { id: 1, name: "Intro to Systems", document_count: 2 };

const notebook: Notebook = {
  course_id: 1,
  open_count: 2,
  fixed_count: 1,
  concept_count: 2,
  correct_count: 1,
  open: [
    {
      map_id: 5,
      node_id: "n2",
      label: "LRU",
      color: "red",
      reason: "Your notes say LRU evicts the entry unused longest.",
      citation: {
        passage_id: "p10",
        location: "notes.txt",
        quote: "LRU evicts the entry unused for the longest time",
      },
      student_quote: "LRU removes the oldest item added",
      explanation_id: 7,
      opened_at: "2026-11-28T10:00:00",
      times_red: 2,
      times_gray: 0,
      quiz_misses: 1,
    },
    {
      map_id: 5,
      node_id: "n3",
      label: "Write-back",
      color: "gray",
      reason: "You did not mention when a write-back cache writes to memory.",
      citation: null,
      student_quote: null,
      explanation_id: 7,
      opened_at: "2026-11-28T10:00:00",
      times_red: 0,
      times_gray: 1,
      quiz_misses: 0,
    },
  ],
  fixed: [
    {
      map_id: 5,
      node_id: "n1",
      label: "Eviction policy",
      fixed_at: "2026-11-29T09:00:00",
    },
  ],
};

const review: Review = {
  course_id: 1,
  open_count: 2,
  skipped_count: 1,
  items: [
    {
      map_id: 5,
      node_id: "n2",
      label: "LRU",
      color: "red",
      quiz_id: 12,
      times_red: 2,
      times_gray: 0,
      quiz_misses: 1,
    },
  ],
};

const loaded: FixProgress = {
  notebook,
  review,
  loading: false,
  stale: false,
  error: "",
  revision: 0,
};

function renderScreen(progress = loaded) {
  const props = {
    course,
    onStepChange: vi.fn(),
    onFix: vi.fn(),
    onStartReview: vi.fn(),
    onRefresh: vi.fn(),
    progress,
  };
  const rendered = render(<NotebookScreen {...props} />);
  return { ...props, ...rendered };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("NotebookScreen", () => {
  it("lists open topics weakest first with their source and the student's words", async () => {
    renderScreen();
    const list = await screen.findByRole("list", { name: "Topics to review" });
    const items = within(list).getAllByRole("listitem");
    expect(
      items.map((item) => within(item).getByRole("heading").textContent),
    ).toEqual(["LRU", "Write-back"]);
    expect(within(items[0]).getByText("Wrong idea")).toBeVisible();
    expect(
      within(items[0]).getByText(/LRU removes the oldest item added/),
    ).toBeVisible();
    expect(
      within(items[0]).getByText(
        /LRU evicts the entry unused for the longest time/,
      ),
    ).toBeVisible();
    expect(
      within(items[0]).getByText(/2 wrong answers · 1 quiz miss/),
    ).toBeVisible();
    expect(within(items[1]).getByText("Missing")).toBeVisible();
    expect(within(items[1]).getByText(/Source file deleted/)).toBeVisible();
    expect(screen.getByText("2 topics to review")).toBeVisible();
  });

  it("shows the review queue, the skipped count and the fixed concepts", async () => {
    renderScreen();
    const queue = await screen.findByRole("list", { name: "Review queue" });
    expect(within(queue).getByText("Saved quiz ready")).toBeVisible();
    expect(screen.getByText(/1 topic is not on your newest map/)).toBeVisible();
    expect(screen.getByText("Fixed since (1 concept)")).toBeInTheDocument();
    expect(
      within(
        screen.getByRole("list", { name: "Fixed concepts", hidden: true }),
      ).getByText(/Eviction policy/),
    ).toBeInTheDocument();
  });

  it("passes exact Notebook targets and matches saved quizzes by both map and node", async () => {
    const user = userEvent.setup();
    const { onFix, onStartReview, onStepChange } = renderScreen();
    const buttons = screen.getAllByRole("button", { name: "Fix this concept" });
    await user.click(buttons[0]);
    expect(onFix).toHaveBeenLastCalledWith({
      courseId: 1,
      mapId: 5,
      nodeId: "n2",
      label: "LRU",
      explanationId: 7,
      origin: "notebook",
      quizId: 12,
      reason: notebook.open[0].reason,
      citation: notebook.open[0].citation,
    });
    await user.click(buttons[1]);
    expect(onFix).toHaveBeenLastCalledWith(
      expect.objectContaining({ mapId: 5, nodeId: "n3", quizId: undefined }),
    );
    await user.click(
      screen.getByRole("button", { name: "Start weak topic review" }),
    );
    expect(onStartReview).toHaveBeenCalledTimes(1);
    expect(onStepChange).not.toHaveBeenCalled();
  });

  it("does not reuse a quiz for the same node key on a different map", async () => {
    const user = userEvent.setup();
    const { onFix } = renderScreen({
      ...loaded,
      review: { ...review, items: [{ ...review.items[0], map_id: 9 }] },
    });
    await user.click(
      screen.getAllByRole("button", { name: "Fix this concept" })[0],
    );
    expect(onFix).toHaveBeenCalledWith(
      expect.objectContaining({ mapId: 5, nodeId: "n2", quizId: undefined }),
    );
  });

  it("shows an honest empty state and points to Explain", async () => {
    const user = userEvent.setup();
    const { onStepChange } = renderScreen({
      ...loaded,
      notebook: {
        course_id: 1,
        open_count: 0,
        fixed_count: 0,
        concept_count: 2,
        correct_count: 0,
        open: [],
        fixed: [],
      },
      review: { course_id: 1, open_count: 0, skipped_count: 0, items: [] },
    });
    expect(await screen.findByText("Nothing to revisit yet")).toBeVisible();
    expect(screen.getByText("All caught up")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Start weak topic review" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Explain a topic" }));
    expect(onStepChange).toHaveBeenCalledWith("explain");
  });

  it("suppresses stale citations immediately and retries shared progress with GET-only callback", async () => {
    const user = userEvent.setup();
    const rendered = renderScreen();
    expect(
      screen.getByText(/LRU evicts the entry unused for the longest time/),
    ).toBeVisible();
    rendered.rerender(
      <NotebookScreen
        {...rendered}
        progress={{ ...loaded, stale: true, error: "Progress unavailable" }}
      />,
    );
    expect(
      screen.queryByText(/LRU evicts the entry unused for the longest time/),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Progress unavailable");
    await user.click(screen.getByRole("button", { name: "Reload notebook" }));
    expect(rendered.onRefresh).toHaveBeenCalledTimes(1);
  });

  it("consumes refreshed shared progress after a partial attempt", () => {
    const rendered = renderScreen();
    const updated = {
      ...loaded,
      revision: 1,
      notebook: {
        ...notebook,
        open_count: 1,
        fixed_count: 2,
        concept_count: 2,
        correct_count: 2,
        open: [notebook.open[0]],
        fixed: [
          ...notebook.fixed,
          {
            map_id: 5,
            node_id: "n3",
            label: "Write-back",
            fixed_at: "2026-12-02T10:00:00",
          },
        ],
      },
    };
    rendered.rerender(<NotebookScreen {...rendered} progress={updated} />);
    expect(screen.getByText("1 topic to review")).toBeVisible();
    expect(
      within(
        screen.getByRole("list", { name: "Topics to review" }),
      ).getAllByRole("listitem"),
    ).toHaveLength(1);
    expect(
      within(
        screen.getByRole("list", { name: "Fixed concepts", hidden: true }),
      ).getByText(/Write-back/),
    ).toBeInTheDocument();
  });

  it("requests shared progress once for an uninitialized or invalidated course", () => {
    const { onRefresh } = renderScreen({
      ...loaded,
      notebook: null,
      review: null,
      stale: true,
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Opening your notebook",
    );
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("describes queue truncation separately from skipped topics", () => {
    renderScreen({ ...loaded, review: { ...review, open_count: 14 } });
    expect(screen.getByText(/Showing up to 10 topics/)).toBeVisible();
    expect(screen.getByText(/1 topic is not on your newest map/)).toBeVisible();
  });
});
