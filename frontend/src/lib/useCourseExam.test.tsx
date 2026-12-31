// @vitest-environment jsdom
import { StrictMode, type ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  api,
  ApiError,
  type Exam,
  type ExamAttempt,
  type ExamRequestReceipt,
} from "./api";
import {
  clearSavedExams,
  GRADING_FAILED,
  useCourseExam,
} from "./useCourseExam";
import {
  examFixture as exam,
  examAttemptFixture as attempt,
  examSummary,
} from "../test/examFixtures";
const markerKey = "mappingduck.exam.pending.v1.7.1";
const requestId = "080e34cb-4977-4ba1-ad53-49b6c56e88c7";
const marker = {
  version: 1,
  user_id: 7,
  course_id: 1,
  map_id: 5,
  exam_id: 21,
  operation: "grade",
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
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function setup(strict = false) {
  const expired = vi.fn();
  const hook = renderHook(
    ({ courseId, userId }) =>
      useCourseExam({ courseId, userId, onSessionExpired: expired }),
    {
      initialProps: { courseId: 1 as number | null, userId: 7 },
      wrapper: strict
        ? ({ children }: { children: ReactNode }) => (
            <StrictMode>{children}</StrictMode>
          )
        : undefined,
    },
  );
  return { ...hook, expired };
}
async function ready(hook: ReturnType<typeof setup>) {
  act(() => hook.result.current.selectMap(5));
  await waitFor(() => expect(hook.result.current.state.loading).toBe(false));
  await act(() => hook.result.current.openExam(21));
}
function answer(hook: ReturnType<typeof setup>) {
  act(() =>
    exam.questions.forEach((q) =>
      hook.result.current.setAnswer(q.id, `Answer to ${q.id}`),
    ),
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

describe("Exam batch submission and recovery", () => {
  it("does no exam request on mount and never grades fewer than three answers", async () => {
    const hook = setup();
    expect(api.listExams).not.toHaveBeenCalled();
    expect(api.createExam).not.toHaveBeenCalled();
    await ready(hook);
    act(() => {
      hook.result.current.setAnswer("q1", "First");
      hook.result.current.setAnswer("q2", "Second");
    });
    await act(() => hook.result.current.submit());
    expect(api.submitExamAttempt).not.toHaveBeenCalled();
    expect(hook.result.current.state.answers.q1).toBe("First");
    expect(hook.result.current.state.error).toContain("all three");
    expect(sessionStorage.getItem(markerKey)).toBeNull();
  });
  it("submits once, retains the originating course, and stores only IDs in its marker", async () => {
    const pending = deferred<ExamAttempt>();
    vi.mocked(api.submitExamAttempt).mockReturnValue(pending.promise);
    const hook = setup();
    await ready(hook);
    answer(hook);
    let write!: Promise<void>;
    act(() => {
      write = hook.result.current.submit();
      void hook.result.current.submit();
    });
    expect(api.submitExamAttempt).toHaveBeenCalledTimes(1);
    const stored = sessionStorage.getItem(markerKey)!;
    expect(stored).not.toContain("Answer to");
    expect(stored).not.toContain("Caching");
    hook.rerender({ courseId: 2, userId: 7 });
    await act(async () => {
      pending.resolve(attempt);
      await write;
    });
    expect(hook.result.current.state.attempt).toBeNull();
    hook.rerender({ courseId: 1, userId: 7 });
    expect(hook.result.current.state.attempt?.id).toBe(42);
    expect(sessionStorage.getItem(markerKey)).toBeNull();
  });
  it("recovers a lost response after reload without another grading call", async () => {
    vi.mocked(api.submitExamAttempt).mockRejectedValue(
      new ApiError("Lost reply", 0),
    );
    const hook = setup();
    await ready(hook);
    answer(hook);
    await act(() => hook.result.current.submit());
    const pendingMarker = JSON.parse(sessionStorage.getItem(markerKey)!);
    vi.mocked(api.getExamRequest).mockResolvedValue({
      ...receipt,
      request_id: pendingMarker.request_id,
    });
    hook.unmount();
    const next = setup();
    await waitFor(() => expect(next.result.current.state.attempt?.id).toBe(42));
    expect(api.submitExamAttempt).toHaveBeenCalledTimes(1);
    expect(next.result.current.state.answers.q2).toBe("Answer to q2");
    expect(next.result.current.state.pending).toBeNull();
  });
  it.each([
    { previous: "draft", recovery: "recover" },
    { previous: "result", recovery: "recover" },
    { previous: "draft", recovery: "cancelPending" },
    { previous: "result", recovery: "cancelPending" },
  ] as const)(
    "clears the previous $previous when $recovery recovers a completed generation, even if history fails",
    async ({ previous, recovery }) => {
      vi.mocked(api.listExamAttempts).mockResolvedValue({
        items: [
          {
            id: attempt.id,
            exam_id: exam.id,
            state: "completed",
            created_at: attempt.created_at,
            grading_complete: true,
          },
        ],
        next_cursor: attempt.id,
      });
      const hook = setup();
      await ready(hook);
      if (previous === "result")
        await act(() => hook.result.current.openAttempt(attempt.id));
      else answer(hook);
      expect(hook.result.current.state.answers.q1).toBe("Answer to q1");
      expect(hook.result.current.state.attemptsCursor).toBe(attempt.id);
      expect(hook.result.current.state.attempt?.results ?? null).toEqual(
        previous === "result" ? attempt.results : null,
      );

      vi.mocked(api.createExam).mockRejectedValue(
        new ApiError("Lost reply", 0),
      );
      await act(() => hook.result.current.create());
      const pendingMarker = JSON.parse(sessionStorage.getItem(markerKey)!);
      // Every saved exam reuses q1–q3. Old answers must not be carried across
      // those matching local question keys into the newly recovered prompts.
      const newExam: Exam = {
        ...exam,
        id: 22,
        questions: exam.questions.map((q) => ({
          ...q,
          prompt: `${q.prompt} Use the new scenario.`,
        })),
      };
      const generationReceipt: ExamRequestReceipt = {
        ...receipt,
        request_id: pendingMarker.request_id,
        operation: "generate",
        exam_id: newExam.id,
        attempt_id: null,
      };
      vi.mocked(api.getExamRequest).mockResolvedValue(generationReceipt);
      // A cancellation can lose the race to generation; its completed receipt
      // must perform exactly the same state transition as GET recovery.
      vi.mocked(api.cancelExamRequest).mockResolvedValue(generationReceipt);
      vi.mocked(api.getExam).mockResolvedValue(newExam);
      vi.mocked(api.listExamAttempts).mockRejectedValue(
        new ApiError("History unavailable", 503),
      );
      await act(() => hook.result.current[recovery]());

      expect(hook.result.current.state.exam).toEqual(newExam);
      expect(hook.result.current.state.answers).toEqual({});
      expect(hook.result.current.state.attempt).toBeNull();
      expect(hook.result.current.state.attempts).toEqual([]);
      expect(hook.result.current.state.attemptsCursor).toBeNull();
      expect(hook.result.current.state.pending).toBeNull();
      expect(hook.result.current.state.busy).toBeNull();
      expect(sessionStorage.getItem(markerKey)).toBeNull();
      await act(() => hook.result.current.submit());
      expect(api.submitExamAttempt).not.toHaveBeenCalled();
      expect(hook.result.current.state.error).toContain("all three");
      expect(api.createExam).toHaveBeenCalledOnce();
    },
  );
  it("recovers an accepted failed submission's answers and permits an explicit new submission", async () => {
    sessionStorage.setItem(markerKey, JSON.stringify(marker));
    vi.mocked(api.getExamRequest).mockResolvedValue({
      ...receipt,
      state: "failed",
      error: "The model was unavailable.",
    });
    vi.mocked(api.getExamAttempt).mockResolvedValue({
      ...attempt,
      state: "failed",
      results: null,
      grading_complete: false,
    });
    const hook = setup();
    await waitFor(() => expect(hook.result.current.state.pending).toBeNull());
    expect(hook.result.current.state.answers.q1).toBe("Answer to q1");
    // No error_code: show the server's own text, not the retry message.
    expect(hook.result.current.state.error).toBe("The model was unavailable.");
    expect(api.submitExamAttempt).not.toHaveBeenCalled();
    await act(() => hook.result.current.submit());
    expect(api.submitExamAttempt).toHaveBeenCalledOnce();
    expect(vi.mocked(api.submitExamAttempt).mock.calls[0][1]).not.toBe(
      requestId,
    );
  });
  it("offers the retry message from error_code, whatever the error wording", async () => {
    sessionStorage.setItem(markerKey, JSON.stringify(marker));
    vi.mocked(api.getExamRequest).mockResolvedValue({
      ...receipt,
      state: "failed",
      error: "Reworded server message.",
      error_code: "grading_unavailable",
    });
    vi.mocked(api.getExamAttempt).mockResolvedValue({
      ...attempt,
      state: "failed",
      results: null,
      grading_complete: false,
    });
    const hook = setup();
    await waitFor(() =>
      expect(hook.result.current.state.error).toBe(GRADING_FAILED),
    );
  });
  it("keeps an unknown receipt locked until an explicit cancellation confirms the outcome", async () => {
    sessionStorage.setItem(markerKey, JSON.stringify(marker));
    vi.mocked(api.getExamRequest).mockRejectedValue(
      new ApiError("Not found", 404),
    );
    const hook = setup();
    await waitFor(() =>
      expect(hook.result.current.state.error).toContain("not been found"),
    );
    await act(() => hook.result.current.create());
    expect(api.createExam).not.toHaveBeenCalled();
    await act(() => hook.result.current.cancelPending());
    expect(api.cancelExamRequest).toHaveBeenCalledWith(requestId, {
      operation: "grade",
      course_id: 1,
      map_id: 5,
      exam_id: 21,
    });
    expect(hook.result.current.state.pending).toBeNull();
    expect(sessionStorage.getItem(markerKey)).toBeNull();
  });
  it.each(["draft", "result"] as const)(
    "keeps the pending request and previous %s after cancellation is rate-limited, then recovers by GET",
    async (previous) => {
      const hook = setup();
      await ready(hook);
      if (previous === "result")
        await act(() => hook.result.current.openAttempt(attempt.id));
      else answer(hook);
      const previousAnswers = hook.result.current.state.answers;
      const previousAttempt = hook.result.current.state.attempt;
      vi.mocked(api.createExam).mockRejectedValue(
        new ApiError("Lost reply", 0),
      );
      await act(() => hook.result.current.create());
      const storedMarker = sessionStorage.getItem(markerKey)!;
      const pendingMarker = JSON.parse(storedMarker);
      vi.mocked(api.cancelExamRequest).mockRejectedValue(
        new ApiError(
          "Too many new cancellation requests. Try again later.",
          429,
        ),
      );

      await act(() => hook.result.current.cancelPending());

      expect(hook.result.current.state.pending).toEqual(pendingMarker);
      expect(sessionStorage.getItem(markerKey)).toBe(storedMarker);
      expect(hook.result.current.state.answers).toEqual(previousAnswers);
      expect(hook.result.current.state.attempt).toEqual(previousAttempt);
      expect(hook.result.current.state.error).toContain(
        "cancellation requests",
      );
      expect(hook.result.current.state.busy).toBeNull();
      await act(() => hook.result.current.create());
      await act(() => hook.result.current.submit());
      expect(api.createExam).toHaveBeenCalledOnce();
      expect(api.submitExamAttempt).not.toHaveBeenCalled();
      expect(api.cancelExamRequest).toHaveBeenCalledOnce();
      expect(api.getExamRequest).not.toHaveBeenCalled();

      const newExam = { ...exam, id: 22 };
      vi.mocked(api.getExamRequest).mockResolvedValue({
        ...receipt,
        request_id: pendingMarker.request_id,
        operation: "generate",
        exam_id: newExam.id,
        attempt_id: null,
      });
      vi.mocked(api.getExam).mockResolvedValue(newExam);
      await act(() => hook.result.current.recover());

      expect(api.getExamRequest).toHaveBeenCalledExactlyOnceWith(
        pendingMarker.request_id,
      );
      expect(hook.result.current.state.exam).toEqual(newExam);
      expect(hook.result.current.state.pending).toBeNull();
      expect(sessionStorage.getItem(markerKey)).toBeNull();
      expect(api.createExam).toHaveBeenCalledOnce();
      expect(api.submitExamAttempt).not.toHaveBeenCalled();
      expect(api.cancelExamRequest).toHaveBeenCalledOnce();
    },
  );
  it("recovers a persisted marker in Strict Mode without a stuck busy state", async () => {
    sessionStorage.setItem(markerKey, JSON.stringify(marker));
    const hook = setup(true);
    await waitFor(() => expect(hook.result.current.state.attempt?.id).toBe(42));
    expect(hook.result.current.state.busy).toBeNull();
    expect(hook.result.current.state.pending).toBeNull();
    expect(api.submitExamAttempt).not.toHaveBeenCalled();
  });
  it("does not dispatch a write when marker storage fails", async () => {
    const hook = setup();
    await ready(hook);
    answer(hook);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("disabled");
    });
    await act(() => hook.result.current.submit());
    expect(api.submitExamAttempt).not.toHaveBeenCalled();
    expect(hook.result.current.state.answers.q1).toBe("Answer to q1");
    expect(hook.result.current.state.error).toContain("recovery marker");
  });
  it.each([413, 422, 429])(
    "clears a new-action marker after a definitive %s rejection and preserves answers",
    async (status) => {
      const hook = setup();
      await ready(hook);
      answer(hook);
      vi.mocked(api.submitExamAttempt).mockRejectedValue(
        new ApiError("Request refused before acceptance", status),
      );
      await act(() => hook.result.current.submit());
      expect(hook.result.current.state.pending).toBeNull();
      expect(hook.result.current.state.answers.q1).toBe("Answer to q1");
      expect(sessionStorage.getItem(markerKey)).toBeNull();
      expect(api.getExamRequest).not.toHaveBeenCalled();
    },
  );
  it("reconstructs recovery identity when opening a pending attempt without a browser marker", async () => {
    const hook = setup();
    await ready(hook);
    vi.mocked(api.getExamAttempt).mockResolvedValue({
      ...attempt,
      request_id: requestId,
      state: "pending",
      results: null,
      grading_complete: false,
    });
    await act(() => hook.result.current.openAttempt(42));
    expect(hook.result.current.state.pending?.request_id).toBe(requestId);
    expect(JSON.parse(sessionStorage.getItem(markerKey)!)).toEqual(marker);
    expect(hook.result.current.state.answers.q1).toBe("Answer to q1");
    expect(api.submitExamAttempt).not.toHaveBeenCalled();
  });
  it.each(["exam", "attempt"] as const)(
    "keeps recovery pending when the returned %s identity is wrong",
    async (kind) => {
      sessionStorage.setItem(markerKey, JSON.stringify(marker));
      if (kind === "exam")
        vi.mocked(api.getExam).mockResolvedValue({ ...exam, id: 99 });
      else
        vi.mocked(api.getExamAttempt).mockResolvedValue({ ...attempt, id: 99 });
      const hook = setup();
      await waitFor(() =>
        expect(hook.result.current.state.error).toMatch(/do not match/),
      );
      expect(hook.result.current.state.pending?.request_id).toBe(requestId);
      expect(hook.result.current.state.attempt).toBeNull();
      expect(sessionStorage.getItem(markerKey)).not.toBeNull();
    },
  );
});

describe("Exam identities, sources and history", () => {
  it("rejects a late pre-deletion grade and recovers only fresh evidence", async () => {
    const pending = deferred<ExamAttempt>();
    vi.mocked(api.submitExamAttempt).mockReturnValue(pending.promise);
    const hook = setup();
    await ready(hook);
    answer(hook);
    let write!: Promise<void>;
    act(() => {
      write = hook.result.current.submit();
    });
    const stored = JSON.parse(sessionStorage.getItem(markerKey)!);
    act(() => hook.result.current.invalidateSources(1));
    await act(async () => {
      pending.resolve(attempt);
      await write;
    });
    expect(hook.result.current.state.attempt).toBeNull();
    expect(hook.result.current.state.pending).not.toBeNull();
    vi.mocked(api.getExamRequest).mockResolvedValue({
      ...receipt,
      request_id: stored.request_id,
    });
    vi.mocked(api.getExam).mockResolvedValue({
      ...exam,
      evidence_available: false,
    });
    const hidden = structuredClone(attempt);
    hidden.results!.questions.forEach((q) =>
      q.criteria.forEach((c) => {
        c.citation = null;
        c.feedback = "";
        c.expected = "";
        c.evidence_available = false;
      }),
    );
    vi.mocked(api.getExamAttempt).mockResolvedValue(hidden);
    await act(() => hook.result.current.recover());
    expect(
      hook.result.current.state.attempt?.results?.questions[0].criteria[0]
        .citation,
    ).toBeNull();
    expect(api.submitExamAttempt).toHaveBeenCalledOnce();
  });
  it("suppresses cached source feedback immediately on invalidation", async () => {
    const hook = setup();
    await ready(hook);
    answer(hook);
    await act(() => hook.result.current.submit());
    act(() => hook.result.current.invalidateSources(1));
    const criterion =
      hook.result.current.state.attempt!.results!.questions[0].criteria[0];
    expect(criterion.citation).toBeNull();
    expect(criterion.feedback).toBe("");
    expect(criterion.expected).toBe("");
    expect(criterion.status).toBe("understood");
  });
  it("does not resurrect a deleted map from a generation reply", async () => {
    const pending = deferred<Exam>();
    vi.mocked(api.createExam).mockReturnValue(pending.promise);
    const hook = setup();
    await ready(hook);
    let write!: Promise<void>;
    act(() => {
      write = hook.result.current.create();
    });
    act(() => hook.result.current.removeMap(1, 5));
    await act(async () => {
      pending.resolve(exam);
      await write;
    });
    expect(hook.result.current.state.mapId).toBeNull();
    expect(hook.result.current.state.exam).toBeNull();
    expect(sessionStorage.getItem(markerKey)).toBeNull();
  });
  it("returns from Fix to the exact old exam even after selecting another map", async () => {
    const hook = setup();
    await ready(hook);
    vi.mocked(api.listExams).mockImplementation(async (mapId) => ({
      items: mapId === 5 ? [examSummary] : [],
      next_cursor: null,
    }));
    act(() => hook.result.current.selectMap(9));
    await waitFor(() => expect(hook.result.current.state.loading).toBe(false));
    await act(() => hook.result.current.returnToAttempt(21, 42));
    expect(hook.result.current.state.mapId).toBe(5);
    expect(hook.result.current.state.attempt?.id).toBe(42);
    expect(api.createExam).not.toHaveBeenCalled();
  });
  it("keeps confirmed grading when history refresh fails and only retries reads", async () => {
    const hook = setup();
    await ready(hook);
    answer(hook);
    vi.mocked(api.listExams).mockRejectedValueOnce(
      new ApiError("Unavailable", 503),
    );
    await act(() => hook.result.current.submit());
    expect(hook.result.current.state.attempt?.id).toBe(42);
    expect(hook.result.current.state.pending).toBeNull();
    expect(hook.result.current.state.error).toContain("was saved");
    act(() => hook.result.current.refresh());
    await waitFor(() => expect(hook.result.current.state.loading).toBe(false));
    expect(api.submitExamAttempt).toHaveBeenCalledOnce();
    expect(api.getExamAttempt).toHaveBeenCalled();
  });
  it("ignores another owner's marker and clears only the requested owner's markers", () => {
    sessionStorage.setItem(
      markerKey,
      JSON.stringify({ ...marker, user_id: 9 }),
    );
    const hook = setup();
    expect(api.getExamRequest).not.toHaveBeenCalled();
    expect(hook.result.current.state.pending).toBeNull();
    sessionStorage.setItem(
      "mappingduck.exam.pending.v1.9.1",
      JSON.stringify({ ...marker, user_id: 9 }),
    );
    clearSavedExams(7);
    expect(sessionStorage.getItem(markerKey)).toBeNull();
    expect(
      sessionStorage.getItem("mappingduck.exam.pending.v1.9.1"),
    ).not.toBeNull();
    clearSavedExams();
    expect(sessionStorage.length).toBe(0);
  });
});
