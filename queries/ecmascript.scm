; JavaScript·TypeScript·TSX 공통 심볼과 import 자리 (DEC-089, 캡처 규칙은 src/core/code/languages/query.ts).
; 파일 최상위 선언과 클래스 멤버만 뽑는다. 함수 안의 지역 선언과 namespace 안은 뽑지 않는다:
; 목적이 "결정이 걸리는 단위"와 "사람이 구조를 훑는 단위"이기 때문이다.
; export로 감싼 선언은 감싼 노드가 선언 범위(위치·해시·문서 주석)이고 공개다.
; TypeScript는 typescript.scm이 앞에 붙는다 (같은 이름은 앞 패턴이 이긴다).

; ── 함수 값 변수 (화살표·함수 식). 아래 변수 패턴보다 앞에 둔다 ──
(program
  [
    (lexical_declaration
      (variable_declarator
        name: (identifier) @name
        value: [(arrow_function body: (_) @body) (function_expression body: (_) @body) (generator_function body: (_) @body)]) @signature)
    (variable_declaration
      (variable_declarator
        name: (identifier) @name
        value: [(arrow_function body: (_) @body) (function_expression body: (_) @body) (generator_function body: (_) @body)]) @signature)
  ] @definition.function)

(program
  (export_statement
    [
      (lexical_declaration
        (variable_declarator
          name: (identifier) @name
          value: [(arrow_function body: (_) @body) (function_expression body: (_) @body) (generator_function body: (_) @body)]) @signature)
      (variable_declaration
        (variable_declarator
          name: (identifier) @name
          value: [(arrow_function body: (_) @body) (function_expression body: (_) @body) (generator_function body: (_) @body)]) @signature)
    ]) @definition.function @exported)

; ── 함수 ──
(program
  [
    (function_declaration name: (_) @name)
    (generator_function_declaration name: (_) @name)
  ] @definition.function)

(program
  (export_statement
    [
      (function_declaration name: (_) @name)
      (generator_function_declaration name: (_) @name)
    ] @signature) @definition.function @exported)

; ── 클래스와 멤버 ──
(program (class_declaration name: (_) @name) @definition.class)

(program (export_statement (class_declaration name: (_) @name) @signature) @definition.class @exported)

; export된 클래스의 '#이름' 멤버는 클래스 밖에서 쓸 수 없어 공개가 아니다
(program
  (export_statement
    (class_declaration
      name: (_) @owner
      body: (class_body (method_definition name: (private_property_identifier) @name @private) @definition.method))) @exported)

(program
  (export_statement
    (class_declaration
      name: (_) @owner
      body: (class_body (method_definition name: (_) @name) @definition.method))) @exported)

(program
  (class_declaration
    name: (_) @owner
    body: (class_body (method_definition name: (_) @name) @definition.method)))

; ── 변수: export된 것과, 내부라도 대문자 상수꼴 const ──
; 내부 변수까지 넣으면 구조를 훑기 어렵고, 대문자 상수는 문서가 값을 인용하는 대상이라 연결할 수 있어야 한다.
; 구조 분해 선언({ a, b } = ...)은 이름 하나로 대표할 수 없어 뺀다.
((program
  (export_statement
    [
      (lexical_declaration (variable_declarator name: (identifier) @name) @signature)
      (variable_declaration (variable_declarator name: (identifier) @name) @signature)
    ]) @definition.variable @exported)
  (#set! signature "line"))

; 대문자 상수꼴은 본문의 상수 이름 풀기(wiki/refs.ts)와 같은 꼴이다
((program (lexical_declaration kind: "const" (variable_declarator name: (identifier) @name) @signature) @definition.variable)
  (#match? @name "^[A-Z][A-Z0-9_]*[A-Z0-9]$")
  (#set! signature "line"))

; ── import 자리. 상대 경로 풀이는 언어 모듈이 한다 ──
(import_statement source: (string)) @import
(export_statement source: (string)) @import
((call_expression function: (_) @_fn arguments: (arguments . (string))) @import
  (#any-of? @_fn "import" "require"))
