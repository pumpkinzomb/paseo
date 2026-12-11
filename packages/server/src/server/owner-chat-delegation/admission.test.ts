import { describe, expect, it, vi } from "vitest";
import { admitOwnerChatDelegation } from "./admission.js";

const text = '이 리드에게 "맥미니" "Trader"에 있는 "한결" 모델 변경을 위임해 줘.';
const target = {
  destinationServerId: "mini",
  projectId: "p",
  workspaceId: "w",
  agentId: "real-agent",
};
function setup() {
  return {
    message: {
      text,
      messageId: "m1",
      containsFiles: false,
      sourceAgentId: undefined as string | undefined,
    },
    origin: { serverId: "book", agentId: "lead", trustedOwnerCurrent: vi.fn(() => true) },
    resolveTarget: vi.fn(async () => target),
    grantExact: vi.fn(async (_grant: unknown) => ({ expiresAt: 123 })),
  };
}
describe("owner chat grant admission", () => {
  it("binds the real chat Lead and resolved target, not free-form RPC input", async () => {
    const fixture = setup();
    await expect(admitOwnerChatDelegation(fixture)).resolves.toEqual({ expiresAt: 123 });
    expect(fixture.grantExact).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: {
          action: "agent.model.update",
          subject: { originServerId: "book", originAgentId: "lead" },
          target,
        },
        ownerMessageId: "m1",
      }),
    );
  });

  it("does not authorize forwarded messages from a model", async () => {
    const fixture = setup();
    fixture.message.sourceAgentId = "worker";
    await expect(admitOwnerChatDelegation(fixture)).resolves.toBeNull();
    expect(fixture.resolveTarget).not.toHaveBeenCalled();
    expect(fixture.grantExact).not.toHaveBeenCalled();
  });

  it("does not authorize an unauthenticated sender or a detached owner", async () => {
    const fixture = setup();
    fixture.origin.trustedOwnerCurrent.mockReturnValueOnce(false);
    await expect(admitOwnerChatDelegation(fixture)).rejects.toThrow("인증된");
    fixture.origin.trustedOwnerCurrent.mockReturnValueOnce(true).mockReturnValueOnce(false);
    await expect(admitOwnerChatDelegation(fixture)).rejects.toThrow("끊겼어");
    expect(fixture.grantExact).not.toHaveBeenCalled();
  });
});
