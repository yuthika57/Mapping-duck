import { describe, expect, it, vi } from "vitest";
import {
  normalizeSpringInput,
  solveSpringLayout,
  SPRING_LAYOUT_SETTINGS,
  validateSpringPositions,
  type SpringLayoutInput,
  type SpringLayoutNode,
  type SpringLayoutRequest,
} from "./springLayout";

const node = (id: string, height = 180): SpringLayoutNode => ({
  id,
  width: 260,
  height,
});
const link = (source: string, target: string) => ({ source, target });
const graph = (
  ids: string[],
  links: [string, string][] = [],
): SpringLayoutInput => ({
  nodes: ids.map((id) => node(id)),
  links: links.map(([source, target]) => link(source, target)),
});

function stressFixture(count: number): SpringLayoutInput {
  return {
    nodes: Array.from({ length: count }, (_, i) =>
      node(`n${i.toString().padStart(4, "0")}`, 180 + (i % 5) * 32),
    ),
    links: Array.from({ length: count }, (_, i) =>
      [1, 7, 17].map((offset) =>
        link(
          `n${i.toString().padStart(4, "0")}`,
          `n${((i + offset) % count).toString().padStart(4, "0")}`,
        ),
      ),
    ).flat(),
  };
}

describe("settled Spring layout", () => {
  it("handles empty and singleton maps without losing arbitrary node keys", () => {
    expect(solveSpringLayout(graph([]))).toEqual({});
    const positions = solveSpringLayout(graph(["__proto__"]));
    expect(Object.keys(positions)).toEqual(["__proto__"]);
    expect(positions["__proto__"]).toEqual({
      x: SPRING_LAYOUT_SETTINGS.gutter,
      y: SPRING_LAYOUT_SETTINGS.gutter,
    });
  });

  it("normalizes reciprocal/parallel links and ignores loops/dangling links", () => {
    expect(
      normalizeSpringInput(
        graph(["c", "b", "a"], [
          ["b", "a"],
          ["a", "b"],
          ["a", "b"],
          ["c", "c"],
          ["c", "missing"],
          ["b", "c"],
        ]),
      ),
    ).toEqual(
      graph(["a", "b", "c"], [
        ["a", "b"],
        ["b", "c"],
      ]),
    );
  });

  it("preserves every disconnected, cyclic and diamond concept with separated rectangles", () => {
    const input = graph(["root", "left", "right", "leaf", "alone", "loop"], [
      ["root", "left"],
      ["root", "right"],
      ["left", "leaf"],
      ["right", "leaf"],
      ["leaf", "root"],
      ["loop", "loop"],
    ]);
    const positions = solveSpringLayout(input);
    expect(Object.keys(positions).sort()).toEqual(
      input.nodes.map((n) => n.id).sort(),
    );
    expect(() => validateSpringPositions(input, positions)).not.toThrow();
    for (const position of Object.values(positions)) {
      expect(Number.isFinite(position.x) && Number.isFinite(position.y)).toBe(true);
    }
  });

  it("is deterministic for shuffled input, reciprocal links and repeated calls", () => {
    const input = graph(["a", "b", "c", "d"], [
      ["a", "b"],
      ["b", "c"],
      ["a", "c"],
      ["c", "d"],
    ]);
    const positions = solveSpringLayout(input);
    expect(solveSpringLayout(input)).toEqual(positions);
    expect(
      solveSpringLayout({
        nodes: [...input.nodes].reverse(),
        links: [...input.links]
          .reverse()
          .map(({ source, target }) => link(target, source)),
      }),
    ).toEqual(positions);
    expect(
      solveSpringLayout({ ...input, links: [...input.links, ...input.links] }),
    ).toEqual(positions);
  });

  it("does not mutate frozen geometry or carry evidence/interaction metadata into the solver", () => {
    const annotated = {
      nodes: [
        { ...node("a"), citations: ["old"], flag: "wrong", selected: false },
        { ...node("b"), citations: [], flag: undefined, selected: true },
      ],
      links: [link("a", "b")],
    };
    for (const value of [...annotated.nodes, ...annotated.links])
      Object.freeze(value);
    Object.freeze(annotated.nodes);
    Object.freeze(annotated.links);
    Object.freeze(annotated);
    const before = JSON.stringify(annotated);
    const positions = solveSpringLayout(annotated);
    expect(JSON.stringify(annotated)).toBe(before);
    expect(
      solveSpringLayout({
        nodes: annotated.nodes.map((n) => ({
          ...n,
          citations: [],
          flag: "correct",
          selected: !n.selected,
        })),
        links: annotated.links,
      }),
    ).toEqual(positions);
    expect(normalizeSpringInput(annotated).nodes).toEqual([node("a"), node("b")]);
  });

  it("respects tall measured cards and invalidates geometry when their envelope changes", () => {
    const input = graph(["a", "b", "c"], [
      ["a", "b"],
      ["b", "c"],
    ]);
    const tall = {
      ...input,
      nodes: [node("a", 900), node("b", 640), node("c")],
    };
    const positions = solveSpringLayout(tall);
    expect(() => validateSpringPositions(tall, positions)).not.toThrow();
    expect(positions).not.toEqual(solveSpringLayout(input));
  });

  it("keeps isolated concepts within a readable seven-card layout", () => {
    const input = {
      nodes: Array.from({ length: 7 }, (_, i) => node(`n${i + 1}`, i === 3 ? 400 : 280)),
      links: [link("n1", "n2"), link("n1", "n3"), link("n2", "n4"),
        link("n3", "n4"), link("n4", "n1")],
    };
    const positions = solveSpringLayout(input);
    const width = Math.max(...input.nodes.map((n) => positions[n.id].x + n.width)) -
      Math.min(...Object.values(positions).map((p) => p.x));
    const height = Math.max(...input.nodes.map((n) => positions[n.id].y + n.height)) -
      Math.min(...Object.values(positions).map((p) => p.y));
    expect(width).toBeLessThan(1500);
    expect(height).toBeLessThan(1500);
    expect(() => validateSpringPositions(input, positions)).not.toThrow();
  });

  it.each([0, -1, NaN, Infinity])(
    "rejects an invalid measured dimension (%s)",
    (height) => {
      expect(() =>
        solveSpringLayout({ nodes: [node("a", height)], links: [] }),
      ).toThrow();
    },
  );

  it("rejects duplicate node identities and incomplete, overlapping or non-finite results", () => {
    expect(() => solveSpringLayout(graph(["a", "a"]))).toThrow();
    const input = graph(["a", "b"]);
    expect(() => validateSpringPositions(input, { a: { x: 0, y: 0 } })).toThrow();
    expect(() =>
      validateSpringPositions(input, {
        a: { x: 0, y: 0 },
        b: { x: 0, y: 0 },
      }),
    ).toThrow();
    expect(() =>
      validateSpringPositions(input, {
        a: { x: NaN, y: 0 },
        b: { x: 500, y: 0 },
      }),
    ).toThrow();
    expect(() =>
      validateSpringPositions(input, {
        a: { x: 0, y: 0 },
        b: { x: SPRING_LAYOUT_SETTINGS.maxCoordinate, y: 0 },
      }),
    ).toThrow();
  });

  it.each([100, 500])(
    "settles %i nodes with three relationships each and bounded valid coordinates",
    (count) => {
      const input = stressFixture(count);
      expect(input.links).toHaveLength(count * 3);
      const positions = solveSpringLayout(input);
      expect(Object.keys(positions)).toHaveLength(count);
      expect(() => validateSpringPositions(input, positions)).not.toThrow();
    },
    // These are geometry correctness checks, not a shared-runner benchmark.
    // The production worker's two-second watchdog is tested separately.
    60_000,
  );

  it("the worker returns one final result or a concise failure with the request generation", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("postMessage", postMessage);
    vi.stubGlobal("onmessage", null);
    try {
      await import("./springLayout.worker");
      const worker = globalThis as unknown as {
        onmessage: (event: { data: SpringLayoutRequest }) => void;
      };
      worker.onmessage({ data: { generation: 7, input: graph(["a"]) } });
      expect(postMessage).toHaveBeenCalledTimes(1);
      expect(postMessage).toHaveBeenLastCalledWith({
        generation: 7,
        positions: solveSpringLayout(graph(["a"])),
      });
      worker.onmessage({
        data: { generation: 8, input: { nodes: [node("a", 0)], links: [] } },
      });
      expect(postMessage).toHaveBeenCalledTimes(2);
      expect(postMessage).toHaveBeenLastCalledWith({
        generation: 8,
        error: "Spring unavailable.",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
