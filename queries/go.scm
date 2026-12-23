; Go 심볼과 import 자리 (DEC-089, 캡처 규칙은 src/core/code/languages/query.ts).
; 최상위 선언과 메서드, interface 안의 메서드만 뽑는다. 함수 안의 지역 선언과 struct 필드는 뽑지 않는다.
; 메서드 이름은 'Type.Method'다(포인터·제네릭 리시버도 타입 이름). 공개 여부(첫 글자가 대문자)는 언어 모듈이 정한다.

(source_file (function_declaration name: (identifier) @name) @definition.function)

(source_file
  (method_declaration
    receiver: (parameter_list (parameter_declaration type: (_) @owner))
    name: (field_identifier) @name) @definition.method)

; 타입: struct·interface를 먼저 잡고 나머지는 type이다 (앞 패턴이 이긴다)
((source_file (type_declaration (type_spec name: (type_identifier) @name type: (struct_type)) @definition.struct))
  (#set! signature "type {name} struct"))

((source_file (type_declaration (type_spec name: (type_identifier) @name type: (interface_type)) @definition.interface))
  (#set! signature "type {name} interface"))

((source_file (type_declaration (type_spec name: (type_identifier) @name) @definition.type))
  (#set! signature "text"))

((source_file (type_declaration (type_alias name: (type_identifier) @name) @definition.type))
  (#set! signature "text"))

(source_file
  (type_declaration
    (type_spec
      name: (type_identifier) @owner
      type: (interface_type (method_elem name: (field_identifier) @name) @definition.method))))

; 상수·변수는 첫 줄만 (값이 길 수 있다). 한 줄에 이름이 여럿이면 이름마다 하나다.
; '_'는 이름이 아니다: 'var _ Iface = (*T)(nil)'을 담으면 '_'를 쓰는 모든 곳이 그 심볼을 부르는 것으로 이어진다
((source_file (const_declaration (const_spec name: (identifier) @name) @definition.variable))
  (#not-eq? @name "_")
  (#set! signature "line"))

((source_file (var_declaration (var_spec name: (identifier) @name) @definition.variable))
  (#not-eq? @name "_")
  (#set! signature "line"))

((source_file (var_declaration (var_spec_list (var_spec name: (identifier) @name) @definition.variable)))
  (#not-eq? @name "_")
  (#set! signature "line"))

; import 자리: 경로 하나마다
(import_spec) @import
