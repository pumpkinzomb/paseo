import { randomBytes, createHash } from "node:crypto";
import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer";
import { serializeRelayConnectionUri } from "@getpaseo/protocol/daemon-endpoints";
import type { DaemonPermission } from "@getpaseo/protocol/messages";
import { generateLocalPairingOffer } from "../pairing-offer.js";
import { createToolHosts } from "../agent/host-operations/index.js";
import {
  currentRelaySettings,
  type DaemonRuntimeConfig,
} from "../session/daemon/daemon-session.js";
import { HostError, type ConnectedHosts } from "./index.js";

export type ReciprocalStatus = "online" | "connecting" | "revoked" | "existing";
export type ReciprocalAction = (
  id: string,
  serverId: string,
  enabled: boolean,
  authorized: () => boolean,
  permissions: DaemonPermission[],
) => Promise<ReciprocalStatus>;

export function deviceDigest(token: string, passwordHash: string) {
  return createHash("sha256").update(passwordHash).update("\0").update(token).digest("hex");
}
const operations = new WeakSet<ConnectedHosts>();
export function reciprocalAction(
  hosts: ConnectedHosts,
  home: string,
  runtime: DaemonRuntimeConfig | undefined,
  password: () => string | undefined,
): ReciprocalAction {
  return async (id, serverId, enabled, authorized, permissions) => {
    const guard = () => {
      if (!authorized()) throw new HostError("permission_denied", "Use the local owner connection");
    };
    guard();
    if (operations.has(hosts)) throw new HostError("busy", "Another device is pairing");
    operations.add(hosts);
    try {
      const { self, hosts: rows } = await hosts.list();
      const target = rows.find((r) => r.registrationId === id && r.serverId === serverId);
      if (!target || serverId === self.serverId)
        throw new HostError("host_unknown", "Select a registered device");
      const key = "neko-return-" + self.serverId;
      if (!enabled) {
        guard();
        await hosts.setDeviceDigest(id, serverId, undefined);
        // Revoke locally first, even when the other device is offline.
        if (target.status === "online")
          await createToolHosts(hosts, permissions).useConfidential!(
            serverId,
            async (client) => {
              const directory = await client.listHosts();
              const own = directory.hosts.find(
                (h) => h.serverId === self.serverId && h.source.key === key,
              );
              if (own && own.enabled && directory.self.serverId === serverId) {
                guard();
                await client.removeHost(own.registrationId);
              }
            },
            AbortSignal.timeout(8000),
            permissions,
          ).catch(() => undefined);
        return "revoked";
      }
      if (!target.enabled || target.status !== "online")
        throw new HostError("host_offline", "Connect the selected device first");
      const relay = currentRelaySettings(runtime);
      if (!relay?.enabled) throw new HostError("relay_disabled", "Enable the local relay first");
      const pairing = await generateLocalPairingOffer({
        paseoHome: home,
        relayEnabled: true,
        relayEndpoint: relay.endpoint,
        relayPublicEndpoint: relay.publicEndpoint,
        relayUseTls: relay.useTls,
        relayPublicUseTls: relay.publicUseTls,
        relayRequireProtectedSecurity: true,
        includeQr: false,
      });
      const offer = pairing.url && parseConnectionOfferFromUrl(pairing.url);
      if (!offer || offer.serverId !== self.serverId || offer.minimumSecurityMode !== "protected")
        throw new HostError("invalid_connection", "Protected pairing unavailable");
      const hash = password();
      if (!hash)
        throw new HostError(
          "password_required",
          "Set a host password before authorizing a return connection",
        );
      const token = "neko-device-" + randomBytes(32).toString("hex");
      const connection = serializeRelayConnectionUri({ offer, password: token });
      return await createToolHosts(hosts, permissions).useConfidential!(
        serverId,
        async (client): Promise<ReciprocalStatus> => {
          if (!client.getLastServerInfoMessage()?.features?.connectedHostIdentityPin)
            throw new HostError("unsupported_capability", "Update the other device");
          const directory = await client.listHosts();
          if (directory.self.serverId !== serverId)
            throw new HostError("server_id_mismatch", "Device identity changed");
          const previous = directory.hosts.find((h) => h.serverId === self.serverId);
          if (previous && !previous.enabled)
            throw new HostError("host_disabled", "Reverse connection disabled on destination");
          if (previous?.status === "online") return "online";
          if (previous && previous.source.key !== key) return "existing";
          guard();
          if (hash !== password())
            throw new HostError("authentication_failed", "Local credentials changed");
          await hosts.setDeviceDigest(id, serverId, deviceDigest(token, hash));
          try {
            guard();
            const result = previous
              ? await client.updateHost(previous.registrationId, { connection })
              : await client.addHost({
                  connection,
                  label: self.label,
                  sourceKey: key,
                  expectedServerId: self.serverId,
                });
            if (!result.enabled || result.serverId !== self.serverId || result.source.key !== key)
              throw new HostError("conflict", "Another connection exists");
            return result.status === "online" ? "online" : "connecting";
          } catch (error) {
            await hosts.setDeviceDigest(id, serverId, undefined);
            throw error;
          }
        },
        AbortSignal.timeout(20000),
        permissions,
      );
    } finally {
      operations.delete(hosts);
    }
  };
}
