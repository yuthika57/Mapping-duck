// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  api,
  ApiError,
  MAX_EXAM_ANSWER_CHARS,
  type Exam,
  type ExamAttempt,
  type ExamRequestReceipt,
} from "./api";
import { GRADING_FAILED, useCourseExam } from "./useCourseExam";
import {
  examFixture as exam,
  examAttemptFixture as attempt,
  examSummary,
} from "../test/examFixtures";

// Course 1 for user 7; the hook stores one recovery marker per user + course.
const markerKey = "mappingduck.exam.pending.v1.7.1";
const requestId = "080e34cb-4977-4ba1-ad53-49b6c56e88c7";
const otherRequestId = "11111111-2222-3333-4444-555555555555";
const gradeMarker = {
  version: 1,
  user_id: 7,
  course_id: 1,
  map_id: 5,
  exam_id: 21,
  operation: "grade",
  request_id: requestId,
};
const generateMarker = {
  version: 1,
  user_id: 7,
  course_id: 1,
  map_id: 5,
  operation: "generate",
  request_id: requestId,
};
const receipt: ExamRequestReceipt = {
  request_id: requestId,
  course_id: 1,
  map_id: 5,
  exam_id: 21,
  operation: "grade",
  state: "completed",
  attempt_id: 42,
  error: null,
};
const attemptSummary = {
  id: 42,
  exam_id: 21,
  state: "completed" as const,
  created_at: attempt.created_at,
  grading_complete: true,
};

function setup(courseId: number | null = 1) {
  const expired = vi.fn();
  const hook = renderHook(
    ({ courseId, userId }) =>
      useCourseExam({ courseId, userId, onSessionExpired: expired }),
    { initialProps: { courseId, userId: 7 } },
  );
  return { ...hook, expired };
}
type Hook = ReturnType<typeof setup>;
const state = (hook: Hook) => hook.result.current.state;
/** Let pending promises and the effects they trigger settle. */
const flush = () => act(async () => {});
async function selectMap(hook: Hook, mapId = 5) {
  act(() => hook.result.current.selectMap(mapId));
  await waitFor(() => expect(state(hook).loading).toBe(false));
}
async function ready(hook: Hook) {
  await selectMap(hook);
  await act(() => hook.result.current.openExam(21));
}
function answerAll(hook: Hook, text = (id: string) => `Answer to ${id}`) {
  act(() =>
    exam.questions.forEach((q) => hook.result.current.setAnswer(q.id, text(q.id))),
  );
}
function storeMarker(value: unknown) {
  sessionStorage.setItem(
    markerKey,
    typeof value === "string" ? value : JSON.stringify(value),
  );
}

beforeEach(() => {
  sessionStorage.clear();
  vi.spyOn(api, "listExams").mockResolvedValue({
    items: [examSummary],
    next_cursor: null,
  });
  vi.spyOn(api, "getExam").mockResolvedValue(exam);
  vi.spyOn(api, "listExamAttempts").mockResolvedValue({
    items: [],
    next_cursor: null,
  });
  vi.spyOn(api, "getExamAttempt").mockResolvedValue(attempt);
  vi.spyOn(api, "createExam").mockResolvedValue(exam);
  vi.spyOn(api, "submitExamAttempt").mockResolvedValue(attempt);
  vi.spyOn(api, "getExamRequest").mockResolvedValue(receipt);
  vi.spyOn(api, "cancelExamRequest").mockResolvedValue({
    ...receipt,
    state: "cancelled",
    attempt_id: null,
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe("saved recovery markers", () => {
  it.each([
    ["invalid JSON", "{not json"],
    ["a JSON string", '"text"'],
    ["a wrong version", { ...gradeMarker, version: 2 }],
    ["another user", { ...gradeMarker, user_id: 8 }],
    ["another course", { ...gradeMarker, course_id: 2 }],
    ["a zero map id", { ...gradeMarker, map_id: 0 }],
    ["a fractional map id", { ...gradeMarker, map_id: 1.5 }],
    ["an unknown operation", { ...gradeMarker, operation: "delete" }],
    ["a grade without an exam id", { ...gradeMarker, exam_id: undefined }],
    ["a request id that is not a UUID", { ...gradeMarker, request_id: "abc" }],
    ["a numeric request id", { ...gradeMarker, request_id: 12 }],
  ])("ignores a marker with %s on mount", async (_label, value) => {
    storeMarker(value);
    const hook = setup();
    await flush();
    expect(api.getExamRequest).not.toHaveBeenCalled();
    expect(state(hook).pending).toBeNull();
    expect(state(hook).busy).toBeNull();
  });

  it("recovers a generation marker that has no exam id", async () => {
    storeMarker(generateMarker);
    vi.mocked(api.getExamRequest).mockResolvedValue({
      ...receipt,
      operation: "generate",
      attempt_id: null,
    });
    const hook = setup();
    await waitFor(() => expect(state(hook).exam?.id).toBe(21));
    expect(api.getExamRequest).toHaveBeenCalledWith(requestId);
    expect(api.getExamAttempt).not.toHaveBeenCalled();
    expect(state(hook).pending).toBeNull();
    expect(state(hook).mapId).toBe(5);
    expect(sessionStorage.getItem(markerKey)).toBeNull();
  });

  it("does not look for a marker while no course is selected", async () => {
    storeMarker(gradeMarker);
    const hook = setup(null);
    await flush();
    expect(api.getExamRequest).not.toHaveBeenCalled();
    expect(state(hook).mapId).toBeNull();
    await act(() => hook.result.current.recover());
    await act(() => hook.result.current.cancelPending());
    await act(() => hook.result.current.loadMoreExams());
    expect(api.getExamRequest).not.toHaveBeenCalled();
    expect(api.cancelExamRequest).not.toHaveBeenCalled();
    expect(api.listExams).not.toHaveBeenCalled();
  });
});

describe("error messages and session expiry", () => {
  it.each([
    [413, "too large"],
    [502, "could not provide a usable exam assessment"],
    [503, "unavailable right now"],
    [500, "Server broke"],
  ])("turns a %i from the exam list into a readable message", async (status, text) => {
    vi.mocked(api.listExams).mockRejectedValue(new ApiError("Server broke", status));
    const hook = setup();
    await selectMap(hook);
    expect(state(hook).error).toContain(text);
  });

  it("uses a generic message for a non-Error failure", async () => {
    vi.mocked(api.listExams).mockRejectedValue("boom");
    const hook = setup();
    await selectMap(hook);
    expect(state(hook).error).toBe("Something went wrong. Please try again.");
  });

  it("on 401 clears every course state and only this user's markers, then reports expiry", async () => {
    sessionStorage.setItem("mappingduck.exam.pending.v1.7.2", "x");
    sessionStorage.setItem("mappingduck.exam.pending.v1.8.1", "y");
    const hook = setup();
    await ready(hook);
    vi.mocked(api.listExams).mockRejectedValue(new ApiError("Expired", 401));
    await selectMap(hook);
    expect(hook.expired).toHaveBeenCalledOnce();
    expect(state(hook).exam).toBeNull();
    expect(state(hook).mapId).toBeNull();
    expect(state(hook).error).toBe("");
    expect(sessionStorage.getItem("mappingduck.exam.pending.v1.7.2")).toBeNull();
    expect(sessionStorage.getItem("mappingduck.exam.pending.v1.8.1")).toBe("y");
  });

  it("resets everything when the signed-in user changes", async () => {
    const hook = setup();
    await ready(hook);
    expect(state(hook).exam?.id).toBe(21);
    hook.rerender({ courseId: 1, userId: 8 });
    expect(state(hook).exam).toBeNull();
    hook.rerender({ courseId: 1, userId: 7 });
    expect(state(hook).exam).toBeNull();
    expect(state(hook).mapId).toBeNull();
  });

  it("reset() clears the loaded exam", async () => {
    const hook = setup();
    await ready(hook);
    act(() => hook.result.current.reset());
    expect(state(hook).exam).toBeNull();
    expect(state(hook).revision).toBe(0);
  });
});

describe("selecting maps and listing exams", () => {
  it("ignores map selection without a course or with a bad map id", async () => {
    const none = setup(null);
    act(() => none.result.current.selectMap(5));
    const hook = setup();
    act(() => {
      hook.result.current.selectMap(0);
      hook.result.current.selectMap(-3);
      hook.result.current.selectMap(2.5);
    });
    await flush();
    expect(api.listExams).not.toHaveBeenCalled();
    expect(state(hook).mapId).toBeNull();
  });

  it("re-selecting the same map reloads the list without a new revision", async () => {
    const hook = setup();
    await selectMap(hook);
    expect(state(hook).revision).toBe(1);
    await selectMap(hook);
    expect(state(hook).revision).toBe(1);
    expect(api.listExams).toHaveBeenCalledTimes(2);
    await selectMap(hook, 6);
    expect(state(hook).revision).toBe(2);
    expect(state(hook).mapId).toBe(6);
  });

  it("rejects a list page that contains another map's exam", async () => {
    vi.mocked(api.listExams).mockResolvedValue({
      items: [{ ...examSummary, map_id: 6 }],
      next_cursor: null,
    });
    const hook = setup();
    await selectMap(hook);
    expect(state(hook).error).toBe("Saved exams do not match this map.");
    expect(state(hook).exams).toEqual([]);
  });

  it("rejects a list page that contains another course's exam", async () => {
    vi.mocked(api.listExams).mockResolvedValue({
      items: [{ ...examSummary, course_id: 2 }],
      next_cursor: null,
    });
    const hook = setup();
    await selectMap(hook);
    expect(state(hook).error).toBe("Saved exams do not match this map.");
  });

  it("loads more exams from the cursor and appends them", async () => {
    vi.mocked(api.listExams).mockResolvedValueOnce({
      items: [examSummary],
      next_cursor: 9,
    });
    const hook = setup();
    await selectMap(hook);
    expect(state(hook).examsCursor).toBe(9);
    vi.mocked(api.listExams).mockResolvedValueOnce({
      items: [{ ...examSummary, id: 20 }],
      next_cursor: null,
    });
    await act(() => hook.result.current.loadMoreExams());
    expect(vi.mocked(api.listExams).mock.calls[1][1]).toBe(9);
    expect(state(hook).exams.map((e) => e.id)).toEqual([21, 20]);
    expect(state(hook).examsCursor).toBeNull();
    await act(() => hook.result.current.loadMoreExams());
    expect(api.listExams).toHaveBeenCalledTimes(2);
  });
});

describe("opening an exam", () => {
  it("does nothing before a map is selected", async () => {
    const hook = setup();
    await act(() => hook.result.current.openExam(21));
    expect(api.getExam).not.toHaveBeenCalled();
  });

  it.each([
    ["has only two questions", { ...exam, questions: exam.questions.slice(0, 2) }],
    [
      "repeats a question id",
      { ...exam, questions: [exam.questions[0], exam.questions[0], exam.questions[2]] },
    ],
    ["belongs to another course", { ...exam, course_id: 2 }],
    ["belongs to another map", { ...exam, map_id: 6 }],
  ])("rejects an exam that %s", async (_label, bad) => {
    vi.mocked(api.getExam).mockResolvedValue(bad as Exam);
    const hook = setup();
    await ready(hook);
    expect(state(hook).error).toBe("The saved exam does not match this map.");
    expect(state(hook).exam).toBeNull();
    expect(state(hook).loading).toBe(false);
  });

  it("rejects an exam whose id is not the one requested", async () => {
    vi.mocked(api.getExam).mockResolvedValue({ ...exam, id: 99 });
    const hook = setup();
    await ready(hook);
    expect(state(hook).error).toBe("The saved exam did not match this request.");
  });

  it("rejects attempt history that belongs to another exam", async () => {
    vi.mocked(api.listExamAttempts).mockResolvedValue({
      items: [{ ...attemptSummary, exam_id: 99 }],
      next_cursor: null,
    });
    const hook = setup();
    await ready(hook);
    expect(state(hook).error).toBe("Saved attempts do not match this exam.");
    expect(state(hook).exam).toBeNull();
  });

  it("keeps draft answers when the same exam is reopened, and drops them for another exam", async () => {
    const hook = setup();
    await ready(hook);
    answerAll(hook);
    await act(() => hook.result.current.openExam(21));
    expect(state(hook).answers.q1).toBe("Answer to q1");
    vi.mocked(api.getExam).mockResolvedValue({ ...exam, id: 22 });
    await act(() => hook.result.current.openExam(22));
    expect(state(hook).exam?.id).toBe(22);
    expect(state(hook).answers).toEqual({});
  });
});

describe("opening a saved attempt", () => {
  it.each([
    ["has another id", { ...attempt, id: 43 }],
    ["belongs to another course", { ...attempt, course_id: 2 }],
    ["belongs to another exam", { ...attempt, exam_id: 22 }],
    ["belongs to another map", { ...attempt, map_id: 6 }],
  ])("rejects an attempt that %s", async (_label, bad) => {
    vi.mocked(api.getExamAttempt).mockResolvedValue(bad);
    const hook = setup();
    await ready(hook);
    await act(() => hook.result.current.openAttempt(42));
    expect(state(hook).error).toBe(
      "This attempt does not match the selected exam.",
    );
    expect(state(hook).attempt).toBeNull();
  });

  it("rejects an attempt whose exam comes back with another id", async () => {
    const hook = setup();
    await ready(hook);
    vi.mocked(api.getExam).mockResolvedValue({ ...exam, id: 99 });
    await act(() => hook.result.current.openAttempt(42));
    expect(state(hook).error).toBe("This saved exam does not match the attempt.");
  });

  it("rejects mismatched attempt history", async () => {
    const hook = setup();
    await ready(hook);
    vi.mocked(api.listExamAttempts).mockResolvedValue({
      items: [{ ...attemptSummary, exam_id: 99 }],
      next_cursor: null,
    });
    await act(() => hook.result.current.openAttempt(42));
    expect(state(hook).error).toBe("Saved history does not match this exam.");
  });

  it("rejects an exam list from another map", async () => {
    const hook = setup();
    await ready(hook);
    vi.mocked(api.listExams).mockResolvedValue({
      items: [{ ...examSummary, map_id: 6 }],
      next_cursor: null,
    });
    await act(() => hook.result.current.openAttempt(42));
    expect(state(hook).error).toBe("Saved history does not match this exam.");
  });

  it("loads the result, its answers and both history lists", async () => {
    vi.mocked(api.listExamAttempts).mockResolvedValue({
      items: [attemptSummary],
      next_cursor: 7,
    });
    const hook = setup();
    await ready(hook);
    await act(() => hook.result.current.openAttempt(42));
    expect(state(hook).attempt?.id).toBe(42);
    expect(state(hook).answers.q3).toBe("Answer to q3");
    expect(state(hook).attempts).toEqual([attemptSummary]);
    expect(state(hook).attemptsCursor).toBe(7);
    expect(state(hook).pending).toBeNull();
    expect(sessionStorage.getItem(markerKey)).toBeNull();
  });
});

describe("answers and retakes", () => {
  it("ignores answers for a question that is not in the exam", async () => {
    const hook = setup();
    await ready(hook);
    act(() => hook.result.current.setAnswer("q9", "Stray"));
    expect(state(hook).answers).toEqual({});
  });

  it("ignores answers before an exam is open", async () => {
    const hook = setup();
    await selectMap(hook);
    act(() => hook.result.current.setAnswer("q1", "Early"));
    expect(state(hook).answers).toEqual({});
  });

  it("does not let a completed result be edited, but retake starts a blank draft", async () => {
    const hook = setup();
    await ready(hook);
    await act(() => hook.result.current.openAttempt(42));
    act(() => hook.result.current.setAnswer("q1", "Changed"));
    expect(state(hook).answers.q1).toBe("Answer to q1");
    act(() => hook.result.current.retake());
    expect(state(hook).attempt).toBeNull();
    expect(state(hook).answers).toEqual({});
    act(() => hook.result.current.setAnswer("q1", "New"));
    expect(state(hook).answers.q1).toBe("New");
  });

  it("typing an answer clears an earlier error", async () => {
    const hook = setup();
    await ready(hook);
    await act(() => hook.result.current.submit());
    expect(state(hook).error).toContain("all three");
    act(() => hook.result.current.setAnswer("q1", "Now"));
    expect(state(hook).error).toBe("");
  });
});

describe("grading guards", () => {
  it("does not submit before a map is selected", async () => {
    const hook = setup();
    await act(() => hook.result.current.submit());
    await act(() => hook.result.current.create());
    expect(api.submitExamAttempt).not.toHaveBeenCalled();
    expect(api.createExam).not.toHaveBeenCalled();
    expect(state(hook).error).toBe("");
  });

  it("asks for a source refresh when the exam has no evidence", async () => {
    vi.mocked(api.getExam).mockResolvedValue({ ...exam, evidence_available: false });
    const hook = setup();
    await ready(hook);
    answerAll(hook);
    await act(() => hook.result.current.submit());
    expect(state(hook).error).toBe("Refresh this exam's sources before submitting.");
    expect(api.submitExamAttempt).not.toHaveBeenCalled();
  });

  it("asks for a source refresh when no exam is open", async () => {
    const hook = setup();
    await selectMap(hook);
    await act(() => hook.result.current.submit());
    expect(state(hook).error).toBe("Refresh this exam's sources before submitting.");
  });

  it("asks for a source refresh after sources change, and hides cached evidence", async () => {
    const hook = setup();
    await ready(hook);
    answerAll(hook);
    act(() => hook.result.current.invalidateSources(1));
    expect(state(hook).sourcesInvalidated).toBe(true);
    expect(state(hook).exam?.evidence_available).toBe(false);
    await act(() => hook.result.current.submit());
    expect(state(hook).error).toBe("Refresh this exam's sources before submitting.");
    expect(api.submitExamAttempt).not.toHaveBeenCalled();
  });

  it("rejects a whitespace-only answer", async () => {
    const hook = setup();
    await ready(hook);
    answerAll(hook, (id) => (id === "q2" ? "   " : "ok"));
    await act(() => hook.result.current.submit());
    expect(state(hook).error).toContain("all three");
    expect(api.submitExamAttempt).not.toHaveBeenCalled();
  });

  it("rejects an answer one character over the limit", async () => {
    const hook = setup();
    await ready(hook);
    answerAll(hook, (id) => (id === "q3" ? "x".repeat(MAX_EXAM_ANSWER_CHARS + 1) : "ok"));
    await act(() => hook.result.current.submit());
    expect(api.submitExamAttempt).not.toHaveBeenCalled();
  });

  it("accepts answers exactly at the limit and trims them", async () => {
    const hook = setup();
    await ready(hook);
    answerAll(hook, (id) =>
      id === "q3" ? "x".repeat(MAX_EXAM_ANSWER_CHARS) : `  ${id}  `,
    );
    await act(() => hook.result.current.submit());
    expect(api.submitExamAttempt).toHaveBeenCalledOnce();
    const sent = vi.mocked(api.submitExamAttempt).mock.calls[0][2];
    expect(sent[0]).toEqual({ question_id: "q1", text: "q1" });
    expect(sent[2].text).toHaveLength(MAX_EXAM_ANSWER_CHARS);
  });
});

describe("grading outcomes", () => {
  it.each([413, 422, 429])(
    "a %i rejects the request outright: no marker, no pending state",
    async (status) => {
      vi.mocked(api.submitExamAttempt).mockRejectedValue(
        new ApiError("Rejected", status),
      );
      const hook = setup();
      await ready(hook);
      answerAll(hook);
      await act(() => hook.result.current.submit());
      expect(sessionStorage.getItem(markerKey)).toBeNull();
      expect(state(hook).pending).toBeNull();
      expect(state(hook).busy).toBeNull();
      expect(state(hook).error).not.toContain("Check request status");
      expect(state(hook).answers.q1).toBe("Answer to q1");
    },
  );

  it("after a 502 it reads the outcome itself and offers a retry when grading failed", async () => {
    vi.mocked(api.submitExamAttempt).mockRejectedValue(new ApiError("Bad AI", 502));
    vi.mocked(api.getExamRequest).mockImplementation(async (id) => ({
      ...receipt,
      request_id: id,
      state: "failed",
      attempt_id: null,
      error: "Model failed",
      error_code: "grading_unavailable",
    }));
    const hook = setup();
    await ready(hook);
    answerAll(hook);
    await act(() => hook.result.current.submit());
    expect(api.getExamRequest).toHaveBeenCalledOnce();
    expect(state(hook).error).toBe(GRADING_FAILED);
    expect(state(hook).pending).toBeNull();
    expect(state(hook).busy).toBeNull();
    expect(state(hook).answers.q2).toBe("Answer to q2");
    expect(sessionStorage.getItem(markerKey)).toBeNull();
  });

  it("after a 503 whose request is still running it stays pending", async () => {
    vi.mocked(api.submitExamAttempt).mockRejectedValue(new ApiError("Down", 503));
    vi.mocked(api.getExamRequest).mockImplementation(async (id) => ({
      ...receipt,
      request_id: id,
      state: "pending",
      attempt_id: null,
    }));
    const hook = setup();
    await ready(hook);
    answerAll(hook);
    await act(() => hook.result.current.submit());
    expect(state(hook).pending?.operation).toBe("grade");
    expect(state(hook).error).toContain("still running");
    expect(sessionStorage.getItem(markerKey)).not.toBeNull();
  });

  it("after a 502 whose status read is not found yet, it keeps the pending lock", async () => {
    vi.mocked(api.submitExamAttempt).mockRejectedValue(new ApiError("Bad AI", 502));
    vi.mocked(api.getExamRequest).mockRejectedValue(new ApiError("Missing", 404));
    const hook = setup();
    await ready(hook);
    answerAll(hook);
    await act(() => hook.result.current.submit());
    expect(state(hook).pending).not.toBeNull();
    expect(state(hook).error).toContain("not been found yet");
  });

  it("a 401 while grading ends the session without a status hint", async () => {
    vi.mocked(api.submitExamAttempt).mockRejectedValue(new ApiError("Expired", 401));
    const hook = setup();
    await ready(hook);
    answerAll(hook);
    await act(() => hook.result.current.submit());
    expect(hook.expired).toHaveBeenCalledOnce();
    expect(state(hook).error).toBe("");
    expect(api.getExamRequest).not.toHaveBeenCalled();
  });

  it.each([
    ["is still pending", { ...attempt, state: "pending" as const }],
    ["is for another exam", { ...attempt, exam_id: 22 }],
    ["is for another map", { ...attempt, map_id: 6 }],
    ["is for another course", { ...attempt, course_id: 2 }],
  ])("a grading reply that %s keeps the request pending", async (_label, reply) => {
    vi.mocked(api.submitExamAttempt).mockResolvedValue(reply as ExamAttempt);
    const hook = setup();
    await ready(hook);
    answerAll(hook);
    await act(() => hook.result.current.submit());
    expect(state(hook).error).toBe(
      "The grading response did not match this exam. Check request status before submitting again.",
    );
    expect(state(hook).pending).not.toBeNull();
    expect(state(hook).attempt).toBeNull();
  });

  it("a successful grade refreshes both the exam list and the attempt list", async () => {
    const hook = setup();
    await ready(hook);
    answerAll(hook);
    vi.mocked(api.listExamAttempts).mockResolvedValue({
      items: [attemptSummary],
      next_cursor: null,
    });
    await act(() => hook.result.current.submit());
    expect(state(hook).attempt?.id).toBe(42);
    expect(state(hook).attempts).toEqual([attemptSummary]);
    expect(api.listExamAttempts).toHaveBeenLastCalledWith(21);
    expect(state(hook).pending).toBeNull();
  });
});

describe("generating an exam", () => {
  it("shows the new exam, clears the marker and refreshes the list", async () => {
    const hook = setup();
    await selectMap(hook);
    const newExam = { ...exam, id: 30 };
    vi.mocked(api.createExam).mockResolvedValue(newExam);
    await act(() => hook.result.current.create());
    const [mapId, id] = vi.mocked(api.createExam).mock.calls[0];
    expect(mapId).toBe(5);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(state(hook).exam).toEqual(newExam);
    expect(state(hook).attempts).toEqual([]);
    expect(api.listExams).toHaveBeenCalledTimes(2);
    expect(api.listExamAttempts).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(markerKey)).toBeNull();
  });

  it("handles a replayed receipt as recovery", async () => {
    vi.mocked(api.createExam).mockImplementation(async (_map, id) => ({
      ...receipt,
      request_id: id,
      operation: "generate",
      attempt_id: null,
    }));
    const hook = setup();
    await selectMap(hook);
    await act(() => hook.result.current.create());
    expect(api.getExam).toHaveBeenCalledWith(21);
    expect(state(hook).exam?.id).toBe(21);
    expect(state(hook).pending).toBeNull();
  });

  it("keeps the request pending when the new exam is for another map", async () => {
    vi.mocked(api.createExam).mockResolvedValue({ ...exam, map_id: 6 });
    const hook = setup();
    await selectMap(hook);
    await act(() => hook.result.current.create());
    expect(state(hook).exam).toBeNull();
    expect(state(hook).pending?.operation).toBe("generate");
    expect(state(hook).error).toBe(
      "The saved exam does not match this map. Check request status before submitting again.",
    );
  });

  it("keeps the generated exam but says history failed when the list refresh fails", async () => {
    const hook = setup();
    await selectMap(hook);
    vi.mocked(api.listExams).mockRejectedValue(new ApiError("Down", 503));
    await act(() => hook.result.current.create());
    expect(state(hook).exam?.id).toBe(21);
    expect(state(hook).pending).toBeNull();
    expect(state(hook).error).toContain("history could not be refreshed");
  });
});

describe("checking and cancelling a pending request", () => {
  it("recover() without a marker makes no request", async () => {
    const hook = setup();
    await selectMap(hook);
    await act(() => hook.result.current.recover());
    expect(api.getExamRequest).not.toHaveBeenCalled();
  });

  it("410 means the exam or result was deleted", async () => {
    storeMarker(gradeMarker);
    vi.mocked(api.getExamRequest).mockRejectedValue(new ApiError("Gone", 410));
    const hook = setup();
    await waitFor(() =>
      expect(state(hook).error).toBe("This saved exam or result was deleted."),
    );
    expect(state(hook).pending).toBeNull();
    expect(state(hook).busy).toBeNull();
    expect(sessionStorage.getItem(markerKey)).toBeNull();
  });

  it("404 keeps the marker so the student can check again or cancel", async () => {
    storeMarker(gradeMarker);
    vi.mocked(api.getExamRequest).mockRejectedValue(new ApiError("Missing", 404));
    const hook = setup();
    await waitFor(() => expect(state(hook).error).toContain("not been found yet"));
    expect(state(hook).pending?.request_id).toBe(requestId);
    expect(sessionStorage.getItem(markerKey)).not.toBeNull();
  });

  it("401 during recovery ends the session", async () => {
    storeMarker(gradeMarker);
    vi.mocked(api.getExamRequest).mockRejectedValue(new ApiError("Expired", 401));
    const hook = setup();
    await waitFor(() => expect(hook.expired).toHaveBeenCalledOnce());
    expect(state(hook).pending).toBeNull();
  });

  it("a pending receipt keeps the lock and skips the history reads", async () => {
    storeMarker(gradeMarker);
    vi.mocked(api.getExamRequest).mockResolvedValue({
      ...receipt,
      state: "pending",
      attempt_id: null,
    });
    const hook = setup();
    await waitFor(() => expect(state(hook).error).toContain("still running"));
    expect(state(hook).pending?.request_id).toBe(requestId);
    expect(api.listExams).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(markerKey)).not.toBeNull();
  });

  it("while pending, opening exams and attempts or picking a map is blocked", async () => {
    storeMarker(gradeMarker);
    vi.mocked(api.getExamRequest).mockResolvedValue({
      ...receipt,
      state: "pending",
      attempt_id: null,
    });
    const hook = setup();
    await waitFor(() => expect(state(hook).busy).toBeNull());
    vi.mocked(api.getExam).mockClear();
    await act(() => hook.result.current.openExam(21));
    await act(() => hook.result.current.openAttempt(42));
    act(() => hook.result.current.selectMap(6));
    act(() => hook.result.current.retake());
    expect(api.getExam).not.toHaveBeenCalled();
    expect(api.getExamAttempt).not.toHaveBeenCalled();
    expect(state(hook).mapId).toBe(5);
  });

  it("a failed receipt shows the server's error and releases the lock", async () => {
    storeMarker(gradeMarker);
    vi.mocked(api.getExamRequest).mockResolvedValue({
      ...receipt,
      state: "failed",
      attempt_id: null,
      error: "Answers were rejected.",
    });
    const hook = setup();
    await waitFor(() => expect(state(hook).error).toBe("Answers were rejected."));
    expect(state(hook).pending).toBeNull();
    expect(sessionStorage.getItem(markerKey)).toBeNull();
  });

  it.each([
    ["another request id", { ...receipt, request_id: otherRequestId }],
    ["another course", { ...receipt, course_id: 2 }],
    ["another map", { ...receipt, map_id: 6 }],
    ["another operation", { ...receipt, operation: "generate" as const }],
    ["another exam", { ...receipt, exam_id: 22 }],
  ])("rejects a receipt for %s and keeps the lock", async (_label, bad) => {
    storeMarker(gradeMarker);
    vi.mocked(api.getExamRequest).mockResolvedValue(bad);
    const hook = setup();
    await waitFor(() =>
      expect(state(hook).error).toBe("Request recovery did not match this exam."),
    );
    expect(state(hook).pending?.request_id).toBe(requestId);
    expect(sessionStorage.getItem(markerKey)).not.toBeNull();
  });

  it("rejects a recovered exam with another id", async () => {
    storeMarker(gradeMarker);
    vi.mocked(api.getExam).mockResolvedValue({ ...exam, id: 99 });
    const hook = setup();
    await waitFor(() =>
      expect(state(hook).error).toBe("Recovered questions do not match this request."),
    );
  });

  it.each([
    ["is still pending", { ...attempt, state: "pending" as const }],
    ["has another id", { ...attempt, id: 43 }],
    ["is for another map", { ...attempt, map_id: 6 }],
  ])("rejects a recovered attempt that %s", async (_label, bad) => {
    storeMarker(gradeMarker);
    vi.mocked(api.getExamAttempt).mockResolvedValue(bad);
    const hook = setup();
    await waitFor(() =>
      expect(state(hook).error).toBe("Recovered answers do not match this exam."),
    );
    expect(state(hook).attempt).toBeNull();
  });

  it("cancelling a grade sends its exam id; cancelling a generation does not", async () => {
    storeMarker(gradeMarker);
    vi.mocked(api.getExamRequest).mockResolvedValue({
      ...receipt,
      state: "pending",
      attempt_id: null,
    });
    const hook = setup();
    await waitFor(() => expect(state(hook).busy).toBeNull());
    await act(() => hook.result.current.cancelPending());
    expect(api.cancelExamRequest).toHaveBeenLastCalledWith(requestId, {
      operation: "grade",
      course_id: 1,
      map_id: 5,
      exam_id: 21,
    });
    expect(state(hook).pending).toBeNull();
    cleanup();

    storeMarker(generateMarker);
    vi.mocked(api.getExamRequest).mockResolvedValue({
      ...receipt,
      operation: "generate",
      state: "pending",
      exam_id: null,
      attempt_id: null,
    });
    vi.mocked(api.cancelExamRequest).mockResolvedValue({
      ...receipt,
      operation: "generate",
      state: "cancelled",
      exam_id: null,
      attempt_id: null,
    });
    const next = setup();
    await waitFor(() => expect(state(next).busy).toBeNull());
    await act(() => next.result.current.cancelPending());
    expect(api.cancelExamRequest).toHaveBeenLastCalledWith(requestId, {
      operation: "generate",
      course_id: 1,
      map_id: 5,
    });
  });
});

describe("loading more attempts", () => {
  it("appends the next page from the cursor", async () => {
    vi.mocked(api.listExamAttempts).mockResolvedValueOnce({
      items: [attemptSummary],
      next_cursor: 40,
    });
    const hook = setup();
    await ready(hook);
    vi.mocked(api.listExamAttempts).mockResolvedValueOnce({
      items: [{ ...attemptSummary, id: 39 }],
      next_cursor: null,
    });
    await act(() => hook.result.current.loadMoreAttempts());
    expect(vi.mocked(api.listExamAttempts).mock.calls[1].slice(0, 2)).toEqual([
      21, 40,
    ]);
    expect(state(hook).attempts.map((a) => a.id)).toEqual([42, 39]);
    expect(state(hook).attemptsCursor).toBeNull();
    expect(state(hook).loading).toBe(false);
  });

  it("does nothing without a cursor or an open exam", async () => {
    const hook = setup();
    await act(() => hook.result.current.loadMoreAttempts());
    await ready(hook);
    await act(() => hook.result.current.loadMoreAttempts());
    expect(api.listExamAttempts).toHaveBeenCalledTimes(1);
  });

  it("shows an error when the next page fails", async () => {
    vi.mocked(api.listExamAttempts).mockResolvedValueOnce({
      items: [attemptSummary],
      next_cursor: 40,
    });
    const hook = setup();
    await ready(hook);
    vi.mocked(api.listExamAttempts).mockRejectedValueOnce(new ApiError("Down", 500));
    await act(() => hook.result.current.loadMoreAttempts());
    expect(state(hook).error).toBe("Down");
    expect(state(hook).attempts).toEqual([attemptSummary]);
    expect(state(hook).loading).toBe(false);
  });
});

describe("refresh", () => {
  it("does nothing with no course state", async () => {
    const hook = setup();
    act(() => hook.result.current.refresh());
    await flush();
    expect(api.listExams).not.toHaveBeenCalled();
  });

  it("reloads the exam list when only a map is selected", async () => {
    const hook = setup();
    await selectMap(hook);
    act(() => hook.result.current.refresh());
    await waitFor(() => expect(api.listExams).toHaveBeenCalledTimes(2));
  });

  it("reloads the open exam", async () => {
    const hook = setup();
    await ready(hook);
    act(() => hook.result.current.refresh());
    await waitFor(() => expect(api.getExam).toHaveBeenCalledTimes(2));
    expect(api.getExamAttempt).not.toHaveBeenCalled();
  });

  it("reloads the open attempt", async () => {
    const hook = setup();
    await ready(hook);
    await act(() => hook.result.current.openAttempt(42));
    act(() => hook.result.current.refresh());
    await waitFor(() => expect(api.getExamAttempt).toHaveBeenCalledTimes(2));
  });

  it("checks the pending request", async () => {
    storeMarker(gradeMarker);
    vi.mocked(api.getExamRequest).mockRejectedValue(new ApiError("Missing", 404));
    const hook = setup();
    await waitFor(() => expect(state(hook).busy).toBeNull());
    act(() => hook.result.current.refresh());
    await waitFor(() => expect(api.getExamRequest).toHaveBeenCalledTimes(2));
  });
});

describe("removing maps and courses", () => {
  it("removeMap leaves another map's state alone", async () => {
    const hook = setup();
    await ready(hook);
    act(() => hook.result.current.removeMap(1, 6));
    expect(state(hook).exam?.id).toBe(21);
  });

  it("removeMap clears the course when its map is deleted", async () => {
    const hook = setup();
    await ready(hook);
    act(() => hook.result.current.removeMap(1, 5));
    expect(state(hook).exam).toBeNull();
    expect(state(hook).mapId).toBeNull();
  });

  it("removeMap clears a saved marker for that map even with no loaded state", () => {
    storeMarker(gradeMarker);
    const hook = setup(null);
    act(() => hook.result.current.removeMap(1, 6));
    expect(sessionStorage.getItem(markerKey)).not.toBeNull();
    act(() => hook.result.current.removeMap(1, 5));
    expect(sessionStorage.getItem(markerKey)).toBeNull();
  });

  it("a late exam reply after removeCourse is dropped", async () => {
    let resolve!: (value: Exam) => void;
    const hook = setup();
    await selectMap(hook);
    vi.mocked(api.getExam).mockReturnValue(
      new Promise<Exam>((yes) => {
        resolve = yes;
      }),
    );
    let open!: Promise<void>;
    act(() => {
      open = hook.result.current.openExam(21);
    });
    act(() => hook.result.current.removeCourse(1));
    await act(async () => {
      resolve(exam);
      await open;
    });
    expect(state(hook).exam).toBeNull();
    expect(state(hook).error).toBe("");
  });
});
