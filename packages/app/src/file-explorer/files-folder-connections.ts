import AsyncStorage from "@react-native-async-storage/async-storage";
import { z } from "zod";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

export interface FilesFolderConnection {
  serverId: string;
  directory: string;
  label: string;
}

const storageSchema = z.strictObject({
  connections: z.record(
    z.string(),
    z.strictObject({
      serverId: z.string().min(1),
      directory: z.string().min(1),
      label: z.string(),
    }),
  ),
});

interface FilesFolderState {
  connections: Record<string, FilesFolderConnection>;
  setConnection: (key: string, folder: FilesFolderConnection | null) => void;
}

/** Renderer-only destination, not a daemon workspace binding. Include the
 * original directory so a real workspace path change invalidates this choice. */
export function filesFolderConnectionKey(serverId: string, workspaceId: string, root: string) {
  return JSON.stringify([serverId, workspaceId, root]);
}

export const useFilesFolderConnections = create<FilesFolderState>()(
  persist(
    (set) => ({
      connections: {},
      setConnection: (key, folder) =>
        set((state) => ({
          connections: folder
            ? { ...state.connections, [key]: folder }
            : Object.fromEntries(Object.entries(state.connections).filter(([id]) => id !== key)),
        })),
    }),
    {
      name: "neko-files-folder-connections",
      storage: createValidatedPersistStorage(AsyncStorage, storageSchema),
      partialize: ({ connections }) => ({ connections }),
    },
  ),
);
