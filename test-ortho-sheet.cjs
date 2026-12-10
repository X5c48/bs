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
  assert.equal(paired[0].ambiguous, false);
  assert.deepEqual(paired[0].candidateIds, ['shade']);
  assert.equal(paired[1].onlyInView, true, '配不上的应标为仅此视图');
  assert.equal(paired[1].locked, false);
  assert.equal(paired[1].ambiguous, false);
});

test('evaluateRawOrthoAlignment：先校验对齐前原始侧/俯视偏差，再返回归一化对齐前后对照', () => {
  const frontBox = { minX: 100, minY: 50, width: 200, height: 120 };
  const rawSideItems = [{ id: 's1', box: { x: 0, y: 10, width: 60, height: 150 } }]; // 高度 150 vs 120，偏差 20%
  const rawTopItems = [{ id: 't1', box: { x: 20, y: 0, width: 240, height: 90 } }];  // 宽度 240 vs 200，偏差 16.7%

  const res = ortho.evaluateRawOrthoAlignment(frontBox, rawSideItems, rawTopItems, 0.03);
  assert.equal(res.before.ok, false, '对齐前原始偏差必须被如实检出');
  assert.equal(res.before.warn, true);
  assert.ok(res.before.maxDiff > 0.15);
  assert.equal(res.after.ok, true, '归一化对齐后应满足 <= 3% 阈值');
  assert.equal(res.after.maxDiff, 0);
  assert.equal(res.neededNormalization, true);
  assert.ok(res.improvement > 0.15);

  // 原始视图已在阈值内时，before.ok 应为 true
  const goodSide = [{ id: 's-ok', box: { x: 0, y: 50, width: 80, height: 121 } }];
  const goodTop = [{ id: 't-ok', box: { x: 100, y: 0, width: 201, height: 80 } }];
  const okRes = ortho.evaluateRawOrthoAlignment(frontBox, goodSide, goodTop, 0.03);
  assert.equal(okRes.before.ok, true);
  assert.equal(okRes.after.ok, true);
});

test('pairViewParts：等高对称部件（如左右按键/双耳罩）触发 ambiguous 标记并防止静默错配锁定', () => {
  const front = [
    { id: 'ear-left', name: '左耳罩', box: { x: 60, y: 100, width: 70, height: 120 }, locked: true },
    { id: 'ear-right', name: '右耳罩', box: { x: 230, y: 102, width: 70, height: 118 }, locked: false },
    { id: 'headband', name: '头梁', box: { x: 80, y: 20, width: 200, height: 50 }, locked: true }
  ];
  const sideCandidates = [
    { id: 'side-ear', box: { x: 20, y: 101, width: 80, height: 119 } }, // 与左右耳罩 Y 区间高度重合（分差 < 0.08）
    { id: 'side-band', box: { x: 30, y: 21, width: 60, height: 49 } }   // 仅与头梁重合，无歧义
  ];

  const paired = ortho.pairViewParts(front, 'left', sideCandidates, { 'ear-left': true, 'ear-right': false, headband: true });
  assert.equal(paired[0].ambiguous, true, '等高双耳罩在侧视图应标记为 ambiguous');
  assert.deepEqual(new Set(paired[0].candidateIds), new Set(['ear-left', 'ear-right']));
  assert.equal(paired[0].lockConflict, true, '左右耳罩锁定状态冲突应标记 lockConflict');
  assert.equal(paired[0].locked, false, '存在锁定冲突时不得静默继承锁定');

  assert.equal(paired[1].partId, 'headband');
  assert.equal(paired[1].ambiguous, false);
  assert.equal(paired[1].locked, true);
  assert.equal(paired[1].lockConflict, false);

  // 若双耳罩锁定状态一致（均锁定），仍标记 ambiguous 与 candidateIds，但无锁定冲突
  const pairedBothLocked = ortho.pairViewParts(front, 'left', sideCandidates, { 'ear-left': true, 'ear-right': true, headband: true });
  assert.equal(pairedBothLocked[0].ambiguous, true);
  assert.equal(pairedBothLocked[0].lockConflict, false);
  assert.equal(pairedBothLocked[0].locked, true);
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
