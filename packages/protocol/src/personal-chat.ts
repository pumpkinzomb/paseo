export const personalHome = {
  dot: "https://chatgpt.com/dots/home",
  duet: "https://claude.ai/duet",
} as const;
export type PersonalProvider = keyof typeof personalHome;
export function personalSite(url: string): PersonalProvider | undefined {
  if (/^https:\/\/chatgpt\.com\/dots\/(?!home\/?$)[a-zA-Z0-9_-]{8,128}\/?$/.test(url)) return "dot";
  if (/^https:\/\/claude\.ai\/duet(?:\/chan_[a-zA-Z0-9_-]{6,128})?\/?$/.test(url)) return "duet";
}

// First supported local method is the default. Web connections are separate, explicit routes.
export const personalMethods = ["cli", "native"] as const;
export type PersonalMethod = (typeof personalMethods)[number];
export const personalConnections = {
  dot: { vendor: "OpenAI", label: "ChatGPT Dot", methods: ["native", "cli"] },
  duet: { vendor: "Anthropic", label: "Claude Duet", methods: ["native"] },
} as const satisfies Record<
  PersonalProvider,
  { vendor: string; label: string; methods: readonly [PersonalMethod, ...PersonalMethod[]] }
>;
export function isPersonalProvider(value: unknown): value is PersonalProvider {
  return typeof value === "string" && Object.hasOwn(personalConnections, value);
}
export function supportedMethod(
  provider: PersonalProvider,
  value: unknown,
): value is PersonalMethod {
  return personalConnections[provider].methods.some((method) => method === value);
}
export interface PersonalConnectionRequest {
  provider: PersonalProvider;
  method?: PersonalMethod;
}
