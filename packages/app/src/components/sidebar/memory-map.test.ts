import { expect, it } from "vitest";
import { buildMemoryMap, projectMemoryMap } from "./memory-map";
function note(key: string, text = "") {
  return { key, text, updatedAt: new Date(0).toISOString(), source: { kind: "settings" as const } };
}
it("keeps all explicit links, separates suggested links and ignores foreign targets", () => {
  const entries = [
    note("A", "[[b|alias]] [[B]] [[C]] [[D]] [[E]] [[F]] [[A]] [[missing]]"),
    ...Array.from("BCDEFGH", (k) => note(k)),
  ];
  const graph = buildMemoryMap(entries, [{ key: "B", related: ["A", "G", "external"] }]);
  expect(graph.links).toHaveLength(6);
  expect(graph.links.filter((l) => l.explicit)).toHaveLength(5);
  expect(graph.nodes[0]?.missing).toEqual(["missing"]);
  expect(graph.nodes[7]?.degree).toBe(0);
  expect(projectMemoryMap(graph, 280, 330, 1, "B").neighbors.size).toBe(2);
  expect(entries[0]).not.toHaveProperty("x");
});
it.each([1, 20, 64, 256])("fits %i entries in a narrow panel and recenters zoom", (count) => {
  const graph = buildMemoryMap(
    Array.from({ length: count }, (_, i) => note(String(i), i ? "[[0]]" : "")),
  );
  const { points } = projectMemoryMap(graph, 260, 330, 1);
  expect(points.every((p) => p.x >= 40 && p.x <= 220 && p.y >= 30 && p.y <= 300)).toBe(true);
  expect(projectMemoryMap(graph, 260, 330, 3, "0").points[0]).toMatchObject({
    x: 130,
    y: 165,
    label: true,
  });
});

it("repairs spacing differences only for an unambiguous title", () => {
  const source = note("A", "[[ video   review |editor]]");
  const target = note("Video review");
  expect(buildMemoryMap([source, target]).links).toHaveLength(1);
  const ambiguous = buildMemoryMap([source, target, note("Video  review")]);
  expect(ambiguous.links).toHaveLength(0);
  expect(ambiguous.nodes[0]?.missing).toEqual(["video   review"]);
});
