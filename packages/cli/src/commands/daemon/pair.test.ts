import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, expect } from "vitest";
import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer";
import { serializeRelayConnectionUri } from "@getpaseo/protocol/daemon-endpoints";
import { directPairingUri, resolveLocalPairingOffer } from "./pair.js";

test("offline pairing requires relay consent and saves it in the selected home", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-offline-pair-"));
  const home = path.join(root, "home");
  try {
    expect(await resolveLocalPairingOffer({ paseoHome: home })).toMatchObject({
      relayEnabled: false,
      url: null,
    });
    expect(existsSync(home)).toBe(false);
    const offer = await resolveLocalPairingOffer({ paseoHome: home, enableRelay: true });
    expect(offer.relayEnabled).toBe(true);
    expect(offer.url).toContain("offer=");
    const parsedOffer = parseConnectionOfferFromUrl(offer.url!);
    expect(parsedOffer?.minimumSecurityMode).toBe("protected");
    expect(serializeRelayConnectionUri({ offer: parsedOffer! })).toContain("security=protected");
    expect(
      JSON.parse(await readFile(path.join(home, "config.json"), "utf8")).daemon.relay.enabled,
    ).toBe(true);
    expect(existsSync(path.join(home, "server-id"))).toBe(true);
    expect(existsSync(path.join(home, "daemon-keypair.json"))).toBe(true);

    const configPath = path.join(home, "config.json");
    const persisted = JSON.parse(await readFile(configPath, "utf8")) as {
      daemon: { relay: { enabled: boolean; requireProtectedSecurity?: boolean } };
    };
    persisted.daemon.relay.requireProtectedSecurity = false;
    await writeFile(configPath, JSON.stringify(persisted, null, 2));

    const optOutOffer = await resolveLocalPairingOffer({ paseoHome: home });
    const parsedOptOutOffer = parseConnectionOfferFromUrl(optOutOffer.url!);
    expect(parsedOptOutOffer?.minimumSecurityMode).toBeUndefined();
    expect(serializeRelayConnectionUri({ offer: parsedOptOutOffer! })).not.toContain(
      "security=protected",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("pairing selects an active LAN listener before Tailscale and skips local endpoints", () => {
  const local = {
    listen: "127.0.0.1:8080",
    extraListeners: [
      { state: "failed", address: "192.168.1.10:8080" },
      { state: "listening", address: "[::1]:8080" },
    ],
  };
  expect(directPairingUri(local)).toBeUndefined();
  const tail = { ...local, tailscale: { state: "on", address: "100.64.1.2:8080" } };
  expect(directPairingUri(tail)).toContain("100.64.1.2");
  expect(
    directPairingUri({
      ...tail,
      extraListeners: [
        ...local.extraListeners,
        { state: "listening", address: "192.168.0.10:8080" },
      ],
    }),
  ).toContain("192.168.0.10");
});
