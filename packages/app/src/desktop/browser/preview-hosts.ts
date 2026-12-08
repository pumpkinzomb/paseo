import { parseHostPort } from "@getpaseo/protocol/daemon-endpoints";
import type { PreviewHost } from "./explicit-host-address";
import type { HostProfile } from "@/types/host-connection";

export function browserPreviewHosts(hosts: readonly HostProfile[]): PreviewHost[] {
  return hosts.map(({ serverId, label, connections }) => ({
    serverId,
    label,
    aliases: connections
      .flatMap((connection) => {
        if (connection.type === "remoteSsh") return [connection.host];
        if (connection.type !== "directTcp") return [];
        try {
          const { host } = parseHostPort(connection.endpoint);
          return [host];
        } catch {
          return [];
        }
      })
      .filter(
        (host) =>
          !["localhost", "::1", "[::1]"].includes(host.toLowerCase()) && !host.startsWith("127."),
      ),
  }));
}
