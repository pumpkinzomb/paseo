// New-work operator adapter. The operator supplies its independently pinned
// installed daemon/CLI and its trusted exact production lab provisioner.
import { isDeepStrictEqual as equal } from "node:util";
import { prepareManagedProjectRelease } from "./prepare-managed-local-release.mjs";
import {
  ensureInternalProjectReleaseSpool,
  readRegisteredReleaseSpool,
  readInstalledProjectViaPinnedCli,
} from "./registered-release-spool.mjs";

export async function prepareRegisteredProjectRelease({
  projectId,
  daemon,
  cliBinding,
  provisionIsolatedProducer,
  verifyOnly,
  ...release
}) {
  if (verifyOnly !== undefined && typeof verifyOnly !== "function")
    throw Error("A verification-only build requires a test runner");
  const cli = { ...cliBinding, daemonHome: daemon.home };
  const query = (id) => readInstalledProjectViaPinnedCli(cli, id);
  const readPlacement = () =>
    readRegisteredReleaseSpool(projectId, daemon, { read: query });
  const initial = await readPlacement();
  const internalRoot =
    initial.kind === "internal"
      ? await ensureInternalProjectReleaseSpool(cliBinding.home, projectId)
      : undefined;
  const repository = initial.proof?.repository ?? initial.repository;
  const repositoryIdentity = JSON.stringify(initial.proof?.git ?? initial.git);
  const validateOperatorChoice = async () => {
    const latest = await readPlacement();
    if (!equal(initial, latest))
      throw Error("Exact registered release placement changed");
  };
  const result = await prepareManagedProjectRelease(
    {
      ...release,
      isolateBuild: true,
      verifyOnly,
      placementInput: {
        source: { projectId, repository, repositoryIdentity },
        internalRoot,
      },
      async provisionIsolatedProducer(input) {
        await validateOperatorChoice();
        const root = await provisionIsolatedProducer(input);
        await validateOperatorChoice();
        return root;
      },
    },
    {
      authorized: () => true, // authority is the exact native CLI read on every assertion
      async repositoryIdentity() {
        await validateOperatorChoice();
        return repositoryIdentity;
      },
      async project(id) {
        if (id !== projectId) return null;
        await validateOperatorChoice();
        const registered = initial.proof;
        return {
          projectId,
          rootPath: repository,
          kind: "git",
          archivedAt: null,
          ...(registered
            ? {
                projectStorageLocations: {
                  revision: registered.storageRevision,
                  preferredLocationId: registered.locationId,
                  locations: [
                    {
                      id: registered.locationId,
                      placement: registered.storage,
                    },
                  ],
                },
              }
            : {}),
        };
      },
    }
  );
  await validateOperatorChoice();
  return { result, ...(initial.proof ? { registration: initial.proof } : {}) };
}
