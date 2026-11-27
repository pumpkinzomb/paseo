import type { AvatarExpressionDelivery } from "@/runtime/avatar-expression-delivery";
import type { AvatarExpressionCue } from "@getpaseo/protocol/avatar-expression";

/** One view, one connection generation, one bounded lifetime. Receipt never replays a cached cue. */
export function createAvatarExpressionReceiver(
  clientGeneration: number,
  apply: (cue: AvatarExpressionCue, remainingMs: number) => void,
  clear: (immediate: boolean) => void,
) {
  let enabled = false,
    disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = (immediate: boolean) => {
    clearTimeout(timer);
    timer = undefined;
    clear(immediate);
  };
  return {
    setEnabled(value: boolean) {
      enabled = value;
      if (!value) cancel(true);
    },
    receive(delivery: AvatarExpressionDelivery) {
      if (disposed || !enabled || delivery.clientGeneration !== clientGeneration) return;
      clearTimeout(timer);
      timer = undefined;
      if (!delivery.cue) {
        clear(false);
        return;
      }
      apply(delivery.cue, delivery.remainingMs);
      timer = setTimeout(() => cancel(false), delivery.remainingMs);
    },
    dispose() {
      disposed = true;
      cancel(true);
    },
  };
}
