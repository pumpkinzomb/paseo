import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, it, onTestFinished } from "vitest";
import { createTerminalWorkerProcessInspector } from "../terminal/terminal-worker-processes.js";
import { proveOwnedWorkspaceServiceListener } from "./retained-workspace-services.js";

it.skipIf(process.platform !== "darwin")(
  "accepts a real descendant listener, rejects a real foreign listener at that same port",
  async () => {
    async function launch(source: string) {
      const child = spawn(process.execPath, ["-e", source], { stdio: ["ignore", "pipe", "pipe"] });
      const exit = once(child, "exit");
      onTestFinished(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exit;
      });
      const [output] = await once(child.stdout, "data");
      return { pid: child.pid!, value: Number(output.toString().trim()) };
    }
    const service = await launch(
      "require('node:http').createServer((_req,res)=>res.end('fixture')).listen(0,'127.0.0.1',function(){console.log(this.address().port)})",
    );
    const unrelated = await launch("console.log(1); setInterval(()=>{},1000)");
    const inspector = createTerminalWorkerProcessInspector();
    const owner = await inspector.inspect(process.pid);
    const foreign = await inspector.inspect(unrelated.pid);
    if (
      owner.status !== "alive" ||
      !owner.snapshot.startedAt ||
      foreign.status !== "alive" ||
      !foreign.snapshot.startedAt
    ) {
      throw new Error("The test could not observe its own process identity");
    }
    await expect(
      proveOwnedWorkspaceServiceListener(
        {
          port: service.value,
          terminalProgram: { pid: process.pid, startedAt: owner.snapshot.startedAt },
        },
        AbortSignal.timeout(5_000),
      ),
    ).resolves.toBe(true);
    await expect(
      proveOwnedWorkspaceServiceListener(
        {
          port: service.value,
          terminalProgram: { pid: unrelated.pid, startedAt: foreign.snapshot.startedAt },
        },
        AbortSignal.timeout(5_000),
      ),
    ).resolves.toBe(false);
  },
  15_000,
);
