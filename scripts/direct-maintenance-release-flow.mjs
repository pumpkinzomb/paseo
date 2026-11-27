/**
 * Same reviewed direct install boundary, with one automatic cleanup phase.
 * The trusted fixed launcher still owns the signed Apply and normal reopen.
 * A cleanup retry calls settle alone. Never rerun Apply from this callback.
 */
export async function completeReviewedDirectMaintenance(expected, ports) {
  const { token, revision, planSha256 } = expected;
  if (
    !/^[a-f0-9]{32}$/.test(token) ||
    !/^[a-f0-9]{40}$/.test(revision) ||
    !/^[a-f0-9]{64}$/.test(planSha256)
  )
    throw Error("Exact reviewed direct install scope required");
  await ports.prepareOwnedArchive(expected);
  // On an unknown native outcome there is no reopen, retirement or replay.
  const install = await ports.applyOnce(expected);
  if (
    install?.operation !== "apply" ||
    install.state !== "complete" ||
    install.revision !== revision ||
    install.digest !== planSha256
  )
    throw Error("Exact native direct install completion unconfirmed");
  await ports.reopenInstalled();
  if (!(await ports.waitForFinalized(expected)))
    return { install, cleanup: { state: "awaiting-exact-finalization" } };
  try {
    return { install, cleanup: await ports.settleFinalized() };
  } catch (error) {
    return {
      install,
      cleanup: {
        state: "retained-for-exact-retry",
        reason: error instanceof Error ? error.message : "Direct release custody unconfirmed",
      },
    };
  }
}
