import { expect, it } from "vitest";
import { mirrorShortcut, mirrorPoint, selectionRect } from "./mirror-input";
it("uses the real image area for wide and narrow right panels", () => {
  const rect = { left: 10, top: 20, width: 400, height: 400 };
  expect(mirrorPoint(rect, 800, 400, 210, 220)).toEqual({ x: 0.5, y: 0.5 });
  expect(mirrorPoint(rect, 800, 400, 110, 170)).toEqual({ x: 0.25, y: 0.25 });
  expect(mirrorPoint(rect, 800, 400, 110, 119)).toBeNull();
  expect(mirrorPoint(rect, 400, 800, 109, 220)).toBeNull();
  expect(mirrorPoint(rect, 400, 800, 310, 220)).toBeNull();
  expect(mirrorPoint(rect, 0, 0, 110, 170)).toBeNull();
});

it("crops the chosen region in captured pixels even when dragging backwards", () => {
  expect(selectionRect({ x: 0.75, y: 0.6 }, { x: 0.25, y: 0.1 }, 800, 500)).toEqual({
    x: 200,
    y: 50,
    width: 400,
    height: 250,
  });
  expect(selectionRect({ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5 }, 800, 500)).toBeNull();
  expect(selectionRect({ x: 0.5, y: 0.5 }, { x: 2, y: 1 }, 800, 500)).toBeNull();
});

it("keeps composition, native editing and OS shortcuts local", () => {
  const press = (
    key: string,
    mods: Partial<KeyboardEvent> = {},
    mode: Parameters<typeof mirrorShortcut>[1] = "edit",
  ) =>
    mirrorShortcut(
      {
        key,
        code: key,
        isComposing: false,
        keyCode: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        ...mods,
      },
      mode,
    );
  for (const key of ["a", "c", "x", "v", "z", "q", "w"])
    expect(press(key, { metaKey: true })).toBeUndefined();
  for (const key of ["ArrowLeft", "ArrowRight", "ArrowDown", "ArrowUp", "Backspace", "Delete"])
    expect(press(key)).toBeUndefined();
  expect(press("Enter", { isComposing: true })).toBeUndefined();
  expect(press("Enter", { keyCode: 229 })).toBeUndefined();
  expect(press("Enter", { shiftKey: true }, "multi")).toBeUndefined();
  expect(press("Tab")).toBe("nextField");
  expect(press("Tab", { shiftKey: true })).toBe("previousField");
  expect(press("Escape")).toBe("escape");
  expect(press("ㄹ", { code: "KeyF", metaKey: true })).toBe("search");
  expect(press("Enter", { shiftKey: true }, "search")).toBe("previous");
  expect(press("r", { metaKey: true })).toBe("reload");
  expect(press("r", { ctrlKey: true, shiftKey: true })).toBeUndefined();
});
