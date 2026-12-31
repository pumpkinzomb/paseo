import { memoryLinkResolver } from "@getpaseo/protocol/memory-quality";
import type { OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import {
  forceSimulation,
  forceX,
  forceY,
  forceLink,
  forceCollide,
  forceManyBody,
  type SimulationNodeDatum,
} from "d3-force";

type Note = OwnerMemorySnapshot["entries"][number];
type Node = Omit<SimulationNodeDatum, "fx" | "fy"> & {
  note: Note;
  missing: string[];
  degree: number;
};
interface Edge {
  source: Node;
  target: Node;
  explicit: boolean;
}
export function buildMemoryMap(
  entries: Note[],
  insights: Array<{ key: string; related: string[] }> = [],
  settle = true,
) {
  const nodes: Node[] = entries.map((note) => ({ note, degree: 0, missing: [] }));
  const resolve = memoryLinkResolver(entries.map((entry) => entry.key));
  const lookup = new Map(nodes.map((n) => [n.note.key, n]));
  const edges = new Map<string, Edge>();
  function link(source: Node, name: string, explicit: boolean) {
    const target = lookup.get(resolve(name) ?? "");
    if (!target) {
      if (explicit && !source.missing.includes(name)) source.missing.push(name);
      return;
    }
    if (source === target) return;
    const key = JSON.stringify([source.note.key, target.note.key].sort());
    if (edges.has(key)) return;
    edges.set(key, { source, target, explicit });
    source.degree++;
    target.degree++;
  }
  for (const node of nodes) {
    for (const match of node.note.text.matchAll(
      /\[\[([^[\]#|\n]+)(?:#[^[\]|\n]*)?(?:\|[^[\]\n]*)?\]\]/gu,
    ))
      link(node, match[1]!.trim(), true);
  }
  for (const insight of insights) {
    const node = lookup.get(resolve(insight.key) ?? "");
    if (node) for (const name of insight.related) link(node, name, false);
  }
  const links = Array.from(edges.values());
  // Settle once, without keeping an animation timer alive.
  if (settle)
    forceSimulation(nodes)
      .stop()
      .force("x", forceX(0).strength(0.07))
      .force("y", forceY(0).strength(0.1))
      .force("charge", forceManyBody().strength(-280))
      .force("link", forceLink<Node, Edge>(links).distance(68).strength(0.6))
      .force("spacing", forceCollide(28))
      .tick(nodes.length > 200 ? 50 : 110);
  return { nodes, links };
}

export function projectMemoryMap(
  graph: ReturnType<typeof buildMemoryMap>,
  width: number,
  height: number,
  zoom: number,
  focus?: string,
) {
  const { nodes, links } = graph;
  const selected = nodes.find((n) => n.note.key === focus);
  const xs = nodes.map((n) => n.x ?? 0),
    ys = nodes.map((n) => n.y ?? 0);
  const minX = Math.min(...xs, 0),
    minY = Math.min(...ys, 0);
  const dx = Math.max(...xs, 0) - minX,
    dy = Math.max(...ys, 0) - minY;
  const scale =
    Math.max(0.05, Math.min(1.8, (width - 84) / Math.max(1, dx), (height - 66) / Math.max(1, dy))) *
    zoom;
  const neighbors = new Set(
    links.flatMap((l) => {
      if (l.source === selected) return [l.target];
      return l.target === selected ? [l.source] : [];
    }),
  );
  const centerX = zoom > 1 && selected ? selected.x! : minX + dx / 2;
  const centerY = zoom > 1 && selected ? selected.y! : minY + dy / 2;
  const points = nodes.map((n) => ({
    node: n,
    x: width / 2 + (n.x! - centerX) * scale,
    y: height / 2 + (n.y! - centerY) * scale,
    active: n === selected || neighbors.has(n),
    label: false,
  }));
  const labels: typeof points = [];
  for (const p of points.toSorted(
    (a, b) =>
      Number(b.node === selected) - Number(a.node === selected) ||
      Number(b.active) - Number(a.active) ||
      b.node.degree - a.node.degree,
  )) {
    if (
      p.node !== selected &&
      (labels.some((q) => Math.abs(q.x - p.x) < 82 && Math.abs(q.y - p.y) < 20) ||
        points.some((q) => q !== p && Math.abs(q.x - p.x) < 50 && Math.abs(q.y - p.y - 21) < 16))
    )
      continue;
    p.label = true;
    labels.push(p);
  }
  return { points, neighbors, selected };
}
