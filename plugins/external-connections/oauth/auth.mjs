import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";

export const nonce = () => randomBytes(32).toString("base64url");
export function trusted(value, origin) {
  if (typeof value !== "string" || !URL.canParse(value)) throw Error("Invalid endpoint");
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    (origin && url.origin !== origin) ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
    )
  )
    throw Error("Invalid OAuth endpoint");
  return url;
}
async function metadata(url, body) {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(12000),
    headers: {
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw Error("OAuth metadata unavailable");
  return response.json();
}
export async function discover(connection) {
  const resource = trusted(connection.url);
  const base = resource.origin + "/.well-known/oauth-protected-resource";
  const doc = await metadata(base + resource.pathname).catch(() => metadata(base));
  const issuer = trusted(connection.issuer || resource.origin);
  if (
    trusted(doc.resource).href !== resource.href ||
    !doc.authorization_servers?.some((value) => trusted(value).href === issuer.href)
  )
    throw Error("Verify issuer and resource");
  const suffix = issuer.pathname.replace(/\/$/, "");
  const info = await metadata(issuer.origin + "/.well-known/oauth-authorization-server" + suffix);
  if (
    trusted(info.issuer).href !== issuer.href ||
    !info.code_challenge_methods_supported?.includes("S256")
  )
    throw Error("PKCE required");
  return {
    issuer: info.issuer,
    requireIssuer: info.authorization_response_iss_parameter_supported === true,
    resource: doc.resource,
    authorize: trusted(info.authorization_endpoint, issuer.origin).href,
    token: trusted(info.token_endpoint, issuer.origin).href,
    register: connection.clientId ? null : trusted(info.registration_endpoint, issuer.origin).href,
  };
}
export async function exchange(grant, fields) {
  const response = await fetch(grant.token, {
    method: "POST",
    body: new URLSearchParams({ client_id: grant.clientId, resource: grant.resource, ...fields }),
    headers: { Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw Error("Authorization required");
  const data = await response.json();
  if (
    !/^bearer$/i.test(data.token_type) ||
    typeof data.access_token !== "string" ||
    !data.access_token ||
    !/^[A-Za-z0-9._~+/-]+=*$/.test(data.access_token)
  )
    throw Error("Invalid token");
  const seconds = Number(data.expires_in ?? 3600);
  if (!Number.isFinite(seconds) || seconds <= 0) throw Error("Invalid lifetime");
  const refresh = data.refresh_token ?? grant.refresh;
  if (refresh !== undefined && (typeof refresh !== "string" || !refresh))
    throw Error("Invalid rotation");
  return {
    ...grant,
    access: data.access_token,
    refresh,
    expires: Date.now() + seconds * 1000,
    renew: Date.now() + Math.max(seconds - 60, seconds * 0.8) * 1000,
  };
}
export async function listen(handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: "http://127.0.0.1:" + server.address().port,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
export async function authorize(connection, receive, finish) {
  const info = await discover(connection);
  const state = nonce(),
    verifier = nonce();
  let done = false,
    redirect,
    clientId,
    timer;
  const callback = await listen(async (req, res) => {
    const reply = (code, text) => {
      res.writeHead(code, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      res.end(text);
    };
    if (!URL.canParse(req.url || "/", callback.origin)) return reply(400, "Invalid request");
    const url = new URL(req.url || "/", callback.origin);
    const q = url.searchParams;
    if (
      done ||
      !clientId ||
      req.method !== "GET" ||
      req.headers.host !== new URL(callback.origin).host ||
      url.origin !== callback.origin ||
      url.pathname !== "/callback" ||
      q.get("state") !== state ||
      ((info.requireIssuer || q.has("iss")) && q.get("iss") !== info.issuer)
    )
      return reply(400, "Invalid callback");
    done = true;
    clearTimeout(timer);
    const code = q.get("code");
    try {
      if (!code || q.has("error")) throw Error("Denied");
      const grant = await exchange(
        { clientId, token: info.token, resource: info.resource },
        { grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier },
      );
      await receive(grant);
      reply(200, "Neko Agent 연결 완료. 이 창을 닫아 주세요.");
      finish(true);
    } catch {
      reply(400, "연결하지 못했습니다. Neko Agent에서 다시 시도해 주세요.");
      finish(false);
    } finally {
      setImmediate(callback.close);
    }
  });
  try {
    redirect = callback.origin + "/callback";
    clientId =
      connection.clientId ||
      (
        await metadata(info.register, {
          client_name: "Neko Agent",
          redirect_uris: [redirect],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        })
      ).client_id;
    if (typeof clientId !== "string" || !clientId) throw Error("Client registration failed");
    const url = new URL(info.authorize);
    url.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirect,
      response_type: "code",
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      resource: info.resource,
      ...(connection.scope ? { scope: connection.scope } : {}),
    }).toString();
    const cancel = () => {
      done = true;
      clearTimeout(timer);
      callback.close();
    };
    timer = setTimeout(() => {
      cancel();
      finish(false);
    }, 300000);
    timer.unref();
    return { url: url.href, cancel };
  } catch {
    callback.close();
    throw Error("Registration failed");
  }
}
