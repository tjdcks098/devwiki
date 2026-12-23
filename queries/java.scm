; Java 심볼과 import 자리 (DEC-089, 캡처 규칙은 src/core/code/languages/query.ts).
; 타입(중첩 포함)·메서드·생성자와 대문자 이름의 static final·interface 상수를 뽑는다. 그 밖의 필드와 enum 값은 뽑지 않는다.
; 어느 깊이의 중첩이든 한 패턴으로 잡는다. 지역·익명 클래스의 것 버리기, 소속 이름, 공개 여부는 언어 모듈이 한다 (java.ts의 finish).
; package 선언은 module 심볼로 남긴다: import 해석이 선언한 package로 파일을 찾는다 (declared.ts).
((package_declaration [(scoped_identifier) (identifier)] @name) @definition.module
  (#set! signature "line") (#set! trim ";"))

(class_declaration name: (identifier) @name) @definition.class
(record_declaration name: (identifier) @name) @definition.class
(enum_declaration name: (identifier) @name) @definition.enum
(interface_declaration name: (identifier) @name) @definition.interface
(annotation_type_declaration name: (identifier) @name) @definition.interface

(method_declaration name: (identifier) @name) @definition.method
(constructor_declaration name: (identifier) @name) @definition.method
(compact_constructor_declaration name: (identifier) @name) @definition.method

((field_declaration declarator: (variable_declarator name: (identifier) @name)) @definition.variable
  (#match? @name "^[A-Z][A-Z0-9_]*$") (#set! signature "line") (#set! trim ";"))
((constant_declaration declarator: (variable_declarator name: (identifier) @name)) @definition.variable
  (#match? @name "^[A-Z][A-Z0-9_]*$") (#set! signature "line") (#set! trim ";"))

; import 자리
(import_declaration) @import
