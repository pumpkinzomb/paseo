interface NativeRerollAvailability {
  applicable: boolean;
  hostSupported: boolean;
  providerSupported?: boolean;
  provider?: string;
  configuredModel?: string | null;
  runtimeModel?: string | null;
  messageId?: string | null;
  boundary?: { epoch: string; seq: number } | null;
}

export function buildNativeRerollTarget(input: NativeRerollAvailability) {
  const { provider, messageId, boundary } = input;
  const model = input.runtimeModel ?? input.configuredModel;
  if (!input.applicable || !input.hostSupported || !input.providerSupported) return null;
  if (!provider || !model || !messageId || !boundary) return null;
  return {
    provider,
    model,
    messageId,
    boundary,
    identity: JSON.stringify([provider, model, messageId, boundary.epoch, boundary.seq]),
  };
}
