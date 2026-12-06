import { googleReadScopes } from "./rest.mjs";
import { googleWriteScopes } from "./write.mjs";
import { hasGoogleScope } from "./scopes.mjs";

const key = "paseo-google-features";
export const googleFeatureScopes = Object.freeze([
  googleReadScopes.gmail,
  googleReadScopes.docs,
  googleWriteScopes.docs,
  googleReadScopes.sheets,
  googleWriteScopes.sheets,
]);

export function normalizeGoogleFeatures(scopes) {
  if (
    !Array.isArray(scopes) ||
    scopes.some((scope) => !googleFeatureScopes.includes(scope))
  )
    throw new Error("GOOGLE_FEATURES_INVALID");
  return googleFeatureScopes.filter((scope) => hasGoogleScope(scopes, scope));
}

export function createGoogleFeaturePreferences(store) {
  let enabled;
  let loading;
  let queue = Promise.resolve();
  const epochs = new Map(
    googleFeatureScopes.map((scope) => [scope, new AbortController()])
  );
  function list() {
    if (enabled) return Promise.resolve(enabled);
    if (!loading) {
      loading = Promise.resolve()
        .then(async () => {
          const raw = await store.read(key);
          try {
            enabled = normalizeGoogleFeatures(
              raw === null ? googleFeatureScopes : JSON.parse(raw)
            );
            return enabled;
          } catch {
            throw new Error("GOOGLE_FEATURES_UNAVAILABLE");
          }
        })
        .finally(() => {
          loading = undefined;
        });
    }
    return loading;
  }
  function advance(scope) {
    const guard = epochs.get(scope);
    if (!guard) return;
    guard.abort();
    epochs.set(scope, new AbortController());
  }
  return {
    async list() {
      return [...(await list())];
    },
    async allows(scope) {
      return (await list()).includes(scope);
    },
    signal(scope) {
      return epochs.get(scope)?.signal;
    },
    invalidateAll() {
      for (const scope of googleFeatureScopes) advance(scope);
    },
    set(scopes) {
      const next = normalizeGoogleFeatures(scopes);
      const task = queue
        .catch(() => {})
        .then(async () => {
          const previous = await list();
          if (
            previous.length === next.length &&
            previous.every((scope, i) => next[i] === scope)
          )
            return { enabled: [...previous], removed: [] };
          await store.write(key, JSON.stringify(next));
          enabled = next;
          const removed = previous.filter((scope) => !next.includes(scope));
          for (const scope of removed) advance(scope);
          return { enabled: [...next], removed };
        });
      queue = task;
      return task;
    },
  };
}
