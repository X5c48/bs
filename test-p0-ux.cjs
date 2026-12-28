'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createUrlCache } = require('./dist/media-cache.js');

test('P0 ObjectURL LRU 缓存：命中复用、超限淘汰并自动 revoke，pinned 条目不淘汰', async () => {
  const revoked = [];
  let loadCount = 0;
  const cache = createUrlCache({ maxEntries: 4, revoke: url => revoked.push(url) });
  const loader = id => {
    loadCount += 1;
    return Promise.resolve('blob:http://127.0.0.1:8881/' + id);
  };

  const u1 = await cache.get('a', loader);
  const u1Again = await cache.get('a', loader);
  assert.equal(u1, u1Again);
  assert.equal(loadCount, 1);

  cache.pin('a');
  await cache.get('b', loader);
  await cache.get('c', loader);
  await cache.get('d', loader);
  // 访问 b 刷新其新鲜度，随后插入 e 应淘汰未 pin 的最旧条目 c（a 被 pin 保留）
  await cache.get('b', loader);
  await cache.get('e', loader);

  assert.deepEqual(revoked, ['blob:http://127.0.0.1:8881/c']);
  const st = cache.stats();
  assert.equal(st.size, 4);
  assert.equal(st.evictions, 1);
  assert.equal(st.hits, 2);

  cache.unpin('a');
  cache.clear();
  assert.equal(cache.stats().size, 0);
  assert.equal(revoked.length, 5);
});

test('P0 ObjectURL LRU 缓存：加载失败不污染缓存且在途被淘汰时自动回收', async () => {
  const revoked = [];
  const cache = createUrlCache({ maxEntries: 4, revoke: url => revoked.push(url) });

  let attempts = 0;
  const flaky = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('disk busy');
    return 'blob:http://127.0.0.1:8881/recovered';
  };
  assert.equal(await cache.get('x', flaky), null);
  assert.equal(await cache.get('x', flaky), 'blob:http://127.0.0.1:8881/recovered');
  assert.equal(attempts, 2);

  let finishSlow;
  const slowPromise = cache.get('slow', () => new Promise(resolve => { finishSlow = resolve; }));
  await Promise.resolve();
  cache.drop('slow');
  finishSlow('blob:http://127.0.0.1:8881/orphaned');
  await slowPromise;
  assert.ok(revoked.includes('blob:http://127.0.0.1:8881/orphaned'));
});

test('P0 设计令牌、壳体高度与纯净画布/快捷结果接入校验', () => {
  const read = file => fs.readFileSync(path.join(__dirname, 'dist', file), 'utf8');
  const tokens = read('tokens.css');
  const studioHtml = read('image-studio.html');
  const studioCss = read('image-studio.css');
  const studioJs = read('image-studio.js');
  const shapeHtml = read('shape-studio.html');
  const shapeCss = read('shape-studio.css');
  const shapeJs = read('shape-studio.js');
  const wbCss = read('workbench.css');

  assert.match(tokens, /--header-h:\s*(48|56)px/);
  assert.match(studioHtml, /href="tokens\.css"/);
  assert.match(studioHtml, /src="media-cache\.js"/);
  assert.match(studioHtml, /id="studioFocusToggle"/);
  assert.match(shapeHtml, /src="media-cache\.js"/);
  assert.match(shapeHtml, /id="shapeFocusToggle"/);

  // 壳体高度统一使用 var(--header-h)，消除 56px vs 54px 溢出
  assert.match(studioCss, /calc\(100dvh - var\(--header-h\)\)/);
  assert.match(shapeCss, /calc\(100dvh - var\(--header-h\)\)/);
  assert.match(wbCss, /calc\(100dvh - var\(--header-h\)\)/);
  assert.doesNotMatch(shapeCss, /calc\(100dvh - 54px\)/);
  assert.doesNotMatch(wbCss, /calc\(100dvh - 54px\)/);

  // 纯净画布模式 + 1280px 投影断点 + 候选悬停快捷条 + 异步解码
  assert.match(studioCss, /data-focus-canvas="true"/);
  assert.match(studioCss, /@media \(max-width: 1360px\)/);
  assert.match(shapeCss, /data-focus-canvas="true"/);
  assert.match(studioJs, /WuyingMediaCache\.createUrlCache/);
  assert.match(studioJs, /image\.decoding = 'async'/);
  assert.match(studioJs, /result-quick-bar/);
  assert.match(studioJs, /candidate-badge/);
  assert.match(shapeJs, /WuyingMediaCache\.createUrlCache/);
});
