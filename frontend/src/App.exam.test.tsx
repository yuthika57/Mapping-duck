// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { api, type ConceptMap } from "./lib/api";
import {
  examFixture,
  examAttemptFixture,
  examSummary,
  examMapFixture,
} from "./test/examFixtures";

const conceptMap: ConceptMap = {
  ...examMapFixture,
  removed_count: 0,
  sources: [{ document_id: 10, filename: "systems.txt", deleted: false }],
  nodes: ["Caching", "Memory", "Scheduling"].map((label, index) => ({
    id: `n${index + 1}`,
    label,
    summary: `About ${label}`,
    confidence: 1,
    check_this: false,
    citations: [
      {
        passage_id: "p1",
        location: "systems.txt",
        quote: "Caching stores data for quicker repeated access.",
      },
    ],
  })),
  edges: [
    {
      edge_id: 1,
      source: "n1",
      target: "n2",
      relation: "uses",
      confidence: 1,
      citations: [
        {
          passage_id: "p1",
          location: "systems.txt",
          quote: "Caching stores data for quicker repeated access.",
        },
      ],
    },
  ],
};
const maps = [conceptMap];
function navigate(name: string) {
  fireEvent.click(
    within(
      screen.getByRole("navigation", { name: "Study workflow" }),
    ).getByRole("button", { name }),
  );
}
async function openExam() {
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Open exam 21" })).toBeEnabled(),
  );
  fireEvent.click(screen.getByRole("button", { name: "Open exam 21" }));
  await screen.findByRole("textbox", { name: /Question 1/ });
}
async function grade() {
  screen
    .getAllByRole("textbox")
    .filter((field) => field.tagName === "TEXTAREA")
    .forEach((field, index) =>
      fireEvent.change(field, { target: { value: `Answer to q${index + 1}` } }),
    );
  fireEvent.click(
    screen.getByRole("button", { name: "Submit all three answers" }),
  );
  await screen.findByRole("heading", { name: "This exam's results" });
}
beforeEach(() => {
  sessionStorage.clear();
  window.history.replaceState(null, "", "/#exam");
  maps.splice(0, maps.length, conceptMap);
  vi.spyOn(api, "me").mockResolvedValue({
    id: 7,
    email: "student@example.test",
    role: "student",
  });
  vi.spyOn(api, "health").mockResolvedValue({ status: "ok", database: "ok" });
  vi.spyOn(api, "listCourses").mockResolvedValue([
    { id: 1, name: "Systems", document_count: 1 },
  ]);
  vi.spyOn(api, "listDocuments").mockResolvedValue([
    {
      id: 10,
      course_id: 1,
      filename: "systems.txt",
      file_type: "txt",
      kind: "notes",
      size_bytes: 100,
      unit_count: 1,
      passage_count: 1,
    },
  ]);
  vi.spyOn(api, "listMaps").mockImplementation(async () => [...maps]);
  vi.spyOn(api, "getMap").mockImplementation(async (id) => ({
    ...conceptMap,
    id,
  }));
  vi.spyOn(api, "listPassages").mockResolvedValue([]);
  vi.spyOn(api, "listExplanations").mockResolvedValue([]);
  vi.spyOn(api, "getNotebook").mockResolvedValue({
    course_id: 1,
    open_count: 0,
    fixed_count: 0,
    concept_count: 3,
    correct_count: 1,
    open: [],
    fixed: [],
  });
  vi.spyOn(api, "getReview").mockResolvedValue({
    course_id: 1,
    open_count: 0,
    skipped_count: 0,
    items: [],
  });
  vi.spyOn(api, "listExams").mockImplementation(async (mapId) => ({
    items: mapId === 5 ? [examSummary] : [],
    next_cursor: null,
  }));
  vi.spyOn(api, "getExam").mockResolvedValue(examFixture);
  vi.spyOn(api, "listExamAttempts").mockResolvedValue({
    items: [
      {
        id: 42,
        exam_id: 21,
        state: "completed",
        created_at: examAttemptFixture.created_at,
        grading_complete: true,
      },
    ],
    next_cursor: null,
  });
  vi.spyOn(api, "getExamAttempt").mockResolvedValue(examAttemptFixture);
  vi.spyOn(api, "submitExamAttempt").mockResolvedValue(examAttemptFixture);
  vi.spyOn(api, "createExam").mockResolvedValue(examFixture);
  vi.spyOn(api, "createQuiz").mockRejectedValue(
    new Error("Quiz generation must be explicit"),
  );
  vi.spyOn(api, "createExplanation").mockRejectedValue(
    new Error("Exam is not Compare"),
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("Exam workspace integration", () => {
  it("opens the Exam route with its desk duck, preserves answers across steps and leaves course progress unchanged", async () => {
    render(<App />);
    await screen.findByRole("heading", { name: "Exam mode" });
    expect(
      within(
        screen.getByRole("navigation", { name: "Study workflow" }),
      ).getByRole("button", { name: "Exam" }),
    ).toHaveAttribute("aria-current", "step");
    // Exam shows only the desk duck in its hero, not the header duck panel.
    expect(
      screen.queryByRole("complementary", { name: "Talk with the duck" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("img", {
        name: "Duck working through his own exam at a tiny desk",
      }),
    ).toBeVisible();
    await openExam();
    const answer = screen.getByRole("textbox", { name: /Question 1/ });
    fireEvent.change(answer, { target: { value: "My draft first answer" } });
    navigate("Notebook");
    await screen.findByRole("heading", { name: /notebook/i });
    navigate("Exam");
    expect(
      await screen.findByRole("textbox", { name: /Question 1/ }),
    ).toHaveValue("My draft first answer");
    expect(api.createExam).not.toHaveBeenCalled();
    expect(api.submitExamAttempt).not.toHaveBeenCalled();
    const progress = screen.getByRole("region", {
      name: "Growing duck progress",
    });
    expect(
      within(progress).getByText("1 of 3 concepts correct"),
    ).toBeInTheDocument();
    const priorNotebookReads = vi.mocked(api.getNotebook).mock.calls.length;
    await grade();
    expect(api.submitExamAttempt).toHaveBeenCalledOnce();
    expect(api.createExplanation).not.toHaveBeenCalled();
    expect(api.getNotebook).toHaveBeenCalledTimes(priorNotebookReads);
    expect(
      within(progress).getByText("1 of 3 concepts correct"),
    ).toBeInTheDocument();
    const untested = screen.getByText("Scheduling").closest("li")!;
    expect(within(untested).getByText("Untested")).toBeInTheDocument();
  });

  it("starts from the selected saved map, enters exact-map Fix, and returns to the saved exam after another map is selected", async () => {
    maps.unshift({ ...conceptMap, id: 9, created_at: "2026-12-04T13:00:00" });
    window.history.replaceState(null, "", "/#map");
    render(<App />);
    await screen.findByRole("heading", { name: "Your reference map" });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Start exam" })).toBeEnabled(),
    );
    fireEvent.change(screen.getByLabelText("Saved map"), {
      target: { value: "5" },
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Start exam" })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Start exam" }));
    await screen.findByRole("heading", { name: "Exam mode" });
    expect(screen.getByLabelText("Saved map")).toHaveValue("5");
    await openExam();
    await grade();
    fireEvent.click(screen.getByRole("button", { name: "Practice Memory" }));
    await screen.findByRole("heading", { name: "Memory" });
    expect(
      screen.getByRole("button", { name: "Back to exam results" }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Create quiz" })).toBeEnabled(),
    );
    expect(api.createQuiz).not.toHaveBeenCalled();
    navigate("Exam");
    fireEvent.change(screen.getByLabelText("Saved map"), {
      target: { value: "9" },
    });
    await waitFor(() =>
      expect(screen.getByLabelText("Saved map")).toHaveValue("9"),
    );
    navigate("Fix");
    fireEvent.click(
      screen.getByRole("button", { name: "Back to exam results" }),
    );
    await screen.findByRole("heading", { name: "This exam's results" });
    expect(screen.getByLabelText("Saved map")).toHaveValue("5");
    expect(api.getExamAttempt).toHaveBeenCalledWith(
      42,
      expect.any(AbortSignal),
    );
    expect(api.submitExamAttempt).toHaveBeenCalledOnce();
    expect(api.createExam).not.toHaveBeenCalled();
    expect(api.createQuiz).not.toHaveBeenCalled();
  });
});
