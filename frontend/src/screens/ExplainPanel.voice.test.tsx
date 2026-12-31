// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type ConceptMap, type Explanation } from "../lib/api";
import { FakeSpeech } from "../test/fakeSpeech";
import ExplainPanel from "./ExplainPanel";

const map: ConceptMap = {
  id: 4,
  course_id: 1,
  created_at: "2026-12-07T10:00:00",
  node_count: 1,
  edge_count: 0,
  stale: false,
  removed_count: 0,
  nodes: [
    { id: "n1", label: "Cache", summary: "Fast storage.", confidence: 0.9, check_this: false, citations: [] },
  ],
  edges: [],
};

function Harness({
  initial = "",
  onCompare = vi.fn().mockResolvedValue(null),
}: {
  initial?: string;
  onCompare?: (...args: unknown[]) => Promise<Explanation | null>;
}) {
  const [draft, setDraft] = useState(initial);
  return (
    <>
      <ExplainPanel
        course={{ id: 1, name: "Systems", document_count: 1 }}
        draft={draft}
        onDraftChange={setDraft}
        onCompared={vi.fn()}
        comparing={false}
        onCompare={onCompare}
        onSessionExpired={vi.fn()}
        map={map}
        topic={["n1"]}
        onTopicChange={vi.fn()}
        onOpenMap={vi.fn()}
        evidenceRevision={0}
        loading={false}
      />
      <output aria-label="Saved draft">{draft}</output>
    </>
  );
}

const speak = () => screen.getByRole("button", { name: "Speak instead" });
const box = () => screen.getByRole("textbox", { name: "Your explanation" });

let uninstall = () => {};
beforeEach(() => {
  uninstall = FakeSpeech.install();
});
afterEach(() => {
  cleanup();
  uninstall();
  vi.restoreAllMocks();
});

describe("Explain by speaking", () => {
  it("shows no microphone option when the browser cannot recognize speech", () => {
    uninstall();
    render(<Harness />);
    expect(screen.queryByRole("button", { name: "Speak instead" })).not.toBeInTheDocument();
    expect(box()).toBeVisible();
  });

  it("says where the audio goes before the student starts", () => {
    render(<Harness />);
    expect(screen.getByText(/in Chrome, the audio goes to Google's speech service/)).toBeVisible();
    expect(screen.getByText(/Type or say what you remember/)).toBeVisible();
  });

  it("adds spoken words to what was typed and shows words still being heard", async () => {
    const user = userEvent.setup();
    render(<Harness initial="I typed this." />);
    await user.click(speak());
    expect(screen.getByRole("button", { name: "Stop speaking" })).toHaveAttribute("aria-pressed", "true");
    act(() => FakeSpeech.latest().say(["a cache keeps", false]));
    expect(screen.getByText(/^Listening…/)).toHaveTextContent("“a cache keeps”");
    expect(box()).toHaveValue("I typed this.");
    act(() => FakeSpeech.latest().say(["A cache keeps recent data close.", true]));
    expect(box()).toHaveValue("I typed this. A cache keeps recent data close.");
    act(() => FakeSpeech.latest().say(["It is fast.", true]));
    expect(box()).toHaveValue("I typed this. A cache keeps recent data close. It is fast.");
  });

  it("lets the student edit dictated text like typed text", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(speak());
    act(() => FakeSpeech.latest().say(["a cash keeps data", true]));
    await user.click(screen.getByRole("button", { name: "Stop speaking" }));
    await user.clear(box());
    await user.type(box(), "A cache keeps data.");
    expect(screen.getByLabelText("Saved draft")).toHaveTextContent("A cache keeps data.");
  });

  it("stops listening and returns to Speak instead", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(speak());
    await user.click(screen.getByRole("button", { name: "Stop speaking" }));
    expect(FakeSpeech.latest().stopped).toBe(true);
    expect(speak()).toHaveAttribute("aria-pressed", "false");
  });

  it("shows why speaking failed and lets the student try again", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(speak());
    act(() => FakeSpeech.latest().fail("not-allowed"));
    expect(screen.getByRole("alert")).toHaveTextContent("Microphone access is blocked");
    await user.click(speak());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(FakeSpeech.instances).toHaveLength(2);
  });

  it("stops listening before comparing, so late words do not change what was sent", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "askFollowUp").mockResolvedValue({ question: null, node_id: null, label: null });
    const onCompare = vi.fn().mockResolvedValue(null);
    render(<Harness onCompare={onCompare} />);
    await user.click(speak());
    act(() => FakeSpeech.latest().say(["A cache keeps recent data close to the processor.", true]));
    await user.click(screen.getByRole("button", { name: "Compare with my materials" }));
    expect(FakeSpeech.latest().stopped).toBe(true);
    expect(onCompare).toHaveBeenCalledWith(
      4, ["n1"], "A cache keeps recent data close to the processor.", undefined,
    );
  });

  it("turns the microphone off when the student leaves Explain", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<Harness />);
    await user.click(speak());
    const speech = FakeSpeech.latest();
    unmount();
    expect(speech.aborted).toBe(true);
  });
});
