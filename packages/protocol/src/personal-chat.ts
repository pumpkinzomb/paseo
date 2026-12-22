export const personalHome = {
  dot: "https://chatgpt.com/dots/home",
  duet: "https://claude.ai/duet",
} as const;
export type PersonalProvider = keyof typeof personalHome;
export function personalSite(url: string): PersonalProvider | undefined {
  if (/^https:\/\/chatgpt\.com\/dots\/(?!home\/?$)[a-zA-Z0-9_-]{8,128}\/?$/.test(url)) return "dot";
  if (/^https:\/\/claude\.ai\/duet(?:\/chan_[a-zA-Z0-9_-]{6,128})?\/?$/.test(url)) return "duet";
}
