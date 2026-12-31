# Node.js 보안 기준과 요청 제한 검토 결과

2026년 12월 31일, 커밋 `77e7056` 기준으로 `REPORT.md`의 네 항목과 추가 권고 세 가지를 대조했다. 네 항목 모두 수정할 근거가 있었다. 운영 서버의 노출 정도는 실행 중인 Node.js 버전과 프록시 구성에 따라 달라진다.

## 항목별 판정

| 보고서 ID 끝자리 | 판정과 근거 | 적용한 변경 |
| --- | --- | --- |
| 01 | 타당. 기존 설치·시작 기준은 [10월 Brotli 수정](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases)과 [12월 보안 릴리스](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases) 이전 버전을 허용했다. | 설치, 서버 시작, 잠금 파일과 문서에 `^22.24.0 \|\| ^24.24.0 \|\| >=26.15.0`을 적용했다. 로그인·등록·MFA·패스키 등 64 KiB 인증 JSON에는 압축을 허용하지 않는다. |
| 02 | 타당. 잠금 파일의 `ws@8.23.0`은 [자문 1](https://github.com/advisories/GHSA-rx28-c24h-x234), [자문 2](https://github.com/advisories/GHSA-w7p6-25gg-jppr), [자문 3](https://github.com/advisories/GHSA-8862-65x6-997w), [자문 4](https://github.com/advisories/GHSA-25qv-j4h4-x525)의 영향 범위에 들어간다. 서버는 자체 WebSocket 구현을 사용하고 패키지나 전용 타입에 의존하는 코드가 없었다. | `ws`와 `@types/ws`를 제거했다. 그 밖의 잠금 패키지 기록은 기존 커밋과 동일하다. |
| 03 | 타당. [Express 라우팅](https://expressjs.com/en/5x/api/application/)과 NGINX 예제의 대소문자 처리 방식이 달랐다. [빈 키는 요청 제한에서 제외](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html)된다. 앱의 인증과 요청 제한은 유지된다. | 두 [map](https://nginx.org/en/docs/http/ngx_http_map_module.html)에서는 `~*`를 패턴과 붙여 한 토큰으로 썼다. [장기 요청 location](https://nginx.org/en/docs/http/ngx_http_core_module.html#location)에서는 별도 토큰으로 썼다. |
| 04 | 타당. 수정 전에는 없는 Yjs·KaTeX 파일과 제공하지 않는 lib0 경로에서 두 번째 요청도 404였다. | 시작 시 실제 파일과 유효한 별칭을 수집한다. GET·HEAD만 예외로 두고 요청마다 집합을 조회한다. lib0는 확장자 없는 모듈 URL도 지원하며 같은 이름의 디렉터리가 있으면 별칭에서 제외한다. |

01의 세부 설명에는 차이가 있다. 현재 일반 JSON과 폼 파서는 인증 정보 확인 뒤 실행된다. 공개 인증 경로의 별도 JSON 파서는 그 전에 실행되며, [body-parser의 기본 설정](https://expressjs.com/en/resources/middleware/body-parser/)과 잠금 버전 2.4.0의 구현은 압축을 해제한다. 수정 후 압축된 인증 JSON에는 415, 크기를 초과한 비압축 JSON에는 413을 반환한다. 프로필·탐색 설정의 큰 요청과 정적 응답 압축 정책은 유지했다. 개별 CVE가 운영 환경에서 실제로 악용됐다는 근거는 없다.

## 추가 권고와 배포 영향

- **Mermaid**는 무결성을 확인해 직접 배포하는 번들이어서 npm 감사 대상에서 빠졌다. `npm run verify:security`가 실행하는 `npm run audit:release`에서 빌드와 같은 버전을 [OSV](https://google.github.io/osv.dev/post-v1-querybatch/)에 조회한다. 패키지 이름, 생태계와 버전만 전송한다. 자문이 있거나 판정할 수 없으면 검사를 중단한다. 실행 중인 서버는 OSV에 새로 접속하지 않는다.
- **Node.js**는 검토 당시 [코어 자문 인덱스](https://raw.githubusercontent.com/nodejs/security-wg/main/vuln/core/index.json)의 마지막 항목이 10월 수정이었다. 배포 검사는 현재 런타임에 대한 기존 자문 검사와 함께 [공식 배포 목록](https://nodejs.org/dist/index.json)의 안정판 보안 표시를 세 계열의 최소 버전과 비교한다. 어느 계열이든 최소 버전이 뒤처지거나 확인에 실패하면 검사를 중단한다. 서버 시작은 로컬 기준으로 차단하고 실행 중 백그라운드 알림은 유지한다.
- **운영 경계**는 기존 기본값을 유지했다. 추가 CORS 출처는 HTTP와 협업 WebSocket 양쪽에서 신뢰한다. 공개 진입점용 NGINX 예제는 전달받은 헤더를 [이어 붙이는 방식](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#var_proxy_add_x_forwarded_for)에서 실제 접속 IP로 덮어쓰도록 변경했다. 앞단에 로드 밸런서가 있으면 먼저 신뢰하는 프록시에서 실제 IP를 복원해야 한다. 사설 IP 허용, GeoIP 제공자와 북마크 외부 조회 설정은 [배포 지침](../../../deploy/README.ko.md)에 정리했다.

## 검증 범위

- Windows의 Node.js 24.18.1과 npm 11.16.0에서 새 설치 기준이 `npm ci --dry-run`을 거부했고 배포 검사도 같은 런타임을 거부했다. 잠금 파일 레지스트리 검사와 루트 의존성 대조가 통과했다. `npm ls --package-lock-only --all ws @types/ws`는 빈 트리를 반환했다.
- 격리한 복사본에서 수정 전 정적 경로 5건이 기대한 제한에 도달하지 못했다. 수정 후 경로 예외, 404와 429, 인증 JSON, 프록시 패턴, 버전 경계, 모의 보안 피드, 협업과 WebSocket 등을 포함한 Node 테스트 198건과 Vitest 21개 파일 232건이 통과했다. 정적 보안 검사와 협업 검사도 통과했다. NGINX는 설정의 패턴과 적용 대상을 검사했다.
- npm 레지스트리 DNS 조회가 실패해 전체 `npm run verify:security`는 npm 감사에서, `npm run build`는 Mermaid 다운로드에서 중단됐다. 잠금 버전을 모두 설치할 수 없어 별도 복사본에서 로컬 캐시의 `@simplewebauthn/server@13.3.3`과 일부 다른 전이 의존성을 사용했다. TypeScript 검사에서 14.1.0 API와 관련된 오류 5건이 수정 전후 동일했다.
- 실제 운영 인스턴스, MariaDB, 브라우저, 하드웨어 패스키, NGINX 프로세스와 실시간 OSV 응답은 검증하지 않았다. 배포 전 지원 런타임과 네트워크가 있는 환경에서 잠금 파일대로 설치하고 감사·빌드·테스트를 완료해야 한다. 예제를 적용하는 경우 실제 인증서와 함께 `nginx -t`도 확인한다.
