// The 0.16.32 verifier could not read its own finalized-predecessor plan.
// This allows the exact already-reviewed, pre-acquisition interruption only.
export const finalized32StrandedRecovery = {
  interruptedToken: "d3192819c69cda59579fca72ded72a66",
  interruptedDigest: "a0548a95d932eb8b58c803af9f7bcac9ef190763bb19e656d29f03202c41f081",
  predecessorVersion: "0.16.32",
  interruptedVersion: "0.16.32",
  correctedVersion: "0.16.33",
  currentGeneration: "3c8aea5f-8f7a-4bfc-b738-9ee23673cae4",
  priorGeneration: "9a9feaf4-d82d-4ea3-b77d-6627cd9e456b",
} as const;

export function isFinalized32StrandedScope(scope: {
  interruptedToken: string;
  interruptedDigest: string;
}) {
  return (
    scope.interruptedToken === finalized32StrandedRecovery.interruptedToken &&
    scope.interruptedDigest === finalized32StrandedRecovery.interruptedDigest
  );
}
