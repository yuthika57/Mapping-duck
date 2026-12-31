// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  api,
  ApiError,
  type ConceptMap,
  type Explanation,
  type Notebook,
  type Quiz,
  type QuizAttempt,
  type Review,
} from "./api";
import { useCourseFix, type FixTarget } from "./useCourseFix";

const target: FixTarget = {
  courseId: 1,
  mapId: 5,
  nodeId: "n1",
  label: "Cache",
  explanationId: 91,
  origin: "compare",
  citation: { passage_id: "p1", location: "notes.txt", quote: "Old citation" },
};
const map: ConceptMap = {
  id: 5,
  course_id: 1,
  created_at: "now",
  node_count: 2,
  edge_count: 0,
  stale: false,
  removed_count: 0,
  nodes: ["n1", "n2"].map((id) => ({
    id,
    label: id,
    summary: "Concept",
    confidence: 1,
    check_this: false,
    citations: [
      { passage_id: "p1", location: "notes.txt", quote: "Old source" },
    ],
  })),
  edges: [],
};
const quiz: Quiz = {
  id: 21,
  map_id: 5,
  node_id: "n1",
  created_at: "now",
  removed_count: 1,
  questions: [
    {
      position: 1,
      node_id: "n2",
      question: "Neighbor?",
      choices: ["a", "b", "c"],
    },
    { position: 0, node_id: "n1", question: "Focus?", choices: ["a", "b"] },
  ],
};
const feedback: QuizAttempt = {
  id: 42,
  score: 1,
  total: 2,
  passed: false,
  results: [
    {
      position: 0,
      chosen: 0,
      answer_index: 1,
      correct: false,
      explanation: "Focus remains open",
      source: {
        passage_id: "p1",
        location: "notes.txt",
        quote: "Old grading source",
      },
    },
    {
      position: 1,
      chosen: 2,
      answer_index: 2,
      correct: true,
      explanation: "Neighbor fixed",
      source: {
        passage_id: "p1",
        location: "notes.txt",
        quote: "Old grading source",
      },
    },
  ],
};
const notebook: Notebook = {
  course_id: 1,
  open_count: 1,
  fixed_count: 1,
  concept_count: 2,
  correct_count: 1,
  open: [
    {
      map_id: 5,
      node_id: "n1",
      label: "Cache",
      color: "red",
      reason: "Flag reason",
      citation: null,
      student_quote: null,
      explanation_id: 91,
      opened_at: "now",
      times_red: 1,
      times_gray: 0,
      quiz_misses: 1,
    },
  ],
  fixed: [{ map_id: 5, node_id: "n2", label: "Neighbor", fixed_at: "now" }],
};
const review: Review = {
  course_id: 1,
  open_count: 1,
  skipped_count: 0,
  items: [
    {
      map_id: 5,
      node_id: "n1",
      label: "Cache",
      color: "red",
      quiz_id: 21,
      times_red: 1,
      times_gray: 0,
      quiz_misses: 1,
    },
  ],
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
function setup() {
  const expired = vi.fn();
  return {
    ...renderHook(
      ({ courseId }) => useCourseFix({ courseId, onSessionExpired: expired }),
      { initialProps: { courseId: 1 } },
    ),
    expired,
  };
}
beforeEach(() => {
  vi.spyOn(api, "getMap").mockImplementation(async (id) => ({ ...map, id }));
  vi.spyOn(api, "createQuiz").mockResolvedValue(quiz);
  vi.spyOn(api, "getQuiz").mockResolvedValue(quiz);
  vi.spyOn(api, "submitQuizAttempt").mockResolvedValue(feedback);
  vi.spyOn(api, "getNotebook").mockImplementation(async (id) => ({
    ...notebook,
    course_id: id,
  }));
  vi.spyOn(api, "getReview").mockImplementation(async (id) => ({
    ...review,
    course_id: id,
  }));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function ready(hook: ReturnType<typeof setup>, saved = false) {
  act(() =>
    hook.result.current.start({ ...target, quizId: saved ? 21 : undefined }),
  );
  await waitFor(() =>
    expect(hook.result.current.entry?.contextLoading).toBe(false),
  );
  if (saved)
    await waitFor(() => expect(hook.result.current.entry?.quiz?.id).toBe(21));
}
function answer(hook: ReturnType<typeof setup>) {
  act(() => {
    hook.result.current.setAnswer(0, 0);
    hook.result.current.setAnswer(1, 2);
  });
}

describe("Fix target and saved quiz lifecycle", () => {
  it("keeps exam provenance through same-node reuse and Notebook refresh", async () => {
    const hook = setup();
    await ready(hook, true);
    act(() => hook.result.current.start({ ...target, flagId: 11, quizId: 21 }));
    act(() => hook.result.current.start({
      courseId: 1, mapId: 5, nodeId: "n1", label: "Cache", origin: "exam",
      examId: 8, attemptId: 9, reason: "This exam asked about repeated requests.",
    }));
    await act(() => hook.result.current.refreshProgress());
    expect(hook.result.current.entry?.target).toMatchObject({
      origin: "exam", examId: 8, attemptId: 9,
      reason: "This exam asked about repeated requests.",
    });
    expect(hook.result.current.entry?.target.flagId).toBeUndefined();
    expect(hook.result.current.entry?.target.explanationId).toBeUndefined();
    expect(hook.result.current.entry?.target.citation).toBeUndefined();
    expect(hook.result.current.entry?.quizId).toBe(21);
    expect(api.createQuiz).not.toHaveBeenCalled();
  });
  it("does not send a Compare flag for exam-origin generation", async () => {
    const hook = setup();
    act(() => hook.result.current.start({
      ...target, flagId: 11, origin: "exam", examId: 8, attemptId: 9,
    }));
    await waitFor(() => expect(hook.result.current.entry?.contextLoading).toBe(false));
    await act(() => hook.result.current.generate());
    expect(api.createQuiz).toHaveBeenCalledWith(5, "n1", expect.any(AbortSignal), undefined);
  });
  it("drops exam source feedback on deletion and late context reads cannot restore it", async () => {
    const hook = setup();
    const oldContext = deferred<ConceptMap>();
    vi.mocked(api.getMap).mockReturnValueOnce(oldContext.promise);
    act(() => hook.result.current.start({
      courseId: 1, mapId: 5, nodeId: "n1", label: "Cache", origin: "exam",
      examId: 8, attemptId: 9, reason: "DELETED EXAM SOURCE EXCERPT",
      citation: target.citation,
    }));
    vi.mocked(api.getMap).mockResolvedValue({ ...map, nodes: map.nodes.map(n => ({ ...n, citations: [] })) });
    act(() => hook.result.current.invalidateCourse(1, true));
    expect(hook.result.current.entry?.target.reason).toBeUndefined();
    await act(async () => oldContext.resolve(map));
    await waitFor(() => expect(hook.result.current.entry?.contextLoading).toBe(false));
    expect(hook.result.current.entry?.target).toMatchObject({ examId: 8, attemptId: 9, citation: null });
    expect(hook.result.current.entry?.target.reason).toBeUndefined();
  });
  it("refreshes disputed progress without losing a saved quiz or awarding a fix", async () => {
    const hook = setup();
    await ready(hook, true);
    act(() => hook.result.current.start({ ...target, flagId: 11, quizId: 21 }));
    answer(hook);
    const result = {
      id: target.explanationId, course_id: 1,
      flags: [{ id: 11, disputed: true }],
    } as Explanation;
    vi.mocked(api.getNotebook).mockResolvedValue({ course_id: 1, open_count: 0, fixed_count: 0, concept_count: 2, correct_count: 0, open: [], fixed: [] });
    vi.mocked(api.getReview).mockRejectedValueOnce(new ApiError("Unavailable", 503));
    act(() => {
      hook.result.current.syncDisputes(result);
      hook.result.current.invalidateCourse(1, false, "dispute");
    });
    await waitFor(() => expect(hook.result.current.progress.error).toContain("Dispute saved"));
    expect(hook.result.current.progress.stale).toBe(true);
    expect(hook.result.current.entry).toMatchObject({ quizId: 21, answers: { 0: 0, 1: 2 }, target: { disputed: true } });
    vi.mocked(api.getReview).mockResolvedValue({ course_id: 1, open_count: 0, skipped_count: 0, items: [] });
    await act(() => hook.result.current.refreshProgress());
    expect(hook.result.current.progress.notebook?.fixed_count).toBe(0);
    expect(hook.result.current.progress.stale).toBe(false);
    expect(hook.result.current.entry?.answers).toEqual({ 0: 0, 1: 2 });
    expect(api.createQuiz).not.toHaveBeenCalled();
    expect(api.submitQuizAttempt).not.toHaveBeenCalled();
  });

  it("refreshes Notebook-origin context only on its exact map and keeps unmatched context historical", async () => {
    const hook = setup();
    await ready(hook, true);
    act(() => hook.result.current.start({ ...target, quizId: 21, origin: "notebook", reason: "Earlier reason" }));
    vi.mocked(api.getNotebook).mockResolvedValue({ ...notebook, open: [{ ...notebook.open[0], explanation_id: 89, reason: "Surviving earlier flag" }] });
    await act(() => hook.result.current.refreshProgress());
    expect(hook.result.current.entry?.target).toMatchObject({ reason: "Surviving earlier flag", explanationId: 89, contextHistorical: false });
    vi.mocked(api.getNotebook).mockResolvedValue({ ...notebook, open: [{ ...notebook.open[0], map_id: 6, reason: "New map reason" }] });
    await act(() => hook.result.current.refreshProgress());
    expect(hook.result.current.entry?.target).toMatchObject({ mapId: 5, reason: "Surviving earlier flag", contextHistorical: true });
  });
  it("never generates when mounted or selected and loads the exact target map", async () => {
    const hook = setup();
    expect(hook.result.current.entry).toBeNull();
    await ready(hook);
    expect(api.getMap).toHaveBeenCalledWith(5, expect.any(AbortSignal));
    expect(api.createQuiz).not.toHaveBeenCalled();
    expect(hook.result.current.entry?.target.explanationId).toBe(91);
  });
  it("sends the Compare finding that opened Fix so the quiz targets that mistake", async () => {
    const hook = setup();
    act(() => hook.result.current.start({ ...target, flagId: 11 }));
    await waitFor(() =>
      expect(hook.result.current.entry?.contextLoading).toBe(false),
    );
    await act(() => hook.result.current.generate());
    expect(api.createQuiz).toHaveBeenCalledWith(
      5,
      "n1",
      expect.any(AbortSignal),
      11,
    );
  });
  it("reuses known IDs and keeps courses/maps with equal node keys separate", async () => {
    const hook = setup();
    await ready(hook);
    await act(() => hook.result.current.generate());
    answer(hook);
    hook.rerender({ courseId: 2 });
    expect(hook.result.current.entry).toBeNull();
    hook.rerender({ courseId: 1 });
    expect(hook.result.current.entry?.answers).toEqual({ 0: 0, 1: 2 });
    act(() => hook.result.current.start({ ...target, mapId: 6 }));
    await waitFor(() => expect(hook.result.current.entry?.map?.id).toBe(6));
    expect(hook.result.current.entry?.quizId).toBeNull();
    act(() => hook.result.current.start(target));
    await waitFor(() => expect(hook.result.current.entry?.quiz?.id).toBe(21));
    expect(hook.result.current.entry?.answers).toEqual({});
    expect(api.createQuiz).toHaveBeenCalledTimes(1);
    expect(api.getQuiz).toHaveBeenCalledWith(21, expect.any(AbortSignal));
  });
  it("loads an explicitly supplied different quiz for the same topic and clears old answers", async () => {
    const hook = setup();
    await ready(hook, true);
    answer(hook);
    await act(() => hook.result.current.submit());
    vi.mocked(api.getQuiz).mockResolvedValueOnce({ ...quiz, id: 22 });
    act(() =>
      hook.result.current.start({ ...target, quizId: 22, origin: "notebook" }),
    );
    await waitFor(() => expect(hook.result.current.entry?.quiz?.id).toBe(22));
    expect(hook.result.current.entry?.answers).toEqual({});
    expect(hook.result.current.entry?.feedback).toBeNull();
    expect(api.createQuiz).not.toHaveBeenCalled();
  });
  it("validates saved quiz identity and never replaces a missing quiz with generation", async () => {
    vi.mocked(api.getQuiz).mockResolvedValue({ ...quiz, map_id: 6 });
    const hook = setup();
    act(() => hook.result.current.start({ ...target, quizId: 21 }));
    await waitFor(() =>
      expect(hook.result.current.entry?.unavailable).toBe(true),
    );
    expect(hook.result.current.entry?.quiz).toBeNull();
    await act(() => hook.result.current.generate());
    expect(api.createQuiz).not.toHaveBeenCalled();
  });
  it("retakes a saved quiz with no model call, clearing answers and feedback", async () => {
    vi.mocked(api.createQuiz).mockRejectedValue(
      new ApiError("Model unavailable", 503),
    );
    const hook = setup();
    await ready(hook, true);
    answer(hook);
    await act(() => hook.result.current.submit());
    expect(hook.result.current.entry?.feedback?.passed).toBe(false);
    act(() => hook.result.current.retake());
    expect(hook.result.current.entry?.feedback).toBeNull();
    expect(hook.result.current.entry?.answers).toEqual({});
    expect(hook.result.current.entry?.quizId).toBe(21);
    expect(api.createQuiz).not.toHaveBeenCalled();
  });
  it("rejects incomplete answers, sorts question positions, and saves only one concurrent attempt", async () => {
    const pending = deferred<QuizAttempt>();
    vi.mocked(api.submitQuizAttempt).mockReturnValue(pending.promise);
    const hook = setup();
    await ready(hook, true);
    await act(async () =>
      expect(await hook.result.current.submit()).toBe(false),
    );
    expect(api.submitQuizAttempt).not.toHaveBeenCalled();
    answer(hook);
    let saving!: Promise<boolean>;
    act(() => {
      saving = hook.result.current.submit();
    });
    await act(async () =>
      expect(await hook.result.current.submit()).toBe(false),
    );
    expect(api.submitQuizAttempt).toHaveBeenCalledTimes(1);
    expect(api.submitQuizAttempt).toHaveBeenCalledWith(
      21,
      [0, 2],
      expect.any(AbortSignal),
    );
    await act(async () => {
      pending.resolve(feedback);
      await saving;
    });
    expect(hook.result.current.progress.notebook?.fixed_count).toBe(1);
    expect(hook.result.current.progress.review?.items[0].quiz_id).toBe(21);
  });
  it("names only the concepts this attempt newly fixed, including neighbors", async () => {
    let fixed = [
      { map_id: 5, node_id: "n0", label: "Already fixed", fixed_at: "before" },
      { map_id: 6, node_id: "n9", label: "Other map", fixed_at: "before" },
    ];
    vi.mocked(api.getNotebook).mockImplementation(async (id) => ({
      ...notebook,
      course_id: id,
      fixed,
      fixed_count: fixed.length,
    }));
    const hook = setup();
    await ready(hook, true);
    await act(() => hook.result.current.refreshProgress());
    expect(hook.result.current.progress.notebook?.fixed).toHaveLength(2);
    answer(hook);
    vi.mocked(api.submitQuizAttempt).mockImplementation(async () => {
      fixed = [
        ...fixed,
        { map_id: 5, node_id: "n1", label: "Cache", fixed_at: "now" },
        { map_id: 5, node_id: "n2", label: "Neighbor", fixed_at: "now" },
        { map_id: 6, node_id: "n8", label: "Elsewhere", fixed_at: "now" },
      ];
      return { ...feedback, passed: true, score: 2 };
    });
    await act(() => hook.result.current.submit());
    expect(hook.result.current.entry?.fixedByAttempt).toEqual({
      attemptId: 42,
      items: [
        { map_id: 5, node_id: "n1", label: "Cache", fixed_at: "now" },
        { map_id: 5, node_id: "n2", label: "Neighbor", fixed_at: "now" },
      ],
    });
  });
  it("keeps choices on a 422 and reloads the saved quiz without grading or clearing them", async () => {
    vi.mocked(api.submitQuizAttempt).mockRejectedValue(
      new ApiError("Choose valid answers", 422),
    );
    const hook = setup();
    await ready(hook, true);
    answer(hook);
    await act(() => hook.result.current.submit());
    expect(hook.result.current.entry?.answers).toEqual({ 0: 0, 1: 2 });
    expect(hook.result.current.entry?.feedback).toBeNull();
    await act(() => hook.result.current.loadQuiz());
    expect(hook.result.current.entry?.answers).toEqual({ 0: 0, 1: 2 });
    expect(api.submitQuizAttempt).toHaveBeenCalledTimes(1);
  });
});

describe("progress and sequential review", () => {
  it("refreshes both read models after a failed overall quiz that fixes a neighbor", async () => {
    const hook = setup();
    await ready(hook, true);
    answer(hook);
    await act(() => hook.result.current.submit());
    expect(api.getNotebook).toHaveBeenCalledTimes(1);
    expect(api.getReview).toHaveBeenCalledTimes(1);
    expect(hook.result.current.entry?.feedback).toEqual(feedback);
    expect(hook.result.current.progress.stale).toBe(false);
    expect(hook.result.current.progress.notebook?.open[0].node_id).toBe("n1");
    expect(hook.result.current.progress.notebook?.fixed[0].node_id).toBe("n2");
  });
  it("retains saved feedback after either refresh fails and retries only GETs", async () => {
    vi.mocked(api.getReview).mockRejectedValueOnce(new ApiError("Offline", 0));
    const hook = setup();
    await ready(hook, true);
    answer(hook);
    await act(() => hook.result.current.submit());
    expect(hook.result.current.entry?.feedback).toEqual(feedback);
    expect(hook.result.current.progress.stale).toBe(true);
    expect(hook.result.current.progress.error).toContain(
      "Progress couldn’t be updated",
    );
    await act(() => hook.result.current.nextTopic());
    expect(api.getReview).toHaveBeenCalledTimes(1);
    await act(() => hook.result.current.refreshProgress());
    expect(hook.result.current.progress.stale).toBe(false);
    expect(api.submitQuizAttempt).toHaveBeenCalledTimes(1);
    expect(api.getNotebook).toHaveBeenCalledTimes(2);
    expect(api.getReview).toHaveBeenCalledTimes(2);
  });
  it("uses fresh server ordering, skips visited failures, and finishes only the returned queue", async () => {
    const second = {
      ...review.items[0],
      node_id: "n2",
      label: "Neighbor",
      quiz_id: null,
    };
    vi.mocked(api.getReview).mockResolvedValue({
      ...review,
      open_count: 17,
      skipped_count: 2,
      items: [review.items[0], second],
    });
    const hook = setup();
    await act(() => hook.result.current.startReview());
    await waitFor(() => expect(hook.result.current.entry?.quiz?.id).toBe(21));
    expect(hook.result.current.entry?.target.nodeId).toBe("n1");
    answer(hook);
    await act(() => hook.result.current.submit());
    expect(hook.result.current.entry?.target.nodeId).toBe("n1");
    await act(() => hook.result.current.nextTopic());
    expect(hook.result.current.entry?.target.nodeId).toBe("n2");
    expect(hook.result.current.entry?.quizId).toBeNull();
    await act(() => hook.result.current.nextTopic());
    expect(hook.result.current.reviewSession.finished).toBe(true);
    expect(hook.result.current.reviewSession.visited).toHaveLength(2);
    expect(hook.result.current.progress.review?.open_count).toBe(17);
    expect(api.createQuiz).not.toHaveBeenCalled();
  });
  it("an empty fresh review queue opens no target and makes no generation call", async () => {
    vi.mocked(api.getReview).mockResolvedValue({ ...review, items: [] });
    const hook = setup();
    await ready(hook);
    await act(() => hook.result.current.startReview());
    expect(hook.result.current.entry).toBeNull();
    expect(hook.result.current.reviewSession.finished).toBe(true);
    expect(api.createQuiz).not.toHaveBeenCalled();
  });
  it("a delayed review start cannot retarget a separately selected concept", async () => {
    const delayed = deferred<Review>();
    vi.mocked(api.getReview).mockReturnValueOnce(delayed.promise);
    const hook = setup();
    let pending!: Promise<void>;
    act(() => {
      pending = hook.result.current.startReview();
    });
    act(() => hook.result.current.start({ ...target, nodeId: "n2" }));
    await act(async () => {
      delayed.resolve(review);
      await pending;
    });
    expect(hook.result.current.entry?.target.nodeId).toBe("n2");
  });
});

describe("writes, evidence invalidation and deletion", () => {
  it("recovers a discoverable quiz after a lost response without automatically repeating generation", async () => {
    vi.mocked(api.createQuiz).mockRejectedValue(new ApiError("Lost", 0));
    const hook = setup();
    await ready(hook);
    await act(() => hook.result.current.generate());
    expect(hook.result.current.entry?.quizId).toBe(21);
    expect(hook.result.current.entry?.quiz?.id).toBe(21);
    expect(api.createQuiz).toHaveBeenCalledTimes(1);
    expect(api.getReview).toHaveBeenCalledTimes(1);
  });
  it("keeps an uncertain attempt locked until GET recovery succeeds and never resubmits it", async () => {
    vi.mocked(api.submitQuizAttempt).mockRejectedValue(new ApiError("Lost", 0));
    vi.mocked(api.getNotebook).mockRejectedValueOnce(
      new ApiError("Offline", 0),
    );
    const hook = setup();
    await ready(hook, true);
    answer(hook);
    await act(() => hook.result.current.submit());
    expect(hook.result.current.entry?.recoveryRequired).toBe("attempt");
    await act(() => hook.result.current.submit());
    expect(api.submitQuizAttempt).toHaveBeenCalledTimes(1);
    await act(() => hook.result.current.refreshProgress());
    expect(hook.result.current.entry?.recoveryRequired).toBeNull();
    expect(hook.result.current.entry?.feedback).toBeNull();
    expect(hook.result.current.entry?.error).toContain("couldn’t confirm");
    expect(api.submitQuizAttempt).toHaveBeenCalledTimes(1);
  });
  it.each(["generation", "attempt"] as const)(
    "keeps unresolved %s recovery across target changes",
    async (kind) => {
      vi.mocked(api.getNotebook).mockRejectedValue(new ApiError("Offline", 0));
      vi.mocked(api.getReview).mockRejectedValue(new ApiError("Offline", 0));
      const hook = setup();
      await ready(hook, kind === "attempt");
      if (kind === "generation")
        vi.mocked(api.createQuiz).mockRejectedValueOnce(
          new ApiError("Lost", 0),
        );
      else {
        answer(hook);
        vi.mocked(api.submitQuizAttempt).mockRejectedValueOnce(
          new ApiError("Lost", 0),
        );
      }
      await act(async () => {
        if (kind === "generation") await hook.result.current.generate();
        else await hook.result.current.submit();
      });
      expect(hook.result.current.entry?.recoveryRequired).toBe(kind);
      act(() => hook.result.current.start({ ...target, mapId: 6 }));
      act(() => hook.result.current.start(target));
      await waitFor(() =>
        expect(hook.result.current.entry?.contextLoading).toBe(false),
      );
      if (kind === "attempt") {
        await waitFor(() =>
          expect(hook.result.current.entry?.quiz?.id).toBe(21),
        );
        answer(hook);
      }
      await act(async () => {
        if (kind === "generation") await hook.result.current.generate();
        else await hook.result.current.submit();
      });
      expect(
        kind === "generation" ? api.createQuiz : api.submitQuizAttempt,
      ).toHaveBeenCalledTimes(1);
      expect(hook.result.current.entry?.recoveryRequired).toBe(kind);
      expect(hook.result.current.entry?.error).toContain("couldn’t confirm");
      vi.mocked(api.getNotebook).mockResolvedValue(notebook);
      vi.mocked(api.getReview).mockResolvedValue(review);
      await act(() => hook.result.current.refreshProgress());
      expect(hook.result.current.entry?.recoveryRequired).toBeNull();
    },
  );
  it("keeps uncertainty for an originating target even when its reply is lost after leaving", async () => {
    const pending = deferred<Quiz>();
    vi.mocked(api.createQuiz).mockReturnValueOnce(pending.promise);
    vi.mocked(api.getNotebook).mockRejectedValue(new ApiError("Offline", 0));
    const hook = setup();
    await ready(hook);
    let generating!: Promise<void>;
    act(() => {
      generating = hook.result.current.generate();
    });
    act(() => hook.result.current.start({ ...target, mapId: 6 }));
    await act(async () => {
      pending.reject(new ApiError("Lost", 0));
      await generating;
    });
    act(() => hook.result.current.start(target));
    await waitFor(() =>
      expect(hook.result.current.entry?.contextLoading).toBe(false),
    );
    await act(() => hook.result.current.generate());
    expect(api.createQuiz).toHaveBeenCalledTimes(1);
    expect(hook.result.current.entry?.recoveryRequired).toBe("generation");
  });
  it("uses a saved quiz discovered after opening a target rather than generating again", async () => {
    const hook = setup();
    await ready(hook);
    expect(hook.result.current.entry?.quizId).toBeNull();
    await act(() => hook.result.current.refreshProgress());
    await act(() => hook.result.current.generate());
    expect(api.createQuiz).not.toHaveBeenCalled();
    expect(api.getQuiz).toHaveBeenCalledWith(21, expect.any(AbortSignal));
    expect(hook.result.current.entry?.quiz?.id).toBe(21);
  });
  it("suppresses deleted sources immediately and rejects late context and notebook evidence", async () => {
    const hook = setup();
    await ready(hook, true);
    answer(hook);
    await act(() => hook.result.current.submit());
    const oldMap = deferred<ConceptMap>(),
      freshMap = deferred<ConceptMap>();
    const oldBook = deferred<Notebook>(),
      freshBook = deferred<Notebook>();
    vi.mocked(api.getMap)
      .mockReturnValueOnce(oldMap.promise)
      .mockReturnValueOnce(freshMap.promise);
    vi.mocked(api.getNotebook)
      .mockReturnValueOnce(oldBook.promise)
      .mockReturnValueOnce(freshBook.promise);
    let oldContext!: Promise<void>, oldProgress!: Promise<boolean>;
    act(() => {
      oldContext = hook.result.current.retryContext();
      oldProgress = hook.result.current.refreshProgress();
    });
    act(() => hook.result.current.invalidateCourse(1, true));
    expect(hook.result.current.entry?.map).toBeNull();
    expect(hook.result.current.entry?.target.citation).toBeNull();
    expect(hook.result.current.entry?.feedback?.score).toBe(1);
    expect(hook.result.current.entry?.feedback?.results[0].source.quote).toBe(
      "",
    );
    expect(hook.result.current.progress.notebook).toBeNull();
    await act(async () => {
      oldMap.resolve(map);
      oldBook.resolve(notebook);
      await Promise.all([oldContext, oldProgress]);
    });
    expect(hook.result.current.entry?.map).toBeNull();
    const clean = {
      ...map,
      nodes: map.nodes.map((node) => ({ ...node, citations: [] })),
    };
    await act(async () => {
      freshMap.resolve(clean);
      freshBook.resolve(notebook);
    });
    await waitFor(() => expect(hook.result.current.entry?.map).toEqual(clean));
    expect(hook.result.current.entry?.sourcesInvalidated).toBe(true);
  });
  it("keeps pending write locks across target switches and strips a grade completed after source deletion", async () => {
    const pending = deferred<QuizAttempt>();
    vi.mocked(api.submitQuizAttempt).mockReturnValue(pending.promise);
    const hook = setup();
    await ready(hook, true);
    answer(hook);
    let saving!: Promise<boolean>;
    act(() => {
      saving = hook.result.current.submit();
    });
    act(() => hook.result.current.start({ ...target, mapId: 6 }));
    act(() => hook.result.current.start(target));
    expect(hook.result.current.entry?.submitting).toBe(true);
    act(() => hook.result.current.invalidateCourse(1, true));
    await act(() => hook.result.current.submit());
    expect(api.submitQuizAttempt).toHaveBeenCalledTimes(1);
    await act(async () => {
      pending.resolve(feedback);
      await saving;
    });
    expect(hook.result.current.entry?.feedback?.score).toBe(1);
    expect(
      hook.result.current.entry?.feedback?.results[0].source.passage_id,
    ).toBeNull();
    expect(hook.result.current.entry?.submitting).toBe(false);
  });
  it.each(["course", "map", "signout"])(
    "ignores delayed generation after %s deletion",
    async (kind) => {
      const pending = deferred<Quiz>();
      vi.mocked(api.createQuiz).mockReturnValue(pending.promise);
      const hook = setup();
      await ready(hook);
      let generating!: Promise<void>;
      act(() => {
        generating = hook.result.current.generate();
      });
      if (kind === "course") act(() => hook.result.current.clearCourse(1));
      if (kind === "map") act(() => hook.result.current.clearMap(1, 5));
      if (kind === "signout") hook.unmount();
      await act(async () => {
        pending.resolve(quiz);
        await generating;
      });
      if (kind !== "signout") expect(hook.result.current.entry).toBeNull();
      expect(api.getQuiz).not.toHaveBeenCalled();
    },
  );
  it("does not attach an old attempt to a different saved quiz after A to B to A", async () => {
    const pending = deferred<QuizAttempt>();
    vi.mocked(api.submitQuizAttempt).mockReturnValueOnce(pending.promise);
    const hook = setup();
    await ready(hook, true);
    answer(hook);
    let saving!: Promise<boolean>;
    act(() => {
      saving = hook.result.current.submit();
    });
    act(() => hook.result.current.start({ ...target, mapId: 6 }));
    vi.mocked(api.getQuiz).mockResolvedValueOnce({ ...quiz, id: 22 });
    act(() => hook.result.current.start({ ...target, quizId: 22 }));
    await waitFor(() => expect(hook.result.current.entry?.quiz?.id).toBe(22));
    expect(hook.result.current.entry?.submitting).toBe(true);
    await act(async () => {
      pending.resolve(feedback);
      await saving;
    });
    expect(hook.result.current.entry?.quiz?.id).toBe(22);
    expect(hook.result.current.entry?.answers).toEqual({});
    expect(hook.result.current.entry?.feedback).toBeNull();
    expect(hook.result.current.entry?.submitting).toBe(false);
    expect(hook.result.current.progress.notebook?.fixed_count).toBe(1);
    expect(api.submitQuizAttempt).toHaveBeenCalledTimes(1);
  });
  it("rejects pre-comparison progress replies after a progress-only invalidation", async () => {
    const oldBook = deferred<Notebook>(),
      freshBook = deferred<Notebook>();
    const oldReview = deferred<Review>(),
      freshReview = deferred<Review>();
    vi.mocked(api.getNotebook)
      .mockReturnValueOnce(oldBook.promise)
      .mockReturnValueOnce(freshBook.promise);
    vi.mocked(api.getReview)
      .mockReturnValueOnce(oldReview.promise)
      .mockReturnValueOnce(freshReview.promise);
    const hook = setup();
    await ready(hook);
    let old!: Promise<boolean>;
    act(() => {
      old = hook.result.current.refreshProgress();
    });
    act(() => hook.result.current.invalidateCourse(1));
    await act(async () => {
      oldBook.resolve(notebook);
      oldReview.resolve(review);
      await old;
    });
    expect(hook.result.current.progress.notebook).toBeNull();
    expect(hook.result.current.progress.stale).toBe(true);
    const reopened = { ...notebook, fixed_count: 0, fixed: [], open_count: 2 };
    await act(async () => {
      freshBook.resolve(reopened);
      freshReview.resolve({ ...review, open_count: 2 });
    });
    await waitFor(() => expect(hook.result.current.progress.stale).toBe(false));
    expect(hook.result.current.progress.notebook?.open_count).toBe(2);
    expect(hook.result.current.entry?.map?.id).toBe(5);
  });
  it("suppresses inactive course evidence before it is selected again", async () => {
    const hook = setup();
    await ready(hook, true);
    answer(hook);
    await act(() => hook.result.current.submit());
    hook.rerender({ courseId: 2 });
    act(() => hook.result.current.invalidateCourse(1, true));
    expect(hook.result.current.entry).toBeNull();
    const freshMap = deferred<ConceptMap>();
    vi.mocked(api.getMap).mockReturnValueOnce(freshMap.promise);
    hook.rerender({ courseId: 1 });
    expect(hook.result.current.entry?.map).toBeNull();
    expect(hook.result.current.entry?.target.citation).toBeNull();
    expect(hook.result.current.entry?.feedback?.results[0].source.quote).toBe(
      "",
    );
    expect(hook.result.current.entry?.feedback?.score).toBe(1);
    await act(async () =>
      freshMap.resolve({
        ...map,
        nodes: map.nodes.map((node) => ({ ...node, citations: [] })),
      }),
    );
    await waitFor(() =>
      expect(hook.result.current.entry?.contextLoading).toBe(false),
    );
    expect(hook.result.current.entry?.map?.nodes[0].citations).toEqual([]);
    expect(api.createQuiz).not.toHaveBeenCalled();
  });
  it("a late write belongs to its originating course and never appears in a newly selected course", async () => {
    const pending = deferred<Quiz>();
    vi.mocked(api.createQuiz).mockReturnValue(pending.promise);
    const hook = setup();
    await ready(hook);
    let generating!: Promise<void>;
    act(() => {
      generating = hook.result.current.generate();
    });
    hook.rerender({ courseId: 2 });
    await act(async () => {
      pending.resolve(quiz);
      await generating;
    });
    expect(hook.result.current.entry).toBeNull();
    hook.rerender({ courseId: 1 });
    expect(hook.result.current.entry?.quizId).toBe(21);
  });
  it("clears user state and delegates 401 to the existing sign-in transition", async () => {
    const hook = setup();
    await ready(hook, true);
    answer(hook);
    vi.mocked(api.submitQuizAttempt).mockRejectedValue(
      new ApiError("Expired", 401),
    );
    await act(() => hook.result.current.submit());
    expect(hook.expired).toHaveBeenCalledTimes(1);
    expect(hook.result.current.entry).toBeNull();
  });
});
