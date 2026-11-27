import { mkdtemp, realpath, rm, unlink, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { assertNoInstalledMaintenanceTerminals } from "./daemon-instance.js";
import {
  terminalWorkerRecordPath,
  writeTerminalWorkerRecord,
} from "../terminal/terminal-worker-record.js";

it.skipIf(process.platform === "win32")(
  "blocks owned or untrusted terminal records without modifying or stopping anything",
  async () => {
    const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "precommit-terminals-")));
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    await expect(assertNoInstalledMaintenanceTerminals(home)).resolves.toBeUndefined();
    const record = {
      pid: 123,
      createdAt: new Date().toISOString(),
      bootId: null,
      recordId: "fixture",
      protocolVersion: 6,
      paseoVersion: "0.16.12",
      socketPath: path.join(home, "test.sock"),
      secret: "fixture-private",
      terminals: [],
    };
    writeTerminalWorkerRecord(home, record);
    await expect(assertNoInstalledMaintenanceTerminals(home)).resolves.toBeUndefined();
    writeTerminalWorkerRecord(home, {
      ...record,
      terminals: [{ id: "existing", pid: 124, startedAt: null }],
    });
    await expect(assertNoInstalledMaintenanceTerminals(home)).rejects.toThrow("no live");
    const filename = terminalWorkerRecordPath(home, 123);
    await unlink(filename);
    const other = writeTerminalWorkerRecord(home, { ...record, pid: 125 });
    await symlink(other, filename);
    await expect(assertNoInstalledMaintenanceTerminals(home)).rejects.toThrow("Untrusted");
  },
);
