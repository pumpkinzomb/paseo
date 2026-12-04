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
  gmailDiagnosticRpc,
  gmailWakeOptions,
  type GmailAccess,
  type GmailDiagnostic,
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
  const [recommend, setRecommend] = useState(Boolean(grant.wake?.recommendations));
  const [topics, setTopics] = useState(grant.wake?.recommendations?.topics.join(", ") ?? "");
  const [muted, setMuted] = useState(grant.wake?.recommendations?.muted.join(", ") ?? "");
  const phrases = (value: string) => value.split(",").map((item) => item.trim()).filter(Boolean);
  const parsed = gmailWakeOptions.safeParse({
    ...(recommend && (digest || reviewNew || legacyLabelOnly)
      ? { recommendations: { topics: phrases(topics), muted: phrases(muted) } }
      : {}),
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
      {digest || reviewNew || legacyLabelOnly ? (
        <SettingsSwitch
          label="맞춤 추천"
          hint="이 리드의 관심 주제와 제외 키워드로 새 메일을 거릅니다. 관심 주제를 비우면 신청·회신·마감 같은 신호만 먼저 확인합니다."
          value={recommend}
          onValueChange={setRecommend}
          disabled={busy}
        />
      ) : null}
      {recommend && (digest || reviewNew || legacyLabelOnly) ? (
        <>
          <SettingsInput
            label="관심 주제 (선택)"
            hint="쉼표로 구분해 최대 3개, 항목당 2~40자"
            initialValue={topics}
            placeholder="예: 투자 상담, 지원사업"
            onChangeText={setTopics}
            disabled={busy}
          />
          <SettingsInput
            label="제외 키워드 (선택)"
            hint="쉼표로 구분해 최대 3개, 항목당 2~40자"
            initialValue={muted}
            placeholder="예: 뉴스레터, 광고"
            onChangeText={setMuted}
            disabled={busy}
          />
        </>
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

const diagnosticLabels: Record<GmailDiagnostic["stage"], string> = {
  "setup-required": "Google 연결 설정이 필요해요.",
  "accounts-busy": "Google 계정 승인이 진행 중이에요.",
  "not-connected": "Google 계정이 연결되지 않았어요.",
  "google-scope-missing": "Google에서 Gmail 읽기를 승인하지 않았어요.",
  "feature-disabled": "이 호스트의 Gmail 사용 스위치가 꺼져 있어요.",
  "agent-inactive":
    "이 호스트에서 해당 에이전트를 찾을 수 없어요. 보관 여부와 ID를 확인하세요.",
  "agent-not-granted": "이 에이전트에 Gmail 읽기를 허용하지 않았어요.",
  "agent-not-open":
    "에이전트 세션이 열려 있지 않아요. Paseo에서 열고 다시 확인하세요.",
  "tool-blocked": "현재 에이전트의 도구 정책에서 Gmail 도구가 차단됐어요.",
  "reload-needed":
    "읽기 권한은 있지만 현재 세션에는 Gmail 도구가 없어요. 작업이 끝나면 에이전트 명령 메뉴의 ‘에이전트 다시 로드’를 누른 뒤 확인하세요.",
  ready: "현재 세션에 연결 경로가 준비됐어요.",
  unavailable: "연결 상태를 확인할 수 없어요. 잠시 후 다시 확인하세요.",
};
const routeLabels: Record<GmailDiagnostic["route"], string> = {
  none: "",
  "paseo-tool": "Paseo 도구",
  "google-mcp": "Google MCP",
  both: "Paseo 도구 및 Google MCP",
};
const verificationLabels: Record<GmailDiagnostic["verification"], string> = {
  "not-run": "",
  passed: "메일을 읽지 않고 Gmail API 응답을 확인했어요.",
  "reconnect-needed": "Google 계정을 다시 연결해야 할 수 있어요.",
  "api-unavailable": "Gmail API 또는 Google 읽기 권한을 확인하세요.",
  failed: "Gmail API 응답을 확인하지 못했어요.",
};

export function GmailSettings({ connected }: { connected: boolean }) {
  const getAccess = useRpc(gmailAccessRpc);
  const changeAccess = useRpc(gmailChangeRpc);
  const diagnoseGmail = useRpc(gmailDiagnosticRpc);
  const [access, setAccess] = useState<GmailAccess | null>(null);
  const [agentId, setAgentId] = useState("");
  const [confirmation, setConfirmation] = useState<string>();
  const [diagnostic, setDiagnostic] = useState<{
    agentId: string;
    result: GmailDiagnostic;
  }>();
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
        state: result.grants.some((grant) => gmailAutoReviewEnabled(grant.wake))
          ? "watching"
          : "inactive",
        grants: result.grants,
      });
      setConfirmation(undefined);
      setDiagnostic(undefined);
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
  async function checkConnection(id: string, verify = false) {
    if (busy) return;
    setBusy(true);
    setDiagnostic(undefined);
    try {
      setDiagnostic({
        agentId: id,
        result: await diagnoseGmail({ agentId: id, verify }),
      });
    } catch {
      setDiagnostic({
        agentId: id,
        result: {
          stage: "unavailable",
          route: "none",
          verification: "not-run",
        },
      });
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
    status = access.grants.length
      ? "요청할 때만 메일 확인"
      : "Gmail을 사용할 리드가 없음";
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
      <>
        <SettingsInput
          label="확인하거나 허용할 에이전트 ID"
          initialValue=""
          onChangeText={(value) => {
            setAgentId(value);
            setConfirmation(undefined);
            setDiagnostic(undefined);
          }}
          disabled={busy}
          hint="에이전트 화면에서 ID를 복사해 입력하세요. 직접 요청하면 현재 받은편지함을 조회하고, 새 메일 감지는 허용한 시점부터 시작합니다."
        />
        <SettingsAction
          label="이 에이전트의 Gmail 연결 상태"
          actionLabel="진단"
          onPress={() => void checkConnection(target)}
          disabled={busy || !validId}
          hint="리드에 메시지를 보내거나 받은편지함을 읽지 않습니다."
        />
        {diagnostic ? (
          <>
            <SettingsRow
              label={diagnosticLabels[diagnostic.result.stage]}
              hint={[
                routeLabels[diagnostic.result.route],
                verificationLabels[diagnostic.result.verification],
                diagnostic.agentId,
              ]
                .filter(Boolean)
                .join(" · ")}
            />
            {diagnostic.result.stage === "ready" &&
            diagnostic.result.verification === "not-run" ? (
              <SettingsAction
                label="메일 없이 Gmail API 연결 확인"
                actionLabel="검증"
                onPress={() => void checkConnection(diagnostic.agentId, true)}
                disabled={busy}
              />
            ) : null}
          </>
        ) : null}
        {connected ? (
          <SettingsAction
            label="이 에이전트에서 Gmail 읽기와 수신 확인"
            hint={
              confirmation === target
                ? "이 에이전트가 현재 받은편지함을 읽을 수 있게 합니다. 자동 확인은 따로 켜야 하며, 일부 에이전트는 다시 열어야 도구가 표시됩니다."
                : undefined
            }
            actionLabel={
              confirmation === target ? "권한 부여 확인" : "대상 확인"
            }
            onPress={() => updateAccess(target, true)}
            disabled={busy || !validId}
          />
        ) : null}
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
                label="이 에이전트의 Gmail 상태"
                actionLabel="진단"
                onPress={() => void checkConnection(id)}
                disabled={busy}
              />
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
    </SettingsCard>
  );
}
