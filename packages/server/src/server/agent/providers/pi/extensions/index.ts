import type { AgentImageStore } from "../../../agent-sdk-types.js";
import { PiExtensionHost } from "./host.js";
import { piExtensions } from "./registry.js";
import type { Logger } from "pino";
import type { PiExtension } from "./contract.js";

export const piExtensionRuntimeBridge = piExtensions
  .flatMap((extension) => extension.runtimeBridge ?? [])
  .join("\n");

export type { PiExtensionHost } from "./host.js";
export type { PiExtensionEventOutput } from "./host.js";

export function createPiExtensionHost(
  logger?: Pick<Logger, "warn">,
  extensions: readonly PiExtension[] = piExtensions,
  hydrationByteBudget?: number,
  images?: AgentImageStore,
): PiExtensionHost {
  return new PiExtensionHost(extensions, logger, hydrationByteBudget, undefined, images);
}
