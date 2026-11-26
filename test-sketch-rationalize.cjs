// 草图结构合理化引擎单元测试（基于产品方向归正车轮/正圆/车窗/接地线/同心圆/杂点清理）
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('./dist/sketch-rationalize.js');

// 生成带手绘抖动的近似圆（模拟用户画得不够圆的鸡蛋形车轮或表盘）
function wobblyLoop(cx, cy, rx, ry, wobble = 0.09, count = 48, gap = 0.04) {
  const pts = [];
  for (let i = 0; i < count; i++) {
    const t = (i / (count - 1)) * Math.PI * 2 * (1 - gap);
    const jitter = 1 + wobble * Math.sin(3 * t + 0.7) + (wobble * 0.6) * Math.cos(2 * t);
    pts.push({ x: cx + rx * Math.cos(t) * jitter, y: cy + ry * Math.sin(t) * jitter });
  }
  return pts;
}

// 生成带轻微抖动的矩形框（模拟车窗或灯座）
function wobblyRect(x, y, w, h) {
  const pts = [];
  const seg = (x1, y1, x2, y2, n = 10) => {
    for (let i = 0; i < n; i++) {
      const t = i / n;
      pts.push({ x: x1 + (x2 - x1) * t + Math.sin(t * 9) * 0.003, y: y1 + (y2 - y1) * t + Math.cos(t * 7) * 0.003 });
    }
  };
  seg(x, y, x + w, y);
  seg(x + w, y, x + w, y + h);
  seg(x + w, y + h, x, y + h);
  seg(x, y + h, x, y);
  pts.push({ x: x + 0.004, y: y + 0.004 });
  return pts;
}

test('拖拉机草图：滤除误触杂点、歪斜鸡蛋轮归正为正圆车轮并对齐水平接地线、识别驾驶室车窗', () => {
  const layers = [{
    kind: 'ink', visible: true, opacity: 1,
    strokes: [
      // 误触杂点 × 2
      { size: 5, points: [{ x: 0.72, y: 0.35 }, { x: 0.722, y: 0.352 }] },
      { size: 5, points: [{ x: 0.85, y: 0.78 }] },
      // 后大轮（偏高偏歪）
      { size: 5, points: wobblyLoop(0.28, 0.70, 0.095, 0.125, 0.11) },
      // 前小轮（位置偏低，和后轮不在同一水平线）
      { size: 5, points: wobblyLoop(0.64, 0.77, 0.055, 0.068, 0.09) },
      // 驾驶室小车窗
      { size: 4, points: wobblyRect(0.26, 0.30, 0.06, 0.11) },
      // 主体车身轮廓（带倾斜抖动）
      { size: 5, points: [
        { x: 0.22, y: 0.62 }, { x: 0.24, y: 0.24 }, { x: 0.36, y: 0.25 },
        { x: 0.38, y: 0.43 }, { x: 0.56, y: 0.44 }, { x: 0.57, y: 0.63 }, { x: 0.22, y: 0.62 }
      ] }
    ]
  }];

  const res = R.rationalizeLayers(layers, { width: 1024, height: 768, brief: '出行 · 拖拉机' });
  assert.equal(res.profile.id, 'vehicle');
  assert.equal(res.stats.removedNoiseDots, 2, '应滤除 2 个孤立杂点');
  assert.equal(res.stats.wheels, 2, '应识别出 2 个车轮并归正为正圆');
  assert.equal(res.stats.windows, 1, '应识别出 1 处驾驶室车窗');

  const wheels = res.shapes.filter(s => s.role === 'wheel');
  assert.equal(wheels[0].kind, 'circle');
  assert.equal(wheels[1].kind, 'circle');
  // 两个车轮底边必须严格对齐同一水平接地线
  const bottom0 = wheels[0].cy + wheels[0].r;
  const bottom1 = wheels[1].cy + wheels[1].r;
  assert.ok(Math.abs(bottom0 - bottom1) < 1e-3, '两轮底边应齐平接地：' + bottom0 + ' vs ' + bottom1);
  assert.match(res.summaryZh, /2 个标准正圆车轮/);
  assert.match(res.summaryZh, /后轮大、前轮小/);
  assert.match(res.summaryZh, /水平接地线/);
  assert.match(res.summaryZh, /车窗/);
  assert.match(res.badge, /2车轮/);
});

test('台灯草图：不会误判为车轮，底部矩形识别为水平底座，圆润灯头识别为正圆', () => {
  const layers = [{
    kind: 'ink', visible: true, opacity: 1,
    strokes: [
      { size: 5, points: wobblyLoop(0.50, 0.32, 0.10, 0.11, 0.08) },
      { size: 5, points: wobblyRect(0.35, 0.78, 0.30, 0.09) }
    ]
  }];
  const res = R.rationalizeLayers(layers, { width: 1024, height: 768, brief: '灯具 · 极简台灯' });
  assert.equal(res.profile.id, 'lighting');
  assert.equal(res.stats.wheels, 0, '灯具绝不能误判出车轮');
  assert.equal(res.stats.circles, 1);
  assert.equal(res.stats.bases, 1);
  assert.match(res.summaryZh, /水平稳固底座/);
});

test('手表草图：表盘外圈与内圈自动吸附为严格同心正圆', () => {
  const layers = [{
    kind: 'ink', visible: true, opacity: 1,
    strokes: [
      { size: 5, points: wobblyLoop(0.50, 0.50, 0.18, 0.22, 0.07) },
      { size: 4, points: wobblyLoop(0.515, 0.49, 0.12, 0.15, 0.06) }
    ]
  }];
  const res = R.rationalizeLayers(layers, { width: 1024, height: 768, brief: '数码 · 智能手表' });
  assert.equal(res.profile.id, 'circular_device');
  const dials = res.shapes.filter(s => s.role === 'dial');
  assert.equal(dials.length, 2);
  assert.ok(Math.abs(dials[0].cx - dials[1].cx) < 1e-6, '内外表盘应同心 X');
  assert.ok(Math.abs(dials[0].cy - dials[1].cy) < 1e-6, '内外表盘应同心 Y');
  assert.match(res.summaryZh, /同心精度/);
});

test('分两笔画出的圆：自动首尾拼接并归正为一个完整正圆', () => {
  const full = wobblyLoop(0.5, 0.5, 0.14, 0.18, 0.05, 40, 0);
  const half1 = full.slice(0, 21);
  const half2 = full.slice(20);
  const layers = [{ kind: 'ink', visible: true, opacity: 1, strokes: [{ size: 4, points: half1 }, { size: 4, points: half2 }] }];
  const res = R.rationalizeLayers(layers, { width: 800, height: 600, brief: '音箱' });
  assert.equal(res.shapes.length, 1);
  assert.equal(res.shapes[0].kind, 'circle');
});

test('空图层或全隐藏图层安全返回 hasInk=false，不抛错', () => {
  const res = R.rationalizeLayers([{ kind: 'ink', visible: false, strokes: [{ points: [{ x: .1, y: .1 }, { x: .5, y: .5 }] }] }]);
  assert.equal(res.hasInk, false);
  assert.equal(res.summaryZh, '');
});
