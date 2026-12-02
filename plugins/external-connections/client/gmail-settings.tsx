import { useCallback, useEffect, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import {
  gmailAccessRpc,
  gmailAutoReviewEnabled,
  gmailChangeRpc,
  gmailWakeOptions,
  type GmailAccess,
  type GmailGrant,
  type GmailWakeOptions,
} from "../shared/gmail-rpc.js";

function GmailWakeForm({
  grant,
  busy,
  onSave,
}: {
  grant: GmailGrant;
  busy: boolean;
  onSave(wake: GmailWakeOptions): void;
}) {
  const [digest, setDigest] = useState(Boolean(grant.wake?.digest));
  const [reviewNew, setReviewNew] = useState(grant.wake?.reviewNew === true);
  const legacyLabelOnly = Boolean(
    grant.wake?.urgentLabel && !grant.wake.reviewNew
  );
  const [time, setTime] = useState(grant.wake?.digest?.time ?? "09:00");
  const [timezone, setTimezone] = useState(
    grant.wake?.digest?.timezone ?? "Asia/Seoul"
  );
  const [label, setLabel] = useState(grant.wake?.urgentLabel ?? "");
  const parsed = gmailWakeOptions.safeParse({
    digest: digest ? { time: time.trim(), timezone: timezone.trim() } : null,
    reviewNew,
    urgentLabel:
      (reviewNew || legacyLabelOnly) && label.trim() ? label.trim() : null,
  });
  return (
    <>
      <SettingsRow
        label="리드 자동 보고"
        hint="이 권한을 가진 독립 리드에서만 켤 수 있습니다. 이미 작업 중이면 중단하지 않고 여유가 생긴 뒤 다시 시도합니다."
      />
      <SettingsSwitch
        label="아침 메일 요약"
        hint="새 메일이 있는 날 지정 시각 이후 한 번 확인합니다."
        value={digest}
        onValueChange={setDigest}
        disabled={busy}
      />
      {digest ? (
        <>
          <SettingsInput
            label="메일 요약 시각 (24시간제)"
            initialValue={time}
            placeholder="09:00"
            onChangeText={setTime}
            disabled={busy}
          />
          <SettingsInput
            label="시간대 (IANA 이름)"
            initialValue={timezone}
            placeholder="Asia/Seoul"
            onChangeText={setTimezone}
            disabled={busy}
          />
        </>
      ) : null}
      <SettingsSwitch
        label="새 메일 프로젝트 관련성 확인"
        hint="라벨 없이 새 메일을 확인하고, 현재 프로젝트의 중요한 변경이나 확인이 필요한 일이 있을 때만 리드가 보고합니다."
        value={reviewNew}
        onValueChange={setReviewNew}
        disabled={busy}
      />
      {legacyLabelOnly && !reviewNew ? (
        <SettingsRow
          label="기존 라벨 전용 확인 유지"
          hint="모든 새 메일을 검토하려면 위 옵션을 켜세요. 기존 라벨 전용 확인을 끄려면 아래 이름을 비우고 저장하세요."
        />
      ) : null}
      {reviewNew || legacyLabelOnly ? (
        <SettingsInput
          label="우선 확인할 Gmail 라벨 (선택)"
          initialValue={label}
          placeholder="Paseo/Urgent"
          onChangeText={setLabel}
          disabled={busy}
          hint="비워도 모든 새 메일을 검토합니다. 지정하면 해당 라벨을 가진 메일을 먼저 보지만, 자동으로 긴급 판정하지 않습니다."
        />
      ) : null}
      <SettingsAction
        label="이 리드의 자동 보고 설정"
        actionLabel="저장"
        onPress={() => {
          if (parsed.success) onSave(parsed.data);
        }}
        disabled={busy || !parsed.success}
      />
    </>
  );
}

export function GmailSettings({ connected }: { connected: boolean }) {
  const getAccess = useRpc(gmailAccessRpc);
  const changeAccess = useRpc(gmailChangeRpc);
  const [access, setAccess] = useState<GmailAccess | null>(null);
  const [agentId, setAgentId] = useState("");
  const [confirmation, setConfirmation] = useState<string>();
  const [editingWake, setEditingWake] = useState<string>();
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
  async function updateAccess(
    id: string,
    allowed: boolean,
    wake?: GmailWakeOptions
  ) {
    if (busy) return;
    if (allowed && !wake && confirmation !== id) {
      setConfirmation(id);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const result = await changeAccess({
        agentId: id,
        allowed,
        ...(wake ? { wake } : {}),
      });
      setAccess({
        state: result.grants.some((grant) => gmailAutoReviewEnabled(grant.wake)) ? "watching" : "inactive",
        grants: result.grants,
      });
      setConfirmation(undefined);
      setEditingWake(undefined);
      refresh();
    } catch (failure) {
      const error = failure instanceof Error ? failure.message : "";
      if (error.includes("GMAIL_URGENT_LABEL_NOT_FOUND"))
        setError(
          "해당 Gmail 라벨이 없습니다. Gmail에 만든 사용자 라벨의 정확한 이름을 입력하세요."
        );
      else if (error.includes("GMAIL_WAKE_REQUIRES_LEAD"))
        setError("자동 보고는 이 호스트의 독립 리드에서만 켤 수 있습니다.");
      else
        setError(
          wake
            ? "자동 보고 설정을 저장하지 못했습니다. Gmail 읽기 연결과 수신 라벨을 확인해 주세요."
            : "권한을 변경하지 못했습니다. 같은 호스트의 보관되지 않은 에이전트 ID와 Gmail 읽기 인증을 확인해 주세요."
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
  else if (access?.state === "inactive")
    status = access.grants.length ? "요청할 때만 메일 확인" : "Gmail을 사용할 리드가 없음";
  else if (access?.state === "watching") status = "새 메일 자동 확인 켜짐";
  else if (access?.state === "check-failed")
    status = "최근 확인 실패 · Google 연결 상태 확인 필요";
  return (
    <SettingsCard>
      <SettingsRow
        label="Gmail 새 메일"
        hint={
          status +
          ". 자동 보고를 켠 경우에만 앱이 동작하는 동안 약 2분마다 수신 여부를 확인합니다."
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
          {(access?.grants ?? []).map((grant) => {
            const { agentId: id, pending, gap, wake } = grant;
            return (
              <SettingsCard key={id}>
                <SettingsRow
                  label={id}
                  hint={
                    `${pending}건 대기${
                      gap ? " · 일부 수신 기록 누락 가능" : ""
                    }` +
                    (wake?.digest
                      ? ` · 매일 ${wake.digest.time} (${wake.digest.timezone})`
                      : "") +
                    (wake?.reviewNew ? " · 프로젝트 관련성 확인" : "") +
                    (wake?.urgentLabel
                      ? ` · ${wake.reviewNew ? "우선" : "지정"} 라벨: ${
                          wake.urgentLabel
                        }`
                      : "")
                  }
                />
                {wake?.uncertain ? (
                  <SettingsRow
                    label="자동 보고 전달 확인 필요"
                    hint="이전에 전달 여부를 확인하지 못해 같은 이벤트를 자동으로 다시 보내지 않습니다. 리드 대화나 받은편지함을 직접 확인하세요."
                  />
                ) : null}
                <SettingsAction
                  label="아침 요약과 긴급 확인"
                  actionLabel={editingWake === id ? "닫기" : "설정"}
                  onPress={() =>
                    setEditingWake(editingWake === id ? undefined : id)
                  }
                  disabled={busy}
                />
                {editingWake === id ? (
                  <GmailWakeForm
                    grant={grant}
                    busy={busy}
                    onSave={(next) => void updateAccess(id, true, next)}
                  />
                ) : null}
                <SettingsAction
                  label="이 에이전트의 Gmail 읽기 권한"
                  actionLabel="권한 제거"
                  onPress={() => updateAccess(id, false)}
                  disabled={busy}
                />
              </SettingsCard>
            );
          })}
        </>
      ) : null}
    </SettingsCard>
  );
}
