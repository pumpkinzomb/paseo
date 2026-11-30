import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

// Local-only test fixture. The labels are sentinels, not credentials.
export async function startLoginFixture() {
  const events = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    const identity = /^\/sign-in\/(human|agent-a|agent-b|agent-a-other-workspace)$/.exec(
      url.pathname,
    )?.[1];
    const cookie =
      /(?:^|; )paseo_qa=(human|agent-a|agent-b|agent-a-other-workspace)(?:;|$)/.exec(
        request.headers.cookie ?? "",
      )?.[1] ?? "none";
    if (url.pathname === "/favicon.ico") {
      response.writeHead(204).end();
      return;
    }
    if (url.pathname !== "/" && !identity) {
      response.writeHead(404).end();
      return;
    }
    events.push({ cookie, identity: identity ?? null });
    const headers = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" };
    if (identity) headers["Set-Cookie"] = `paseo_qa=${identity}; Path=/; HttpOnly; SameSite=Lax`;
    response.writeHead(200, headers).end(`<!doctype html>
<title>Paseo browser isolation fixture</title>
<h1 data-cookie="${identity ?? cookie}">Server login: ${identity ?? cookie}</h1>
<p id="storage">Local state: pending</p>
<a href="/">Read this profile</a>
${["human", "agent-a", "agent-b", "agent-a-other-workspace"].map((actor) => `<p><a href="/sign-in/${actor}">Set ${actor}</a></p>`).join("")}
<script>
  const next = ${JSON.stringify(identity ?? null)};
  if (next) localStorage.setItem('paseo_qa', next);
  document.getElementById('storage').textContent = 'Local state: ' + (localStorage.getItem('paseo_qa') ?? 'none');
</script>`);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    events,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fixture = await startLoginFixture();
  console.log(fixture.url);
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void fixture.close());
}
