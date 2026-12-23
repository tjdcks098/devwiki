; TypeScript·TSX 전용 심볼 (DEC-089). ecmascript.scm 앞에 붙는다: 같은 이름은 앞 패턴이 이기므로
; private 멤버처럼 좁은 패턴이 공통 패턴보다 먼저 잡는다.
; .d.ts 등의 'declare …'(ambient_declaration)는 감싼 노드가 선언 범위이고 공개로 보지 않는다.

; ── 함수 시그니처와 declare 함수 ──
(program
  [
    (function_signature name: (_) @name) @definition.function
    (export_statement (function_signature name: (_) @name) @signature) @definition.function @exported
    (ambient_declaration
      [
        (function_signature name: (_) @name)
        (function_declaration name: (_) @name)
        (generator_function_declaration name: (_) @name)
      ] @signature) @definition.function
  ])

; import 자리: import x = require('./y')
(import_statement (import_require_clause source: (string))) @import

; ── 클래스 (abstract 포함, declare 클래스) ──
(program
  [
    (abstract_class_declaration name: (_) @name) @definition.class
    (export_statement (abstract_class_declaration name: (_) @name) @signature) @definition.class @exported
    (ambient_declaration
      [
        (class_declaration name: (_) @name)
        (abstract_class_declaration name: (_) @name)
      ] @signature) @definition.class
  ])

; ── interface · type · enum ──
(program
  [
    (interface_declaration name: (_) @name) @definition.interface
    (export_statement (interface_declaration name: (_) @name) @signature) @definition.interface @exported
    (ambient_declaration (interface_declaration name: (_) @name) @signature) @definition.interface
  ])

; 타입 별칭은 오른쪽이 내용이다
((program
  [
    (type_alias_declaration name: (_) @name) @definition.type
    (export_statement (type_alias_declaration name: (_) @name) @signature) @definition.type @exported
    (ambient_declaration (type_alias_declaration name: (_) @name) @signature) @definition.type
  ])
  (#set! signature "text"))

(program
  [
    (enum_declaration name: (_) @name) @definition.enum
    (export_statement (enum_declaration name: (_) @name) @signature) @definition.enum @exported
    (ambient_declaration (enum_declaration name: (_) @name) @signature) @definition.enum
  ])

; declare const 대문자 상수
((program (ambient_declaration (lexical_declaration kind: "const" (variable_declarator name: (identifier) @name) @signature)) @definition.variable)
  (#match? @name "^[A-Z][A-Z0-9_]*[A-Z0-9]$")
  (#set! signature "line"))

; ── 클래스 멤버 (class·abstract class 모두 body가 class_body다) ──
; export된 클래스의 private·protected·'#이름' 멤버는 클래스 밖에서 쓸 수 없어 공개가 아니다
(program
  (export_statement
    (_
      name: (_) @owner
      body: (class_body
        [
          (method_definition (accessibility_modifier ["private" "protected"]) @private name: (_) @name)
          (method_signature (accessibility_modifier ["private" "protected"]) @private name: (_) @name)
          (abstract_method_signature (accessibility_modifier ["private" "protected"]) @private name: (_) @name)
          (method_definition name: (private_property_identifier) @name @private)
        ] @definition.method))) @exported)

(program
  (export_statement
    (_
      name: (_) @owner
      body: (class_body
        [
          (method_definition name: (_) @name)
          (method_signature name: (_) @name)
          (abstract_method_signature name: (_) @name)
        ] @definition.method))) @exported)

(program
  [
    (_
      name: (_) @owner
      body: (class_body
        [
          (method_definition name: (_) @name)
          (method_signature name: (_) @name)
          (abstract_method_signature name: (_) @name)
        ] @definition.method))
    (ambient_declaration
      (_
        name: (_) @owner
        body: (class_body
          [
            (method_definition name: (_) @name)
            (method_signature name: (_) @name)
            (abstract_method_signature name: (_) @name)
          ] @definition.method)))
  ])
