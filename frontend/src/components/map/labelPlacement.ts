export type Rect = { x: number; y: number; width: number; height: number };
export type Point = { x: number; y: number };

// Breathing room kept between a relation label and any concept card.
const GAP = 6;
// Positions along the curve to try, nearest the middle first.
const STEPS = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74, 0.18, 0.82, 0.12, 0.88];

/** Reads the start, two control points and end of a single-cubic SVG path. */
export function parseCubic(path: string): [Point, Point, Point, Point] | null {
  const n = path.match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi)?.map(Number);
  if (!n || n.length !== 8 || !/^\s*M[^C]*C/i.test(path)) return null;
  return [
    { x: n[0], y: n[1] },
    { x: n[2], y: n[3] },
    { x: n[4], y: n[5] },
    { x: n[6], y: n[7] },
  ];
}

function pointAt([p0, p1, p2, p3]: [Point, Point, Point, Point], t: number): Point {
  const u = 1 - t;
  const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return {
    x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
    y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
  };
}

/** Area the label box (padded by GAP) shares with a card; 0 when clear. */
function overlap(center: Point, size: { width: number; height: number }, rect: Rect) {
  const halfW = size.width / 2 + GAP;
  const halfH = size.height / 2 + GAP;
  const w = Math.min(center.x + halfW, rect.x + rect.width) - Math.max(center.x - halfW, rect.x);
  const h = Math.min(center.y + halfH, rect.y + rect.height) - Math.max(center.y - halfH, rect.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/**
 * Picks where to centre a relation label: the point on the edge's curve
 * nearest its middle whose label box clears every card. `shift` moves the
 * label off the curve (parallel edges). When no point along the curve is
 * clear, picks the one whose label box covers the least card area, so a
 * long label between two close cards is not left sitting on top of one.
 */
export function placeLabel(
  path: string,
  fallback: Point,
  size: { width: number; height: number },
  cards: Rect[],
  shift = 0,
): Point {
  const curve = parseCubic(path);
  const shifted = (p: Point) => ({ x: p.x, y: p.y + shift });
  if (!curve) return shifted(fallback);
  let best = shifted(fallback);
  let bestCovered = Infinity;
  for (const t of STEPS) {
    const candidate = shifted(pointAt(curve, t));
    const covered = cards.reduce((sum, card) => sum + overlap(candidate, size, card), 0);
    if (covered === 0) return candidate;
    // Needing a clear half-pixel gain keeps ties (including floating-point
    // noise) at the point nearest the middle.
    if (covered < bestCovered - 0.5) {
      best = candidate;
      bestCovered = covered;
    }
  }
  return best;
}
