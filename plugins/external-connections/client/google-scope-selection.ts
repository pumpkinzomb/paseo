import type { GoogleConnectionStatus, GoogleScope } from "../shared/google-rpc.js";

const scope = {
  docsRead: "https://www.googleapis.com/auth/documents.readonly",
  docsWrite: "https://www.googleapis.com/auth/documents",
  sheetsRead: "https://www.googleapis.com/auth/spreadsheets.readonly",
  sheetsWrite: "https://www.googleapis.com/auth/spreadsheets",
  gmail: "https://www.googleapis.com/auth/gmail.readonly",
} as const satisfies Record<string, GoogleScope>;

type Selection = Record<keyof typeof scope, boolean>;

export function initialGoogleScopeSelection(status: GoogleConnectionStatus): Selection {
  if (status.status !== "credentials-stored")
    return { docsRead: true, docsWrite: true, sheetsRead: true, sheetsWrite: true, gmail: true };

  const grants = new Set(status.scopes);
  return {
    docsRead: grants.has(scope.docsRead) || grants.has(scope.docsWrite),
    docsWrite: grants.has(scope.docsWrite),
    sheetsRead: grants.has(scope.sheetsRead) || grants.has(scope.sheetsWrite),
    sheetsWrite: grants.has(scope.sheetsWrite),
    gmail: grants.has(scope.gmail),
  };
}

export function googleScopeRequest(selection: Selection): GoogleScope[] {
  return [
    ...(selection.docsRead ? [selection.docsWrite ? scope.docsWrite : scope.docsRead] : []),
    ...(selection.sheetsRead ? [selection.sheetsWrite ? scope.sheetsWrite : scope.sheetsRead] : []),
    ...(selection.gmail ? [scope.gmail] : []),
  ];
}

export function googleScopeChanges(
  requested: GoogleScope[],
  status: GoogleConnectionStatus | null,
) {
  // An in-flight status contains the proposal, not the previous approved grants.
  if (status?.status !== "credentials-stored") return null;
  const exact = (scopes: GoogleScope[]) =>
    scopes.filter(
      (item) =>
        !(item === scope.docsRead && scopes.includes(scope.docsWrite)) &&
        !(item === scope.sheetsRead && scopes.includes(scope.sheetsWrite)),
    );
  const approved = exact(status.scopes);
  const next = exact(requested);
  return {
    needsApproval: next.filter((item) => !approved.includes(item)),
    replacing: approved.filter((item) => !next.includes(item)),
  };
}
