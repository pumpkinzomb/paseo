import type { AgentProviderDefinition } from "@getpaseo/protocol/provider-manifest";

/** Native Cursor ACP workflow modes; its separate Auto-review UI is not exposed here. */
export function nativeCursorAcpModes(command: readonly string[]): AgentProviderDefinition["modes"] {
  const binary = command[0]?.split(/[\\/]/u).at(-1);
  if (binary !== "cursor-agent" && binary !== "cursor-agent.exe") return [];
  if (command.length !== 2 || command[1] !== "acp") return [];
  return [
    { id: "agent", label: "Agent", icon: "Shield", colorTier: "safe", permissionTier: "safe" },
    {
      id: "plan",
      label: "Plan",
      icon: "ShieldEllipsis",
      colorTier: "planning",
      permissionTier: "planning",
    },
    {
      id: "ask",
      label: "Ask",
      icon: "ShieldEllipsis",
      colorTier: "planning",
      permissionTier: "planning",
    },
  ];
}
