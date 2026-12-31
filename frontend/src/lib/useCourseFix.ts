import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  ApiError,
  errorMessage,
  type ConceptMap,
  type Explanation,
  type MapCitation,
  type Notebook,
  type NotebookFixedItem,
  type Quiz,
  type QuizAttempt,
  type Review,
} from "./api";

export type FixTarget = {
  courseId: number;
  mapId: number;
  nodeId: string;
  label: string;
  explanationId?: number;
  flagId?: number;
  disputed?: boolean;
  contextHistorical?: boolean;
  origin: "compare" | "notebook" | "review" | "exam";
  examId?: number;
  attemptId?: number;
  relationshipContext?: string;
  quizId?: number | null;
  reason?: string;
  citation?: MapCitation | null;
};
export type FixProgress = {
  notebook: Notebook | null;
  review: Review | null;
  loading: boolean;
  stale: boolean;
  error: string;
  revision: number;
};
export type FixEntry = {
  target: FixTarget;
  map: ConceptMap | null;
  contextLoading: boolean;
  contextError: string;
  quiz: Quiz | null;
  quizId: number | null;
  loadingQuiz: boolean;
  generating: boolean;
  submitting: boolean;
  answers: Record<number, number>;
  feedback: QuizAttempt | null;
  error: string;
  unavailable: boolean;
  recoveryRequired: "generation" | "attempt" | null;
  evidenceRevision: number;
  sourcesInvalidated: boolean;
  /** Concepts that moved to Fixed in the Notebook because of this attempt
   * (a quiz can cover neighboring concepts too). Only shown while
   * attemptId matches the feedback on screen. */
  fixedByAttempt?: { attemptId: number; items: NotebookFixedItem[] } | null;
};
type ReviewSession = { active: boolean; visited: string[]; finished: boolean };
type CourseState = {
  entry: FixEntry | null;
  progress: FixProgress;
  reviewSession: ReviewSession;
};
const emptyProgress = (): FixProgress => ({
  notebook: null,
  review: null,
  loading: false,
  stale: true,
  error: "",
  revision: 0,
});
const emptyReview = (): ReviewSession => ({
  active: false,
  visited: [],
  finished: false,
});
const emptyCourse = (): CourseState => ({
  entry: null,
  progress: emptyProgress(),
  reviewSession: emptyReview(),
});
const targetKey = (target: Pick<FixTarget, "courseId" | "mapId" | "nodeId">) =>
  JSON.stringify([target.courseId, target.mapId, target.nodeId]);
const topicKey = (mapId: number, nodeId: string) =>
  JSON.stringify([mapId, nodeId]);
const unknownWrite = (error: unknown) =>
  !(error instanceof ApiError) ||
  error.status === 0 ||
  (error.status >= 200 && error.status < 300);

function quizError(error: unknown, operation: "generation" | "attempt") {
  if (unknownWrite(error))
    return `We couldn’t confirm whether your ${operation === "generation" ? "quiz was" : "answers were"} saved. Refresh progress before trying again. Your ${operation === "generation" ? "quiz" : "result"} may still be unavailable after refreshing.`;
  if (error instanceof ApiError) {
    if (error.status === 404)
      return "This topic or quiz is no longer available. Choose another topic in Notebook.";
    if (error.status === 413)
      return "These materials are too long for a quiz. Split the files and rebuild the map.";
    if (operation === "generation" && error.status === 502)
      return "We couldn’t create a usable quiz. Try again when you’re ready.";
    if (operation === "generation" && error.status === 503)
      return "Quiz creation is unavailable right now. Try later, or open a saved quiz from Notebook.";
    if (error.status >= 500)
      return `We couldn’t ${operation === "generation" ? "create the quiz" : "check your answers"}. Refresh progress before trying again.`;
  }
  return errorMessage(error);
}

/** Course-owned practice survives screen navigation. Writes are locked by exact
 * target; deleted courses/maps and obsolete evidence cannot be resurrected. */
export function useCourseFix({
  courseId,
  onSessionExpired,
}: {
  courseId: number | null;
  onSessionExpired: () => void;
}) {
  const [entries, setEntries] = useState<Record<number, CourseState>>({});
  const current = useRef(entries);
  const alive = useRef(true);
  const selected = useRef(courseId);
  selected.current = courseId;
  const expired = useRef(onSessionExpired);
  expired.current = onSessionExpired;
  const lifetimes = useRef(new Map<number, number>());
  const evidence = useRef(new Map<number, number>());
  const actions = useRef(new Map<number, number>());
  const mapLifetimes = useRef(new Map<string, number>());
  const known = useRef(new Map<string, number>());
  // A lost reply remains unresolved even when its topic is no longer selected.
  const recoveries = useRef(
    new Map<
      string,
      {
        kind: "generation" | "attempt";
        error: string;
      }
    >(),
  );
  const contexts = useRef(new Map<number, AbortController>());
  const quizzes = useRef(new Map<number, AbortController>());
  const progressReads = useRef(new Map<number, AbortController>());
  const progressCauses = useRef(
    new Map<number, "dispute" | "uncertain-dispute">(),
  );
  const writes = useRef(
    new Map<
      string,
      {
        kind: "generation" | "attempt";
        controller: AbortController;
        token: symbol;
      }
    >(),
  );

  const update = useCallback(
    (id: number, change: (state: CourseState) => CourseState) => {
      if (!alive.current) return;
      current.current = {
        ...current.current,
        [id]: change(current.current[id] ?? emptyCourse()),
      };
      setEntries(current.current);
    },
    [],
  );
  const updateEntry = useCallback(
    (target: FixTarget, change: (entry: FixEntry) => FixEntry) => {
      update(target.courseId, (state) =>
        state.entry && targetKey(state.entry.target) === targetKey(target)
          ? { ...state, entry: change(state.entry) }
          : state,
      );
    },
    [update],
  );
  const expire = useCallback((error: unknown) => {
    if (!(error instanceof ApiError) || error.status !== 401) return false;
    for (const collection of [
      contexts.current,
      quizzes.current,
      progressReads.current,
    ]) {
      for (const controller of collection.values()) controller.abort();
      collection.clear();
    }
    for (const write of writes.current.values()) write.controller.abort();
    writes.current.clear();
    known.current.clear();
    recoveries.current.clear();
    for (const id of Object.keys(current.current))
      lifetimes.current.set(
        Number(id),
        (lifetimes.current.get(Number(id)) ?? 0) + 1,
      );
    current.current = {};
    setEntries({});
    expired.current();
    return true;
  }, []);
  const cancelReads = useCallback((id: number) => {
    for (const reads of [
      contexts.current,
      quizzes.current,
      progressReads.current,
    ]) {
      reads.get(id)?.abort();
      reads.delete(id);
    }
  }, []);

  const readContext = useCallback(
    async (target: FixTarget) => {
      const id = target.courseId;
      contexts.current.get(id)?.abort();
      const controller = new AbortController();
      contexts.current.set(id, controller);
      const revision = evidence.current.get(id) ?? 0;
      const lifetime = lifetimes.current.get(id) ?? 0;
      const valid = () =>
        alive.current &&
        !controller.signal.aborted &&
        contexts.current.get(id) === controller &&
        (evidence.current.get(id) ?? 0) === revision &&
        (lifetimes.current.get(id) ?? 0) === lifetime;
      updateEntry(target, (entry) => ({
        ...entry,
        map: null,
        contextLoading: true,
        contextError: "",
      }));
      try {
        const map = await api.getMap(target.mapId, controller.signal);
        if (!valid()) return;
        if (
          map.id !== target.mapId ||
          map.course_id !== id ||
          !map.nodes.some((node) => node.id === target.nodeId)
        )
          throw new ApiError(
            "This topic is no longer on this map. Choose another topic in Notebook.",
            404,
          );
        updateEntry(target, (entry) => ({
          ...entry,
          map,
          contextLoading: false,
          contextError: "",
        }));
      } catch (error) {
        if (!valid() || expire(error)) return;
        updateEntry(target, (entry) => ({
          ...entry,
          map: null,
          contextLoading: false,
          contextError: errorMessage(error),
          unavailable:
            entry.unavailable ||
            (error instanceof ApiError && error.status === 404),
        }));
      } finally {
        if (contexts.current.get(id) === controller)
          contexts.current.delete(id);
      }
    },
    [expire, updateEntry],
  );

  const readQuiz = useCallback(
    async (target: FixTarget, quizId: number) => {
      const id = target.courseId;
      quizzes.current.get(id)?.abort();
      const controller = new AbortController();
      quizzes.current.set(id, controller);
      const lifetime = lifetimes.current.get(id) ?? 0;
      const revision = evidence.current.get(id) ?? 0;
      const valid = () =>
        alive.current &&
        !controller.signal.aborted &&
        quizzes.current.get(id) === controller &&
        (lifetimes.current.get(id) ?? 0) === lifetime &&
        (evidence.current.get(id) ?? 0) === revision;
      updateEntry(target, (entry) => ({
        ...entry,
        loadingQuiz: true,
        error: entry.recoveryRequired ? entry.error : "",
      }));
      try {
        const quiz = await api.getQuiz(quizId, controller.signal);
        if (!valid()) return;
        if (
          quiz.id !== quizId ||
          quiz.map_id !== target.mapId ||
          quiz.node_id !== target.nodeId
        )
          throw new ApiError(
            "This quiz belongs to a different topic or map. Choose another topic in Notebook.",
            404,
          );
        known.current.set(targetKey(target), quiz.id);
        updateEntry(target, (entry) => ({
          ...entry,
          quiz: {
            ...quiz,
            questions: [...quiz.questions].sort(
              (a, b) => a.position - b.position,
            ),
          },
          quizId: quiz.id,
          loadingQuiz: false,
          error: entry.recoveryRequired ? entry.error : "",
        }));
      } catch (error) {
        if (!valid() || expire(error)) return;
        if (error instanceof ApiError && error.status === 404)
          known.current.delete(targetKey(target));
        updateEntry(target, (entry) => ({
          ...entry,
          loadingQuiz: false,
          error: entry.recoveryRequired
            ? entry.error
            : error instanceof ApiError && error.status === 404
              ? "This quiz is no longer available. Choose another topic in Notebook."
              : "Couldn’t open the quiz. Try again.",
          unavailable: error instanceof ApiError && error.status === 404,
        }));
      } finally {
        if (quizzes.current.get(id) === controller) quizzes.current.delete(id);
      }
    },
    [expire, updateEntry],
  );

  const refreshProgress = useCallback(
    async (requestedId?: number): Promise<boolean> => {
      const id = requestedId ?? selected.current;
      if (id === null) return false;
      progressReads.current.get(id)?.abort();
      const controller = new AbortController();
      progressReads.current.set(id, controller);
      const recoverySnapshot = [...recoveries.current].filter(
        ([key]) => JSON.parse(key)[0] === id,
      );
      const lifetime = lifetimes.current.get(id) ?? 0;
      const revision = evidence.current.get(id) ?? 0;
      const valid = () =>
        alive.current &&
        !controller.signal.aborted &&
        progressReads.current.get(id) === controller &&
        (lifetimes.current.get(id) ?? 0) === lifetime &&
        (evidence.current.get(id) ?? 0) === revision;
      update(id, (state) => ({
        ...state,
        progress: { ...state.progress, loading: true, stale: true, error: "" },
      }));
      try {
        const responses = await Promise.allSettled([
          api.getNotebook(id, controller.signal),
          api.getReview(id, controller.signal),
        ]);
        if (!valid()) return false;
        for (const result of responses)
          if (result.status === "rejected" && expire(result.reason))
            return false;
        const [notebook, review] = responses;
        if (notebook.status === "rejected") throw notebook.reason;
        if (review.status === "rejected") throw review.reason;
        if (notebook.value.course_id !== id || review.value.course_id !== id)
          throw new Error("Couldn’t load progress for this course. Try again.");
        for (const item of review.value.items)
          if (item.quiz_id)
            known.current.set(
              targetKey({
                courseId: id,
                mapId: item.map_id,
                nodeId: item.node_id,
              }),
              item.quiz_id,
            );
        update(id, (state) => {
          const target = state.entry?.target;
          const note =
            target && (target.origin === "notebook" || target.origin === "review")
              ? notebook.value.open.find(
                  (item) =>
                    item.map_id === target.mapId &&
                    item.node_id === target.nodeId,
                )
              : undefined;
          return {
            ...state,
            entry:
              state.entry && target &&
              (target.origin === "notebook" || target.origin === "review")
                ? {
                    ...state.entry,
                    target: note
                      ? {
                          ...target,
                          reason: note.reason,
                          citation: note.citation,
                          explanationId: note.explanation_id,
                          contextHistorical: false,
                        }
                      : { ...target, contextHistorical: true },
                  }
                : state.entry,
            progress: {
              notebook: notebook.value,
              review: review.value,
              loading: false,
              stale: false,
              error: "",
              revision: state.progress.revision + 1,
            },
          };
        });
        for (const [key, recovery] of recoverySnapshot) {
          if (recoveries.current.get(key) === recovery)
            recoveries.current.delete(key);
        }
        const entry = current.current[id]?.entry;
        if (entry) {
          const key = targetKey(entry.target);
          const resolvedRecovery =
            !!entry.recoveryRequired && !recoveries.current.has(key);
          if (resolvedRecovery)
            updateEntry(entry.target, (item) => ({
              ...item,
              recoveryRequired: null,
            }));
          const savedId = entry.quizId ?? known.current.get(key);
          // A review reply can discover a quiz after Compare has opened this
          // topic. Surface that saved quiz before offering another model call.
          if (
            !entry.quiz &&
            savedId &&
            !entry.loadingQuiz &&
            (!writes.current.has(key) || resolvedRecovery)
          ) {
            updateEntry(entry.target, (item) => ({ ...item, quizId: savedId }));
            await readQuiz(entry.target, savedId);
          }
        }
        return true;
      } catch (error) {
        if (!valid() || expire(error)) return false;
        update(id, (state) => ({
          ...state,
          progress: {
            ...state.progress,
            loading: false,
            stale: true,
            error:
              progressCauses.current.get(id) === "dispute"
                ? "Dispute saved. Progress couldn’t be updated. Try refreshing again."
                : progressCauses.current.get(id) === "uncertain-dispute"
                  ? "Dispute status is uncertain. Progress couldn’t be updated. Try refreshing again."
                  : state.entry?.feedback
                    ? "Attempt saved. Progress couldn’t be updated. Try refreshing again."
                    : "Progress couldn’t be updated. Try refreshing again.",
          },
        }));
        return false;
      } finally {
        if (progressReads.current.get(id) === controller)
          progressReads.current.delete(id);
      }
    },
    [expire, readQuiz, update, updateEntry],
  );

  const start = useCallback(
    (target: FixTarget) => {
      if (!alive.current || selected.current !== target.courseId) return;
      const id = target.courseId;
      actions.current.set(id, (actions.current.get(id) ?? 0) + 1);
      const previous = current.current[id]?.entry;
      if (
        previous &&
        targetKey(previous.target) === targetKey(target) &&
        (!target.quizId ||
          !previous.quizId ||
          target.quizId === previous.quizId) &&
        !previous.unavailable
      ) {
        const quizId =
          previous.quizId ??
          target.quizId ??
          known.current.get(targetKey(target)) ??
          null;
        update(id, (state) => ({
          ...state,
          reviewSession:
            target.origin === "review" ? state.reviewSession : emptyReview(),
          entry: state.entry && {
            ...state.entry,
            target: {
              ...target,
              flagId: target.flagId,
              disputed: target.disputed ?? false,
              contextHistorical: target.contextHistorical ?? false,
            },
            quizId,
          },
        }));
        if (!previous.map && !previous.contextLoading) void readContext(target);
        if (!previous.quiz && quizId && !previous.loadingQuiz)
          void readQuiz(target, quizId);
        return;
      }
      contexts.current.get(id)?.abort();
      quizzes.current.get(id)?.abort();
      const quizId =
        target.quizId ?? known.current.get(targetKey(target)) ?? null;
      const pending = writes.current.get(targetKey(target));
      const recovery = recoveries.current.get(targetKey(target));
      update(id, (state) => ({
        ...state,
        reviewSession:
          target.origin === "review" ? state.reviewSession : emptyReview(),
        entry: {
          target,
          map: null,
          contextLoading: false,
          contextError: "",
          quiz: null,
          quizId,
          loadingQuiz: false,
          generating: pending?.kind === "generation",
          submitting: pending?.kind === "attempt",
          answers: {},
          feedback: null,
          error: recovery?.error ?? "",
          unavailable: false,
          recoveryRequired: recovery?.kind ?? null,
          evidenceRevision: evidence.current.get(id) ?? 0,
          sourcesInvalidated: false,
        },
      }));
      void readContext(target);
      if (quizId) void readQuiz(target, quizId);
    },
    [readContext, readQuiz, update, updateEntry],
  );

  const chooseReview = useCallback(
    (id: number) => {
      const state = current.current[id];
      if (
        !state ||
        state.progress.stale ||
        state.progress.loading ||
        !state.progress.review
      )
        return;
      const item = state.progress.review.items.find(
        (item) =>
          !state.reviewSession.visited.includes(
            topicKey(item.map_id, item.node_id),
          ),
      );
      if (!item) {
        update(id, (previous) => ({
          ...previous,
          reviewSession: { ...previous.reviewSession, finished: true },
        }));
        return;
      }
      update(id, (previous) => ({
        ...previous,
        reviewSession: {
          active: true,
          finished: false,
          visited: [
            ...previous.reviewSession.visited,
            topicKey(item.map_id, item.node_id),
          ],
        },
      }));
      const note = state.progress.notebook?.open.find(
        (note) => note.map_id === item.map_id && note.node_id === item.node_id,
      );
      start({
        courseId: id,
        mapId: item.map_id,
        nodeId: item.node_id,
        label: item.label,
        quizId: item.quiz_id,
        origin: "review",
        explanationId: note?.explanation_id,
        reason: note?.reason,
        citation: note?.citation,
      });
    },
    [start, update],
  );
  const startReview = useCallback(async () => {
    const id = selected.current;
    if (id === null || current.current[id]?.progress.loading) return;
    const action = (actions.current.get(id) ?? 0) + 1;
    actions.current.set(id, action);
    update(id, (state) => ({
      ...state,
      entry: null,
      reviewSession: { active: true, visited: [], finished: false },
    }));
    if (
      (await refreshProgress(id)) &&
      selected.current === id &&
      actions.current.get(id) === action
    )
      chooseReview(id);
  }, [chooseReview, refreshProgress, update]);
  const nextTopic = useCallback(async () => {
    const id = selected.current;
    if (id === null) return;
    const state = current.current[id];
    if (
      !state?.reviewSession.active ||
      state.progress.stale ||
      state.progress.loading ||
      state.entry?.generating ||
      state.entry?.submitting
    )
      return;
    const action = actions.current.get(id) ?? 0;
    if (
      (await refreshProgress(id)) &&
      selected.current === id &&
      actions.current.get(id) === action
    )
      chooseReview(id);
  }, [chooseReview, refreshProgress]);

  const write = useCallback(
    async (kind: "generation" | "attempt"): Promise<boolean> => {
      const id = selected.current;
      if (id === null) return false;
      const entry = current.current[id]?.entry;
      if (
        !entry ||
        entry.unavailable ||
        entry.recoveryRequired ||
        entry.loadingQuiz
      )
        return false;
      const target = entry.target;
      const key = targetKey(target);
      if (recoveries.current.has(key)) return false;
      if (kind === "generation" && !entry.quizId && !writes.current.has(key)) {
        const savedId = known.current.get(key);
        if (savedId) {
          updateEntry(target, (item) => ({ ...item, quizId: savedId }));
          await readQuiz(target, savedId);
          return false;
        }
      }
      if (
        writes.current.has(key) ||
        (kind === "generation" &&
          (entry.quiz || entry.quizId || entry.contextLoading || !entry.map)) ||
        (kind === "attempt" && (!entry.quiz || entry.feedback))
      )
        return false;
      const quiz = entry.quiz;
      const answers =
        quiz?.questions.map((question) => entry.answers[question.position]) ??
        [];
      if (
        kind === "attempt" &&
        (!quiz?.questions.length ||
          quiz.questions.some(
            (question, i) =>
              !Number.isInteger(answers[i]) ||
              answers[i] < 0 ||
              answers[i] >= question.choices.length,
          ))
      )
        return false;
      const controller = new AbortController();
      const token = Symbol(kind);
      writes.current.set(key, { kind, controller, token });
      const lifetime = lifetimes.current.get(id) ?? 0;
      const revision = evidence.current.get(id) ?? 0;
      const mapKey = JSON.stringify([id, target.mapId]);
      const mapLifetime = mapLifetimes.current.get(mapKey) ?? 0;
      const valid = () =>
        alive.current &&
        writes.current.get(key)?.token === token &&
        (lifetimes.current.get(id) ?? 0) === lifetime &&
        (mapLifetimes.current.get(mapKey) ?? 0) === mapLifetime;
      updateEntry(target, (item) => ({
        ...item,
        generating: kind === "generation",
        submitting: kind === "attempt",
        error: "",
      }));
      try {
        if (kind === "generation") {
          const generated = await api.createQuiz(
            target.mapId,
            target.nodeId,
            controller.signal,
            // Exam criteria are not Compare flags. Preserve misconception
            // targeting only for an actual comparison-origin finding.
            target.origin === "exam" ? undefined : target.flagId,
          );
          if (!valid()) return false;
          if (
            generated.map_id !== target.mapId ||
            generated.node_id !== target.nodeId
          )
            throw new ApiError(
              "We couldn’t open this quiz. Refresh progress before trying again.",
              200,
            );
          known.current.set(key, generated.id);
          updateEntry(target, (item) =>
            item.quizId !== null && item.quizId !== generated.id
              ? item
              : {
                  ...item,
                  quiz: {
                    ...generated,
                    questions: [...generated.questions].sort(
                      (a, b) => a.position - b.position,
                    ),
                  },
                  quizId: generated.id,
                  answers: {},
                  feedback: null,
                  recoveryRequired: null,
                  error: "",
                },
          );
        } else {
          // What was already Fixed before grading, to name what this quiz fixed.
          const before = current.current[id]?.progress;
          const fixedBefore =
            before?.notebook && !before.stale
              ? new Set(
                  before.notebook.fixed.map((item) =>
                    JSON.stringify([item.map_id, item.node_id]),
                  ),
                )
              : null;
          const feedback = await api.submitQuizAttempt(
            quiz!.id,
            answers,
            controller.signal,
          );
          if (!valid()) return false;
          const staleSources = (evidence.current.get(id) ?? 0) !== revision;
          const safeFeedback = staleSources
            ? {
                ...feedback,
                results: feedback.results.map((result) => ({
                  ...result,
                  source: { passage_id: null, location: null, quote: "" },
                })),
              }
            : feedback;
          // Returning to this target while its write is pending adopts the
          // same locked quiz. An explicitly selected different saved quiz is
          // a different session and must not receive these answers or feedback.
          updateEntry(target, (item) =>
            item.quizId !== quiz!.id
              ? item
              : {
                  ...item,
                  quiz,
                  quizId: quiz!.id,
                  answers: entry.answers,
                  feedback: safeFeedback,
                  sourcesInvalidated: staleSources,
                  recoveryRequired: null,
                  error: "",
                },
          );
          progressCauses.current.delete(id);
          const refreshed = await refreshProgress(id);
          const after = current.current[id]?.progress.notebook;
          if (refreshed && fixedBefore && after)
            updateEntry(target, (item) =>
              item.feedback?.id !== feedback.id
                ? item
                : {
                    ...item,
                    fixedByAttempt: {
                      attemptId: feedback.id,
                      items: after.fixed.filter(
                        (fixed) =>
                          fixed.map_id === target.mapId &&
                          !fixedBefore.has(
                            JSON.stringify([fixed.map_id, fixed.node_id]),
                          ),
                      ),
                    },
                  },
            );
        }
        return true;
      } catch (error) {
        if (!valid() || expire(error)) return false;
        const uncertain =
          unknownWrite(error) ||
          (kind === "attempt" &&
            error instanceof ApiError &&
            error.status >= 500);
        if (uncertain)
          recoveries.current.set(key, { kind, error: quizError(error, kind) });
        updateEntry(target, (item) =>
          (kind === "attempt" ? item.quizId !== quiz!.id : item.quizId !== null)
            ? item
            : {
                ...item,
                error: quizError(error, kind),
                recoveryRequired: uncertain ? kind : null,
                unavailable: error instanceof ApiError && error.status === 404,
              },
        );
        if (uncertain) await refreshProgress(id);
        return false;
      } finally {
        if (valid()) {
          writes.current.delete(key);
          updateEntry(target, (item) => ({
            ...item,
            generating: false,
            submitting: false,
          }));
        }
      }
    },
    [expire, readQuiz, refreshProgress, updateEntry],
  );
  const generate = useCallback(async () => {
    await write("generation");
  }, [write]);
  const submit = useCallback(() => write("attempt"), [write]);
  const setAnswer = useCallback(
    (position: number, choice: number) => {
      const entry =
        selected.current === null
          ? null
          : current.current[selected.current]?.entry;
      if (!entry || entry.submitting || entry.feedback) return;
      updateEntry(entry.target, (item) => ({
        ...item,
        answers: { ...item.answers, [position]: choice },
      }));
    },
    [updateEntry],
  );
  const retake = useCallback(() => {
    const entry =
      selected.current === null
        ? null
        : current.current[selected.current]?.entry;
    if (
      !entry ||
      !entry.quiz ||
      entry.submitting ||
      entry.generating ||
      entry.recoveryRequired
    )
      return;
    updateEntry(entry.target, (item) => ({
      ...item,
      answers: {},
      feedback: null,
      error: "",
    }));
  }, [updateEntry]);
  const loadQuiz = useCallback(async () => {
    const entry =
      selected.current === null
        ? null
        : current.current[selected.current]?.entry;
    if (entry?.quizId && !entry.submitting && !entry.generating)
      await readQuiz(entry.target, entry.quizId);
  }, [readQuiz]);
  const retryContext = useCallback(async () => {
    const entry =
      selected.current === null
        ? null
        : current.current[selected.current]?.entry;
    if (entry) await readContext(entry.target);
  }, [readContext]);

  const invalidateCourse = useCallback(
    (
      id: number,
      destructive = false,
      cause?: "dispute" | "uncertain-dispute",
    ) => {
      if (cause) progressCauses.current.set(id, cause);
      else progressCauses.current.delete(id);
      if (destructive) cancelReads(id);
      else {
        progressReads.current.get(id)?.abort();
        progressReads.current.delete(id);
      }
      actions.current.set(id, (actions.current.get(id) ?? 0) + 1);
      if (destructive)
        evidence.current.set(id, (evidence.current.get(id) ?? 0) + 1);
      update(id, (state) => ({
        ...state,
        progress: {
          ...state.progress,
          notebook: null,
          review: null,
          loading: false,
          stale: true,
          error: "",
          revision: state.progress.revision + 1,
        },
        entry: state.entry && {
          ...state.entry,
          ...(destructive
            ? {
                contextLoading: false,
                loadingQuiz: false,
                map: null,
                target: {
                  ...state.entry.target,
                  citation: null,
                  // Exam feedback can quote the now-deleted source. Keep the
                  // return identity, but discard its source-derived prose.
                  ...(state.entry.target.origin === "exam" && { reason: undefined }),
                },
                sourcesInvalidated: true,
                evidenceRevision: evidence.current.get(id) ?? 0,
                feedback: state.entry.feedback && {
                  ...state.entry.feedback,
                  results: state.entry.feedback.results.map((result) => ({
                    ...result,
                    source: { passage_id: null, location: null, quote: "" },
                  })),
                },
              }
            : {}),
        },
      }));
      if (selected.current === id) {
        void refreshProgress(id);
        const entry = current.current[id]?.entry;
        if (entry && destructive) void readContext(entry.target);
      }
    },
    [cancelReads, readContext, refreshProgress, update],
  );
  const clearCourse = useCallback(
    (id: number) => {
      progressCauses.current.delete(id);
      cancelReads(id);
      lifetimes.current.set(id, (lifetimes.current.get(id) ?? 0) + 1);
      actions.current.set(id, (actions.current.get(id) ?? 0) + 1);
      for (const [key, write] of writes.current)
        if (JSON.parse(key)[0] === id) {
          write.controller.abort();
          writes.current.delete(key);
        }
      for (const key of known.current.keys())
        if (JSON.parse(key)[0] === id) known.current.delete(key);
      for (const key of recoveries.current.keys())
        if (JSON.parse(key)[0] === id) recoveries.current.delete(key);
      const next = { ...current.current };
      delete next[id];
      current.current = next;
      if (alive.current) setEntries(next);
    },
    [cancelReads],
  );
  const clearMap = useCallback(
    (id: number, mapId: number) => {
      const mapKey = JSON.stringify([id, mapId]);
      mapLifetimes.current.set(
        mapKey,
        (mapLifetimes.current.get(mapKey) ?? 0) + 1,
      );
      for (const [key, write] of writes.current)
        if (JSON.parse(key)[0] === id && JSON.parse(key)[1] === mapId) {
          write.controller.abort();
          writes.current.delete(key);
        }
      for (const key of known.current.keys())
        if (JSON.parse(key)[0] === id && JSON.parse(key)[1] === mapId)
          known.current.delete(key);
      for (const key of recoveries.current.keys())
        if (JSON.parse(key)[0] === id && JSON.parse(key)[1] === mapId)
          recoveries.current.delete(key);
      if (current.current[id]?.entry?.target.mapId === mapId) cancelReads(id);
      update(id, (state) => ({
        ...state,
        entry: state.entry?.target.mapId === mapId ? null : state.entry,
        reviewSession: emptyReview(),
      }));
      invalidateCourse(id);
    },
    [cancelReads, invalidateCourse, update],
  );

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      for (const collection of [
        contexts.current,
        quizzes.current,
        progressReads.current,
      ]) {
        for (const controller of collection.values()) controller.abort();
        collection.clear();
      }
      for (const write of writes.current.values()) write.controller.abort();
      writes.current.clear();
    };
  }, []);
  useEffect(() => {
    if (courseId === null) return;
    const state = current.current[courseId];
    if (state?.progress.stale) void refreshProgress(courseId);
    if (state?.entry) {
      if (!state.entry.map && !state.entry.unavailable)
        void readContext(state.entry.target);
      if (!state.entry.quiz && state.entry.quizId && !state.entry.unavailable)
        void readQuiz(state.entry.target, state.entry.quizId);
    }
    return () => {
      cancelReads(courseId);
      const previous = current.current[courseId];
      if (previous)
        update(courseId, (state) => ({
          ...state,
          progress: { ...state.progress, loading: false },
          entry: state.entry && {
            ...state.entry,
            contextLoading: false,
            loadingQuiz: false,
          },
        }));
    };
  }, [cancelReads, courseId, readContext, readQuiz, refreshProgress, update]);

  return {
    ...(courseId === null
      ? emptyCourse()
      : (entries[courseId] ?? emptyCourse())),
    start,
    startReview,
    nextTopic,
    generate,
    loadQuiz,
    setAnswer,
    submit,
    retake,
    refreshProgress,
    retryContext,
    invalidateCourse,
    syncDisputes: (result: Explanation) => {
      const entry = current.current[result.course_id]?.entry;
      if (
        !entry ||
        entry.target.explanationId !== result.id ||
        !entry.target.flagId
      )
        return;
      const flag = result.flags.find((item) => item.id === entry.target.flagId);
      if (flag?.disputed && !entry.target.disputed)
        updateEntry(entry.target, (item) => ({
          ...item,
          target: { ...item.target, disputed: true, contextHistorical: true },
        }));
    },
    clearMap,
    clearCourse,
  };
}
export type CourseFix = ReturnType<typeof useCourseFix>;
