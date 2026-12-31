import { describe, expect, it } from "vitest";
import type { MapEdge, MapNode } from "../../lib/api";
import { buildForest, visibleConcepts } from "./adapter";
import {
  CARD_HEIGHT,
  CARD_WIDTH,
  CIRCLE_SPACING,
  MIN_RADIUS,
  circleHandles,
  circleOrder,
  circleRadius,
  layoutCircle,
} from "./circleLayout";

const nodes = (...ids: string[]): MapNode[] =>
  ids.map((id) => ({
    id,
    label: id,
    summary: "",
    confidence: 1,
    check_this: false,
    citations: [],
  }));
const edge = (source: string, target: string, relation = "teaches"): MapEdge => ({
  source,
  target,
  relation,
  confidence: 1,
  citations: [],
});

/** The centre of a card from its top-left position. */
const centre = (p: { x: number; y: number }) => ({
  x: p.x + CARD_WIDTH / 2,
  y: p.y + CARD_HEIGHT / 2,
});
const distance = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.hypot(a.x - b.x, a.y - b.y);

describe("circle layout order", () => {
  it("walks each branch depth first so related concepts sit side by side", () => {
    const forest = buildForest({
      nodes: nodes("root", "a", "a1", "b"),
      edges: [edge("root", "a"), edge("a", "a1"), edge("root", "b")],
    });
    expect(circleOrder(forest)).toEqual(["root", "a", "a1", "b"]);
  });

  it("includes every concept once, even with cycles and disconnected parts", () => {
    const forest = buildForest({
      nodes: nodes("a", "b", "c", "alone", "z"),
      edges: [edge("a", "b"), edge("b", "c"), edge("c", "a"), edge("z", "z")],
    });
    const order = circleOrder(forest);
    expect([...order].sort()).toEqual(["a", "alone", "b", "c", "z"]);
    expect(new Set(order).size).toBe(order.length);
  });

  it("leaves out collapsed concepts", () => {
    const forest = buildForest({
      nodes: nodes("root", "a", "a1", "b"),
      edges: [edge("root", "a"), edge("a", "a1"), edge("root", "b")],
    });
    const visible = visibleConcepts(forest, new Set(["a"]));
    expect(circleOrder(forest, visible)).toEqual(["root", "a", "b"]);
  });
});

describe("circle radius", () => {
  it("is zero for no concept or one concept", () => {
    expect(circleRadius(0)).toBe(0);
    expect(circleRadius(1)).toBe(0);
  });

  it("never drops below the minimum for a few concepts", () => {
    expect(circleRadius(2)).toBe(MIN_RADIUS);
    expect(circleRadius(5)).toBe(MIN_RADIUS);
  });

  it("grows with the number of concepts so cards keep their spacing", () => {
    const radius = circleRadius(40);
    expect(radius).toBeCloseTo((40 * CIRCLE_SPACING) / (2 * Math.PI));
    expect(circleRadius(41)).toBeGreaterThan(radius);
  });
});

describe("circle layout positions", () => {
  it("returns nothing for an empty map", () => {
    expect(layoutCircle(buildForest({ nodes: [], edges: [] })).size).toBe(0);
  });

  it("puts a single concept in the middle", () => {
    const positions = layoutCircle(buildForest({ nodes: nodes("only"), edges: [] }));
    expect(centre(positions.get("only")!)).toEqual({ x: 0, y: 0 });
  });

  it("places every card centre on one circle", () => {
    const ids = Array.from({ length: 12 }, (_, i) => `n${String(i).padStart(2, "0")}`);
    const positions = layoutCircle(buildForest({ nodes: nodes(...ids), edges: [] }));
    const radius = circleRadius(12);
    for (const id of ids)
      expect(distance(centre(positions.get(id)!), { x: 0, y: 0 })).toBeCloseTo(radius, 0);
  });

  it("starts at the top and goes clockwise", () => {
    const forest = buildForest({
      nodes: nodes("a", "b", "c", "d"),
      edges: [edge("a", "b"), edge("a", "c"), edge("a", "d")],
    });
    const positions = layoutCircle(forest);
    const [a, b, c, d] = ["a", "b", "c", "d"].map((id) => centre(positions.get(id)!));
    // a at 12 o'clock, b at 3, c at 6, d at 9 (screen y grows downward).
    expect(a.y).toBeLessThan(0);
    expect(Math.abs(a.x)).toBeLessThanOrEqual(1);
    expect(b.x).toBeGreaterThan(0);
    expect(c.y).toBeGreaterThan(0);
    expect(d.x).toBeLessThan(0);
  });

  it("spaces neighbours evenly so cards do not overlap", () => {
    const ids = Array.from({ length: 20 }, (_, i) => `c${String(i).padStart(2, "0")}`);
    const positions = layoutCircle(buildForest({ nodes: nodes(...ids), edges: [] }));
    const order = ids.map((id) => centre(positions.get(id)!));
    const gaps = order.map((p, i) => distance(p, order[(i + 1) % order.length]));
    const min = Math.min(...gaps);
    const max = Math.max(...gaps);
    expect(max - min).toBeLessThan(2);
    expect(min).toBeGreaterThan(CARD_WIDTH);
  });

  it("is stable: the same map gives the same positions", () => {
    const map = {
      nodes: nodes("x", "y", "z"),
      edges: [edge("x", "y"), edge("y", "z")],
    };
    const first = layoutCircle(buildForest(map));
    const second = layoutCircle(buildForest(map));
    expect([...second]).toEqual([...first]);
  });

  it("uses whole numbers", () => {
    const positions = layoutCircle(
      buildForest({ nodes: nodes("a", "b", "c", "d", "e", "f", "g"), edges: [] }),
    );
    for (const p of positions.values()) {
      expect(Number.isInteger(p.x)).toBe(true);
      expect(Number.isInteger(p.y)).toBe(true);
    }
  });

  it("closes the gap when a branch is collapsed", () => {
    const forest = buildForest({
      nodes: nodes("root", "a", "a1", "a2", "b"),
      edges: [edge("root", "a"), edge("a", "a1"), edge("a", "a2"), edge("root", "b")],
    });
    const positions = layoutCircle(forest, visibleConcepts(forest, new Set(["a"])));
    expect([...positions.keys()]).toEqual(["root", "a", "b"]);
  });
});

describe("circle handles", () => {
  const at = (x: number, y: number) => ({ x, y });

  it("leaves right and enters left when the target is to the right", () => {
    expect(circleHandles(at(0, 0), at(300, 50), false)).toEqual({
      sourceHandle: "out-right",
      targetHandle: "in-left",
    });
  });

  it("leaves left and enters right when the target is to the left", () => {
    expect(circleHandles(at(0, 0), at(-300, 50), false)).toEqual({
      sourceHandle: "out-left",
      targetHandle: "in-right",
    });
  });

  it("goes down or up when the target is mostly below or above", () => {
    expect(circleHandles(at(0, 0), at(20, 300), false)).toEqual({
      sourceHandle: "out-bottom",
      targetHandle: "in-top",
    });
    expect(circleHandles(at(0, 0), at(20, -300), false)).toEqual({
      sourceHandle: "out-top",
      targetHandle: "in-bottom",
    });
  });

  it("uses the sides for a concept linked to itself", () => {
    expect(circleHandles(at(5, 5), at(5, 5), true)).toEqual({
      sourceHandle: "out-right",
      targetHandle: "in-left",
    });
  });
});
