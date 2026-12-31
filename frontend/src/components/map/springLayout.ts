import {
  forceCenter,
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from "d3-force";

export type SpringLayoutNode = Readonly<{
  id: string;
  width: number;
  height: number;
}>;
export type SpringLayoutLink = Readonly<{ source: string; target: string }>;
export type SpringLayoutInput = Readonly<{
  nodes: readonly SpringLayoutNode[];
  links: readonly SpringLayoutLink[];
}>;
export type SpringPositions = Record<string, { x: number; y: number }>;
export type SpringLayoutRequest = {
  generation: number;
  input: SpringLayoutInput;
};
export type SpringLayoutResponse =
  | { generation: number; positions: SpringPositions }
  | { generation: number; error: string };

// Change the version when changing geometry, including the pinned solver.
export const SPRING_LAYOUT_VERSION = "d3-force-3.0.0/spring-2";
export const SPRING_LAYOUT_SETTINGS = Object.freeze({
  ticks: 300,
  seed: 1,
  gutter: 32,
  linkGap: 96,
  linkStrength: 0.08,
  chargeStrength: -1600,
  centerStrength: 0.1,
  positionStrength: 0.035,
  velocityDecay: 0.4,
  collisionIterations: 2,
  alphaMin: 0.001,
  maxExpansion: 8,
  maxCoordinate: 10_000_000,
  tolerance: 0.001,
});

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Geometry only: evidence, direction and repeated relationships cannot reheat it. */
export function normalizeSpringInput(input: SpringLayoutInput): SpringLayoutInput {
  const ids = new Set<string>();
  const nodes = input.nodes.map(({ id, width, height }) => {
    if (
      typeof id !== "string" ||
      !id ||
      ids.has(id) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0 ||
      width > SPRING_LAYOUT_SETTINGS.maxCoordinate ||
      height > SPRING_LAYOUT_SETTINGS.maxCoordinate
    ) {
      throw new Error("Invalid Spring node geometry.");
    }
    ids.add(id);
    return { id, width, height };
  });
  nodes.sort((a, b) => compare(a.id, b.id));

  const pairs = new Map<string, SpringLayoutLink>();
  for (const link of input.links) {
    if (
      link.source === link.target ||
      !ids.has(link.source) ||
      !ids.has(link.target)
    )
      continue;
    const [source, target] =
      compare(link.source, link.target) < 0
        ? [link.source, link.target]
        : [link.target, link.source];
    pairs.set(JSON.stringify([source, target]), { source, target });
  }
  const links = [...pairs.values()].sort(
    (a, b) => compare(a.source, b.source) || compare(a.target, b.target),
  );
  return { nodes, links };
}

function randomSource() {
  let state: number = SPRING_LAYOUT_SETTINGS.seed;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

type SimulationNode = SimulationNodeDatum & {
  id: string;
  width: number;
  height: number;
  radius: number;
  x: number;
  y: number;
};
type SimulationLink = SimulationLinkDatum<SimulationNode>;

/** Validate the complete measured card rectangles, not just their centers. */
export function validateSpringPositions(
  input: SpringLayoutInput,
  positions: SpringPositions,
): void {
  const { maxCoordinate, gutter, tolerance } = SPRING_LAYOUT_SETTINGS;
  if (Object.keys(positions).length !== input.nodes.length)
    throw new Error("Incomplete Spring layout.");
  for (const node of input.nodes) {
    const position = Object.prototype.hasOwnProperty.call(positions, node.id)
      ? positions[node.id]
      : undefined;
    if (
      !position ||
      !Number.isFinite(position.x) ||
      !Number.isFinite(position.y) ||
      Math.abs(position.x) + node.width > maxCoordinate ||
      Math.abs(position.y) + node.height > maxCoordinate
    )
      throw new Error("Invalid Spring coordinates.");
  }
  for (let i = 0; i < input.nodes.length; i++) {
    const a = input.nodes[i];
    const pa = positions[a.id];
    for (let j = i + 1; j < input.nodes.length; j++) {
      const b = input.nodes[j];
      const pb = positions[b.id];
      const separated =
        pa.x + a.width + gutter <= pb.x + tolerance ||
        pb.x + b.width + gutter <= pa.x + tolerance ||
        pa.y + a.height + gutter <= pb.y + tolerance ||
        pb.y + b.height + gutter <= pa.y + tolerance;
      if (!separated) throw new Error("Spring cards overlap.");
    }
  }
}

/**
 * D3 collision is a soft constraint. A single bounded uniform expansion removes
 * residual rectangle overlap without replacing the solved topology with a grid.
 * This is finite pairwise work; the caller also owns an end-to-end watchdog.
 */
function settledPositions(nodes: SimulationNode[]): SpringPositions {
  const { gutter, maxExpansion } = SPRING_LAYOUT_SETTINGS;
  let scale = 1;
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i];
    if (!Number.isFinite(a.x) || !Number.isFinite(a.y))
      throw new Error("Invalid Spring coordinates.");
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j];
      const dx = Math.abs(a.x - b.x);
      const dy = Math.abs(a.y - b.y);
      const required = Math.min(
        dx ? ((a.width + b.width) / 2 + gutter) / dx : Infinity,
        dy ? ((a.height + b.height) / 2 + gutter) / dy : Infinity,
      );
      scale = Math.max(scale, required * (1 + 1e-8));
    }
  }
  if (!Number.isFinite(scale) || scale > maxExpansion)
    throw new Error("Spring spacing did not settle.");

  let left = Infinity;
  let top = Infinity;
  for (const node of nodes) {
    left = Math.min(left, node.x * scale - node.width / 2);
    top = Math.min(top, node.y * scale - node.height / 2);
  }
  return Object.fromEntries(
    nodes.map((node) => [
      node.id,
      {
        x: node.x * scale - node.width / 2 - left + gutter,
        y: node.y * scale - node.height / 2 - top + gutter,
      },
    ]),
  );
}

/** Compute once, in the worker. No ticks or mutable simulation records escape. */
export function solveSpringLayout(input: SpringLayoutInput): SpringPositions {
  const normalized = normalizeSpringInput(input);
  if (!normalized.nodes.length) return {};
  const settings = SPRING_LAYOUT_SETTINGS;
  if (normalized.nodes.length === 1) {
    const positions = Object.fromEntries([
      [normalized.nodes[0].id, { x: settings.gutter, y: settings.gutter }],
    ]);
    validateSpringPositions(normalized, positions);
    return positions;
  }

  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const largestRadius = normalized.nodes.reduce(
    (radius, node) => Math.max(radius, Math.hypot(node.width, node.height) / 2),
    0,
  );
  const nodes: SimulationNode[] = normalized.nodes.map((node, index) => {
    const distance = Math.sqrt(index + 0.5) * largestRadius * 1.7;
    const angle = index * goldenAngle;
    return {
      ...node,
      radius: Math.hypot(node.width, node.height) / 2 + settings.gutter / 2,
      x: Math.cos(angle) * distance,
      y: Math.sin(angle) * distance,
      vx: 0,
      vy: 0,
    };
  });
  const links: SimulationLink[] = normalized.links.map((link) => ({ ...link }));
  const simulation = forceSimulation(nodes).stop();
  try {
    simulation
      .randomSource(randomSource())
      .alpha(1)
      .alphaMin(settings.alphaMin)
      .alphaDecay(1 - Math.pow(settings.alphaMin, 1 / settings.ticks))
      .velocityDecay(settings.velocityDecay)
      .force(
        "links",
        forceLink<SimulationNode, SimulationLink>(links)
          .id((node) => node.id)
          .distance(
            (link) =>
              (link.source as SimulationNode).radius +
              (link.target as SimulationNode).radius +
              settings.linkGap,
          )
          .strength(settings.linkStrength),
      )
      .force("charge", forceManyBody().strength(settings.chargeStrength))
      .force("center", forceCenter(0, 0).strength(settings.centerStrength))
      // Centering only translates the centroid; these forces keep disconnected
      // concepts near the rest of the map instead of repelling them indefinitely.
      .force("x", forceX(0).strength(settings.positionStrength))
      .force("y", forceY(0).strength(settings.positionStrength))
      .force(
        "collision",
        forceCollide<SimulationNode>((node) => node.radius)
          .strength(1)
          .iterations(settings.collisionIterations),
      )
      .tick(settings.ticks);
    const positions = settledPositions(nodes);
    validateSpringPositions(normalized, positions);
    return positions;
  } finally {
    simulation.stop();
  }
}
