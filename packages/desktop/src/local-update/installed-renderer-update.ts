import { app } from "electron";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { INSTALLED_MAINTENANCE_TRUST } from "@getpaseo/server/daemon-control";
import { maintenancePrivateDirectory, maintenanceRecord } from "./installed-maintenance.js";
import type { LocalUpdateDriver } from "./ipc.js";
import { createRendererGenerationStore } from "./renderer-generation-store.js";
import { inspectSignedInstalledBundle } from "./signed-installed-bundle.js";
import {
  createVerifiedRendererGenerationResolver,
  rendererArtifactApprovalSchema,
} from "./verified-renderer-generation.js";

async function exists(file: string) {
  return lstat(file).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
}

/**
 * Local signed builds only, opt-in through a private provisioning directory.
 * Call after acquiring the app's single-instance lock. No filesystem path or
 * compatibility assertion can be supplied by an IPC caller.
 */
export async function openInstalledRendererUpdates({
  requestUiRelaunch,
}: {
  requestUiRelaunch(): boolean;
}) {
  if (!app.isPackaged || process.platform !== "darwin") return null;
  const deployment = path.join(homedir(), ".paseo-installed");
  const root = path.join(deployment, "renderer-updates-v1");
  if (!(await exists(root))) return null;
  await maintenancePrivateDirectory(deployment);
  await maintenancePrivateDirectory(root);
  const artifactRoot = path.join(root, "artifacts");
  await maintenancePrivateDirectory(artifactRoot);
  const appPath = app.getAppPath();
  if (!appPath.endsWith("/Contents/Resources/app.asar")) return null;
  const installedBundle = path.resolve(appPath, "../../..");
  const team = INSTALLED_MAINTENANCE_TRUST.teamId;
  let verifiedBase: ReturnType<typeof inspectSignedInstalledBundle> | undefined;
  const getBase = () => (verifiedBase ??= inspectSignedInstalledBundle(installedBundle, team));
  const readRecord = async (file: string): Promise<unknown> =>
    JSON.parse((await maintenanceRecord(file)).bytes);
  const readApproval = async (renderer: string) => {
    const dir = path.join(artifactRoot, renderer);
    await maintenancePrivateDirectory(dir);
    return readRecord(path.join(dir, "approval.json"));
  };
  const verifyRenderer = createVerifiedRendererGenerationResolver({
    artifactRoot,
    getCurrent: async () => {
      const current = await getBase();
      return { ...current.bundle, rendererUpdateEvidence: current.rendererUpdateEvidence };
    },
    readApproval,
    verifyCandidate: async (bundle) => {
      const candidate = await inspectSignedInstalledBundle(bundle, team, {
        allowRendererArtifact: true,
      });
      return {
        ...candidate.bundle,
        rendererUpdateEvidence: candidate.rendererUpdateEvidence,
        rendererArtifactBase: candidate.rendererArtifactBase,
      };
    },
  });
  const store = await createRendererGenerationStore(root, { verifyRenderer });
  const runtime = async () => (await getBase()).rendererUpdateEvidence.runtimeDigest;
  const selected = await store.selectForBoot(await runtime());
  let starting = false;
  const offerFile = path.join(root, "offer.json");
  async function offer() {
    if (!(await exists(offerFile))) return null;
    return rendererArtifactApprovalSchema.parse(await readRecord(offerFile));
  }

  return {
    selected,
    wrapDriver(full: LocalUpdateDriver): LocalUpdateDriver {
      const inspectOffer = async () => {
        const allowed = await offer().catch(() => null);
        if (!allowed || allowed.baseRuntime !== (await runtime())) return null;
        if (
          selected.directory ===
          path.join(
            artifactRoot,
            allowed.renderer,
            "Paseo.app",
            "Contents",
            "Resources",
            "app-dist",
          )
        )
          return null;
        const pinned = rendererArtifactApprovalSchema.parse(await readApproval(allowed.renderer));
        return JSON.stringify(pinned) === JSON.stringify(allowed) ? allowed : null;
      };
      return {
        cancelQueuedUpdate: full.cancelQueuedUpdate,
        async readStatus() {
          const status = await full.readStatus();
          if (starting) return { ...status, phase: "applying", candidate: undefined };
          if (status.candidate || status.failure || (status.phase && status.phase !== "idle"))
            return status;
          const candidate = await inspectOffer().catch(() => null);
          return candidate
            ? { ...status, candidate: { version: app.getVersion(), token: candidate.renderer } }
            : status;
        },
        async requestUpdate(token) {
          const status = await full.readStatus();
          if (status.candidate || status.failure || (status.phase && status.phase !== "idle")) {
            return full.requestUpdate(token);
          }
          const allowed = await inspectOffer();
          if (starting || !allowed || allowed.renderer !== token) {
            throw new Error("Unapproved renderer update");
          }
          starting = true;
          try {
            const { baseRuntime, renderer } = allowed;
            if (!(await store.stage({ baseRuntime, renderer }, await runtime()))) {
              throw new Error("Renderer update is already selected or staged");
            }
            try {
              if (!requestUiRelaunch()) throw new Error("The UI has already begun another restart");
            } catch (error) {
              await store.discardUnclaimed({ baseRuntime, renderer });
              throw error;
            }
          } finally {
            starting = false;
          }
        },
      };
    },
  };
}
