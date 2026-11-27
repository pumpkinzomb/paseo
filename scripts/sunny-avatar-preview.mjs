import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { resolvePlan, assertLocalPaths } from "./isolated-lab.mjs";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function selectPort(args, env, cwd) {
  if (args.length === 1 && args[0] === "--workspace-service") {
    const registeredRoot = env.PASEO_WORKSPACE_SCRIPT_ROOT ?? env.PASEO_WORKTREE_PATH;
    if (
      !registeredRoot ||
      !path.isAbsolute(registeredRoot) ||
      fs.realpathSync(registeredRoot) !== fs.realpathSync(root) ||
      fs.realpathSync(cwd) !== fs.realpathSync(root)
    ) {
      throw new Error("Sunny preview workspace does not match the registered script checkout");
    }
    const port = env.PASEO_PORT;
    if (!port || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) {
      throw new Error("Sunny preview requires a valid workspace service port (1–65535)");
    }
    return Number(port);
  }
  if (args.length !== 0) throw new Error("Unknown Sunny preview mode");
  const plan = resolvePlan(
    root,
    JSON.parse(fs.readFileSync(path.join(root, ".lab-config.json"), "utf8")),
  );
  assertLocalPaths(plan);
  return plan.metroPort;
}
const port = selectPort(process.argv.slice(2), process.env, process.cwd());
const directory = path.join(root, "packages/app/public/sunny-avatar");
const types = {
  ".html": "text/html",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".png": "image/png",
};
const files = new Set([
  "index.html",
  "model.mjs",
  "renderer.mjs",
  "gestures.mjs",
  "touch-response.mjs",
  "preview.mjs",
  "preview.css",
  "portrait.png",
  "textures.mjs",
  "portrait-eyelids-v1.png",
  "portrait-smile-v2.png",
  "portrait-laugh-v1.png",
  "portrait-speaking-v1.png",
  "portrait-surprise-v1.png",
  "portrait-pout-v1.png",
  "portrait-sad-v1.png",
  "portrait-angry-v1.png",
]);
const server = http.createServer((request, response) => {
  const name = new URL(request.url, "http://localhost").pathname.slice(1) || "index.html";
  if (!files.has(name)) {
    response.writeHead(404);
    response.end();
    return;
  }
  response.writeHead(200, {
    "Content-Type": types[path.extname(name)],
    "Cache-Control": "no-store",
    "Content-Security-Policy":
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'",
    "Permissions-Policy": "camera=(), microphone=()",
  });
  fs.createReadStream(path.join(directory, name)).pipe(response);
});
// Separate static preview only; no daemon, credentials, state or build step.
server.listen(port, "127.0.0.1", () =>
  console.log(`Sunny preview: http://127.0.0.1:${port}/ (PID ${process.pid})`),
);
