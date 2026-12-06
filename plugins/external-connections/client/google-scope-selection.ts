import type { GoogleScope } from "../shared/google-rpc.js";

export const googleFeatureScopes = {
  docsRead: "https://www.googleapis.com/auth/documents.readonly",
  docsWrite: "https://www.googleapis.com/auth/documents",
  sheetsRead: "https://www.googleapis.com/auth/spreadsheets.readonly",
  sheetsWrite: "https://www.googleapis.com/auth/spreadsheets",
  gmail: "https://www.googleapis.com/auth/gmail.readonly",
} as const satisfies Record<string, GoogleScope>;

export type GoogleFeature = keyof typeof googleFeatureScopes;
type Selection = Record<GoogleFeature, boolean>;

export const defaultGoogleConsentScopes = [
  googleFeatureScopes.gmail,
  googleFeatureScopes.docsWrite,
  googleFeatureScopes.sheetsWrite,
] as const;

export function googleFeatureSelection(scopes: readonly GoogleScope[]): Selection {
  const grants = new Set(scopes);
  const scope = googleFeatureScopes;
  return {
    docsRead: grants.has(scope.docsRead) || grants.has(scope.docsWrite),
    docsWrite: grants.has(scope.docsWrite),
    sheetsRead: grants.has(scope.sheetsRead) || grants.has(scope.sheetsWrite),
    sheetsWrite: grants.has(scope.sheetsWrite),
    gmail: grants.has(scope.gmail),
  };
}

export function getGoogleFeatureState(
  granted: readonly GoogleScope[],
  prefs: readonly GoogleScope[],
) {
  const authorized = googleFeatureSelection(granted);
  const preferred = googleFeatureSelection(prefs);
  return Object.fromEntries(
    (Object.keys(googleFeatureScopes) as GoogleFeature[]).map((feature) => [
      feature,
      { authorized: authorized[feature], enabled: authorized[feature] && preferred[feature] },
    ]),
  ) as Record<GoogleFeature, { authorized: boolean; enabled: boolean }>;
}

export function updateGoogleFeaturePreference(
  prefs: readonly GoogleScope[],
  feature: GoogleFeature,
  checked: boolean,
): GoogleScope[] {
  const selection = { ...googleFeatureSelection(prefs), [feature]: checked };
  if (feature === "docsRead" && !checked) selection.docsWrite = false;
  if (feature === "sheetsRead" && !checked) selection.sheetsWrite = false;
  if (feature === "docsWrite" && checked) selection.docsRead = true;
  if (feature === "sheetsWrite" && checked) selection.sheetsRead = true;

  return (Object.keys(googleFeatureScopes) as GoogleFeature[])
    .filter((name) => selection[name])
    .map((name) => googleFeatureScopes[name]);
}
