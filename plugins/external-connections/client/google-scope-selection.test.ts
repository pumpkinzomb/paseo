import { describe, expect, it } from "vitest";
import {
  googleScopeChanges,
  googleScopeRequest,
  initialGoogleScopeSelection,
} from "./google-scope-selection.js";

const gmail = "https://www.googleapis.com/auth/gmail.readonly";
const docs = "https://www.googleapis.com/auth/documents";
const docsRead = "https://www.googleapis.com/auth/documents.readonly";
const sheets = "https://www.googleapis.com/auth/spreadsheets";

describe("Google permission selection", () => {
  it("preselects Gmail read and Docs/Sheets read-write on first setup without marking them approved", () => {
    const status = { status: "not-connected", scopes: [] } as const;
    const unconnected = { ...status, scopes: [...status.scopes] };
    const requested = googleScopeRequest(initialGoogleScopeSelection(unconnected));
    expect(requested).toEqual([docs, sheets, gmail]);
    expect(googleScopeChanges(requested, unconnected)).toBeNull();
  });

  it("preserves existing authorization and flags new switches until Google confirms", () => {
    const current = { status: "credentials-stored", scopes: [gmail] } as const;
    const status = { ...current, scopes: [...current.scopes] };
    const selection = initialGoogleScopeSelection(status);
    expect(googleScopeRequest(selection)).toEqual([gmail]);
    const requested = googleScopeRequest({
      ...selection,
      docsRead: true,
      docsWrite: true,
      sheetsRead: true,
      sheetsWrite: true,
    });
    expect(googleScopeChanges(requested, status)).toEqual({
      needsApproval: [docs, sheets],
      replacing: [],
    });
    expect(googleScopeChanges(requested, { status: "authorizing", scopes: requested })).toBeNull();
    expect(
      googleScopeChanges(requested, { status: "credentials-stored", scopes: [gmail, docs] }),
    ).toEqual({ needsApproval: [sheets], replacing: [] });
    expect(
      googleScopeChanges(requested, { status: "credentials-stored", scopes: requested }),
    ).toEqual({ needsApproval: [], replacing: [] });
  });

  it("shows a downgrade or deselection as unapplied, and does not request write when read is off", () => {
    const status = { status: "credentials-stored", scopes: [docs, docsRead, gmail] } as const;
    const saved = { ...status, scopes: [...status.scopes] };
    expect(googleScopeChanges([docs, gmail], saved)).toEqual({ needsApproval: [], replacing: [] });
    expect(googleScopeChanges([docsRead], saved)).toEqual({
      needsApproval: [docsRead],
      replacing: [docs, gmail],
    });
    expect(googleScopeRequest({ ...initialGoogleScopeSelection(saved), docsRead: false })).toEqual([
      gmail,
    ]);
  });
});
