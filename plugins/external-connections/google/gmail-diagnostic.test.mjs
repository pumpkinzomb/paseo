import assert from "node:assert/strict";
import test from "node:test";
import { createGoogleConnectionService } from "./host-service.mjs";
import { googleReadScopes } from "./rest.mjs";

test("exact owner diagnosis passively observes live Gmail grants; explicit check only probes profile without retaining data", async (t) => {
  const clientId = "synthetic.apps.googleusercontent.com";
  const gmail = googleReadScopes.gmail;
  const records = new Map([
    [
      "paseo-google",
      JSON.stringify({
        clientId,
        refreshToken: "secret-fixture",
        scopes: [gmail],
      }),
    ],
  ]);
  const calls = [];
  let updateToken = 0;
  const service = createGoogleConnectionService({
    clientId,
    store: {
      read: async (key) => records.get(key) ?? null,
      write: async (key, value) => {
        records.set(key, value);
      },
      delete: async (key) => {
        records.delete(key);
      },
    },
    request: async (url, init) => {
      if (String(url) === "https://oauth2.googleapis.com/token") {
        updateToken++;
        return Response.json({
          access_token: "access-fixture",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      calls.push(new URL(url));
      assert.equal(init.method, "GET");
      assert.equal(url.pathname, "/gmail/v1/users/me/profile");
      assert.equal(url.searchParams.get("fields"), "historyId");
      return Response.json({
        historyId: "128",
        emailAddress: "never-return@example.invalid",
      });
    },
  });
  t.after(() => service.dispose());
  const diagnose = (agentId, verify = false) =>
    service.diagnoseGmail({ agentId, verify });
  assert.deepEqual(await diagnose("lead", true), {
    stage: "agent-not-granted",
    bridgeActive: false,
    verification: "not-run",
  });
  assert.equal(calls.length, 0);
  assert.equal(updateToken, 0);
  await service.changeGmailAccess({ agentId: "lead", allowed: true });
  const snapshot = [...records];
  const accessCount = calls.length;
  assert.deepEqual(await diagnose("lead"), {
    stage: "ready",
    bridgeActive: false,
    verification: "not-run",
  });
  assert.equal(calls.length, accessCount);
  await service.openAgent({ agentId: "lead", provider: "claude" });
  assert.deepEqual(await diagnose("lead"), {
    stage: "ready",
    bridgeActive: true,
    verification: "not-run",
  });
  assert.equal(calls.length, accessCount);
  assert.deepEqual(await diagnose("different-claude-lead", true), {
    stage: "agent-not-granted",
    bridgeActive: false,
    verification: "not-run",
  });
  const proof = await diagnose("lead", true);
  assert.deepEqual(proof, {
    stage: "ready",
    bridgeActive: true,
    verification: "passed",
  });
  assert.equal(calls.length, accessCount + 1);
  assert.deepEqual(
    [...records],
    snapshot,
    "no Gmail queue or history cursor changed"
  );
  service.closeAgent("lead");
  assert.equal((await diagnose("lead")).bridgeActive, false);
  await service.setFeatures([]);
  assert.deepEqual(await diagnose("lead", true), {
    stage: "feature-disabled",
    bridgeActive: false,
    verification: "not-run",
  });
  assert.equal(calls.length, accessCount + 1);
});
