// @vitest-environment jsdom
import { useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Course, Quiz, QuizAttempt } from "../lib/api";
import type { CourseFix } from "../lib/useCourseFix";
import FixScreen from "./FixScreen";

const course: Course = { id: 1, name: "Systems", document_count: 1 };
const citation = {
  passage_id: "p1",
  location: "notes.txt, paragraph 1",
  quote: "LRU removes the least recently used item.",
};
const quiz: Quiz = {
  id: 12,
  map_id: 5,
  node_id: "n2",
  created_at: "2026-12-02T10:00:00",
  removed_count: 1,
  questions: [
    {
      position: 1,
      node_id: "n3",
      question: "When does write-back update memory?",
      choices: ["On every read", "On eviction", "Never"],
    },
    {
      position: 0,
      node_id: "n2",
      question: "Which item does LRU evict?",
      choices: ["Least recently used", "Most recently used"],
    },
  ],
};
const feedback: QuizAttempt = {
  id: 40,
  score: 1,
  total: 2,
  passed: false,
  results: [
    {
      position: 1,
      chosen: 1,
      correct: true,
      answer_index: 1,
      explanation: "The dirty entry is written when it is evicted.",
      source: {
        passage_id: null,
        location: null,
        quote: "ARCHIVED SOURCE MUST STAY HIDDEN",
      },
    },
    {
      position: 0,
      chosen: 1,
      correct: false,
      answer_index: 0,
      explanation: "Recency, rather than insertion order, matters.",
      source: citation,
    },
  ],
};

function controller(): CourseFix {
  return {
    entry: {
      target: {
        courseId: 1,
        mapId: 5,
        nodeId: "n2",
        label: "LRU",
        origin: "compare",
        explanationId: 7,
      },
      map: {
        id: 5,
        course_id: 1,
        created_at: "2026-12-02",
        node_count: 2,
        edge_count: 1,
        stale: false,
        removed_count: 0,
        nodes: [
          {
            id: "n2",
            label: "LRU",
            summary: "Evict by recency.",
            confidence: 1,
            check_this: false,
            citations: [citation],
          },
          {
            id: "n3",
            label: "Write-back",
            summary: "Write when evicting.",
            confidence: 1,
            check_this: false,
            citations: [],
          },
        ],
        edges: [
          {
            source: "n2",
            target: "n3",
            relation: "relates to",
            confidence: 1,
            citations: [],
          },
        ],
      },
      contextLoading: false,
      contextError: "",
      quiz: null,
      quizId: null,
      loadingQuiz: false,
      generating: false,
      submitting: false,
      answers: {},
      feedback: null,
      error: "",
      unavailable: false,
      recoveryRequired: null,
      evidenceRevision: 0,
      sourcesInvalidated: false,
    },
    progress: {
      notebook: null,
      review: null,
      loading: false,
      stale: true,
      error: "",
      revision: 0,
    },
    reviewSession: { active: false, visited: [], finished: false },
    start: vi.fn(),
    startReview: vi.fn(async () => {}),
    nextTopic: vi.fn(async () => {}),
    generate: vi.fn(async () => {}),
    loadQuiz: vi.fn(async () => {}),
    setAnswer: vi.fn(),
    submit: vi.fn(async () => true),
    retake: vi.fn(),
    refreshProgress: vi.fn(async () => true),
    retryContext: vi.fn(async () => {}),
    invalidateCourse: vi.fn(),
    clearMap: vi.fn(),
    clearCourse: vi.fn(),
    syncDisputes: vi.fn(),
  };
}

function setup(fix: CourseFix, interactive = false) {
  const onStepChange = vi.fn();
  const onSessionExpired = vi.fn();
  function Harness() {
    const [answers, setAnswers] = useState(fix.entry?.answers ?? {});
    const effective =
      interactive && fix.entry
        ? {
            ...fix,
            entry: { ...fix.entry, answers },
            setAnswer: (position: number, choice: number) => {
              fix.setAnswer(position, choice);
              setAnswers((previous) => ({ ...previous, [position]: choice }));
            },
          }
        : fix;
    return (
      <FixScreen
        course={course}
        fix={effective}
        onStepChange={onStepChange}
        onSessionExpired={onSessionExpired}
      />
    );
  }
  const view = render(<Harness />);
  return { ...view, onStepChange, onSessionExpired };
}

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("FixScreen", () => {
  it("returns to exam results and labels relationship practice honestly", async () => {
    const fix = controller();
    fix.entry!.target = {
      courseId: 1, mapId: 5, nodeId: "n2", label: "LRU", origin: "exam",
      examId: 8, attemptId: 9, relationshipContext: "LRU selects an eviction candidate",
      reason: "The answer did not explain the relationship.",
    };
    const { onStepChange } = setup(fix);
    expect(screen.getByText(/retake the exam to check the relationship again/)).toBeVisible();
    expect(screen.getByText("Saved exam feedback")).toBeVisible();
    expect(screen.queryByText(/From your earlier comparison/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Back to exam results" }));
    expect(onStepChange).toHaveBeenCalledWith("exam");
    expect(fix.generate).not.toHaveBeenCalled();
  });
  it("offers explicit topic selection and never generates on direct entry", async () => {
    const fix = controller();
    fix.entry = null;
    const user = userEvent.setup();
    const { onStepChange } = setup(fix);
    expect(
      screen.getByRole("heading", { name: "Choose a concept to practice" }),
    ).toBeVisible();
    expect(fix.generate).not.toHaveBeenCalled();
    await user.click(
      screen.getByRole("button", { name: "Choose in notebook" }),
    );
    expect(onStepChange).toHaveBeenCalledWith("notebook");
    await user.click(
      screen.getByRole("button", { name: "Start weak topic review" }),
    );
    expect(fix.startReview).toHaveBeenCalledOnce();
    expect(fix.generate).not.toHaveBeenCalled();
  });

  it("hides weak topic review when the newest map has no review topics", () => {
    const fix = controller();
    fix.entry = null;
    fix.progress = {
      ...fix.progress,
      stale: false,
      review: { course_id: 1, open_count: 0, skipped_count: 0, items: [] },
    };
    setup(fix);
    expect(
      screen.getByText(/No review topics on your newest map/),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Start weak topic review" }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Choose in notebook" }),
    ).toBeVisible();
  });

  it("creates only on demand and explains limited historical discovery", async () => {
    const user = userEvent.setup();
    const fix = controller();
    setup(fix);
    expect(screen.getByText("Map #5")).toBeVisible();
    expect(
      screen.getByText(/Some earlier or completed quizzes may not appear/),
    ).not.toBeVisible();
    await user.click(screen.getByText("About saved quizzes"));
    expect(
      screen.getByText(/Some earlier or completed quizzes may not appear/),
    ).toBeVisible();
    expect(fix.generate).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Create quiz" }));
    expect(fix.generate).toHaveBeenCalledOnce();
  });

  it("renders actual question/choice counts in position order and focuses the first unanswered question", async () => {
    const user = userEvent.setup();
    const fix = controller();
    fix.entry = { ...fix.entry!, quiz, quizId: quiz.id };
    setup(fix, true);
    const groups = screen.getAllByRole("group", { name: /^\d+\./ });
    expect(groups).toHaveLength(2);
    expect(groups[0]).toHaveAccessibleName("1. Which item does LRU evict?");
    expect(within(groups[0]).getAllByRole("radio")).toHaveLength(2);
    expect(within(groups[1]).getAllByRole("radio")).toHaveLength(3);
    expect(screen.getByText("Saved quiz · 2 questions")).toBeVisible();
    await user.click(screen.getByText("About this quiz"));
    expect(
      screen.getByText(
        "1 question was removed because its sources could not be verified.",
      ),
    ).toBeVisible();
    expect(screen.queryByText("Correct answer:")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Check my answers" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Choose one answer for every question",
    );
    expect(
      screen.getByRole("radio", { name: "Least recently used" }),
    ).toHaveFocus();
    expect(fix.submit).not.toHaveBeenCalled();
    await user.keyboard("{ArrowRight}");
    expect(fix.setAnswer).toHaveBeenLastCalledWith(0, 1);
    await user.click(screen.getByRole("button", { name: "Check my answers" }));
    expect(screen.getByRole("radio", { name: "On every read" })).toHaveFocus();
    await user.click(screen.getByRole("radio", { name: "On eviction" }));
    expect(fix.setAnswer).toHaveBeenLastCalledWith(1, 1);
    await user.click(screen.getByRole("button", { name: "Check my answers" }));
    expect(fix.submit).toHaveBeenCalledOnce();
  });

  it("keeps selections and disables input/submission while a write is pending", () => {
    const fix = controller();
    fix.entry = {
      ...fix.entry!,
      quiz,
      quizId: quiz.id,
      answers: { 0: 1, 1: 2 },
      submitting: true,
    };
    setup(fix);
    expect(
      screen.getByRole("radio", { name: "Most recently used" }),
    ).toBeChecked();
    expect(screen.getByRole("radio", { name: "Never" })).toBeChecked();
    expect(
      screen.getByRole("button", { name: "Saving and grading…" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("radio", { name: "Least recently used" }),
    ).toBeDisabled();
  });

  it("shows only server feedback after saving, associates by position and omits archived source quotes", () => {
    const fix = controller();
    fix.entry = {
      ...fix.entry!,
      quiz,
      quizId: quiz.id,
      answers: { 0: 1, 1: 1 },
      feedback,
    };
    setup(fix);
    expect(
      screen.getByRole("heading", { name: "Your result: 1 / 2" }),
    ).toHaveFocus();
    const feedbackRegion = screen.getByRole("region", {
      name: "Saved quiz feedback",
    });
    const results = within(feedbackRegion).getAllByRole("listitem");
    expect(within(results[0]).getByRole("heading")).toHaveTextContent(
      "Which item does LRU evict?",
    );
    expect(within(results[0]).getByText("Incorrect")).toBeVisible();
    expect(within(results[1]).getByText("Correct")).toBeVisible();
    expect(within(results[1]).getByText(/Source unavailable/)).toBeVisible();
    expect(
      screen.queryByText("ARCHIVED SOURCE MUST STAY HIDDEN"),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/Not passed yet/)).toBeVisible();
    expect(fix.submit).not.toHaveBeenCalled();
  });

  it("names the concepts this attempt fixed, and only for the attempt on screen", () => {
    const fix = controller();
    const fixedItems = [
      { map_id: 5, node_id: "n1", label: "Calvin cycle", fixed_at: "now" },
      { map_id: 5, node_id: "n2", label: "ATP and NADPH", fixed_at: "now" },
    ];
    fix.entry = {
      ...fix.entry!,
      quiz,
      quizId: quiz.id,
      feedback: { ...feedback, passed: true },
      fixedByAttempt: { attemptId: feedback.id, items: fixedItems },
    };
    const props = { course, onStepChange: vi.fn(), onSessionExpired: vi.fn() };
    const view = render(<FixScreen {...props} fix={fix} />);
    expect(
      screen.getByText("This quiz fixed 2 concepts:").parentElement,
    ).toHaveTextContent("This quiz fixed 2 concepts: Calvin cycle, ATP and NADPH");
    view.rerender(
      <FixScreen
        {...props}
        fix={{
          ...fix,
          entry: {
            ...fix.entry!,
            fixedByAttempt: { attemptId: feedback.id + 1, items: fixedItems },
          },
        }}
      />,
    );
    expect(screen.queryByText(/This quiz fixed/)).not.toBeInTheDocument();
  });

  it("retains grading on progress failure and retries only progress reads", async () => {
    const fix = controller();
    const user = userEvent.setup();
    fix.entry = { ...fix.entry!, quiz, quizId: quiz.id, feedback };
    fix.progress.error =
      "Attempt saved. Progress couldn’t be updated. Try refreshing again.";
    fix.reviewSession.active = true;
    setup(fix);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Progress couldn’t be updated",
    );
    expect(screen.getByText("Not passed yet")).toBeVisible();
    expect(screen.getAllByText(/Attempt saved/)).toHaveLength(1);
    expect(
      screen.getByRole("heading", { name: "Your result: 1 / 2" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Next topic" })).toBeDisabled();
    await user.click(
      screen.getByRole("button", { name: "Retry progress refresh" }),
    );
    expect(fix.refreshProgress).toHaveBeenCalledOnce();
    expect(fix.submit).not.toHaveBeenCalled();
    expect(fix.generate).not.toHaveBeenCalled();
  });

  it("shows refreshed per-concept progress and requires explicit review advancement", async () => {
    const fix = controller();
    const user = userEvent.setup();
    fix.entry = { ...fix.entry!, quiz, quizId: quiz.id, feedback };
    fix.progress = {
      ...fix.progress,
      stale: false,
      notebook: {
        course_id: 1,
        open_count: 1,
        fixed_count: 1,
        concept_count: 2,
        correct_count: 1,
        open: [
          {
            map_id: 5,
            node_id: "n2",
            label: "LRU",
            color: "red",
            reason: "Still open",
            citation,
            student_quote: null,
            explanation_id: 7,
            opened_at: "2026-12-02",
            times_red: 1,
            times_gray: 0,
            quiz_misses: 1,
          },
        ],
        fixed: [
          {
            map_id: 5,
            node_id: "n3",
            label: "Write-back",
            fixed_at: "2026-12-02",
          },
        ],
      },
      review: { course_id: 1, open_count: 1, skipped_count: 2, items: [] },
    };
    fix.reviewSession.active = true;
    setup(fix);
    expect(screen.getByText("This concept is still open.")).toBeVisible();
    expect(
      screen.getByText(/Neighboring concepts can improve separately/),
    ).not.toBeVisible();
    await user.click(screen.getByText("How progress works"));
    expect(
      screen.getByText(/Neighboring concepts can improve separately/),
    ).toBeVisible();
    expect(screen.getByText(/2 open topics are absent/)).toBeVisible();
    expect(fix.nextTopic).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Next topic" }));
    expect(fix.nextTopic).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Retake" }));
    expect(fix.retake).toHaveBeenCalledOnce();
    expect(fix.generate).not.toHaveBeenCalled();
  });

  it("reads full passages, retries transient failure and hides the citation after a 404", async () => {
    const user = userEvent.setup();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ detail: "Busy" }, 503))
      .mockResolvedValueOnce(json({ detail: "Not found" }, 404));
    vi.stubGlobal("fetch", fetchMock);
    setup(controller());
    await user.click(screen.getByRole("button", { name: "Read full passage" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "server is having trouble",
    );
    await user.click(screen.getByRole("button", { name: "Retry source" }));
    expect(
      await screen.findByText(/Source unavailable. Choose another passage/),
    ).toBeVisible();
    expect(screen.queryByText(`“${citation.quote}”`)).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/passages/p1");
  });

  it("renders full source text and honors an expired session", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockResolvedValue(
      json({
        id: "p1",
        document_id: 1,
        unit: 1,
        location: citation.location,
        text: "A fuller explanation from the course material.",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    setup(controller());
    await user.click(screen.getByRole("button", { name: "Read full passage" }));
    expect(
      await screen.findByText("A fuller explanation from the course material."),
    ).toBeVisible();
    cleanup();
    fetchMock.mockResolvedValue(json({ detail: "Expired" }, 401));
    const { onSessionExpired } = setup(controller());
    await user.click(screen.getByRole("button", { name: "Read full passage" }));
    await vi.waitFor(() => expect(onSessionExpired).toHaveBeenCalledOnce());
  });

  it("discards delayed passage replies after source invalidation and suppresses cached grading citations", async () => {
    let resolve!: (response: Response) => void;
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url, init) => {
        signal = init.signal;
        return new Promise<Response>((done) => {
          resolve = done;
        });
      }),
    );
    const fix = controller();
    fix.entry = { ...fix.entry!, quiz, quizId: quiz.id, feedback };
    const props = { course, onStepChange: vi.fn(), onSessionExpired: vi.fn() };
    const view = render(<FixScreen {...props} fix={fix} />);
    fireEvent.click(
      screen.getAllByRole("button", { name: "Read full passage" })[0],
    );
    const invalidated = {
      ...fix,
      entry: {
        ...fix.entry!,
        map: null,
        evidenceRevision: 1,
        sourcesInvalidated: true,
      },
    };
    view.rerender(<FixScreen {...props} fix={invalidated} />);
    expect(signal?.aborted).toBe(true);
    await act(async () =>
      resolve(
        json({
          id: "p1",
          document_id: 1,
          unit: 1,
          location: citation.location,
          text: "DELETED PASSAGE REPLY",
        }),
      ),
    );
    expect(screen.queryByText("DELETED PASSAGE REPLY")).not.toBeInTheDocument();
    expect(screen.queryByText(`“${citation.quote}”`)).not.toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Your result: 1 / 2" }),
    ).toBeVisible();
  });

  it("blocks uncertain write retries until a GET recovery and preserves choices", async () => {
    const user = userEvent.setup();
    const fix = controller();
    fix.entry = {
      ...fix.entry!,
      quiz,
      quizId: quiz.id,
      answers: { 0: 1, 1: 1 },
      recoveryRequired: "attempt",
      error:
        "We couldn’t confirm whether your answers were saved. Refresh progress before trying again. Your result may still be unavailable after refreshing.",
    };
    setup(fix);
    expect(
      screen.getByRole("radio", { name: "Most recently used" }),
    ).toBeChecked();
    expect(
      screen.getByRole("button", { name: "Check my answers" }),
    ).toBeDisabled();
    expect(
      screen.getByText(/Your result may still be unavailable after refreshing/),
    ).toBeVisible();
    await user.click(
      screen.getByRole("button", { name: "Refresh saved progress" }),
    );
    expect(fix.refreshProgress).toHaveBeenCalledOnce();
    expect(fix.submit).not.toHaveBeenCalled();
  });

  it("replaces cached and pending historical passages when the same topic gets a different citation", async () => {
    const user = userEvent.setup();
    let release!: (response: Response) => void;
    let pendingSignal: AbortSignal | undefined;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        json({
          id: "p1",
          document_id: 1,
          unit: 1,
          location: citation.location,
          text: "Earlier full passage.",
        }),
      )
      .mockImplementationOnce((_url, init) => {
        pendingSignal = init.signal;
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      });
    vi.stubGlobal("fetch", fetchMock);
    const fix = controller();
    fix.entry = {
      ...fix.entry!,
      map: null,
      target: {
        ...fix.entry!.target,
        reason: "An earlier comparison.",
        citation,
      },
    };
    const props = { course, onStepChange: vi.fn(), onSessionExpired: vi.fn() };
    const view = render(<FixScreen {...props} fix={fix} />);
    await user.click(screen.getByText("Why this topic was opened"));
    await user.click(screen.getByRole("button", { name: "Read full passage" }));
    expect(await screen.findByText("Earlier full passage.")).toBeVisible();

    // A later comparison can cite another passage for the exact same topic.
    const second = {
      passage_id: "p2",
      location: "second.txt",
      quote: "A different citation.",
    };
    fix.entry = {
      ...fix.entry,
      target: { ...fix.entry.target, explanationId: 8, citation: second },
    };
    view.rerender(<FixScreen {...props} fix={fix} />);
    expect(screen.queryByText("Earlier full passage.")).not.toBeInTheDocument();
    expect(screen.getByText("“A different citation.”")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Read full passage" }));

    fix.entry = {
      ...fix.entry,
      target: {
        ...fix.entry.target,
        explanationId: 9,
        citation: {
          passage_id: "p3",
          location: "third.txt",
          quote: "The current citation.",
        },
      },
    };
    view.rerender(<FixScreen {...props} fix={fix} />);
    expect(pendingSignal?.aborted).toBe(true);
    await act(async () =>
      release(
        json({
          id: "p2",
          document_id: 2,
          unit: 1,
          location: second.location,
          text: "Obsolete delayed passage.",
        }),
      ),
    );
    expect(
      screen.queryByText("Obsolete delayed passage."),
    ).not.toBeInTheDocument();
    expect(screen.getByText("“The current citation.”")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Read full passage" }),
    ).toBeEnabled();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/passages/p1",
      "/api/passages/p2",
    ]);
  });

  it("finishes only the returned review session without claiming all topics were reviewed", () => {
    const fix = controller();
    fix.entry = null;
    fix.reviewSession = { active: true, visited: ["5:n2"], finished: true };
    setup(fix);
    expect(
      screen.getByRole("heading", { name: "This review session is complete" }),
    ).toBeVisible();
    expect(screen.getByText(/Other open topics may remain/)).toBeVisible();
  });
});
