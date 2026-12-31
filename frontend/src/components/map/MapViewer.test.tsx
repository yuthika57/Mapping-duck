// @vitest-environment jsdom
import { useState, type ComponentType, type ReactNode } from "react";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Edge, Node, Viewport } from "@xyflow/react";
import { api, type ConceptMap, type Explanation } from "../../lib/api";
import CompareResults from "../../screens/CompareResults";
import MapViewer from "./MapViewer";

type FlowInstance = {
  zoomIn: ReturnType<typeof vi.fn>;
  zoomOut: ReturnType<typeof vi.fn>;
  fitView: ReturnType<typeof vi.fn>;
  getViewport: () => Viewport;
  setViewport: ReturnType<typeof vi.fn>;
};
type FlowProps = {
  nodes: Node[];
  edges: Edge[];
  nodeTypes: Record<string, ComponentType<Record<string, unknown>>>;
  edgeTypes: Record<string, ComponentType<Record<string, unknown>>>;
  defaultViewport?: Viewport;
  fitView: boolean;
  onInit: (instance: FlowInstance) => void;
  onMoveEnd: (event: null, viewport: Viewport) => void;
};
type FlowMount = { props: FlowProps; instance: FlowInstance };

const mock = vi.hoisted(() => ({
  mounts: [] as FlowMount[],
  status: "ready" as "ready" | "pending" | "failed",
  geometry: 0,
  retry: vi.fn(),
}));

// Exercise the viewer's own cards and handlers without claiming jsdom layout QA.
vi.mock("@xyflow/react", async () => {
  const React = await import("react");
  return {
    Position: { Left: "left", Right: "right", Top: "top", Bottom: "bottom" },
    MarkerType: { ArrowClosed: "arrowclosed" },
    Background: () => null,
    Handle: () => null,
    BaseEdge: () => null,
    EdgeLabelRenderer: ({ children }: { children: ReactNode }) => children,
    getBezierPath: () => ["", 0, 0],
    useNodes: () => [],
    ReactFlow: function Flow(props: FlowProps) {
      const record = React.useRef<FlowMount | null>(null);
      if (!record.current) {
        record.current = {
          props,
          instance: {
            zoomIn: vi.fn(),
            zoomOut: vi.fn(),
            fitView: vi.fn(),
            getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
            setViewport: vi.fn(),
          },
        };
      }
      record.current.props = props;
      React.useEffect(() => {
        const mount = record.current!;
        mock.mounts.push(mount);
        mount.props.onInit(mount.instance);
      }, []);
      return (
        <div data-testid="flow">
          {props.nodes.map((node) => React.createElement(
            props.nodeTypes[node.type!], { key: node.id, ...node },
          ))}
          {props.edges.map((edge) => React.createElement(
            props.edgeTypes[edge.type!], { key: edge.id, ...edge },
          ))}
        </div>
      );
    },
  };
});

vi.mock("./useSpringLayout", () => ({
  useSpringLayout: (map: ConceptMap) => ({
    measureRef: { current: null },
    measurementNodes: map.nodes,
    ready: mock.status === "ready" ? {
      geometryKey: `${map.id}:${mock.geometry}`,
      positions: Object.fromEntries(map.nodes.map((node, i) => [node.id, { x: i * 400, y: i * 300 }])),
      sizes: Object.fromEntries(map.nodes.map((node) => [node.id, { width: 260, height: 280 }])),
    } : null,
    failed: mock.status === "failed",
    retry: mock.retry,
  }),
}));

const citation = {
  passage_id: "p1", location: "notes.txt, section 1", quote: "Reference evidence.",
};
const map: ConceptMap = {
  id: 9, course_id: 1, created_at: "2026-12-02", node_count: 3, edge_count: 2,
  stale: false, removed_count: 0,
  nodes: ["Root", "Leaf", "Other"].map((label, i) => ({
    id: `n${i + 1}`, label, summary: `${label} summary.`, confidence: 0.9,
    check_this: false, citations: [citation],
  })),
  edges: [
    { source: "n1", target: "n2", relation: "contains", confidence: 0.9,
      citations: [{ ...citation, quote: "Relationship evidence." }] },
    { source: "n3", target: "n2", relation: "shares", confidence: 0.9,
      citations: [citation] },
  ],
};

function Harness({ input = map, initialTopic = [], explain = () => undefined }: {
  input?: ConceptMap;
  initialTopic?: string[];
  explain?: (topic: string[]) => void;
}) {
  const [topic, setTopic] = useState(initialTopic);
  return <MapViewer map={input} topic={topic} onTopicChange={setTopic}
    onExplain={() => explain(topic)} onSessionExpired={() => undefined}
    evidenceRevision={0} />;
}

const button = (name: string) => screen.getByRole("button", { name });
const include = (label: string) => screen.getByRole("checkbox", {
  name: `Include ${label} in explanation`,
});
const latestFlow = () => mock.mounts[mock.mounts.length - 1];

beforeEach(() => {
  mock.mounts.length = 0;
  mock.status = "ready";
  mock.geometry = 0;
});
afterEach(cleanup);

describe("MapViewer read-only (a map shared with a viewer)", () => {
  it("hides Explain controls but still shows concepts and their sources", async () => {
    const user = userEvent.setup();
    const loader = vi.fn().mockResolvedValue({
      id: "p1", document_id: 1, unit: 1, location: citation.location,
      text: "Shared passage body.",
    });
    render(<MapViewer map={map} topic={[]} onTopicChange={vi.fn()}
      onExplain={vi.fn()} onSessionExpired={vi.fn()} evidenceRevision={0}
      readOnly loadPassage={loader} />);
    await user.click(button("Outline"));
    expect(screen.queryByRole("checkbox", { name: /^Include / })).not.toBeInTheDocument();
    expect(screen.queryByText(/concepts selected/)).not.toBeInTheDocument();
    await user.click(button("Inspect Leaf"));
    expect(screen.getByText("Leaf summary.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Explain this concept" })).not.toBeInTheDocument();
    await user.click(screen.getAllByRole("button", { name: "Read full passage 1" })[0]);
    expect(await screen.findByText("Shared passage body.")).toBeVisible();
    expect(loader).toHaveBeenCalledWith("p1", expect.any(AbortSignal));
  });
});

describe("MapViewer Spring interactions", () => {
  it("labels a collapsed Outline branch with how many concepts it hides", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(button("Outline"));
    expect(button("Collapse Root")).toHaveTextContent("−");
    await user.click(button("Collapse Root"));
    expect(button("Expand Root")).toHaveTextContent("+1 hidden");
    expect(button("Expand Root")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "Inspect Leaf" })).not.toBeInTheDocument();
    await user.click(button("Expand Root"));
    expect(button("Collapse Root")).toHaveTextContent("−");
    expect(button("Inspect Leaf")).toBeVisible();
  });
  it("shares inspection, topics, branch visibility and relationship sources in all three views", async () => {
    const user = userEvent.setup();
    const explain = vi.fn();
    render(<Harness explain={explain} />);
    // The map opens in Spring; this test starts from Graph.
    expect(button("Spring")).toHaveAttribute("aria-pressed", "true");
    await user.click(button("Graph"));
    expect(button("Graph")).toHaveAttribute("aria-pressed", "true");
    await user.click(button("Inspect Leaf"));
    expect(include("Leaf")).not.toBeChecked();
    expect(screen.getByText("Leaf summary.")).toBeVisible();
    await user.click(include("Leaf"));
    await user.click(button("Collapse Root"));
    expect(screen.queryByRole("button", { name: "Inspect Leaf" })).not.toBeInTheDocument();

    await user.click(button("Spring"));
    expect(button("Spring")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Leaf summary.")).toBeVisible();
    expect(screen.getByText(/1 of 3 concepts selected/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Inspect Leaf" })).not.toBeInTheDocument();
    await user.click(button("Expand Root"));
    expect(include("Leaf")).toBeChecked();
    expect(button("Inspect Leaf")).toHaveAttribute("aria-pressed", "true");
    await user.click(button("Inspect relationship: Root → contains → Leaf"));
    expect(screen.getByText("Relationship evidence.")).toBeVisible();

    await user.click(button("Outline"));
    expect(screen.getByText("Relationship evidence.")).toBeVisible();
    expect(include("Leaf")).toBeChecked();
    await user.click(button("Collapse Root"));
    await user.click(button("Reveal Leaf"));
    expect(button("Inspect Leaf")).toHaveAttribute("aria-pressed", "true");
    await user.click(button("Graph"));
    expect(include("Leaf")).toBeChecked();
    await user.click(button("Explain selected concepts"));
    expect(explain).toHaveBeenCalledWith(["n2"]);
  });

  it("explains the inspected concept from the source panel", async () => {
    const user = userEvent.setup();
    const explain = vi.fn();
    render(<Harness initialTopic={["n1", "n3"]} explain={explain} />);
    expect(screen.queryByRole("button", { name: "Explain this concept" })).not.toBeInTheDocument();
    await user.click(button("Inspect relationship: Root → contains → Leaf"));
    expect(screen.queryByRole("button", { name: "Explain this concept" })).not.toBeInTheDocument();
    await user.click(button("Inspect Leaf"));
    const sources = within(screen.getByRole("region", { name: "Map sources" }));
    await user.click(sources.getByRole("button", { name: "Explain this concept" }));
    expect(explain).toHaveBeenCalledOnce();
    // Only the inspected concept becomes the topic.
    expect(include("Leaf")).toBeChecked();
    expect(include("Root")).not.toBeChecked();
    expect(include("Other")).not.toBeChecked();
    expect(screen.getByText(/1 of 3 concepts selected/)).toBeVisible();
  });

  it("keeps the topic cap while inspection remains available in Spring", async () => {
    const user = userEvent.setup();
    const input = {
      ...map, node_count: 31, edge_count: 0, edges: [],
      nodes: Array.from({ length: 31 }, (_, i) => ({ ...map.nodes[0], id: `n${i}`, label: `Node ${i}` })),
    };
    render(<Harness input={input} initialTopic={input.nodes.slice(0, 30).map((n) => n.id)} />);
    await user.click(button("Spring"));
    expect(include("Node 30")).toBeDisabled();
    await user.click(button("Inspect Node 30"));
    expect(include("Node 30")).not.toBeChecked();
    await user.click(include("Node 0"));
    expect(include("Node 30")).toBeEnabled();
    await user.click(include("Node 30"));
    await user.click(button("Outline"));
    expect(include("Node 30")).toBeChecked();
    expect(include("Node 0")).toBeDisabled();
  });

  it("restores independent cameras and ignores callbacks from a previous canvas", async () => {
    const user = userEvent.setup();
    const view = render(<Harness />);
    await user.click(button("Graph")); // the map opens in Spring
    const graph = latestFlow();
    const graphCamera = { x: 100, y: 50, zoom: 0.7 };
    act(() => graph.props.onMoveEnd(null, graphCamera));
    await user.click(button("Spring"));
    const spring = latestFlow();
    expect(spring.props.defaultViewport).toBeUndefined();
    expect(spring.props.fitView).toBe(true);
    const springCamera = { x: -70, y: 230, zoom: 0.35 };
    act(() => spring.props.onMoveEnd(null, springCamera));
    act(() => {
      graph.props.onMoveEnd(null, { x: 999, y: 999, zoom: 2 });
      graph.props.onInit(graph.instance);
    });
    await user.click(button("Zoom in"));
    expect(spring.instance.zoomIn).toHaveBeenCalledTimes(1);
    expect(graph.instance.zoomIn).not.toHaveBeenCalled();
    await user.click(button("Outline"));
    await user.click(button("Graph"));
    expect(latestFlow().props.defaultViewport).toEqual(graphCamera);
    expect(latestFlow().props.fitView).toBe(false);
    await user.click(button("Spring"));
    expect(latestFlow().props.defaultViewport).toEqual(springCamera);
    expect(latestFlow().props.fitView).toBe(false);

    mock.geometry++;
    view.rerender(<Harness />);
    expect(latestFlow().props.defaultViewport).toBeUndefined();
    expect(latestFlow().props.fitView).toBe(true);
    await user.click(button("Graph"));
    expect(latestFlow().props.defaultViewport).toEqual(graphCamera);
  });

  it("keeps selection and recovery controls available during preparation and failure", async () => {
    const user = userEvent.setup();
    mock.status = "pending";
    render(<Harness />);
    await user.click(button("Graph")); // the map opens in Spring, still arranging
    await user.click(button("Inspect Root"));
    await user.click(include("Root"));
    await user.click(button("Spring"));
    expect(screen.getByText("Arranging map…")).toBeVisible();
    expect(screen.getByText("Root summary.")).toBeVisible();
    await user.click(button("Outline"));
    expect(include("Root")).toBeChecked();
    mock.status = "failed";
    await user.click(button("Spring"));
    expect(screen.getByText("Spring unavailable.")).toBeVisible();
    await user.click(button("Try again"));
    expect(mock.retry).toHaveBeenCalledTimes(1);
    await user.click(button("Use Graph"));
    expect(button("Graph")).toHaveAttribute("aria-pressed", "true");
    expect(include("Root")).toBeChecked();
    expect(button("Inspect Root")).toHaveAttribute("aria-pressed", "true");
  });
});

const result: Explanation = {
  id: 20, map_id: map.id, course_id: 1, created_at: "2026-12-02",
  text: "My explanation of Root.", topic: ["n1", "n2"], unjudged: [], changed_count: 0,
  counts: { correct: 0, incorrect: 1, missing: 1, not_covered: 0, unjudged: 0, disputed: 0 },
  flags: [
    { id: 30, node_id: "n1", label: "Root", status: "incorrect", reason: "Root correction.",
      citation: { ...citation, quote: "Hidden Root answer." }, student_quote: null,
      confidence: 0.9, disputed: false },
    { id: 31, node_id: "n2", label: "Leaf", status: "missing", reason: "Leaf correction.",
      citation: { ...citation, quote: "Hidden Leaf answer." }, student_quote: null,
      confidence: 0.9, disputed: false },
  ],
};

function Compare({ input = map }: { input?: ConceptMap }) {
  return <CompareResults course={{ id: 1, name: "Course", document_count: 1 }}
    result={result} map={input} evidenceRevision={0}
    onExplainAgain={() => undefined} onNextConcept={() => undefined}
    onSessionExpired={() => undefined} onFix={() => undefined} />;
}

describe("Spring in Compare", () => {
  it("keeps hint/reveal private, shares finding selection and does not request hints during view changes", async () => {
    const user = userEvent.setup();
    const hint = vi.spyOn(api, "getHint").mockResolvedValue({
      flag_id: 30, nudge: "Consider the direction.", location: null, source: "cached",
    });
    const before = JSON.stringify(result);
    render(<Compare />);
    await user.click(button("Spring"));
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Explain selected concepts" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Explain this concept" })).not.toBeInTheDocument();
    expect(screen.queryByText("Reference evidence.")).not.toBeInTheDocument();
    expect(screen.queryByText("Root correction.")).not.toBeInTheDocument();
    await user.click(button("Inspect relationship: Root → contains → Leaf"));
    expect(screen.queryByText("Relationship evidence.")).not.toBeInTheDocument();
    await user.click(button("Collapse Root"));
    const flags = within(screen.getByRole("list", { name: "Flags" }));
    await user.click(flags.getByRole("button", { name: "Leaf : Skipped" }));
    expect(button("Inspect Leaf (Skipped)")).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText(/Hidden Leaf answer/)).not.toBeInTheDocument();
    await user.click(button("Inspect Root (Contradicts your materials)"));
    expect(flags.getByRole("button", { name: "Root : Contradicts your materials" })).toHaveAttribute("aria-pressed", "true");
    await user.click(button("Outline"));
    await user.click(button("Graph"));
    expect(hint).not.toHaveBeenCalled();
    await user.click(button("Get a hint"));
    expect(await screen.findByText("Consider the direction.", { exact: false })).toBeVisible();
    await user.click(button("Spring"));
    expect(screen.queryByText(/Hidden Root answer/)).not.toBeInTheDocument();
    await user.click(button("Show the passage"));
    expect(screen.getByText(/Hidden Root answer/)).toBeVisible();
    await user.click(button("Outline"));
    await user.click(button("Spring"));
    expect(screen.getByText(/Hidden Root answer/)).toBeVisible();
    expect(hint).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).toBe(before);
  });

  it("keeps an older result off a different map even when node keys match", async () => {
    const user = userEvent.setup();
    const view = render(<Compare input={{ ...map, id: map.id + 1 }} />);
    expect(screen.queryByRole("button", { name: "Spring" })).not.toBeInTheDocument();
    expect(screen.getByText(/Select that map on the Map step/)).toBeVisible();
    view.rerender(<Compare input={map} />);
    await user.click(button("Spring"));
    expect(button("Inspect Root (Contradicts your materials)")).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText(/Hidden Root answer/)).not.toBeInTheDocument();
  });
});

describe("MapViewer Circle view", () => {
  it("offers Circle beside the other views and switches to it", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const views = within(screen.getByRole("group", { name: "Map view" }))
      .getAllByRole("button").map((b) => b.textContent);
    expect(views).toEqual(["Spring", "Graph", "Circle", "Outline"]);
    await user.click(button("Circle"));
    expect(button("Circle")).toHaveAttribute("aria-pressed", "true");
    expect(button("Spring")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByLabelText("Reference map circle")).toHaveAttribute("data-layout", "circle");
    expect(screen.getByRole("group", { name: "Circle controls" })).toBeVisible();
  });

  it("places every visible concept on one ring around the centre", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(button("Circle"));
    const { nodes } = latestFlow().props;
    expect(nodes.map((n) => n.id).sort()).toEqual(["n1", "n2", "n3"]);
    const radii = nodes.map((n) => Math.hypot(n.position.x + 110, n.position.y + 48));
    for (const r of radii) expect(r).toBeCloseTo(radii[0], 0);
    expect(radii[0]).toBeGreaterThan(0);
  });

  it("connects wires on the facing sides of the cards", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(button("Circle"));
    for (const e of latestFlow().props.edges) {
      expect(e.sourceHandle).toMatch(/^out-(left|right|top|bottom)$/);
      expect(e.targetHandle).toMatch(/^in-(left|right|top|bottom)$/);
    }
  });

  it("keeps inspection, topics and collapsing working in Circle", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(button("Circle"));
    await user.click(button("Inspect Leaf"));
    expect(screen.getByText("Leaf summary.")).toBeVisible();
    await user.click(include("Leaf"));
    expect(screen.getByText(/1 of 3 concepts selected/)).toBeVisible();
    await user.click(button("Collapse Root"));
    expect(screen.queryByRole("button", { name: "Inspect Leaf" })).not.toBeInTheDocument();
    expect(latestFlow().props.nodes.map((n) => n.id).sort()).toEqual(["n1", "n3"]);
    await user.click(button("Expand all"));
    expect(button("Inspect Leaf")).toBeVisible();
    await user.click(button("Graph"));
    expect(include("Leaf")).toBeChecked();
  });

  it("does not wait for Spring to arrange the map", async () => {
    mock.status = "pending";
    const user = userEvent.setup();
    render(<Harness />);
    expect(screen.getByText("Arranging map…")).toBeVisible();
    await user.click(button("Circle"));
    expect(screen.queryByText("Arranging map…")).not.toBeInTheDocument();
    expect(button("Inspect Root")).toBeVisible();
  });
});
