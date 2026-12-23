// 앞에 아무것도 붙이지 않은 이름은 자기 타입(과 그것을 품은 타입)의 멤버가 남의 것보다 먼저다 (Java·Kotlin).
// 이름만 맞추면 클래스마다 따로 둔 같은 이름(TAG, SERVER_PORT, initialize)이 서로 이어져, 부르지 않는 것이 실선이 된다.
import type { Node } from 'web-tree-sitter';
import { outOfTime } from '../treesitter.ts';
import type { Site, SiteRules } from './types.ts';

/** 부르는 자리인가, 값으로 쓰는 자리인가. 메서드와 필드는 이름이 같아도 다른 것이다 */
export type BareUse = 'call' | 'value';
/** 무엇을 가리키지 않고 새 이름을 붙이는 자리 (필드·인자·enum 값의 선언, 이름 붙인 인자) */
export type NameUse = BareUse | 'naming';

export interface OwnRules {
  /** 한정하지 않았거나 this로 한정한 이름의 쓰임. 다른 것으로 한정한 이름과 타입 이름이면 null */
  use: (n: Node) => NameUse | null;
  /** 멤버를 두는 노드(타입 선언, 파일)면 멤버의 색인 이름 앞부분('Type.', 파일은 '')과, 그 이름 자리가 가리킬 멤버가 있는지 묻는 함수 */
  scope: (n: Node, use: BareUse) => { prefix: string; has: (name: Node) => boolean } | null;
  /** 안에서 부른 메서드가 다른 대상의 것일 수 있는 노드 (Kotlin 람다의 수신 객체, 익명 클래스). 값은 그대로 바깥에서 찾는다 */
  receiver: (n: Node) => boolean;
}

const ANY: Site = { form: 'any' };
const NAMING: Site = { form: 'naming' };

export function ownFirst(rules: OwnRules): SiteRules {
  return {
    read() {
      const scopes = new Map<string, ReturnType<OwnRules['scope']>>();
      return n => {
        const use = rules.use(n);
        if (!use) return ANY;
        if (use === 'naming') return NAMING;
        for (let p = n.parent; p && !outOfTime(n.tree); p = p.parent) {
          if (use === 'call' && rules.receiver(p)) return ANY;
          const key = `${use}${p.id}`;
          let scope = scopes.get(key);
          if (scope === undefined) scopes.set(key, (scope = rules.scope(p, use)));
          if (scope?.has(n)) return { form: 'own', spec: scope.prefix + n.text };
        }
        return ANY;
      };
    },
    // 자기 멤버가 색인에 없는 것(필드, enum 값)이어도 남의 것은 아니다
    fits: (site, from, target) => site.form === 'any' || (target.path === from && target.symbol === site.spec),
  };
}
