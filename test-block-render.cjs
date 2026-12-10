'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const blockRender = require('./dist/block-render.js');

const lampParts = [
  { id: 'shade', name: '灯罩', shape: 'rectangle', x: 320, y: 160, width: 180, height: 80, depth: 110, z: 0, angle: 0, locked: true },
  { id: 'stem', name: '支架', shape: 'rectangle', x: 320, y: 260, width: 24, height: 120, depth: 24, z: 0, angle: 0, locked: false },
  { id: 'base', name: '底座', shape: 'rectangle', x: 320, y: 340, width: 150, height: 32, depth: 130, z: 0, angle: 0, locked: false }
];

test('projectParts：30° 步进 12 个方位角单调变化，且深度值近大远小符合 Depth 约定', () => {
  const sigs = [];
  for (let az = 0; az < 360; az += 30) {
    const proj = blockRender.projectParts(lampParts, az, 18, 512, 512);
    assert.ok(proj.faces.length >= 3, `az=${az} 应有可见面`);
    for (const f of proj.faces) {
      assert.ok(f.depthNorm >= 0 && f.depthNorm <= 1);
    }
    sigs.push({ az, ...blockRender.viewSignature(lampParts, az, 18) });
  }
  // 右前 30°/60° 时正面向左偏（frontFaceX < 256），左前 300°/330° 时正面向右偏（frontFaceX > 256）
  const r30 = sigs.find(s => s.az === 30);
  const r60 = sigs.find(s => s.az === 60);
  const l330 = sigs.find(s => s.az === 330);
  const l300 = sigs.find(s => s.az === 300);
  assert.ok(r30.frontFaceX < 256 && r60.frontFaceX < r30.frontFaceX, '向右转角度越大，正面越往左移（单调）');
  assert.ok(l330.frontFaceX > 256 && l300.frontFaceX > l330.frontFaceX, '向左转角度越大，正面越往右移（单调）');
});

test('lockedMaterialDirective：按方案级 design.locks 冻结锁定部件材质与造型', () => {
  const asset = {
    draft: { parts: lampParts },
    design: {
      locks: { shade: true },
      parts: {
        shade: { name: '灯罩', material: '哑光陶瓷', color: '#f2ede4' },
        base: { name: '底座', material: '胡桃木', color: '#6b4c35' }
      }
    }
  };
  const zh = blockRender.lockedMaterialDirective(asset, { lang: 'zh' });
  const en = blockRender.lockedMaterialDirective(asset, { lang: 'en' });
  assert.match(zh, /灯罩/);
  assert.match(zh, /哑光陶瓷/);
  assert.doesNotMatch(zh, /底座/, '未锁定部件不应被冻结');
  assert.match(en, /Locked component freeze/);
  assert.match(en, /灯罩/);
  assert.match(en, /#f2ede4/);

  const none = blockRender.lockedMaterialDirective({ draft: { parts: [{ ...lampParts[1], locked: false }] } });
  assert.equal(none, '');

  // design.locks 为空对象时，即使 draft part.locked 残留为 true 也不得冻结
  const drifted = blockRender.lockedMaterialDirective({
    draft: { parts: [{ ...lampParts[0], locked: true }] },
    design: { locks: {}, parts: { shade: { name: '灯罩', material: '哑光陶瓷' } } }
  });
  assert.equal(drifted, '');
});

test('image-studio.js 精细渲染正确调用 lockedMaterialDirective（无静默失效的 freezePrompt）', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, 'dist', 'image-studio.js'), 'utf8');
  assert.ok(!src.includes('WuyingBlockRender?.freezePrompt') && !src.includes('WuyingBlockRender.freezePrompt'), '不应调用不存在的 freezePrompt');
  assert.ok(src.includes('WuyingBlockRender?.lockedMaterialDirective'), 'runFinal 应调用 lockedMaterialDirective');
});
