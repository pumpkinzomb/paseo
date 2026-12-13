import { fireEvent, render } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { SidebarRecoverySummary } from "./sidebar-recovery-summary";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key.endsWith("needsReview")
      ? "확인 필요"
      : "아래 항목의 담당 Lead 또는 작업공간 용도를 아직 확인할 수 없어요. 항목은 계속 열 수 있어요.",
  }),
}));

test("keeps a narrow sidebar compact until the reader opens ownership details", () => {
  const { getByRole, queryByText, getByText } = render(
    <div style={{ width: 260 }}>
      <SidebarRecoverySummary id="host:room" count={3} />
      <div>기존 세션</div>
    </div>,
  );
  const row = getByRole("button", { name: "확인 필요 (3)" });
  expect(row.getBoundingClientRect().height).toBeLessThanOrEqual(36);
  expect(row.getAttribute("aria-expanded")).toBe("false");
  expect(queryByText(/작업공간 용도/)).toBeNull();
  fireEvent.click(row);
  expect(row.getAttribute("aria-expanded")).toBe("true");
  expect(getByText(/작업공간 용도/).textContent).toContain("항목은 계속 열 수 있어요");
  expect(getByText("기존 세션")).toBeTruthy();
  fireEvent.click(row);
  expect(queryByText(/작업공간 용도/)).toBeNull();
});
