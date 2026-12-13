# 결정 이력

## Cursor 승인

Cursor는 Paseo의 자동 검토를 기본으로 하고, 필요하면 수동 검토로 전환한다. 사용자에게 이미 허용된 경로를 같은 호출에서 반복 질문하지 않도록 하기 위한 결정이다. Cursor의 자체 Auto Review가 ACP에서 제공된다는 뜻도, 기존에 미승인인 모든 도구를 허용한다는 뜻도 아니다. 다른 모델의 승인 동작은 이 결정으로 바꾸지 않는다.

근거: [Cursor 검토 정책](../../packages/server/src/server/agent/providers/cursor-approval-review.ts), [공개된 Cursor Auto-review 설명](https://cursor.com/changelog/auto-review).

## 기억의 범위

소울은 리드의 정체성, 개인 기억은 소유자의 선호, 프로젝트 위키는 같은 프로젝트에서 재사용할 작업 판단과 근거를 다룬다. 프로젝트 위키를 도입해도 개인 기억 저장 방식을 바꾸거나, 프로젝트 리드에게 개인 기억을 넘기지 않는다.

근거: [리드 프로필과 프로젝트 회고](../lead-agent-profile.md#project-retrospectives-and-memory), [개인 기억 설계](../neko-personal-memory.md).
