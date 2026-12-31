// oxlint-disable-next-line import/no-unassigned-import -- Register selection.interrupt before Metro lazily loads zoom.
import "d3-transition";
import ForceGraph from "force-graph";
import { forceLink, forceManyBody, forceCollide, forceX, forceY } from "d3-force";
import type { buildMemoryMap } from "./memory-map";
type Data = ReturnType<typeof buildMemoryMap>;
type Point = Data["nodes"][number];
type Edge = Data["links"][number];
export interface Ink {
  accent: string;
  muted: string;
  fg: string;
  bg: string;
  warning: string;
}
function circle(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, fill: string) {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = fill;
  ctx.fill();
}
function drawNode(
  ctx: CanvasRenderingContext2D,
  n: Point,
  k: number,
  ink: Ink,
  active: boolean,
  dim: boolean,
  labels: { x: number; y: number; half: number }[],
) {
  const x = n.x!,
    y = n.y!,
    r = 4 + Math.min(7, Math.sqrt(n.degree) * 2);
  ctx.save();
  ctx.globalAlpha = dim ? 0.34 : 1;
  const tint = n.missing.length ? ink.warning : ink.accent;
  if (active) circle(ctx, x, y, r + 6 / k, ink.accent + "35");
  circle(ctx, x, y, r, active || n.missing.length ? tint : ink.muted);
  if (!n.degree) circle(ctx, x, y, r * 0.64, ink.bg);
  if (k > 0.66 || active || n.degree >= 3) {
    ctx.font = Math.min(15, Math.max(10, k * 11)) / k + "px -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const label = Array.from(n.note.key);
    const limit = active ? 210 : Math.min(138, Math.max(60, k * 84));
    while (label.length > 1 && ctx.measureText(label.join("")).width * k > limit) label.pop();
    const text = label.join("") + (label.join("") === n.note.key ? "" : "…");
    const half = ctx.measureText(text).width / 2 + 3 / k;
    if (
      !active &&
      labels.some((p) => Math.abs(x - p.x) < half + p.half && Math.abs(y - p.y) * k < 18)
    ) {
      ctx.restore();
      return;
    }
    labels.push({ x, y, half });
    ctx.lineWidth = 3 / k;
    ctx.strokeStyle = ink.bg;
    ctx.lineJoin = "round";
    ctx.strokeText(text, x, y + r + 5 / k);
    ctx.fillStyle = ink.fg;
    ctx.fillText(text, x, y + r + 5 / k);
  }
  ctx.restore();
}
export function mountNetwork(
  host: HTMLDivElement,
  data: Data,
  ink: Ink,
  pick: (n?: Point) => void,
) {
  const el = document.createElement("div");
  host.append(el);
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let selected: Point | undefined, hovered: Point | undefined;
  let initial = true;
  const settled = Promise.withResolvers<void>();
  const graph = new ForceGraph<Point, Edge>(el);
  const labels: { x: number; y: number; half: number }[] = [];
  const near = new Set<Point>();
  const draw = (node: Point, ctx: CanvasRenderingContext2D, k: number) => {
    const focus = hovered ?? selected;
    drawNode(
      ctx,
      node,
      k,
      ink,
      node === focus,
      !!focus && !near.has(node) && node !== focus,
      labels,
    );
  };
  function paint() {
    const focus = hovered ?? selected;
    near.clear();
    for (const link of data.links) {
      if (link.source === focus) near.add(link.target);
      if (link.target === focus) near.add(link.source);
    }
    graph
      .nodeCanvasObject((n, c, k) => draw(n, c, k))
      .linkColor((edge) => {
        if (!focus) return edge.explicit ? ink.accent + "a8" : ink.muted + "90";
        return edge.source === focus || edge.target === focus ? ink.accent : ink.muted + "38";
      });
  }
  function fit() {
    initial = false;
    if (data.nodes.length === 1) {
      graph.centerAt(data.nodes[0]!.x, data.nodes[0]!.y).zoom(1);
      return;
    }
    graph.zoomToFit(0, Math.min(host.clientWidth * 0.18, 78));
    if (graph.zoom() > 2) graph.zoom(2);
  }
  function choose(node?: Point, center = false) {
    selected = node;
    hovered = undefined;
    paint();
    pick(node);
    if (center && node) graph.centerAt(node.x, node.y, reduced ? 0 : 220);
  }
  function resize() {
    graph.width(Math.max(1, host.clientWidth)).height(Math.max(1, host.clientHeight));
  }
  const touched = () => {
    initial = false;
  };
  el.addEventListener("pointerdown", touched, true);
  el.addEventListener("wheel", touched, true);
  resize();
  graph
    .nodeLabel(() => "")
    .linkLabel(() => "")
    .autoPauseRedraw(true)
    .minZoom(0.18)
    .maxZoom(6)
    .warmupTicks(reduced ? 100 : 40)
    .cooldownTicks(reduced ? 1 : 90)
    .d3Force("link", forceLink<Point, Edge>().distance(92).strength(0.45))
    .d3Force("charge", forceManyBody<Point>().strength(-480))
    .d3Force("space", forceCollide<Point>(32))
    .d3Force("x", forceX<Point>(0).strength(0.055))
    .d3Force("y", forceY<Point>(0).strength(0.075))
    .nodePointerAreaPaint((node, color, ctx, k) =>
      circle(ctx, node.x!, node.y!, Math.max(10, 13 / k), color),
    )
    .linkLineDash((l) => (l.explicit ? null : [4, 4]))
    .linkWidth(1.2)
    .onEngineStop(() => settled.resolve())
    .onNodeDrag(() => {
      initial = false;
    })

    .onNodeHover((n) => {
      hovered = n ?? undefined;
      paint();
    })
    .onNodeClick((n) => choose(n))
    .onBackgroundClick(() => choose())
    .onRenderFramePre(() => {
      labels.length = 0;
      if (
        initial &&
        Number.isFinite(data.nodes[0]?.x) &&
        host.clientWidth > 0 &&
        host.clientHeight > 0
      )
        fit();
    })
    .graphData(data);
  paint();
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  return {
    fit,
    choose,
    settled: settled.promise,
    hovered: () => hovered,
    scale: () => graph.zoom(),
    screen: (n: Point) => graph.graph2ScreenCoords(n.x!, n.y!),
    zoom: (factor: number) => graph.zoom(graph.zoom() * factor, reduced ? 0 : 160),
    destroy: () => {
      observer.disconnect();
      graph._destructor();
      el.remove();
    },
  };
}
