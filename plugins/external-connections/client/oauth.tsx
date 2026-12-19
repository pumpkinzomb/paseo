import { useCallback, useEffect, useState } from "react";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsRow } from "@getpaseo/plugin/client/ui";
import type { Connection } from "../shared/preferences.js";
import { oauthRpc } from "../shared/oauth-rpc.js";
const labels = {
  connected: "로그인됨 · 새 에이전트 실행부터 적용",
  pending: "브라우저에서 승인을 완료해 주세요",
  disconnected: "로그인 필요",
  expired: "인증이 만료됐어요. 다시 로그인해 주세요.",
  failed: "연결하지 못했어요. 서버 주소, 인증 기관과 보안 저장소를 확인해 주세요.",
  checking: "인증 상태 확인 중",
};
export function OAuthActions({ connection }: { connection: Connection }) {
  const rpc = useRpc(oauthRpc);
  const [status, setStatus] = useState<keyof typeof labels>("checking");
  const [busy, setBusy] = useState(false);
  const { id, url, issuer } = connection;
  const request = useCallback(
    async (action: "status" | "begin" | "forget") => {
      try {
        const result = await rpc({ id, url, action });
        if (action === "begin" && result.authorizationUrl) {
          const target = new URL(result.authorizationUrl);
          if (
            target.origin !== new URL(issuer || url).origin ||
            target.username ||
            target.password ||
            target.hash
          )
            throw Error("Unexpected issuer");
          await openExternalUrl(target.href);
        }
        setStatus(result.status);
      } catch {
        setStatus("failed");
      }
    },
    [id, url, issuer, rpc],
  );
  useEffect(() => {
    void request("status");
  }, [request]);
  useEffect(() => {
    if (status !== "pending") return;
    const timer = setInterval(() => void request("status"), 2000);
    return () => clearInterval(timer);
  }, [request, status]);
  const login = useCallback(async () => {
    setBusy(true);
    try {
      await request("begin");
    } finally {
      setBusy(false);
    }
  }, [request]);
  const forget = useCallback(async () => {
    setBusy(true);
    try {
      await request("forget");
    } finally {
      setBusy(false);
    }
  }, [request]);
  return (
    <>
      <SettingsRow label="OAuth" hint={labels[status]} />
      {status !== "pending" && status !== "connected" && (
        <SettingsAction
          label="계정 연결"
          actionLabel="브라우저에서 로그인"
          onPress={login}
          disabled={busy || status === "checking"}
        />
      )}
      {status !== "disconnected" && status !== "checking" && (
        <SettingsAction
          label="이 기기에서 인증 삭제"
          hint="연결 중인 에이전트도 접근할 수 없게 됩니다. 서비스의 계정 권한은 별도로 취소해 주세요."
          actionLabel="연결 해제"
          onPress={forget}
          disabled={busy}
        />
      )}
    </>
  );
}
