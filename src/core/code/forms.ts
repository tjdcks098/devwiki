// 이름이 적힌 꼴로 "이름만 같은 다른 것"을 가린다 (쓰인 곳·부르는 것·호출 그래프). 타입을 풀지 않으므로,
// 적힌 글자만으로 아닌 것이 분명할 때만 아니라고 한다: Vec::new()는 World::new가 아니고, /x/.exec()는 Db.exec가 아니다.
// 꼴을 읽는 법은 언어 모듈이 준다: 판정까지 스스로 하는 언어(Go·Java·Kotlin)는 usage.sites, 판정을 여기서 함께 쓰는 언어(Rust·TypeScript·Python)는 usage.forms.
// 둘 다 없는 언어(C·C++·C#)는 이름만 맞춘다.
import type { Node } from 'web-tree-sitter';
import type { Db } from '../db/adapter.ts';
import { languageById } from './languages/index.ts';
import type { NameForm, ResolveContext } from './languages/types.ts';

export interface FormTarget {
  path: string;
  /** qualified_name ('World::new', 'Db.exec', 'run') */
  symbol: string;
  kind: string;
}

/** 'World::new' → ['World', '::'], 'run' → [null, ''] */
function ownerOf(symbol: string): [string | null, string] {
  const m = /^(.*)(::|\.)[^:.]*$/.exec(symbol);
  return m ? [m[1]!, m[2]!] : [null, ''];
}

/** 어느 타입이든 구현할 수 있는 표준 트레이트. Default::default()가 어느 타입의 것인지는 글자로 모른다 */
const STD_TRAITS = new Set(['Default', 'From', 'Into', 'TryFrom', 'TryInto', 'FromStr', 'Clone', 'Iterator', 'IntoIterator', 'FromIterator', 'ToString', 'AsRef', 'Drop', 'Deref', 'Hash', 'Ord', 'PartialEq', 'PartialOrd', 'Display', 'Debug']);

/**
 * path 파일의 inside 심볼 안에(self·this가 누구인지) 이 꼴로 적은 이름이 그 심볼일 수 있는가.
 * inside는 줄마다 심볼 목록을 훑어야 알 수 있어, 필요할 때만 부른다.
 * written이면 적힌 타입의 것만 친다: this.step()이 부를 수 있는, 아래 타입이 다시 정의한 것은 뺀다
 */
type FormFits = (form: NameForm | undefined, path: string, inside: () => string | null, target: FormTarget, written: boolean) => boolean;

function formFits(db: Db): FormFits {
  const memo = new Map<string, boolean>();
  const known = (key: string, sql: string, ...params: string[]): boolean => {
    let v = memo.get(key);
    if (v === undefined) memo.set(key, (v = !!db.get(`SELECT 1 AS x FROM symbols WHERE ${sql} LIMIT 1`, ...params)));
    return v;
  };
  const isTrait = (name: string) => known(`t:${name}`, "name = ? AND kind = 'trait'", name);
  const isAlias = (name: string) => known(`a:${name}`, "name = ? AND kind = 'type'", name);
  const isType = (name: string) => known(`n:${name}`, "name = ? AND kind NOT IN ('function', 'method', 'variable', 'module', 'macro')", name);
  /** 그 타입이 이 이름을 스스로 정의하는가. 그러면 그 타입으로 부른 것은 그것이다 */
  const defines = (type: string, sep: string, name: string) => known(`d:${type}${sep}${name}`, 'name = ? AND qualified_name = ?', name, `${type}${sep}${name}`);

  /** child의 선언에 적힌 윗 타입을 따라 올라가면 parent가 있는가 (class A extends Base, class A(Base)) */
  const inherits = (child: string, parent: string): boolean => {
    const key = `i:${child}<${parent}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    // 돌고 도는 상속에서 멈춘다
    memo.set(key, false);
    const words = new Set(db.all<{ signature: string | null }>("SELECT signature FROM symbols WHERE name = ? AND kind = 'class'", child).flatMap(r => r.signature?.match(/[\w$]+/g) ?? []));
    words.delete(child);
    const found = words.has(parent) || [...words].some(w => isType(w) && inherits(w, parent));
    memo.set(key, found);
    return found;
  };

  return (form, path, inside, target, written) => {
    if (!form) return true;
    const [owner, sep] = ownerOf(target.symbol);
    const name = owner === null ? target.symbol : target.symbol.slice(owner.length + sep.length);
    switch (form.kind) {
      case 'bare':
        // import하지 않은 맨 이름은 그 파일의 지역 변수나 함수다. macro_rules!는 use 없이 쓰고, Python 클래스 몸체(@size.setter)에서는 메서드도 맨 이름이다
        if (owner !== null) return form.unpacked === true || (path === target.path && [owner, target.symbol].includes(inside() ?? ''));
        return form.imported || path === target.path || target.kind === 'macro';
      case 'module':
        return owner === null || form.name === owner;
      case 'label':
        return false;
      case 'outside':
      case 'abstract':
        // 트레이트는 바깥 타입에도 구현할 수 있다
        return owner !== null && isTrait(owner);
      case 'super':
        return owner !== null && ownerOf(inside() ?? '')[0] !== owner;
      case 'own': {
        if (owner === null) return false;
        const self = ownerOf(inside() ?? '')[0];
        // 윗 타입의 this.step()은 아래 타입이 다시 정의한 것을 부를 수 있다. 어느 타입이 트레이트를 구현하는지는 색인에 없다
        return self === null || self === owner || !defines(self, sep, name) || (!written && (isTrait(self) || inherits(owner, self)));
      }
      case 'value':
        if (owner === null) return form.imported;
        return form.name === null || form.name === owner || !defines(form.name, sep, name);
      case 'type':
        if (owner === null) return false;
        if (form.name === owner || isAlias(form.name) || isTrait(form.name) || STD_TRAITS.has(form.name)) return true;
        // 트레이트가 본문을 준 함수는 구현하는 타입 이름으로도 부른다
        return isTrait(owner) && isType(form.name) && !defines(form.name, sep, name);
    }
  };
}

/** 이름 노드(와 그 줄을 품은 심볼)를 주면, 그 자리가 정의를 가리킬 수 있는지 판정하는 함수. 판정은 트리를 닫은 뒤에 해도 된다 */
export type SiteReader = (n: Node, inside: () => string | null) => (target: FormTarget, written?: boolean) => boolean;

/**
 * 파일 하나의 자리를 읽는다. 쓰인 곳(usages.ts)과 부르는 것(calls.ts)이 같은 규칙을 쓴다
 * @param nodes 그 파일에서 모은 노드들. usage.forms.from의 것이 들어 있어야 한다
 */
export function siteReader(db: Db, ctx: ResolveContext): (lang: string, path: string, root: Node, nodes: readonly Node[]) => SiteReader {
  const fits = formFits(db);
  return (lang, path, root, nodes) => {
    const { usage, deps } = languageById(lang)!.parse!;
    const { sites, forms } = usage;
    if (sites) {
      const siteOf = sites.read(root);
      return n => {
        const site = siteOf(n);
        return target => sites.fits(site, path, target, ctx);
      };
    }
    const formOf = forms?.read(nodes.filter(n => forms.from.includes(n.type)), spec => deps?.resolve(path, spec, ctx) === null);
    return (n, inside) => {
      const form = formOf?.(n);
      return (target, written = false) => fits(form, path, inside, target, written);
    };
  };
}

/** 문법이 선언의 이름 자리(name)로 둔 노드인가. 쓰인 것이 아니다: 필드와 지역 변수의 이름, 클래스와 이름이 같은 생성자 */
export const isDeclaredName = (n: Node): boolean =>
  !!n.parent && /(_definition|_declaration|_item|_signature|_declarator|_spec)$/.test(n.parent.type) && n.parent.childForFieldName('name')?.id === n.id;
