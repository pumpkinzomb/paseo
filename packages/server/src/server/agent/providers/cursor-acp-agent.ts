import { homedir } from "node:os";
import { zSessionConfigOption } from "@agentclientprotocol/sdk/dist/schema/zod.gen.js";
import type { Logger } from "pino";
import { z } from "zod";

import type {
  AgentClient,
  AgentModelDefinition,
  AgentPersistenceHandle,
  AgentPromptInput,
} from "../agent-sdk-types.js";
import {
  deriveSelectorOptions,
  type ACPCatalogModelResolverContext,
  type ACPConfigFeatureOption,
} from "./acp-agent.js";
import { createProviderEnv } from "../provider-launch-config.js";
import { GenericACPAgentClient } from "./generic-acp-agent.js";
import {
  assertCursorStorageIdle,
  deleteCursorNativeSession,
  inspectCursorNativeTaskDeletion,
} from "./cursor-native-session-deletion.js";

interface CursorACPAgentClientOptions {
  logger: Logger;
  command: [string, ...string[]];
  env?: Record<string, string>;
  providerId?: string;
  label?: string;
}

const CURSOR_INITIAL_COMMANDS_WAIT_TIMEOUT_MS = 10_000;
const CURSOR_CLIENT_CAPABILITY_META = {
  parameterizedModelPicker: true,
};

export const CURSOR_FAST_FEATURE_OPTION: ACPConfigFeatureOption = {
  id: "fast",
  configId: "fast",
  label: "Fast",
  description: "Cursor fast mode",
  tooltip: "Select Cursor fast mode",
  icon: "zap",
};

const CursorModelCatalogSchema = z.object({
  models: z.array(
    z.object({
      value: z.string().min(1),
      name: z.string(),
      configOptions: z.array(zSessionConfigOption),
    }),
  ),
});

// Cursor model switches persist CLI preferences, even in a throwaway probe session.
// Its extension returns each model's parameter definitions without selecting it.
export async function resolveCursorCatalogModels({
  connection,
  models,
  provider,
  runRequest,
}: ACPCatalogModelResolverContext): Promise<AgentModelDefinition[]> {
  const catalog = await runRequest(() => fetchCursorModelCatalog(connection));
  const currentModelId = models.find((model) => model.isDefault)?.id;

  return catalog.models.map((model) => {
    const thinkingOptions = deriveSelectorOptions(model.configOptions, "thought_level");
    const defaultThinkingOptionId = thinkingOptions.find((option) => option.isDefault)?.id;
    return {
      provider,
      id: model.value,
      label: model.name,
      isDefault: model.value === currentModelId,
      thinkingOptions: thinkingOptions.length > 0 ? thinkingOptions : undefined,
      defaultThinkingOptionId,
    };
  });
}

async function fetchCursorModelCatalog(connection: ACPCatalogModelResolverContext["connection"]) {
  try {
    const response = await connection.extMethod("cursor/list_available_models", {});
    return CursorModelCatalogSchema.parse(response);
  } catch (error) {
    const extensionUnavailable =
      typeof error === "object" && error !== null && "code" in error && error.code === -32601;
    if (extensionUnavailable) {
      throw new Error(
        "Update Cursor CLI: this version does not support cursor/list_available_models.",
        { cause: error },
      );
    }
    throw error;
  }
}

// Cursor's interactive CLI handles these commands itself; Cursor ACP does not
// provide that native operation. A session/prompt would become a normal turn
// instead of compacting the provider's context.
export function validateCursorACPPrompt(prompt: AgentPromptInput): void {
  let text: string;
  if (typeof prompt === "string") {
    text = prompt;
  } else {
    const [block] = prompt;
    if (prompt.length !== 1 || block?.type !== "text") return;
    text = block.text;
  }
  if (/^\/(?:summarize|compress|compact)(?:[ \t]+[^\r\n]*)?$/i.test(text.trim())) {
    throw new Error(
      "Cursor ACP does not support native context compaction. No command was sent to Cursor.",
    );
  }
}

export class CursorACPAgentClient extends GenericACPAgentClient {
  private readonly cursorCommand: readonly [string, ...string[]];

  constructor(options: CursorACPAgentClientOptions) {
    super({
      logger: options.logger,
      command: options.command,
      env: options.env,
      providerId: options.providerId,
      label: options.label,
      usageProvider: "cursor",
      // cursor-agent publishes slash commands asynchronously via available_commands_update.
      waitForInitialCommands: true,
      initialCommandsWaitTimeoutMs: CURSOR_INITIAL_COMMANDS_WAIT_TIMEOUT_MS,
      clientCapabilityMeta: CURSOR_CLIENT_CAPABILITY_META,
      configFeatureOptions: [CURSOR_FAST_FEATURE_OPTION],
      catalogModelResolver: resolveCursorCatalogModels,
      validatePrompt: validateCursorACPPrompt,
    });
    this.cursorCommand = [...options.command];
  }

  private nativeDeletionHome(overlays?: Record<string, string>): string {
    const [binary, mode, ...args] = this.cursorCommand;
    const env = createProviderEnv({ runtimeSettings: this.runtimeSettings, overlays: [overlays] });
    const home = homedir();
    if (
      process.platform !== "darwin" ||
      binary !== "cursor-agent" ||
      mode !== "acp" ||
      args.length ||
      (env.HOME && env.HOME !== home) ||
      Object.keys(env).some((key) =>
        /^(CURSOR_(?:.*HOME|.*DIR)|XDG_(?:CONFIG|DATA)_HOME)$/.test(key),
      )
    )
      throw Error(
        "Cursor native deletion has not been verified for this launcher or storage profile.",
      );
    return home;
  }

  async inspectNativeTaskDeletion(
    handle: AgentPersistenceHandle,
    context: { cwd: string; env?: Record<string, string> },
  ): Promise<string[]> {
    return inspectCursorNativeTaskDeletion(
      handle,
      this.nativeDeletionHome(context.env),
      context.cwd,
      assertCursorStorageIdle,
    );
  }

  async deleteNativeSession(
    handle: AgentPersistenceHandle,
    context?: Parameters<NonNullable<AgentClient["deleteNativeSession"]>>[1],
  ): Promise<void> {
    const cwd = context?.task?.cwd ?? context?.cwd;
    if (!cwd) throw Error("Cursor native deletion requires the registered workspace path.");
    await deleteCursorNativeSession(
      handle,
      this.nativeDeletionHome(context?.env),
      cwd,
      context?.task?.validateDescendants,
    );
  }

  configuredUsageScope({ model, env }: { model?: string; env?: Record<string, string> }) {
    const [command, subcommand, ...args] = this.cursorCommand;
    if (command !== "cursor-agent" || subcommand !== "acp" || args.length) return null;
    return {
      provider: "cursor",
      model,
      env: createProviderEnv({ runtimeSettings: this.runtimeSettings, overlays: [env] }),
    };
  }
}
