import type { MapForest } from "./adapter";

/** Room each concept card gets along the circle, in flow units. A card is
 * 220 px wide (map.css), so this leaves a gap between neighbours. */
export const CIRCLE_SPACING = 300;
/** The circle never gets smaller than this, so a few concepts still spread out. */
export const MIN_RADIUS = 260;
/** Card size used to centre a card on its point of the circle. */
export const CARD_WIDTH = 220;
export const CARD_HEIGHT = 96;

type Point = { x: number; y: number };

/** Concepts in navigation order (each root, then its branch, depth first), so
 * a parent and its children sit next to each other around the ring. Only
 * concepts in `visible` are placed; collapsed branches close the gap. */
export function circleOrder(
  forest: MapForest,
  visible?: ReadonlySet<string>,
): string[] {
  const order: string[] = [];
  const seen = new Set<string>();
  function visit(id: string) {
    if (seen.has(id)) return;
    seen.add(id);
    if (!visible || visible.has(id)) order.push(id);
    for (const edge of forest.children.get(id) ?? []) visit(edge.target);
  }
  forest.roots.forEach(visit);
  return order;
}

/** The radius that gives every card CIRCLE_SPACING of circumference. */
export function circleRadius(count: number): number {
  if (count <= 1) return 0;
  return Math.max(MIN_RADIUS, (count * CIRCLE_SPACING) / (2 * Math.PI));
}

/** Top-left card positions on one circle centred at (0, 0), starting at the
 * top and going clockwise. A single concept sits in the middle. Positions
 * depend only on the forest (and what is visible), so they are stable. */
export function layoutCircle(
  forest: MapForest,
  visible?: ReadonlySet<string>,
): Map<string, Point> {
  const order = circleOrder(forest, visible);
  const radius = circleRadius(order.length);
  const positions = new Map<string, Point>();
  order.forEach((id, index) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * index) / order.length;
    const cx = radius * Math.cos(angle);
    const cy = radius * Math.sin(angle);
    positions.set(id, {
      x: Math.round(cx - CARD_WIDTH / 2),
      y: Math.round(cy - CARD_HEIGHT / 2),
    });
  });
  return positions;
}

/** Which side of each card an edge should leave and enter by, so wires run
 * across the circle instead of looping round the cards. */
export function circleHandles(
  source: Point,
  target: Point,
  selfLoop: boolean,
): { sourceHandle: string; targetHandle: string } {
  const dx = target.x - source.x;
  const dy = target.y - source.y;
  const horizontal = selfLoop || Math.abs(dx) >= Math.abs(dy);
  return {
    sourceHandle: `out-${horizontal ? (dx >= 0 ? "right" : "left") : dy >= 0 ? "bottom" : "top"}`,
    targetHandle: `in-${horizontal ? (dx >= 0 ? "left" : "right") : dy >= 0 ? "top" : "bottom"}`,
  };
}
