// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Explanation } from "../lib/api";
import type { CourseExamController } from "../lib/useCourseExam";
import type { CourseFix } from "../lib/useCourseFix";
import type { CourseMaps } from "../lib/useCourseMaps";
import StudyScreen from "./StudyScreen";

// StudyScreen picks which study screen to show for a step and wires the
// callbacks between them. Each child screen is replaced by a stub that
// records its props, so these tests check the routing and wiring only.

const seen = vi.hoisted(() => ({} as Record<string, Record<string, unknown>>));

function stub(name: string) {
  return {
    default: (props: Record<string, unknown>) => {
      seen[name] = props;
      return <div data-testid={name} />;
    },
  };
}

vi.mock("./MapScreen", () => stub("MapScreen"));
vi.mock("./ExamScreen", () => stub("ExamScreen"));
vi.mock("./NotebookScreen", () => stub("NotebookScreen"));
vi.mock("./FixScreen", () => stub("FixScreen"));
vi.mock("./ExplainPanel", () => stub("ExplainPanel"));
vi.mock("./CompareResults", () => stub("CompareResults"));
vi.mock("./SavedComparisons", () => stub("SavedComparisons"));

type Props = Parameters<typeof StudyScreen>[0];

const course = { id: 4, name: "Operating Systems", document_count: 2 };

function makeMaps(overrides: Partial<CourseMaps> = {}): CourseMaps {
  return {
    selectedId: 11,
    summaries: [],
    map: null,
    topic: ["n1"],
    setTopic: vi.fn(),
    revision: 3,
    loading: false,
    ...overrides,
  } as unknown as CourseMaps;
}

function makeFix(overrides: Partial<CourseFix> = {}): CourseFix {
  return {
    start: vi.fn(),
    startReview: vi.fn(async () => {}),
    refreshProgress: vi.fn(async () => {}),
    progress: null,
    entry: null,
    ...overrides,
  } as unknown as CourseFix;
}

function makeExam(): CourseExamController {
  return {
    selectMap: vi.fn(async () => {}),
    returnToAttempt: vi.fn(async () => {}),
  } as unknown as CourseExamController;
}

function props(overrides: Partial<Props> = {}): Props {
  return {
    step: "compare",
    course,
    draft: "My draft",
    onDraftChange: vi.fn(),
    onStepChange: vi.fn(),
    result: null,
    onResult: vi.fn(),
    comparing: false,
    onCompare: vi.fn(async () => null),
    onSessionExpired: vi.fn(),
    maps: makeMaps(),
    fix: makeFix(),
    exam: makeExam(),
    onBackToComparison: vi.fn(),
    onOpenSaved: vi.fn(),
    chooseSources: false,
    onChooseSourcesShown: vi.fn(),
    uploadsPending: false,
    resultPending: false,
    resultError: "",
    onResultRetry: vi.fn(),
    dispute: undefined,
    onDispute: vi.fn(),
    onRetryDisputeRefresh: vi.fn(),
    ...overrides,
  };
}

function show(overrides: Partial<Props> = {}) {
  const given = props(overrides);
  const view = render(<StudyScreen {...given} />);
  return { ...view, props: given };
}

/** Call a callback prop that a stubbed child screen received. */
function call(screenName: string, prop: string, ...args: unknown[]) {
  const callback = seen[screenName][prop] as (...values: unknown[]) => unknown;
  return callback(...args);
}

const result = { id: 1 } as unknown as Explanation;

afterEach(() => {
  cleanup();
  for (const key of Object.keys(seen)) delete seen[key];
});

describe("StudyScreen routing", () => {
  it.each([
    ["map", "MapScreen"],
    ["exam", "ExamScreen"],
    ["notebook", "NotebookScreen"],
    ["fix", "FixScreen"],
    ["explain", "ExplainPanel"],
  ] as const)("shows %s with %s only", (step, name) => {
    show({ step });
    expect(screen.getByTestId(name)).toBeInTheDocument();
    expect(Object.keys(seen)).toEqual([name]);
  });

  it("shows saved comparisons and the empty state on compare without a result", () => {
    show({ step: "compare" });
    expect(screen.getByTestId("SavedComparisons")).toBeInTheDocument();
    expect(screen.getByText("No comparison yet")).toBeInTheDocument();
    expect(screen.getByText("Operating Systems")).toBeInTheDocument();
    expect(screen.getByText("What the colors will mean")).toBeInTheDocument();
  });

  it("shows the result screen on compare with a result", () => {
    show({ step: "compare", result });
    expect(screen.getByTestId("CompareResults")).toBeInTheDocument();
    expect(seen.CompareResults.result).toBe(result);
    expect(screen.queryByText("No comparison yet")).toBeNull();
  });

  it("a pending refresh wins over a saved result", () => {
    show({ step: "compare", result, resultPending: true });
    expect(screen.queryByTestId("CompareResults")).toBeNull();
    expect(screen.getByText("Refreshing comparison…")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("result flags only matter on the compare step", () => {
    show({ step: "explain", resultPending: true, resultError: "Down." });
    expect(screen.getByTestId("ExplainPanel")).toBeInTheDocument();
    expect(screen.queryByText("Down.")).toBeNull();
  });
});

describe("StudyScreen compare refresh notice", () => {
  it("shows the error with a retry for the comparison sources", async () => {
    const { props: given } = show({ step: "compare", resultError: "Could not load sources." });
    expect(screen.getByText("Could not load sources.")).toBeInTheDocument();
    expect(
      screen.getByText(/Your saved explanation has not been rerun/),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry comparison sources" }));
    expect(given.onResultRetry).toHaveBeenCalledTimes(1);
    expect(given.onRetryDisputeRefresh).not.toHaveBeenCalled();
  });

  it("retries the dispute refresh when a dispute is open", async () => {
    const { props: given } = show({
      step: "compare",
      resultError: "Could not refresh.",
      dispute: { message: "Saving…" } as Props["dispute"],
    });
    await userEvent.click(screen.getByRole("button", { name: "Refresh dispute status" }));
    expect(given.onRetryDisputeRefresh).toHaveBeenCalledTimes(1);
    expect(given.onResultRetry).not.toHaveBeenCalled();
  });

  it("says the dispute was saved when only the refresh failed", () => {
    show({
      step: "compare",
      resultError: "Could not refresh.",
      dispute: { message: "Dispute saved." } as Props["dispute"],
    });
    expect(
      screen.getByText("Dispute saved; results could not be refreshed."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Could not refresh.")).toBeNull();
  });

  it("shows the plain refreshing note while waiting even with a saved dispute", () => {
    show({
      step: "compare",
      resultPending: true,
      dispute: { message: "Dispute saved." } as Props["dispute"],
    });
    expect(screen.getByText("Refreshing comparison…")).toBeInTheDocument();
  });
});

describe("StudyScreen map step wiring", () => {
  it("passes the course, maps and upload state through", () => {
    const maps = makeMaps();
    show({ step: "map", maps, uploadsPending: true, chooseSources: true });
    expect(seen.MapScreen).toMatchObject({
      course,
      maps,
      uploadsPending: true,
      chooseSources: true,
    });
  });

  it("moves to upload and explain", () => {
    const { props: given } = show({ step: "map" });
    call("MapScreen", "onUpload");
    call("MapScreen", "onExplain");
    expect(given.onStepChange).toHaveBeenNthCalledWith(1, "upload");
    expect(given.onStepChange).toHaveBeenNthCalledWith(2, "explain");
  });

  it("opens the exam for the selected map", () => {
    const { props: given } = show({ step: "map" });
    call("MapScreen", "onExam");
    expect(given.exam.selectMap).toHaveBeenCalledWith(11);
    expect(given.onStepChange).toHaveBeenCalledWith("exam");
  });

  it("opens the exam step without picking a map when none is selected", () => {
    const { props: given } = show({ step: "map", maps: makeMaps({ selectedId: null }) });
    call("MapScreen", "onExam");
    expect(given.exam.selectMap).not.toHaveBeenCalled();
    expect(given.onStepChange).toHaveBeenCalledWith("exam");
  });
});

describe("StudyScreen exam step wiring", () => {
  it("passes the map list and selected map", () => {
    const maps = makeMaps({ summaries: [{ id: 11 }] as unknown as CourseMaps["summaries"] });
    show({ step: "exam", maps });
    expect(seen.ExamScreen.maps).toBe(maps.summaries);
    expect(seen.ExamScreen.selectedMapId).toBe(11);
  });

  it("goes back to the map", () => {
    const { props: given } = show({ step: "exam" });
    call("ExamScreen", "onMap");
    expect(given.onStepChange).toHaveBeenCalledWith("map");
  });

  it("starts a fix for a missed criterion and opens Fix", () => {
    const { props: given } = show({ step: "exam" });
    const target = { origin: "exam", examId: 2, attemptId: 5 };
    call("ExamScreen", "onFix", target);
    expect(given.fix.start).toHaveBeenCalledWith(target);
    expect(given.onStepChange).toHaveBeenCalledWith("fix");
  });
});

describe("StudyScreen notebook step wiring", () => {
  it("passes progress and refreshes it", () => {
    const fix = makeFix({ progress: { done: 1 } as unknown as CourseFix["progress"] });
    show({ step: "notebook", fix });
    expect(seen.NotebookScreen.progress).toBe(fix.progress);
    call("NotebookScreen", "onRefresh");
    expect(fix.refreshProgress).toHaveBeenCalledTimes(1);
  });

  it("starting a review opens Fix and starts the review", () => {
    const { props: given } = show({ step: "notebook" });
    call("NotebookScreen", "onStartReview");
    expect(given.onStepChange).toHaveBeenCalledWith("fix");
    expect(given.fix.startReview).toHaveBeenCalledTimes(1);
  });

  it("fixing one item starts it and opens Fix", () => {
    const { props: given } = show({ step: "notebook" });
    call("NotebookScreen", "onFix", { origin: "compare" });
    expect(given.fix.start).toHaveBeenCalledWith({ origin: "compare" });
    expect(given.onStepChange).toHaveBeenCalledWith("fix");
  });

  it("hands step changes straight through", () => {
    const { props: given } = show({ step: "notebook" });
    expect(seen.NotebookScreen.onStepChange).toBe(given.onStepChange);
  });
});

describe("StudyScreen fix step wiring", () => {
  it("going back to compare reopens the comparison instead of a plain step change", () => {
    const { props: given } = show({ step: "fix" });
    call("FixScreen", "onStepChange", "compare");
    expect(given.onBackToComparison).toHaveBeenCalledTimes(1);
    expect(given.onStepChange).not.toHaveBeenCalled();
  });

  it("going back to an exam reopens the attempt the fix came from", () => {
    const fix = makeFix({
      entry: { target: { origin: "exam", examId: 2, attemptId: 5 } } as unknown as CourseFix["entry"],
    });
    const { props: given } = show({ step: "fix", fix });
    call("FixScreen", "onStepChange", "exam");
    expect(given.exam.returnToAttempt).toHaveBeenCalledWith(2, 5);
    expect(given.onStepChange).toHaveBeenCalledWith("exam");
  });

  it.each([
    ["the fix came from a comparison", { origin: "compare", examId: 2, attemptId: 5 }],
    ["the exam id is missing", { origin: "exam", attemptId: 5 }],
    ["the attempt id is missing", { origin: "exam", examId: 2 }],
  ])("going to exam does not reopen an attempt when %s", (_label, target) => {
    const fix = makeFix({ entry: { target } as unknown as CourseFix["entry"] });
    const { props: given } = show({ step: "fix", fix });
    call("FixScreen", "onStepChange", "exam");
    expect(given.exam.returnToAttempt).not.toHaveBeenCalled();
    expect(given.onStepChange).toHaveBeenCalledWith("exam");
  });

  it("going to exam with no fix entry just changes step", () => {
    const { props: given } = show({ step: "fix" });
    call("FixScreen", "onStepChange", "exam");
    expect(given.exam.returnToAttempt).not.toHaveBeenCalled();
    expect(given.onStepChange).toHaveBeenCalledWith("exam");
  });

  it("other steps pass straight through", () => {
    const fix = makeFix({
      entry: { target: { origin: "exam", examId: 2, attemptId: 5 } } as unknown as CourseFix["entry"],
    });
    const { props: given } = show({ step: "fix", fix });
    call("FixScreen", "onStepChange", "notebook");
    expect(given.exam.returnToAttempt).not.toHaveBeenCalled();
    expect(given.onStepChange).toHaveBeenCalledWith("notebook");
  });
});

describe("StudyScreen explain step wiring", () => {
  it("passes the draft, topic and comparing state", () => {
    const maps = makeMaps();
    const { props: given } = show({ step: "explain", maps, comparing: true });
    expect(seen.ExplainPanel).toMatchObject({
      draft: "My draft",
      topic: ["n1"],
      comparing: true,
      evidenceRevision: 3,
      loading: false,
      onTopicChange: maps.setTopic,
      onDraftChange: given.onDraftChange,
      onCompared: given.onResult,
      onCompare: given.onCompare,
    });
  });

  it("opens the map", () => {
    const { props: given } = show({ step: "explain" });
    call("ExplainPanel", "onOpenMap");
    expect(given.onStepChange).toHaveBeenCalledWith("map");
  });

  it("starts fresh when the selected map or its revision changes", () => {
    const given = props({ step: "explain" });
    const { rerender } = render(<StudyScreen {...given} />);
    const first = seen.ExplainPanel;
    rerender(<StudyScreen {...given} maps={makeMaps({ revision: 4 })} />);
    // A new key remounts the panel, so the stub gets fresh props.
    expect(seen.ExplainPanel).not.toBe(first);
    expect(seen.ExplainPanel.evidenceRevision).toBe(4);
  });
});

describe("StudyScreen result step wiring", () => {
  it("explaining again goes back to the draft", () => {
    const { props: given } = show({ step: "compare", result });
    call("CompareResults", "onExplainAgain");
    expect(given.onStepChange).toHaveBeenCalledWith("explain");
    expect(given.onDraftChange).not.toHaveBeenCalled();
  });

  it("the next concept clears the draft and topic, then opens the map", () => {
    const maps = makeMaps();
    const { props: given } = show({ step: "compare", result, maps });
    call("CompareResults", "onNextConcept");
    expect(given.onDraftChange).toHaveBeenCalledWith("");
    expect(maps.setTopic).toHaveBeenCalledWith([]);
    expect(given.onStepChange).toHaveBeenCalledWith("map");
  });

  it("fixing a flag starts it and opens Fix", () => {
    const { props: given } = show({ step: "compare", result });
    call("CompareResults", "onFix", { origin: "compare" });
    expect(given.fix.start).toHaveBeenCalledWith({ origin: "compare" });
    expect(given.onStepChange).toHaveBeenCalledWith("fix");
  });

  it("passes dispute handling through", () => {
    const { props: given } = show({ step: "compare", result });
    expect(seen.CompareResults.onDispute).toBe(given.onDispute);
    expect(seen.CompareResults.onRetryDisputeRefresh).toBe(given.onRetryDisputeRefresh);
  });

  it("keeps the same memory object across re-renders", () => {
    const given = props({ step: "compare", result });
    const { rerender } = render(<StudyScreen {...given} />);
    const memory = seen.CompareResults.memory;
    rerender(<StudyScreen {...given} draft="changed" />);
    expect(seen.CompareResults.memory).toBe(memory);
  });
});

describe("StudyScreen empty compare wiring", () => {
  it("drafting an explanation opens explain", async () => {
    const { props: given } = show({ step: "compare" });
    await userEvent.click(screen.getByRole("button", { name: "Draft an explanation" }));
    expect(given.onStepChange).toHaveBeenCalledWith("explain");
  });

  it("saved comparisons get the selected map and open handler", () => {
    const { props: given } = show({ step: "compare" });
    expect(seen.SavedComparisons.mapId).toBe(11);
    expect(seen.SavedComparisons.onOpen).toBe(given.onOpenSaved);
    expect(seen.SavedComparisons.onSessionExpired).toBe(given.onSessionExpired);
  });
});
