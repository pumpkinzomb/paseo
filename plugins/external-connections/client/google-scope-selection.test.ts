import { describe, expect, it } from "vitest";
import {
  defaultGoogleConsentScopes,
  getGoogleFeatureState,
  googleFeatureScopes as s,
  updateGoogleFeaturePreference,
} from "./google-scope-selection.js";

describe("Google consent and local usage switches", () => {
  it("requests the three services in one consent, with no email-write permissions", () => {
    expect(defaultGoogleConsentScopes).toEqual([s.gmail, s.docsWrite, s.sheetsWrite]);
  });

  it("shows real OAuth approvals instead of claiming the local defaults were granted", () => {
    const state = getGoogleFeatureState([s.gmail, s.docsRead], defaultGoogleConsentScopes);
    expect(state.gmail).toEqual({ authorized: true, enabled: true });
    expect(state.docsRead).toEqual({ authorized: true, enabled: true });
    expect(state.docsWrite).toEqual({ authorized: false, enabled: false });
    expect(state.sheetsRead).toEqual({ authorized: false, enabled: false });
  });

  it("keeps Docs read and all unrelated features when Docs write is disabled and enabled", () => {
    const prefs = updateGoogleFeaturePreference(defaultGoogleConsentScopes, "docsWrite", false);
    const state = getGoogleFeatureState(defaultGoogleConsentScopes, prefs);
    expect(state.docsRead.enabled).toBe(true);
    expect(state.docsWrite).toEqual({ authorized: true, enabled: false });
    expect(state.gmail.enabled).toBe(true);
    expect(state.sheetsWrite.enabled).toBe(true);
    const restored = updateGoogleFeaturePreference(prefs, "docsWrite", true);
    expect(getGoogleFeatureState(defaultGoogleConsentScopes, restored).docsWrite.enabled).toBe(
      true,
    );
  });

  it("does not silently re-enable write when turning read on again", () => {
    const paused = updateGoogleFeaturePreference(defaultGoogleConsentScopes, "sheetsRead", false);
    const restored = updateGoogleFeaturePreference(paused, "sheetsRead", true);
    const state = getGoogleFeatureState(defaultGoogleConsentScopes, restored);
    expect(state.sheetsRead.enabled).toBe(true);
    expect(state.sheetsWrite.enabled).toBe(false);
  });
});
