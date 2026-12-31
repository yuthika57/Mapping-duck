import { useEffect, useMemo, useRef, useState } from "react";
import type { ConceptMap } from "../../lib/api";
import {
  SPRING_LAYOUT_VERSION,
  SPRING_LAYOUT_SETTINGS,
  type SpringLayoutInput,
  type SpringLayoutResponse,
  type SpringPositions,
} from "./springLayout";

export const SPRING_TIMEOUT_MS = 2000;

/** Geometry identity deliberately excludes evidence, flags and interaction state. */
export function springStructure(map: ConceptMap): string {
  const nodes = map.nodes.map(({ id, label }) => ({ id, label }))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const ids = new Set(nodes.map(({ id }) => id));
  const pairs = [...new Set(map.edges
    .filter(({ source, target }) => source !== target && ids.has(source) && ids.has(target))
    .map(({ source, target }) => JSON.stringify([source, target].sort())))].sort();
  return JSON.stringify({
    course: map.course_id, map: map.id, version: SPRING_LAYOUT_VERSION,
    nodes, links: pairs.map((pair) => {
      const [source, target] = JSON.parse(pair) as string[];
      return { source, target };
    }),
  });
}

type Structure = {
  nodes: { id: string; label: string }[];
  links: { source: string; target: string }[];
};
type ReadyLayout = {
  sourceKey: string;
  geometryKey: string;
  positions: SpringPositions;
  sizes: Record<string, { width: number; height: number }>;
};

/** A local coordinate cache; never stores map/source/flag objects. */
export function useSpringLayout(map: ConceptMap, enabled: boolean, evidenceRevision: number) {
  const sourceKey = springStructure(map);
  const structure = useMemo(() => JSON.parse(sourceKey) as Structure, [sourceKey]);
  const measureRef = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  const cache = useRef<ReadyLayout | null>(null);
  const [ready, setReady] = useState<ReadyLayout | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let worker: Worker | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let metrics = "";
    let measurements = 0;
    let failed = false;

    function stopWorker() {
      worker?.terminate();
      worker = undefined;
    }
    function stop() {
      stopWorker();
      clearTimeout(watchdog);
      watchdog = undefined;
    }
    function fail() {
      stop();
      generation.current++;
      failed = true;
      if (!disposed) {
        setReady(null);
        setFailure(sourceKey);
      }
    }
    function measure(): SpringLayoutInput {
      const elements = measureRef.current?.querySelectorAll<HTMLElement>("[data-spring-measure-id]");
      if (!elements || elements.length !== structure.nodes.length) throw new Error("Missing card measurements");
      const nodes = Array.from(elements, (element) => {
        const bounds = element.getBoundingClientRect();
        if (!Number.isFinite(bounds.height) || bounds.height <= 0 || bounds.width <= 0)
          throw new Error("Invalid card measurements");
        return {
          id: element.dataset.springMeasureId!,
          width: Math.ceil(bounds.width), height: Math.ceil(bounds.height),
        };
      });
      return { nodes, links: structure.links };
    }
    function publish(input: SpringLayoutInput, geometryKey: string, positions: SpringPositions) {
      const next: ReadyLayout = {
        sourceKey, geometryKey, positions,
        sizes: Object.fromEntries(input.nodes.map(({ id, width, height }) => [id, { width, height }])),
      };
      cache.current = next;
      setReady(next);
      setFailure(null);
      stop();
    }
    async function arrange() {
      stopWorker();
      const ownGeneration = ++generation.current;
      const current = () => !disposed && generation.current === ownGeneration;
      if (++measurements > 3) { fail(); return; }
      failed = false;
      setFailure(null);
      // Remeasurement shares the pending layout's original deadline.
      if (watchdog === undefined) watchdog = setTimeout(fail, SPRING_TIMEOUT_MS);
      try {
        await document.fonts?.ready;
        if (!current()) return;
        const input = measure();
        metrics = JSON.stringify(input.nodes);
        const geometryKey = JSON.stringify([sourceKey, input.nodes]);
        if (cache.current?.geometryKey === geometryKey) {
          setReady(cache.current);
          stop();
          return;
        }
        setReady(null);
        if (input.nodes.length < 2) {
          publish(input, geometryKey, Object.fromEntries(input.nodes.map(({ id }) => [id, {
            x: SPRING_LAYOUT_SETTINGS.gutter, y: SPRING_LAYOUT_SETTINGS.gutter,
          }])));
          return;
        }
        worker = new Worker(new URL("./springLayout.worker.ts", import.meta.url), { type: "module" });
        worker.onerror = () => { if (current()) fail(); };
        worker.onmessageerror = () => { if (current()) fail(); };
        worker.onmessage = (event: MessageEvent<SpringLayoutResponse>) => {
          if (!current() || event.data.generation !== ownGeneration) return;
          if ("error" in event.data) { fail(); return; }
          publish(input, geometryKey, event.data.positions);
        };
        worker.postMessage({ generation: ownGeneration, input });
      } catch {
        if (current()) fail();
      }
    }

    void arrange();
    // The hidden, fixed-width cards change size for fonts/text zoom, not canvas
    // panning, flags or collapse. Bound remeasurement to avoid feedback loops.
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
      if (disposed || failed || !metrics) return;
      try {
        const next = JSON.stringify(measure().nodes);
        if (next !== metrics) {
          metrics = next;
          void arrange();
        }
      } catch { fail(); }
    });
    measureRef.current?.querySelectorAll<HTMLElement>("[data-spring-measure-id]")
      .forEach((element) => observer?.observe(element));
    return () => {
      disposed = true;
      generation.current++;
      stop();
      observer?.disconnect();
    };
  }, [enabled, sourceKey, structure, evidenceRevision, attempt]);

  return {
    measureRef,
    measurementNodes: structure.nodes,
    ready: ready?.sourceKey === sourceKey ? ready : null,
    failed: failure === sourceKey,
    retry: () => { setFailure(null); setAttempt((value) => value + 1); },
  };
}
