import { useCallback, useEffect, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
} from "@getpaseo/plugin/client/ui";
import {
  gmailAccessRpc,
  gmailChangeRpc,
  type GmailAccess,
} from "../shared/gmail-rpc.js";

export function GmailSettings({ connected }: { connected: boolean }) {
  const getAccess = useRpc(gmailAccessRpc);
  const changeAccess = useRpc(gmailChangeRpc);
  const [access, setAccess] = useState<GmailAccess | null>(null);
  const [agentId, setAgentId] = useState("");
  const [confirmation, setConfirmation] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [version, setRefresh] = useState(0);
  const refresh = useCallback(() => setRefresh((value) => value + 1), []);
  // The interval only reloads existing counts; it never contacts Gmail or reads headers.
  useEffect(() => {
    let mounted = true;
    let active = false;
    async function update() {
      if (!connected || active) return;
      active = true;
      try {
        const result = await getAccess({});
        if (mounted) setAccess(result);
      } catch {
        if (mounted) setAccess({ state: "check-failed", grants: [] });
      } finally {
        active = false;
      }
    }
    if (!connected) setAccess(null);
    void update();
    const timer = connected
      ? setInterval(() => {
          void update();
        }, 30_000)
      : null;
    return () => {
      mounted = false;
      if (timer) clearInterval(timer);
    };
  }, [connected, getAccess, version]);
  async function updateAccess(id: string, allowed: boolean) {
    if (busy) return;
    if (allowed && confirmation !== id) {
      setConfirmation(id);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const result = await changeAccess({ agentId: id, allowed });
      setAccess({
        state: result.grants.length ? "watching" : "inactive",
        grants: result.grants,
      });
      setConfirmation(undefined);
      refresh();
    } catch {
      setError(
        "권한을 변경하지 못했습니다. 같은 호스트의 보관되지 않은 에이전트 ID와 Gmail 읽기 인증을 확인해 주세요."
      );
    } finally {
      setBusy(false);
    }
  }
  const target = agentId.trim();
  const validId = gmailChangeRpc.input.safeParse({
    agentId: target,
    allowed: true,
  }).success;
  let status = "상태 확인 중";
  if (!connected) status = "Gmail 읽기 연결 필요";
  else if (access?.state === "inactive") status = "받은편지함 확인 꺼짐";
  else if (access?.state === "watching") status = "받은편지함 확인 중";
  else if (access?.state === "check-failed")
    status = "최근 확인 실패 · Google 연결 상태 확인 필요";
  return (
    <SettingsCard>
      <SettingsRow
        label="Gmail 새 메일"
        hint={
          status +
          ". 허용한 에이전트만 새 메일을 확인할 수 있습니다. 데몬이 켜져 있을 때 약 2분마다 수신 여부만 확인하며 메일 때문에 에이전트를 자동 실행하지 않습니다."
        }
        error={error}
      />
      {connected ? (
        <>
          <SettingsInput
            label="허용할 에이전트 ID"
            initialValue=""
            onChangeText={(value) => {
              setAgentId(value);
              setConfirmation(undefined);
            }}
            disabled={busy}
            hint="에이전트 화면의 명령 메뉴에서 에이전트 ID를 복사해 입력하세요. 첫 설정에서는 기존 받은편지함을 새 메일로 표시하지 않습니다."
          />
          <SettingsAction
            label="이 에이전트에서 Gmail 읽기와 수신 확인"
            hint={
              confirmation === target
                ? "선택한 에이전트에 Gmail 읽기 권한을 부여합니다. 일부 에이전트는 다시 열어야 도구가 표시됩니다."
                : undefined
            }
            actionLabel={
              confirmation === target ? "권한 부여 확인" : "대상 확인"
            }
            onPress={() => updateAccess(target, true)}
            disabled={busy || !validId}
          />
          {(access?.grants ?? []).map(({ agentId: id, pending, gap }) => (
            <SettingsAction
              key={id}
              label={id}
              hint={`${pending}건 대기${
                gap ? " · 일부 수신 기록 누락 가능" : ""
              }`}
              actionLabel="권한 제거"
              onPress={() => updateAccess(id, false)}
              disabled={busy}
            />
          ))}
        </>
      ) : null}
    </SettingsCard>
  );
}
