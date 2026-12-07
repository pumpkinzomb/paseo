export const atomicInterrupted0193 = {
  token: "2566a6eb30f6bbd96700039a76c2fb57",
  digest: "89ab6fc3e9cdff50e0840ced65c3cfeaffcd22bcfece5940c5fb16956de1f6dd",
  generation: "bc773567-6546-4e6a-8f64-db6f1df6582a",
  predecessorRevision: "212754dfedb49d7b933aa7c63618a04fad96360d",
  failedRevision: "feeeb95711016cee5bb793ab21deeed3b2fc1ef4",
} as const;
export function isAtomicInterrupted0193Scope(scope: { interruptedToken: string; interruptedDigest: string }) {
  return scope.interruptedToken === atomicInterrupted0193.token && scope.interruptedDigest === atomicInterrupted0193.digest;
}
