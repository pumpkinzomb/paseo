import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ComposerEditingSession } from "@/composer/editing-session";
import { agentCommandsQueryKey } from "./cache";
import {
  useAgentCommandsQuery,
  type AgentSlashCommand,
  type DraftCommandConfig,
} from "./use-query";

export type {
  AgentSlashCommand,
  DraftCommandConfig,
  DraftCommandTarget,
  AgentCommandsClient,
} from "./use-query";
export { fetchAgentCommands } from "./use-query";

export interface CommandHints {
  names: ReadonlySet<string>;
  insert(command: string): void;
}
const HintsContext = createContext<CommandHints | null>(null);

export function useAutocompleteCommands(input: {
  serverId: string;
  agentId: string;
  enabled: boolean;
  draftConfig?: DraftCommandConfig;
}) {
  return useAgentCommandsQuery(input);
}
export function useAgentCommandHints() {
  return useContext(HintsContext);
}
export function matchCommandLink(
  url: string,
  sourceType: "markdown" | "text" | "inline-code" | undefined,
  names: ReadonlySet<string>,
): string | null {
  return (sourceType === "markdown" || sourceType === "inline-code") &&
    url.startsWith("/") &&
    names.has(url.slice(1))
    ? url
    : null;
}

export function AgentCommandsProvider({
  serverId,
  agentId,
  editingSession,
  enabled,
  provider,
  children,
}: {
  serverId: string;
  agentId: string;
  editingSession: ComposerEditingSession;
  enabled: boolean;
  provider?: string;
  children: ReactNode;
}) {
  // Listing Claude commands starts a native process. Keep link hints passive
  // until the user opens the menu; other providers keep their existing prefetch.
  const query = useAgentCommandsQuery({
    serverId,
    agentId,
    enabled,
    observeOnly: !provider || provider === "claude",
  });
  const queryClient = useQueryClient();
  const namesKey = JSON.stringify(
    [...new Set(query.commands.map((command) => command.name))].sort(),
  );
  const names = useMemo<ReadonlySet<string>>(
    () => new Set(JSON.parse(namesKey) as string[]),
    [namesKey],
  );
  const insert = useCallback(
    (token: string) => {
      const commands = queryClient.getQueryData<AgentSlashCommand[]>(
        agentCommandsQueryKey({ serverId, agentId }),
      );
      if (token.startsWith("/") && commands?.some((command) => `/${command.name}` === token)) {
        editingSession.insertCommand(token);
      }
    },
    [agentId, editingSession, queryClient, serverId],
  );
  const hints = useMemo(() => ({ names, insert }), [names, insert]);
  return <HintsContext.Provider value={enabled ? hints : null}>{children}</HintsContext.Provider>;
}
