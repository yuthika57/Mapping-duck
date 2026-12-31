// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type ConceptMap, type Explanation, type FlagStatus } from "../lib/api";
import CompareResults from "./CompareResults";

// Canvas geometry is verified in Chrome. Here, expose the real concept renderer
// and callbacks without jsdom pretending to measure or run a worker.
vi.mock("@xyflow/react", async (importOriginal) => ({
  ...await importOriginal<typeof import("@xyflow/react")>(),
  Handle: () => null,
  Background: () => null,
  ReactFlow: ({ nodes, nodeTypes }: {
    nodes: { id: string; type: string; data: Record<string, unknown> }[];
    nodeTypes: Record<string, ComponentType<{ data: Record<string, unknown> }>>;
  }) => <div>{nodes.map((node) => {
    const Node = nodeTypes[node.type];
    return <Node key={node.id} data={node.data} />;
  })}</div>,
}));
vi.mock("../components/map/useSpringLayout", () => ({
  useSpringLayout: (map: ConceptMap) => ({
    measureRef: { current: null }, measurementNodes: [], failed: false, retry: vi.fn(),
    ready: { geometryKey: `map-${map.id}`, positions: Object.fromEntries(
      map.nodes.map((node, index) => [node.id, { x: index * 300, y: 0 }]),
    ), sizes: Object.fromEntries(map.nodes.map((node) => [node.id, { width: 260, height: 300 }])) },
  }),
}));

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const citation = { passage_id: "p1", location: "synthetic.txt", quote: "The private reference answer." };
const statuses: FlagStatus[] = ["incorrect", "correct", "missing", "not_covered"];
const labels = ["Wrong", "Right", "Skipped", "Uncovered", "Unjudged", "Outside"];
const map: ConceptMap = {
  id: 5, course_id: 1, created_at: "2026-12-02T12:00:00", stale: false,
  node_count: 6, edge_count: 1, removed_count: 0,
  nodes: labels.map((label, index) => ({ id: `n${index + 1}`, label,
    summary: "A private summary.", check_this: index === 4, confidence: 0.9, citations: [citation] })),
  edges: [{ source: "n1", target: "n2", relation: "links to", confidence: 0.9, citations: [citation] }],
};
const result: Explanation = {
  id: 7, map_id: 5, course_id: 1, created_at: map.created_at,
  text: "My longer explanation contains an incorrect claim.", topic: ["n1", "n2", "n3", "n4", "n5"],
  unjudged: ["n5"], changed_count: 0,
  counts: { correct: 1, incorrect: 1, missing: 1, not_covered: 1, unjudged: 1, disputed: 0 },
  flags: statuses.map((status, index) => ({ id: index + 1, node_id: `n${index + 1}`,
    label: labels[index], status, reason: `Reason for ${labels[index]}.`,
    student_quote: status === "incorrect" ? "an incorrect claim" : null,
    confidence: 0.9, disputed: false, citation: status === "not_covered" ? null : citation })),
};
function renderComparison(selectedMap: ConceptMap | null = map, onFix = vi.fn()) {
  return render(<CompareResults course={{ id: 1, name: "Synthetic", document_count: 1 }}
    map={selectedMap} result={structuredClone(result)} evidenceRevision={0}
    onExplainAgain={vi.fn()} onNextConcept={vi.fn()} onSessionExpired={vi.fn()} onFix={onFix} />);
}

describe("Spring shares Compare interactions", () => {
  it("presents disputed flags neutrally in all views while retaining separate check-this and unjudged states", async () => {
    const user = userEvent.setup();
    const disputed = structuredClone(result);
    disputed.flags[0].disputed = true;
    disputed.counts.incorrect = 0;
    disputed.counts.disputed = 1;
    const flaggedMap = structuredClone(map);
    flaggedMap.nodes[0].check_this = true;
    const hint = vi.spyOn(api, "getHint");
    const { container } = render(<CompareResults
      course={{ id: 1, name: "Synthetic", document_count: 1 }} map={flaggedMap}
      result={disputed} evidenceRevision={0} onExplainAgain={vi.fn()}
      onNextConcept={vi.fn()} onSessionExpired={vi.fn()} onFix={vi.fn()} onDispute={vi.fn()} />);
    await user.click(within(screen.getByRole("list", { name: "Flags" })).getByRole("button", { name: "Wrong : Disputed" }));
    for (const mode of ["Graph", "Spring", "Outline", "Graph"]) {
      await user.click(screen.getByRole("button", { name: mode }));
      const inspect = screen.getByRole("button", { name: "Inspect Wrong (Disputed)" });
      expect(inspect).toHaveAttribute("aria-pressed", "true");
      const card = inspect.closest(".map-concept, .map-outline-concept");
      expect(card).toHaveTextContent("Check this");
      expect(card?.className).toContain("--disputed");
      expect(card?.className).not.toContain("--incorrect");
      expect(screen.getByRole("button", { name: "Inspect Unjudged (Not checked)" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Inspect Outside" })).toBeInTheDocument();
      expect(screen.getByRole("region", { name: "Selected finding" })).not.toHaveTextContent(citation.quote);
      expect(screen.queryByRole("button", { name: "Get a hint" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Fix this concept" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Dispute this flag" })).not.toBeInTheDocument();
      expect(container.querySelector(".map-sources")).toBeNull();
    }
    await user.click(screen.getByRole("button", { name: "Inspect Outside" }));
    expect(screen.getByRole("region", { name: "Selected finding" })).toHaveTextContent("This reference concept was outside the comparison topic.");
    expect(screen.getByRole("region", { name: "Selected finding" })).not.toHaveTextContent("could not check");
    await user.click(screen.getByRole("button", { name: "Inspect Unjudged (Not checked)" }));
    expect(screen.getByRole("region", { name: "Selected finding" })).toHaveTextContent("could not check");
    expect(hint).not.toHaveBeenCalled();
  });

  it("never overlays matching node keys from a different saved map", () => {
    renderComparison({ ...map, id: 6 });
    expect(screen.queryByRole("group", { name: "Map view" })).not.toBeInTheDocument();
    expect(screen.getByText(/This explanation was checked against map #5/)).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Flags" })).toBeInTheDocument();
  });

  it("keeps flags, neutral nodes, read-only controls and hidden answers in all three views", async () => {
    const user = userEvent.setup();
    const hint = vi.spyOn(api, "getHint");
    const { container } = renderComparison();
    for (const mode of ["Graph", "Spring", "Outline", "Graph"]) {
      await user.click(screen.getByRole("button", { name: mode }));
      for (const name of ["Wrong (Contradicts your materials)", "Right (Correct)", "Skipped (Skipped)",
        "Uncovered (Not covered)", "Unjudged (Not checked)", "Outside"]) {
        expect(screen.getByRole("button", { name: `Inspect ${name}` })).toBeInTheDocument();
      }
      expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Explain selected concepts" })).not.toBeInTheDocument();
      expect(container.querySelector(".map-sources")).toBeNull();
      const feedback = screen.getByRole("region", { name: "Selected finding" });
      expect(feedback).not.toHaveTextContent("Reason for Wrong.");
      expect(feedback).not.toHaveTextContent(citation.quote);
      expect(screen.getByRole("button", { name: "Inspect Wrong (Contradicts your materials)" })).toHaveAttribute("aria-pressed", "true");
    }
    expect(hint).not.toHaveBeenCalled();
  });

  it("reveals collapsed sidebar targets and synchronizes node selection across views", async () => {
    const user = userEvent.setup();
    renderComparison();
    for (const mode of ["Graph", "Spring", "Outline"]) {
      await user.click(screen.getByRole("button", { name: mode }));
      await user.click(screen.getByRole("button", { name: "Inspect Wrong (Contradicts your materials)" }));
      await user.click(screen.getByRole("button", { name: "Collapse Wrong" }));
      expect(screen.queryByRole("button", { name: "Inspect Right (Correct)" })).not.toBeInTheDocument();
      await user.click(within(screen.getByRole("list", { name: "Flags" })).getByRole("button", { name: "Right : Correct" }));
      expect(screen.getByRole("button", { name: "Inspect Right (Correct)" })).toHaveAttribute("aria-pressed", "true");
      await user.click(screen.getByRole("button", { name: "Inspect Wrong (Contradicts your materials)" }));
      expect(within(screen.getByRole("list", { name: "Flags" })).getByRole("button", { name: "Wrong : Contradicts your materials" })).toHaveAttribute("aria-pressed", "true");
    }
  });

  it("requests a hint only explicitly and retains its hidden/revealed state across layout changes", async () => {
    const user = userEvent.setup();
    const onFix = vi.fn();
    const hint = vi.spyOn(api, "getHint").mockResolvedValue({ flag_id: 1,
      nudge: "Think about your claim again.", location: "synthetic.txt", source: "model" });
    renderComparison(map, onFix);
    await user.click(screen.getByRole("button", { name: "Get a hint" }));
    await screen.findByRole("button", { name: "Show the passage" });
    for (const mode of ["Spring", "Outline", "Graph"]) {
      await user.click(screen.getByRole("button", { name: mode }));
      const feedback = screen.getByRole("region", { name: "Selected finding" });
      expect(feedback).toHaveTextContent("Think about your claim again.");
      expect(feedback).not.toHaveTextContent(citation.quote);
      expect(screen.getByRole("button", { name: "Fix this concept" })).toBeVisible();
    }
    await user.click(screen.getByRole("button", { name: "Show the passage" }));
    for (const mode of ["Spring", "Outline", "Graph"]) {
      await user.click(screen.getByRole("button", { name: mode }));
      expect(screen.getByRole("region", { name: "Selected finding" })).toHaveTextContent(citation.quote);
      await user.click(screen.getByRole("button", { name: "Fix this concept" }));
      expect(onFix).toHaveBeenLastCalledWith(expect.objectContaining({
        courseId: 1, mapId: 5, nodeId: "n1", explanationId: 7, origin: "compare",
      }));
    }
    expect(hint).toHaveBeenCalledExactlyOnceWith(1, expect.any(AbortSignal));
  });
});
