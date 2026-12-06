import { useEffect, useRef, type RefObject } from "react";
import { useSessionStore } from "@/stores/session-store";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { avatarExpressionDelivery } from "@/runtime/avatar-expression-delivery";
import type { AvatarController } from "../../public/sunny-avatar/renderer.mjs";
import type { AvatarScope } from "./model";
import { createAvatarExpressionReceiver } from "./expression-receiver";

export function useAvatarExpression(
  scope: AvatarScope,
  controller: RefObject<AvatarController | null>,
  supported: boolean,
) {
  const connected = useHostRuntimeIsConnected(scope.serverId);
  const generation = useSessionStore(
    (state) => state.sessions[scope.serverId]?.clientGeneration ?? 0,
  );
  const active = useRef(false);
  const receiver = useRef<ReturnType<typeof createAvatarExpressionReceiver> | null>(null);
  useEffect(() => {
    if (!supported || !connected) {
      controller.current?.clearExpression();
      return;
    }
    const value = createAvatarExpressionReceiver(
      generation,
      (cue, remainingMs) =>
        controller.current?.setExpression(cue.expression, {
          strength: cue.strength,
          duration: remainingMs / 1000,
        }),
      (immediate) => {
        if (immediate) controller.current?.clearExpression();
        else controller.current?.setExpression("neutral", { duration: 0.2 });
      },
    );
    receiver.current = value;
    value.setEnabled(active.current);
    const unsubscribe = avatarExpressionDelivery.subscribe(
      scope.serverId,
      scope.agentId,
      value.receive,
    );
    return () => {
      unsubscribe();
      value.dispose();
      receiver.current = null;
    };
  }, [
    scope.serverId,
    scope.workspaceId,
    scope.agentId,
    scope.ownerKey,
    supported,
    connected,
    generation,
    controller,
  ]);
  return (enabled: boolean) => {
    active.current = enabled;
    receiver.current?.setEnabled(enabled);
  };
}
