import { useEffect, useState } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import { AVATAR_FACE_PACK_IDS } from "./face-packs";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

/** Asset identity is durable; pose, voice and expression state are never persisted. */
export const AvatarPreferencesSchema = z.strictObject({
  faces: z.record(
    z.string(),
    z.strictObject({
      packId: z.enum(AVATAR_FACE_PACK_IDS),
      // COMPAT(nativeAvatarOptIn): read 0.16.0 preferences without dropping face choices.
      // Ignored by visible-avatar presence; remove after a reviewed preference migration after 2027-05-19.
      nativeExpressions: z.boolean().optional(),
    }),
  ),
});
export type AvatarFace = z.infer<typeof AvatarPreferencesSchema>["faces"][string];
interface AvatarPreferences extends z.infer<typeof AvatarPreferencesSchema> {
  setFace: (ownerKey: string, face: AvatarFace | null) => void;
}
export const useAvatarPreferences = create<AvatarPreferences>()(
  persist(
    (set) => ({
      faces: {},
      setFace: (ownerKey, face) =>
        set((state) => {
          const faces = { ...state.faces };
          if (face) faces[ownerKey] = face;
          else delete faces[ownerKey];
          return { faces };
        }),
    }),
    {
      name: "agent-avatar-preferences",
      storage: createValidatedPersistStorage(AsyncStorage, AvatarPreferencesSchema),
      partialize: (state) => ({ faces: state.faces }),
    },
  ),
);

export function useAvatarPreferencesHydrated() {
  const [hydrated, setHydrated] = useState(() => useAvatarPreferences.persist.hasHydrated());
  useEffect(() => {
    if (useAvatarPreferences.persist.hasHydrated()) {
      setHydrated(true);
      return;
    }
    return useAvatarPreferences.persist.onFinishHydration(() => setHydrated(true));
  }, []);
  return hydrated;
}
