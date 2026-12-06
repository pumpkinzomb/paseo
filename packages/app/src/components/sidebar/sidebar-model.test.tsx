/**
 * @vitest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { SidebarModelProvider, useSidebarModel } from "./sidebar-model";

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Provider({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <SidebarModelProvider active>{children}</SidebarModelProvider>
    </QueryClientProvider>
  );
}

describe("sidebar model", () => {
  // Every sidebar surface reads this model, so a new value re-renders the whole sidebar.
  it("keeps the model while a render changes none of its inputs", () => {
    const { result, rerender } = renderHook(() => useSidebarModel(), { wrapper: Provider });
    const previous = result.current;

    rerender();

    expect(result.current).toBe(previous);
  });
});
