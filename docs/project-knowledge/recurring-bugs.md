# 반복 버그

## 설치 후 앱 창이 보이지 않는다

서명/설치 실패, 새 데몬이 올라오지 않은 경우, 교체가 끝났지만 앱 창을 아직 띄우지 않은 경우를 나눠 확인한다. 빌드 ID와 데몬 응답만으로 창이 떴다고 판단하지 않는다. 특히 앱이 완료하는 기록을 앱 실행보다 먼저 기다리면 창이 늦어질 수 있다.

근거: [설치 유지보수 인계 검증](../../packages/desktop/src/local-update/installed-handoff-split.test.ts). 완료 기록 지연과 데몬 장애는 같은 문제로 취급하지 않는다.

## Cursor에서 승인 카드가 다시 뜬다

호출 이름과 카드에 찍힌 사유부터 확인한다. 인증된 Paseo 도구와 Cursor 자체 셸/검색은 같은 승인이 아니다. 예를 들어 `Not in allowlist: date`가 있다면 전체 파일 목록 읽기가 막혔다고 추측하지 말고 복합 명령 중 `date`가 검토를 일으켰는지 확인한다.

근거: [Cursor 검토 정책](../../packages/server/src/server/agent/providers/cursor-approval-review.ts), [작업 폴더 명령 검토](../../packages/server/src/server/agent/providers/workspace-command-review.ts).
