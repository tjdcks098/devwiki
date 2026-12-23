; Rust 심볼과 import 자리 (DEC-089, 캡처 규칙은 src/core/code/languages/query.ts).
; 최상위 항목과 impl·trait 안의 함수만 뽑는다. 함수 안의 지역 항목과 인라인 mod 안은 뽑지 않는다 (mod는 모듈 하나로만 남긴다).
; 이름은 Rust 표기대로 'Type::method'다. 'pub', 'pub(crate)' 등 가시성이 붙었으면 공개로 본다.
; 비공개 const·static도 남긴다: 문서가 값을 인용한 상수(`CAMP_RANGE`)를 연결하려면 공개 여부와 상관없이 색인에 있어야 한다.

(source_file
  [
    (function_item (visibility_modifier)? @exported name: (identifier) @name)
    (function_signature_item (visibility_modifier)? @exported name: (identifier) @name)
  ] @definition.function)

(source_file
  [
    (struct_item (visibility_modifier)? @exported name: (_) @name)
    (union_item (visibility_modifier)? @exported name: (_) @name)
  ] @definition.struct)

(source_file (enum_item (visibility_modifier)? @exported name: (_) @name) @definition.enum)

(source_file (trait_item (visibility_modifier)? @exported name: (_) @name) @definition.trait)

; 'mod x;'는 다른 파일을 가리키는 선언일 뿐이라 남기지 않는다
(source_file (mod_item (visibility_modifier)? @exported name: (_) @name body: (_)) @definition.module)

; 타입 별칭은 오른쪽이 내용이다
((source_file (type_item (visibility_modifier)? @exported name: (_) @name) @definition.type)
  (#set! signature "text") (#set! trim ";"))

; 상수는 첫 줄만 (값이 길 수 있다)
((source_file
  [
    (const_item (visibility_modifier)? @exported name: (_) @name)
    (static_item (visibility_modifier)? @exported name: (_) @name)
  ] @definition.variable)
  (#set! signature "line") (#set! trim ";"))

; 공개 여부(#[macro_export])는 언어 모듈이 정한다
((source_file (macro_definition name: (_) @name) @definition.macro)
  (#set! signature "macro_rules! {name}"))

; trait 안의 함수: trait이 공개면 공개
(source_file
  (trait_item
    (visibility_modifier)? @exported
    name: (_) @owner
    body: (declaration_list
      [
        (function_item (visibility_modifier)? @exported name: (identifier) @name)
        (function_signature_item (visibility_modifier)? @exported name: (identifier) @name)
      ] @definition.method)))

; impl 블록 자체는 심볼이 아니다. trait 구현의 함수는 그 trait를 통해 밖에서 쓰므로 pub이 없어도 공개로 본다
(source_file
  (impl_item
    trait: (_) @exported
    type: (_) @owner
    body: (declaration_list
      [
        (function_item name: (identifier) @name)
        (function_signature_item name: (identifier) @name)
      ] @definition.method)))

(source_file
  (impl_item
    !trait
    type: (_) @owner
    body: (declaration_list
      [
        (function_item (visibility_modifier)? @exported name: (identifier) @name)
        (function_signature_item (visibility_modifier)? @exported name: (identifier) @name)
      ] @definition.method)))

; import 자리: use 선언(함수 안 포함), 본문 없는 mod 선언, use 없이 전체 경로로 쓴 것(crate::·super::·self::로 시작하는 것만 rust.ts가 남긴다)
(use_declaration) @import
(mod_item !body) @import
(scoped_identifier) @import
(scoped_type_identifier) @import
; 매크로 인자는 낱말로만 나뉘어, 경로의 첫 낱말에서 이어 읽는다
(token_tree [(crate) (super)] @import)
(token_repetition [(crate) (super)] @import)
