import {
  assertInstalledVersionArchiveLease,
  withInstalledVersionArchiveLease,
} from "./installed-version-archive-lease.js";
import { verifyVersionArchivePayload } from "./installed-version-archive-reader.js";
import { executeForwardOnlyVersionArchiveRetirement } from "./installed-version-retirement-executor.js";
import { planForwardOnlyArchiveRetirement } from "./installed-version-retirement-plan.js";

export const retireForwardOnlyVersionArchives = (
  target: Parameters<typeof executeForwardOnlyVersionArchiveRetirement>[0],
  ports: Parameters<typeof executeForwardOnlyVersionArchiveRetirement>[1],
) =>
  executeForwardOnlyVersionArchiveRetirement(target, ports, {
    plan: planForwardOnlyArchiveRetirement,
    assertLease: assertInstalledVersionArchiveLease,
    withLease: withInstalledVersionArchiveLease,
    verifyPayload: verifyVersionArchivePayload,
  });
