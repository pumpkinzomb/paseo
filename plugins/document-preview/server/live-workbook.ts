import { lstat, mkdtemp, rm, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DOCUMENT_PREVIEW_MAX_BYTES,
  LIVE_WORKBOOK_MAX_BYTES,
  liveWorkbookPreviewRpc,
} from "@getpaseo/plugin";
import { OfficePreviewError, renderOfficeFile } from "./office-render.js";
import { validateOfficeArchive } from "./office-zip.js";

export async function resolveLiveWorkspaceWorkbook(cwd: string, input: string) {
  const root = await realpath(cwd);
  const file = path.resolve(root, input);
  if (
    !file.startsWith(root + path.sep) ||
    !/\.xlsx$/i.test(file) ||
    (await realpath(file)) !== file
  )
    throw Error("Live preview requires a physical .xlsx file in the workspace");
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > LIVE_WORKBOOK_MAX_BYTES)
    throw Error("Not a supported workspace workbook");
  return file;
}

// The UI serializes refreshes per tab; also cap host-side parallel work across clients.
let running = 0;
export async function renderLiveWorkbook(
  input: Uint8Array,
  render: typeof renderOfficeFile = renderOfficeFile,
) {
  const bytes = Buffer.from(liveWorkbookPreviewRpc.input.parse(input));
  if (process.platform !== "darwin" && render === renderOfficeFile)
    throw new OfficePreviewError("UNSUPPORTED_HOST");
  if (running >= 2) throw new OfficePreviewError("RENDER_FAILED");
  running++;
  try {
    await validateOfficeArchive(bytes, "xlsx");
    const temp = await mkdtemp(path.join(await realpath(tmpdir()), "paseo-workbook-"));
    try {
      const workbook = path.join(temp, "workbook.xlsx");
      await writeFile(workbook, bytes, { mode: 0o600, flag: "wx" });
      const rendered = await render(
        workbook,
        path.join(temp, "preview"),
        "xlsx",
        AbortSignal.timeout(30_000),
      );
      if (rendered.content.kind !== "workbook") throw new OfficePreviewError("INVALID_OUTPUT");
      const result = { content: rendered.content, missingResources: rendered.missingResources };
      if (Buffer.byteLength(JSON.stringify(result)) > DOCUMENT_PREVIEW_MAX_BYTES)
        throw new OfficePreviewError("PREVIEW_TOO_LARGE");
      return liveWorkbookPreviewRpc.output.parse(result);
    } finally {
      // Only this call's disposable directory; never the source workbook.
      await rm(temp, { recursive: true, force: true });
    }
  } finally {
    running--;
  }
}
