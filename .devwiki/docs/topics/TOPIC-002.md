---
id: TOPIC-002
type: topic
status: accepted
title: 코드 인덱스
parent: TOPIC-001
created_at: 2026-12-18
---

# 코드 인덱스

프로젝트의 파일과 심볼을 `.devwiki/index.db`에 담는다. 연결(stale 판정), 코드 페이지, 검색이 이 인덱스를 쓴다. 지우고 다시 만들어도 잃는 것이 없다.

## 갱신

`src/core/code/indexer.ts#updateIndex`가 한다. 전체 스캔과, 바뀐 파일만 보는 부분 갱신(hook이 편집 직후 부름)이 있다.

- 크기와 수정 시각이 같으면 내용을 읽지 않는다. 다르면 sha1 해시를 비교한다.
- 내용을 읽을 때 글자 파일인지(`files.text`, 앞 8000바이트에 NUL이 없으면 1)도 적는다. 소스 보기와 같은 판별(`isBinaryContent`)이고, 코드 탭의 설명 비율이 이진 파일을 뺄 때 쓴다. 스키마 v7 이전 행은 NULL이라 다음 갱신이 크기·시각이 같아도 한 번 읽어 채운다.
- 파일 목록은 `src/core/code/files.ts`가 만든다. 설정 `exclude`와 `.gitignore`를 따른다. git 목록에는 링크도 들어오는데, 저장소 밖을 가리키는 링크는 색인하지 않는다(`realInside`). 소스 보기·검색·diff·검토 내용 담기도 같은 확인을 거쳐 저장소 밖 파일을 읽지 않는다.
- 처음 파일을 색인할 때 그 시각을 `meta.dirs_baseline`에 한 번만 적는다. 결정의 새 영역(결정 이후 생긴 디렉터리)을 가를 때, 이 시각에 이미 있던 디렉터리는 옛 영역으로 본다(스키마 v9가 기존 색인을 `dirs`의 가장 이른 발견 시각으로 채움, [[DEC-084]] 제안).
- 추출 규칙이 바뀌면 `EXTRACTOR_VERSION`이 올라가고, 다음 전체 스캔에서 코드 파일을 모두 다시 파싱한다.

## 파싱

언어별 처리는 언어마다 모듈 하나에 모은다(`src/core/code/languages/`, [[DEC-057]] 제안). 모듈은 확장자, tree-sitter 문법(npm 패키지와 wasm 파일), 심볼 추출기, 코드 화면의 "쓰인 곳" 찾기에 쓸 이름 노드 종류와 서로 부를 수 있는 언어 묶음(group, [[DEC-059]]), 파일 사이 의존 관계용 import 읽기·해석(`deps`, [[DEC-060]])을 담고, 목록(`languages/index.ts`)에 한 줄로 올린다. 확장자 판정(`src/core/code/lang.ts`), 파서(WASM, `src/core/code/parser.ts`), 문법 복사(`scripts/copy-grammars.mjs`)는 이 목록만 읽는다. 지금 TypeScript·TSX·JavaScript(`languages/typescript.ts`, 추출기 하나에 문법만 셋)와 Rust(`languages/rust.ts`)를 파싱한다. 문법이 없는 언어(markdown·python 등)는 이름만 올려 언어 이름과 해시를 기록하므로 파일 단위 연결은 되지만 심볼 연결은 안 된다. 심볼(클래스·함수·메서드 등)에는 `Class.method` 같은 정규 이름과 해시를 붙이고, 공통 도구(해시·시그니처 자르기)와 추출 규칙 버전은 `src/core/code/extract.ts`에 있다. Rust는 TypeScript와 같은 기준으로 뽑되 이름은 Rust 표기(`Type::method`, struct·trait·module·macro 종류 포함)를 따른다([[DEC-053]]). tree-sitter-rust는 `x as T <= y`를 오류로 읽어 그런 줄이 있는 파일은 partial로 보이지만, 오류가 함수 본문 안에 갇혀 심볼은 빠지지 않는다. 변수는 export된 것만 뽑되, 문서가 값을 인용할 수 있게 비공개 상수도 넣는다: Rust는 비공개 const·static 모두, TypeScript는 대문자 상수꼴 const(`MAX_SIZE`)만. 공개 여부는 `exported`로 구별한다([[DEC-081]] 제안). 심볼 해시 덕에 파일의 다른 곳이 바뀌어도 그 심볼만 다루는 결정은 stale이 되지 않는다.

## 검색

의도 문서는 FTS5 표 `fts_docs`로 찾는다(`src/core/search.ts`). 한국어 조사 때문에 낱말마다 접두 질의로 바꾼다. 문서 검색은 대체·거절된 문서를 뒤로 보내고, 그 안에서 제목에 맞은 문서를 앞에 둔다(bm25 열 가중치 제목 5, 본문 1). 코드는 이름으로만 찾는다(`searchCode`, 끊긴 연결 후보 `similarTargets`는 `.`과 `::` 모두 마지막 조각으로 비교한다): 심볼 이름(`symbols.qualified_name`)과 파일 경로에 낱말이 모두 부분 일치하는 것을, 이름이 첫 낱말로 시작하는 심볼, export된 것, 짧은 이름 순으로 준다. camelCase 이름 중간(`Stale`)도 맞아야 해서 FTS 접두 질의 대신 LIKE를 쓴다. 스키마의 `fts_symbols`는 아직 채우지 않는다. 임베딩 검색은 하지 않는다.

## 정한 것

- [[DEC-011]]
- [[DEC-009]]
- [[NOGO-001]]
- [[DEC-007]]
