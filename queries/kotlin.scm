; Kotlin 심볼과 import 자리 (DEC-089, 캡처 규칙은 src/core/code/languages/query.ts).
; 최상위 선언, 중첩 class·interface·object, 그 안의 함수와 const val(companion object의 것 포함)을 뽑는다. 다른 프로퍼티 멤버는 뽑지 않는다.
; 어느 깊이의 중첩이든 한 패턴으로 잡는다. 함수 안·object 식의 것 버리기, 소속 이름('Outer.Inner.member'), 공개 여부는 언어 모듈이 한다 (kotlin.ts의 finish).
; package 선언과 @file:JvmName은 module 심볼로 남긴다: import 해석이 그 이름으로 파일을 찾는다 (declared.ts).

(source_file (package_header [(qualified_identifier) (identifier)] @name) @definition.module)

((source_file
  (file_annotation
    (constructor_invocation
      (user_type (identifier) @annotation)
      (value_arguments (value_argument (string_literal (string_content) @name))))) @definition.module)
  (#eq? @annotation "JvmName"))

; interface·enum은 class_declaration의 다른 꼴이다. 좁은 패턴을 앞에 둔다 (앞 패턴이 이긴다)
(class_declaration "interface" name: (identifier) @name (class_body)? @body) @definition.interface

(class_declaration (modifiers (class_modifier "enum")) name: (identifier) @name (enum_class_body)? @body) @definition.enum

(class_declaration name: (identifier) @name (class_body)? @body) @definition.class

(object_declaration name: (identifier) @name (class_body)? @body) @definition.class

(source_file (function_declaration name: (identifier) @name (function_body)? @body) @definition.function)

(function_declaration name: (identifier) @name (function_body)? @body) @definition.method

((source_file (property_declaration (variable_declaration (identifier) @name)) @definition.variable)
  (#set! signature "line"))

; 클래스 안의 상수: 문서가 값을 인용하는 대상이다 (DEC-081)
((property_declaration (modifiers (property_modifier "const")) (variable_declaration (identifier) @name)) @definition.variable
  (#set! signature "line"))

((source_file (type_alias type: (identifier) @name) @definition.type)
  (#set! signature "text"))

; import 자리
(import) @import
