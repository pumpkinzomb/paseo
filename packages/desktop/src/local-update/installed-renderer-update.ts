import { app } from "electron";
import { retireRendererArtifacts } from "./renderer-artifact-retirement.js";
import { macBundleInUse } from "./mac-bundle-in-use.js";
import { lstat, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { INSTALLED_MAINTENANCE_TRUST } from "@getpaseo/server/daemon-control";
import { maintenancePrivateDirectory, maintenanceRecord } from "./installed-maintenance.js";
import type { LocalUpdateDriver } from "./ipc.js";
import { startRendererRequestSocket } from "./renderer-request-socket.js";
import { createRendererGenerationStore } from "./renderer-generation-store.js";
import {
  inspectSignedInstalledBundle,
  verifyInstalledRendererBase,
} from "./signed-installed-bundle.js";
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

async function ensurePrivateDirectory(directory: string) {
  await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  // Never chmod or follow an existing directory to make it pass.
  await maintenancePrivateDirectory(directory);
}

function installedRendererBundle(home: string, appPath: string): string | null {
  const installedLocations = [
    path.join(home, "Documents", "Paseo", "Neko Agent.app"),
    path.join(home, "Applications", "Neko Agent.app"),
    "/Applications/Neko Agent.app",
  ];
  return (
    installedLocations.find(
      (bundle) => appPath === path.join(bundle, "Contents", "Resources", "app.asar"),
    ) ?? null
  );
}

/**
 * Local signed builds in the supported macOS installation locations only.
 * Call after acquiring the app's single-instance lock. No filesystem path or
 * compatibility assertion can be supplied by an IPC caller.
 */
export async function openInstalledRendererUpdates({
  requestUiRelaunch,
}: {
  requestUiRelaunch(): boolean;
}) {
  if (!app.isPackaged || process.platform !== "darwin") return null;
  const home = homedir();
  const installedBundle = installedRendererBundle(home, app.getAppPath());
  if (!installedBundle) return null;
  const team = INSTALLED_MAINTENANCE_TRUST.teamId;
  await verifyInstalledRendererBase(installedBundle, team);

  const deployment = path.join(home, ".paseo-installed");
  const root = path.join(deployment, "renderer-updates-v1");
  const artifactRoot = path.join(root, "artifacts");
  await ensurePrivateDirectory(deployment);
  await ensurePrivateDirectory(root);
  await ensurePrivateDirectory(artifactRoot);
  let verifiedBase: ReturnType<typeof inspectSignedInstalledBundle> | undefined;
  const getBase = () =>
    (verifiedBase ??= inspectSignedInstalledBundle(installedBundle, team, {
      rendererSystemBase: true,
    }));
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
  const selected = await store.selectForBoot(runtime);
  let readyForRequests = !selected.isTrial;
  let starting = false;
  let operationInFlight = false;
  async function exclusiveApply<T>(run: () => Promise<T>): Promise<T> {
    if (operationInFlight) throw new Error("Another update request is in progress");
    operationInFlight = true;
    try {
      return await run();
    } finally {
      operationInFlight = false;
    }
  }
  const offerFile = path.join(root, "offer.json");
  async function offer() {
    if (!(await exists(offerFile))) return null;
    return rendererArtifactApprovalSchema.parse(await readRecord(offerFile));
  }

  const inspectOffer = async () => {
    const allowed = await offer().catch(() => null);
    if (!allowed || allowed.baseRuntime !== (await runtime())) return null;
    if (
      selected.directory ===
      path.join(
        artifactRoot,
        allowed.renderer,
        "Neko Agent.app",
        "Contents",
        "Resources",
        "app-dist",
      )
    )
      return null;
    const pinned = rendererArtifactApprovalSchema.parse(await readApproval(allowed.renderer));
    return JSON.stringify(pinned) === JSON.stringify(allowed) ? allowed : null;
  };

  function fullUpdateOwnsLane(status: Awaited<ReturnType<LocalUpdateDriver["readStatus"]>>) {
    return Boolean(status.candidate || status.failure || (status.phase && status.phase !== "idle"));
  }

  async function applyRendererOnly(token: string) {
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
        if (JSON.stringify(await inspectOffer()) !== JSON.stringify(allowed)) {
          throw new Error("Renderer update offer changed during verification");
        }
        if (!requestUiRelaunch()) throw new Error("The UI has already begun another restart");
      } catch (error) {
        await store.discardUnclaimed({ baseRuntime, renderer });
        throw error;
      }
    } finally {
      starting = false;
    }
  }

  return {
    selected: {
      ...selected,
      async markReady() {
        const promoted = await selected.markReady();
        if (promoted) {
          readyForRequests = true;
          // Do not delay renderer readiness or its rollback timer on signature checks.
          if (selected.directory) {
            const booted = path.basename(path.resolve(selected.directory, "../../../.."));
            void runtime()
              .then((baseRuntime) =>
                retireRendererArtifacts(
                  artifactRoot,
                  { baseRuntime, renderer: booted },
                  {
                    verify: verifyRenderer,
                    inUse: macBundleInUse,
                    async protectedIds() {
                      const ids = await store.protectedRenderers();
                      const pending = await offer();
                      if (pending) ids.add(pending.renderer);
                      ids.add(booted);
                      return ids;
                    },
                  },
                ),
              )
              .catch((error) => console.warn("Renderer cleanup deferred", error));
          }
        }
        return promoted;
      },
    },
    async startRequestSocket(full: LocalUpdateDriver) {
      // A trial boot listens too, but cannot admit a new request before promotion.
      return startRendererRequestSocket(root, (token) =>
        exclusiveApply(async () => {
          if (!readyForRequests || fullUpdateOwnsLane(await full.readStatus())) {
            throw new Error("Renderer-only update lane unavailable");
          }
          await applyRendererOnly(token);
        }),
      );
    },
    wrapDriver(full: LocalUpdateDriver): LocalUpdateDriver {
      return {
        cancelQueuedUpdate: full.cancelQueuedUpdate,
        async readStatus() {
          const status = await full.readStatus();
          if (starting) return { ...status, phase: "applying", candidate: undefined };
          if (fullUpdateOwnsLane(status)) return status;
          const candidate = await inspectOffer().catch(() => null);
          return candidate
            ? { ...status, candidate: { version: app.getVersion(), token: candidate.renderer } }
            : status;
        },
        async requestUpdate(token) {
          // UI requests and local socket requests share one gate. Never let the
          // full and UI-only paths cross one another while verifying a candidate.
          return exclusiveApply(async () => {
            const status = await full.readStatus();
            if (fullUpdateOwnsLane(status)) return full.requestUpdate(token);
            return applyRendererOnly(token);
          });
        },
      };
    },
  };
}
