import { describe, expect, it } from "vitest";
import type { MapEdge, MapNode } from "../../lib/api";
import {
  buildForest,
  descendants,
  layoutForest,
  revealAncestors,
  visibleConcepts,
} from "./adapter";

const nodes = (...ids: string[]): MapNode[] =>
  ids.map((id) => ({
    id,
    label: id,
    summary: "",
    confidence: 1,
    check_this: false,
    citations: [],
  }));
const edge = (
  source: string,
  target: string,
  relation = "teaches",
): MapEdge => ({ source, target, relation, confidence: 1, citations: [] });

describe("reference-map navigation", () => {
  it("covers a diamond once and retains its shared-child cross-link", () => {
    const forest = buildForest({
      nodes: nodes("root", "left", "right", "leaf"),
      edges: [
        edge("root", "left"),
        edge("root", "right"),
        edge("left", "leaf"),
        edge("right", "leaf"),
      ],
    });
    expect(forest.roots).toEqual(["root"]);
    expect(forest.edges.filter((item) => item.tree)).toHaveLength(3);
    expect(forest.edges.filter((item) => !item.tree)).toEqual([
      expect.objectContaining({ source: "right", target: "leaf" }),
    ]);
    expect(visibleConcepts(forest, new Set(["left"]))).toEqual(
      new Set(["root", "left", "right"]),
    );
    expect(
      visibleConcepts(
        forest,
        revealAncestors(forest, new Set(["left"]), "leaf"),
      ),
    ).toEqual(new Set(["root", "left", "right", "leaf"]));
  });

  it("terminates for cycles, self-links and disconnected components without losing concepts", () => {
    const forest = buildForest({
      nodes: nodes("a", "b", "c", "alone", "z"),
      edges: [edge("a", "b"), edge("b", "c"), edge("c", "a"), edge("z", "z")],
    });
    expect(forest.roots).toEqual(["alone", "a", "z"]);
    expect(new Set(descendants(forest, "a"))).toEqual(new Set(["b", "c"]));
    expect(visibleConcepts(forest, new Set(["a"]))).toEqual(
      new Set(["alone", "a", "z"]),
    );
    expect(visibleConcepts(forest, new Set())).toEqual(
      new Set(forest.nodes.map((node) => node.id)),
    );
    expect(forest.edges.filter((item) => !item.tree)).toHaveLength(2);
  });

  it("keeps parallel and identical relationships, with stable unique presentation IDs", () => {
    const input = {
      nodes: nodes("a", "b"),
      edges: [edge("a", "b"), edge("a", "b", "supports"), edge("a", "b")],
    };
    const forest = buildForest(input);
    expect(forest.edges).toHaveLength(3);
    expect(new Set(forest.edges.map((item) => item.id)).size).toBe(3);
    expect(forest.edges.filter((item) => item.tree)).toHaveLength(1);
    expect(
      buildForest({
        nodes: [...input.nodes].reverse(),
        edges: [...input.edges].reverse(),
      }).edges,
    ).toEqual(forest.edges);
    expect(input.edges.every((item) => !("id" in item))).toBe(true);
  });

  it("uses deterministic layout unaffected by collapsing and ignores dangling navigation links", () => {
    const input = {
      nodes: nodes("a", "b", "c"),
      edges: [edge("a", "b"), edge("b", "c"), edge("c", "missing")],
    };
    const forest = buildForest(input);
    const positions = layoutForest(forest);
    expect(positions.size).toBe(3);
    expect(
      new Set([...positions.values()].map((point) => `${point.x}:${point.y}`))
        .size,
    ).toBe(3);
    expect(
      layoutForest(
        buildForest({
          nodes: [...input.nodes].reverse(),
          edges: [...input.edges].reverse(),
        }),
      ),
    ).toEqual(positions);
    expect(forest.edges).toHaveLength(2);
    expect(revealAncestors(forest, new Set(["a", "b"]), "c")).toEqual(
      new Set(),
    );
  });
});
