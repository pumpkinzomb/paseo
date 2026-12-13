# Paseo 프로젝트 위키

새 리드가 이전 대화를 다시 전부 읽지 않고 반복되는 프로젝트 질문에 답할 수 있도록 만든 목차다. 영구적으로 도움이 되는 사실과 이유만 저장하고, 현재 배포·작업 상태는 원본에서 다시 확인한다.

- [배포 절차](deployment.md): 검증, 서명, 설치, 실행 확인은 각각 어디까지인가?
- [결정 이력](decisions.md): 누가 왜 이 방향을 정했고, 무엇은 바꾸지 않았는가?
- [반복 버그](recurring-bugs.md): 비슷한 증상을 어디부터 구분해서 확인해야 하는가?

Paseo 리드는 같은 프로젝트에서 `read_project_memory({wiki: "index"})`로 승인된 회고의 목차, `read_project_memory({wiki: "deployment"})` 등으로 필요한 한 주제만 읽을 수 있다. 위 세 Markdown 페이지는 사람이 편집하는 레포의 기본 문서이고, 도구의 항목은 데몬이 승인된 회고에서 직접 보여 주는 별도 읽기 화면이다. 같은 항목을 두 저장소에 자동으로 복제하지 않는다. 주제와 `entryId`를 같이 조회하면 승인 날짜, 출처 ID, 어떤 결정으로 교체됐는지 확인할 수 있다. 원문은 기존 권한에서 조회한다. 원본에 접근할 수 없거나 기록이 만료됐으면 확인 불가로 남긴다.

작업자는 검증에 필요한 커밋, 테스트, 배포 기록을 결과에 붙인다. 선정된 리드는 근거를 확인한 뒤 기존 회고 검토 경로로 반영한다. 근거 없는 요약이나 전체 메시지는 위키로 옮기지 않는다. 새 결정이 기존 결정을 대체하면 이전 이력을 삭제하지 말고 대체 사실과 근거를 남긴다.

## 구현 참고 및 검증 기준

Anthropic의 [실행 노트북](https://github.com/anthropics/claude-quickstarts/blob/main/managed-agents/knowledge-wiki/distill_documents_into_knowledge_wiki.ipynb)은 자료를 추출하고, 빈틈을 조사하고, 원문과 대조한 뒤 단일 정리 단계에서 색인을 재구성한다. [분석 검증 프롬프트](https://github.com/anthropics/claude-quickstarts/blob/main/managed-agents/knowledge-wiki/prompts/analyzer_system.md)와 [정리 프롬프트](https://github.com/anthropics/claude-quickstarts/blob/main/managed-agents/knowledge-wiki/prompts/organizer_system.md)는 충돌과 이전 값을 근거와 함께 보존한다.

Paseo 파일럿은 이미 있는 결과 보고·회고·승인을 이 흐름으로 재사용한다. 여러 에이전트가 위키 파일을 동시에 덮어쓰지 않도록 승인된 저장소에서 목차와 주제 페이지를 계산한다. 자료 전체를 새로 가져오는 파이프라인이나 별도 Claude 세션은 도입하지 않는다.

효용을 검증할 때는 같은 질문과 모델에서 기존 검색과 위키 경로를 비교한다. 배포 완료 기준, Cursor 승인 범위, 교체된 결정, 그리고 원본에 답이 없는 질문을 섞는다. 최신 결론과 원본 인용이 맞는지 먼저 채점하고, 읽은 분량·도구 횟수·시간·입력 토큰을 비교한다. 공개 예제의 비용을 이 프로젝트의 절감치로 쓰지 않는다.
