// Production and tooling exercise the same compiled, dependency-free executor.
import {
  assertInstalledVersionArchiveLease,
  withInstalledVersionArchiveLease,
} from "./installed-version-archive-lease.mjs";
import { planForwardOnlyArchiveRetirement } from "./installed-version-catalog.mjs";
import { verifyVersionArchivePayload } from "../packages/server/src/server/installed-version-archive-reader.ts";
import { executeForwardOnlyVersionArchiveRetirement } from "../packages/server/src/server/installed-version-retirement-executor.ts";

export const retireForwardOnlyVersionArchives = (target, ports) =>
  executeForwardOnlyVersionArchiveRetirement(target, ports, {
    plan: planForwardOnlyArchiveRetirement,
    assertLease: assertInstalledVersionArchiveLease,
    withLease: withInstalledVersionArchiveLease,
    verifyPayload: verifyVersionArchivePayload,
  });
