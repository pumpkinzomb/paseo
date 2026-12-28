import "tsx/esm";
const { ensureObscura } = await import("../packages/server/src/server/browser-tools/obscura.ts");
const status = await ensureObscura(process.argv[2]);
if (status === "unsupported") throw Error("Apple silicon macOS only");
console.log("Obscura:", status);
