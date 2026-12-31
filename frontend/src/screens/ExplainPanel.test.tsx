// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  api,
  ApiError,
  MAX_EXPLANATION_CHARS,
  MAX_TOPIC_NODES,
  MIN_EXPLANATION_CHARS,
  type ConceptMap,
  type Explanation,
  type FollowUp,
} from "../lib/api";
import ExplainPanel from "./ExplainPanel";

// The explain step on its own: picking concepts, the draft length rules,
// the duck's optional question, comparing, errors, and resetting when the
// map changes. Draft and topic live in a small parent like the real app.

const course = { id: 1, name: "Systems", document_count: 2 };
const DRAFT = "A cache keeps recently used data close to the processor.";
const NO_QUESTION: FollowUp = { question: null, node_id: null, label: null };
const QUESTION: FollowUp = {
  question: "What happens on a write?",
  node_id: "n2",
  label: "Write-through",
};

function conceptMap(nodeCount = 2, extra: Partial<ConceptMap> = {}): ConceptMap {
  const labels = ["Cache", "Write-through"];
  return {
    id: 5,
    course_id: 1,
    created_at: "2026-12-01T10:00:00",
    node_count: nodeCount,
    edge_count: 0,
    stale: false,
    removed_count: 0,
    nodes: Array.from({ length: nodeCount }, (_, index) => ({
      id: `n${index + 1}`,
      label: labels[index] ?? `Concept ${index + 1}`,
      summary: "A concept",
      confidence: 1,
      check_this: false,
      citations: [],
    })),
    edges: [],
    ...extra,
  } as ConceptMap;
}

const saved = { id: 77 } as unknown as Explanation;

type Options = {
  map?: ConceptMap | null;
  draft?: string;
  topic?: string[];
  comparing?: boolean;
  loading?: boolean;
  evidenceRevision?: number;
  onCompare?: (...args: unknown[]) => Promise<Explanation | null>;
};

function setup(options: Options = {}) {
  const spies = {
    onCompared: vi.fn(),
    onSessionExpired: vi.fn(),
    onOpenMap: vi.fn(),
    onCompare: vi.fn(options.onCompare ?? (async () => saved)),
    topicChanges: vi.fn(),
  };
  let setOuter!: (next: Partial<Options>) => void;

  function Parent() {
    const [draft, setDraft] = useState(options.draft ?? DRAFT);
    const [topic, setTopic] = useState(options.topic ?? ["n1"]);
    const [outer, setOuterState] = useState<Partial<Options>>({});
    setOuter = (next) => setOuterState((current) => ({ ...current, ...next }));
    const map = "map" in outer ? outer.map! : options.map === undefined ? conceptMap() : options.map;
    return (
      <ExplainPanel
        course={course}
        draft={draft}
        onDraftChange={setDraft}
        onCompared={spies.onCompared}
        comparing={outer.comparing ?? options.comparing ?? false}
        onCompare={spies.onCompare}
        onSessionExpired={spies.onSessionExpired}
        map={map}
        topic={topic}
        onTopicChange={(keys) => {
          spies.topicChanges(keys);
          setTopic(keys);
        }}
        onOpenMap={spies.onOpenMap}
        evidenceRevision={outer.evidenceRevision ?? options.evidenceRevision ?? 0}
        loading={options.loading ?? false}
      />
    );
  }

  render(<Parent />);
  return { ...spies, change: (next: Partial<Options>) => act(() => setOuter(next)) };
}

const compareButton = () => screen.getByRole("button", { name: "Compare with my materials" });
const draftBox = () => screen.getByRole("textbox", { name: "Your explanation" });

let ask: MockInstance<typeof api.askFollowUp>;

beforeEach(() => {
  ask = vi.spyOn(api, "askFollowUp").mockResolvedValue(NO_QUESTION);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ExplainPanel without a map", () => {
  it("points to the map when none is chosen", () => {
    setup({ map: null });
    expect(screen.getByText(/Open your map to build or choose the concepts/)).toBeInTheDocument();
    expect(screen.queryByRole("group")).toBeNull();
    expect(compareButton()).toBeDisabled();
  });

  it("shows a loading line instead of the hint while the map loads", () => {
    setup({ map: null, loading: true });
    expect(screen.getByText("Loading your map…")).toBeInTheDocument();
    expect(screen.queryByText(/Open your map to build/)).toBeNull();
  });

  it("the map button always works", async () => {
    const spies = setup({ map: null });
    await userEvent.click(screen.getByRole("button", { name: "Go to your map" }));
    expect(spies.onOpenMap).toHaveBeenCalledTimes(1);
  });
});

describe("ExplainPanel picking concepts", () => {
  it("shows the map number and how many concepts are picked", () => {
    setup();
    expect(screen.getByText(/Using saved map #5\. 1 of 2\s+concepts selected/)).toBeInTheDocument();
  });

  it("toggles a concept on and off", async () => {
    const spies = setup();
    await userEvent.click(screen.getByRole("checkbox", { name: "Write-through" }));
    expect(spies.topicChanges).toHaveBeenLastCalledWith(["n1", "n2"]);
    await userEvent.click(screen.getByRole("checkbox", { name: "Cache" }));
    expect(spies.topicChanges).toHaveBeenLastCalledWith(["n2"]);
  });

  it("asks for a concept when none is picked", async () => {
    setup({ topic: [] });
    expect(screen.getByText("Pick at least one concept to compare.")).toBeInTheDocument();
    expect(compareButton()).toBeDisabled();
  });

  it("mentions the cap only on maps bigger than it", () => {
    setup({ map: conceptMap(MAX_TOPIC_NODES + 2) });
    expect(screen.getByText(new RegExp(`\\(up to ${MAX_TOPIC_NODES}\\)`))).toBeInTheDocument();
  });

  it("locks unpicked concepts once the cap is reached", () => {
    const keys = Array.from({ length: MAX_TOPIC_NODES }, (_, index) => `n${index + 1}`);
    setup({ map: conceptMap(MAX_TOPIC_NODES + 1), topic: keys });
    const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.filter((box) => box.disabled)).toHaveLength(1);
    expect(boxes[MAX_TOPIC_NODES].disabled).toBe(true);
    expect(boxes[0].disabled).toBe(false);
    expect(compareButton()).toBeEnabled();
  });

  it("warns when the saved map is out of date", () => {
    setup({ map: conceptMap(2, { stale: true }) });
    expect(screen.getByText("Files changed")).toBeInTheDocument();
    expect(screen.getByText(/Your files changed after this map was built/)).toBeInTheDocument();
  });
});

describe("ExplainPanel draft rules", () => {
  it("needs a sentence or two before comparing", () => {
    setup({ draft: "x".repeat(MIN_EXPLANATION_CHARS - 1) });
    expect(screen.getByText("Write a sentence or two to compare.")).toBeInTheDocument();
    expect(compareButton()).toBeDisabled();
  });

  it("allows a draft exactly at the minimum", () => {
    setup({ draft: "x".repeat(MIN_EXPLANATION_CHARS) });
    expect(compareButton()).toBeEnabled();
  });

  it("does not count spaces around the draft", () => {
    setup({ draft: `   ${"x".repeat(MIN_EXPLANATION_CHARS - 1)}    ` });
    expect(compareButton()).toBeDisabled();
  });

  it("blocks and explains a draft over the maximum", () => {
    setup({ draft: "x".repeat(MAX_EXPLANATION_CHARS + 1) });
    expect(screen.getByText(`Keep it under ${MAX_EXPLANATION_CHARS} characters.`)).toBeInTheDocument();
    expect(compareButton()).toBeDisabled();
  });

  it("allows a draft exactly at the maximum", () => {
    setup({ draft: "x".repeat(MAX_EXPLANATION_CHARS) });
    expect(compareButton()).toBeEnabled();
    expect(screen.getByText(/Your draft stays here/)).toBeInTheDocument();
  });

  it("lets the textbox hold a little more than the limit so the hint can show", () => {
    setup();
    expect(draftBox()).toHaveAttribute("maxLength", String(MAX_EXPLANATION_CHARS + 500));
  });

  it("typing updates the draft", async () => {
    setup({ draft: "" });
    await userEvent.type(draftBox(), "Caches hold data.");
    expect(draftBox()).toHaveValue("Caches hold data.");
  });
});

describe("ExplainPanel comparing without a question", () => {
  it("asks the duck first, then compares and reports the result", async () => {
    const spies = setup({ topic: ["n1", "n2"] });
    await userEvent.click(compareButton());
    expect(ask).toHaveBeenCalledWith(5, ["n1", "n2"], DRAFT, expect.any(AbortSignal));
    expect(spies.onCompare).toHaveBeenCalledWith(5, ["n1", "n2"], DRAFT, undefined);
    expect(spies.onCompared).toHaveBeenCalledWith(saved);
  });

  it("shows the reading state while the duck thinks", async () => {
    ask.mockReturnValueOnce(new Promise(() => {}));
    setup();
    await userEvent.click(compareButton());
    expect(screen.getByRole("button", { name: "The duck is reading…" })).toBeDisabled();
    expect(screen.getByRole("group")).toBeDisabled();
  });

  it("shows the checking state while comparing", async () => {
    setup({ onCompare: () => new Promise(() => {}) });
    await userEvent.click(compareButton());
    expect(screen.getByRole("button", { name: "The duck is checking…" })).toBeDisabled();
  });

  it("goes on to compare when the question step fails for another reason", async () => {
    ask.mockRejectedValueOnce(new ApiError("Model down.", 503));
    const spies = setup();
    await userEvent.click(compareButton());
    expect(spies.onCompare).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Model down.")).toBeNull();
  });

  it("stops with the server's reason when the question step says 422", async () => {
    ask.mockRejectedValueOnce(new ApiError("Choose at least one concept from this map to explain.", 422));
    const spies = setup();
    await userEvent.click(compareButton());
    expect(spies.onCompare).not.toHaveBeenCalled();
    expect(screen.getByText("Choose at least one concept from this map to explain.")).toBeInTheDocument();
    expect(compareButton()).toBeEnabled();
  });

  it("signs out when the question step says the session expired", async () => {
    ask.mockRejectedValueOnce(new ApiError("Please sign in again.", 401));
    const spies = setup();
    await userEvent.click(compareButton());
    expect(spies.onSessionExpired).toHaveBeenCalledTimes(1);
    expect(spies.onCompare).not.toHaveBeenCalled();
  });

  it("does not report a compare that returned nothing", async () => {
    const spies = setup({ onCompare: async () => null });
    await userEvent.click(compareButton());
    expect(spies.onCompared).not.toHaveBeenCalled();
    expect(compareButton()).toBeEnabled();
  });

  it("shows a friendly message when the model is down", async () => {
    setup({
      onCompare: async () => {
        throw new ApiError("raw", 503);
      },
    });
    await userEvent.click(compareButton());
    expect(screen.getByText(/The model is unavailable and could not check your explanation/)).toBeInTheDocument();
    expect(compareButton()).toBeEnabled();
  });

  it("signs out when the compare says the session expired", async () => {
    const spies = setup({
      onCompare: async () => {
        throw new ApiError("Please sign in again.", 401);
      },
    });
    await userEvent.click(compareButton());
    expect(spies.onSessionExpired).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Please sign in again.")).toBeNull();
  });

  it("clears an old error when trying again", async () => {
    let fail = true;
    setup({
      onCompare: async () => {
        if (fail) {
          fail = false;
          throw new ApiError("raw", 502);
        }
        return saved;
      },
    });
    await userEvent.click(compareButton());
    expect(screen.getByText(/unusable answer/)).toBeInTheDocument();
    await userEvent.click(compareButton());
    expect(screen.queryByText(/unusable answer/)).toBeNull();
  });

  it("does nothing while the parent is still saving a comparison", () => {
    setup({ comparing: true });
    expect(screen.getByText("Your comparison is still being saved…")).toBeInTheDocument();
    expect(compareButton()).toBeDisabled();
  });
});

describe("ExplainPanel when the duck asks a question", () => {
  async function askedPanel(options: Options = {}) {
    ask.mockResolvedValueOnce(QUESTION);
    const spies = setup(options);
    await userEvent.click(compareButton());
    return spies;
  }

  it("shows the question about its concept and waits", async () => {
    const spies = await askedPanel();
    const section = screen.getByRole("region", { name: "The duck asks" });
    expect(section).toHaveTextContent("About Write-through");
    expect(section).toHaveTextContent("What happens on a write?");
    expect(spies.onCompare).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Compare with my materials" })).toBeNull();
  });

  it("leaves out the concept line when the question has no label", async () => {
    ask.mockResolvedValueOnce({ ...QUESTION, label: null });
    setup();
    await userEvent.click(compareButton());
    expect(screen.queryByText(/^About /)).toBeNull();
  });

  it("needs an answer before Answer and compare works", async () => {
    await askedPanel();
    const answerButton = screen.getByRole("button", { name: "Answer and compare" });
    expect(answerButton).toBeDisabled();
    await userEvent.type(screen.getByRole("textbox", { name: "Your answer" }), "   ");
    expect(answerButton).toBeDisabled();
  });

  it("sends the question and answer with the compare", async () => {
    const spies = await askedPanel();
    await userEvent.type(screen.getByRole("textbox", { name: "Your answer" }), "Memory updates too.");
    await userEvent.click(screen.getByRole("button", { name: "Answer and compare" }));
    expect(spies.onCompare).toHaveBeenCalledWith(5, ["n1"], DRAFT, {
      question: "What happens on a write?",
      answer: "Memory updates too.",
    });
    expect(spies.onCompared).toHaveBeenCalledWith(saved);
  });

  it("can skip the question and compare without an answer", async () => {
    const spies = await askedPanel();
    await userEvent.click(screen.getByRole("button", { name: "Skip the question" }));
    expect(spies.onCompare).toHaveBeenCalledWith(5, ["n1"], DRAFT, undefined);
  });

  it("changing the draft drops the question", async () => {
    await askedPanel();
    await userEvent.type(draftBox(), " More.");
    expect(screen.queryByRole("region", { name: "The duck asks" })).toBeNull();
    expect(compareButton()).toBeEnabled();
  });

  it("changing the concepts drops the question and the answer", async () => {
    await askedPanel();
    await userEvent.type(screen.getByRole("textbox", { name: "Your answer" }), "Draft answer");
    await userEvent.click(screen.getByRole("checkbox", { name: "Write-through" }));
    expect(screen.queryByRole("region", { name: "The duck asks" })).toBeNull();
    ask.mockResolvedValueOnce(QUESTION);
    await userEvent.click(compareButton());
    expect(screen.getByRole("textbox", { name: "Your answer" })).toHaveValue("");
  });

  it("locks the answer while the compare runs", async () => {
    await askedPanel({ onCompare: () => new Promise(() => {}) });
    await userEvent.click(screen.getByRole("button", { name: "Skip the question" }));
    expect(screen.getByRole("textbox", { name: "Your answer" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Skip the question" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "The duck is checking…" })).toBeDisabled();
  });
});

describe("ExplainPanel resets", () => {
  it("a new map drops the question and any error", async () => {
    ask.mockResolvedValueOnce(QUESTION);
    const panel = setup();
    await userEvent.click(compareButton());
    panel.change({ map: conceptMap(2, { id: 6 }) });
    expect(screen.queryByRole("region", { name: "The duck asks" })).toBeNull();
    expect(screen.getByText(/Using saved map #6/)).toBeInTheDocument();
  });

  it("new evidence drops an error", async () => {
    ask.mockRejectedValueOnce(new ApiError("Pick again.", 422));
    const panel = setup();
    await userEvent.click(compareButton());
    expect(screen.getByText("Pick again.")).toBeInTheDocument();
    panel.change({ evidenceRevision: 1 });
    expect(screen.queryByText("Pick again.")).toBeNull();
  });

  it("aborts a running question when the map changes and ignores its answer", async () => {
    let finish!: (value: FollowUp) => void;
    ask.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const panel = setup();
    await userEvent.click(compareButton());
    const signal = ask.mock.calls[0][3] as AbortSignal;
    panel.change({ map: conceptMap(2, { id: 6 }) });
    expect(signal.aborted).toBe(true);
    await act(async () => finish(QUESTION));
    expect(screen.queryByRole("region", { name: "The duck asks" })).toBeNull();
    expect(panel.onCompare).not.toHaveBeenCalled();
    expect(compareButton()).toBeEnabled();
  });

  it("ignores a compare that finishes after the map changed", async () => {
    let finish!: (value: Explanation) => void;
    const panel = setup({ onCompare: () => new Promise((resolve) => (finish = resolve)) });
    await userEvent.click(compareButton());
    panel.change({ map: conceptMap(2, { id: 6 }) });
    await act(async () => finish(saved));
    expect(panel.onCompared).not.toHaveBeenCalled();
  });
});
