; Kotlin 심볼과 import 자리 (DEC-089, 캡처 규칙은 src/core/code/languages/query.ts).
; 최상위 선언과 클래스·object·companion object 안의 함수만 뽑는다. 중첩 클래스와 프로퍼티 멤버는 뽑지 않는다.
; 이름은 'Class.method'다. 공개 여부(private·internal·protected가 없으면 공개)는 언어 모듈이 정한다.
; package 선언은 module 심볼로 남긴다: import 해석이 선언한 package로 파일을 찾는다 (declared.ts).

(source_file (package_header [(qualified_identifier) (identifier)] @name) @definition.module)

; interface·enum은 class_declaration의 다른 꼴이다. 좁은 패턴을 앞에 둔다 (앞 패턴이 이긴다)
(source_file (class_declaration "interface" name: (identifier) @name (class_body)? @body) @definition.interface)

(source_file (class_declaration (modifiers (class_modifier "enum")) name: (identifier) @name (enum_class_body)? @body) @definition.enum)

(source_file (class_declaration name: (identifier) @name (class_body)? @body) @definition.class)

(source_file (object_declaration name: (identifier) @name (class_body)? @body) @definition.class)

(source_file (function_declaration name: (identifier) @name (function_body)? @body) @definition.function)

((source_file (property_declaration (variable_declaration (identifier) @name)) @definition.variable)
  (#set! signature "line"))

((source_file (type_alias type: (identifier) @name) @definition.type)
  (#set! signature "text"))

(source_file
  [
    (class_declaration
      name: (identifier) @owner
      [
        (class_body (function_declaration name: (identifier) @name (function_body)? @body) @definition.method)
        (enum_class_body (function_declaration name: (identifier) @name (function_body)? @body) @definition.method)
        (class_body (companion_object (class_body (function_declaration name: (identifier) @name (function_body)? @body) @definition.method)))
      ])
    (object_declaration
      name: (identifier) @owner
      (class_body (function_declaration name: (identifier) @name (function_body)? @body) @definition.method))
  ])

; import 자리
(import) @import
