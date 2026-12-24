import { access } from "node:fs/promises";

// /usr/bin/git and python3 are xcrun launchers. Running the installed tools
// directly avoids creating xcrun_db files outside the task's private temp root.
export async function macToolPath(path: string) {
  if (process.platform !== "darwin") return path;
  const paths = path.split(":");
  const index = paths.indexOf("/usr/bin");
  if (index < 0) return path;
  for (const bin of [
    "/Applications/Xcode.app/Contents/Developer/usr/bin",
    "/Library/Developer/CommandLineTools/usr/bin",
  ]) {
    try {
      await access(bin + "/git");
    } catch {
      continue;
    }
    if (!paths.includes(bin)) paths.splice(index, 0, bin);
    break;
  }
  return paths.join(":");
}
