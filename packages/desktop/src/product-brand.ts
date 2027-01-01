import identity from "./product-identity.json";

/** Keep user-facing branding independent of the stable profile and installer paths. */
export const PRODUCT_DISPLAY_NAME = identity.displayName;
export const COMPATIBLE_DESKTOP_PROFILE = identity.profileDirectory;
