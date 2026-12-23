---
id: TOPIC-002
type: topic
status: accepted
title: 코드 인덱스
parent: TOPIC-001
created_at: 2026-12-18
covers:
  - test/core/code/extract.test.ts
  - test/core/code/langdeps.test.ts
  - test/core/intent/search.test.ts
aliases:
  - 코드 색인
  - 인덱스
  - index.db
  - 심볼 인덱스
  - 인덱서
---

# 코드 인덱스

프로젝트의 파일과 심볼을 `.devwiki/index.db`에 담는다. 연결(stale 판정), 코드 페이지, 검색이 이 인덱스를 쓴다. 지워도 파일과 문서에서 다시 만든다. 다만 여기에만 담아 둔 것은 돌아오지 않는다: 승인·검토 때의 옛 글(diff와 되돌리기, [[DEC-095]]), 판을 올리기 전후의 같은 내용 묶음([[DEC-229]]), 마지막으로 읽은 설정([[DEC-208]]).

## 갱신

`src/core/code/indexer.ts#updateIndex`가 한다. 전체 스캔과, 바뀐 파일만 보는 부분 갱신(hook이 편집 직후 부름)이 있다.

- 크기와 수정 시각이 같으면 내용을 읽지 않는다. 다르면 sha1 해시를 비교한다.
- 글자 파일은 줄 끝을 LF로 맞춘 뒤 해시하고 파싱한다(`toLf`, [[DEC-198]]). git의 `ext:core.autocrlf`가 같은 커밋을 PC마다 LF나 CRLF로 풀어 놓아도 같은 내용이면 같은 해시다. 줄 끝을 맞추지 않던 판이 CRLF로 적은 검토 기록과, C·C++ 함수를 선언자만 해시하던 판의 기록은 알아보고 조용히 새 해시로 옮긴다(`crlfTargetHash`, [[DEC-231]]).
- 내용을 읽을 때 글자 파일인지(`files.text`, 앞 8000바이트에 NUL이 없으면 1)도 적는다. 소스 보기와 같은 판별(`isBinaryContent`)이고, 코드 탭의 설명 비율이 이진 파일을 뺄 때 쓴다. 스키마 v7 이전 행은 NULL이라 다음 갱신이 크기·시각이 같아도 한 번 읽어 채운다.
- 파일 목록은 `listFiles`와 `listFilesAsync`가 만든다. 설정 `exclude`와 `.gitignore`를 따른다. git 저장소가 아니면 폴더를 돌아 목록을 만들고 무시할 경로만 git에게 묻는다(`src/core/code/files.ts#listFilesAsync`, [[DEC-206]]). git 목록에는 링크도 들어오는데, 저장소 밖을 가리키는 링크는 색인하지 않는다(`realInside`). 소스 보기·검색·diff·검토 내용 담기도 같은 확인을 거쳐 저장소 밖 파일을 읽지 않는다.
- 처음 파일을 색인할 때 그 시각을 `meta.dirs_baseline`에 한 번만 적는다. 결정의 새 영역(결정 이후 생긴 디렉터리)을 가를 때, 이 시각에 이미 있던 디렉터리는 옛 영역으로 본다(스키마 v9가 기존 색인을 `dirs`의 가장 이른 발견 시각으로 채움, [[DEC-084]]).
- 색인할 때마다 그때 쓴 제외 목록(설정 `exclude`와 파일 폴백의 지시 파일)을 `meta.index_exclude`에 적는다. 연결 판정이 색인에 없는 파일을 지워진 것과 제외된 것으로 가르는 데 쓴다(`isIndexExcluded`, [[DEC-147]]).
- 추출 규칙이 바뀌면 `EXTRACTOR_VERSION`이 올라가고, 다음 전체 스캔에서 코드 파일을 모두 다시 파싱한다. 내용이 그대로면 옛 해시와 새 해시를 같은 내용으로 남겨, 검토한 연결이 다시 볼 것이 되지 않는다(`keepSameContent`, [[DEC-229]]). 업데이트 전부터 떠 있던 옛 판이 옛 규칙으로 고쳐 쓴 파일은 다음 갱신이 그 파일만 다시 읽는다(`rewrittenByOlder`). 규칙이 섞인 동안에는 검토 기록의 기준점을 옮기거나 정리하지 않는다.
- 언어 지원이 새로 생긴 파일(전에 파싱하지 않고 이름만 기록한 파일)은 추출기 버전이 같아도 다시 파싱한다. 새 언어를 더해도 내용이 그대로인 파일에 심볼이 생기게 하려는 것이다.
- 파싱할 때 같은 트리에서 import 대상(소스에 적힌 그대로)도 `imports` 표에 담는다(4판부터, Java·C#·C·C++ import는 5판부터, 지금 `EXTRACTOR_VERSION` 7). 어느 파일로 풀리는지는 파일 목록에 달려 조회할 때 푼다([[DEC-098]]). Rust는 `ext:use` 없이 쓴 `ext:crate::` 경로도 담는다. `ext:names` 열에는 옛 판이 담았을 대상을 다를 때만 적어, 옛 구조 연결의 기준점을 알아본다([[DEC-218]]).

## 견고성

여러 프로세스(GUI 서버·MCP·hook)가 같은 색인을 쓰고, 저장소에는 서브모듈·큰 파일·잠긴 파일이 섞여 있다. 그래도 색인이 통째로 멈추거나 같은 파일이 두 번 들어가지 않게 한다.

- 경로를 지정한 갱신(hook)은 받은 경로를 디스크의 대소문자로 바꾼다. 대소문자를 가리지 않는 파일 시스템에서 AI가 다른 대소문자로 부른 경로가 같은 파일의 두 번째 행이 되지 않게 한다([[DEC-100]]). 파서 로드 실패는 기억하지 않아, 문법 파일을 되살리면 다음 갱신이 다시 시도한다.
- 파일 하나 때문에 전체 갱신이 멈추지 않는다([[DEC-097]]). 목록에 섞여 온 디렉터리(서브모듈)는 없는 파일처럼 다룬다. 20MiB(`INDEX_MAX_BYTES`)를 넘는 파일은 읽지 않고 크기·수정 시각을 해시 대신 적는다(글자 파일 아님, 파싱 안 함). 다른 프로그램이 잠가 읽지 못한 파일은 기존 기록을 두고 건너뛴 뒤 `devwiki update`가 알린다(`update.unreadable`).
- git 저장소가 아니거나 git이 실패해 폴더를 직접 도는 경우, 읽을 수 없는 하위 폴더(권한·docker 볼륨 등)는 건너뛴다. 루트를 못 읽을 때만 실패한다(`src/core/code/files.ts#listFiles`, [[DEC-097]]).
- 오래 떠 있는 MCP·GUI 서버는 갱신할 때마다 설정 파일의 시각·크기를 보고, 바뀌었으면 다시 읽는다(`src/core/api.ts#syncConfig`). 읽지 못하면 마지막 설정으로 계속 돌고, MCP 결과, hook(세션에 한 번), GUI의 상태 경고가 같은 글로 고칠 곳을 알린다(`configErrorNotice`, [[DEC-208]]). 다른 프로세스가 추적 해제한 폴더를 옛 exclude로 다시 색인하지 않기 위해서다. exclude 앞의 `./`는 읽을 때 뗀다([[DEC-159]]).
- index.db를 처음 열 때 `src/core/db/schema.ts#migrate`가 스키마를 올린다. 최신이면 잠금 없이 끝내고, 아니면 단계마다 쓰기 잠금을 잡은 뒤 버전을 다시 읽는다. GUI·MCP·hook이 새 인덱스를 동시에 열어도 같은 단계를 두 번 돌리지 않게 하려는 것이다. 더 새 판이 이미 올려 놓았으면 이 판의 색인(`ownIndexFile`)을 곁에 따로 두고, 새 색인에서 아는 표를 옮겨 채운다(`src/core/db/open.ts#openIndex`, [[DEC-232]]).
- 전체 확인을 마치면 따로 둔 색인에만 있던 기록을 지금 색인으로 옮기고, 이제 쓰지 않는 것을 지운다(`mergeOwnIndexes`). 추출 규칙이 다른 판의 해시는 같은 내용일 때만 잇는다(`pairSameContent`). git이 작업 트리를 바꾸는 중이면 다음으로 미룬다.
- 파일 하나를 읽는 CPU 시간에 한도가 있다(`readLimit`, 최대 8초 `READ_MS_MAX`, [[DEC-225]]). 넘으면 심볼 없이 "일부만 파싱"으로 둔다. 파서가 죽으면 새로 띄워 그 파일만 건너뛴다(`parserDied`). 구문 트리를 거슬러 오르는 반복문은 한 걸음마다 `outOfTime`을 본다.
- glob은 모두 `src/core/code/glob.ts`의 `globMatches`로 맞춘다. 펼치거나 되짚는 데 오래 걸릴 glob은 맞지 않는 것으로 보고 고칠 곳을 알린다(`isHeavyGlob`).
- DevWiki가 만들지 않은 뷰나 트리거가 든 색인은 열지 않는다(`plantedSchema`).

## 파싱

언어별 처리는 언어마다 모듈 하나에 모으고(`src/core/code/languages/`, [[DEC-057]]), 심볼과 import 자리는 tree-sitter 쿼리로 뽑는다([[DEC-089]]). 언어가 늘어도 언어마다 추출 코드를 쓰지 않으려는 것이다. LSP 같은 의미 엔진은 언어마다 설치가 필요하고 처음 색인이 느려, hook마다 색인을 갱신하는 DevWiki와 맞지 않는다.

- **언어 모듈과 목록:** 모듈은 확장자, 문법(npm 패키지와 wasm), 심볼 추출기, "쓰인 곳" 찾기의 이름 노드 종류와 언어 묶음(group, [[DEC-059]]), 의존 관계용 import 읽기·해석(`deps`, [[DEC-098]])을 담고 목록(`src/core/code/languages/index.ts`)에 한 줄로 오른다. 확장자 판정(`src/core/code/lang.ts`), 파서(`src/core/code/parser.ts`), 문법 복사(`scripts/copy-grammars.mjs`)는 이 목록만 읽는다.
- **쿼리 엔진:** `src/core/code/languages/query.ts`가 쿼리 캡처(`@definition.<종류>`, `@name`, `@owner`, `@exported`·`@private`, `@signature`·`@body`, `@import`)를 심볼과 import로 바꾼다. 같은 이름을 여러 패턴이 잡으면 앞 패턴이 이긴다. 쿼리로 못 하는 예외만 모듈의 짧은 함수로 둔다(Rust `#[macro_export]`·impl 타입 이름, Python `__all__`). 문서 주석 꼴은 `src/core/code/languages/docs.ts`에서 고른다.
- **뽑는 기준:** 최상위 선언과 클래스·impl·trait 멤버만 뽑는다. 이름은 `Class.method`, Rust는 `Type::method`다([[DEC-053]]). 심볼 해시 덕에 파일의 다른 곳이 바뀌어도 그 심볼만 다루는 결정은 stale이 되지 않는다.
- **상수와 데코레이터:** 변수는 export된 것만 뽑되, 문서가 값을 인용할 수 있게 비공개 상수도 넣는다: Rust는 비공개 const·static 모두, TypeScript·Python은 대문자 상수꼴(`MAX_SIZE`)만([[DEC-081]]). 데코레이터가 바뀌어도 stale이 된다: Python은 선언 범위에 들고, Rust 속성과 TypeScript 데코레이터는 따로 해시해 붙인다(`decoratedHash`). 뜻이 바뀌지 않는 속성(allow·inline·doc 등)과 줄 나눔은 뺀다.
- **못 읽는 문법:** tree-sitter-rust(0.24.0, npm 최신)는 `T`가 사용자 타입일 때 `x as T <= y`·`x as T < y`의 `<`를 제네릭 시작으로 읽어 오류로 본다(`u32` 같은 원시 타입이나 `>=`, 괄호로 감싼 `(x as T) <= y`는 정상). 그런 줄이 있는 파일은 partial로 보이지만, 오류가 `<` 한 글자에 갇혀 심볼은 빠지지 않는다(CivilSim `ext:food.rs`·`ext:mod.rs`에서 괄호 판과 심볼 수가 같음을 확인).
- **고쳐 읽는 Kotlin:** tree-sitter-kotlin(1.1.0)은 가드가 든 when, context, `$$` 문자열, 한 줄 몸체를 만나면 뒤 선언까지 삼킨다. 오류가 난 파일만 길이가 같은 읽히는 글로 바꿔 다시 읽고, 못 읽은 자리가 줄 때만 쓴다(`repairKotlin`). 해시와 시그니처는 원문이다. 문법 패키지를 올리면 필요 없어진 것을 뺀다.
- **고쳐 읽는 C·C++:** 문법은 `ext:#if`의 두 갈래를 모두 읽어, 갈래마다 따로 연 괄호에서 짝을 잃고 뒤의 함수를 삼킨다. 오류가 난 파일만 첫 갈래의 괄호를 남기고 다른 갈래의 짝 없는 괄호를 지워 다시 읽는다(`repairBranches`, [[DEC-231]]). 그래도 앞 함수가 삼킨 정의는 따로 뽑는다(`isSwallowed`).
- **못 읽은 줄 찾기:** 못 읽은 줄은 색인에 저장하지 않고, 코드 화면을 열 때 다시 파싱해 `errorLines`(`src/core/code/parser.ts`)로 찾는다.

## 언어 지원

언어마다 뽑는 깊이가 다르다. 공개 여부를 아는 언어(자체 쿼리 언어와 C#)만 설명 작업의 자동 선별이 고른다.

- **정식 지원 (자체 쿼리 `queries/<이름>.scm`):** TypeScript·TSX(`queries/typescript.scm` + `queries/ecmascript.scm`, JS 문법에는 TS 전용 노드가 없어 둘로 나눔), JavaScript(`queries/ecmascript.scm`), Rust(`queries/rust.scm`), Python(`queries/python.scm`), Go(`queries/go.scm`), Kotlin(`queries/kotlin.scm`, `.kt` `.kts`), Java(`queries/java.scm`, [[DEC-211]]). 공개 여부·시그니처·문서 주석까지 뽑는다. 쿼리로 옮길 때 DevWiki·CivilSim 사본의 242개 파일에서 심볼 5,715개와 import 2,936개가 옛 추출기 결과와 같았다.
- **Go·Kotlin 공개 여부와 문서:** Go는 첫 글자가 대문자면 공개이고(메서드는 타입 이름도 대문자여야), 바로 위 `//` 줄을 문서로 붙인다(`goDocBefore`). Kotlin은 private·internal·protected가 없으면 공개이고 KDoc을 문서로 붙이며, package 선언은 비공개 module 심볼로 남긴다.
- **Java·Kotlin의 이름:** 클래스 안의 대문자 상수와 `const val`도 뽑는다. Kotlin의 중첩 타입은 품은 타입을 모두 적고(`ext:HomeState.Success.render`), Java는 가장 가까운 타입 하나만 적는다(`ext:Inner.run`). 함수 안이나 익명 클래스의 것, 못 읽은 자리에서 품은 타입을 모르는 것은 버린다.
- **기본 지원 (문법 패키지의 tags.scm, `basic`):** C#·C++(`.cpp` `.cc` `.cxx` `.hpp` `.hh` `.hxx` `.h`)·C(`.c`). 클래스 안 정의는 `Class.name`, 함수 안 정의는 버린다. 문서 주석은 셋 다 읽고(`doxygenBefore`, `xmlDocBefore`), 공개 여부는 C#만 안다. C·C++는 모두 비공개라 디렉터리 단위 설명 요청이 고르지 않는다([[DEC-217]]). C·C++ 함수의 범위는 반환 타입부터 본문 끝까지로 넓힌다(`declarationOf`). 클래스 밖에서 정의한 함수는 `ext:Class.method`가 되고, 소멸자·연산자·템플릿 소속은 `queries/cpp.scm`이 더한다. tags.scm은 `scripts/copy-grammars.mjs`가 `grammars/<언어>.tags.scm`으로 복사한다. `.h`는 C++ 문법으로 읽는다.
- **보충 쿼리:** 기본 지원 언어도 `queries/<이름>.scm`을 tags.scm 뒤에 이어 붙인다(`queries/csharp.scm`·`queries/c.scm`·`queries/cpp.scm`·`queries/include.scm`). using·#include 자리와 함께 C·C++의 상수·값 있는 매크로·별칭·union, C#의 enum·struct·record·생성자·상수·내용 있는 프로퍼티를 더한다. 클래스 이름 앞의 내보내기 매크로와 선언 앞에 홀로 선 매크로 줄, `ext:UMETA(…)`는 파싱할 때만 가린다(`maskExportMacros`).
- **헤더와 바깥 namespace:** 헤더의 원형과 본문은 한 심볼로 보고(`declarationPairs`), 건너 include한 헤더와 C#의 바깥 namespace도 보이는 파일로 친다(`reachableFiles`). 클래스 멤버는 그 클래스 이름이 나올 때만 확인된 것이다.
- **이름만 기록:** 문법이 없는 언어(markdown·json·yaml·css·html)는 언어 이름과 해시만 기록해 파일 단위로 연결한다. JSON만 최상위 키를 따로 뽑아(`jsonKeys`) `ext:package.json#scripts`처럼 키 하나에도 연결할 수 있다([[DEC-212]]). 키가 200개(`KEYS_MAX`)나 1MB(`TEXT_MAX`)를 넘는 파일은 데이터로 보고 뽑지 않는다. 키는 심볼 검색이나 설명 작업에는 들지 않는다.

## 패키지

모노레포의 패키지(워크스페이스 멤버)를 알아야 `@acme/core`·`use engine::sim` 같은 import가 저장소 안 파일로 풀리고, 패키지 사이 의존을 보일 수 있다([[DEC-117]], 화면·AI는 [[DEC-118]]).

- **인식 훅:** 언어 모듈의 `packages`(`PackageSupport`)가 manifest를 읽는다. npm은 `src/core/code/languages/npm.ts#npmPackages`(TypeScript·TSX·JavaScript가 같이 씀), Cargo는 `src/core/code/languages/cargo.ts#cargoPackages`, Go는 `goPackages`(go.mod마다 모듈 하나, 진입점 없음). `src/core/code/packages.ts#readPackages`는 생태계별로 한 번씩 부르고 모을 뿐이다.
- **npm:** 루트 `package.json`의 `workspaces`와 `pnpm-workspace.yaml`의 glob(`!` 제외)으로 멤버를 고른다. 진입점은 `source`·`types`·`exports`·`module`·`main` 순, 그 뒤 `dist/x`→`src/x`로 바꾼 후보, 마지막으로 `src/index`·`index`. `exports` 하위 경로와 `*` 패턴도 읽는다.
- **tsconfig 별칭:** 폴더의 `ext:tsconfig.json`이나 `ext:jsconfig.json`에서 시작해 `baseUrl`·`paths`를 상대 경로 `extends`(배열도)를 따라 읽는다(주석·꼬리 쉼표 허용). 이름이 다른 설정은 여기서 가리킬 때만 읽는다. 스스로 정한 것이 없고 references만 있으면 같은 폴더의 가리키는 설정에서 찾고, `baseUrl`만 있어도 그 폴더에서 찾는다. 파일에서 가장 가까운 설정 하나를 쓰고, 고정 앞부분이 가장 긴 패턴이 이긴다.
- **Cargo:** TOML은 `smol-toml`로 읽는다. `[workspace] members/exclude`, `version.workspace = true` 같은 상속, 의존의 `package = ...` 이름 바꾸기를 반영한다. 진입점은 `lib.path`(없으면 `src/lib.rs`), 그다음 `src/main.rs`. npm과 Cargo 모두 루트에 manifest가 없으면 가장 위의 것을 읽는다(`topManifests`).
- **해석 순서:** JS·TS는 상대 경로 → `ext:package.json`의 `ext:#` 이름 → 별칭 → 패키지 이름(`src/core/code/languages/npm.ts#resolveEcma`). Rust는 `crate::`·`super::`가 안 풀리면 크레이트 이름으로 패키지를 찾아 그 진입점에서 모듈을 따라간다(`src/core/code/languages/rust.ts#resolveCratePath`). Python은 폴더마다 `ext:src/`도 보고, 다른 프로젝트의 패키지는 하나로 정해질 때만 잇는다(`resolveProjectPackage`). 해석에 필요한 것은 `resolveContext`가 묶어 넘긴다.
- **패키지 단위 import ([[DEC-124]]):** 패키지를 가리키는 import는 그 패키지 파일 전부로 푼다(`resolveTargets`). Java·Kotlin·C#은 파일이 선언한 package·namespace로(`resolveDeclared`. Java·Kotlin은 그 이름을 정의한 파일이 없으면 저장소 밖으로 본다), Go는 go.mod 모듈 경로와 디렉터리로(`resolveGoImport`), C·C++는 이 파일 기준 경로 다음 경로 꼬리로(`resolveInclude`) 찾는다. Java·Kotlin은 묶음 `jvm`, C·C++는 `c-family`로 서로 잇는다. 같은 패키지 파일끼리는 import 없이 써도 쓰인 곳에서 확인된 것이다([[DEC-125]]).
- **저장:** 패키지 목록은 색인 `meta.packages`(JSON)와 `meta.packages_version`에 둔다. 전체 색인, 판 바뀜, manifest가 바뀌거나 지워진 갱신에서만 다시 읽는다(`needsPackageRefresh`). 표 스키마는 그대로라 옛 고정본이 쓰기를 거부당하지 않는다([[DEC-114]]).
- **실패:** manifest 하나를 못 읽으면 그 패키지만 빠지고, 경로와 첫 줄 메시지를 `devwiki update`(`update.manifestErrors`)·`wiki_packages`·코드 탭이 알린다.

## 테스트

- **언어별 추출:** `test/core/code/extract.test.ts`가 언어마다 심볼 이름·종류·공개 여부·문서 주석·시그니처·import 자리를 본다. Go·Kotlin·Java 정식 지원, C#·C·C++ 보충 쿼리(점 이름과 중첩 namespace, enum·struct·record, 상수·매크로·별칭, 클래스 밖 정의, 내보내기 매크로), C#의 공개 여부와 세 언어의 문서 주석, Kotlin과 C·C++ 고쳐 읽기(`#if` 갈래, 앞뒤 매크로, 삼켜진 함수)도 여기서 본다. 실행: `node --test test/core/code/extract.test.ts`.
- **언어별 import 해석:** `test/core/code/langdeps.test.ts`가 임시 저장소를 만들어 색인한 뒤 Go(모듈 경로→디렉터리 파일 전부, `_test.go` 제외, go.mod 패키지), Java·Kotlin(선언 package, 와일드카드, 서로 import, 정의한 파일이 없으면 저장소 밖), C#(using·using static·별칭, 바깥 namespace), C·C++(#include 찾는 순서, 똑같이 먼 후보는 고르지 않음, 건너 include한 헤더)의 의존 대상과 같은 패키지 쓰임의 확인 표시, 자기 멤버 먼저와 Go의 쓰인 자리 규칙을 본다. 실행: `node --test test/core/code/langdeps.test.ts`.
- **문서·용어 검색:** `test/core/intent/search.test.ts`가 픽스처 위키에서 붙여 쓴 말 안쪽·두 글자 낱말·일부 낱말 일치와 순서, 용어로 넓히기(`hash`가 더 긴 이름 안에서 맞지 않음), 주제·자료의 검색 별칭(다른 종류는 거절·경고), 용어의 다른 말만 바꾸기, 영문 경계 일치(`cap`·`es`)와 검색어 전체가 제목에 든 문서의 순서, 조사·띄어쓰기·붙여 쓴 말, 드문 낱말이 앞인지, 짧은 검색어에서 긴 주제 페이지가 밀리지 않는지, 연결한 코드 이름으로 찾기를 본다. 실행: `node --test test/core/intent/search.test.ts`.
- **프로젝트 배치:** `test/core/code/layouts.test.ts`가 tsconfig references, 루트에 manifest가 없는 저장소, Python의 `ext:src/` 배치처럼 흔한 배치의 import가 저장소 안 파일로 풀리는지, 바깥 패키지를 안의 것으로 잘못 풀지 않는지, 프로젝트가 많아도 다시 찾지 않는지 본다. 실행: `node --test test/core/code/layouts.test.ts`.

## 검색

의도 문서는 `intent_docs`의 제목·검색 별칭(`aliases`, 주제·자료만)·본문을 읽어 비교한다(`searchDocs`, [[DEC-210]]). 문서는 많아야 수백 개라 색인 없이 표를 읽는다. `fts_docs`는 옛 판 검색이 읽어서 계속 채운다. 임베딩 검색은 하지 않는다([[NOGO-001]]).

- **낱말 나누기:** 띄어쓰기뿐 아니라 괄호·따옴표·쉼표에서도 가른다(`queryWords`). 일부 낱말만 맞아도 보인다.
- **한글:** 붙여 쓴 말 안쪽("데이터전처리"의 "전처리")과 두 글자 낱말도 맞는다. 검색어에 붙은 조사와 흔한 어미는 떼어 보고, 띄어쓰기만 다른 말도 맞는다(`matchWord`). 위키 어디에도 없는 붙여 쓴 말은 둘로 가른다(`splitJoined`).
- **영문:** 낱말 경계(띄어쓰기·camelCase 조각)로 맞은 것을 앞에 두고, 두 글자 이하 영문은 낱말 통째로만 맞는다(`matchText`).
- **용어와 연결:** 낱말이 용어의 말·다른 말이면 그 코드 이름을 쓴 문서도 맞고(`via`), 문서가 연결한 파일·심볼 이름과 통째로 같아도 맞는다(`coverNamed`). 용어집 자체는 `searchGlossary`가 찾는다.
- **순서:** 대체·거절된 문서를 뒤로 보내고, 검색어 전체가 제목·별칭에 통째로 든 문서를 앞에 둔다. 그다음은 낱말이 하나면 일치의 질과 자리 → 횟수, 둘 이상이면 낱말마다 드문 정도(`rarity`)와 맞은 양(`saturate`)을 곱해 더한 값이다.
- **번호:** 검색어 전체가 문서 번호면(`DEC-185`, `dec 185`, 앞의 0을 뺀 `DEC-44`, 앞부분만 친 `DEC-18`) 제목·별칭에 그 말이 통째로 든 문서 다음에 번호 순으로 보인다(`idMatch`). 대체·거절된 문서는 번호로 찾아도 뒤에 오지만 개수 제한에 잘리지는 않는다.
- **요청·보고서:** 번호나 제목으로 찾는다(`searchRecords`, GUI 검색창만).
- **코드:** 이름으로만 찾는다(`searchCode`, `경로#심볼` 표기도 받는다). 심볼 이름과 파일 경로에 낱말이 모두 부분 일치하는 것을, 이름이 첫 낱말로 시작하는 심볼, export된 것, 짧은 이름 순으로 준다. camelCase 이름 중간(`Stale`)도 맞아야 해서 FTS 접두 질의 대신 LIKE를 쓴다. `fts_symbols`는 아직 채우지 않는다. 끊긴 연결 후보(`similarTargets`)는 `.`과 `::` 모두 마지막 조각으로 비교한다.

결과의 본문 미리보기(`snippetOf`)는 찾은 낱말이 가장 여럿 모인 자리를 고르고 그 안의 낱말을 모두 표시한다. 제목 줄은 빼고, 기각된 대안 절은 다른 곳에 맞은 자리가 없을 때만 쓴다. 버린 방안이 그 문서의 규칙처럼 읽히지 않게 하기 위해서다.

## 정한 것

- [[DEC-210]]
- [[DEC-152]]
- [[DEC-011]]
- [[DEC-009]]
- [[NOGO-001]]
- [[DEC-007]]
