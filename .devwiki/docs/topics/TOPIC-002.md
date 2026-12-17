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
- 파일 목록은 `src/core/code/files.ts`가 만든다. 설정 `exclude`와 `.gitignore`를 따른다.
- 추출 규칙이 바뀌면 `EXTRACTOR_VERSION`이 올라가고, 다음 전체 스캔에서 코드 파일을 모두 다시 파싱한다.

## 파싱

tree-sitter(WASM, `src/core/code/parser.ts`)로 TypeScript·TSX·JavaScript만 파싱한다(`src/core/code/lang.ts`). 다른 언어는 언어 이름과 해시만 기록해 파일 단위 연결은 되지만 심볼 연결은 안 된다. 심볼(클래스·함수·메서드 등)은 `src/core/code/extract.ts`가 뽑고 `Class.method` 같은 정규 이름과 해시를 붙인다. 심볼 해시 덕에 파일의 다른 곳이 바뀌어도 그 심볼만 다루는 결정은 stale이 되지 않는다.

## 검색

의도 문서와 심볼은 FTS5 표(`fts_docs`, `fts_symbols`)로 찾는다(`src/core/search.ts`). 한국어 조사 때문에 낱말마다 접두 질의로 바꾼다. 임베딩 검색은 하지 않는다.

## 정한 것

- [[DEC-011]]
- [[DEC-009]]
- [[NOGO-001]]
- [[DEC-007]]
