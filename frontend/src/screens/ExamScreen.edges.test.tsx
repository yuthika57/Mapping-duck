// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  api,
  MAX_EXAM_ANSWER_CHARS,
  type ExamAttempt,
  type ExamTargetResult,
  type MapSummary,
} from "../lib/api";
import type { CourseExamController, CourseExamState } from "../lib/useCourseExam";
import type { FixTarget } from "../lib/useCourseFix";
import {
  examFixture as exam,
  examAttemptFixture as attempt,
  examSummary,
  examMapFixture,
} from "../test/examFixtures";
import ExamScreen from "./ExamScreen";

/**
 * These tests drive ExamScreen with a fake controller: a plain state object plus
 * spy methods. That lets each test set exactly the state a branch needs and
 * check which controller method a button calls, without any network.
 */
function baseState(overrides: Partial<CourseExamState> = {}): CourseExamState {
  return {
    mapId: 5,
    exams: [examSummary],
    examsCursor: null,
    exam: null,
    attempts: [],
    attemptsCursor: null,
    attempt: null,
    answers: {},
    loading: false,
    busy: null,
    pending: null,
    error: "",
    sourcesInvalidated: false,
    revision: 1,
    ...overrides,
  };
}
function controller(state: CourseExamState) {
  return {
    state,
    selectMap: vi.fn(),
    openExam: vi.fn(async () => {}),
    openAttempt: vi.fn<CourseExamController["openAttempt"]>(async () => {}),
    returnToAttempt: vi.fn(async () => {}),
    create: vi.fn(async () => {}),
    submit: vi.fn(async () => {}),
    setAnswer: vi.fn(),
    retake: vi.fn(),
    refresh: vi.fn(),
    recover: vi.fn(async () => {}),
    cancelPending: vi.fn(async () => {}),
    loadMoreExams: vi.fn(async () => {}),
    loadMoreAttempts: vi.fn(async () => {}),
    invalidateSources: vi.fn(),
    removeMap: vi.fn(),
    removeCourse: vi.fn(),
    reset: vi.fn(),
  } satisfies CourseExamController;
}
type Fake = ReturnType<typeof controller>;

const course = { id: 1, name: "Systems", document_count: 1 };
let onFix: Mock<(target: FixTarget) => void>;
let onMap: Mock<() => void>;

function renderScreen(
  state: Partial<CourseExamState> = {},
  props: { maps?: MapSummary[]; selectedMapId?: number | null } = {},
) {
  const fake = controller(baseState(state));
  const view = render(
    <ExamScreen
      course={course}
      maps={props.maps ?? [examMapFixture]}
      selectedMapId={props.selectedMapId === undefined ? 5 : props.selectedMapId}
      exam={fake}
      onFix={onFix}
      onMap={onMap}
      onSessionExpired={vi.fn()}
    />,
  );
  /** Re-render with the same fake but a new state, as the real hook would. */
  const update = (next: Partial<CourseExamState>) => {
    fake.state = baseState({ ...state, ...next });
    view.rerender(
      <ExamScreen
        course={course}
        maps={props.maps ?? [examMapFixture]}
        selectedMapId={props.selectedMapId === undefined ? 5 : props.selectedMapId}
        exam={fake}
        onFix={onFix}
        onMap={onMap}
        onSessionExpired={vi.fn()}
      />,
    );
  };
  return { ...view, fake, update };
}
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const duckLine = () => screen.getByText((_, el) => el?.getAttribute("aria-live") === "polite");
const allAnswered = { q1: "One", q2: "Two", q3: "Three" };

function resultsWithTargets(targets: ExamTargetResult[]): ExamAttempt {
  return { ...attempt, results: { ...attempt.results!, targets } };
}

beforeEach(() => {
  onFix = vi.fn();
  onMap = vi.fn();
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
});

describe("choosing a map", () => {
  it("selects the screen's map on mount when the controller has none", () => {
    const { fake } = renderScreen({ mapId: null, exams: [] });
    expect(fake.selectMap).toHaveBeenCalledWith(5);
  });

  it("does not select a map when none is chosen on the screen", () => {
    const { fake } = renderScreen({ mapId: null, exams: [] }, { selectedMapId: null });
    expect(fake.selectMap).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Create/ })).toBeNull();
    expect(screen.queryByText("Saved exams and attempts")).toBeNull();
  });

  it("does not reselect when the controller already has a map", () => {
    const { fake } = renderScreen();
    expect(fake.selectMap).not.toHaveBeenCalled();
  });

  it("asks the student to save a map first when there are none", () => {
    renderScreen({ mapId: null, exams: [] }, { maps: [], selectedMapId: null });
    expect(screen.getByText("Save a map first")).toBeInTheDocument();
  });

  it("warns about a stale map and labels it in the picker", () => {
    renderScreen({}, { maps: [{ ...examMapFixture, stale: true }] });
    expect(screen.getByText(/This saved map's sources have changed/)).toBeInTheDocument();
    expect(screen.getAllByRole("option", { name: /sources changed/ })[0]).toBeInTheDocument();
  });

  it("shows an unparseable map date as written", () => {
    renderScreen({}, { maps: [{ ...examMapFixture, created_at: "not-a-date" }] });
    expect(screen.getAllByRole("option", { name: "Map 5 · not-a-date" })[0]).toBeInTheDocument();
  });

  it("choosing another map calls selectMap with its id", () => {
    const { fake } = renderScreen({}, { maps: [examMapFixture, { ...examMapFixture, id: 6 }] });
    fireEvent.change(screen.getAllByLabelText("Saved map")[0], { target: { value: "6" } });
    expect(fake.selectMap).toHaveBeenCalledWith(6);
  });

  it("locks the picker while loading", () => {
    renderScreen({ loading: true });
    expect(screen.getAllByLabelText("Saved map")[0]).toBeDisabled();
    expect(screen.getByText("Loading saved exam…")).toBeInTheDocument();
  });

  it("Back to map calls onMap from the setup step", () => {
    renderScreen();
    fireEvent.click(button("Back to map"));
    expect(onMap).toHaveBeenCalledOnce();
  });
});

describe("creating an exam", () => {
  it("offers a practice exam when the map has none yet", () => {
    const { fake } = renderScreen({ exams: [] });
    fireEvent.click(button("Create practice exam"));
    expect(fake.create).toHaveBeenCalledOnce();
    expect(screen.getByText("No saved exams on this map yet.")).toBeInTheDocument();
  });

  it("offers another exam when the map already has one", () => {
    renderScreen();
    expect(button("Create another exam")).toBeEnabled();
    expect(screen.queryByText("No saved exams on this map yet.")).toBeNull();
  });

  it("shows generation progress and locks the create button", () => {
    renderScreen({
      busy: "generate",
      pending: {
        version: 1,
        user_id: 7,
        course_id: 1,
        map_id: 5,
        operation: "generate",
        request_id: "080e34cb-4977-4ba1-ad53-49b6c56e88c7",
      },
    });
    expect(button("Creating exam…")).toBeDisabled();
    expect(duckLine()).toHaveTextContent("Sharpening pencils. Three questions coming up.");
    expect(screen.getByText("Preparing three source-backed questions…")).toBeInTheDocument();
    expect(button("Check request status")).toBeDisabled();
    expect(button("Cancel pending request")).toBeDisabled();
  });

  it("from an open exam, Create another exam goes back to setup, and can return", () => {
    renderScreen({ exam });
    expect(screen.getByRole("textbox", { name: /Question 1/ })).toBeInTheDocument();
    fireEvent.click(button("Create another exam"));
    expect(screen.getByRole("heading", { name: "Choose a saved map" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /Question 1/ })).toBeNull();
    fireEvent.click(button("Back to exam 21"));
    expect(screen.getByRole("textbox", { name: /Question 1/ })).toBeInTheDocument();
  });

  it("opening a different exam leaves the setup step", () => {
    const view = renderScreen({ exam });
    fireEvent.click(button("Create another exam"));
    view.update({ exam: { ...exam, id: 22 } });
    expect(screen.queryByRole("heading", { name: "Choose a saved map" })).toBeNull();
  });
});

describe("a pending request", () => {
  const pending = {
    version: 1 as const,
    user_id: 7,
    course_id: 1,
    map_id: 5,
    exam_id: 21,
    operation: "grade" as const,
    request_id: "080e34cb-4977-4ba1-ad53-49b6c56e88c7",
  };

  it("offers status check and cancel when nothing is running", () => {
    const { fake } = renderScreen({ exam, pending, answers: allAnswered });
    expect(screen.getByText("A request is pending or its outcome needs checking.")).toBeInTheDocument();
    fireEvent.click(button("Check request status"));
    fireEvent.click(button("Cancel pending request"));
    expect(fake.recover).toHaveBeenCalledOnce();
    expect(fake.cancelPending).toHaveBeenCalledOnce();
  });

  it("while grading, says so and locks the answers", () => {
    renderScreen({ exam, pending, busy: "grade", answers: allAnswered });
    expect(screen.getByText("Grading all three answers…")).toBeInTheDocument();
    expect(duckLine()).toHaveTextContent("Hang on, I’m reading your answers.");
    expect(screen.getByRole("textbox", { name: /Question 1/ })).toBeDisabled();
    expect(button("Submit all three answers")).toBeDisabled();
    expect(button("Refresh saved exam")).toBeDisabled();
  });

  it("locks answers of a pending attempt even when idle", () => {
    renderScreen({ exam, attempt: { ...attempt, state: "pending", results: null } });
    expect(screen.getByRole("textbox", { name: /Question 2/ })).toBeDisabled();
    expect(button("Submit all three answers")).toBeDisabled();
  });
});

describe("writing answers", () => {
  it("shows each question's state, the count and the answered total", () => {
    renderScreen({ exam, answers: { q1: "Some idea", q2: "   " } });
    expect(screen.getAllByText("Answered")).toHaveLength(1);
    expect(screen.getAllByText("Unanswered")).toHaveLength(2);
    expect(screen.getByText("1 of 3 answered")).toBeInTheDocument();
    expect(screen.getByText(`9 / ${MAX_EXAM_ANSWER_CHARS} characters`)).toBeInTheDocument();
    expect(duckLine()).toHaveTextContent("See you after question three.");
  });

  it("marks the count as near the limit from 90% of the maximum", () => {
    const near = "x".repeat(MAX_EXAM_ANSWER_CHARS * 0.9);
    renderScreen({ exam, answers: { q1: near, q2: near.slice(1) } });
    const counts = screen.getAllByText(/ characters$/);
    expect(counts[0]).toHaveAttribute("data-near", "true");
    expect(counts[1]).toHaveAttribute("data-near", "false");
    expect(counts[2]).toHaveAttribute("data-near", "false");
  });

  it("typing calls setAnswer with the question id", () => {
    const { fake } = renderScreen({ exam });
    fireEvent.change(screen.getByRole("textbox", { name: /Question 3/ }), {
      target: { value: "Hello" },
    });
    expect(fake.setAnswer).toHaveBeenCalledWith("q3", "Hello");
  });

  it("orders questions by position, not by array order", () => {
    renderScreen({ exam: { ...exam, questions: [...exam.questions].reverse() } });
    const fields = screen.getAllByRole("textbox");
    expect(fields[0]).toHaveAttribute("name", "answer-q1");
    expect(fields[2]).toHaveAttribute("name", "answer-q3");
  });

  it("submits through the controller when all three are answered", () => {
    const { fake } = renderScreen({ exam, answers: allAnswered });
    fireEvent.click(button("Submit all three answers"));
    expect(fake.submit).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("refuses to submit an exam that does not have three questions", () => {
    const { fake } = renderScreen({
      exam: { ...exam, questions: exam.questions.slice(0, 2) },
      answers: allAnswered,
    });
    expect(screen.getByText("2 of 2 answered")).toBeInTheDocument();
    fireEvent.click(button("Submit all three answers"));
    expect(fake.submit).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("Answer all three questions");
  });

  it("clears the validation message when another exam opens", () => {
    const view = renderScreen({ exam, answers: { q1: "Only one" } });
    fireEvent.click(button("Submit all three answers"));
    expect(screen.getByRole("alert")).toHaveTextContent("Answer all three questions");
    view.update({ exam: { ...exam, id: 22 } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("blocks submission and explains when evidence is unavailable", () => {
    renderScreen({ exam: { ...exam, evidence_available: false }, answers: allAnswered });
    expect(screen.getByText(/Some required evidence is unavailable/)).toBeInTheDocument();
    expect(button("Submit all three answers")).toBeDisabled();
  });

  it("blocks submission after sources change", () => {
    renderScreen({ exam, answers: allAnswered, sourcesInvalidated: true });
    expect(button("Submit all three answers")).toBeDisabled();
  });

  it("shows the controller's error above the answers", () => {
    renderScreen({ exam, error: "Daily AI limit reached." });
    expect(screen.getByRole("alert")).toHaveTextContent("Daily AI limit reached.");
  });
});

describe("retrying a failed grade", () => {
  const failed = { ...attempt, id: 40, state: "failed" as const, results: null };

  it("uses the default message when there is no error text", () => {
    const { fake } = renderScreen({ exam, attempt: failed, answers: allAnswered });
    expect(screen.getByText("Grading didn’t finish. You can retry with the same answers.")).toBeInTheDocument();
    expect(duckLine()).toHaveTextContent("Your answers are safe.");
    expect(screen.queryByRole("button", { name: "Submit all three answers" })).toBeNull();
    fireEvent.click(button("Retry grading"));
    expect(fake.submit).toHaveBeenCalledOnce();
  });

  it("shows the error inside the recovery box, not as a separate alert", () => {
    renderScreen({ exam, attempt: failed, answers: allAnswered, error: "The grader is down." });
    expect(within(screen.getByText("Your answers are saved").parentElement!).getByText("The grader is down.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("disables Retry grading when evidence is unavailable or sources changed", () => {
    const view = renderScreen({
      exam: { ...exam, evidence_available: false },
      attempt: failed,
      answers: allAnswered,
    });
    expect(button("Retry grading")).toBeDisabled();
    view.update({ exam, sourcesInvalidated: true });
    expect(button("Retry grading")).toBeDisabled();
    view.update({ exam, sourcesInvalidated: false });
    expect(button("Retry grading")).toBeEnabled();
  });

  it("a failed attempt that is still pending stays in the writing step", () => {
    renderScreen({
      exam,
      attempt: failed,
      pending: {
        version: 1,
        user_id: 7,
        course_id: 1,
        map_id: 5,
        exam_id: 21,
        operation: "grade",
        request_id: "080e34cb-4977-4ba1-ad53-49b6c56e88c7",
      },
    });
    expect(screen.queryByRole("button", { name: "Retry grading" })).toBeNull();
    expect(button("Submit all three answers")).toBeInTheDocument();
  });
});

describe("results", () => {
  it("flags an incomplete assessment", () => {
    renderScreen({ exam, attempt: { ...attempt, grading_complete: false } });
    expect(screen.getByText(/Assessment incomplete/)).toBeInTheDocument();
  });

  it("uses the encouraging duck line when nothing needs practice", () => {
    const allGood: ExamAttempt = {
      ...attempt,
      results: {
        ...attempt.results!,
        questions: attempt.results!.questions.map((q) => ({ ...q, status: "understood" })),
      },
    };
    renderScreen({ exam, attempt: allGood });
    expect(duckLine()).toHaveTextContent("Let’s look through your answers together.");
  });

  it("asks to revisit when an answer needs practice", () => {
    renderScreen({ exam, attempt });
    expect(duckLine()).toHaveTextContent("Want to see which answer I’d revisit first?");
  });

  it("Retake calls the controller", () => {
    const { fake } = renderScreen({ exam, attempt });
    fireEvent.click(button("Retake these questions"));
    expect(fake.retake).toHaveBeenCalledOnce();
  });

  it("explains why an untested target was not assessed", () => {
    renderScreen({
      exam,
      attempt: resultsWithTargets([
        { id: "node:n3", kind: "concept", node_id: "n3", label: "Scheduling", status: "untested", reason: "not_asked", criterion_ids: [] },
        { id: "node:n4", kind: "concept", node_id: "n4", label: "Paging", status: "untested", reason: "assessment_incomplete", criterion_ids: [] },
      ]),
    });
    expect(screen.getByText("Not asked in these three questions.")).toBeInTheDocument();
    expect(screen.getByText("Assessment unavailable. No deficiency is inferred.")).toBeInTheDocument();
  });

  it("notes remaining unassessed ideas on a target that needs practice", () => {
    renderScreen({
      exam,
      attempt: resultsWithTargets([
        { id: "node:n1", kind: "concept", node_id: "n1", label: "Caching", status: "needs_practice", reason: "assessment_incomplete", criterion_ids: ["q1c1"] },
      ]),
    });
    expect(screen.getByText("Some requested ideas also remain unassessed.")).toBeInTheDocument();
  });

  it("Fix on a concept passes the exam, attempt and cited feedback", () => {
    const withConcept: ExamAttempt = {
      ...attempt,
      results: {
        ...attempt.results!,
        questions: attempt.results!.questions.map((q) => ({
          ...q,
          criteria: q.criteria.map((c) =>
            c.target_id === "node:n1" ? { ...c, status: "needs_practice" as const } : c,
          ),
        })),
        targets: [
          { id: "node:n1", kind: "concept", node_id: "n1", label: "Caching", status: "needs_practice", reason: "contradiction", criterion_ids: ["q1c1"] },
        ],
      },
    };
    renderScreen({ exam, attempt: withConcept });
    fireEvent.click(button("Fix Caching"));
    expect(onFix).toHaveBeenCalledWith({
      courseId: 1,
      mapId: 5,
      nodeId: "n1",
      label: "Caching",
      origin: "exam",
      examId: 21,
      attemptId: 42,
      reason: "The requested idea is demonstrated.",
      citation: attempt.results!.questions[0].criteria[0].citation,
    });
  });

  it("Fix on a concept without cited evidence sends no reason or citation", () => {
    renderScreen({
      exam,
      attempt: resultsWithTargets([
        { id: "node:n9", kind: "concept", node_id: "n9", label: "Locks", status: "needs_practice", reason: "contradiction", criterion_ids: [] },
      ]),
    });
    fireEvent.click(button("Fix Locks"));
    expect(onFix).toHaveBeenCalledWith(
      expect.objectContaining({ nodeId: "n9", reason: undefined, citation: null }),
    );
  });

  it("a relationship offers practice for each endpoint and passes its label as context", () => {
    renderScreen({ exam, attempt });
    expect(screen.getByText(/it does not reassess this relationship/)).toBeInTheDocument();
    fireEvent.click(button("Practice Memory"));
    expect(onFix).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: "n2",
        label: "Memory",
        relationshipContext: "Caching uses Memory",
        reason: "The relationship needs another look.",
      }),
    );
  });

  it("a self-loop relationship shows one endpoint, with fallback labels", () => {
    renderScreen({
      exam,
      attempt: resultsWithTargets([
        { id: "edge:2", kind: "relationship", edge_id: 2, source: "n5", target: "n5", label: "Loop", status: "needs_practice", reason: "contradiction", criterion_ids: [] },
        { id: "edge:3", kind: "relationship", edge_id: 3, target: "n6", label: "Half", status: "needs_practice", reason: "contradiction", criterion_ids: [] },
      ]),
    });
    expect(screen.getAllByRole("button", { name: "Practice n5" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Practice n6" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /source concept/ })).toBeNull();
  });

  it("a concept that needs practice but has no node id falls back to endpoint practice", () => {
    renderScreen({
      exam,
      attempt: resultsWithTargets([
        { id: "node:x", kind: "concept", label: "Orphan", source: "n7", source_label: "Seven", status: "needs_practice", reason: "contradiction", criterion_ids: [] },
      ]),
    });
    expect(screen.queryByRole("button", { name: "Fix Orphan" })).toBeNull();
    expect(button("Practice Seven")).toBeInTheDocument();
  });

  it("understood targets have no actions", () => {
    renderScreen({
      exam,
      attempt: resultsWithTargets([
        { id: "node:n2", kind: "concept", node_id: "n2", label: "Memory", status: "understood", reason: "demonstrated", criterion_ids: [] },
      ]),
    });
    expect(screen.queryByRole("button", { name: /Fix|Practice/ })).toBeNull();
  });

  it("hides source feedback once sources change, but keeps the judgment", () => {
    renderScreen({ exam, attempt, sourcesInvalidated: true });
    expect(screen.queryByText(/Expected idea:/)).toBeNull();
    expect(screen.getAllByText(/Source unavailable\. This is a historical judgment/).length).toBeGreaterThan(0);
  });
});

describe("saved exams and attempts", () => {
  const two = [
    { id: 42, exam_id: 21, state: "completed" as const, created_at: attempt.created_at, grading_complete: true },
    { id: 43, exam_id: 21, state: "failed" as const, created_at: "bad-date", grading_complete: false },
  ];

  it("opens a saved exam", () => {
    const { fake } = renderScreen();
    fireEvent.click(button("Open exam 21"));
    expect(fake.openExam).toHaveBeenCalledWith(21);
  });

  it("lists attempts with the right action label and opens them", () => {
    const { fake } = renderScreen({ exam, attempts: two });
    expect(screen.getByText(/2 saved attempts/)).toBeInTheDocument();
    expect(screen.getByText("bad-date · failed")).toBeInTheDocument();
    fireEvent.click(button("View result 42"));
    fireEvent.click(button("Recover answers 43"));
    expect(fake.openAttempt.mock.calls.map((c) => c[0])).toEqual([42, 43]);
  });

  it("uses the singular for one saved attempt", () => {
    renderScreen({ exam, attempts: [two[0]] });
    expect(screen.getByText(/1 saved attempt$/)).toBeInTheDocument();
  });

  it("offers more exams and more attempts only when there is a cursor", () => {
    const view = renderScreen({ exam, attempts: two });
    expect(screen.queryByRole("button", { name: "More saved exams" })).toBeNull();
    expect(screen.queryByRole("button", { name: "More attempts" })).toBeNull();
    view.update({ examsCursor: 9, attemptsCursor: 40 });
    fireEvent.click(button("More saved exams"));
    fireEvent.click(button("More attempts"));
    expect(view.fake.loadMoreExams).toHaveBeenCalledOnce();
    expect(view.fake.loadMoreAttempts).toHaveBeenCalledOnce();
  });

  it("Refresh and Back to map work from an open exam", () => {
    const { fake } = renderScreen({ exam });
    fireEvent.click(button("Refresh saved exam"));
    fireEvent.click(button("Back to map"));
    expect(fake.refresh).toHaveBeenCalledOnce();
    expect(onMap).toHaveBeenCalledOnce();
  });

  it("locks the history while loading", () => {
    renderScreen({ exam, attempts: two, examsCursor: 9, attemptsCursor: 40, loading: true });
    for (const name of ["Open exam 21", "View result 42", "More saved exams", "More attempts", "Refresh saved exam", "Create another exam"])
      expect(button(name)).toBeDisabled();
    expect(button("Back to map")).toBeEnabled();
  });
});
