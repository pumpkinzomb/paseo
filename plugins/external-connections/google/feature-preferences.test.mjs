import assert from "node:assert/strict";
import test from "node:test";
import { createGoogleConnectionService } from "./host-service.mjs";
import {
  createGoogleFeaturePreferences,
  googleFeatureScopes,
} from "./feature-preferences.mjs";
import { googleReadScopes } from "./rest.mjs";
import { googleWriteScopes } from "./write.mjs";

const clientId = "synthetic.apps.googleusercontent.com";
const memory = () => {
  const records = new Map();
  return {
    records,
    read: async (id) => records.get(id) ?? null,
    write: async (id, value) => {
      records.set(id, value);
    },
    delete: async (id) => {
      records.delete(id);
    },
  };
};

test("host defaults preserve old capabilities, independent preferences normalize writes and persist", async () => {
  const store = memory();
  const preferences = createGoogleFeaturePreferences(store);
  assert.deepEqual(await preferences.list(), googleFeatureScopes);
  const docsRead = preferences.signal(googleReadScopes.docs);
  const docsWrite = preferences.signal(googleWriteScopes.docs);
  const sheets = preferences.signal(googleReadScopes.sheets);
  assert.deepEqual(
    (await preferences.set([googleReadScopes.docs, googleWriteScopes.sheets]))
      .enabled,
    [googleReadScopes.docs, googleReadScopes.sheets, googleWriteScopes.sheets]
  );
  assert.equal(docsRead.aborted, false);
  assert.equal(docsWrite.aborted, true);
  assert.equal(sheets.aborted, false);
  assert.deepEqual(await createGoogleFeaturePreferences(store).list(), [
    googleReadScopes.docs,
    googleReadScopes.sheets,
    googleWriteScopes.sheets,
  ]);
  assert.equal(
    await preferences.allows("https://www.googleapis.com/auth/gmail.send"),
    false
  );
  await preferences.set([]);
  assert.deepEqual(await createGoogleFeaturePreferences(store).list(), []);
});

async function hostFixture(
  t,
  request,
  scopes = [
    googleReadScopes.docs,
    googleWriteScopes.sheets,
    googleReadScopes.gmail,
  ]
) {
  const store = memory();
  await store.write(
    "paseo-google",
    JSON.stringify({ clientId, refreshToken: "synthetic-credential", scopes })
  );
  const featureStore = memory();
  const open = () =>
    createGoogleConnectionService({
      clientId,
      store,
      featureStore,
      openCallback: async () => assert.fail("feature edits never start OAuth"),
      request: async (url, init) => {
        if (String(url) === "https://oauth2.googleapis.com/token")
          return Response.json({
            access_token: "fixture-token",
            expires_in: 3600,
            token_type: "Bearer",
          });
        return request(new URL(url), init);
      },
    });
  const service = open();
  t.after(() => service.dispose());
  function use(session) {
    return async (method, params) => {
      const response = await fetch(session.url, {
        method: "POST",
        headers: { ...session.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
      });
      return (await response.json()).result;
    };
  }
  return { service, store, open, use, scopes };
}

test(
  "existing provider bridge respects each live switch, suppresses disabled in-flight data and keeps unrelated access",
  { timeout: 5000 },
  async (t) => {
    let heldResolve;
    let startedResolve;
    const started = new Promise((resolve) => {
      startedResolve = resolve;
    });
    const held = new Promise((resolve) => {
      heldResolve = resolve;
    });
    const requests = [];
    const { service, store, open, use, scopes } = await hostFixture(
      t,
      async (url, init) => {
        requests.push(url);
        if (url.pathname.endsWith("/profile"))
          return Response.json({ historyId: "100" });
        if (
          url.hostname === "docs.googleapis.com" &&
          url.pathname.endsWith("/held")
        ) {
          startedResolve(init.signal);
          return held;
        }
        return Response.json({ harmless: true });
      }
    );
    await service.changeGmailAccess({ agentId: "lead", allowed: true });
    const rpc = use(
      await service.openAgent({ agentId: "lead", provider: "codex" })
    );
    const names = async () =>
      (await rpc("tools/list")).tools.map((tool) => tool.name).sort();
    assert.deepEqual(await names(), [
      "docs.read",
      "gmail.read",
      "gmail.search",
      "sheets.read",
      "sheets.updateValues",
    ]);
    const pending = rpc("tools/call", {
      name: "docs.read",
      arguments: { id: "held" },
    });
    const scopeSignal = await started;
    const result = await service.setFeatures([googleReadScopes.sheets]);
    assert.deepEqual(
      result.scopes,
      scopes,
      "Google consent does not change on local toggle"
    );
    assert.deepEqual(result.enabledScopes, [googleReadScopes.sheets]);
    assert.equal(scopeSignal.aborted, true);
    heldResolve(Response.json({ body: "must-not-leak" }));
    assert.deepEqual((await pending).content, [
      { type: "text", text: "GOOGLE_FEATURE_DISABLED" },
    ]);
    assert.deepEqual(await names(), ["sheets.read"]);
    assert.deepEqual(
      (
        await rpc("tools/call", {
          name: "gmail.read",
          arguments: { id: "blocked" },
        })
      ).content,
      [{ type: "text", text: "GOOGLE_FEATURE_DISABLED" }]
    );
    const count = requests.length;
    await service.pollGmail(new AbortController().signal);
    assert.deepEqual(await service.gmailAccess(), []);
    assert.deepEqual(await service.gmailWakes(), []);
    await assert.rejects(
      service.checkGmail({ agentId: "lead" }),
      /GMAIL_AGENT_NOT_AUTHORIZED/
    );
    assert.equal(
      await service.authorizeGmailWake({
        agentId: "lead",
        eventId: "x",
        kind: "digest",
      }),
      false
    );
    assert.equal(requests.length, count);
    assert.equal(
      (
        await rpc("tools/call", {
          name: "sheets.read",
          arguments: { id: "fixture", range: "A1" },
        })
      ).isError,
      undefined
    );

    const restarted = open();
    t.after(() => restarted.dispose());
    assert.deepEqual((await restarted.status()).enabledScopes, [
      googleReadScopes.sheets,
    ]);
    await service.setFeatures([googleWriteScopes.docs, googleReadScopes.gmail]);
    assert.deepEqual(
      await names(),
      ["docs.read", "gmail.read", "gmail.search"],
      "local write prefs never manufacture a write grant"
    );
    assert.deepEqual(
      (
        await rpc("tools/call", {
          name: "docs.insertText",
          arguments: { id: "fixture", text: "no", revisionId: "r" },
        })
      ).content,
      [{ type: "text", text: "SCOPE_NOT_GRANTED" }]
    );
    assert.equal((await service.gmailAccess()).length, 1);
    assert.ok(store.records.has("paseo-google"));
  }
);

test(
  "a sent write aborted by the owner is reported as outcome unknown, not approval to retry",
  { timeout: 5000 },
  async (t) => {
    let startedResolve;
    let heldResolve;
    const started = new Promise((resolve) => {
      startedResolve = resolve;
    });
    const held = new Promise((resolve) => {
      heldResolve = resolve;
    });
    const { service, use } = await hostFixture(t, async (_url, init) => {
      startedResolve(init.signal);
      return held;
    });
    const rpc = use(
      await service.openAgent({ agentId: "lead", provider: "codex" })
    );
    const pending = rpc("tools/call", {
      name: "sheets.updateValues",
      arguments: { id: "sheet", range: "A1", values: [["fixture"]] },
    });
    const guard = await started;
    await service.setFeatures([googleReadScopes.sheets]);
    assert.equal(guard.aborted, true);
    heldResolve(Response.json({ wrote: true }));
    assert.deepEqual((await pending).content, [
      { type: "text", text: "GOOGLE_WRITE_OUTCOME_UNKNOWN" },
    ]);
  }
);
