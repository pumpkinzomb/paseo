import { useCallback, useMemo } from "react";
import { SettingsSelect } from "@/components/settings";
import { AgentUsage } from "@/usage/agent-usage";
import { useSessionStore } from "@/stores/session-store";
import { latestAccountAgent, moveAccount } from "./project-account-order";

interface Props {
  serverId: string;
  projectId: string;
  provider: string;
  order: string[];
  disabled: boolean;
  onChange: (change: { provider: string; order: string[] }) => void;
}
export function ProjectAccountPriority(props: Props) {
  return (
    <>
      {props.order.map((id) => (
        <ProfileRow key={id} {...props} id={id} />
      ))}
    </>
  );
}
function ProfileRow({
  serverId,
  projectId,
  provider,
  id,
  order,
  disabled,
  onChange,
}: Props & { id: string }) {
  const options = useMemo(
    () => order.map((_, i) => ({ label: String(i + 1), value: String(i) })),
    [order],
  );
  const move = useCallback(
    (value: string) => onChange({ provider, order: moveAccount(order, id, Number(value)) }),
    [id, onChange, provider, order],
  );
  const agentId = useSessionStore((s) => {
    const session = s.sessions[serverId];
    return session
      ? latestAccountAgent(session.agents.values(), session.workspaces, projectId, provider, id)
      : undefined;
  });
  return (
    <>
      <SettingsSelect
        label={id}
        value={String(order.indexOf(id))}
        options={options}
        onValueChange={move}
        disabled={disabled}
      />
      {agentId ? (
        <AgentUsage key={agentId} serverId={serverId} agentId={agentId} refreshable />
      ) : null}
    </>
  );
}
