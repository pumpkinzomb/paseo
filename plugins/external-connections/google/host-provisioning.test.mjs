import { googleFeatureScopes } from "./feature-preferences.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHostGoogleService } from "./host-provisioning.mjs";

test("unconfigured status does not compile helper or read Keychain", async (t) => {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "paseo-host-fixture-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const service = createHostGoogleService({
    stateDirectory: dir,
    runtimeMode: "development",
    prepareDevelopmentStore: async () => assert.fail("must not compile"),
  });
  assert.deepEqual(await service.status(), {
    status: "setup-required",
    scopes: [],
    reason: "oauth-client-missing",
  });
  await service.dispose();
});
test("explicit development configure prepares only once and keeps secrets out of file/status", async (t) => {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "paseo-host-fixture-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let prepared = 0;
  const data = new Map();
  const service = createHostGoogleService({
    stateDirectory: dir,
    runtimeMode: "development",
    prepareDevelopmentStore: async ({ directory }) => {
      prepared++;
      assert.equal(directory, path.join(dir, "native-helper"));
      return {
        read: async (key) => data.get(key) ?? null,
        write: async (key, value) => data.set(key, value),
        delete: async (key) => data.delete(key),
      };
    },
  });
  await service.configure({
    clientId: "fixture.apps.googleusercontent.com",
    clientSecret: "private-fixture",
  });
  assert.equal(prepared, 1);
  assert.deepEqual(await service.status(), { status: "not-connected", scopes: [], enabledScopes: googleFeatureScopes });
  assert.equal(
    (await fs.readFile(path.join(dir, "google-client.json"), "utf8")).includes("private-fixture"),
    false,
  );
  await service.dispose();
});
test("packaged verification failure does not fall back to dev compile", async (t) => {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "paseo-host-fixture-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const service = createHostGoogleService({
    stateDirectory: dir,
    runtimeMode: "packaged",
    resolvePackagedHelper: () => {
      throw new Error("bad signature");
    },
    prepareDevelopmentStore: async () => assert.fail("must not fallback"),
  });
  await assert.rejects(
    service.configure({ clientId: "fixture.apps.googleusercontent.com" }),
    /bad signature/,
  );
  await service.dispose();
});

test("different host profiles never overwrite or remove each other's Keychain entries", async (t) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "paseo-host-isolation-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const records = new Map();
  const store = {
    read: async (key) => records.get(key) ?? null,
    write: async (key, value) => records.set(key, value),
    delete: async (key) => records.delete(key),
  };
  const make = (name) =>
    createHostGoogleService({
      stateDirectory: path.join(root, name),
      runtimeMode: "development",
      prepareDevelopmentStore: async () => store,
    });
  const live = make("live");
  const lab = make("lab");
  t.after(async () => {
    await live.dispose();
    await lab.dispose();
  });
  const clientId = "fixture.apps.googleusercontent.com";
  await live.configure({ clientId, clientSecret: "live-secret" });
  const liveEntry = [...records.entries()][0];
  await lab.configure({ clientId, clientSecret: "lab-secret" });
  assert.equal(records.size, 2);
  assert.equal(records.get(liveEntry[0]), liveEntry[1]);
  await lab.forget();
  await lab.configure({ clientId, clientSecret: "lab-reconfigured" });
  assert.equal(records.get(liveEntry[0]), liveEntry[1]);
  assert.ok([...records.keys()].every((key) => /^[a-f0-9]{64}-/.test(key)));
  await live.setFeatures([]);
  assert.deepEqual((await live.status()).enabledScopes, []);
  assert.deepEqual((await lab.status()).enabledScopes, googleFeatureScopes);
  // Feature switches are not credentials and survive disconnect/reconfigure.
  await live.forget();
  await live.configure({ clientId: "changed.apps.googleusercontent.com" });
  assert.deepEqual((await live.status()).enabledScopes, []);

});

test("a distributed Desktop OAuth client enables sign-in without host settings or exposing client metadata", async (t) => {
  const dir = await fs.mkdtemp(
    path.join(await fs.realpath(os.tmpdir()), "paseo-host-distribution-"),
  );
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const values = new Map();
  const service = createHostGoogleService({
    stateDirectory: dir,
    runtimeMode: "packaged",
    loadPackagedOAuth: async () => ({
      clientId: "distributed-fixture.apps.googleusercontent.com",
      clientSecret: "desktop-fixture",
    }),
    resolvePackagedHelper: () => "/trusted/application/fixture-helper",
    createStore: () => ({
      read: async (key) => values.get(key) ?? null,
      write: async (key, value) => values.set(key, value),
      delete: async (key) => values.delete(key),
    }),
  });
  t.after(() => service.dispose());
  assert.deepEqual(await service.status(), { status: "not-connected", scopes: [], enabledScopes: googleFeatureScopes });
  await assert.rejects(fs.access(path.join(dir, "google-client.json")), { code: "ENOENT" });
  await assert.rejects(
    service.configure({ clientId: "other.apps.googleusercontent.com" }),
    /MANAGED_BY_DISTRIBUTION/,
  );
  const { authorizationUrl } = await service.begin([
    "https://www.googleapis.com/auth/gmail.readonly",
  ]);
  const url = new URL(authorizationUrl);
  assert.equal(url.hostname, "accounts.google.com");
  assert.equal(url.searchParams.get("client_id"), "distributed-fixture.apps.googleusercontent.com");
  assert.equal(url.searchParams.get("scope"), "https://www.googleapis.com/auth/gmail.readonly");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.has("client_secret"), false);
  assert.deepEqual([...values], []);
  assert.equal(await service.cancel(), true);
});
