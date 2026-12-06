/** A pack is one registered face plus its matching expression atlas, never an arbitrary image. */
export const AVATAR_FACE_PACK_IDS = ["sunny"] as const;
export const AVATAR_FACE_PACKS = {
  sunny: { labelKey: "avatar.sunnyTemplate", renderer: "registered-ascii-portrait", revision: 1 },
} as const;
export type AvatarFacePackId = (typeof AVATAR_FACE_PACK_IDS)[number];
