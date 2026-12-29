import { useCallback } from "react";
import { useToast } from "@/contexts/toast-context";
import { useHostRuntimeStore } from "@/runtime/host-runtime";
import { toErrorMessage } from "@/utils/error-messages";

export function useArchiveProviderSubagent(
  serverId: string,
  parentSubagentId?: string,
): (parentAgentId: string, subagentId: string) => void {
  const toast = useToast();
  const runtime = useHostRuntimeStore();

  return useCallback(
    (parentAgentId: string, subagentId: string) => {
      void (async () => {
        const result = await runtime.archiveProviderSubagents(
          serverId,
          parentAgentId,
          [subagentId],
          parentSubagentId ? { parentSubagentId } : undefined,
        );
        if (result.failures.length > 0) {
          toast.error(toErrorMessage(result.failures[0].error));
        }
      })();
    },
    [runtime, serverId, toast, parentSubagentId],
  );
}
