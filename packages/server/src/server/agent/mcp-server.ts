import { nativePaseoBinding } from "./runtime-mcp-config.js";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/server";
import type {
  CallToolResult,
  ServerContext,
  StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";

import {
  McpInlineReadPages,
  INLINE_PAGE_TOOL,
  isInlineOrchestrationRead,
} from "./mcp-inline-read-pages.js";
import { isPaseoToolEnabled } from "./paseo-tool-policy.js";
import { addModelVisibleStructuredContent } from "./tools/paseo-tool-serialization.js";
import { createPaseoToolCatalog, type PaseoToolHostDependencies } from "./tools/paseo-tools.js";
import type { PaseoToolCatalog, PaseoToolResult, PaseoToolRuntimeContext } from "./tools/types.js";

export type AgentMcpServerOptions = PaseoToolHostDependencies;

type McpToolContext = ServerContext;

function toMcpToolResult(result: PaseoToolResult): CallToolResult {
  const modelVisibleResult = addModelVisibleStructuredContent(result);
  return {
    content: modelVisibleResult.content as CallToolResult["content"],
    ...(modelVisibleResult.structuredContent !== undefined
      ? {
          structuredContent:
            modelVisibleResult.structuredContent as CallToolResult["structuredContent"],
        }
      : {}),
    ...(modelVisibleResult.isError !== undefined ? { isError: modelVisibleResult.isError } : {}),
  };
}

function createProgressNotifier(context?: McpToolContext): (() => void) | undefined {
  const progressToken = context?.mcpReq?._meta?.progressToken;
  if (progressToken === undefined) {
    return undefined;
  }
  let progress = 0;
  return () => {
    progress += 1;
    void context!.mcpReq
      .notify({ method: "notifications/progress", params: { progressToken, progress } })
      .catch(() => {});
  };
}

export async function createAgentMcpServer(
  options: AgentMcpServerOptions,
  inlinePages?: McpInlineReadPages,
): Promise<McpServer> {
  return createPaseoMcpServer(
    await createPaseoToolCatalog(options),
    { name: "agent-mcp", version: "2.0.0" },
    options,
    inlinePages,
  );
}

/** An MCP server that serves exactly the tools in `catalog`, even when it has none. */
export function createPaseoMcpServer(
  catalog: PaseoToolCatalog,
  info: { name: string; version: string },
  options: PaseoToolRuntimeContext | undefined = nativePaseoBinding(catalog),
  inlinePages?: McpInlineReadPages,
): McpServer {
  // Declaring the capability up front keeps tools/list answering with an empty list.
  const server = new McpServer(info, { capabilities: { tools: {} } });

  const caller =
    options?.agentCallerBound && !options.voiceOnly ? options.callerAgentId : undefined;
  const pageStore =
    caller &&
    isPaseoToolEnabled(options?.paseoToolPolicy, INLINE_PAGE_TOOL) &&
    [...catalog.tools.values()].some(isInlineOrchestrationRead)
      ? (inlinePages ?? new McpInlineReadPages())
      : undefined;
  if (caller && pageStore) {
    const schema = z.object({ resultId: z.uuid(), page: z.number().int().min(1) });
    server.registerTool(
      INLINE_PAGE_TOOL,
      {
        title: "Read next inline result page",
        description:
          "Continue an oversized Neko Agent read for this agent. Use resultId and nextPage. Concatenate structuredContent.body fragments in page order without separators to reconstruct the JSON. Text contains the same fragment after the header. No filesystem access.",
        inputSchema: schema as StandardSchemaWithJSON,
      },
      async (args: unknown) => {
        const { resultId, page } = schema.parse(args);
        return pageStore.read(caller, resultId, page, (name) =>
          isInlineOrchestrationRead(catalog.getTool(name)),
        );
      },
    );
  }

  for (const tool of catalog.tools.values()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        // Paseo declares tool schemas through the `zod` root entry; the SDK types
        // its input schema through the `zod/v4` core entry. Both are the same zod
        // runtime, but the two entry points carry distinct type identities, so a
        // single narrowing cast is required at this boundary.
        inputSchema: tool.inputSchema as StandardSchemaWithJSON,
      },
      async (args: unknown, context?: McpToolContext) => {
        const result = toMcpToolResult(
          await catalog.executeTool(tool.name, args, {
            signal: context?.mcpReq?.signal,
            notifyProgress: createProgressNotifier(context),
          }),
        );
        return caller && pageStore && isInlineOrchestrationRead(tool)
          ? pageStore.format(caller, tool.name, result)
          : result;
      },
    );
  }

  return server;
}
