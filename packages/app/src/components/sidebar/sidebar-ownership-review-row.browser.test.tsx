import { render, waitFor } from "@testing-library/react";
import { page, userEvent } from "@vitest/browser/context";
import { expect, test, vi } from "vitest";
import { SidebarOwnershipReviewRow } from "./sidebar-ownership-review-row";

const details = "담당 Lead 또는 작업공간 용도를 아직 확인할 수 없어요.";
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: () => details }) }));

test("marks only the affected row and shows the reason without resizing a narrow sidebar", async () => {
  const { container, getByRole, queryByText } = render(
    <div data-testid="test-sidebar" style={{ width: 260 }}>
      <div>정상 항목</div>
      <SidebarOwnershipReviewRow id="host:task">
        <div>확인이 필요한 항목</div>
      </SidebarOwnershipReviewRow>
    </div>,
  );
  const sidebar = container.querySelector('[data-testid="test-sidebar"]')!;
  const height = sidebar.getBoundingClientRect().height;
  const marker = getByRole("button", { name: details });
  expect(marker.getBoundingClientRect().width).toBeLessThanOrEqual(28);
  expect(container.querySelectorAll('[data-testid^="sidebar-ownership-review-"]')).toHaveLength(1);
  expect(queryByText(details)).toBeNull();
  await userEvent.hover(page.getByTestId("sidebar-ownership-review-host:task"));
  await waitFor(() => expect(queryByText(details)).not.toBeNull());
  expect(sidebar.getBoundingClientRect().height).toBe(height);
});
