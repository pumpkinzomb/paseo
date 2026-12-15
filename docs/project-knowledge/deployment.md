# 배포 절차

- 소스 리비전과 대상 호스트부터 확정한다. 진행 중인 세션과 터미널은 해당 호스트에서 확인하고, 기존 앱과 별도로 빌드를 준비한다.
- **통과 → 서명 → 설치 → 실행 확인**을 구분한다. 새 번들의 빌드 ID, 데몬 응답, 앱 창 표시, 이전 세션 ID의 보존을 확인해야 재시작 완료다.
- 교체 이후 최종 기록이 늦으면 새 번들이 이미 설치됐는지 먼저 확인한다. 적용을 반복하거나 살아 있는 데몬을 무작정 중단하지 않는다. 정확히 동일한 트랜잭션의 복구 경로를 먼저 확인한다.
- 정리는 검증 뒤에 한다. 현재 설치가 참조하는 파일과 롤백에 필요한 산출물은 남기고, 설치와 무관한 빌드 사본만 정리한다.

## 빌드 폴더와 자동 정리

- 새 등록 프로젝트 빌드는 `prepareRegisteredProjectRelease`로 시작한다. 기본 위치는 `~/workspaces/Paseo Releases/<projectId>/build-<빌드번호>-<임의값>/`이다. 등록된 외장 저장소를 쓰면 그 저장소의 릴리스 폴더에 같은 구조를 만든다.
- `provisionIsolatedProducer`는 전달받은 `producerRoot`에 독립 복제본을 만들고 그 경로를 반환한다. 검증용 프로그램은 `tmpdir`를 임시 경로로, `logDir`를 로그 경로로 사용한다. 별도의 `/private/tmp/neko-*` 작업 폴더를 만들지 않는다.
- 테스트만 할 때는 `verifyOnly({ root, logDir, tmpdir, assertCurrent })` 콜백을 넘기고 실패하면 예외를 던진다. 이 경로에서는 서명이나 배포를 시작하지 않는다.
- 각 폴더에 `build.json`과 `logs/`를 남긴다. 준비 실패, 빌드 실패, 테스트 종료 시 폐기 가능한 `work/`만 회수한다. 실행 중인 프로세스, 미반영 커밋, 수정된 소스, 별도 워크트리, 복구가 필요한 서명 결과가 있으면 보존한다.
- 배포 후에는 설치와 세션 보존을 확인하고 같은 복제본에서 [설치 마무리 절차](../installed-updater-integration.md)를 수행한다. 잠금 경합 시 최대 3분 동안 정리만 재시도한다. 새 등록 빌드가 시작되면 이전 설치와 정확히 일치하는 보류 건을 다시 확인하고, 정리 완료 증빙이 있는 복제본을 회수한다. 설치본과 롤백본은 이 작업의 대상이 아니다.

## 배포용 빌드와 origin/main 동기화

배포 큐에 등록하기 전 `queue-signed-maintenance.mjs`가 후보의 커밋과 원본 저장소의 로컬 main, GitHub 포크의 원격 main이 일치하는지 검사한다. 기본 원본 경로는 `~/workspaces/paseo`이며 다른 위치라면 `PASEO_RELEASE_REPOSITORY`에 지정한다. 임시 빌드 저장소의 origin은 배포 기준으로 사용하지 않는다. 빌드 전에도 원본에서 `git fetch origin main`을 실행하고 설치본의 커밋이 통합할 이력에 있는지 확인한다.


1. 실험용 빌드와 구분한다. 실제 배포 후보의 빌드·필수 검증이 통과하면 검증한 소스 SHA를 기록하고, 그 SHA가 로컬 `main`에 반영됐는지 확인한다.
2. `origin`이 팀이 관리하는 포크인지 확인한다. 최신 `origin/main`을 기준으로 새로 올라갈 커밋 이력에 민감정보나 비공개 파일이 없는지 점검한다. 원격과 로컬 이력이 갈라졌거나 검토가 끝나지 않았으면 푸시하지 않는다. 원격 커밋을 보존해서 통합하고 다시 검증하며, 강제 푸시로 덮지 않는다.
3. 검증한 커밋을 일반 푸시로 `origin/main`에 올린 뒤, `git ls-remote origin refs/heads/main`으로 원격 SHA가 검증한 SHA와 같은지 확인하고 배포 기록에 남긴다. 원격 푸시가 막혀 있으면 빌드나 설치 성공과 분리해 보고한다. 포크의 메이저·마이너 버전이 바뀌면 [Neko source release](../../.github/workflows/neko-source-release.yml)가 같은 원격 SHA로 `neko-vX.Y.Z` GitHub Release를 만든다. 패치·실험 빌드, 설치 파일 및 npm 배포는 자동 발행에 포함하지 않는다. GitHub에서 Latest와 태그 SHA를 확인한다.

원본: [설치 업데이트 조정 구현](../../packages/desktop/src/local-update/installed-update-coordinator.ts), [로컬 서명·유지보수 실행 진입점](../../scripts/launch-signed-maintenance-in-login-session.mjs). 실제 호스트의 현재 설치 여부는 이 문서가 아닌 해당 업데이트 기록과 실행 상태로 판단한다.
