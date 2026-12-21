import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { getIntentStatus, writeIntentDoc } from '../../../src/core/api.ts';
import { bodyImages, imagePath } from '../../../src/core/wiki/images.ts';
import { setupFixtureWiki } from '../../helpers.ts';

test('본문 그림 주소: 코드 블록·인라인 코드 안은 예시라 빼고, 경로는 루트 기준(/)과 문서 위치 기준을 가린다', () => {
  const body = '![흐름](/.devwiki/assets/TOPIC-001/flow.svg) 와 ![옆](shot.png)\n\n`![예시](x.png)`\n\n```\n![블록](y.png)\n```\n';
  assert.deepEqual(bodyImages(body), ['/.devwiki/assets/TOPIC-001/flow.svg', 'shot.png']);
  const doc = '.devwiki/docs/topics/TOPIC-001.md';
  assert.equal(imagePath('/.devwiki/assets/TOPIC-001/flow.svg', doc), '.devwiki/assets/TOPIC-001/flow.svg');
  assert.equal(imagePath('../../assets/a%20b.png', doc), '.devwiki/assets/a b.png');
  assert.equal(imagePath('https://example.com/a.png', doc), 'external');
  assert.equal(imagePath('../../../../../x.png', doc), null);
});

test('깨진 그림은 문서 경고가 되고, 파일을 만들면 (캐시가 있어도) 경고가 사라진다', () => {
  const { root, wiki } = setupFixtureWiki();
  const doc = writeIntentDoc(wiki, {
    type: 'topic',
    title: '그림 쓰는 주제',
    body: '## 흐름\n\n![흐름](/.devwiki/assets/T/flow.svg)\n![바깥](https://example.com/a.png)\n![글](/README.md)\n![밖](../../../../../x.png)\n',
  });
  const images = () =>
    getIntentStatus(wiki)
      .warnings.filter(w => w.path === doc.path && w.key.startsWith('intent.warn.image'))
      .map(w => `${w.key.slice('intent.warn.'.length)}:${w.params['image']}`)
      .sort();
  assert.deepEqual(images(), ['imageExternal:https://example.com/a.png', 'imageMissing:/.devwiki/assets/T/flow.svg', 'imageOutside:../../../../../x.png', 'imageType:/README.md']);
  mkdirSync(join(root, '.devwiki', 'assets', 'T'), { recursive: true });
  writeFileSync(join(root, '.devwiki', 'assets', 'T', 'flow.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  assert.ok(!images().some(w => w.startsWith('imageMissing')), '만든 파일은 경고하지 않는다');
  rmSync(join(root, '.devwiki', 'assets'), { recursive: true });
  assert.ok(images().some(w => w.startsWith('imageMissing')), '지우면 다시 경고한다');
});
