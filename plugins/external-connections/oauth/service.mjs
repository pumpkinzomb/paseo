import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { authorize, exchange, listen, nonce, trusted } from "./auth.mjs";
import { createStore } from "./store.mjs";

function account(host, c) {
  return (
    "mcp-" +
    createHash("sha256")
      .update(JSON.stringify([host.stateDirectory, c.id, c.url, c.issuer, c.scope, c.clientId]))
      .digest("hex")
  );
}

export function createOAuthService(host, lookup, storage = createStore) {
  let store,
    listener,
    stopped = false;
  const connections = new Map(),
    sessions = new Map();
  const getStore = () =>
    (store ??= storage(host).catch((e) => {
      store = null;
      throw e;
    }));
  function entry(c) {
    const key = account(host, c);
    if (!connections.has(key)) connections.set(key, { key, queue: Promise.resolve(), pending: 0 });
    return connections.get(key);
  }
  function serial(e, job) {
    e.pending++;
    const result = e.queue
      .then(async () => {
        if (stopped) throw Error("Disposed");
        return job(await getStore());
      })
      .finally(() => {
        e.pending--;
      });
    e.queue = result.catch(() => {});
    return result;
  }
  async function load(e, vault) {
    if (e.grant === undefined) e.grant = JSON.parse((await vault.read(e.key)) || "null");
    return e.grant;
  }
  function invalidate(key) {
    for (const [id, s] of sessions)
      if (s.key === key) {
        sessions.delete(id);
        s.stop.abort();
      }
  }
  async function control(c, action) {
    const e = entry(c);
    return serial(e, async (vault) => {
      if (action === "forget") {
        e.attempt?.cancel();
        e.attempt = null;
        e.failed = false;
        invalidate(e.key);
        await vault.delete(e.key);
        e.grant = null;
        return { status: "disconnected" };
      }
      if (action === "begin") {
        if (e.attempt) throw Error("Already authorizing");
        e.failed = false;
        const attempt = await authorize(
          c,
          (grant) =>
            serial(e, async (db) => {
              const current = await lookup(c.id);
              if (e.attempt !== attempt || !current?.oauth || account(host, current) !== e.key)
                throw Error("Stale login");
              await db.write(e.key, JSON.stringify(grant));
              invalidate(e.key);
              e.grant = grant;
            }),
          (success) => {
            if (e.attempt === attempt) {
              e.attempt = null;
              e.failed = !success;
            }
          },
        );
        if (stopped) {
          attempt.cancel();
          throw Error("Disposed");
        }
        e.attempt = attempt;
        return { status: "pending", authorizationUrl: attempt.url };
      }
      if (e.attempt) return { status: "pending" };
      if (e.failed) return { status: "failed" };
      const grant = await load(e, vault);
      if (!grant) return { status: "disconnected" };
      return {
        status:
          grant.access && (grant.refresh || grant.expires > Date.now()) ? "connected" : "expired",
      };
    });
  }
  function token(c, previous) {
    const e = entry(c);
    return serial(e, async (vault) => {
      const grant = await load(e, vault);
      if (
        !grant?.access ||
        (grant.resource !== c.url && new URL(grant.resource).href !== new URL(c.url).href)
      )
        throw Error("Login required");
      if (previous && previous !== grant.access) return grant.access;
      if (!previous && Date.now() < (grant.refresh ? grant.renew : grant.expires))
        return grant.access;
      if (!grant.refresh) {
        e.grant = { reauthorize: true };
        await vault.write(e.key, JSON.stringify(e.grant));
        throw Error("Login required");
      }
      // A lost refresh response must never cause reuse of a single-use token after restart.
      await vault.write(e.key, JSON.stringify({ reauthorize: true }));
      e.grant = { reauthorize: true };
      const next = await exchange(grant, {
        grant_type: "refresh_token",
        refresh_token: grant.refresh,
      });
      await vault.write(e.key, JSON.stringify(next));
      e.grant = next;
      return next.access;
    });
  }
  async function forward(req, res) {
    const session = sessions.get(req.headers.authorization);
    if (
      !session ||
      req.headers.origin ||
      req.url !== "/mcp" ||
      req.headers.host !== session.host ||
      !["POST", "GET", "DELETE"].includes(req.method)
    )
      return res.writeHead(403).end();
    const c = await lookup(session.id);
    if (
      !c?.enabled ||
      !c.oauth ||
      account(host, c) !== session.key ||
      !c.providers.includes(session.provider)
    )
      return res.writeHead(403).end();
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 8 * 1024 * 1024) return res.writeHead(413).end();
      chunks.push(chunk);
    }
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    const signal = AbortSignal.any([abort.signal, session.stop.signal]);
    const send = async (access) => {
      const headers = new Headers({ authorization: "Bearer " + access });
      for (const key of [
        "accept",
        "content-type",
        "mcp-session-id",
        "mcp-protocol-version",
        "last-event-id",
      ])
        if (req.headers[key]) headers.set(key, req.headers[key]);
      return fetch(c.url, { method: req.method, body, headers, redirect: "error", signal });
    };
    let access = await token(c);
    let upstream = await send(access);
    if (upstream.status === 401) {
      await upstream.body?.cancel();
      access = await token(c, access);
      upstream = await send(access);
    }
    for (const key of ["content-type", "mcp-session-id", "mcp-protocol-version", "retry-after"])
      if (upstream.headers.has(key)) res.setHeader(key, upstream.headers.get(key));
    res.writeHead(upstream.status, { "cache-control": "no-store" });
    if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
    else res.end();
  }
  return {
    control,
    async open(c, agent, provider) {
      trusted(c.url);
      if (stopped || !c.oauth || !c.enabled || !c.providers.includes(provider)) return;
      if ((await control(c, "status")).status !== "connected") return;
      listener ??= listen((req, res) => {
        void forward(req, res).catch(() => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
      });
      const { origin } = await listener;
      if (stopped) return;
      const authorization = "Bearer " + nonce();
      sessions.set(authorization, {
        id: c.id,
        agent,
        provider,
        key: account(host, c),
        host: new URL(origin).host,
        stop: new AbortController(),
      });
      return { type: "http", url: origin + "/mcp", headers: { Authorization: authorization } };
    },
    close(agent) {
      for (const [id, s] of sessions)
        if (s.agent === agent) {
          sessions.delete(id);
          s.stop.abort();
        }
    },
    blockers() {
      return [...connections.values()].some((e) => e.pending || e.attempt)
        ? ["MCP OAuth operation active"]
        : [];
    },
    async dispose() {
      stopped = true;
      for (const e of connections.values()) {
        e.attempt?.cancel();
        invalidate(e.key);
        await e.queue;
      }
      (await listener)?.close();
    },
  };
}
