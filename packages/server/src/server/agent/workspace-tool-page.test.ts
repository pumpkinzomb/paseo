import { expect, test } from "vitest";
import { selectWorkspaceToolPage } from "./workspace-tool-page.js";

const rows = Array.from({ length: 231 }, (_, i) => ({
  workspaceId: String(i).padStart(3, "0"),
  projectId: i % 2 ? "a" : "b",
  cwd: "/Volumes/SSD/네코/" + i,
  title: "제목 🐈".repeat(8),
  metadata: { summary: "상세 정보".repeat(i === 2 ? 20000 : 15) },
})).toReversed();

test("all workspaces remain reachable by exact path and ID across scoped byte-bounded pages", () => {
  const output: string[] = [];
  let offset = 0;
  let omitted = false;
  for (let i = 0; i < rows.length; i++) {
    const page = selectWorkspaceToolPage(rows, { projectId: "b", offset, limit: 200 });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(6144);
    for (const row of page.workspaces) {
      expect(row.cwd).toBe(rows.find((original) => original.workspaceId === row.workspaceId)?.cwd);
      expect(row.projectId).toBe("b");
      output.push(row.workspaceId);
    }
    omitted ||= Boolean(page.detailsOmitted);
    if (page.nextOffset === undefined) break;
    expect(page.nextOffset).toBeGreaterThan(offset);
    offset = page.nextOffset;
  }
  expect(new Set(output)).toEqual(
    new Set(rows.filter((row) => row.projectId === "b").map((row) => row.workspaceId)),
  );
  expect(output).toHaveLength(116);
  expect(omitted).toBe(true);
});
