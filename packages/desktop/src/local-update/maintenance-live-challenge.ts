import { createServer, type Server } from "node:http";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { InstalledMaintenanceMarker } from "@getpaseo/server/daemon-control";

type IssuedPayload = InstalledMaintenanceMarker & {
  scope: "start-installed-daemon";
  executor: InstalledMaintenanceMarker["owner"];
  generation: string;
  challenge: { port: number; publicKey: string };
};
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
/** Only this in-memory issuer registers grants. A key file and a genuine waiting
 * helper cannot turn arbitrary writable records into a live startup capability. */
export class MaintenanceLiveChallenge {
  private readonly pair = generateKeyPairSync("ed25519");
  private readonly issued = new Map<string, { payload: IssuedPayload; nonces: Set<string> }>();
  private server: Server | undefined;
  private port: number | undefined;
  constructor(private readonly authority: (payload: IssuedPayload) => Promise<string>) {}
  async listen() {
    if (!this.server) {
      const server = createServer((request, response) => {
        const refuse = () => {
          response.writeHead(403);
          response.end();
        };
        if (
          request.method !== "POST" ||
          request.url !== "/installed-maintenance/start" ||
          request.socket.remoteAddress !== "127.0.0.1"
        ) {
          refuse();
          return;
        }
        const deadline = setTimeout(() => request.destroy(), 2000);
        deadline.unref();
        request.once("close", () => clearTimeout(deadline));
        request.on("error", () => response.destroy());
        let bytes = "";
        request.on("data", (chunk) => {
          bytes += chunk.toString();
          if (Buffer.byteLength(bytes) > 40000) request.destroy();
        });
        request.on("end", () => {
          void (async () => {
            const value = JSON.parse(bytes) as { grant: string; nonce: string };
            if (
              Object.keys(value).sort().join() !== "grant,nonce" ||
              typeof value.grant !== "string" ||
              typeof value.nonce !== "string" ||
              !/^[a-f0-9]{64}$/.test(value.nonce)
            )
              throw Error("Invalid maintenance challenge");
            const hash = digest(value.grant),
              issued = this.issued.get(hash);
            if (!issued || issued.nonces.has(value.nonce) || issued.nonces.size >= 256)
              throw Error("Unissued or replayed maintenance challenge");
            issued.nonces.add(value.nonce);
            const phase = await this.authority(issued.payload);
            const payload = {
              schemaVersion: 1,
              nonce: value.nonce,
              grantSha256: hash,
              home: issued.payload.home,
              serverId: issued.payload.serverId,
              sourceRevision: issued.payload.sourceRevision,
              candidateToken: issued.payload.candidateToken,
              planDigest: issued.payload.planDigest,
              generation: issued.payload.generation,
              executor: issued.payload.executor,
              phase,
            };
            const signature = sign(
              null,
              Buffer.from(JSON.stringify(payload)),
              this.pair.privateKey,
            ).toString("base64");
            response.writeHead(200, {
              "content-type": "application/json",
              "cache-control": "no-store",
            });
            response.end(JSON.stringify({ payload, signature }));
          })().catch(refuse);
        });
      });
      server.maxConnections = 8;
      server.headersTimeout = 2000;
      server.requestTimeout = 2000;
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === "string")
        throw Error("Maintenance challenge listener unavailable");
      this.server = server;
      this.port = address.port;
    }
    return {
      port: this.port!,
      publicKey: this.pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    };
  }
  issue(encoded: string, payload: IssuedPayload) {
    if (
      !this.server ||
      payload.challenge.port !== this.port ||
      payload.challenge.publicKey !==
        this.pair.publicKey.export({ type: "spki", format: "pem" }).toString()
    )
      throw Error("Unowned challenge endpoint");
    this.issued.set(digest(encoded), { payload, nonces: new Set() });
  }
  async close() {
    this.issued.clear();
    const server = this.server;
    if (server) {
      this.server = undefined;
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  }
}
