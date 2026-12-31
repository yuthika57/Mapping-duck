// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConceptMap } from "../../lib/api";
import type { SpringLayoutRequest, SpringLayoutResponse } from "./springLayout";
import { springStructure, SPRING_TIMEOUT_MS, useSpringLayout } from "./useSpringLayout";

const map: ConceptMap = {
  id: 1, course_id: 2, created_at: "2026-12-02", stale: false,
  node_count: 2, edge_count: 1, removed_count: 0,
  nodes: ["a", "b"].map((id) => ({ id, label: id, summary: "", confidence: 1, check_this: false, citations: [] })),
  edges: [{ source: "a", target: "b", relation: "uses", confidence: 1, citations: [] }],
};
const workers: FakeWorker[] = [];
class FakeWorker {
  request!: SpringLayoutRequest;
  onmessage?: (event: MessageEvent<SpringLayoutResponse>) => void;
  onerror?: () => void;
  onmessageerror?: () => void;
  terminate = vi.fn();
  postMessage = vi.fn((request: SpringLayoutRequest) => { this.request = request; });
  constructor() { workers.push(this); }
  finish() {
    this.onmessage?.({ data: {
      generation: this.request.generation,
      positions: Object.fromEntries(this.request.input.nodes.map(({ id }, index) => [id, { x: 32 + index * 500, y: 32 }])),
    } } as MessageEvent<SpringLayoutResponse>);
  }
}
const observers: FakeObserver[] = [];
class FakeObserver {
  observe = vi.fn();
  disconnect = vi.fn();
  constructor(readonly callback: () => void) { observers.push(this); }
}
let height = 240;
let latest: ReturnType<typeof useSpringLayout>;
function Harness({ value = map, enabled = true, revision = 0 }: { value?: ConceptMap; enabled?: boolean; revision?: number }) {
  latest = useSpringLayout(value, enabled, revision);
  return enabled && <div ref={latest.measureRef}>
    {latest.measurementNodes.map(({ id }) => <div key={id} data-spring-measure-id={id} />)}
  </div>;
}
async function flush() { await act(async () => { await Promise.resolve(); }); }

beforeEach(() => {
  vi.useFakeTimers();
  workers.length = 0;
  observers.length = 0;
  height = 240;
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("ResizeObserver", FakeObserver);
  Object.defineProperty(document, "fonts", { configurable: true, value: { ready: Promise.resolve() } });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
    x: 0, y: 0, top: 0, left: 0, right: 260, bottom: height, width: 260, height, toJSON() {},
  }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Spring geometry identity", () => {
  it("ignores evidence, input order, direction and repeated links, but scopes identity and labels", () => {
    const changed = structuredClone(map);
    changed.nodes.reverse();
    changed.nodes[0].confidence = 0.4;
    changed.nodes[0].check_this = true;
    changed.nodes[0].summary = "Updated source summary";
    changed.nodes[0].citations = [{ passage_id: "p1", location: "notes", quote: "Changed evidence" }];
    changed.edges = [
      { ...map.edges[0], relation: "another relation", confidence: 0.5 },
      { ...map.edges[0], source: "b", target: "a" },
      { ...map.edges[0], source: "a", target: "a" },
      { ...map.edges[0], source: "a", target: "missing" },
    ];
    expect(springStructure(changed)).toBe(springStructure(map));
    expect(springStructure({ ...map, id: 99 })).not.toBe(springStructure(map));
    expect(springStructure({ ...map, course_id: 99 })).not.toBe(springStructure(map));
    changed.nodes[0].label = "A much longer label";
    expect(springStructure(changed)).not.toBe(springStructure(map));
  });
});

describe("Spring worker ownership", () => {
  it("starts lazily, terminates after success and reuses coordinate-only results on view round trips", async () => {
    const view = render(<Harness enabled={false} />);
    await flush();
    expect(workers).toHaveLength(0);
    view.rerender(<Harness />);
    await flush();
    expect(workers).toHaveLength(1);
    expect(workers[0].request.input.nodes).toEqual([{ id: "a", width: 260, height: 240 }, { id: "b", width: 260, height: 240 }]);
    act(() => workers[0].finish());
    const ready = latest.ready;
    expect(ready?.positions.a.x).toBe(32);
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    view.rerender(<Harness enabled={false} />);
    view.rerender(<Harness value={structuredClone(map)} />);
    await flush();
    expect(workers).toHaveLength(1);
    expect(latest.ready).toBe(ready);
    expect(Object.keys(ready!)).toEqual(["sourceKey", "geometryKey", "positions", "sizes"]);
  });

  it("rejects a late completion after cancellation and starts a fresh solve on return", async () => {
    const view = render(<Harness />);
    await flush();
    view.rerender(<Harness enabled={false} />);
    act(() => workers[0].finish());
    expect(latest.ready).toBeNull();
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    view.rerender(<Harness />);
    await flush();
    expect(workers).toHaveLength(2);
    act(() => workers[1].finish());
    expect(latest.ready).not.toBeNull();
  });

  it("rejects obsolete map and evidence-revision completions", async () => {
    const view = render(<Harness />);
    await flush();
    view.rerender(<Harness value={{ ...map, id: 9 }} />);
    await flush();
    act(() => workers[0].finish());
    expect(latest.ready).toBeNull();
    view.rerender(<Harness value={{ ...map, id: 9 }} revision={1} />);
    await flush();
    act(() => workers[1].finish());
    expect(latest.ready).toBeNull();
    act(() => workers[2].finish());
    expect(latest.ready?.sourceKey).toBe(springStructure({ ...map, id: 9 }));
  });

  it("bounds pending font preparation and prevents its late promise from starting work", async () => {
    let ready!: () => void;
    const fonts = new Promise<void>((resolve) => { ready = resolve; });
    Object.defineProperty(document, "fonts", { configurable: true, value: { ready: fonts } });
    render(<Harness />);
    act(() => vi.advanceTimersByTime(SPRING_TIMEOUT_MS));
    expect(latest.failed).toBe(true);
    ready();
    await flush();
    expect(workers).toHaveLength(0);
    act(() => latest.retry());
    await flush();
    expect(workers).toHaveLength(1);
    act(() => workers[0].finish());
    expect(latest.failed).toBe(false);
    expect(latest.ready).not.toBeNull();
  });

  it("times out a worker, ignores its late result and retries only on request", async () => {
    render(<Harness />);
    await flush();
    act(() => vi.advanceTimersByTime(SPRING_TIMEOUT_MS));
    expect(latest.failed).toBe(true);
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    act(() => workers[0].finish());
    expect(latest.ready).toBeNull();
    await flush();
    expect(workers).toHaveLength(1);
    act(() => latest.retry());
    await flush();
    expect(workers).toHaveLength(2);
  });

  it("preserves the original deadline across pending geometry remeasurements", async () => {
    render(<Harness />);
    await flush();
    for (const elapsed of [1000, SPRING_TIMEOUT_MS - 1001]) {
      act(() => vi.advanceTimersByTime(elapsed));
      height += 40;
      act(() => observers[0].callback());
      await flush();
    }
    expect(workers).toHaveLength(3);
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(workers[1].terminate).toHaveBeenCalledOnce();
    expect(workers[2].terminate).not.toHaveBeenCalled();
    act(() => {
      workers[0].finish();
      workers[1].finish();
    });
    expect(latest.ready).toBeNull();
    expect(latest.failed).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    act(() => vi.advanceTimersByTime(1));
    expect(latest.failed).toBe(true);
    expect(workers[2].terminate).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    act(() => workers[2].finish());
    expect(latest.ready).toBeNull();
  });

  it("starts a fresh deadline for remeasurement after a completed layout", async () => {
    render(<Harness />);
    await flush();
    act(() => vi.advanceTimersByTime(1000));
    act(() => workers[0].finish());
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(SPRING_TIMEOUT_MS));

    height += 40;
    act(() => observers[0].callback());
    await flush();
    expect(workers).toHaveLength(2);
    act(() => vi.advanceTimersByTime(SPRING_TIMEOUT_MS - 1));
    expect(latest.failed).toBe(false);
    expect(workers[1].terminate).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(latest.failed).toBe(true);
    expect(workers[1].terminate).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["error", "messageerror", "solver"])("handles %s failures with no timer left behind", async (kind) => {
    render(<Harness />);
    await flush();
    act(() => {
      if (kind === "error") workers[0].onerror?.();
      else if (kind === "messageerror") workers[0].onmessageerror?.();
      else workers[0].onmessage?.({ data: { generation: workers[0].request.generation, error: "Invalid layout" } } as MessageEvent<SpringLayoutResponse>);
    });
    expect(latest.failed).toBe(true);
    expect(latest.ready).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(workers[0].terminate).toHaveBeenCalledOnce();
  });

  it("remeasures changed text geometry once, but ignores unchanged resize callbacks and bounds loops", async () => {
    render(<Harness />);
    await flush();
    act(() => workers[0].finish());
    act(() => observers[0].callback());
    await flush();
    expect(workers).toHaveLength(1);
    for (let i = 1; i <= 2; i++) {
      height += 40;
      act(() => observers[0].callback());
      await flush();
      expect(workers).toHaveLength(i + 1);
      act(() => workers[i].finish());
      expect(latest.ready?.sizes.a.height).toBe(height);
    }
    height += 40;
    act(() => observers[0].callback());
    await flush();
    expect(latest.failed).toBe(true);
    expect(workers).toHaveLength(3);
  });

  it("Strict Mode and unmount leave no worker, observer or pending preparation behind", async () => {
    const view = render(<StrictMode><Harness /></StrictMode>);
    await flush();
    expect(workers).toHaveLength(1);
    view.unmount();
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(observers.every((observer) => observer.disconnect.mock.calls.length === 1)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    act(() => workers[0].finish());
  });

  it.each([0, 1])("handles a %i-node map without a worker", async (count) => {
    render(<Harness value={{ ...map, nodes: map.nodes.slice(0, count), edges: [] }} />);
    await flush();
    expect(workers).toHaveLength(0);
    expect(Object.keys(latest.ready?.positions ?? {})).toHaveLength(count);
    expect(latest.failed).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
