// Shared SDK entry. Keep runtime-specific imports and re-exports on /client or /server.
export type {
  PluginFontSizes,
  PluginTheme,
  PluginWorkspaceSnapshot,
  PluginAgentSnapshot,
  PluginProjectSnapshot,
  PluginTerminalSnapshot,
  WorkspaceIndicator,
  PluginThemeColors,
  PluginThemeContribution,
  PluginAttachmentSourceContribution,
  PluginTimelineData,
  PluginTimelineItem,
  PluginTimelineTransformResult,
  PluginCleanup,
} from "./contracts.js";
export { defineSettings, settingsRpc, type SettingsDefinition } from "./settings.js";
export {
  defineAttachmentSource,
  PluginAttachmentItemSchema,
  PluginAttachmentSearchPayloadSchema,
  type PluginAttachmentItem,
  type PluginAttachmentSearchPayload,
} from "./attachments.js";
export {
  defineRpc,
  defineSubscription,
  type PluginRpcContract,
  type PluginSubscriptionContract,
  type RpcInput,
  type RpcOutput,
  type SubscriptionEvent,
  type SubscriptionInput,
} from "./rpc.js";

export type { PluginText, PluginMessage } from "./text.js";
export {
  findSvgIconProblem,
  PLUGIN_SVG_ICON_MAX_BYTES,
  type PluginIconProps,
  type PluginSerializableIcon,
  type PluginSvgIcon,
} from "./icons.js";
export {
  DocumentPreviewArtifactSchema,
  LIVE_WORKBOOK_MAX_BYTES,
  liveWorkbookPreviewRpc,
  DocumentOriginalDownloadSchema,
  googleDocumentDownloadFormat,
  type DocumentDownloadFormat,
  DOCUMENT_PREVIEW_MAX_BYTES,
  type DocumentPreviewArtifact,
} from "./document-preview.js";
export {
  STUDIO_FILE_MAX_BYTES,
  STUDIO_MAX_ROWS,
  STUDIO_MAX_COLUMNS,
  STUDIO_MAX_ITEMS,
  STUDIO_MAX_SHEETS,
  StudioKindSchema,
  StudioTitleSchema,
  StudioContentSchema,
  StudioDocumentSchema,
  StudioEditSchema,
  studioApplyRpc,
  studioExportRpc,
  type StudioContent,
  type StudioDocument,
  type StudioEdit,
  type StudioCell,
} from "./office-studio.js";
export {
  createStudioFormulaEvaluator,
  studioCellFromInput,
  studioCellInput,
  studioExcelFormula,
} from "./studio-formulas.js";
