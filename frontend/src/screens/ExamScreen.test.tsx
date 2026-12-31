// @vitest-environment jsdom
import { useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, type ExamAttempt } from "../lib/api";
import { useCourseExam, type CourseExamController } from "../lib/useCourseExam";
import {
  examFixture,
  examAttemptFixture,
  examSummary,
  examMapFixture,
} from "../test/examFixtures";
import ExamScreen from "./ExamScreen";

let controller: CourseExamController;
const fix = vi.fn(),
  expired = vi.fn(),
  onMap = vi.fn();
function Harness() {
  const [courseId] = useState(1);
  const exam = useCourseExam({
    courseId,
    userId: 7,
    onSessionExpired: expired,
  });
  controller = exam;
  return (
    <ExamScreen
      course={{ id: 1, name: "Systems", document_count: 1 }}
      maps={[examMapFixture]}
      selectedMapId={5}
      exam={exam}
      onFix={fix}
      onMap={onMap}
      onSessionExpired={expired}
    />
  );
}
async function open() {
  render(<Harness />);
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Open exam 21" })).toBeEnabled(),
  );
  fireEvent.click(screen.getByRole("button", { name: "Open exam 21" }));
  await screen.findByRole("textbox", { name: /Question 1/ });
}
function answers() {
  screen
    .getAllByRole("textbox")
    .forEach((field, index) =>
      fireEvent.change(field, { target: { value: `Answer to q${index + 1}` } }),
    );
}
async function grade() {
  await open();
  answers();
  fireEvent.click(
    screen.getByRole("button", { name: "Submit all three answers" }),
  );
  await screen.findByRole("heading", { name: "This exam's results" });
}
beforeEach(() => {
  sessionStorage.clear();
  vi.spyOn(api, "listExams").mockResolvedValue({
    items: [examSummary],
    next_cursor: null,
  });
  vi.spyOn(api, "getExam").mockResolvedValue(examFixture);
  vi.spyOn(api, "listExamAttempts").mockResolvedValue({
    items: [],
    next_cursor: null,
  });
  vi.spyOn(api, "getExamAttempt").mockResolvedValue(examAttemptFixture);
  vi.spyOn(api, "createExam").mockResolvedValue(examFixture);
  vi.spyOn(api, "submitExamAttempt").mockResolvedValue(examAttemptFixture);
  vi.spyOn(api, "getPassage").mockResolvedValue({
    id: "p1",
    document_id: 1,
    unit: null,
    location: "systems.txt",
    text: "Full course passage.",
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  sessionStorage.clear();
});

async function failGrading() {
  await open();
  answers();
  const failed = {
    ...examAttemptFixture,
    id: 40,
    state: "failed",
    results: null,
    grading_complete: false,
  } as unknown as ExamAttempt;
  let requestId = "";
  vi.mocked(api.submitExamAttempt).mockImplementationOnce(async (_exam, id) => {
    requestId = id;
    throw new ApiError("Exam grading is unavailable.", 502);
  });
  vi.spyOn(api, "getExamRequest").mockImplementation(async () => ({
    request_id: requestId,
    operation: "grade",
    state: "failed",
    map_id: examFixture.map_id,
    course_id: 1,
    exam_id: examFixture.id,
    attempt_id: 40,
    // Reworded on purpose: Retry depends on error_code, not this text.
    error: "The grader is down for a moment.",
    error_code: "grading_unavailable",
  }));
  vi.mocked(api.getExamAttempt).mockResolvedValue(failed);
  fireEvent.click(
    screen.getByRole("button", { name: "Submit all three answers" }),
  );
  return screen.findByRole("button", { name: "Retry grading" });
}

describe("Exam screen", () => {
  it("checks a failed grading request itself and offers Retry grading with the saved answers", async () => {
    const retry = await failGrading();
    expect(api.getExamRequest).toHaveBeenCalledOnce();
    expect(retry).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: "Check request status" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/Grading didn’t finish, so nothing was scored/)).toBeVisible();
    expect(
      screen.getByText(/Each retry counts toward your AI usage limit/),
    ).toBeVisible();
    expect(screen.queryByText(/check the request status/)).not.toBeInTheDocument();
    screen.getAllByRole("textbox").forEach((field, index) => {
      expect(field).toBeEnabled();
      expect(field).toHaveValue(`Answer to q${index + 1}`);
    });
    fireEvent.click(retry);
    await screen.findByRole("heading", { name: "This exam's results" });
    const calls = vi.mocked(api.submitExamAttempt).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1][2]).toEqual(calls[0][2]);
    expect(calls[1][1]).not.toBe(calls[0][1]); // a fresh request ID
  });
  it("keeps the status check when a failed grade is still pending on the server", async () => {
    await open();
    answers();
    vi.mocked(api.submitExamAttempt).mockRejectedValueOnce(
      new ApiError("Exam grading is unavailable.", 503),
    );
    vi.spyOn(api, "getExamRequest").mockImplementation(async (requestId) => ({
      request_id: requestId,
      operation: "grade",
      state: "pending",
      map_id: examFixture.map_id,
      course_id: 1,
      exam_id: examFixture.id,
      attempt_id: null,
      error: null,
    }));
    fireEvent.click(
      screen.getByRole("button", { name: "Submit all three answers" }),
    );
    expect(
      await screen.findByRole("button", { name: "Check request status" }),
    ).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Submit all three answers" }),
    ).toBeDisabled();
  });
  it("labels the first exam on a map as a practice exam", async () => {
    vi.mocked(api.listExams).mockResolvedValue({ items: [], next_cursor: null });
    render(<Harness />);
    expect(
      await screen.findByRole("button", { name: "Create practice exam" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Create another exam" }),
    ).not.toBeInTheDocument();
  });
  it("renders exactly three short answers with no early feedback and focuses a missing answer", async () => {
    await open();
    expect(screen.getAllByRole("textbox")).toHaveLength(3);
    expect(screen.queryByText(/Expected idea/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Caching stores data/)).not.toBeInTheDocument();
    const fields = screen.getAllByRole("textbox");
    fireEvent.change(fields[0], { target: { value: "First answer" } });
    fireEvent.change(fields[1], { target: { value: "Second answer" } });
    fireEvent.blur(fields[1]);
    expect(api.submitExamAttempt).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Submit all three answers" }),
    );
    expect(api.submitExamAttempt).not.toHaveBeenCalled();
    expect(fields[2]).toHaveFocus();
    expect(fields[0]).toHaveValue("First answer");
  });
  it("submits all three once, shows separate coverage, and leaves unasked content neutral", async () => {
    await grade();
    expect(api.submitExamAttempt).toHaveBeenCalledOnce();
    expect(api.submitExamAttempt).toHaveBeenCalledWith(
      21,
      expect.any(String),
      examAttemptFixture.answers,
    );
    expect(
      screen.getByRole("heading", { name: "This exam's results" }),
    ).toHaveFocus();
    const scheduling = screen.getByText("Scheduling").closest("li")!;
    expect(within(scheduling).getByText("Untested")).toBeInTheDocument();
    expect(
      within(scheduling).getByText("Not asked in these three questions."),
    ).toBeInTheDocument();
    expect(within(scheduling).queryByRole("button")).not.toBeInTheDocument();
    expect(screen.getByRole("table")).toHaveAccessibleName(
      "Coverage of this saved map",
    );
    const coverage = within(screen.getByRole("table"));
    expect(
      coverage.getAllByRole("columnheader").map((cell) => cell.textContent),
    ).toEqual(["This exam", "Concepts", "Relationships"]);
    expect(
      within(coverage.getByRole("row", { name: "Untested 1 0" }))
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ).toEqual(["1", "0"]);
    expect(screen.queryByText(/^Missing$/)).not.toBeInTheDocument();
    expect(
      screen.getByText(/Course progress in the header/),
    ).toBeInTheDocument();
  });
  it("offers exact-map endpoint Fix actions and cites full passages after grading", async () => {
    await grade();
    fireEvent.click(screen.getByRole("button", { name: "Practice Memory" }));
    expect(fix).toHaveBeenCalledWith(
      expect.objectContaining({
        courseId: 1,
        mapId: 5,
        nodeId: "n2",
        label: "Memory",
        origin: "exam",
        examId: 21,
        attemptId: 42,
        relationshipContext: "Caching uses Memory",
      }),
    );
    expect(fix.mock.calls[0][0]).not.toHaveProperty("flagId");
    expect(fix.mock.calls[0][0]).not.toHaveProperty("explanationId");
    fireEvent.click(
      screen.getAllByRole("button", { name: "Read full passage" })[0],
    );
    await screen.findByText("Full course passage.");
    expect(api.getPassage).toHaveBeenCalledWith("p1", expect.any(AbortSignal));
  });
  it("retakes the same questions without regeneration or early grading feedback", async () => {
    await grade();
    fireEvent.click(
      screen.getByRole("button", { name: "Retake these questions" }),
    );
    expect(screen.getAllByRole("textbox")).toHaveLength(3);
    screen
      .getAllByRole("textbox")
      .forEach((field) => expect(field).toHaveValue(""));
    expect(screen.queryByText(/Expected idea/)).not.toBeInTheDocument();
    expect(api.createExam).not.toHaveBeenCalled();
    expect(api.submitExamAttempt).toHaveBeenCalledOnce();
  });
  it("immediately removes deleted source excerpts and readers while preserving historical grades", async () => {
    await grade();
    fireEvent.click(
      screen.getAllByRole("button", { name: "Read full passage" })[0],
    );
    await screen.findByText("Full course passage.");
    act(() => controller.invalidateSources(1));
    expect(screen.queryByText("Full course passage.")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Caching stores data for quicker/),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/Expected idea/)).not.toBeInTheDocument();
    expect(screen.getAllByText(/Source unavailable/)).toHaveLength(3);
    expect(
      screen.getByRole("heading", { name: "This exam's results" }),
    ).toBeInTheDocument();
  });
  it("explains abstention without negative coaching or a Fix action", async () => {
    const result: ExamAttempt = structuredClone(examAttemptFixture);
    result.grading_complete = false;
    const target = result.results!.targets[3];
    target.status = "untested";
    target.reason = "assessment_unavailable";
    result.results!.questions[1].status = "untested";
    const criterion = result.results!.questions[1].criteria[0];
    criterion.status = "untested";
    criterion.reason = "assessment_unavailable";
    criterion.evidence_available = false;
    criterion.citation = null;
    vi.mocked(api.submitExamAttempt).mockResolvedValue(result);
    await grade();
    expect(screen.getByText(/Assessment incomplete:/)).toBeInTheDocument();
    const relationship = screen.getByText("Caching uses Memory").closest("li")!;
    expect(within(relationship).getByText("Untested")).toBeInTheDocument();
    expect(within(relationship).queryByRole("button")).not.toBeInTheDocument();
    expect(
      within(relationship).getByText(/No deficiency is inferred/),
    ).toBeInTheDocument();
  });
});
