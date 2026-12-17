# Document file preview

File cards open in the existing Explorer dock. They do not create another main pane. Documents,
workbooks and the browser share its tab rail; ordinary code editing retains its existing placement.

## PDF viewer (web and desktop)

`file-panels/document-frame/index.web.tsx` classifies the local file Blob by MIME type. PDFs use the
app-owned PDF.js viewer, not Chromium's fixed-width internal PDF UI. Other types keep the fully
sandboxed frame. The native adapter is unchanged; mobile device QA is not claimed.

- Page thumbnails start at **110 px**, with a **72–240 px** user range. The boundary is a 2 px
  line with a transparent 10 px grab region, using the requested sidebar thickness. Pointer capture supports
  dragging; cancellation restores the initial width. Arrow keys resize by 8 px (Shift: 20), Home/End
  choose the limits, and double-click restores 110 px.
- The toggle collapses thumbnails. Narrow containers under 360 px hide them without overwriting the
  stored preference; resizing wider restores them. Width/collapse are device-local preferences, not
  document content. Source-checked iframe messages and validated values form the persistence boundary.
- The body starts in fit-width mode, including mixed landscape/portrait pages. Page input, previous/next,
  zoom and selectable text are available. Visible pages and thumbnails render lazily; offscreen bitmap
  memory is released. Canvas dimensions/pixel counts and document size/page count are bounded.
- Source changes clear prior pages, cancel earlier work and ignore stale completion. Invalid,
  unsupported or password-protected files show an error and offer the original browser viewer.
  Full Acrobat editing, annotation actions and PDF form scripting are not provided.

PDF.js core, matching parser Worker, CMaps, fonts and image-decoder WASM assets are bundled locally by
`pnpm run build:pdf-runtime`, included in app dependency builds. No runtime CDN, cloud upload, OAuth
transfer or browser account login is involved. Worker parsing is retained; drawing occurs within the
isolated viewer frame, with library cooperative rendering. The optional new renderer-worker API is
explicitly disabled. Native canvas dependencies are not used by this browser runtime.

The opaque iframe permits only its bundled script, local Blob Worker/fonts/images and decoder WASM.
It has no same-origin capability, remote connect permission, PDF scripting engine, navigation or form
execution. Raw PDF bytes cross the bridge as a transferred ArrayBuffer. The host accepts preference
messages only from that iframe. PDF text is rendered through the library's text layer, not raw HTML.

The initial 5.x candidate was rejected after npm's public advisory API reported
`GHSA-hq66-cqwq-w95j`. The exact fixed dependency is **pdfjs-dist 6.5.438**; generated runtime version is
checked against the installed package before browser tests so an old bundle cannot pass validation.
Bundled third-party code retains its Apache-2.0 licensing notices.

## Verification

`pnpm run test:pdf-viewer` generates the engine and runs an isolated localhost Playwright harness with
synthetic PDF files. It checks real page/text rendering, resizing, keyboard control, collapse,
restoration, mixed page orientation, damaged file recovery, rapid source changes, lazy rendering of an
80-page document, offscreen bitmap disposal, no external requests and non-execution of a PDF OpenAction.
It writes screenshots/logs only under `.lab/pdf-browser`. App Vitest browser tests additionally check
actual DocumentFrame routing, host persistence/source validation, error recovery and non-PDF isolation.

Spreadsheet previews keep the existing read-only sheet tabs and Office renderer. PPT/PPTX preview is
not implemented by this PDF change; its future slide viewer is separate work.

## Document actions

The artifact header has 12 px horizontal title padding and icon-only original/download/print controls
with accessible names and tooltips. Original opens the existing canonical source link. Download reads
the actual cached PDF/DOCX/XLSX bytes through the normal file handle, validates the content-addressed
sibling path and format, and gives the download a readable filename. It does not pretend a PDF export
is a Word document or promise a fresh/live Google export. Native mobile download is not added here.

PDF print is explicit-user-action only. It prepares every page separately at 150 dpi in an isolated
print layout, retains portrait/landscape page dimensions, invokes the print dialog, and releases the
layout and Blob images after printing/cancellation. It does not print only the currently virtualized
pages or silently send a printer job. The viewer sandbox adds only `allow-modals` for the print API;
no same-origin or external-network access is granted. Printing is bounded to 200 pages, 128 million
prepared pixels and 64 MiB of PNG data; larger documents explicitly request downloading and printing
from a full PDF viewer rather than reducing quality or dropping pages. File changes abort preparation.
Automatic renderer handoff is held while PDF print preparation/dialog activity is pending.
Office print, physical printer behavior and platform print-dialog interaction are not claimed tested.
`node packages/app/scripts/test-pdf-print.mjs` validates generated print PDF page count/orientation
using synthetic files without opening a real printer dialog or sending paper output.

## Original file vs preview

`download` is an optional, typed descriptor separate from the preview's `content`. PDF can be the
page renderer while the download asset is the actual DOCX/XLSX/PPTX. `originalName` remains a legacy
preview input name; it must not be used to pretend a Google-native PDF export is an editable original.
Native Google Docs require DOCX, Sheets require XLSX, and Slides require PPTX. The tool exports both
from the same known source when using PDF preview, stores each byte-for-byte under its own content
hash, and rejects a missing/wrong editable original or a PDF simply renamed to an Office extension.
The caller must refresh both exports if the source changes; this is not an atomic Google revision
snapshot. A local PDF's actual original remains PDF. Existing local DOCX/XLSX artifacts remain valid.

Legacy Google PDF previews can still display/print, but their download action is disabled with an
original-export-needed label until refreshed with the editable source. PPTX download metadata is
supported with a separately supplied PDF preview; a general local PPTX-to-PDF converter is not added.
Download-only Office bytes undergo bounded ZIP/part validation without entering Quick Look; ordinary
external links and embedded chart workbooks are preserved. This does not relax the renderer's existing
active/external-content restrictions. No Office binary is executed or externally fetched by storing it.

## Live local Excel preview

Open a saved workspace `.xlsx` from Files or a chat file card. The existing document dock
shows the workbook with sheet tabs and zoom. The pane watches the same file handle and
refreshes after disk writes, preserving the selected sheet when it still exists. A lead or
worker can call `show_rendered_file` with `previewMode: "live"`, format `xlsx`, and a local
workspace file to obtain that card. This works independently of the model provider. It
shows saved files, not unsaved keystrokes, and does not edit cells or link a Google account.

The client sends only size-bounded file bytes back to the connected host's existing
document preview plugin. The preview takes up to 8 MiB of XLSX input; the host validates
the ZIP before rendering it through macOS Quick Look and discards the conversion scratch.
No path, remote URL, or network permission is accepted by the rendering endpoint.
Local and rendered snapshots use the same isolated, non-scriptable Office frame.

## Office Studio: shared editing in the Files dock

An interactive Paseo agent can use `create_office_studio` to make a workbook, document,
or slide deck in the current workspace's `Office Studio` folder. Open the returned
chat card in the existing Files dock. The user can edit workbook cells, document
paragraphs, and slide titles/bodies directly. Claude, Codex, and other agents capable
of calling Paseo tools read and edit the same document through `read_office_studio`
and `edit_office_studio`.

The daemon commits each real edit to the shared Studio file and the existing file
watcher updates the view. This is operation-level feedback, not simulated cursor
motion or token-by-token typing. Both user and agent write against an exact revision;
a stale edit is rejected and the user keeps their unsaved draft for review. The
preview for ordinary XLSX files is unchanged.

`export_office_studio` and the editor's export action produce real XLSX, DOCX, or PPTX
files without overwriting the original. An optional same-workspace source file can
be linked as a reference; this does not import it or sync edits back to it. Excel
cells accept numbers, text, and a limited set of formulas: A1 references (also
to other sheets), SUM, and AVERAGE. The grid recalculates after a saved edit,
and XLSX export keeps the expressions and their calculated values. Prefix an
entry with an apostrophe to keep it as text. Previously saved text stays text.
Advanced functions, formatting, charts, rich Word layout, and slide masters
are not editable in Studio.
