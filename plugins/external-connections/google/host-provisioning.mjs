import { observeService, downstreamBlockers } from "./update-snapshot.mjs";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { provisionGoogleDevelopmentStore } from "./dev-helper.mjs";
import { resolveTrustedGoogleHelper } from "./helper-trust.mjs";
import { createGoogleKeychainStore } from "./keychain-store.mjs";
import { createProvisionedGoogleService } from "./provisioned-service.mjs";

async function readPackagedOAuth() {
  const file = new URL("./distribution-oauth.json", import.meta.url);
  try {
    const info = await fs.lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4096)
      throw new Error("INVALID_PACKAGED_GOOGLE_OAUTH");
    const value = JSON.parse(await fs.readFile(file, "utf8"));
    if (
      !value ||
      typeof value.clientId !== "string" ||
      !/^[A-Za-z0-9_-]{1,200}\.apps\.googleusercontent\.com$/.test(value.clientId) ||
      (value.clientSecret !== null &&
        (typeof value.clientSecret !== "string" ||
          !/^[A-Za-z0-9_-]{1,500}$/.test(value.clientSecret)))
    )
      throw new Error("INVALID_PACKAGED_GOOGLE_OAUTH");
    return { clientId: value.clientId, clientSecret: value.clientSecret };
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error("INVALID_PACKAGED_GOOGLE_OAUTH");
  }
}

/** Parameters are injected only by the daemon's builtin-plugin host context. */
export function createHostGoogleService({
  stateDirectory,
  runtimeMode,
  pluginDirectory,
  prepareDevelopmentStore = provisionGoogleDevelopmentStore,
  resolvePackagedHelper = () => resolveTrustedGoogleHelper({ pluginDirectory }),
  createStore = createGoogleKeychainStore,
  createProvisioned = createProvisionedGoogleService,
  isAgentActive,
  loadPackagedOAuth = readPackagedOAuth,
}) {
  if (!path.isAbsolute(stateDirectory) || !["development", "packaged"].includes(runtimeMode))
    throw new Error("INVALID_GOOGLE_HOST_CONTEXT");
  let prepared = null;
  let preparing = null;
  let stopped = false;
  const packagedOAuth =
    runtimeMode === "packaged"
      ? Promise.resolve()
          .then(loadPackagedOAuth)
          .then(
            (value) => ({ value }),
            () => ({ error: true }),
          )
      : Promise.resolve({ value: null });

  async function distributionClient() {
    const result = await packagedOAuth;
    if (result.error) throw new Error("INVALID_PACKAGED_GOOGLE_OAUTH");
    return result.value;
  }

  async function configured() {
    if (await distributionClient()) return true;
    try {
      const file = path.join(stateDirectory, "google-client.json");
      const info = await fs.lstat(file);
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        info.size > 4096 ||
        info.uid !== process.getuid() ||
        (info.mode & 0o077) !== 0
      )
        return false;
      const value = JSON.parse(await fs.readFile(file, "utf8"));
      return (
        typeof value.clientId === "string" &&
        /^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/.test(value.clientId)
      );
    } catch {
      return false;
    }
  }
  async function ensure() {
    if (stopped) throw new Error("GOOGLE_SERVICE_STOPPED");
    if (prepared) return prepared;
    if (!preparing)
      preparing = (async () => {
        const distribution = await distributionClient();
        let store;
        if (runtimeMode === "development") {
          store = await prepareDevelopmentStore({
            directory: path.join(stateDirectory, "native-helper"),
          });
        } else {
          const helperPath = resolvePackagedHelper();
          store = createStore({
            helperPath,
            verifyHelper: () => {
              if (resolvePackagedHelper() !== helperPath)
                throw new Error("SECURE_STORE_UNAVAILABLE");
            },
          });
        }
        // Isolate live, lab, and other profiles even though they share the OS Keychain.
        // The host state path is stable across releases, never supplied through RPC.
        const namespace = createHash("sha256")
          .update(stateDirectory)
          .update(distribution ? "\0distribution\0" + distribution.clientId : "")
          .digest("hex");
        const scopedStore = {
          read: (account) => store.read(`${namespace}-${account}`),
          write: (account, value) => store.write(`${namespace}-${account}`, value),
          delete: (account) => store.delete(`${namespace}-${account}`),
        };
        // Local choices belong to the host, not to an OAuth client ID/account.
        const featureNamespace = createHash("sha256").update(stateDirectory).update("\0google-features\0").digest("hex");
        const featureStore = {
          read: (account) => store.read(`${featureNamespace}-${account}`),
          write: (account, value) => store.write(`${featureNamespace}-${account}`, value),
        };
        const service = createProvisioned({
          stateDirectory,
          store: scopedStore,
          featureStore,
          isAgentActive,
          distributionClient: distribution,
        });
        if (stopped) {
          await service.dispose();
          throw new Error("GOOGLE_SERVICE_STOPPED");
        }
        prepared = service;
        return service;
      })().finally(() => {
        preparing = null;
      });
    return preparing;
  }
  return observeService(
    {
      async status() {
        if (stopped) throw new Error("GOOGLE_SERVICE_STOPPED");
        // No compiler/Keychain activity merely from opening settings before setup.
        try {
          if (!prepared && !(await configured()))
            return { status: "setup-required", scopes: [], reason: "oauth-client-missing" };
        } catch {
          return { status: "setup-required", scopes: [], reason: "oauth-client-missing" };
        }
        let service;
        try {
          service = await ensure();
        } catch {
          return {
            status: "setup-required",
            scopes: [],
            reason: "secure-store-unavailable",
          };
        }
        return service.status();
      },
      async setFeatures(scopes) {
        if (!(await configured())) throw new Error("GOOGLE_SETUP_REQUIRED");
        return (await ensure()).setFeatures(scopes);
      },
      async configure(input) {
        return (await ensure()).configure(input);
      },
      async begin(scopes) {
        return (await ensure()).begin(scopes);
      },
      async cancel() {
        return prepared ? prepared.cancel() : false;
      },
      async forget() {
        return (await ensure()).forget();
      },
      async openAgent(input) {
        if (!(await configured())) throw new Error("GOOGLE_SETUP_REQUIRED");
        return (await ensure()).openAgent(input);
      },
      async diagnoseGmail(input) {
        if (!(await configured())) return { stage: "setup-required", bridgeActive: false, verification: "not-run" };
        return (await ensure()).diagnoseGmail(input);
      },
      async gmailAccess() {
        return (await configured()) ? (await ensure()).gmailAccess() : [];
      },
      async changeGmailAccess(input) {
        if (!(await configured())) throw new Error("GOOGLE_SETUP_REQUIRED");
        return (await ensure()).changeGmailAccess(input);
      },
      async canReadGmail(id) {
        return (await configured()) && (await ensure()).canReadGmail(id);
      },
      async checkGmail(input) {
        if (!(await configured())) throw new Error("GOOGLE_SETUP_REQUIRED");
        return (await ensure()).checkGmail(input);
      },
      async pollGmail(signal) {
        if (await configured()) return (await ensure()).pollGmail(signal);
      },
      async configureGmailWake(input) {
        if (!(await configured())) throw new Error("GOOGLE_SETUP_REQUIRED");
        return (await ensure()).configureGmailWake(input);
      },
      async gmailWakes() {
        return (await configured()) ? (await ensure()).gmailWakes() : [];
      },
      async authorizeGmailWake(event) {
        return (await configured()) && (await ensure()).authorizeGmailWake(event);
      },
      async settleGmailWake(event, outcome) {
        if (await configured()) await (await ensure()).settleGmailWake(event, outcome);
      },
      closeAgent(agentId) {
        if (prepared) prepared.closeAgent(agentId);
      },
      async dispose() {
        stopped = true;
        if (preparing) await preparing.catch(() => {});
        if (prepared) await prepared.dispose();
      },
    },
    () => [
      ...(preparing ? ["google preparing"] : []),
      ...downstreamBlockers(prepared, "google provisioned service"),
    ],
  );
}
