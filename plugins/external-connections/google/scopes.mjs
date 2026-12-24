import { googleReadScopes } from "./rest.mjs";
import { googleWriteScopes } from "./write.mjs";

/** Google edit grants include reads, never the reverse or another service. */
export function hasGoogleScope(grants, requested) {
  if (
    requested === "https://www.googleapis.com/auth/calendar.events.readonly" &&
    grants.includes("https://www.googleapis.com/auth/calendar.events")
  )
    return true;
  if (grants.includes(requested)) return true;
  if (requested === googleReadScopes.docs) return grants.includes(googleWriteScopes.docs);
  if (requested === googleReadScopes.sheets) return grants.includes(googleWriteScopes.sheets);
  return false;
}
