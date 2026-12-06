# Neko Agent × Paseo 0.19.1 병합·검수표

- 최초 충돌 284개. 이 장부 작성 시점 미해결 161개를 아래에 모두 기록. 이미 해결한 123개는 아래 통합 검수 범위에 포함되며 이 표의 개별 파일 대상은 아님.
- 공식 쪽: `f4f27b861`, Neko 쪽: `46f77f2c7`. Git 단계 1=공통 기준, 2=공식, 3=Neko. 없는 단계는 `—`.
- 양쪽 변경은 기능 단위로 비교. 한쪽 삭제는 기능이 공식 구조로 이동했는지 확인하고 판단. 양쪽 채택이나 기존 기능 보존은 파일을 통째로 선택한다는 뜻이 아님. 각 파일의 최종 선택은 실제 해결 후 기록.
- 병합 중에는 충돌 마커, 필요한 파일/등록 누락 및 diff만 확인. 모든 충돌 해결 후 전체 빌드와 회귀·실앱 검수를 한 번에 실행. 검수 전 운영 맥 업데이트/파일 정리 없음.

## 세션·대화·타임라인·모델 (37)

- 병합 기준: 공식 세션·플러그인·타임라인과 단일 저장 경로를 사용. Neko의 모델 변경/세션 넘기기·재시작 후 이력·첨부 메타데이터·본문/동작 분리·중복 방지를 보존. 세션 저장과 provider 런타임 수명을 분리.
- 일괄 검수: 기존 대화 재열기, 이어 보내기/두 번 보내지 않기, Claude 종료 후 과거 대화 읽기, Lead 모델 변경, 활동 접기에도 응답 본문 표시.

| 파일 | 영향 | 기준 / 공식 / Neko | 결정 |
|---|---|---|---|
| `docs/agent-lifecycle.md` | 에이전트 수명과 세션 연속성 | 5b81f4b5640a / e50d94c26885 / ff643a04cfaf | 해결: 공식 수명 주기 문서와 기존 Neko 시나리오를 검수 기준으로 보존 |
| `packages/app/src/agent-stream/latest-assistant-answer-actions.test.tsx` | 대화 행·답변 편집/재생성·동작 접기의 검증 | c33424a4bcac / — / 98c7d64de7d9 | 미해결 |
| `packages/app/src/agent-stream/latest-assistant-answer-actions.tsx` | 대화 행·답변 편집/재생성·동작 접기의 검증 | d494c85a2356 / — / ee46349220a2 | 미해결 |
| `packages/app/src/agent-stream/latest-assistant-edit-button.tsx` | 대화 행·답변 편집/재생성·동작 접기의 검증 | 16990397f2a2 / — / a28f24242744 | 미해결 |
| `packages/app/src/agent-stream/latest-assistant-reroll-button.test.tsx` | 대화 행·답변 편집/재생성·동작 접기의 검증 | fc27193054c3 / — / df68d908a155 | 미해결 |
| `packages/app/src/agent-stream/latest-assistant-reroll-button.tsx` | 대화 행·답변 편집/재생성·동작 접기의 검증 | ab18299e9d86 / — / 595601d2a9e2 | 미해결 |
| `packages/app/src/agent-stream/strategy-web.tsx` | 대화 행·답변 편집/재생성·동작 접기 | c47e0720f478 / e87f953b6cbd / 4cfdbdb022ce | 공식 레이아웃·이력 스크롤 보존. 방향 있는 사용자 입력만 따라가기 상태 전환에 사용. 통합 검수 대기. |
| `packages/app/src/agent-stream/stream-row.browser.test.tsx` | 대화 행·답변 편집/재생성·동작 접기의 검증 | bcde11f891aa / 7608704d2d92 / 5974273edd17 | 공식 행 렌더링 테스트 및 Neko 아바타·반응·행 접기·원격 승인 실화면 테스트 케이스 보존. 통합 검수 대기. |
| `packages/app/src/agent-stream/turn-footer.tsx` | 대화 행·답변 편집/재생성·동작 접기 | 7ed765df7447 / 4d9d87e97f6e / de779c00a8ed | 공식 턴 메트릭과 Neko 첫 응답 대기 표시 유지. 통합 검수 대기. |
| `packages/app/src/agent-stream/view.tsx` | 에이전트 수명과 세션 연속성 | 05251e9c0aa0 / f21a9ab6835f / b90755780d5c | 공식 스트림·외곽선·검색에 Neko 숨김 판정과 원격 승인 표시 연결. 최신 답변 동작은 별도 묶음. 통합 검수 대기. |
| `packages/app/src/components/model-browser-view.test.ts` | 브라우저 탭·저장 상태·자동화의 검증 | 028eed804487 / 6675aa6ca4b6 / 61a3924c4550 | 기존 키보드 순서 검증과 실제 등록 프로필 분류 사례 보존. 통합 검수 대기. |
| `packages/app/src/components/model-browser-view.ts` | 브라우저 탭·저장 상태·자동화 | f5c92afa3175 / ab9df5fe1e9a / e8f7d0ca141d | 공식 화면·키보드 순서 투영과 Neko의 등록 실행 프로필 분류 결합. 통합 검수 대기. |
| `packages/app/src/components/model-browser.tsx` | 브라우저 탭·저장 상태·자동화 | 82edd1458d04 / cb71bad4ea8a / b1d358bcf02f | 공식 키보드·공통 스크롤 유지, 등록 실행 프로필 표시 분리. 통합 검수 대기. |
| `packages/app/src/composer/agent-controls/mode-control.tsx` | 에이전트 수명과 세션 연속성 | ce6b6d000a05 / 6c012e08d929 / c251793f385c | 공식 라이브 변경 큐 및 provider 확인 유지. 원격 세션 변경이 로컬 기본값에 저장되지 않도록 분리. 통합 검수 대기. |
| `packages/app/src/default-assistant/composer-model-switch.browser.test.tsx` | 기본 어시스턴트·프로필·페르소나의 검증 | a78a05eb189b / — / ef5afc3a1a46 | 미해결 |
| `packages/app/src/default-assistant/composer-model-switch.tsx` | 기본 어시스턴트·프로필·페르소나 | 7565a5e2a9f7 / — / 0a540b4ac46a | 미해결 |
| `packages/app/src/provider-selection/provider-selection.ts` | provider 실제 런타임·모델 변경 | 592824341a7b / 1d2047566fa8 / 2e24f8f59149 | 공식 현재 선택·상태·표시 모델 보존 및 기존 provider source 유지. 통합 검수 대기. |
| `packages/server/src/server/agent/agent-loading.test.ts` | 에이전트 수명과 세션 연속성의 검증 | af04a56d5cb8 / 36885c3b7ca0 / 1d858b98a5d1 | 해결: 비동기 타임라인 준비와 provider running 신호를 순서대로 검증 |
| `packages/server/src/server/agent/agent-manager.test.ts` | 에이전트 수명과 세션 연속성의 검증 | 16cc3bf4a0b8 / 7727b24d7804 / f947a86d17d4 | 미해결 |
| `packages/server/src/server/agent/agent-timeline-store.ts` | 공식 타임라인과 Neko 이벤트 | b07531ae6260 / — / 7a885e2ac2b9 | 해결: 호출 없는 구 인메모리 저장소 삭제, AgentManager 공식 AgentTimeline 유지 |
| `packages/server/src/server/agent/provider-registry.ts` | provider 실제 런타임·모델 변경 | 1497fded3768 / f7574a0a251b / 19737c0247b4 | 미해결 |
| `packages/server/src/server/agent/providers/claude/agent.spawn.test.ts` | provider 실제 런타임·모델 변경의 검증 | 0ccc74b05544 / b8048b4566f5 / b451eb54f10e | 통합: 공식 단일 프로세스·인자 회귀와 네코 분리된 Claude 세션 재개 검수 유지 |
| `packages/server/src/server/agent/providers/claude/agent.ts` | provider 실제 런타임·모델 변경 | 25b2d4d0fbf4 / 663fb1f99492 / 0f71036da902 | 통합: 공식 단일 실행·플러그인 지침·턴 지표와 네코 계정 범위·분리 작업 재개·압축 상태·응답 없는 종료 검출 보존 |
| `packages/server/src/server/agent/providers/codex-app-server-agent.test.ts` | provider 실제 런타임·모델 변경의 검증 | e26c51a98ca2 / 6565295ff5c1 / 5f6b69a7da7d | 통합: 공식 버전별 실행·재연결과 네코 계정 분리·동일 세션 재개·429 표시 케이스 보존 |
| `packages/server/src/server/agent/providers/codex-app-server-agent.ts` | provider 실제 런타임·모델 변경 | 6ce20bb68089 / a96ebaa5ead3 / bbc1cc5552bd | 통합: 공식 실행 래퍼·턴 흐름·이미지 경로와 네코 분리 세션·계정·보이스·아바타·턴 권한 경로 병합. 실행 검수 대기 |
| `packages/server/src/server/agent/providers/codex/lead-runtime.test.ts` | provider 실제 런타임·모델 변경의 검증 | c6a66a3c6a5e / — / cca080d7d2a1 | 해결: 등록 계정과 기존 세션의 런타임 분리 회귀 검수 유지 |
| `packages/server/src/server/agent/providers/codex/lead-runtime.ts` | provider 실제 런타임·모델 변경 | 19d18faef630 / — / 216e3d0cefa8 | 해결: Codex Lead의 기존 세션, 작업 위치, 등록 계정 분리 모듈 유지; provider 연결은 후속 |
| `packages/server/src/server/agent/providers/codex/test-utils/fake-app-server.ts` | provider 실제 런타임·모델 변경의 검증 | da49850647e4 / 69448af846d6 / 0f4a0a2e7625 | 해결: 공식 버전 응답과 Neko 계정 상태 조회 fixture 동시 유지 |
| `packages/server/src/server/agent/providers/cursor-acp-agent.ts` | provider 실제 런타임·모델 변경 | d30e368abed2 / 4c5cd8a9c341 / 1203bf2d1908 | 통합: 공식 Cursor 명령·모델 처리를 유지하며 네코 등록 경로 검증·계정별 사용량 연결 보존 |
| `packages/server/src/server/agent/providers/opencode-v2.local.e2e.test.ts` | provider 실제 런타임·모델 변경의 검증 | 625ea99a394b / 6cdbf54cef22 / dc7886112599 | 해결: 파일을 유지하는 대화 rewind와 수동·관리 압축 실제 경로 검수 보존 |
| `packages/server/src/server/agent/providers/opencode/v2/agent.test.ts` | provider 실제 런타임·모델 변경의 검증 | 58e9ffaefb3f / f005f662e023 / d6716f817c9c | 해결: 공식 플러그인 지침 복원 사례와 관리 압축 결과 검수 유지 |
| `packages/server/src/server/agent/providers/opencode/v2/session.ts` | provider 실제 런타임·모델 변경 | d59e8043030b / cf7974c0eba9 / 65acaf2e5fa9 | 해결: 공식 증분 기록·세션 지표에 Neko 관리 압축의 표시 제외 및 재연결 통합 |
| `packages/server/src/server/agent/providers/opencode/v2/turns.ts` | provider 실제 런타임·모델 변경 | 2b2c21d0c587 / c52851d87f23 / 87a0923a7da8 | 해결: 공식 종료 복구 유지; 관리 압축 실행을 채팅 턴으로 채택하지 않음 |
| `packages/server/src/server/session.test.ts` | 에이전트 수명과 세션 연속성의 검증 | 4d346a285f90 / 6f6e3cbd4b0e / 97c7bde6ba52 | 미해결 |
| `packages/server/src/server/test-utils/agent-messages.ts` | 에이전트 수명과 세션 연속성의 검증 | b69da1f1c826 / c0e79173e25b / 6c2423b7884b | 해결: 공식 테스트 큐와 Neko 실제 provider 시작·발송 콜백을 함께 사용 |
| `plugins/claude-usage-source/server/usage.test.ts` | 해당 모듈의 인터페이스·연결부의 검증 | 323369f1c43b / 7edbc84f8d6e / ff1eaba522be | 해결: upstream 요금제 테스트와 401 후 같은 계정만 재시도하는 회귀 사례 유지 |
| `plugins/claude-usage-source/server/usage.ts` | 해당 모듈의 인터페이스·연결부 | 6959221edfa1 / 32e0cab9baa5 / 4be7910b746d | 해결: upstream 한도·계정·429 처리에 기존 로그인 위치의 1회 재확인 통합 |

## 브라우저·원격 호스트·우측 패널 (42)

- 병합 기준: 공식 브라우저 브리지와 Neko의 탭·프로필·Mini 원격 소유권을 연결. 파일/URL 검색과 네 가지 시작 탭을 유지. 내부 브라우저로 열고 로컬 기본 브라우저에 넘기지 않음.
- 일괄 검수: MacBook에서 Mini 브라우저 열기·재연결, 호스트/프로필 격리, Terminal/Browser/Files/Avatar 네 탭과 URL/파일 검색.

| 파일 | 영향 | 기준 / 공식 / Neko | 결정 |
|---|---|---|---|
| `packages/app/e2e/browser/onboarding.spec.ts` | 브라우저 탭·저장 상태·자동화의 검증 | cf9ab064429a / acaafe897728 / 84ebc9fffe36 | 현재 브랜드와 공식 제공자 안내 단계에 검증 문구 일치. 통합 검수 대기. |
| `packages/app/src/app/h/[serverId]/index.tsx` | 해당 모듈의 인터페이스·연결부 | bb51258aede0 / df9fb946d3f2 / 198156f71e54 | 해결: 공식 작업공간 복원 + 미선택·누락 시 현재 호스트 프로젝트 열기 및 회귀 테스트 |
| `packages/app/src/components/sidebar/sidebar-lead-identity.browser.test.tsx` | 기본 어시스턴트·프로필·페르소나의 검증 | a7026bd1d25a / — / 8a195067d0f1 | Neko 호스트별 정체성·개인 기억 설정 및 검증 보존. 폼 모델 복원. 사이드바 연결과 실앱 검수 대기. |
| `packages/app/src/desktop/browser/automation/handler.test.ts` | 브라우저 탭·저장 상태·자동화의 검증 | 7d25bc5a8ae4 / 0d919895b0db / 9888640bc19e | 해결: 공식 공유 탭/등록 실패 검증과 Neko 원격 개별 프로필·공개 네트워크/호스트 경로 구분 테스트 병합, 실행 대기 |
| `packages/app/src/desktop/browser/automation/handler.ts` | 브라우저 탭·저장 상태·자동화 | 4f4fddeedaa8 / 0639728448d2 / 30e8cc58fe86 | 해결: 공식 호스트 수명과 공유 탭·실패 정리 기반에 Neko 에이전트 프로필·채팅 미리보기 연결, 테스트 및 프록시 경계 검수 대기 |
| `packages/app/src/desktop/browser/pane/index.electron.tsx` | 브라우저 탭·저장 상태·자동화 | 370af7c5f1a7 / 1799f184530d / 6e99f44717db | 해결: 기본 브라우저의 호스트·프로필 제어와 기존 에이전트 게스트의 안전한 표시를 통합, 검수 대기 |
| `packages/app/src/desktop/browser/proxy/internal/bridge.ts` | 원격 브라우저 브리지/호스트 경계 | — / fb883fd0022d / ba238beb822b | 해결: 공식 호스트 전송·양단 재연결, Neko의 원격 localhost 로컬 폴백 방지, 검수 대기 |
| `packages/app/src/desktop/browser/proxy/internal/classify.test.ts` | 원격 브라우저 브리지/호스트 경계의 검증 | — / 48c6b7d23cb0 / 2c3c9a25f4ba | 해결: 공식 호스트 전송·양단 재연결, Neko의 원격 localhost 로컬 폴백 방지, 검수 대기 |
| `packages/app/src/desktop/browser/proxy/internal/classify.ts` | 원격 브라우저 브리지/호스트 경계 | — / 6a07238ae096 / e5c5d04e7634 | 해결: 공식 호스트 전송·양단 재연결, Neko의 원격 localhost 로컬 폴백 방지, 검수 대기 |
| `packages/app/src/desktop/browser/proxy/internal/use-host-browser-proxy.test.ts` | 원격 브라우저 브리지/호스트 경계의 검증 | — / 5f34be4b32fc / 75e97080a13f | 해결: 프로필별 호스트 연결 유지, 연결 장애 중 기존 게스트 보존, 검수 대기 |
| `packages/app/src/desktop/browser/proxy/internal/use-host-browser-proxy.ts` | 원격 브라우저 브리지/호스트 경계 | — / b06ec01bcf68 / 41793e5f7736 | 해결: 프로필별 호스트 연결 유지, 연결 장애 중 기존 게스트 보존, 검수 대기 |
| `packages/app/src/desktop/browser/resident-webviews.browser.test.ts` | 브라우저 탭·저장 상태·자동화의 검증 | 0db0ca96eedf / 0029af41f47c / 07d0abfc32f1 | 해결: 화면 밖에 고정된 동일 게스트, 기존 프로필과 에이전트 프로필 등록 병합, 검수 대기 |
| `packages/app/src/desktop/browser/resident-webviews.ts` | 브라우저 탭·저장 상태·자동화 | f9ad49349f9d / a229de551672 / d52870379a66 | 해결: 화면 밖에 고정된 동일 게스트, 기존 프로필과 에이전트 프로필 등록 병합, 검수 대기 |
| `packages/app/src/desktop/browser/settings/browser-data-section.tsx` | 브라우저 탭·저장 상태·자동화 | 6424750d86cb / 7421ebaad601 / c68774606d20 | 공식 프로필별 탭 집계·확인·정리 UI를 유지. 예전 전체 프로필 정리 호출을 중복하지 않음. 통합 검수 대기. |
| `packages/app/src/desktop/browser/store/index.ts` | 브라우저 탭·저장 상태·자동화 | 16558eaa0d1d / 5d37ac2a6305 / f1ad8154ea17 | 이름 있는 사용자 프로필과 기존 에이전트 범위 입력을 함께 유지. 통합 검수 대기. |
| `packages/app/src/desktop/browser/store/state.test.ts` | 브라우저 탭·저장 상태·자동화의 검증 | 9d0d89bf521c / 1250e41d1079 / 887bb38987b8 | 이전 브라우저 레코드와 이름 있는 프로필 검증 사례 유지. 통합 검수 대기. |
| `packages/app/src/desktop/browser/store/state.ts` | 브라우저 탭·저장 상태·자동화 | 47d0de2455da / 4de7857c1727 / d041a2896fd1 | 브라우저별 프로필 저장/복원과 잘못된 저장값의 기본값 처리 유지. 에이전트 임시 상태는 저장하지 않음. 통합 검수 대기. |
| `packages/app/src/desktop/browser/workspace-content.electron.tsx` | 브라우저 탭·저장 상태·자동화 | 55d6926b5d07 / — / 8096e02ffa3f | 해결: 닫힌 구 패널 제거, 같은 기능은 공식 브라우저 탭에서 처리 |
| `packages/app/src/desktop/browser/workspace-navigation.ts` | 브라우저 탭·저장 상태·자동화 | f6ca73fcdf76 / — / 6c8ce5f05c97 | 해결: 미리보기 링크에서 동일 게스트를 공식 브라우저 탭으로 열기, 실제 검수 대기 |
| `packages/app/src/desktop/browser/workspace-store.ts` | 브라우저 탭·저장 상태·자동화 | a5b529610757 / — / 7fd95dddd888 | 해결: 공식 탭과 게스트의 통합 정리, 별도 패널 저장 제거 |
| `packages/app/src/navigation/host-runtime-bootstrap.ts` | 해당 모듈의 인터페이스·연결부 | 2e8456ec374d / 311ece77d7ae / fbf2d575d264 | 기존 호스트 진입 및 네이티브 작업공간 복원 순서 보존. 통합 검수 대기. |
| `packages/app/src/panels/terminal-panel.tsx` | 해당 모듈의 인터페이스·연결부 | 3492c40cac06 / 3f745e922229 / d3d9a9d8c007 | 공식 공통 helper로 정확한 작업공간의 브라우저 열기. 통합 검수 대기. |
| `packages/app/src/runtime/host-runtime.ts` | 해당 모듈의 인터페이스·연결부 | a933162973dd / 9fec7394c368 / b96009e6d1a6 | 해결: 공식 브라우저 호스트 등록 유지, Neko 기기 이름 추가 |
| `packages/app/src/screens/settings/browser-tools-config.ts` | 브라우저 탭·저장 상태·자동화 | ab009eb6d691 / — / 00eb72b7971c | 해결: 구 버전 호스트에서만 개별 opt-in 유지, 새 호스트는 공식 도구 그룹 사용 |
| `packages/app/src/screens/settings/host-page.tsx` | 시작·설정·로케일 | 9c0c95248840 / f0ce0b9ef01d / 455d62608a86 | 해결: 데몬 상태 카드와 기존 재시작 섹션 통합, 호스트 외형 설정은 중복하지 않음 |
| `packages/desktop/e2e/browser-proxy.e2e.mjs` | 원격 브라우저 브리지/호스트 경계의 검증 | — / 8a207a7c13f2 / 5fffedcba7c9 | 미해결 |
| `packages/desktop/e2e/browser-sidebar-hidden.e2e.mjs` | 브라우저 탭·저장 상태·자동화의 검증 | 8550e43bb9bf / — / 8b84d133d986 | 미해결 |
| `packages/desktop/e2e/browser-tabs.e2e.mjs` | 브라우저 탭·저장 상태·자동화의 검증 | 668d884b80f9 / 17829dbd6c92 / f2483330ae93 | 통합: 공식 포커스·프로필 여정과 네코 Chromium 정체성·백그라운드 검수 경로 병존. 구문만 확인 |
| `packages/desktop/src/features/browser-automation/ipc.ts` | 브라우저 탭·저장 상태·자동화 | 89fc3d15d064 / 36f96d1a348d / 8818580ea7fc | 해결: 공식 입력 포커스·렌더 픽셀 처리와 Neko의 격리 프로필·미리보기·포인터 상태 병합, 검수 대기 |
| `packages/desktop/src/features/browser-automation/service.ts` | 브라우저 탭·저장 상태·자동화 | 34a01ed074cb / ab6ddbac6f48 / f33454ad0b63 | 해결: 공식 입력 포커스·렌더 픽셀 처리와 Neko의 격리 프로필·미리보기·포인터 상태 병합, 검수 대기 |
| `packages/desktop/src/features/browser-profile.test.ts` | 브라우저 탭·저장 상태·자동화의 검증 | 09d7c40b4398 / b7d293e25874 / d5d3fc72b9b2 | 해결: 공식 이름 지정 프로필·기존 파티션 탐색 및 기존 내장 브라우저 호환 설정 보존, 검수 대기 |
| `packages/desktop/src/features/browser-profile.ts` | 브라우저 탭·저장 상태·자동화 | f8f1d1932876 / 2f256d355dd3 / bce8ffcb3287 | 해결: 공식 이름 지정 프로필·기존 파티션 탐색 및 기존 내장 브라우저 호환 설정 보존, 검수 대기 |
| `packages/desktop/src/features/browser-proxy/index.ts` | 원격 브라우저 브리지/호스트 경계 | — / 7c511561a6f7 / d6c183b6722b | 해결: 공식 호스트 터널을 공유하면서 Neko 임시 프로필은 별도 세션으로 연결, 검수 대기 |
| `packages/desktop/src/features/browser-proxy/internal/proxy-manager.test.ts` | 원격 브라우저 브리지/호스트 경계의 검증 | — / 118ac716db5c / c58e3037890a | 해결: 공식 호스트 터널을 공유하면서 Neko 임시 프로필은 별도 세션으로 연결, 검수 대기 |
| `packages/desktop/src/features/browser-proxy/internal/proxy-manager.ts` | 원격 브라우저 브리지/호스트 경계 | — / 172ed5c4892e / 6dad121013b2 | 해결: 공식 호스트 터널을 공유하면서 Neko 임시 프로필은 별도 세션으로 연결, 검수 대기 |
| `packages/desktop/src/features/browser-webviews/index.test.ts` | 브라우저 탭·저장 상태·자동화의 검증 | cac803134afb / c0362a8ebc85 / 743fa0c5d3bd | 해결: 공식 이름 지정 프로필과 Neko 에이전트 임시 프로필의 연결 검증 통합, 실행 대기 |
| `packages/desktop/src/features/browser-webviews/index.ts` | 브라우저 탭·저장 상태·자동화 | 319d4922cb3a / aa8f3b64ddda / 3c40e334d322 | 해결: 공식 이름 지정 프로필과 Neko 에이전트 임시 프로필의 연결 검증 통합, 실행 대기 |
| `packages/server/src/server/browser-tools/broker.ts` | 브라우저 탭·저장 상태·자동화 | b460e7f8e525 / dd628a684846 / 379af3dc26cb | 해결: 공식 호스트 선택과 Neko 개인/공유 브라우저 프로필 병합, 런타임 검수 대기 |
| `packages/server/src/server/browser-tools/tools.ts` | 브라우저 탭·저장 상태·자동화 | cf5ce8fe850f / 31abfdd80f46 / 3f13c8d90c8c | 해결: 공식 호스트 선택과 Neko 개인/공유 브라우저 프로필 병합, 런타임 검수 대기 |
| `packages/server/src/server/connected-hosts/hosts.e2e.test.ts` | 원격 브라우저 브리지/호스트 경계의 검증 | 5b618f0670b8 / 47f34fbcce7c / 5cd5cbf4d76a | 해결: 공식 채널 수명주기와 Neko 원격 브라우저 연결·RPC 분리 테스트 병합, 실행 대기 |
| `packages/server/src/server/connected-hosts/link.ts` | 원격 브라우저 브리지/호스트 경계 | 7f917ba2d68f / 9739a2849c3b / fbe2707e6d10 | 해결: 공식 터널 핸드셰이크 검증과 수신 데몬의 권한 판단 유지 |
| `public-docs/browser-tools.md` | 브라우저 탭·저장 상태·자동화 | f1d586d3c0ee / 351927bf1f60 / fb9cc95afaf4 | 해결: 공식 호스트 선택과 Neko 개인/공유 브라우저 프로필 병합, 런타임 검수 대기 |

## 데몬·설치·종료·업데이트 (24)

- 병합 기준: 기존 서명/등록 바인딩, 보호된 채널, 단계별 업데이트, 정확히 소유한 데몬만 종료하는 경로 유지. 일반 종료는 실행 중 작업에 무한 대기하지 않음; 앱과 데몬의 복구를 구분.
- 일괄 검수: 실제 macOS 빌드·앱 실행, Cmd+Q, 포트/PID 종료·새 PID 재등록, 적용 전/후 버전 확인; 개인/공개 채널 분리.

| 파일 | 영향 | 기준 / 공식 / Neko | 결정 |
|---|---|---|---|
| `docs/installed-updater-integration.md` | 설치/업데이트 상태 전이·등록 일치 | c5977125c07c / — / 2fb84fce649d | Neko 기능 문서 보존. 통합 동작과 문서 일치 검수 대기. |
| `docs/local-packaged-app.md` | 문서와 실제 동작 일치 | 63e62e2ba8f4 / — / eeac638d7143 | Neko 기능 문서 보존. 통합 동작과 문서 일치 검수 대기. |
| `docs/runtime-development-separation.md` | 문서와 실제 동작 일치 | 9972b74fb9c6 / — / 34dedf13ead6 | Neko 기능 문서 보존. 통합 동작과 문서 일치 검수 대기. |
| `packages/app/src/hooks/use-local-app-update.ts` | 설치/업데이트 상태 전이·등록 일치 | f19bec417312 / — / b1b35cd90c92 | 미해결 |
| `packages/app/src/screens/startup-splash-screen.tsx` | 시작·설정·로케일 | 1f12d9046469 / 7ccfcfd5cf57 / 4adaccb5835f | 네이티브 스플래시 동기화를 보존하고 기존 형상 마스크 대신 승인된 Neko 고양이 로고 사용. 통합 검수 대기. |
| `packages/desktop/e2e/packaged-app-smoke.js` | 해당 모듈의 인터페이스·연결부의 검증 | e785c4694961 / 137e173986cd / e6036d46b0d8 | 미해결 |
| `packages/desktop/e2e/window-startup.e2e.mjs` | 시작·설정·로케일의 검증 | db301520e844 / 974cc0f30cd2 / 703e1f0cfed5 | 통합: 공식 렌더러 복구 검수와 네코 테스트 창 표시 가드 유지. 구문만 확인 |
| `packages/desktop/src/features/microphone-permissions.ts` | 오디오/권한 | 9528adce5dac / — / 4ea87d1425a6 | 해결: 네이티브 권한 및 중복 요청 방지 의존성 복원, main 등록 추가; main 전체 병합은 별도 |
| `packages/desktop/src/local-update/installed-handoff-split.test.ts` | 설치/업데이트 상태 전이·등록 일치의 검증 | 0d85c92f1df8 / — / 85deb611bb74 | 통합: 네코의 서명·등록·복구 및 정리 확인 소스와 의존성 보존. 격리 실행 검수 대기 |
| `packages/desktop/src/local-update/installed-maintenance-electron.ts` | 설치/업데이트 상태 전이·등록 일치 | 6fa7263d1dd3 / — / 6bee1e5f3983 | 통합: 네코의 서명·등록·복구 및 정리 확인 소스와 의존성 보존. 격리 실행 검수 대기 |
| `packages/desktop/src/local-update/installed-maintenance.ts` | 설치/업데이트 상태 전이·등록 일치 | 1088f5f7c82f / — / 60779e447f8e | 통합: 네코의 서명·등록·복구 및 정리 확인 소스와 의존성 보존. 격리 실행 검수 대기 |
| `packages/desktop/src/local-update/installed-update-coordinator.test.ts` | 설치/업데이트 상태 전이·등록 일치의 검증 | e4b963fef832 / — / 36938057456a | 통합: 네코의 서명·등록·복구 및 정리 확인 소스와 의존성 보존. 격리 실행 검수 대기 |
| `packages/desktop/src/local-update/installed-update-coordinator.ts` | 설치/업데이트 상태 전이·등록 일치 | 97ac16d51fee / — / 77a1f847d205 | 통합: 네코의 서명·등록·복구 및 정리 확인 소스와 의존성 보존. 격리 실행 검수 대기 |
| `packages/desktop/src/local-update/installed-version-retirement.test.ts` | 설치/업데이트 상태 전이·등록 일치의 검증 | 9393a642a225 / — / cb6b6d9d3c63 | 통합: 네코의 서명·등록·복구 및 정리 확인 소스와 의존성 보존. 격리 실행 검수 대기 |
| `packages/desktop/src/local-update/installed-version-retirement.ts` | 설치/업데이트 상태 전이·등록 일치 | df25b120b834 / — / bfa169a3f999 | 통합: 네코의 서명·등록·복구 및 정리 확인 소스와 의존성 보존. 격리 실행 검수 대기 |
| `packages/desktop/src/local-update/live-update-coordinator.ts` | 설치/업데이트 상태 전이·등록 일치 | 3093996c1c17 / — / 897ba22629fc | 통합: 네코의 서명·등록·복구 및 정리 확인 소스와 의존성 보존. 격리 실행 검수 대기 |
| `packages/desktop/src/local-update/precommit-mailbox.ts` | 설치/업데이트 상태 전이·등록 일치 | bc2ba55ffd6b / — / d037adc5973c | 통합: 오프라인 작업자 확인 및 적용 직전 상태 검증 모듈 보존. 운영 실행 안 함 |
| `packages/desktop/src/main.ts` | 해당 모듈의 인터페이스·연결부 | c79c08390624 / 7e71aa9ebe56 / 606b1664c9ea | 미해결 |
| `packages/desktop/src/profile/registered-daemon.test.mjs` | 설치/업데이트 상태 전이·등록 일치의 검증 | a9c23c8f2b53 / — / f09ca50db34b | 미해결 |
| `packages/expo-two-way-audio/package-lock.json` | 오디오/권한 | 8aaab77381a3 / d77137ef6c62 / c118cf9eefe8 | 해결: 오디오 manifest 기준 버전과 직접 의존성 맞춤; 전체 패키지 검수 대기 |
| `packages/server/src/server/daemon-instance.ts` | 해당 모듈의 인터페이스·연결부 | 6635d81aa341 / 2b263533265b / 98b8cd2981df | 미해결 |
| `packages/server/src/server/installed-update-finalization.test.ts` | 설치/업데이트 상태 전이·등록 일치의 검증 | e6ef3ad67ad5 / — / 6be46451a591 | 통합: 네코의 서명·등록·복구 및 정리 확인 소스와 의존성 보존. 격리 실행 검수 대기 |
| `packages/server/src/server/installed-update-finalization.ts` | 설치/업데이트 상태 전이·등록 일치 | 1a892a29bfb7 / — / 9456f3359431 | 통합: 네코의 서명·등록·복구 및 정리 확인 소스와 의존성 보존. 격리 실행 검수 대기 |
| `packages/server/src/server/installed-version-archive-lease.ts` | 설치/업데이트 상태 전이·등록 일치 | 56949702d590 / — / 20a7b7604620 | 통합: 검증된 버전 기록의 격리 읽기·게시·정리 간 임대 모듈 보존. 운영 실행 안 함 |

## 워크스페이스·프로젝트 파일·개발 위임 (34)

- 병합 기준: 같은 세션의 작업 폴더 다시 지정, 원격 호스트의 SSD 경로와 로컬 경로 분리, 폴더 오류가 원격 위임을 막지 않음. Neko 저장 위치·정리 및 세션 기반 산출물 소유권을 유지.
- 일괄 검수: 일반 폴더 rebind, Mini SSD 위임과 SSD 분리 후 대화, Git/worktree 지원 범위를 구분, 산출물/기존 파일 접근.

| 파일 | 영향 | 기준 / 공식 / Neko | 결정 |
|---|---|---|---|
| `docs/development-review.md` | 문서와 실제 동작 일치 | f6a0a7edadb5 / — / a09614118dcb | Neko 기능 문서 보존. 통합 동작과 문서 일치 검수 대기. |
| `docs/file-preview.md` | 문서/PDF·오피스 미리보기 | 840627aacd51 / — / d97ff3caed06 | Neko 기능 문서 보존. 통합 동작과 문서 일치 검수 대기. |
| `docs/project-worktree-volume-safety.md` | 프로젝트 경로·SSD·워크트리/의존성 | dfe0b2ab5e27 / — / 6696d40d3db3 | Neko 기능 문서 보존. 통합 동작과 문서 일치 검수 대기. |
| `docs/task-artifacts.md` | 작업·워크스페이스 상태와 위임 | fdc9e821243b / — / 14393ae27bbd | Neko 기능 문서 보존. 통합 동작과 문서 일치 검수 대기. |
| `packages/app/src/components/sidebar/project-storage-manager.test.tsx` | 프로젝트 경로·SSD·워크트리/의존성의 검증 | 8ab9855fe104 / — / e3ad6bcf8e55 | 기존 프로젝트별 SSD 지정·볼륨 상태·사용자 선택 동작과 검증 보존. 통합 검수 대기. |
| `packages/app/src/components/sidebar/project-storage-manager.tsx` | 프로젝트 경로·SSD·워크트리/의존성 | e91f3b56f26e / — / bc1543c262c3 | 기존 프로젝트별 SSD 지정·볼륨 상태·사용자 선택 동작과 검증 보존. 통합 검수 대기. |
| `packages/app/src/screens/project-settings-screen.tsx` | 시작·설정·로케일 | a2464cb3abda / 762f2f7a4f65 / 9274a446ff91 | 공식 프로젝트 설정 화면에 로컬 저장 위치 및 계정 풀 UI 연결. 통합 검수 대기. |
| `packages/app/src/screens/workspace/scripts/workspace-scripts-button.tsx` | 작업·워크스페이스 상태와 위임 | 8e922ee2ab30 / 2d6db41e45e3 / 440b341aa726 | 공식 로컬/공유 URL 선택 구조 유지. 로컬 주소 열기는 정확한 호스트와 내부 브라우저로 연결. 통합 검수 대기. |
| `packages/app/src/screens/workspace/scripts/workspace-scripts-menu-pages.tsx` | 작업·워크스페이스 상태와 위임 | 0dd6fe5400bc / ceddf52afbb4 / 5ac273e00314 | 공식 로컬/공유 URL 선택 구조 유지. 로컬 주소 열기는 정확한 호스트와 내부 브라우저로 연결. 통합 검수 대기. |
| `packages/server/scripts/build-managed-dependencies.mjs` | 프로젝트 경로·SSD·워크트리/의존성 | 76cb5872fb7d / — / f43872c36dfd | 해결: Neko 런타임 검증기와 official server build:scripts 패키징 연결 |
| `packages/server/src/server/agent/native-task-cleanup-plan.test.ts` | 작업·워크스페이스 상태와 위임의 검증 | b0fe9f0124bd / — / f64b485ef70f | 해결: 소유권 경계·프로필 별칭·순서 검수 보존 |
| `packages/server/src/server/agent/native-task-cleanup-plan.ts` | 작업·워크스페이스 상태와 위임 | f2a5c29562b5 / — / 201ea240627e | 해결: AgentManager가 사용하는 네이티브 삭제 소유권·자식 우선 순서 유지 |
| `packages/server/src/server/agent/tools/development-delegation.e2e.test.ts` | 에이전트 수명과 세션 연속성의 검증 | 705751b7e4e0 / — / ffa0a7562f8a | 미해결 |
| `packages/server/src/server/agent/tools/development-task.test.ts` | 작업·워크스페이스 상태와 위임의 검증 | b60e12ab37c8 / — / 0181bb6acdee | 미해결 |
| `packages/server/src/server/agent/tools/development-task.ts` | 작업·워크스페이스 상태와 위임 | d846d9f53203 / — / fc75de77705a | 미해결 |
| `packages/server/src/server/autonomous-task-dependencies.test.ts` | 작업·워크스페이스 상태와 위임의 검증 | 2120b1112d6a / — / 5b8172dbb0a5 | 해결: 화면·운영 상태를 건드리지 않는 테스트용 workspace의 준비·실패 복구 사례 유지 |
| `packages/server/src/server/autonomous-task-dependencies.ts` | 작업·워크스페이스 상태와 위임 | f0b77bab9c6b / — / 07117dff1e1f | 해결: 세션과 에이전트가 참조하는 전용 작업 의존성 준비·복구 진입점 유지 |
| `packages/server/src/server/paseo-worktree-service.ts` | 프로젝트 경로·SSD·워크트리/의존성 | 703fe9bcbd4a / b769235c8494 / a292dfb4fb3e | 미해결 |
| `packages/server/src/server/project-dependency-setup.ts` | 프로젝트 경로·SSD·워크트리/의존성 | 76e6385f3d40 / — / 23d339f46f5d | Neko 외장 작업공간 의존성 준비·작업 완료 처리 및 검수 코드 보존. 레시피 바인딩 복원. 공식 registry·worktree 통합 검수 대기. |
| `packages/server/src/server/project-storage-locations.test.mjs` | 프로젝트 경로·SSD·워크트리/의존성의 검증 | 336dd33725bb / — / 3999a34eaa26 | Neko 프로젝트별 외장 저장 위치·볼륨 식별 및 기존 작업 경로 보호 보존. 등록/작업 생성 연결은 별도 검수. |
| `packages/server/src/server/project-storage-locations.ts` | 프로젝트 경로·SSD·워크트리/의존성 | 08b837caab8e / — / d27c725e3fa0 | Neko 프로젝트별 외장 저장 위치·볼륨 식별 및 기존 작업 경로 보호 보존. 등록/작업 생성 연결은 별도 검수. |
| `packages/server/src/server/project-worktree-volume.test.mjs` | 프로젝트 경로·SSD·워크트리/의존성의 검증 | fd53974cf6f3 / — / a422bb272165 | Neko 프로젝트별 외장 저장 위치·볼륨 식별 및 기존 작업 경로 보호 보존. 등록/작업 생성 연결은 별도 검수. |
| `packages/server/src/server/project-worktree-volume.ts` | 프로젝트 경로·SSD·워크트리/의존성 | ecb424972a7e / — / c8380bdbdaaa | Neko 프로젝트별 외장 저장 위치·볼륨 식별 및 기존 작업 경로 보호 보존. 등록/작업 생성 연결은 별도 검수. |
| `packages/server/src/server/session-owner-worktree-placement.ts` | 프로젝트 경로·SSD·워크트리/의존성 | 701f38617d15 / — / 10f25ed3965b | 미해결 |
| `packages/server/src/server/workspace-create-worktree-source.e2e.test.ts` | 프로젝트 경로·SSD·워크트리/의존성의 검증 | 94486faa1c21 / 37039622fc5f / 3f1fae436308 | 미해결 |
| `packages/server/src/server/workspace-managed-dependencies.ts` | 프로젝트 경로·SSD·워크트리/의존성 | 6c5f65af2100 / — / 6ea72c75786b | Neko 외장 작업공간 의존성 준비·작업 완료 처리 및 검수 코드 보존. 레시피 바인딩 복원. 공식 registry·worktree 통합 검수 대기. |
| `packages/server/src/server/workspace-registry.ts` | 작업·워크스페이스 상태와 위임 | 0ef3fec56c19 / 6c6a6ab00d29 / 9523c9026516 | 미해결 |
| `packages/server/src/server/workspace-task-finalization.test.ts` | 작업·워크스페이스 상태와 위임의 검증 | e6bf3934971d / — / 727997b69d3e | Neko 외장 작업공간 의존성 준비·작업 완료 처리 및 검수 코드 보존. 레시피 바인딩 복원. 공식 registry·worktree 통합 검수 대기. |
| `packages/server/src/server/workspace-task-finalization.ts` | 작업·워크스페이스 상태와 위임 | cb41521384e8 / — / 29ed525e0771 | Neko 외장 작업공간 의존성 준비·작업 완료 처리 및 검수 코드 보존. 레시피 바인딩 복원. 공식 registry·worktree 통합 검수 대기. |
| `packages/server/src/services/github-service.ts` | 프로젝트 GitHub 서비스 | 04731b63d280 / 3006b4b8d18a / d3088d9cafff | 해결: 공식 Git remote 파서·PR 대상 해석 유지, Neko의 중복 remote 제거 반영 |
| `packages/server/src/utils/worktree.test.ts` | 프로젝트 경로·SSD·워크트리/의존성의 검증 | f549b461f84c / 9aa10b9ee6a0 / 1e21a5027a45 | 해결: 중첩 daemon home과 삭제된 worktree 분리, teardown 시간·출력 상한 테스트 유지 |
| `packages/server/src/utils/worktree.ts` | 프로젝트 경로·SSD·워크트리/의존성 | f273fea0ace3 / 9d6f2d5b2a07 / 5ea9aa2078c9 | 해결: 외부 marker 검증, 빠진 하위 경로의 바깥 worktree 오인 방지, 공식 읽기 세션 통합 |
| `plugins/document-preview/index.server.ts` | 문서/PDF·오피스 미리보기 | bdadb076d25e / — / 1a64fc5f6854 | 문서 미리보기·Office 렌더링 코드 유지. 플러그인 매니페스트·누락 소스/검수 자료 복원. 실제 패키지 구동 검수 대기. |
| `plugins/document-preview/server/office-render.ts` | 문서/PDF·오피스 미리보기 | bd5209ba04f6 / — / 96c7c64f7522 | 문서 미리보기·Office 렌더링 코드 유지. 플러그인 매니페스트·누락 소스/검수 자료 복원. 실제 패키지 구동 검수 대기. |

## 프로필·메모리·도구·설정 (24)

- 병합 기준: 써니는 편집 가능한 개인화/기본값으로 분리; 내 호칭을 다른 사용자나 에이전트에 전파하지 않음. 대화 데이터로 가짜 provider를 생성하지 않음. 도구 권한과 앱 브랜드·자동 기억/추천을 유지.
- 일괄 검수: 정상 provider 목록, 기존/새 계정 정체성, Gmail 제목과 메모리·회고·추천, 사용자/프로젝트 격리, i18n·설정 표시와 스케줄.

| 파일 | 영향 | 기준 / 공식 / Neko | 결정 |
|---|---|---|---|
| `CLAUDE.md` | 문서와 실제 동작 일치 | ffacbd30b529 / 62b2fff9e760 / 9a5137fb1604 | 해결: 공식 저장소 지도와 Neko의 격리·포커스 비점유 절차 통합 |
| `docs/lead-agent-profile.md` | 기본 어시스턴트·프로필·페르소나 | 08ab8e763f71 / — / a5836ee1d468 | Neko 기능 문서 보존. 통합 동작과 문서 일치 검수 대기. |
| `packages/app/src/components/left-sidebar.tsx` | 해당 모듈의 인터페이스·연결부 | 26d27a3ab99f / 53c3808f9790 / a32cca165922 | 공식 목록·호스트 표시 보존. Neko 정체성·추천·기기 메뉴 연결, 기기 조회는 공식 구독 사용. 버전 안내는 updater 그룹에서 재연결 예정. |
| `packages/app/src/components/sidebar/display-preferences/menu.tsx` | 시작·설정·로케일 | d6483a551907 / 7d56275ce7b1 / 0523c1d2b5ce | 공식 메뉴 접근성과 모바일 다중 필터 유지, 데스크톱 단일 호스트 선택 유지. 통합 검수 대기. |
| `packages/app/src/components/sidebar/lead-identity-form-model.test.ts` | 기본 어시스턴트·프로필·페르소나의 검증 | f8ef2f056d4e / — / 87e0a0da6584 | Neko 호스트별 정체성·개인 기억 설정 및 검증 보존. 폼 모델 복원. 사이드바 연결과 실앱 검수 대기. |
| `packages/app/src/components/sidebar/sidebar-lead-identity.tsx` | 기본 어시스턴트·프로필·페르소나 | 043d3d593af5 / — / 8ab2cc82a2b4 | Neko 호스트별 정체성·개인 기억 설정 및 검증 보존. 폼 모델 복원. 사이드바 연결과 실앱 검수 대기. |
| `packages/app/src/i18n/resources.test.ts` | 시작·설정·로케일의 검증 | 1599b970d104 / e8244f771227 / 2c482919fb7e | 영문 도구 설정의 Neko Agent 표기 검증 보존. 통합 검수 대기. |
| `packages/app/src/schedules/aggregated-schedules.ts` | 예약 작업과 표시 | 936b1311b97d / c4f80d90ed0f / 98e429e4e34d | 공식 로딩·오류 상태와 Neko 원격 호스트 누락 경고를 통합. 호스트 미연결 상태를 예약 없음으로 표시하지 않음. |
| `packages/app/src/screens/schedules-screen.tsx` | 예약 작업과 표시 | ff18c4788d26 / 6df4fbc9d54a / c820df8062b7 | 공식 로딩·오류 상태와 Neko 원격 호스트 누락 경고를 통합. 호스트 미연결 상태를 예약 없음으로 표시하지 않음. |
| `packages/app/src/screens/settings/providers-section.test.tsx` | provider 실제 런타임·모델 변경의 검증 | 72e62d90dcff / — / 05f8b4f42d6a | 통합: 구형 목록을 제거하고 공식 ProviderList로 계정 그룹·미확인 프로필 숨김 이관. 인벤토리 검수 추가, 실행 대기 |
| `packages/app/src/screens/settings/providers-section.tsx` | provider 실제 런타임·모델 변경 | c73b851f81bd / — / bf92d03148ec | 통합: 구형 목록을 제거하고 공식 ProviderList로 계정 그룹·미확인 프로필 숨김 이관. 인벤토리 검수 추가, 실행 대기 |
| `packages/server/src/server/agent/host-operations/index.ts` | 에이전트 수명과 세션 연속성 | f6ae77437560 / 0b92a920ba63 / 2dd74d63f425 | 해결: 공식 queue 동작 유형과 Neko linked lead 식별 연결 |
| `packages/server/src/server/agent/mcp-server.test.ts` | 에이전트 수명과 세션 연속성의 검증 | 0908d2850bbd / ad82c3fdc420 / cfa79831eb8e | 미해결 |
| `packages/server/src/server/agent/tools/paseo-tools.ts` | 에이전트 수명과 세션 연속성 | 78a9885d6200 / ffd9bf3ed9b8 / 2ef9b045cbd7 | 미해결 |
| `packages/server/src/server/config.ts` | 시작·설정·로케일 | b20b1f05c1e4 / 3d130fd08ad6 / d58634f51669 | 해결: 공식 브라우저 도구 그룹 우선 및 Neko persona/계정/준비 설정 로드 유지 |
| `packages/server/src/server/daemon-config-store.test.ts` | 시작·설정·로케일의 검증 | 03417731bb11 / 5b40f61eac11 / 9c1662eb06b2 | 해결: persona 편집·초기화, 프로젝트별 저장 및 비밀값 미노출 사례 유지 |
| `packages/server/src/server/daemon-config-store.ts` | 시작·설정·로케일 | d89cbf9e6b64 / 72d791b4d08d / 1f69d0bfff2a | 해결: 프로젝트별 값과 Lead persona 갱신, 공식 설정 병합 및 일반 응답에 비밀값 미포함 |
| `packages/server/src/server/default-assistant/index.test.ts` | 기본 어시스턴트·프로필·페르소나의 검증 | 64855799a8ff / — / 125dcca3f3a4 | 기존 Neko 기본 대화 선택·이어가기·사용자 지정 정체성 보존. 앱 제어와 전체 검수 대기. |
| `packages/server/src/server/default-assistant/index.ts` | 기본 어시스턴트·프로필·페르소나 | 74248fc45c35 / — / 7b21e61164cd | 기존 Neko 기본 대화 선택·이어가기·사용자 지정 정체성 보존. 앱 제어와 전체 검수 대기. |
| `packages/server/src/server/default-assistant/persona.ts` | 기본 어시스턴트·프로필·페르소나 | 196771989e73 / — / 8cea4c6f6e7d | 기존 Neko 기본 대화 선택·이어가기·사용자 지정 정체성 보존. 앱 제어와 전체 검수 대기. |
| `packages/server/src/server/default-assistant/session.e2e.test.ts` | 기본 어시스턴트·프로필·페르소나의 검증 | b4c942db7104 / — / 83321add246a | 기존 Neko 기본 대화 선택·이어가기·사용자 지정 정체성 보존. 앱 제어와 전체 검수 대기. |
| `packages/server/src/server/persisted-config.ts` | 시작·설정·로케일 | 1b7676fa2c3d / be35f19c9014 / 8c9d2a251e27 | 해결: 기존 persona, 의존성, 등록 계정 설정의 영속 스키마 복원 |
| `packages/server/src/server/plugins/agent-tools.e2e.test.ts` | 에이전트 수명과 세션 연속성의 검증 | 3017b12ee328 / 4571d1b993a2 / 2697d35c721f | 미해결 |
| `packages/server/src/server/plugins/runtime.posix.test.ts` | 해당 모듈의 인터페이스·연결부의 검증 | 6432fb02a4b3 / 037004e7beec / 1542a03aa199 | 통합: 공식 플러그인 래퍼 체인 검수와 네코 Excel·외부 연결·작업 중 종료 방지 회귀 케이스 보존 |

- 후속 연결: `ConnectedAppVersionStatus` 및 버전 안내 표시를 `use-local-app-update.ts`의 네이티브 상태 계약과 함께 복원한 다음 실제 표시를 검수한다. 지금은 누락을 문서에 명시했고 설치 경로는 건드리지 않았다.

- 응답 편집·재생성·제외 UI는 공식 완료 턴의 클라이언트 경로로 다시 연결해야 한다. 기존 위젯과 테스트만 유지해서 완료 처리하지 않는다. 이전 전용 클라이언트 메서드와 누락된 보조 모듈을 함께 확인한다.

## 통합 게이트

1. Git 미해결 0개, 충돌 표시 없음, 필수 파일/플러그인/패키지 리소스 포함, 전체 빌드와 타입 확인.
2. 기존 세션 이어가기와 종료 후 복원, 실제 Mini 원격 브라우저와 직원 세션, 폴더 변경 후 같은 대화, 메시지와 작업 카드의 분리.
3. 네이티브 macOS 캡처 → 클립보드 → 붙여넣기와 + 파일 선택, 미리보기 X와 입력 유지; 맥북·미니·모바일 양방향 첨부 및 이전 세션의 이미지/URL. 테스트 계정/데이터 사용.
4. Avatar 실제 포인터/키보드 반응과 중복 없음, 이름/아이콘/개인 기억 색상, 사용자 말풍선 꼬리, 데몬 종료/재기동, 빌드 내 PDF와 플러그인 실행 확인.
5. 운영 업데이트는 별도 단계. 결과·제약을 기록하고, 업데이트가 진행되면 Mini 먼저 검증 후 MacBook. 정리는 성공 이후만 검토.

6. 구버전 업그레이드 회귀: 격리된 0.18.22에서 첨부 있는 실제 대기 메시지를 만들고 요청 ID와 대상 및 첨부 해시를 기록한다. 0.19.1로 업그레이드하고 재시작한 뒤 한 번만 보내지는지 검증한다. 대상이 달라진 항목은 발송 없이 취소할 수 있어야 한다. 합성 상태 테스트는 실제 패키지 업그레이드 검증과 구분한다.

- 에이전트 브라우저 집중 검수: 채팅 미리보기에서 기존 게스트 다시 열기, 백그라운드 포커스 경로, 사용자 브라우저와 에이전트 프로필 분리, 원격 localhost와 공개 URL을 확인한다.

## 다음 업스트림 병합의 세션 경계

- 기본 소유권은 Paseo의 발송, 대기열, 세션 기록, 연결 수명주기에 둔다. 네코의 세션 넘기기·첨부·기억은 이 경로를 확장하며 별도 발송 경로를 만들지 않는다.
- 병합 검수에서 네코 전용 연결 지점의 파일과 호출 계약을 짧게 기록한다. 기존 세션 재개·재시작 후 대기 메시지 한 번 발송·첨부 보존을 다음 버전 병합 때도 반복한다.

- 데스크톱 main 부분 통합: 공식 이름 있는 프로필 IPC와 네코 범위 지정 에이전트 프로필 IPC를 함께 보존. 프로필 지우기에서 에이전트 세션 제외 및 업데이트 활동 기록 유지. 실제 브라우저 검수는 충돌 해소 뒤 진행한다.

- Claude 실행기 부분 통합: 공식 실행 래퍼 및 플러그인 지침과 Neko 계정 재확인·분리된 작업 경로에서 기존 대화 재개 소스를 함께 보존. 실행기 통합 미완료.

- Codex 실행기 부분 통합: 공식 초기화·프로바이더 선택·지침 스냅샷 경로에 네코 접속 계정 검증, 분리 디렉터리 세션 재개 검증 및 Voice·Avatar 연결을 함께 보존. 나머지 충돌과 검수 대기.

- Codex 재시도는 공식 상태줄 한 경로로 통합. 네코의 429 원인과 자동 재발송 없음 안내는 같은 상태줄에 표시하며 승인 검토 결과는 별도 유지. 실행 검수 대기.

- 데스크톱 시작 부분 합침: 서명된 업데이트 재개 확인 → 등록 서버 연결 → 기본 창 생성 순서를 보존. 신뢰된 창의 설치 업데이트 및 로컬 인증 IPC와 네이티브 캡처 연결 복원. Cmd-Q와 개발 업데이트 연결은 아직 병합 중이다.

- 데스크톱 시작과 종료 충돌 해결: 공식 창 소유자·통신 정리와 네코의 등록 데몬 전용 인증·소유 데몬 종료를 통합. 개발 감독기의 닫힌 창 재시작 복원. 열린 창 자동 반영은 새 세션 저장소에 맞게 체크포인트가 이식되기 전에는 기능으로 광고하지 않으며, 관련 소스는 보존. 설치 업데이트는 서명된 후보만 표시하는 기존 컴포넌트를 설정에 연결. 실제 Cmd-Q, 재시작, 설치 검수 대기.

- 등록 데몬의 프로세스 소유권은 공식 프로세스 API를 유지하고 신뢰된 설치 유지보수 전용 내보내기와 홈 이전의 시작 차단을 복원. 프로바이더는 공식 래핑·카탈로그를 유지하며 이름 지정 계정 범위, 아바타·음성·회고 연결을 보존. 실제 시작·계정·아바타 검수 대기.

- 워크스페이스 영속화: 공식 플러그인 식별자·게시 지연 및 메타데이터 패치 경로를 보존하면서 네코의 리드 연결·개발 작업 증거·SSD 배치·작업 완료 저장 필드를 복원. 일괄 리드 연결 수정도 공식 게시 지연을 따름. SSD 할당 경로와 저장 후 재로드 검수는 별도 대기.

- SSD 워크트리 배치: 공식 Git·플러그인 경로는 일반 워크트리에 그대로 두고, 네이티브 승인에 묶인 SSD 후보 준비·등록 확인·발행 경로를 복원. 명시적으로 내부 저장소를 선택하지 않으면 지정 SSD 경로가 실패할 때 내부로 몰래 옮기지 않음. 연결된 요청의 승인 전달과 생성·아카이브 통합 검수는 남아 있음.

- 워크스페이스 생성 요청은 기존 요청 중복 방지 경로를 유지하면서 네이티브 소유자 SSD 권한을 전달. 플러그인이 바꾼 프로젝트나 에이전트 요청에 소유자 권한을 부여하지 않음. 명시적 내부 저장 선택을 서버 메시지에 복원했으며 UI와 보존·복구 검수는 대기.

- 새 작업 화면은 호스트·프로젝트·현재 초안에만 적용되는 내부 저장 선택지를 공식 생성 요청에 연결. 지정 SSD를 사용할 수 없을 때 조용히 내부로 바꾸지 않는 기존 테스트를 복원하고 격리 데몬 설정을 연결. 실제 실행과 설치 프로필의 네이티브 권한 연결은 검수 대기.

- 데스크톱 검수용 소스: 패키지 파일 읽기/유지보수 검사를 기존 시작 스모크에 연결. 별도 구형 사이드바 시험은 공식 브라우저 탭 E2E로 이관하고 미발송 초안의 포커스, 접힌 패널 비노출, 같은 브라우저 페이지의 작업 보존을 검증하도록 병합. 두 시험은 아직 실행하지 않음.

- 브라우저 프록시 시험은 공식 호스트 라우팅·프로필 분리·구버전 로컬 전환 시나리오에 네코의 테스트 창 비노출 정책을 결합. 실제 맥미니 원격 브라우저 연결과 격리 실행 검수는 아직 하지 않음.

- 개발 하위 작업용 작업 폴더 분리 모듈과 테스트 원본을 보존. 실제 create_agent 호출에서 쓰는 연결과 검수는 남아 있음. 이 단계에서는 등록 경로나 실행 설정을 바꾸지 않음.

- MCP 도구 시험 두 파일 병합. 공식 요청별 실행 시작 확인 방식과 연결 문서·Office 미리보기·Gmail 제목 조회 검수 케이스를 유지. create_workspace의 공식 메타데이터와 네코의 작업 용도 필드를 디렉터리/워크트리 등록까지 함께 전달하도록 소스 연결. paseo-tools 파일은 하위 작업 분리·독립 리드·남은 도구 연결까지 해결해야 하므로 미병합 상태로 유지. 정적 소스 검사만 했고 회귀 시험/빌드 미실행. 남은 파일 11개.

- 에이전트 도구: 분리된 Git 작업과 직접 소유한 정지 워커의 인계, 리드 연결·회고·컨텍스트 도구, 기존 로컬 제공자 세션 목록과 연결을 공식 도구 권한·호스트 경계에 맞춰 통합. 도구별 그룹/권한을 등록하고 작업 완료 시험은 바인딩되지 않은 연결의 거부와 실제 리드 연결의 수락을 구분함. 기존 세션 재연결, 변경 중 워커 재검증, 작업 완료/의존성 서비스는 일괄 검수 대기.

- 세션 시험 충돌 병합: 실제 소유자 연결만 리드 링크를 바꾸고, 구형 답변 재생성 설정 RPC는 기존 키를 저장하거나 응답에 내보내지 않고 새 설정이 필요 없다는 안내만 반환하도록 복원. 답변 편집/재생성 자체와 새 UI의 회귀 검수는 별도.

- 작성창 모델 전환: 공식 다음 메시지 공급자 전환은 기본 작성창에 그대로 두고, 상위 리드에는 검토한 맥락만 새 구간에 전달하는 별도 모델·인계 메뉴를 복원. 기존 요청이 예약된 상태는 덮어쓰지 않음. 목록은 해당 작업 폴더에서 조회하고 미리보기에는 되감기 상태가 반영된 타임라인을 사용. UI·서버·기존 기록 실검수는 아직 아님.

- 세션 삭제는 이미 연결된 UI 요청에 빠져 있던 서버의 범위 미리보기·실행을 복원. 공식 실행 상태/권한/타임라인 정리 경로를 사용하고 선택한 부모와 확인된 자식만 처리하며, 새 작업·소유관계 변경과 겹치면 다시 확인. 원본 공급자 기록 삭제와는 별개. 삭제 동작이나 검수는 실행하지 않았고, agent-manager 시험 두 충돌에서 기존 설치·컴팩션 검증 이관은 계속 필요.

- 답변 편집/재생성 전송 규격 및 클라이언트 호출 연결. 오래된 호스트에는 호출하지 않고 오프라인 큐에 다시 넣지 않음. 저장·네이티브 대안 선택을 처리할 서버 및 앱 연결이 남아 있어 기능 플래그는 켜지 않음. 이 단계의 충돌 수는 6개 그대로.

- 답변 편집·재생성·숨기기 UI를 공식 타임라인의 활성 구간, 최신 답변, 현재 에포크에 연결. 기존 포크/되감기와 독립적이며 한 답변 숨기기는 새 범위 검증 요청만 사용. 기존 네이티브 대안의 경계 검증·임시 결과 수명 관리·도구 기록 증명 모듈과 시험을 복원했으나 저장 및 제공자 어댑터 연결 전이라 새 호스트 기능을 광고하지 않음. 이 부분은 출시 차단 사항으로 유지.

- 서버 답변 경계 검사: 공식 투영 타임라인의 활성 공급자 구간으로 범위를 좁히고, 에포크·최신 답변 seq·누락 여부와 업데이트 버전을 계산하도록 준비. 제공자 세션 인터페이스의 선택적 편집/대안 함수를 래퍼에 전달하지만 아직 구현하지 않은 제공자에는 광고하지 않음. 응답 저장과 서버 라우팅은 여전히 대기.

- 마지막 agent-manager 시험 파일: 공식 metrics/되감기 테스트 내부에 끼었던 충돌 조각을 분리하고, 네코 대화/그룹/워커 생명주기와 이미지 소유권 시험 37개를 온전한 최상위 케이스로 통합. 소스 파싱만 확인. Git 인덱스는 미해결 1개로 유지. MERGE_HEAD 원본 16368행부터 아바타, 설치 중 실행/셸 정리, 압축, 반응·프로바이더 전환 시험 이관 대기. 기존 업데이트 전용 선택적 중단과 타임라인 내역 조정 계약은 공식 코드에 맞춰 이관해야 하며 검수 전에는 실기기 업데이트 금지.

- 같은 파일에서 아바타 3개, 압축 3개 그룹, 계정 전환 2개 그룹을 공식 비동기 타임라인·요청별 실행 증거에 맞춰 추가. 이관 대기는 원본 16573–17234행(설치 정리·등록 및 선행 승인)과 17443–17541행(반응·재시작 복구). 테스트 실행이나 업데이트 없음.

- 답변 반응 보존 검수도 이관. 같은 canonical SQLite 저장소를 다시 열고 공급자 기록 조정 뒤에도 동일 메시지에서만 반응/클라이언트 ID가 유지되는지 검증하도록 변경. 강제 재기록 경로는 복구하지 않음. 이관 대기는 설치 정리·등록 및 선행 승인 시험(원본 16573–17234행)만 남음. 아직 미실행·Git 미해결.

- 설치 전 상태 판별: 공식 SQLite의 실제 등록과 seq=0, 같은 런타임, 실질 외부 작업 없음이 확인될 때만 미시작 세션으로 분류. 조회 후 승인 토큰·현재 런타임을 다시 확인하며, 기존 프롬프트 상태와 승인 대기는 분리. 환경은 격리 유지. 기존 시험 두 그룹을 추가(48/56). 아직 설치 중 실제 네이티브 실행 중단·완료 증거 처리 이관 전이며 단순 중단 함수에 연결하지 않음.

- 설치 전 종료에 필요한 기존 실행/셸 목록 확인 모듈을 공식 타임라인 타입에 연결해 복원. 네이티브 완료 신호와 동일 런타임 판정을 실제 업데이트 경로에서 아직 연결하지 않았으므로 설치 동작을 바꾸지 않음. 남은 시험 그룹은 8개(원본 16639–17234행).

- 설치 전 네이티브 종료 연결 일부 복원: 외부 실행 활동은 준비 상태를 무효화하고, 확인된 동일 런타임·동일 실행의 종료 이벤트만 완료 증거로 사용. 일반 정지의 시간초과 가상 완료를 사용하지 않음. Claude 소유 셸은 정확한 목록 및 종결 통지를 요구. SDK 및 래퍼는 선택적 메서드 전달, 실제 Codex 전용 구현·설치 제어 생성·검수는 별도. 운영 앱/데몬 동작 없음.

- 마지막 agent-manager 시험 파일의 네코 시험 56개 그룹 모두 AST로 대조. 설치 전 대기 승인·같은 실행의 지연된 종료·다른 실행의 이벤트에 의한 임대 무효화 시험을 이관. 아직 일괄 실행 전. Codex 전용 생산 어댑터 및 데몬 제어 연결 검증 전이므로 실제 설치 금지.

- Git 미해결 0개 확인 후 npm ci 및 로컬 패치 성공. 전체 데스크톱 빌드 1차에서는 highlight의 Shell/Docker 매핑 4개 중복(TS1117)을 확인. 양쪽이 동일 구현을 등록해 생긴 중복만 제거 후 재빌드. 미배포.

- 두 번째 격리 빌드에서 highlight 통과, 프로토콜 생성기가 리드 반응의 비구조적 catch 기본값을 차단. 허용된 반응 값과 필드 생략은 그대로 두고 WebSocket 선언에서만 catch 제거. 전체 빌드 재실행.

- 세 번째 빌드에서 프로토콜·Relay 통과, 데몬 클라이언트가 요구하는 기존 호스트 지표 타입 import 하나 누락(TS2304). 선언된 프로토콜 타입 연결 후 다시 빌드.

- 4차 빌드: 프로토콜·클라이언트·Relay·플러그인·오디오·PDF 산출물 통과. Metro에서 원격 브라우저 상태 타입 중복 발견. Electron/렌더러 모두 사용하는 프로필별 파티션 구조를 유지하고 구형 단일 파티션 중복 선언만 제거. 변경 TS 파일 Babel 전수 검사에서 추가로 중복 시험 import와 데몬 초기화의 비동기 마이그레이션 가드 누락을 발견해 수정. 앱 실행·설치 없음.

- 세 패키지 묶음 타입 검수에서 보고된 선언/연결 오류를 기능별로 정리. 브라우저용 첨부 바이트를 저장소 유형에 맞게 전달하고 검수 추가, 7개 언어에서 영문 폴백이 번역을 덮는 순서 수정. 저장소 엄격 삭제는 실제 IO 실패를 보고하고, 음성 알림 메타데이터·포그라운드 종료 후 압축·설치 종료 완료 증거 연결을 보완. 기존 설치나 운영 파일에는 적용되지 않음.

- 5차: Metro 웹 번들 내보내기 성공, 데몬 컴파일에서 계약 불일치 확인. 저장된 원본 Codex 기록의 기존 제한 경로와 브라우저 호스트 탐색, 워크스페이스 설정의 쓰기 작업 추적, 완료 대기 중인 하위 세션 보호, 도구 권한 메타데이터를 복원. 아직 서버 컴파일 및 회귀 전체 통과하지 않음.

- 새 영속 메시지 큐에서 프로젝트 리드 링크·유지보수 제보의 비동기 권한 확인을 실제 전송 전에 기다리도록 복원. 가드가 있는 항목은 단독 전송하고 프로세스 재시작으로 확인 함수가 사라지면 자동 재전송하지 않음. Gmail 자동 깨우기도 최신 메시지 접수 기록 API의 실제 공급자 직전에서 권한을 재검증. 기존 사용자 세션은 수정하지 않음. 검수 대기.

- 네이티브 소유 확인을 끝낸 외장 작업트리에서 정확한 기준 커밋 SHA를 공식 메타데이터에 검증해 저장하도록 연결. 공식 작업트리 ref 계약을 유지. 역시 격리 소스만 수정했고 SSD 실동작·설치 미실행.

- 07:10 KST 격리 검수: Git 충돌 0 유지. 공식 사용량 모델의 미조회 상태를 계정 전환 근거로 쓰지 않고, 포트 재연결에서 다른 서비스의 기존 예약을 건드리지 않도록 복원. 관련 단위 테스트 30개 통과. 이전 서비스 복구는 보류 상태 자료구조 및 런타임 포트 연결까지 통합했지만, 생산 부팅 복구 제어는 연결 전. 공급자 등록은 호출 전 정확한 해당 작업공간의 진행 여부를 추적하고 미확인 종료가 있으면 그 작업공간의 완료 검증에만 반영. 신규 가드로 다른 작업공간이나 경로 접근을 일괄 제한하지 않음. 현재 데몬 타입 진단 15개, 남은 범위는 실제 터미널 소유 확인과 세션 진입점/설치 제어. 세션 단위 묶음은 실행 중. 실기기 앱·데이터·설치는 변경하지 않음.

- 08:05 KST: 데몬 생산 타입 검사 통과, 비서명 격리 전체 패키징 진행. 현재·드레인 중 터미널 소유 확인과 프로토콜 시험 82개 통과(1개 건너뜀). 신규 리드 계정/아바타 문맥·삭제된 작업공간 재등록 등 이전 실패 8개를 수정하고 해당 회귀 통과. 기존 작업 취소 증거와 승인된 작업 재준비를 공식 작업 흐름에 연결. 기존 이미지의 방 보존, 실제 스크린샷·아바타 터치·재시작·세션 이어가기와 전체 회귀는 아직 출시 전 필수. 실제 앱, 데몬, 데이터 변경 없음.

- 08:10 KST: 데몬 본체와 별도 스크립트, CLI, Electron 메인까지 컴파일. 공식 브라우저 프로필 격리와 직접 호스트 연결을 유지한 채 기존 원격 연결 형식 및 개발 데몬 인계를 복원. 관련 테스트 48개, 작업 완료·재준비·메시지 큐 295개 통과. AgentManager 본시험 455/456, 남은 하나는 생성 이미지의 방별 보존 경로. 첫 macOS arm64 비서명 앱 산출(표시명 Neko Agent, 아이콘 NekoAgentIcon.icns, 0.19.1, Electron Framework 44.2.0). 최종 소스 수정까지 포함한 동일 위치 빌드 재실행; 기존 설치/데이터 미변경.

- 08:25 KST: 두 번째 비서명 macOS 패키지도 성공했고, 패키지 내부에서 최근 원격 브라우저와 대화 종료 변경을 직접 확인. 생성 이미지 저장을 검증된 대화방 범위로 복원, 경로가 다른 방에 속하면 제공하지 않음. Codex 실시간·기록 변환 및 Claude 실시간 도구 결과에 연결. 에이전트·이미지 묶음 496개와 Codex 이미지 이벤트 3개 통과, 데몬 타입 검사 통과. 새 이미지 변경 포함 패키지 재생성 및 숨김 macOS 첨부/종료 확인 진행. 운영 앱·클립보드·데이터는 미변경.

- macOS 실제 Electron 숨김 검수 완료: 파일 및 시험 바이트 첨부 저장·디코딩, 입력 초안 유지, 일반/중단 지연/멈춘 데몬 종료 보완 통과. 시스템 클립보드 및 실제 사용자 단축키는 테스트하지 않음. 생성 이미지 복원을 포함한 최종 비서명 앱 재생성 성공, 패키지 내부에서 첨부·원격 브라우저·대화 종료·이미지 저장 코드를 확인. 첫 웹 검수는 임시 Metro 포트 충돌로 시작 전 종료, 재실행 중.

- 09:00 KST: 격리 환경에서 세션 이어가기·폴더 재지정·검토 미리보기 21개, 암호화 Relay의 로컬 HTTP/TCP 검수 1개 통과. 헤드리스 화면 검수 중 실제 누락된 사이드바 리드 동작과 오른쪽 탭 아바타 항목을 복원했고, 관련 탭 메뉴 단위 테스트 10개 통과. 첨부/오른쪽 탭 재시험과 아바타 포인터·Enter 검수 진행. 빌드와 검수는 모두 격리. 원격 브라우저 실기기 검수에서는 같은 포트에서 MacBook과 Mini의 다른 응답 표식을 쓰고 Mini HTTP·WebSocket·재연결을 각각 확인해야 함. 설치 미실행.

- 09:32 KST: 오른쪽 새 탭→파일 전환 시험(아바타 항목 포함), 웹 첨부 2개, 아바타 볼 클릭·Enter 2개, 모델 변경 메뉴 8개, 설치 조정 모의 시험 36개 통과. 마지막 오른쪽 패널 수정 포함 비서명 0.19.1 패키지 산출 성공. 별도 앱 전체 타입 검사는 실패(55→48개 진단). 로딩 중 사이드바의 정의되지 않은 변수, 아바타 탭 이름·닫기, 파일 메뉴에서 항목 아닌 객체 렌더링 및 Playwright 중복 설정을 소스에서 수정. 수정 후 탭 메뉴 11개 통과. 이 마지막 소스 변경 전의 패키지만 있으므로 재빌드 필요.
- 배포 전 보류: 사이드바·하위 세션과 답변 처리의 앱 계약 정리. 답변 편집 영속 처리와 네이티브 공급자 인계, Git/SSD 기존 세션 폴더 재지정은 미완료. 설치 조정 테스트는 모의 테스트이며 생산 데몬에서 설치 제어 관찰자가 연결된 증거가 없음. macOS 실제 클립보드, Mini 실연결/기존 세션 및 원격 브라우저도 미검증. 앱 설치·데몬 정지·이전 파일 삭제 없음.

- 하위 세션 호스트 검수: 현재 후보 선택기는 부모를 호스트와 세션 ID의 쌍으로 확인한다. 명시한 부모 호스트가 없으면 자식 소유 호스트에서만 찾는다. 같은 ID를 두 호스트에서 둔 격리 시험에 호스트 라벨 제거·동일 호스트 대체 경로를 추가했고 선택기 묶음 18개 통과. 운영 데이터 변경 없음. Mini 우선 실기기 검수 전에 한결의 최신 소유 호스트·작업공간·세션 ID·부모 주소·보관/백그라운드 상태를 읽기 전용으로 비교한다. 공유 Staff와 개별 작업트리에서 각 한 명이 MacBook의 Mini 리드 목록에서도 같은 Mini 소유 세션으로 열리는지 본다. 실제 교차 호스트 부모/자식이 있을 때만 실데이터에서 그 링크를 확인한다. 저장 주소가 맞고 목록에서만 누락되면 두 UI의 로드·필터부터 확인한다. 중지됐지만 보관하지 않은 세션의 기록도 별개로 확인한다. 과거 47개는 현재 기준 아님.

- 개인 기억 회귀: 배포 기준 .22(544ffc39f)의 두 대화 교차 확인 테스트가 후보에도 있음을 확인하고 임시 데몬에서 재실행했다. 최신 후보에서 Codex의 턴 종료가 실제 압축 완료 없이도 타임라인 로딩 행을 닫고, 관리형 압축 실패·취소도 표시상 완료인 경로를 확인했다. 화면 정리는 유지하되 완료 증거가 없거나 실패·취소면 장기 기억 검토를 호출하지 않도록 수정했다. 합성 Codex 어댑터 및 실제 로컬 데몬(가짜 공급자) 격리 시험 16개 통과: 완료 전 저장 파일 없음, 두 개인 대화에서 반복된 선호만 revision 1로 한 번 저장, 반복 완료 처리 후 파일 동일, 추가 모델 턴 없음. 한 번만 나온 선호·서로 다른 선호·게스트/프로젝트 제외는 그대로 검증. 실제 공급자와 운영 환경 미접촉, 패키지 재빌드·설치 없음.

### Paseo 업스트림 기여 후보
- 0.19.1 원본 릴리스 커밋 a9a803be528e84971cfd31ea960f9bd9c1ee2c6d과 비교했다. Codex가 실제 압축 완료 알림 없이 턴을 종료할 때 로딩 행을 `completed`로 닫는 동작은 원본에도 있고 실패·중단 테스트까지 포함한다. 그 이벤트를 자동 기억 저장에 쓰는 건 Neko 고유 동작이다. 첫 기여안: “Distinguish unconfirmed Codex compaction from confirmed completion”. 업스트림만으로 성공으로 표시되는 사용자 경로를 재현한 후, 로딩은 닫되 확인된 완료와 구분하는 작은 변경만 검토한다. 일반 완료·성공/실패/취소 턴·중복/늦은 알림 회귀와 해당 UI 또는 로그를 비교한다. OpenCode의 #8765는 유사하지만 별도 공급자의 이슈이며 Codex 수정이 닫는다고 쓰지 않는다.
- (보류) 교차 호스트 하위 세션은 부모 호스트를 명시하는 게 원본 규약이다. 원본 생성·복구가 그 값을 실제 잃는 증거 전에는 PR에 올리지 않고, 로컬 후보 테스트만 유지한다. macOS 스크린샷 붙여넣기는 동일 버전·동일 환경에서 원본과 후보를 비교해 원본 단독 재현 시 별도 후보로 올린다. 시작 시 사이드바 참조 오류와 개인 기억, 아바타는 Neko 병합/고유 범위로 분리한다.
- Neko 검수가 먼저. 제출 직전 공식 main 및 중복 이슈/PR 확인 후 한 건씩, 최소 변경과 원본에서 실패하는 테스트·수정 후 결과 첨부. Neko 전용 파일·개인 세션·로그 제외. 아직 공개 이슈·PR이나 push 없음.

- 12:31 KST: 사용자 우선순위대로 업스트림 PR 보류. 네코 격리 후보에서 리드 표시 이름은 원래 세션에 두고 상태는 현재 대화 구간에서 읽게 연결. 독립 상태 아이콘, 완료/보관 접기 제목, 신규 폴더를 만들지 않는 기존 폴더 선택, 삭제된 작업폴더를 이동 대상에서 빼는 동작 복원. 폴더 선택 3, 보관 이동 6(삭제 직후 케이스 포함), 하위 세션 선택 18개 통과. 전체 앱 타입 검사 재실행 중이며 문서/패치는 새 패키지에 아직 반영 전. 하위 세션 기록 전용 경로는 아직 복원하지 않음: 원래 구현의 패널을 그대로 이식하면 보관 해제나 활성 런타임 수요가 생길 수 있어 범위를 검증한 읽기 흐름에 연결해야 함. 설치/재시작/공개하지 않음.

- 0.19.1 브랜딩 검수: 설정·링크 메뉴·스킬/플러그인 안내의 구브랜드 번역 문구를 실제 표시값에서 정리하고 에이전트 도구 안내도 Neko Agent로 맞췄다. 일반 텍스트 결과가 있는 내장 도구 카드가 예전 원시 ID를 제목에 노출하던 경로는 동작 이름을 표시하게 수정. 기존 `mcp__paseo__...`, `paseo.*`, `paseo_*` 호출 형식과 실제 `paseo` 명령, 설정 키, 데이터 경로, 업스트림 호환성 표기는 유지. 9개 언어 브랜드 시험 4개와 도구 표시 시험 15개 통과. 추가 데몬 시험 로그 brand-daemon-current 확인 필요. 검수 소스만 수정; 패키지 재빌드·설치 없음.

- 12:53 KST 예약 검수: 12:32 앱 전체 타입 검사 40개(실제 코드 6개)와 도구 브랜딩 데몬 시험 5개 통과를 확인. 보관 목록에서 선택한 부모 작업공간·보관 작업공간·에이전트 ID를 검증한 후, 저장된 대화 텍스트만 페이지 단위로 조회하는 경로를 연결했다. 이 요청은 서버에서 공급자 기록 가져오기·재시작을 건너뛰며, 기능을 알리지 않은 구 데몬에 일반 기록 요청으로 내려가지 않는다. 이 화면에는 입력/보관 해제/작업 폴더 복구 동작이 없다. 도구·첨부 렌더링, 실제 맥미니의 기록 탐색은 여기서 검증하지 않았다. 저장 기록 모델·탭·프로바이더 그룹·문서 프레임 단위 시험 22개 통과. 답변 편집의 비활성 안내 접근성과 UI 모의 시험 18개 통과, 실제 수정 저장/네이티브 공급자 인계는 아직 미구현·미검증. 최신 앱 타입 검사(history-app-types), 데몬 회귀(history-daemon), 구버전 호환(history-client-compat), 전체 UI 묶음(history-answer-ui) 결과 확인 필요. 설치·서명·PR·삭제 없음.

- 전체 답변/스트림 UI 합성 실행: 24개 중 22 통과, 2 실패. 긴 응답 아래 아바타 답변이 해당 브라우저 경로의 DOM 위치에 안 나타난 문제가 남았고, 전송 동작 접기 시험은 아이콘 로드에서 중단되어 실제 접기 검증에 못 도달. 아이콘은 격리 소스에서 번들러가 처리하는 정적 자산으로 바꿔 전송 동작 한 건 재검수 중(history-send-action-ui). UI 모의 답변 편집 18개 통과를 실제 답변 저장 지원으로 세지 않음.
- 브랜딩 설치 검수 메모: 이전 비서명 검수 패키지 자체에는 영어와 한국어 `InfoPlist.strings` 양쪽에 Neko Agent, 고양이 아이콘 파일과 표시명 정상. 그 패키지는 `sh.paseo.desktop`이고 관리 배포 검증은 `sh.paseo.local`을 요구한다. 최종 관리 서명 산출물과 각 맥의 실제 사용 경로/번들 ID/OS가 해석한 이름과 아이콘을 대조할 것. 예전 Spotlight 결과가 남으면 어느 앱 파일을 가리키는지 먼저 확인. 캐시나 운영 앱 상태 변경 없음.

### Opus 5.5 사용량과 자동 압축
- 357k / 200k (178%) 제보를 0.19.1 검수 항목으로 추가. Opus 5.5 공식 기본 컨텍스트 100만, UI 분모와 Claude Code 자동 압축 시작점은 별개. 캡처에 나온 운영 세션의 실제 적용 설정·압축 발생 여부는 아직 미확인.
- Claude 어댑터에서 Opus 5.5의 단일 메인 요청이 캐시 포함 실제 입력 20만 초과로 응답했을 때만 모순되는 20만 보고를 모델 사양 100만으로 보정한다. 세션 누적값·출력·하위 에이전트 사용량으로 보정하지 않으며, 초과 증거가 없는 20만 및 다른 런타임 한도는 존중한다. 모델 전환 시 해당 증거를 초기화한다. 기존 압축 정책이나 실행 중인 세션에는 손대지 않았다.
- 격리 SDK 이벤트 회귀 43개 통과(나머지 105개는 필터 제외): 357,000 / 1,000,000, 낮은 요청의 보고 한도 유지, 모델 전환, 압축 상태 전후 카운터 및 압축 중 추가 입력 경로 확인. 실제 Claude Code로 동일 장기 세션의 자동 압축 시작·완료를 관측한 건 아니므로 실기기 체크에 남긴다. 재패키징, 설치, 재시작 없음.
- 후속 네이티브 검수: 후보 SDK 0.3.326과 번들 Claude Code를 임시 HOME·로컬 모의 Messages API에서 실행했다. 동일 Opus 5.5의 exact modelUsage는 100만 고정이지만 1회 summary에서 기본 100만, autoCompactWindow 20만을 설정하면 압축 기준 20만으로 구분됐다. summary 추가 count-token 호출 0. 6턴 모의 공급자 시험에서 215,014 토큰에 네이티브 자동 완료 이벤트를 받은 뒤 다음 사용량 21,000 확인. 이 결과는 설치 앱 또는 제보 세션의 실제 설정 확인은 아니다. 운영 세션·정책은 그대로 두며 매 턴 조회를 추가하지 않는다.
