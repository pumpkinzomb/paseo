import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const generation = z.object({ baseRuntime: digest, renderer: digest }).strict();
export type RendererGeneration = Readonly<z.infer<typeof generation>>;

const stateSchema = z
  .object({
    schemaVersion: z.literal(1),
    active: generation.nullable(),
    trial: z
      .object({ candidate: generation, claimedBoot: z.string().uuid().nullable() })
      .strict()
      .nullable(),
  })
  .strict();
type GenerationState = z.infer<typeof stateSchema>;

export interface RendererBootSelection {
  /** Already verified candidate assets, never a path from the pointer file. */
  directory: string | null;
  isTrial: boolean;
  previous?: RendererGeneration | null;
  markReady(): Promise<boolean>;
}

interface RendererGenerationPorts {
  /**
   * Verify the current authorization, native signature and sealed data on every
   * boot, then return the canonical renderer directory for this exact generation.
   * Reject an unknown generation or changed artifact rather than returning a path.
   */
  verifyRenderer(generation: RendererGeneration): Promise<string>;
}

/**
 * Main-process only: the caller must hold Electron's single-instance ownership.
 * This private record is not a trust root. It stores content identifiers, never
 * executable or filesystem paths, and selections go through the verifier.
 */
export async function createRendererGenerationStore(root: string, ports: RendererGenerationPorts) {
  const uid = process.getuid?.();
  const stat = await lstat(root);
  if (
    uid === undefined ||
    !stat.isDirectory() ||
    stat.uid !== uid ||
    (stat.mode & 0o777) !== 0o700 ||
    (await realpath(root)) !== root
  ) {
    throw new Error("Untrusted renderer generation directory");
  }
  const pointer = path.join(root, "renderer-generation-v1.json");
  const initial = (): GenerationState => ({ schemaVersion: 1, active: null, trial: null });
  let operations = Promise.resolve();
  function serialized<T>(run: () => Promise<T>): Promise<T> {
    const result = operations.then(run);
    operations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function read(): Promise<GenerationState> {
    const handle = await open(pointer, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (!handle) return initial();
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.uid !== uid ||
        info.nlink !== 1 ||
        (info.mode & 0o777) !== 0o600 ||
        info.size > 2048
      ) {
        throw new Error("Untrusted renderer generation record");
      }
      return stateSchema.parse(JSON.parse(await handle.readFile("utf8")));
    } finally {
      await handle.close();
    }
  }

  async function write(state: GenerationState): Promise<void> {
    const current = await lstat(root);
    if (current.dev !== stat.dev || current.ino !== stat.ino || (await realpath(root)) !== root) {
      throw new Error("Renderer generation directory changed");
    }
    const temp = path.join(root, `.renderer-generation-${randomUUID()}`);
    try {
      const handle = await open(temp, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify(state));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, pointer);
      const dir = await open(root, constants.O_RDONLY);
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    } finally {
      await unlink(temp).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
    }
  }

  const sameGeneration = (a: RendererGeneration | null, b: RendererGeneration) =>
    a?.baseRuntime === b.baseRuntime && a.renderer === b.renderer;
  const stable = (directory: string | null): RendererBootSelection => ({
    directory,
    isTrial: false,
    markReady: async () => false,
  });
  async function loadStable(active: RendererGeneration | null, currentRuntime: string) {
    if (!active || active.baseRuntime !== currentRuntime) return stable(null);
    return stable(await ports.verifyRenderer(active).catch(() => null));
  }

  return {
    async protectedRenderers() {
      const state = await read();
      if (!state.active) throw Error("No healthy renderer selected");
      return new Set([state.active.renderer, ...(state.trial ? [state.trial.candidate.renderer] : [])]);
    },
    async stage(input: RendererGeneration, currentRuntime: string): Promise<boolean> {
      const candidate = generation.parse(input);
      if (candidate.baseRuntime !== currentRuntime) return false;
      return serialized(async () => {
        const state = await read();
        if (state.trial || sameGeneration(state.active, candidate)) return false;
        await ports.verifyRenderer(candidate);
        await write({ ...state, trial: { candidate, claimedBoot: null } });
        return true;
      });
    },
    async discardUnclaimed(input: RendererGeneration): Promise<boolean> {
      return serialized(async () => {
        const state = await read();
        if (
          !state.trial ||
          state.trial.claimedBoot ||
          !sameGeneration(state.trial.candidate, input)
        )
          return false;
        await write({ ...state, trial: null });
        return true;
      });
    },
    async selectForBoot(readRuntime: () => Promise<string>): Promise<RendererBootSelection> {
      return serialized(async () => {
        const state = await read();
        const { trial } = state;
        if (!trial && !state.active) return stable(null);
        const currentRuntime = await readRuntime();
        if (!trial) return loadStable(state.active, currentRuntime);
        // Failure to mark a previously claimed boot ready never loops; retain
        // the last good UI. A new runtime cannot inherit the prior UI.
        if (trial.claimedBoot || trial.candidate.baseRuntime !== currentRuntime) {
          await write({ ...state, trial: null });
          return loadStable(state.active, currentRuntime);
        }
        const directory = await ports.verifyRenderer(trial.candidate).catch(() => null);
        if (!directory) {
          await write({ ...state, trial: null });
          return loadStable(state.active, currentRuntime);
        }
        const claimedBoot = randomUUID();
        await write({ ...state, trial: { ...trial, claimedBoot } });
        return {
          directory,
          isTrial: true,
          previous: state.active,
          markReady: () =>
            serialized(async () => {
              const latest = await read();
              if (latest.trial?.claimedBoot !== claimedBoot) return false;
              // Only a health success from this claimed generation can promote it.
              await write({ ...latest, active: trial.candidate, trial: null });
              return true;
            }),
        };
      });
    },
  };
}
