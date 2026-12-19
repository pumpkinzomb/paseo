import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { listen } from "./auth.mjs";
import { createOAuthService } from "./service.mjs";
async function fixture(t) {
  const saved = new Map();
  const vault = {
    read: (id) => saved.get(id),
    write: (id, value) => saved.set(id, value),
    delete: (id) => saved.delete(id),
  };
  const state = { refreshes: 0, deny: false, drop: false, requests: 0 };
  const mock = await listen(async (req, res) => {
    const { origin } = mock;
    const json = (data) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(data));
    };
    if (req.url.startsWith("/.well-known/oauth-protected-resource"))
      return json({ resource: origin + "/mcp", authorization_servers: [origin] });
    if (req.url === "/.well-known/oauth-authorization-server")
      return json({
        issuer: origin,
        authorization_endpoint: origin + "/authorize",
        registration_endpoint: origin + "/register",
        token_endpoint: origin + "/token",
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
      });
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/register") {
      state.redirect = JSON.parse(body).redirect_uris[0];
      return json({ client_id: "fixture" });
    }
    if (req.url === "/token") {
      const data = new URLSearchParams(body);
      if (data.get("grant_type") === "refresh_token") {
        state.refreshes++;
        if (state.drop || data.get("refresh_token") !== "r" + (state.refreshes - 1))
          return res.writeHead(400).end();
      } else
        state.challenge = createHash("sha256")
          .update(data.get("code_verifier"))
          .digest("base64url");
      return json({
        access_token: "a" + state.refreshes,
        token_type: "Bearer",
        refresh_token: "r" + state.refreshes,
        expires_in: 3600,
      });
    }
    if (req.url === "/mcp") {
      state.requests++;
      if (state.deny && req.headers.authorization === "Bearer a0") return res.writeHead(401).end();
      if (req.headers.authorization !== "Bearer a" + state.refreshes)
        return res.writeHead(403).end();
      res.setHeader("Mcp-Session-Id", "abc");
      return json({ ok: true });
    }
    res.writeHead(404).end();
  });
  const c = {
    id: "demo",
    url: mock.origin + "/mcp",
    enabled: true,
    oauth: true,
    providers: ["claude", "codex"],
  };
  const start = () =>
    createOAuthService(
      { stateDirectory: "fixture" },
      async () => c,
      async () => vault,
    );
  const service = start();
  t.after(async () => {
    await service.dispose();
    mock.close();
  });
  const { authorizationUrl } = await service.control(c, "begin");
  const q = new URL(authorizationUrl).searchParams;
  const cb = new URL(state.redirect);
  cb.search = new URLSearchParams({ iss: mock.origin, code: "example", state: "bad" }).toString();
  assert.equal((await fetch(cb)).status, 400);
  cb.searchParams.set("state", q.get("state"));
  assert.equal((await fetch(cb)).status, 200);
  assert.equal(state.challenge, q.get("code_challenge"));
  const call = (endpoint) =>
    fetch(endpoint.url, { method: "POST", headers: endpoint.headers, body: "{}" });
  return { start, service, c, state, call, saved };
}
test("PKCE, simultaneous 401, rotation, restart, provider selection and revocation", async (t) => {
  const { service, start, c, state, call } = await fixture(t);
  const a = await service.open(c, "a", "codex"),
    b = await service.open(c, "b", "claude");
  assert.notEqual(a.headers.Authorization, b.headers.Authorization);
  assert.equal(await service.open(c, "x", "other"), undefined);
  state.deny = true;
  const results = await Promise.all([call(a), call(b)]);
  for (const response of results) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("mcp-session-id"), "abc");
  }
  assert.equal(state.refreshes, 1);
  service.close("a");
  assert.equal((await call(a)).status, 403);
  await service.dispose();
  const restarted = start();
  t.after(() => restarted.dispose());
  const next = await restarted.open(c, "b", "claude");
  assert.equal((await call(next)).status, 200);
  assert.equal(state.refreshes, 1);
  c.enabled = false;
  assert.equal((await call(next)).status, 403);
  c.enabled = true;
  await restarted.control(c, "forget");
  assert.equal((await call(next)).status, 403);
  assert.equal((await restarted.control(c, "status")).status, "disconnected");
});
test("a lost refresh response never replays the consumed token after restart", async (t) => {
  const { service, start, c, state, call } = await fixture(t);
  const endpoint = await service.open(c, "a", "codex");
  state.deny = true;
  state.drop = true;
  assert.equal((await call(endpoint)).status, 502);
  await service.dispose();
  const next = start();
  t.after(() => next.dispose());
  assert.equal((await next.control(c, "status")).status, "expired");
  assert.equal(await next.open(c, "a", "codex"), undefined);
  assert.equal(state.refreshes, 1);
});
test("expired grant refreshes before first request, settings changes cannot redirect access", async (t) => {
  const { service, start, c, state, call, saved } = await fixture(t);
  await service.dispose();
  for (const [k, v] of saved)
    saved.set(k, JSON.stringify({ ...JSON.parse(v), renew: 0, expires: 0 }));
  const next = start();
  t.after(() => next.dispose());
  const endpoint = await next.open(c, "a", "codex");
  assert.equal((await call(endpoint)).status, 200);
  assert.equal(state.refreshes, 1);
  assert.equal(state.requests, 1);
  c.url += "/changed";
  assert.equal((await call(endpoint)).status, 403);
});

test("an issuer change cannot receive a stored grant or use an old bridge", async (t) => {
  const { service, c, call, state } = await fixture(t);
  const session = await service.open(c, "lead", "codex");
  c.issuer = "https://different.example";
  assert.equal((await service.control(c, "status")).status, "disconnected");
  assert.equal((await call(session)).status, 403);
  assert.equal(state.requests, 0);
});
