import { useCallback, useEffect, useRef, useState } from "react";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import {
  googleBeginRpc,
  googleCancelRpc,
  googleFeaturesSetRpc,
  googleForgetRpc,
  googleStatusRpc,
  type GoogleConnectionStatus,
  type GoogleScope,
} from "../shared/google-rpc.js";
import { GmailSettings } from "./gmail-settings.js";
import {
  defaultGoogleConsentScopes,
  getGoogleFeatureState,
  updateGoogleFeaturePreference,
  type GoogleFeature,
} from "./google-scope-selection.js";

const scopeLabels: Record<GoogleScope, string> = {
  "https://www.googleapis.com/auth/documents.readonly": "Google Docs 읽기",
  "https://www.googleapis.com/auth/documents": "Google Docs 읽기·수정",
  "https://www.googleapis.com/auth/spreadsheets.readonly": "Google Sheets 읽기",
  "https://www.googleapis.com/auth/spreadsheets": "Google Sheets 읽기·수정",
  "https://www.googleapis.com/auth/gmail.readonly": "Gmail 읽기",
};

const featureRows: ReadonlyArray<{ id: GoogleFeature; label: string; hint: string }> = [
  { id: "gmail", label: "Gmail 읽기", hint: "메일 발송·삭제는 허용하지 않습니다." },
  { id: "docsRead", label: "Google Docs 읽기", hint: "끄면 Docs 수정도 함께 꺼집니다." },
  { id: "docsWrite", label: "Google Docs 수정", hint: "수정만 꺼도 문서는 읽을 수 있습니다." },
  { id: "sheetsRead", label: "Google Sheets 읽기", hint: "끄면 Sheets 수정도 함께 꺼집니다." },
  {
    id: "sheetsWrite",
    label: "Google Sheets 수정",
    hint: "수정만 꺼도 스프레드시트는 읽을 수 있습니다.",
  },
];

const statusLabels: Record<GoogleConnectionStatus["status"], string> = {
  "setup-required": "Google 연결 준비 필요",
  "not-connected": "Google 동의 필요",
  authorizing: "Google 승인 대기 중",
  exchanging: "실제 승인 범위 확인 중",
  "credentials-stored": "Google 동의 저장됨",
};

export function GoogleSettings() {
  const getStatus = useRpc(googleStatusRpc);
  const begin = useRpc(googleBeginRpc);
  const setFeatures = useRpc(googleFeaturesSetRpc);
  const cancel = useRpc(googleCancelRpc);
  const forget = useRpc(googleForgetRpc);
  const [status, setStatus] = useState<GoogleConnectionStatus | null>(null);
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [confirmForget, setConfirmForget] = useState(false);
  const updating = useRef(false);
  const mounted = useRef(false);
  const statusRequest = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++statusRequest.current;
    try {
      const result = await getStatus({});
      if (mounted.current && request === statusRequest.current) {
        setStatus(result);
        setError(undefined);
      }
    } catch {
      if (mounted.current && request === statusRequest.current)
        setError("Google 상태를 확인하지 못했습니다. 다시 확인해 주세요.");
    }
  }, [getStatus]);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
      statusRequest.current += 1;
    };
  }, [refresh]);
  const pending = status?.status === "authorizing" || status?.status === "exchanging";
  useEffect(() => {
    if (!pending) return;
    const interval = setInterval(() => void refresh(), 2000);
    return () => clearInterval(interval);
  }, [pending, refresh]);

  const granted = status?.status === "credentials-stored" ? status.scopes : [];
  const prefs = status?.enabledScopes;
  const features = getGoogleFeatureState(granted, prefs ?? []);
  const missing = defaultGoogleConsentScopes.filter((scope) => !granted.includes(scope));

  const start = useCallback(async () => {
    if (updating.current || pending || !status || status.status === "setup-required") return;
    updating.current = true;
    setBusy(true);
    setNotice(undefined);
    try {
      const result = await begin({ scopes: [...defaultGoogleConsentScopes] });
      const url = new URL(result.authorizationUrl);
      if (
        url.protocol !== "https:" ||
        url.host !== "accounts.google.com" ||
        url.pathname !== "/o/oauth2/v2/auth" ||
        url.username ||
        url.password ||
        url.hash
      )
        throw new Error("Invalid authorization URL");
      await openExternalUrl(url.toString());
    } catch {
      if (mounted.current)
        setNotice("Google 승인 화면을 열지 못했습니다. 상태를 확인한 뒤 다시 시도하세요.");
    } finally {
      await refresh();
      updating.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [begin, pending, refresh, status]);

  const toggle = async (feature: GoogleFeature, checked: boolean) => {
    if (updating.current || pending || !prefs || !features[feature].authorized || error) return;
    updating.current = true;
    statusRequest.current += 1;
    setBusy(true);
    setNotice(undefined);
    try {
      const result = await setFeatures({
        scopes: updateGoogleFeaturePreference(prefs, feature, checked),
      });
      if (mounted.current) setStatus(result);
    } catch {
      await refresh();
      if (mounted.current)
        setNotice("사용 스위치 변경을 확인하지 못했습니다. 표시된 상태를 확인해 주세요.");
    } finally {
      updating.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const cancelAuthorization = useCallback(async () => {
    if (updating.current) return;
    updating.current = true;
    setBusy(true);
    try {
      const result = await cancel({});
      if (mounted.current)
        setNotice(
          result.cancelled
            ? "승인 요청을 취소했습니다."
            : "이미 승인 처리를 시작했거나 완료했을 수 있습니다.",
        );
    } catch {
      if (mounted.current) setNotice("승인 요청을 취소하지 못했습니다. 상태를 다시 확인하세요.");
    } finally {
      await refresh();
      updating.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [cancel, refresh]);

  const forgetCredentials = useCallback(async () => {
    if (updating.current) return;
    if (!confirmForget) {
      setConfirmForget(true);
      return;
    }
    updating.current = true;
    setBusy(true);
    try {
      const result = await forget({});
      if (mounted.current) {
        setNotice(
          result.forgotten
            ? "이 기기의 Google 연결을 해제했습니다."
            : "연결 해제를 확인하지 못했습니다.",
        );
        setConfirmForget(false);
      }
    } catch {
      if (mounted.current) setNotice("이 기기의 연결을 해제하지 못했습니다. 다시 확인하세요.");
    } finally {
      await refresh();
      updating.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [confirmForget, forget, refresh]);

  return (
    <SettingsSection title="Google 계정">
      <SettingsCard>
        <SettingsRow
          label={
            error
              ? "Google 상태 확인 실패"
              : status
                ? statusLabels[status.status]
                : "Google 상태 확인 중…"
          }
          error={error}
          hint={
            status?.status === "setup-required"
              ? status.reason === "secure-store-unavailable"
                ? "이 기기에서 안전한 인증 저장소를 사용할 수 없습니다."
                : "이 호스트에는 Paseo Google 로그인이 준비되지 않았습니다."
              : "Google 승인과 Paseo 내부 사용은 별도입니다."
          }
        />
        {status?.status === "credentials-stored" ? (
          <SettingsRow
            label="Google이 승인한 권한"
            hint={granted.length ? granted.map((scope) => scopeLabels[scope]).join(" · ") : "없음"}
          />
        ) : null}
        {pending ? (
          <SettingsAction
            label="진행 중인 Google 승인"
            actionLabel="취소"
            onPress={cancelAuthorization}
            disabled={busy}
          />
        ) : null}
        {!pending && missing.length && status && status.status !== "setup-required" ? (
          <SettingsAction
            label={
              status.status === "credentials-stored"
                ? `Google 승인 필요: ${missing.map((scope) => scopeLabels[scope]).join(" · ")}`
                : "Gmail 읽기와 Docs·Sheets 읽기·수정을 한 번에 요청"
            }
            actionLabel={
              status.status === "credentials-stored" ? "Google에서 권한 승인" : "Google 연결"
            }
            onPress={start}
            disabled={busy || Boolean(error)}
          />
        ) : null}
        {status?.lastError ? (
          <SettingsRow
            label="최근 Google 승인 실패"
            error="이번 승인에 실패했습니다. 기존 승인이 있으면 위에 별도로 표시됩니다."
          />
        ) : null}
        <SettingsAction
          label="상태 다시 확인"
          actionLabel="새로고침"
          onPress={refresh}
          disabled={busy}
        />
      </SettingsCard>
      <SettingsCard>
        <SettingsRow
          label="Paseo에서 사용"
          hint="Google에서 이미 승인한 기능만 켜고 끌 수 있습니다. 스위치는 저장 즉시 적용되며 Google 동의창은 열리지 않습니다. 이미 열린 리드에 도구가 표시되지 않으면 해당 리드를 다시 연결하세요."
        />
        {status?.status === "credentials-stored" && !prefs ? (
          <SettingsRow
            label="이 호스트의 Paseo 업데이트 필요"
            hint="현재 버전에서는 별도의 사용 스위치를 지원하지 않습니다."
          />
        ) : null}
        {featureRows.map(({ id, label, hint }) => {
          const feature = features[id];
          return (
            <SettingsSwitch
              key={id}
              label={label}
              hint={feature.authorized ? hint : "Google 승인 전에는 사용할 수 없습니다."}
              value={feature.enabled}
              onValueChange={(value) => void toggle(id, value)}
              disabled={busy || pending || Boolean(error) || !prefs || !feature.authorized}
            />
          );
        })}
        {notice ? <SettingsRow label="안내" hint={notice} /> : null}
      </SettingsCard>
      {features.gmail.enabled ? <GmailSettings connected /> : null}
      {status?.status === "credentials-stored" ? (
        <SettingsCard>
          <SettingsAction
            label={confirmForget ? "이 기기의 Google 연결을 해제할까요?" : "이 기기의 Google 연결"}
            hint="이 기기의 인증을 제거합니다. Google 계정에 부여한 접근 권한은 Google 계정 설정에서 별도로 철회할 수 있습니다."
            actionLabel={confirmForget ? "해제 확인" : "연결 해제"}
            onPress={forgetCredentials}
            disabled={busy}
          />
          {confirmForget ? (
            <SettingsAction
              label="연결 해제 취소"
              actionLabel="취소"
              onPress={() => setConfirmForget(false)}
              disabled={busy}
            />
          ) : null}
        </SettingsCard>
      ) : null}
    </SettingsSection>
  );
}
