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

const folderSchema = z.strictObject({
  serverId: z.string().min(1),
  directory: z.string().min(1),
  label: z.string(),
});

const storageSchema = z.strictObject({
  connections: z.record(z.string(), folderSchema),
  folders: z.record(z.string(), z.array(folderSchema)).optional(),
});

interface FilesFolderState {
  connections: Record<string, FilesFolderConnection>;
  folders: Record<string, FilesFolderConnection[]>;
  setConnection: (key: string, folder: FilesFolderConnection | null) => void;
  disconnectFolder: (key: string, folder: FilesFolderConnection) => void;
}

export const filesFolderIdentity = (folder: FilesFolderConnection) =>
  JSON.stringify([folder.serverId, folder.directory]);

export function savedFoldersForRoom(
  state: Pick<FilesFolderState, "folders" | "connections">,
  key: string,
) {
  return state.folders[key] ?? (state.connections[key] ? [state.connections[key]] : EMPTY_FOLDERS);
}

const EMPTY_FOLDERS: readonly FilesFolderConnection[] = [];

/** Renderer-only destination, not a daemon workspace binding. Include the
 * original directory so a real workspace path change invalidates this choice. */
export function filesFolderConnectionKey(serverId: string, workspaceId: string, root: string) {
  return JSON.stringify([serverId, workspaceId, root]);
}

export const useFilesFolderConnections = create<FilesFolderState>()(
  persist(
    (set) => ({
      connections: {},
      folders: {},
      setConnection: (key, folder) =>
        set((state) => {
          if (!folder) {
            const connections = { ...state.connections };
            delete connections[key];
            return {
              connections,
              folders: { ...state.folders, [key]: [...savedFoldersForRoom(state, key)] },
            };
          }
          const existing = savedFoldersForRoom(state, key);
          const id = filesFolderIdentity(folder);
          const folders = existing.some((item) => filesFolderIdentity(item) === id)
            ? existing.map((item) => (filesFolderIdentity(item) === id ? folder : item))
            : [...existing, folder];
          return {
            connections: { ...state.connections, [key]: folder },
            folders: { ...state.folders, [key]: folders },
          };
        }),
      disconnectFolder: (key, folder) =>
        set((state) => {
          const id = filesFolderIdentity(folder);
          const connections = { ...state.connections };
          if (connections[key] && filesFolderIdentity(connections[key]) === id)
            delete connections[key];
          return {
            connections,
            folders: {
              ...state.folders,
              [key]: savedFoldersForRoom(state, key).filter(
                (item) => filesFolderIdentity(item) !== id,
              ),
            },
          };
        }),
    }),
    {
      name: "neko-files-folder-connections",
      storage: createValidatedPersistStorage(AsyncStorage, storageSchema),
      partialize: ({ connections, folders }) => ({ connections, folders }),
    },
  ),
);
