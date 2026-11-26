'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const ortho = require('./dist/ortho-sheet.js');

test('checkAlignment：偏差 <= 3% 判通过，> 3% 标黄告警', () => {
  const ok = ortho.checkAlignment(
    { width: 200, height: 100 },
    { width: 80, height: 102 },   // 高度差 1.96%
    { width: 198, height: 81 }    // 宽度差 1%, 深度差 1.23%
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.warn, false);
  assert.ok(ok.maxDiff <= 0.03);

  const bad = ortho.checkAlignment(
    { width: 200, height: 100 },
    { width: 80, height: 112 },   // 高度差 > 10%
    { width: 200, height: 80 }
  );
  assert.equal(bad.ok, false);
  assert.equal(bad.warn, true);
  assert.equal(bad.checks.find(c => c.id === 'height').warn, true);
  assert.equal(bad.checks.find(c => c.id === 'width').warn, false);
});

test('normalizeAlignment：自动缩放侧/俯视对齐正视共享包围盒后偏差归零', () => {
  const frontBox = { minX: 100, minY: 50, width: 200, height: 120 };
  const sideItems = [{ id: 's1', box: { x: 0, y: 10, width: 60, height: 150 } }];
  const topItems = [{ id: 't1', box: { x: 20, y: 0, width: 240, height: 90 } }];
  const aligned = ortho.normalizeAlignment(frontBox, sideItems, topItems);
  const check = ortho.checkAlignment(frontBox, ortho.viewBounds(aligned.side), ortho.viewBounds(aligned.top));
  assert.equal(check.ok, true);
  assert.equal(check.maxDiff, 0);
});

test('pairViewParts：侧/俯视按投影区间重叠度配对正视部件并继承 ID 与锁定，孤立项标仅此视图', () => {
  const front = [
    { id: 'shade', name: '灯罩', box: { x: 100, y: 20, width: 160, height: 60 }, locked: true },
    { id: 'base', name: '底座', box: { x: 110, y: 150, width: 140, height: 30 }, locked: false }
  ];
  const sideCandidates = [
    { id: 'cand-1', box: { x: 10, y: 22, width: 50, height: 58 } },  // 与灯罩 Y 重叠极高
    { id: 'cand-2', box: { x: 12, y: 95, width: 20, height: 35 } }   // 仅此视图
  ];
  const paired = ortho.pairViewParts(front, 'left', sideCandidates, { shade: true });
  assert.equal(paired[0].partId, 'shade');
  assert.equal(paired[0].name, '灯罩');
  assert.equal(paired[0].locked, true, '必须继承方案级锁定');
  assert.equal(paired[0].onlyInView, false);
  assert.equal(paired[1].onlyInView, true, '配不上的应标为仅此视图');
  assert.equal(paired[1].locked, false);
});

test('buildOrthoSvg：生成四格标准三视图 SVG，含靛蓝锁定色、尺寸标注与对齐虚线', () => {
  const rectOutline = (x, y, w, h) => ({
    closed: true,
    nodes: [
      { point: { x, y }, in: { x, y }, out: { x, y } },
      { point: { x: x + w, y }, in: { x: x + w, y }, out: { x: x + w, y } },
      { point: { x: x + w, y: y + h }, in: { x: x + w, y: y + h }, out: { x: x + w, y: y + h } },
      { point: { x, y: y + h }, in: { x, y: y + h }, out: { x, y: y + h } }
    ]
  });
  const snapshot = {
    revision: 'r1',
    parts: [
      { id: 'shade', name: '灯罩', locked: true, outline: rectOutline(120, 40, 200, 80), box: { x: 120, y: 40, width: 200, height: 80 }, z: 0, depth: 90 },
      { id: 'base', name: '底座', locked: false, outline: rectOutline(140, 120, 160, 40), box: { x: 140, y: 120, width: 160, height: 40 }, z: 0, depth: 110 }
    ]
  };
  const svg = ortho.buildOrthoSvg(snapshot, { title: '极简台灯', brief: '桌面阅读灯', sideView: 'left', dimensions: true, guides: true });
  assert.match(svg, /^<svg[^>]+viewBox="0 0 1600 1200"/);
  assert.match(svg, /正视图 FRONT/);
  assert.match(svg, /左视图 LEFT/);
  assert.match(svg, /俯视图 TOP/);
  assert.match(svg, /#2f4fd8/, '锁定部件必须用靛蓝实线高亮');
  assert.match(svg, /对齐通过/);
  assert.match(svg, /W 200 × H 120 × D 110 px/);
  assert.match(svg, /锁定部件：1 \/ 2/);
  assert.match(svg, /stroke-dasharray="5 5"/, '必须绘制三视图投影对齐虚线');
});
