import type { ConceptMap, MapEdge, MapNode } from "../../lib/api";

export type NavigationEdge = MapEdge & { id: string; tree: boolean };
export type MapForest = {
  nodes: MapNode[];
  byId: Map<string, MapNode>;
  roots: string[];
  edges: NavigationEdge[];
  children: Map<string, NavigationEdge[]>;
  outgoing: Map<string, NavigationEdge[]>;
  parent: Map<string, string>;
};

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const content = (edge: MapEdge) =>
  JSON.stringify([
    edge.source,
    edge.target,
    edge.relation,
    edge.confidence,
    edge.citations.map((c) => [c.passage_id, c.location, c.quote]),
  ]);
function hash(text: string) {
  let value = 2166136261;
  for (let index = 0; index < text.length; index++) {
    value = Math.imul(value ^ text.charCodeAt(index), 16777619);
  }
  return (value >>> 0).toString(36);
}

/** A navigation forest, not a claim that the server's directed graph is a tree.
 * Every concept is visited once. Parallel edges, cycles and shared children
 * remain relationships and receive distinct, presentation-only identifiers. */
export function buildForest(
  map: Pick<ConceptMap, "nodes" | "edges">,
): MapForest {
  const nodes = [...map.nodes].sort((a, b) => compare(a.id, b.id));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const serialized = map.edges
    .filter((edge) => byId.has(edge.source) && byId.has(edge.target))
    .map((edge) => ({ edge, key: content(edge) }))
    .sort((a, b) => compare(a.key, b.key));
  const counts = new Map<string, number>();
  const distinct = new Map(
    [...new Set(serialized.map((item) => item.key))].map((key, i) => [key, i]),
  );
  const edges = serialized.map(({ edge, key }) => {
    const occurrence = counts.get(key) ?? 0;
    counts.set(key, occurrence + 1);
    // The content rank also makes rare hash collisions unambiguous.
    return {
      ...edge,
      id: `edge-${hash(key)}-${distinct.get(key)}-${occurrence}`,
      tree: false,
    };
  });
  const children = new Map(
    nodes.map((node) => [node.id, [] as NavigationEdge[]]),
  );
  const outgoing = new Map(
    nodes.map((node) => [node.id, [] as NavigationEdge[]]),
  );
  const incoming = new Set(edges.map((edge) => edge.target));
  edges.forEach((edge) => outgoing.get(edge.source)!.push(edge));
  const roots: string[] = [];
  const parent = new Map<string, string>();
  const seen = new Set<string>();
  function visit(id: string) {
    seen.add(id);
    for (const edge of outgoing.get(id)!) {
      if (seen.has(edge.target)) continue;
      edge.tree = true;
      children.get(id)!.push(edge);
      parent.set(edge.target, id);
      visit(edge.target);
    }
  }
  for (const node of [
    ...nodes.filter((node) => !incoming.has(node.id)),
    ...nodes,
  ]) {
    if (seen.has(node.id)) continue;
    roots.push(node.id);
    visit(node.id);
  }
  return { nodes, byId, roots, edges, children, outgoing, parent };
}

export function descendants(forest: MapForest, id: string): string[] {
  return (forest.children.get(id) ?? []).flatMap((edge) => [
    edge.target,
    ...descendants(forest, edge.target),
  ]);
}

export function visibleConcepts(
  forest: MapForest,
  collapsed: ReadonlySet<string>,
): Set<string> {
  const visible = new Set<string>();
  function visit(id: string) {
    visible.add(id);
    if (!collapsed.has(id))
      forest.children.get(id)?.forEach((edge) => visit(edge.target));
  }
  forest.roots.forEach(visit);
  return visible;
}

export function revealAncestors(
  forest: MapForest,
  collapsed: ReadonlySet<string>,
  id: string,
): Set<string> {
  const next = new Set(collapsed);
  for (
    let parent = forest.parent.get(id);
    parent;
    parent = forest.parent.get(parent)
  )
    next.delete(parent);
  return next;
}

/** Stable coordinates in navigation order; non-tree links do not affect layout. */
export function layoutForest(
  forest: MapForest,
): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>();
  let row = 0;
  function visit(id: string, depth: number): number {
    const children = forest.children.get(id) ?? [];
    const childRows = children.map((edge) => visit(edge.target, depth + 1));
    const y = childRows.length
      ? (childRows[0] + childRows[childRows.length - 1]) / 2
      : row++ * 260;
    positions.set(id, { x: depth * 410, y });
    return y;
  }
  forest.roots.forEach((id) => {
    visit(id, 0);
    row++;
  });
  return positions;
}
