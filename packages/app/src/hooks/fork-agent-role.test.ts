import { expect, test } from "vitest";
import { forkLeadRole, forkRoleLabels } from "./fork-agent-role";
import {
  normalizeWorkspaceDraftTabSetup,
  workspaceTabTargetsEqual,
} from "../workspace-tabs/identity";

test("only an independent Lead passes exactly its role through a normalized fork", () => {
  const lead = {
    workspaceId: "docs",
    labels: { "paseo.role": "assistant", "custom.private": "never-copy" },
  };
  expect(forkRoleLabels(forkLeadRole(lead))).toEqual({ labels: { "paseo.role": "assistant" } });
  for (const source of [
    null,
    { ...lead, owner: { id: "owner" } },
    { ...lead, internal: true },
    { ...lead, background: true },
    { ...lead, archivedAt: "archived" },
    { ...lead, labels: { ...lead.labels, "paseo.parent-agent-id": "parent" } },
    { ...lead, labels: {} },
  ])
    expect(forkRoleLabels(forkLeadRole(source))).toEqual({});
  const setup = {
    provider: "cursor",
    cwd: "/docs",
    modeId: null,
    model: null,
    thinkingOptionId: null,
    providerOptions: {},
  };
  expect(normalizeWorkspaceDraftTabSetup({ ...setup, forkRole: "lead" })?.forkRole).toBe("lead");
  expect(
    normalizeWorkspaceDraftTabSetup({ ...setup, forkRole: "worker" })?.forkRole,
  ).toBeUndefined();
  expect(
    workspaceTabTargetsEqual(
      { kind: "draft", draftId: "same", setup },
      { kind: "draft", draftId: "same", setup: { ...setup, forkRole: "lead" } },
    ),
  ).toBe(false);
});
