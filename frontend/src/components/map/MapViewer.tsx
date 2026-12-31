import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  getBezierPath,
  useNodes,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
  type ReactFlowInstance,
  type Viewport,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  MAX_TOPIC_NODES,
  type ConceptMap,
  type FlagStatus,
  type MapNode,
} from "../../lib/api";
import { Button } from "../ui";
import {
  buildForest,
  descendants,
  layoutForest,
  revealAncestors,
  visibleConcepts,
  type NavigationEdge,
} from "./adapter";
import { circleHandles, layoutCircle } from "./circleLayout";
import { placeLabel } from "./labelPlacement";
import SourcePanel, { type PassageLoader } from "./SourcePanel";
import { useSpringLayout } from "./useSpringLayout";
import "./map.css";

type Selection = { kind: "node" | "edge"; id: string } | null;
type MapView = "graph" | "spring" | "circle" | "outline";
type CanvasView = Exclude<MapView, "outline">;

/** Compare overlay: a node's flag from one explanation. "unjudged" is a
 * topic node the duck could not check (shown neutral, never gray). */
export type OverlayStatus = FlagStatus | "unjudged" | "disputed";
export const OVERLAY_LABEL: Record<OverlayStatus, string> = {
  correct: "Correct",
  incorrect: "Contradicts your materials",
  missing: "Skipped",
  not_covered: "Not covered",
  unjudged: "Not checked",
  disputed: "Disputed",
};

function overlayClass(base: string, status: OverlayStatus | undefined) {
  return status ? ` ${base}--flag ${base}--${status}` : "";
}

function overlayName(label: string, status: OverlayStatus | undefined) {
  return status ? `${label} (${OVERLAY_LABEL[status]})` : label;
}

function OverlayBadge({ status }: { status: OverlayStatus | undefined }) {
  if (!status) return null;
  return (
    <span className={`map-flag map-flag--${status}`}>
      {OVERLAY_LABEL[status]}
    </span>
  );
}
type ConceptData = {
  concept: MapNode;
  inspected: boolean;
  included: boolean;
  disabled: boolean;
  hiddenCount: number;
  hasChildren: boolean;
  collapsed: boolean;
  flag?: OverlayStatus;
  readOnly: boolean;
  springSize?: { width: number; height: number };
  /** Spring and Circle wires can reach a card from any side. */
  fourSides: boolean;
  inspect: () => void;
  toggleTopic: () => void;
  toggleBranch: () => void;
  /** Hovering or focusing a card highlights its relationships. */
  setActive: (on: boolean) => void;
};
type ConceptFlowNode = Node<ConceptData, "concept">;
type RelationFlowEdge = Edge<
  {
    inspect: () => void;
    offset: number;
    title: string;
    loopLift?: number;
    /** Touches the hovered/focused card, or is the inspected relationship. */
    active?: boolean;
  },
  "relation"
>;

function ConceptNode({ data }: NodeProps<ConceptFlowNode>) {
  return (
    <div
      className={`map-concept${data.concept.check_this ? " map-concept--uncertain" : ""}${data.inspected ? " map-concept--inspected" : ""}${overlayClass("map-concept", data.flag)}`}
      style={data.springSize && { minHeight: data.springSize.height }}
      onPointerEnter={() => data.setActive(true)}
      onPointerLeave={() => data.setActive(false)}
      onFocus={() => data.setActive(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) data.setActive(false);
      }}
    >
      {data.fourSides ? (
        [Position.Left, Position.Right, Position.Top, Position.Bottom].map((position) => (
          <Handle key={`in-${position}`} id={`in-${position}`} type="target" position={position} isConnectable={false} />
        ))
      ) : <Handle type="target" position={Position.Left} isConnectable={false} />}
      <div className="map-concept-top">
        <button
          type="button"
          className="map-concept-label nodrag nopan"
          aria-label={`Inspect ${overlayName(data.concept.label, data.flag)}`}
          aria-pressed={data.inspected}
          onClick={data.inspect}
        >
          {data.concept.label}
        </button>
        {data.hasChildren && (
          <button
            type="button"
            className="map-branch nodrag nopan"
            aria-expanded={!data.collapsed}
            aria-label={`${data.collapsed ? "Expand" : "Collapse"} ${data.concept.label}`}
            title={data.collapsed ? `${data.hiddenCount} hidden` : "Collapse branch"}
            onClick={data.toggleBranch}
          >
            {data.collapsed ? `+${data.hiddenCount}` : "−"}
          </button>
        )}
      </div>
      {(data.flag || data.concept.check_this) && (
        <div className="map-concept-badges">
          <OverlayBadge status={data.flag} />
          {data.concept.check_this && <span className="map-check">Check this</span>}
        </div>
      )}
      {!data.readOnly && (
        <label className="map-topic nodrag nopan">
          <input
            type="checkbox"
            checked={data.included}
            disabled={data.disabled}
            onChange={data.toggleTopic}
            aria-label={`Include ${data.concept.label} in explanation`}
          />{" "}
          Explain
        </label>
      )}
      {data.fourSides ? (
        [Position.Left, Position.Right, Position.Top, Position.Bottom].map((position) => (
          <Handle key={`out-${position}`} id={`out-${position}`} type="source" position={position} isConnectable={false} />
        ))
      ) : <Handle type="source" position={Position.Right} isConnectable={false} />}
    </div>
  );
}

function RelationEdge(props: EdgeProps<RelationFlowEdge>) {
  const offset = props.data?.offset ?? 0;
  const nodes = useNodes();
  const labelRef = useRef<HTMLButtonElement>(null);
  const [labelSize, setLabelSize] = useState({ width: 90, height: 22 });
  useLayoutEffect(() => {
    const el = labelRef.current;
    if (!el || !el.offsetWidth) return;
    if (el.offsetWidth !== labelSize.width || el.offsetHeight !== labelSize.height)
      setLabelSize({ width: el.offsetWidth, height: el.offsetHeight });
  });
  let [path, labelX, labelY] = getBezierPath({
    ...props,
    curvature: 0.25 + Math.abs(offset) / 100,
  });
  if (props.source === props.target) {
    const lift = props.data?.loopLift ?? 155 + Math.abs(offset);
    const top = props.sourceY - lift;
    path = `M ${props.sourceX},${props.sourceY} C ${props.sourceX + 100},${top} ${props.targetX - 100},${top} ${props.targetX},${props.targetY}`;
    labelX = (props.sourceX + props.targetX) / 2;
    if (props.data?.loopLift !== undefined) {
      // A cubic with these control points rises by 3/4 of their lift. Keep
      // Spring loops outside even tall cards; offset labels along the loop.
      labelX += offset;
      labelY = props.sourceY - 0.75 * lift - 20 - offset;
    } else labelY = top + 30;
    labelY += offset;
  } else {
    // Slide the label along its curve until it clears every concept card.
    const cards = nodes.flatMap((node) => node.measured?.width && node.measured.height
      ? [{ ...node.position, width: node.measured.width, height: node.measured.height }]
      : []);
    ({ x: labelX, y: labelY } = placeLabel(path, { x: labelX, y: labelY }, labelSize, cards, offset));
  }
  return (
    <>
      <BaseEdge
        path={path}
        markerEnd={props.markerEnd}
        style={props.style}
        interactionWidth={24}
      />
      <EdgeLabelRenderer>
        <button
          ref={labelRef}
          type="button"
          className={`map-relation-label nodrag nopan${props.data?.active ? " map-relation-label--active" : ""}`}
          data-edge-id={props.id}
          aria-label={props.data?.title}
          style={{
            transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
          }}
          onClick={props.data?.inspect}
        >
          {props.label}
        </button>
      </EdgeLabelRenderer>
    </>
  );
}

const nodeTypes = { concept: ConceptNode };
const edgeTypes = { relation: RelationEdge };

export default function MapViewer({
  map,
  topic,
  onTopicChange,
  onExplain,
  onSessionExpired,
  evidenceRevision,
  flags,
  inspectedId,
  onInspect,
  readOnly: viewOnly = false,
  loadPassage,
}: {
  map: ConceptMap;
  topic: string[];
  onTopicChange: (keys: string[]) => void;
  onExplain: () => void;
  onSessionExpired: () => void;
  evidenceRevision: number;
  /** Compare overlay by node id. When given, the map is read-only: no topic
   * checkboxes or explain toolbar, just colors and sources. */
  flags?: Partial<Record<string, OverlayStatus>>;
  /** Compare: the concept the parent is showing. With onInspect, inspecting a
   * concept reports it to the parent, which shows its details instead of the
   * built-in source panel. */
  inspectedId?: string | null;
  onInspect?: (id: string) => void;
  /** A map shared with a viewer: no topic checkboxes or explain toolbar,
   * and no compare colors either. */
  readOnly?: boolean;
  /** How the source panel reads full passages (a shared map has its own route). */
  loadPassage?: PassageLoader;
}) {
  const readOnly = !!flags || viewOnly;
  const forest = useMemo(() => buildForest(map), [map]);
  const graphPositions = useMemo(() => layoutForest(forest), [forest]);
  const [view, setView] = useState<MapView>("spring");
  const spring = useSpringLayout(map, view === "spring", evidenceRevision);
  const canvasView: CanvasView = view === "outline" ? "graph" : view;
  const [selection, setSelection] = useState<Selection>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const visible = useMemo(
    () => visibleConcepts(forest, collapsed),
    [forest, collapsed],
  );
  const circlePositions = useMemo(() => layoutCircle(forest, visible), [forest, visible]);
  const canvasKey = view === "spring"
    ? spring.ready?.geometryKey ?? "pending"
    : JSON.stringify([
      map.course_id,
      map.id,
      [...(view === "circle" ? circlePositions : graphPositions)],
    ]);
  const canvasToken = useMemo(() => ({}), [view, canvasKey]);
  const activeCanvas = useRef(canvasToken);
  activeCanvas.current = canvasToken;
  const [activeId, setActiveId] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const viewports = useRef<Partial<Record<CanvasView, { key: string; value: Viewport }>>>({});
  const viewport = viewports.current[canvasView]?.key === canvasKey
    ? viewports.current[canvasView]?.value : undefined;
  const [flowState, setFlow] = useState<{ token: object; instance: ReactFlowInstance<
    ConceptFlowNode,
    RelationFlowEdge
  > } | null>(null);
  const flow = flowState?.token === canvasToken ? flowState.instance : null;
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const moved = useRef(false);
  useEffect(() => {
    // A gesture may leave the canvas before release. Observe its completion
    // there too, so the next deliberate press starts a fresh gesture.
    const move = (event: globalThis.PointerEvent) => {
      const start = pointers.current.get(event.pointerId);
      if (
        start &&
        Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5
      )
        moved.current = true;
    };
    const finish = (event: globalThis.PointerEvent) => {
      move(event);
      pointers.current.delete(event.pointerId);
    };
    const cancel = (event: globalThis.PointerEvent) => {
      pointers.current.delete(event.pointerId);
      moved.current = true;
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", finish, true);
    window.addEventListener("pointercancel", cancel, true);
    return () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", finish, true);
      window.removeEventListener("pointercancel", cancel, true);
    };
  }, []);
  const selectedNode =
    selection?.kind === "node" ? forest.byId.get(selection.id) : undefined;
  const selectedEdge =
    selection?.kind === "edge"
      ? forest.edges.find((edge) => edge.id === selection.id)
      : undefined;

  function inspect(id: string) {
    setCollapsed((value) => revealAncestors(forest, value, id));
    setSelection({ kind: "node", id });
    onInspect?.(id);
  }
  // Follow the parent's choice (for example a finding picked in the sidebar).
  useEffect(() => {
    if (!inspectedId || !forest.byId.has(inspectedId)) return;
    setCollapsed((value) => revealAncestors(forest, value, inspectedId));
    setSelection({ kind: "node", id: inspectedId });
  }, [inspectedId, forest]);
  function toggleTopic(id: string) {
    if (topic.includes(id)) onTopicChange(topic.filter((key) => key !== id));
    else if (topic.length < MAX_TOPIC_NODES) onTopicChange([...topic, id]);
  }
  function toggleBranch(id: string) {
    setCollapsed((value) => {
      const next = new Set(value);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    if (!pointers.current.size) moved.current = false;
    pointers.current.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
    });
    if (pointers.current.size > 1) moved.current = true;
  }
  function pointerMove(event: PointerEvent<HTMLDivElement>) {
    const start = pointers.current.get(event.pointerId);
    if (
      start &&
      Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5
    )
      moved.current = true;
  }

  const nodes: ConceptFlowNode[] = forest.nodes
    .filter((node) => visible.has(node.id))
    .map((concept) => ({
      id: concept.id,
      type: "concept",
      position: view === "spring" && spring.ready
        ? spring.ready.positions[concept.id]
        : view === "circle"
          ? circlePositions.get(concept.id)!
          : graphPositions.get(concept.id)!,
      data: {
        concept,
        inspected: selectedNode?.id === concept.id,
        included: topic.includes(concept.id),
        disabled:
          topic.length >= MAX_TOPIC_NODES && !topic.includes(concept.id),
        hiddenCount: descendants(forest, concept.id).length,
        hasChildren: !!forest.children.get(concept.id)?.length,
        collapsed: collapsed.has(concept.id),
        flag: flags?.[concept.id],
        readOnly,
        springSize: view === "spring" ? spring.ready?.sizes[concept.id] : undefined,
        fourSides: view === "spring" || view === "circle",
        inspect: () => inspect(concept.id),
        toggleTopic: () => toggleTopic(concept.id),
        toggleBranch: () => toggleBranch(concept.id),
        setActive: (on: boolean) =>
          setActiveId((current) => (on ? concept.id : current === concept.id ? null : current)),
      },
    }));
  const parallelGroups = new Map<string, NavigationEdge[]>();
  const pairKey = (edge: NavigationEdge) => JSON.stringify(
    view === "spring" || view === "circle"
      ? [edge.source, edge.target].sort() : [edge.source, edge.target],
  );
  forest.edges.forEach((edge) => {
    const key = pairKey(edge);
    parallelGroups.set(key, [...(parallelGroups.get(key) ?? []), edge]);
  });
  const edges: RelationFlowEdge[] = forest.edges
    .filter((edge) => visible.has(edge.source) && visible.has(edge.target))
    .map((edge) => {
      const group = parallelGroups.get(pairKey(edge))!;
      const offset = (group.indexOf(edge) - (group.length - 1) / 2) * 42;
      let sourceHandle: string | undefined;
      let targetHandle: string | undefined;
      if (view === "spring" && spring.ready) {
        const source = spring.ready.positions[edge.source];
        const target = spring.ready.positions[edge.target];
        const sourceSize = spring.ready.sizes[edge.source];
        const targetSize = spring.ready.sizes[edge.target];
        const dx = target.x + targetSize.width / 2 - source.x - sourceSize.width / 2;
        const dy = target.y + targetSize.height / 2 - source.y - sourceSize.height / 2;
        const horizontal = edge.source === edge.target || Math.abs(dx) >= Math.abs(dy);
        sourceHandle = `out-${horizontal ? (dx >= 0 ? "right" : "left") : (dy >= 0 ? "bottom" : "top")}`;
        targetHandle = `in-${horizontal ? (dx >= 0 ? "left" : "right") : (dy >= 0 ? "top" : "bottom")}`;
      } else if (view === "circle") {
        ({ sourceHandle, targetHandle } = circleHandles(
          circlePositions.get(edge.source)!,
          circlePositions.get(edge.target)!,
          edge.source === edge.target,
        ));
      }
      const inspected = selectedEdge?.id === edge.id;
      const active = inspected || activeId === edge.source || activeId === edge.target;
      const color = active ? "var(--map-wire-active)" : "var(--map-wire)";
      return {
        ...edge,
        sourceHandle,
        targetHandle,
        type: "relation",
        label: edge.relation,
        markerEnd: { type: MarkerType.ArrowClosed, color },
        style: { stroke: color, strokeWidth: inspected ? 3 : active ? 2.5 : 1.6 },
        data: {
          active,
          offset,
          loopLift: view === "spring" && spring.ready && edge.source === edge.target
            ? (spring.ready.sizes[edge.source].height / 2 + 90 + group.indexOf(edge) * 42) * 4 / 3
            : undefined,
          title: `Inspect relationship: ${forest.byId.get(edge.source)!.label} → ${edge.relation} → ${forest.byId.get(edge.target)!.label}`,
          inspect: () => setSelection({ kind: "edge", id: edge.id }),
        },
      };
    });

  function outlineNode(id: string) {
    const concept = forest.byId.get(id)!;
    const children = forest.children.get(id)!;
    const crossLinks = forest.outgoing.get(id)!.filter((edge) => !edge.tree);
    return (
      <li key={id}>
        <div
          className={`map-outline-concept${concept.check_this ? " map-outline-concept--uncertain" : ""}${overlayClass("map-outline-concept", flags?.[id])}`}
        >
          {children.length ? (
            <button
              type="button"
              className="map-outline-toggle"
              aria-expanded={!collapsed.has(id)}
              aria-label={`${collapsed.has(id) ? "Expand" : "Collapse"} ${concept.label}`}
              title={
                collapsed.has(id)
                  ? `${descendants(forest, id).length} hidden`
                  : "Collapse branch"
              }
              onClick={() => toggleBranch(id)}
            >
              {collapsed.has(id)
                ? `+${descendants(forest, id).length} hidden`
                : "−"}
            </button>
          ) : (
            <span className="map-outline-toggle" aria-hidden="true" />
          )}
          <Button
            variant="ghost"
            className="map-outline-name"
            aria-label={`Inspect ${overlayName(concept.label, flags?.[id])}`}
            aria-pressed={selectedNode?.id === id}
            onClick={() => inspect(id)}
          >
            {concept.label}
          </Button>
          <OverlayBadge status={flags?.[id]} />
          {concept.check_this && <span className="map-check">Check this</span>}
          {!readOnly && (
            <label className="map-topic">
              <input
                type="checkbox"
                aria-label={`Include ${concept.label} in explanation`}
                checked={topic.includes(id)}
                disabled={
                  topic.length >= MAX_TOPIC_NODES && !topic.includes(id)
                }
                onChange={() => toggleTopic(id)}
              />{" "}
              Explain
            </label>
          )}
        </div>
        {!collapsed.has(id) && !!children.length && (
          <ul>
            {children.map((edge) => (
              <li key={edge.id} className="map-outline-branch">
                <button
                  type="button"
                  className="map-outline-relation"
                  aria-label={`Inspect relationship: ${concept.label} → ${edge.relation} → ${forest.byId.get(edge.target)!.label}`}
                  onClick={() => setSelection({ kind: "edge", id: edge.id })}
                >
                  {concept.label} → {edge.relation} →{" "}
                  {forest.byId.get(edge.target)!.label}
                </button>
                <ul>{outlineNode(edge.target)}</ul>
              </li>
            ))}
          </ul>
        )}
        {!!crossLinks.length && (
          <ul className="map-cross-links">
            {crossLinks.map((edge) => (
              <li key={edge.id}>
                <button
                  type="button"
                  className="map-outline-relation"
                  aria-label={`Inspect relationship: ${concept.label} → ${edge.relation} → ${forest.byId.get(edge.target)!.label}`}
                  onClick={() => setSelection({ kind: "edge", id: edge.id })}
                >
                  {concept.label} → {edge.relation} →{" "}
                  {forest.byId.get(edge.target)!.label}
                </button>
                <Button variant="ghost" onClick={() => inspect(edge.target)}>
                  Reveal {forest.byId.get(edge.target)!.label}
                </Button>
                <span className="muted small">Cross-link</span>
              </li>
            ))}
          </ul>
        )}
      </li>
    );
  }

  return (
    <div className="map-viewer stack">
      <div
        className={`map-composition${onInspect ? " map-composition--solo" : ""}`}
      >
        <div className="map-frame">
          <div className="map-view-toolbar">
            <div className="map-mode" role="group" aria-label="Map view">
              {(["spring", "graph", "circle", "outline"] as const).map((name) => (
                <button
                  key={name}
                  type="button"
                  aria-pressed={view === name}
                  onClick={() => setView(name)}
                >
                  {name[0].toUpperCase() + name.slice(1)}
                </button>
              ))}
            </div>
            <div className="map-tools">
              <span className="map-count">
                {visible.size} of {map.nodes.length} concepts visible
              </span>
              <button
                type="button"
                className="map-quiet"
                disabled={collapsed.size === 0}
                onClick={() => setCollapsed(new Set())}
              >
                Expand all
              </button>
            </div>
          </div>
          <div className="map-main">
            {view === "spring" && (!spring.ready || spring.failed) ? (
              <div className="map-layout-status" role="status">
                {spring.failed ? (
                  <>
                    <p>Spring unavailable.</p>
                    <div className="button-row">
                      <Button variant="secondary" onClick={spring.retry}>Try again</Button>
                      <Button variant="secondary" onClick={() => setView("graph")}>Use Graph</Button>
                    </div>
                  </>
                ) : <p>Arranging map…</p>}
              </div>
            ) : view !== "outline" ? (
              <>
                <div
                  className="map-canvas"
                  aria-label={`Reference map ${view}`}
                  data-layout={view}
                  onFocusCapture={(event) => {
                    const target = event.target;
                    if (
                      !flow ||
                      !(target instanceof HTMLElement) ||
                      !target.matches(":focus-visible")
                    )
                      return;
                    const bounds = event.currentTarget.getBoundingClientRect();
                    const focused = target.getBoundingClientRect();
                    const dx =
                      focused.left < bounds.left + 12
                        ? bounds.left + 12 - focused.left
                        : focused.right > bounds.right - 12
                          ? bounds.right - 12 - focused.right
                          : 0;
                    const dy =
                      focused.top < bounds.top + 12
                        ? bounds.top + 12 - focused.top
                        : focused.bottom > bounds.bottom - 12
                          ? bounds.bottom - 12 - focused.bottom
                          : 0;
                    if (dx || dy) {
                      const current = flow.getViewport();
                      void flow.setViewport({
                        ...current,
                        x: current.x + dx,
                        y: current.y + dy,
                      });
                    }
                  }}
                  onPointerDownCapture={pointerDown}
                  onPointerMoveCapture={pointerMove}
                  onPointerUpCapture={(event) =>
                    pointers.current.delete(event.pointerId)
                  }
                  onPointerCancelCapture={(event) => {
                    pointers.current.delete(event.pointerId);
                    moved.current = true;
                  }}
                  onTouchStartCapture={(event) => {
                    if (event.touches.length > 1) moved.current = true;
                  }}
                  onClickCapture={(event) => {
                    if (event.detail !== 0 && moved.current) {
                      event.preventDefault();
                      event.stopPropagation();
                    }
                  }}
                >
                  <ReactFlow<ConceptFlowNode, RelationFlowEdge>
                    key={`${canvasView}:${canvasKey}`}
                    nodes={nodes}
                    edges={edges}
                    nodeTypes={nodeTypes}
                    edgeTypes={edgeTypes}
                    onInit={(instance) => {
                      if (activeCanvas.current === canvasToken) {
                        setFlow({ token: canvasToken, instance });
                        setZoom(instance.getZoom?.() ?? 1);
                      }
                    }}
                    defaultViewport={viewport}
                    fitView={!viewport}
                    fitViewOptions={{ padding: 0.2, minZoom: 0.01, maxZoom: 1 }}
                    onMove={(_, value) => {
                      if (activeCanvas.current === canvasToken) setZoom(value.zoom);
                    }}
                    onMoveEnd={(_, value) => {
                      if (activeCanvas.current === canvasToken) {
                        viewports.current[canvasView] = { key: canvasKey, value };
                        setZoom(value.zoom);
                      }
                    }}
                    minZoom={0.01}
                    maxZoom={2}
                    nodesDraggable={false}
                    nodesConnectable={false}
                    edgesReconnectable={false}
                    elementsSelectable={false}
                    nodesFocusable={false}
                    edgesFocusable={false}
                    deleteKeyCode={null}
                    selectionKeyCode={null}
                    panOnDrag
                    zoomOnPinch
                    zoomOnDoubleClick={false}
                    nodeClickDistance={5}
                    paneClickDistance={5}
                    preventScrolling
                  >
                  </ReactFlow>
                </div>
              </>
            ) : (
              <div className="map-outline" aria-label="Reference map outline">
                <ul>{forest.roots.map(outlineNode)}</ul>
              </div>
            )}
          </div>
          <div className="map-foot">
            <details className="map-help">
              <summary>Map help</summary>
              <p>Spring groups connected concepts. Circle puts every concept on one ring. Inspect labels to read sources.</p>
              <p>Drag to pan. Pinch or use the buttons to zoom.</p>
              <p>Branch controls (− and +) follow one path per concept. Cross-links keep the other relationships.</p>
              {!readOnly && <p>Inspect a concept and choose Explain this concept, or tick several Explain checkboxes to explain them together.</p>}
            </details>
            {!readOnly && (
              <span className="map-selection">{topic.length} selected to explain</span>
            )}
            {view !== "outline" && !(view === "spring" && (!spring.ready || spring.failed)) && (
              <div
                className="map-zoom"
                role="group"
                aria-label={`${view[0].toUpperCase() + view.slice(1)} controls`}
              >
                <button
                  type="button"
                  aria-label="Zoom out"
                  disabled={zoom <= 0.01}
                  onClick={() => void flow?.zoomOut()}
                >
                  −
                </button>
                <output aria-label="Zoom level">{Math.round(zoom * 100)}%</output>
                <button
                  type="button"
                  aria-label="Zoom in"
                  disabled={zoom >= 2}
                  onClick={() => void flow?.zoomIn()}
                >
                  +
                </button>
                <button
                  type="button"
                  className="map-zoom-fit"
                  onClick={() =>
                    void flow?.fitView({ padding: 0.2, minZoom: 0.01, maxZoom: 1 })
                  }
                >
                  Fit map
                </button>
              </div>
            )}
          </div>
        </div>
        {!onInspect && (
          <SourcePanel
            key={`${evidenceRevision}:${selection?.kind}:${selection?.id}`}
            title={selectedNode?.label ?? selectedEdge?.relation}
            summary={selectedNode?.summary}
            direction={
              selectedEdge
                ? `${forest.byId.get(selectedEdge.source)!.label} → ${forest.byId.get(selectedEdge.target)!.label}`
                : undefined
            }
            confidence={selectedNode?.confidence ?? selectedEdge?.confidence}
            checkThis={selectedNode?.check_this}
            citations={selectedNode?.citations ?? selectedEdge?.citations}
            action={
              selectedNode &&
              !readOnly && (
                <div className="button-row">
                  <Button
                    onClick={() => {
                      onTopicChange([selectedNode.id]);
                      onExplain();
                    }}
                  >
                    Explain this concept
                  </Button>
                </div>
              )
            }
            loadPassage={loadPassage}
            onSessionExpired={onSessionExpired}
          />
        )}
      </div>
      {view === "spring" && (
        <div className="map-spring-measure" ref={spring.measureRef} aria-hidden="true">
          {spring.measurementNodes.map(({ id, label }) => (
            // Mirrors ConceptNode's markup at its largest on this page (the badge
            // row only where one can show), so Spring sizes fit every state.
            <div key={id} className="map-concept map-concept--flag" data-spring-measure-id={id}>
              <div className="map-concept-top">
                <button type="button" className="map-concept-label" tabIndex={-1}>{label}</button>
                <button type="button" className="map-branch" tabIndex={-1}>+{map.nodes.length}</button>
              </div>
              {(readOnly || forest.byId.get(id)?.check_this) && (
                <div className="map-concept-badges">
                  {readOnly && <span className="map-flag map-flag--incorrect">{OVERLAY_LABEL.incorrect}</span>}
                  {forest.byId.get(id)?.check_this && <span className="map-check">Check this</span>}
                </div>
              )}
              {!readOnly && (
                <span className="map-topic"><input type="checkbox" tabIndex={-1} disabled /> Explain</span>
              )}
            </div>
          ))}
        </div>
      )}
      {!readOnly && (
        <div className="map-topic-toolbar">
          <p role="status">
            {topic.length} of {map.nodes.length} concepts selected
            {map.nodes.length > MAX_TOPIC_NODES &&
              ` (up to ${MAX_TOPIC_NODES})`}
            .
          </p>
          <div className="button-row">
            <Button
              disabled={!topic.length || topic.length > MAX_TOPIC_NODES}
              onClick={onExplain}
            >
              Explain selected concepts
            </Button>
            <Button
              variant="ghost"
              disabled={!topic.length}
              onClick={() => onTopicChange([])}
            >
              Clear topic
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
