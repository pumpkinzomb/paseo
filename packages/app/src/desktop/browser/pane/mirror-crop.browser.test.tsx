import { it, expect, vi } from "vitest";
import { commands } from "vitest/browser";
import { render } from "@testing-library/react";
import { MirrorCrop } from "./mirror-crop.electron";

const size = { width: 200, height: 200 };
it("selects only visible Chrome pixels without forwarding the pointer gesture", async () => {
  const canvas = document.createElement("canvas");
  canvas.width = 400;
  canvas.height = 200;
  const crop = vi.fn();
  const ui = render(
    <div style={size}>
      <MirrorCrop image={canvas.toDataURL()} alt="crop-fixture" color="green" onCrop={crop} />
    </div>,
  );
  try {
    const img = ui.getByAltText("crop-fixture") as HTMLImageElement;
    await img.decode();
    const drag = (top: number) =>
      commands.pointerPath('img[alt="crop-fixture"]', [
        { x: 0.25, y: top },
        { x: 0.75, y: 0.625 },
      ]);
    await drag(0.1);
    expect(crop).not.toHaveBeenCalled();
    await drag(0.375);
    expect(crop).toHaveBeenCalledOnce();
    const [url, region] = crop.mock.calls[0]!;
    const output = new Image();
    output.src = url;
    await output.decode();
    expect(region.x).toBeCloseTo(100, -1);
    expect(region.y).toBeCloseTo(50, -1);
    expect(output.width).toBeCloseTo(200, -1);
    expect(output.height).toBeCloseTo(100, -1);
  } finally {
    ui.unmount();
  }
});
