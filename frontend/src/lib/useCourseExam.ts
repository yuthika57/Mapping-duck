import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  ApiError,
  errorMessage,
  MAX_EXAM_ANSWER_CHARS,
  type Exam,
  type ExamAttempt,
  type ExamAttemptSummary,
  type ExamRequestContext,
  type ExamRequestReceipt,
  type ExamSummary,
} from "./api";

type Marker = ExamRequestContext & {
  version: 1;
  user_id: number;
  request_id: string;
};
export type CourseExamState = {
  mapId: number | null;
  exams: ExamSummary[];
  examsCursor: number | null;
  exam: Exam | null;
  attempts: ExamAttemptSummary[];
  attemptsCursor: number | null;
  attempt: ExamAttempt | null;
  answers: Record<string, string>;
  loading: boolean;
  busy: "generate" | "grade" | "recover" | null;
  pending: Marker | null;
  error: string;
  sourcesInvalidated: boolean;
  revision: number;
};
const emptyState = (): CourseExamState => ({
  mapId: null,
  exams: [],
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
  revision: 0,
});
function withGeneratedExam(
  state: CourseExamState,
  exam: Exam,
): CourseExamState {
  return {
    ...state,
    exam,
    attempt: null,
    answers: {},
    attempts: [],
    attemptsCursor: null,
    pending: null,
    sourcesInvalidated: false,
  };
}
const key = (owner: number, course: number) =>
  `mappingduck.exam.pending.v1.${owner}.${course}`;
export function clearSavedExams(userId?: number) {
  try {
    const prefix = `mappingduck.exam.pending.v1.${userId === undefined ? "" : `${userId}.`}`;
    for (const storageKey of Object.keys(sessionStorage))
      if (storageKey.startsWith(prefix)) sessionStorage.removeItem(storageKey);
  } catch {
    /* Clearing session UI still prevents reuse while signed out. */
  }
}
const positive = (value: unknown): value is number =>
  Number.isInteger(value) && Number(value) > 0;
function readMarker(owner: number, course: number): Marker | null {
  try {
    const raw: unknown = JSON.parse(
      sessionStorage.getItem(key(owner, course)) ?? "null",
    );
    if (!raw || typeof raw !== "object") return null;
    const item = raw as Marker;
    return item.version === 1 &&
      item.user_id === owner &&
      item.course_id === course &&
      positive(item.map_id) &&
      (item.operation === "generate" || item.operation === "grade") &&
      (item.operation === "generate" || positive(item.exam_id)) &&
      typeof item.request_id === "string" &&
      /^[0-9a-f-]{36}$/i.test(item.request_id)
      ? item
      : null;
  } catch {
    return null;
  }
}
function hideSources(attempt: ExamAttempt | null): ExamAttempt | null {
  if (!attempt?.results) return attempt;
  return {
    ...attempt,
    results: {
      ...attempt.results,
      questions: attempt.results.questions.map((q) => ({
        ...q,
        criteria: q.criteria.map((c) => ({
          ...c,
          citation: null,
          feedback: "",
          expected: "",
          evidence_available: false,
        })),
      })),
    },
  };
}
/** Shown once a grading request is known to have failed: nothing was scored,
 * the answers are back in the form, and the student can simply retry. */
export const GRADING_FAILED =
  "Grading didn’t finish, so nothing was scored. Your answers are saved. Retry grading when you’re ready. Each retry counts toward your AI usage limit.";
function message(failure: unknown): string {
  if (failure instanceof ApiError && failure.status === 413)
    return "The exam or answers are too large. Keep each answer within 2,000 characters.";
  if (failure instanceof ApiError && failure.status === 502)
    return "The AI could not provide a usable exam assessment. Your answers are still here.";
  if (failure instanceof ApiError && failure.status === 503)
    return "Exam generation or grading is unavailable right now. Your answers are still here.";
  return errorMessage(failure);
}

/** Exact-map exam sessions live above screens. Pending markers contain IDs only;
 * reads recover writes, and no mount/navigation effect submits or regenerates. */
export function useCourseExam({
  userId,
  courseId,
  onSessionExpired,
}: {
  userId: number;
  courseId: number | null;
  onSessionExpired: () => void;
}) {
  const [states, setStates] = useState<Record<number, CourseExamState>>({});
  const current = useRef(states);
  const owner = useRef(userId);
  const selected = useRef(courseId);
  const alive = useRef(true);
  const epoch = useRef(0);
  const versions = useRef(new Map<number, number>());
  const reads = useRef(new Map<number, AbortController>());
  const expired = useRef(onSessionExpired);
  selected.current = courseId;
  expired.current = onSessionExpired;
  const update = useCallback(
    (id: number, change: (state: CourseExamState) => CourseExamState) => {
      if (!alive.current) return;
      const next = {
        ...current.current,
        [id]: change(current.current[id] ?? emptyState()),
      };
      current.current = next;
      setStates(next);
    },
    [],
  );
  const stamp = useCallback(
    (id: number) => ({
      owner: owner.current,
      epoch: epoch.current,
      version: versions.current.get(id) ?? 0,
    }),
    [],
  );
  const valid = useCallback(
    (id: number, token: ReturnType<typeof stamp>) =>
      alive.current &&
      owner.current === token.owner &&
      epoch.current === token.epoch &&
      (versions.current.get(id) ?? 0) === token.version,
    [],
  );
  const removeMarker = useCallback((id: number) => {
    try {
      sessionStorage.removeItem(key(owner.current, id));
    } catch {
      /* No new write is dispatched. */
    }
  }, []);
  const reset = useCallback(() => {
    epoch.current += 1;
    reads.current.forEach((controller) => controller.abort());
    reads.current.clear();
    clearSavedExams(owner.current);
    current.current = {};
    setStates({});
  }, []);
  const failure = useCallback(
    (id: number, error: unknown) => {
      if (error instanceof ApiError && error.status === 401) {
        reset();
        expired.current();
      } else update(id, (s) => ({ ...s, error: message(error) }));
    },
    [reset, update],
  );
  useEffect(() => {
    alive.current = true;
    // Strict Mode may replace an effect while a recovery GET is outstanding.
    // Its old epoch cannot settle; the next recovery effect starts a fresh GET.
    for (const [id, state] of Object.entries(current.current))
      if (state.pending)
        update(Number(id), (s) => ({ ...s, busy: null, loading: false }));
    return () => {
      alive.current = false;
      epoch.current += 1;
      reads.current.forEach((c) => c.abort());
    };
  }, [update]);
  useEffect(() => {
    if (owner.current !== userId) {
      reset();
      owner.current = userId;
    }
  }, [userId, reset]);

  const beginRead = useCallback((id: number) => {
    reads.current.get(id)?.abort();
    const controller = new AbortController();
    reads.current.set(id, controller);
    return controller;
  }, []);
  const checkExam = useCallback((exam: Exam, id: number, mapId: number) => {
    if (
      exam.course_id !== id ||
      exam.map_id !== mapId ||
      exam.questions.length !== 3 ||
      new Set(exam.questions.map((q) => q.id)).size !== 3
    )
      throw new ApiError("The saved exam does not match this map.", 409);
  }, []);

  const loadExams = useCallback(
    async (id: number, mapId: number, more = false) => {
      const token = stamp(id);
      const controller = beginRead(id);
      const cursor = more ? current.current[id]?.examsCursor : null;
      update(id, (s) => ({ ...s, loading: true, error: "" }));
      try {
        const page = await api.listExams(mapId, cursor, controller.signal);
        if (
          !valid(id, token) ||
          controller.signal.aborted ||
          current.current[id]?.mapId !== mapId
        )
          return;
        if (
          page.items.some(
            (item) => item.map_id !== mapId || item.course_id !== id,
          )
        )
          throw new ApiError("Saved exams do not match this map.", 409);
        update(id, (s) => ({
          ...s,
          exams: more ? [...s.exams, ...page.items] : page.items,
          examsCursor: page.next_cursor,
        }));
      } catch (error) {
        if (valid(id, token) && !controller.signal.aborted) failure(id, error);
      } finally {
        if (valid(id, token) && !controller.signal.aborted)
          update(id, (s) => ({ ...s, loading: false }));
      }
    },
    [beginRead, failure, stamp, update, valid],
  );

  const selectMap = useCallback(
    (mapId: number) => {
      const id = selected.current;
      if (id === null || !positive(mapId)) return;
      const state = current.current[id];
      if (state?.pending || state?.busy) return;
      if (state?.mapId !== mapId) {
        versions.current.set(id, (versions.current.get(id) ?? 0) + 1);
        update(id, (s) => ({
          ...emptyState(),
          revision: s.revision + 1,
          mapId,
        }));
      }
      void loadExams(id, mapId);
    },
    [loadExams, update],
  );

  const openExam = useCallback(
    async (examId: number) => {
      const id = selected.current;
      if (id === null) return;
      const state = current.current[id];
      if (!state?.mapId || state.pending || state.busy) return;
      const mapId = state.mapId;
      const token = stamp(id),
        controller = beginRead(id);
      update(id, (s) => ({ ...s, loading: true, error: "" }));
      try {
        const exam = await api.getExam(examId, controller.signal);
        checkExam(exam, id, mapId);
        if (exam.id !== examId)
          throw new ApiError("The saved exam did not match this request.", 409);
        const page = await api.listExamAttempts(
          examId,
          null,
          controller.signal,
        );
        if (page.items.some((item) => item.exam_id !== examId))
          throw new ApiError("Saved attempts do not match this exam.", 409);
        if (!valid(id, token) || controller.signal.aborted) return;
        update(id, (s) => ({
          ...s,
          exam,
          attempts: page.items,
          attemptsCursor: page.next_cursor,
          attempt: null,
          answers: s.exam?.id === examId && !s.attempt ? s.answers : {},
          sourcesInvalidated: false,
        }));
      } catch (error) {
        if (valid(id, token) && !controller.signal.aborted) failure(id, error);
      } finally {
        if (valid(id, token) && !controller.signal.aborted)
          update(id, (s) => ({ ...s, loading: false }));
      }
    },
    [beginRead, checkExam, failure, stamp, update, valid],
  );

  const openAttempt = useCallback(
    async (
      attemptId: number,
      expectedExamId?: number,
      explicitReturn = false,
    ) => {
      const id = selected.current;
      if (
        id === null ||
        current.current[id]?.pending ||
        current.current[id]?.busy
      )
        return;
      const state = current.current[id];
      const examId = expectedExamId ?? state?.exam?.id;
      const token = stamp(id),
        controller = beginRead(id);
      update(id, (s) => ({ ...s, loading: true, error: "" }));
      try {
        const attempt = await api.getExamAttempt(attemptId, controller.signal);
        if (
          attempt.id !== attemptId ||
          attempt.course_id !== id ||
          attempt.exam_id !== examId ||
          (!explicitReturn && state?.mapId && attempt.map_id !== state.mapId)
        )
          throw new ApiError(
            "This attempt does not match the selected exam.",
            409,
          );
        const [exam, examPage, attemptPage] = await Promise.all([
          api.getExam(attempt.exam_id, controller.signal),
          api.listExams(attempt.map_id, null, controller.signal),
          api.listExamAttempts(attempt.exam_id, null, controller.signal),
        ]);
        checkExam(exam, id, attempt.map_id);
        if (exam.id !== attempt.exam_id)
          throw new ApiError(
            "This saved exam does not match the attempt.",
            409,
          );
        if (
          attemptPage.items.some((item) => item.exam_id !== attempt.exam_id) ||
          examPage.items.some(
            (item) => item.map_id !== attempt.map_id || item.course_id !== id,
          )
        )
          throw new ApiError("Saved history does not match this exam.", 409);
        if (!valid(id, token) || controller.signal.aborted) return;
        const pending: Marker | null =
          attempt.state === "pending" && attempt.request_id
            ? {
                version: 1,
                user_id: owner.current,
                course_id: id,
                map_id: attempt.map_id,
                exam_id: attempt.exam_id,
                operation: "grade",
                request_id: attempt.request_id,
              }
            : null;
        if (pending) {
          try {
            sessionStorage.setItem(
              key(owner.current, id),
              JSON.stringify(pending),
            );
          } catch {
            /* The server already accepted this attempt; keep recovery in memory. */
          }
        }
        update(id, (s) => ({
          ...s,
          mapId: attempt.map_id,
          exam,
          attempt,
          exams: examPage.items,
          examsCursor: examPage.next_cursor,
          attempts: attemptPage.items,
          attemptsCursor: attemptPage.next_cursor,
          pending,
          answers: Object.fromEntries(
            attempt.answers.map((a) => [a.question_id, a.text]),
          ),
          sourcesInvalidated: false,
        }));
      } catch (error) {
        if (valid(id, token) && !controller.signal.aborted) failure(id, error);
      } finally {
        if (valid(id, token) && !controller.signal.aborted)
          update(id, (s) => ({ ...s, loading: false }));
      }
    },
    [beginRead, checkExam, failure, stamp, update, valid],
  );

  const acceptReceipt = useCallback(
    async (
      id: number,
      marker: Marker,
      receipt: ExamRequestReceipt,
      token: ReturnType<typeof stamp>,
    ) => {
      if (
        receipt.course_id !== id ||
        receipt.map_id !== marker.map_id ||
        receipt.request_id !== marker.request_id ||
        receipt.operation !== marker.operation ||
        (marker.operation === "grade" && receipt.exam_id !== marker.exam_id)
      )
        throw new ApiError("Request recovery did not match this exam.", 409);
      let exam: Exam | null = null,
        attempt: ExamAttempt | null = null;
      if (receipt.exam_id) {
        exam = await api.getExam(receipt.exam_id);
        checkExam(exam, id, marker.map_id);
        if (exam.id !== receipt.exam_id)
          throw new ApiError(
            "Recovered questions do not match this request.",
            409,
          );
      }
      if (receipt.attempt_id) {
        attempt = await api.getExamAttempt(receipt.attempt_id);
        if (
          attempt.id !== receipt.attempt_id ||
          attempt.course_id !== id ||
          attempt.map_id !== marker.map_id ||
          attempt.exam_id !== receipt.exam_id ||
          (receipt.state === "completed" && attempt.state !== "completed")
        )
          throw new ApiError("Recovered answers do not match this exam.", 409);
      }
      if (!valid(id, token)) return;
      const pending = receipt.state === "pending";
      if (!pending) removeMarker(id);
      update(id, (s) => {
        // Generation recovery must enter the same blank exam state as its
        // direct response, before a fallible history refresh can run. Question
        // keys repeat between exams, so retaining answers would misassign them.
        const recovered =
          marker.operation === "generate" &&
          receipt.state === "completed" &&
          exam
            ? withGeneratedExam(s, exam)
            : {
                ...s,
                exam: exam ?? s.exam,
                attempt: attempt ?? s.attempt,
                answers: attempt
                  ? Object.fromEntries(
                      attempt.answers.map((a) => [a.question_id, a.text]),
                    )
                  : s.answers,
              };
        return {
          ...recovered,
          mapId: marker.map_id,
          pending: pending ? marker : null,
          sourcesInvalidated: false,
          error: pending
            ? "Your request is still running. Check its status again shortly."
            : marker.operation === "grade" &&
                receipt.state === "failed" &&
                receipt.error_code === "grading_unavailable"
              ? GRADING_FAILED
              : (receipt.error ?? ""),
        };
      });
      if (!pending) {
        const [examPage, attemptPage] = await Promise.all([
          api.listExams(marker.map_id),
          exam ? api.listExamAttempts(exam.id) : Promise.resolve(null),
        ]);
        if (valid(id, token))
          update(id, (s) => ({
            ...s,
            exams: examPage.items,
            examsCursor: examPage.next_cursor,
            attempts: attemptPage?.items ?? s.attempts,
            attemptsCursor: attemptPage?.next_cursor ?? null,
          }));
      }
    },
    [checkExam, removeMarker, stamp, update, valid],
  );

  const recoverFor = useCallback(
    async (id: number, cancel = false) => {
      const marker =
        current.current[id]?.pending ?? readMarker(owner.current, id);
      if (!marker || current.current[id]?.busy) return;
      const token = stamp(id);
      update(id, (s) => ({
        ...s,
        mapId: marker.map_id,
        pending: marker,
        busy: "recover",
        error: "",
      }));
      try {
        const receipt = cancel
          ? await api.cancelExamRequest(marker.request_id, {
              operation: marker.operation,
              course_id: id,
              map_id: marker.map_id,
              ...(marker.exam_id && { exam_id: marker.exam_id }),
            })
          : await api.getExamRequest(marker.request_id);
        if (valid(id, token)) await acceptReceipt(id, marker, receipt, token);
      } catch (error) {
        if (!valid(id, token)) return;
        if (error instanceof ApiError && error.status === 410) {
          removeMarker(id);
          update(id, (s) => ({
            ...s,
            pending: null,
            exam: null,
            attempt: null,
            answers: {},
            error: "This saved exam or result was deleted.",
          }));
        } else if (error instanceof ApiError && error.status === 404) {
          update(id, (s) => ({
            ...s,
            error:
              "The request has not been found yet. Check again or cancel the pending request before starting another.",
          }));
        } else failure(id, error);
      } finally {
        if (valid(id, token)) update(id, (s) => ({ ...s, busy: null }));
      }
    },
    [acceptReceipt, failure, removeMarker, stamp, update, valid],
  );
  useEffect(() => {
    if (courseId === null || owner.current !== userId) return;
    const marker =
      current.current[courseId]?.pending ?? readMarker(userId, courseId);
    if (marker && !current.current[courseId]?.busy) {
      update(courseId, (s) => ({
        ...s,
        mapId: marker.map_id,
        pending: marker,
      }));
      void recoverFor(courseId);
    }
  }, [courseId, userId, recoverFor, update]);

  const write = useCallback(
    async (operation: "generate" | "grade") => {
      const id = selected.current;
      if (id === null) return;
      const state = current.current[id];
      if (!state?.mapId || state.busy || state.pending || state.loading) return;
      if (
        operation === "grade" &&
        (!state.exam ||
          !state.exam.evidence_available ||
          state.sourcesInvalidated)
      ) {
        update(id, (s) => ({
          ...s,
          error: "Refresh this exam's sources before submitting.",
        }));
        return;
      }
      const answers =
        operation === "grade"
          ? state.exam!.questions.map((q) => ({
              question_id: q.id,
              text: (state.answers[q.id] ?? "").trim(),
            }))
          : [];
      if (
        operation === "grade" &&
        (answers.length !== 3 ||
          answers.some((a) => !a.text || a.text.length > MAX_EXAM_ANSWER_CHARS))
      ) {
        update(id, (s) => ({
          ...s,
          error:
            "Answer all three questions, using 1–2,000 characters for each answer.",
        }));
        return;
      }
      const marker: Marker = {
        version: 1,
        user_id: owner.current,
        course_id: id,
        map_id: state.mapId,
        operation,
        ...(operation === "grade" && { exam_id: state.exam!.id }),
        request_id: crypto.randomUUID(),
      };
      try {
        sessionStorage.setItem(key(owner.current, id), JSON.stringify(marker));
      } catch {
        update(id, (s) => ({
          ...s,
          error:
            "The browser could not save the request recovery marker. Your answers are still here; enable session storage before submitting.",
        }));
        return;
      }
      const token = stamp(id);
      update(id, (s) => ({
        ...s,
        busy: operation,
        pending: marker,
        error: "",
      }));
      // The server marks a grading request failed before it answers 502/503,
      // so read that outcome now instead of asking the student to.
      let checkOutcome = false;
      try {
        const result =
          operation === "generate"
            ? await api.createExam(marker.map_id, marker.request_id)
            : await api.submitExamAttempt(
                marker.exam_id!,
                marker.request_id,
                answers,
              );
        if (!valid(id, token)) return;
        if ("operation" in result) {
          await acceptReceipt(id, marker, result, token);
          return;
        }
        if (operation === "generate") {
          const exam = result as Exam;
          checkExam(exam, id, marker.map_id);
          removeMarker(id);
          update(id, (s) => withGeneratedExam(s, exam));
        } else {
          const attempt = result as ExamAttempt;
          if (
            attempt.course_id !== id ||
            attempt.map_id !== marker.map_id ||
            attempt.exam_id !== marker.exam_id ||
            attempt.state !== "completed"
          )
            throw new ApiError(
              "The grading response did not match this exam.",
              409,
            );
          removeMarker(id);
          update(id, (s) => ({
            ...s,
            attempt,
            pending: null,
            answers: Object.fromEntries(
              attempt.answers.map((a) => [a.question_id, a.text]),
            ),
            sourcesInvalidated: false,
          }));
        }
        const page = await api.listExams(marker.map_id);
        const attemptPage = marker.exam_id
          ? await api.listExamAttempts(marker.exam_id)
          : null;
        if (valid(id, token))
          update(id, (s) => ({
            ...s,
            exams: page.items,
            examsCursor: page.next_cursor,
            attempts: attemptPage?.items ?? s.attempts,
            attemptsCursor: attemptPage?.next_cursor ?? null,
          }));
      } catch (error) {
        if (!valid(id, token)) return;
        // These responses reject a new action before a receipt or answers exist.
        // This path never retries an earlier uncertain POST with a reused ID.
        if (
          error instanceof ApiError &&
          [413, 422, 429].includes(error.status)
        ) {
          removeMarker(id);
          update(id, (s) => ({ ...s, pending: null }));
          failure(id, error);
          return;
        }
        failure(id, error);
        if (
          operation === "grade" &&
          current.current[id]?.pending &&
          error instanceof ApiError &&
          [502, 503].includes(error.status)
        )
          checkOutcome = true;
        else if (
          current.current[id]?.pending &&
          !(error instanceof ApiError && error.status === 401)
        )
          update(id, (s) => ({
            ...s,
            error: `${s.error} Check request status before submitting again.`,
          }));
        else if (!(error instanceof ApiError && error.status === 401))
          update(id, (s) => ({
            ...s,
            error:
              "Your exam result was saved, but its history could not be refreshed. Refresh saved exam to retry the reads.",
          }));
      } finally {
        if (valid(id, token)) update(id, (s) => ({ ...s, busy: null }));
      }
      if (checkOutcome && valid(id, token)) {
        await recoverFor(id);
        // Still pending or unreadable: the existing status/cancel path applies.
        if (current.current[id]?.pending)
          update(id, (s) => ({
            ...s,
            error: s.error || "Grading didn’t finish. Check request status before submitting again.",
          }));
      }
    },
    [acceptReceipt, checkExam, failure, recoverFor, removeMarker, stamp, update, valid],
  );

  const setAnswer = useCallback(
    (questionId: string, text: string) => {
      const id = selected.current;
      if (id === null) return;
      update(id, (s) =>
        s.pending ||
        s.busy ||
        s.attempt?.state === "completed" ||
        !s.exam?.questions.some((q) => q.id === questionId)
          ? s
          : { ...s, answers: { ...s.answers, [questionId]: text }, error: "" },
      );
    },
    [update],
  );
  const retake = useCallback(() => {
    const id = selected.current;
    if (id !== null)
      update(id, (s) =>
        s.pending || s.busy
          ? s
          : { ...s, attempt: null, answers: {}, error: "" },
      );
  }, [update]);
  const invalidateSources = useCallback(
    (id: number) => {
      versions.current.set(id, (versions.current.get(id) ?? 0) + 1);
      reads.current.get(id)?.abort();
      update(id, (s) => ({
        ...s,
        loading: false,
        busy: null,
        sourcesInvalidated: true,
        revision: s.revision + 1,
        exam: s.exam ? { ...s.exam, evidence_available: false } : null,
        attempt: hideSources(s.attempt),
        error:
          "Sources changed. Refresh the saved exam or result before using its evidence.",
      }));
    },
    [update],
  );
  const removeCourse = useCallback(
    (id: number) => {
      versions.current.set(id, (versions.current.get(id) ?? 0) + 1);
      reads.current.get(id)?.abort();
      removeMarker(id);
      const next = { ...current.current };
      delete next[id];
      current.current = next;
      setStates(next);
    },
    [removeMarker],
  );
  const removeMap = useCallback(
    (id: number, mapId: number) => {
      if (
        current.current[id]?.mapId === mapId ||
        readMarker(owner.current, id)?.map_id === mapId
      )
        removeCourse(id);
    },
    [removeCourse],
  );
  const loadMoreAttempts = useCallback(async () => {
    const id = selected.current;
    if (id === null) return;
    const state = current.current[id];
    if (!state?.exam || !state.attemptsCursor || state.loading) return;
    const token = stamp(id),
      controller = beginRead(id);
    update(id, (s) => ({ ...s, loading: true, error: "" }));
    try {
      const page = await api.listExamAttempts(
        state.exam.id,
        state.attemptsCursor,
        controller.signal,
      );
      if (valid(id, token) && !controller.signal.aborted)
        update(id, (s) => ({
          ...s,
          attempts: [...s.attempts, ...page.items],
          attemptsCursor: page.next_cursor,
        }));
    } catch (error) {
      if (valid(id, token) && !controller.signal.aborted) failure(id, error);
    } finally {
      if (valid(id, token) && !controller.signal.aborted)
        update(id, (s) => ({ ...s, loading: false }));
    }
  }, [beginRead, failure, stamp, update, valid]);
  const refresh = useCallback(() => {
    const id = selected.current,
      state = id !== null ? current.current[id] : null;
    if (!state || id === null) return;
    if (state.pending) void recoverFor(id);
    else if (state.attempt)
      void openAttempt(state.attempt.id, state.attempt.exam_id);
    else if (state.exam) void openExam(state.exam.id);
    else if (state.mapId) void loadExams(id, state.mapId);
  }, [loadExams, openAttempt, openExam, recoverFor]);

  return {
    state:
      courseId === null || owner.current !== userId
        ? emptyState()
        : (states[courseId] ?? emptyState()),
    selectMap,
    openExam,
    openAttempt,
    returnToAttempt: (examId: number, attemptId: number) =>
      openAttempt(attemptId, examId, true),
    create: () => write("generate"),
    submit: () => write("grade"),
    setAnswer,
    retake,
    refresh,
    recover: () =>
      selected.current !== null
        ? recoverFor(selected.current)
        : Promise.resolve(),
    cancelPending: () =>
      selected.current !== null
        ? recoverFor(selected.current, true)
        : Promise.resolve(),
    loadMoreExams: () => {
      const id = selected.current,
        state = id !== null ? current.current[id] : null;
      if (id !== null && state?.mapId && state.examsCursor)
        return loadExams(id, state.mapId, true);
      return Promise.resolve();
    },
    loadMoreAttempts,
    invalidateSources,
    removeMap,
    removeCourse,
    reset,
  };
}
export type CourseExamController = ReturnType<typeof useCourseExam>;
