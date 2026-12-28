'use strict';
// 手绘线稿分件稳定性评测：开放线误识别、排线/断线/重描、相接轮廓、复杂草图过碎。
// 用法：node tools/eval-lineart-robustness.cjs [--json] [--only=名称片段] [--strict]
const vectorize = require('../dist/vectorize.js');

const ARGS = process.argv.slice(2);
const JSON_OUT = ARGS.includes('--json');
const STRICT = ARGS.includes('--strict');
const ONLY = (ARGS.find(a => a.startsWith('--only=')) || '').slice(7);

const W = 1024, H = 768;

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}

function canvas(seed = 1) {
  const rgba = new Uint8ClampedArray(W * H * 4).fill(255);
  const rand = rng(seed);
  const dot = (cx, cy, r, v) => {
    const ri = Math.ceil(r);
    for (let dy = -ri; dy <= ri; dy++) for (let dx = -ri; dx <= ri; dx++) {
      if (dx * dx + dy * dy > r * r) continue;
      const x = Math.round(cx + dx), y = Math.round(cy + dy);
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      const p = (y * W + x) * 4;
      if (rgba[p] > v) rgba[p] = rgba[p + 1] = rgba[p + 2] = v;
    }
  };
  // 手绘线：垂直方向低频抖动 + 轻微压感变化
  const line = (x0, y0, x1, y1, { r = 2, v = 25, wobble = 1.5, gapAt = null, gap = 0 } = {}) => {
    const len = Math.hypot(x1 - x0, y1 - y0) || 1;
    const nx = -(y1 - y0) / len, ny = (x1 - x0) / len;
    const ph1 = rand() * 6.28, ph2 = rand() * 6.28, f1 = 1.5 + rand() * 2, f2 = 5 + rand() * 4;
    const steps = Math.ceil(len);
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      if (gapAt !== null && Math.abs(t - gapAt) * len < gap / 2) continue;
      const off = wobble * (Math.sin(ph1 + t * f1 * 6.28) * 0.7 + Math.sin(ph2 + t * f2 * 6.28) * 0.3);
      const rr = r * (0.85 + 0.3 * Math.sin(ph2 + t * 9));
      dot(x0 + (x1 - x0) * t + nx * off, y0 + (y1 - y0) * t + ny * off, rr, v);
    }
  };
  const poly = (pts, opts = {}, closed = true) => {
    for (let i = 0; i < pts.length - (closed ? 0 : 1); i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      line(a[0], a[1], b[0], b[1], typeof opts === 'function' ? opts(i) : opts);
    }
  };
  const ellipse = (cx, cy, rx, ry, opts = {}, from = 0, to = Math.PI * 2, seg = 72) => {
    const pts = [];
    for (let k = 0; k <= seg; k++) { const a = from + (to - from) * k / seg; pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]); }
    poly(pts, opts, false);
  };
  // 排线：在多边形内画平行斜线（不越界）
  const hatch = (box, { spacing = 14, angle = -0.6, r = 1, v = 110 } = {}) => {
    const [x0, y0, x1, y1] = box;
    const dx = Math.cos(angle), dy = Math.sin(angle);
    const diag = Math.hypot(x1 - x0, y1 - y0);
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    for (let s = -diag / 2; s <= diag / 2; s += spacing) {
      const px = cx - dy * s, py = cy + dx * s;
      // 求与矩形相交的线段
      let tMin = -Infinity, tMax = Infinity;
      for (const [p, d, lo, hi] of [[px, dx, x0 + 6, x1 - 6], [py, dy, y0 + 6, y1 - 6]]) {
        if (Math.abs(d) < 1e-6) { if (p < lo || p > hi) { tMin = 1; tMax = 0; } continue; }
        const a = (lo - p) / d, b = (hi - p) / d;
        tMin = Math.max(tMin, Math.min(a, b)); tMax = Math.min(tMax, Math.max(a, b));
      }
      if (tMax - tMin < 10) continue;
      line(px + dx * tMin, py + dy * tMin, px + dx * tMax, py + dy * tMax, { r, v, wobble: 0.6 });
    }
  };
  return { rgba, line, poly, ellipse, hatch, rand };
}

// 真值：多边形列表（用于 IoU）
function rasterize(pts) {
  const mask = new Uint8Array(W * H);
  let minY = H, maxY = 0;
  for (const p of pts) { minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]); }
  for (let y = Math.max(0, Math.floor(minY)); y <= Math.min(H - 1, Math.ceil(maxY)); y++) {
    const xs = [], sy = y + 0.5;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const a = pts[j], b = pts[i];
      if ((a[1] <= sy && b[1] > sy) || (b[1] <= sy && a[1] > sy)) xs.push(a[0] + (sy - a[1]) / (b[1] - a[1]) * (b[0] - a[0]));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) for (let x = Math.max(0, Math.ceil(xs[k])); x <= Math.min(W - 1, Math.floor(xs[k + 1])); x++) mask[y * W + x] = 1;
  }
  return mask;
}
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const ellPts = (cx, cy, rx, ry, seg = 72) => Array.from({ length: seg }, (_, k) => [cx + rx * Math.cos(k / seg * 6.283), cy + ry * Math.sin(k / seg * 6.283)]);

function iou(a, b) {
  let i = 0, u = 0;
  for (let k = 0; k < a.length; k++) { if (a[k] && b[k]) i++; if (a[k] || b[k]) u++; }
  return u ? i / u : 0;
}

const SCENES = [];
const scene = (name, expect, build, opts = {}) => SCENES.push({ name, expect, build, opts });

// —— A. 开放线：期望 0 部件 ——
scene('A1 单条直线', [], c => c.line(200, 400, 820, 410));
scene('A2 粗直线 r6', [], c => c.line(200, 400, 820, 380, { r: 6 }));
scene('A3 抖动斜线', [], c => c.line(180, 600, 820, 180, { wobble: 4 }));
scene('A4 U 形细', [], c => c.poly([[300, 200], [300, 600], [700, 600], [700, 200]], {}, false));
scene('A5 U 形粗 r7 抖动', [], c => c.poly([[300, 200], [305, 600], [700, 590], [690, 200]], { r: 7, wobble: 3 }, false));
scene('A6 U 形窄口', [], c => c.poly([[420, 180], [420, 620], [600, 620], [600, 180]], { r: 3 }, false));
scene('A7 弧线 C 形', [], c => c.ellipse(512, 384, 220, 200, { r: 3 }, 0.5, Math.PI * 2 - 0.5));
scene('A8 两条平行直线', [], c => { c.line(250, 300, 780, 300, { r: 3 }); c.line(250, 420, 780, 420, { r: 3 }); });
scene('A9 L 形折线', [], c => c.poly([[300, 200], [300, 600], [720, 600]], { r: 3 }, false));
scene('A10 V 形', [], c => c.poly([[300, 200], [512, 620], [720, 200]], { r: 3 }, false));
scene('A11 U 形双描', [], c => { c.poly([[300, 200], [300, 600], [700, 600], [700, 200]], { r: 2 }, false); c.poly([[306, 205], [304, 594], [694, 597], [697, 205]], { r: 2 }, false); });
scene('A12 波浪线', [], c => { let p = [150, 384]; for (let x = 170; x <= 870; x += 20) { const q = [x, 384 + 80 * Math.sin(x / 60)]; c.line(p[0], p[1], q[0], q[1], { r: 3, wobble: 0.5 }); p = q; } });

// —— B. 闭合主体 + 杂线：开放线不应成为额外部件 ——
scene('B1 矩形+地平线', [rect(320, 200, 700, 520)], c => { c.poly(rect(320, 200, 700, 520), { r: 3 }); c.line(150, 640, 880, 645, { r: 3 }); });
scene('B2 矩形+外部 U 形', [rect(200, 220, 480, 540)], c => { c.poly(rect(200, 220, 480, 540), { r: 3 }); c.poly([[620, 260], [620, 520], [820, 520], [820, 260]], { r: 3 }, false); });
scene('B3 矩形+外部斜线', [rect(220, 200, 520, 560)], c => { c.poly(rect(220, 200, 520, 560), { r: 3 }); c.line(640, 560, 860, 200, { r: 3 }); });
scene('B4 圆+内部单直线(高光)', [ellPts(512, 384, 220, 200)], c => { c.ellipse(512, 384, 220, 200, { r: 3 }); c.line(400, 300, 520, 260, { r: 2, v: 70 }); });
scene('B5 矩形+内部 U 形纹', [rect(260, 180, 760, 600)], c => { c.poly(rect(260, 180, 760, 600), { r: 3 }); c.poly([[400, 300], [400, 480], [620, 480], [620, 300]], { r: 2 }, false); });

// —— C. 排线/断线/重描：期望 1 部件 ——
scene('C1 矩形+排线', [rect(300, 200, 720, 580)], c => { c.poly(rect(300, 200, 720, 580), { r: 3 }); c.hatch([300, 200, 720, 580], { spacing: 16 }); });
scene('C2 矩形+密排线深色', [rect(300, 200, 720, 580)], c => { c.poly(rect(300, 200, 720, 580), { r: 3 }); c.hatch([300, 200, 720, 580], { spacing: 10, v: 60, r: 1.5 }); });
scene('C3 矩形+半边排线阴影', [rect(300, 200, 720, 580)], c => { c.poly(rect(300, 200, 720, 580), { r: 3 }); c.hatch([520, 200, 720, 580], { spacing: 9, v: 50, r: 1.5, angle: 1.2 }); });
scene('C4 矩形四边各断 14px', [rect(300, 200, 720, 580)], c => c.poly(rect(300, 200, 720, 580), { r: 3, gapAt: 0.5, gap: 14 }));
scene('C5 矩形断 24px 一处', [rect(300, 200, 720, 580)], c => c.poly(rect(300, 200, 720, 580), i => ({ r: 3, gapAt: i === 1 ? 0.4 : null, gap: 24 })));
scene('C6 矩形重描双线', [rect(300, 200, 720, 580)], c => { c.poly(rect(300, 200, 720, 580), { r: 2 }); c.poly([[306, 204], [716, 196], [724, 584], [296, 576]], { r: 2 }); });
scene('C7 圆+交叉排线', [ellPts(512, 384, 220, 200)], c => { c.ellipse(512, 384, 220, 200, { r: 3 }); c.hatch([360, 250, 660, 520], { spacing: 14, v: 90 }); c.hatch([360, 250, 660, 520], { spacing: 14, v: 90, angle: 0.6 }); });
scene('C8 矩形角部出头', [rect(300, 200, 720, 580)], c => { c.line(270, 200, 750, 200, { r: 3 }); c.line(720, 170, 720, 610, { r: 3 }); c.line(750, 580, 270, 580, { r: 3 }); c.line(300, 610, 300, 170, { r: 3 }); });

// —— D. 相接轮廓：期望各自独立 ——
scene('D1 上下相接两盒', [rect(320, 180, 700, 380), rect(320, 380, 700, 600)], c => { c.poly(rect(320, 180, 700, 380), { r: 3 }); c.poly(rect(320, 380, 700, 600), { r: 3 }); });
scene('D2 左右相接带断口', [rect(220, 220, 500, 560), rect(500, 220, 800, 560)], c => { c.poly(rect(220, 220, 500, 560), { r: 3 }); c.poly(rect(500, 220, 800, 560), i => ({ r: 3, gapAt: i === 3 ? 0.5 : null, gap: 14 })); });
scene('D3 盒+顶部椭圆盖', [rect(330, 300, 690, 620), ellPts(510, 300, 180, 40)], c => { c.poly([[330, 300], [330, 620], [690, 620], [690, 300]], { r: 3 }, false); c.ellipse(510, 300, 180, 40, { r: 3 }); });
scene('D4 三段台灯(排线)', [[[400, 160], [620, 160], [680, 320], [340, 320]], rect(495, 320, 525, 560), ellPts(510, 600, 170, 40)], c => {
  c.poly([[400, 160], [620, 160], [680, 320], [340, 320]], { r: 3 });
  c.poly(rect(495, 320, 525, 560), { r: 2.5 });
  c.ellipse(510, 600, 170, 40, { r: 3 });
  c.hatch([400, 170, 640, 310], { spacing: 13, v: 100 });
});
scene('D5 水壶(机身+盖+壶嘴+把手)', [
  rect(360, 300, 640, 640), ellPts(500, 270, 110, 32),
  [[360, 420], [180, 360], [190, 395], [360, 480]],
  [[640, 360], [760, 360], [760, 560], [640, 560], [640, 535], [735, 535], [735, 385], [640, 385]]
], c => {
  c.poly(rect(360, 300, 640, 640), { r: 3 });
  c.ellipse(500, 270, 110, 32, { r: 3 });
  c.poly([[360, 420], [180, 360], [190, 395], [360, 480]], { r: 3 }, false);
  c.poly([[640, 360], [760, 360], [760, 560], [640, 560]], { r: 3 }, false);
  c.poly([[640, 385], [735, 385], [735, 535], [640, 535]], { r: 3 }, false);
});
scene('D6 订书机(上盖+底座)排线', [[[260, 300], [740, 280], [780, 380], [240, 400]], [[230, 420], [790, 400], [820, 470], [210, 500]]], c => {
  c.poly([[260, 300], [740, 280], [780, 380], [240, 400]], { r: 3 });
  c.poly([[230, 420], [790, 400], [820, 470], [210, 500]], { r: 3 });
  c.hatch([300, 300, 720, 380], { spacing: 12, v: 90, angle: 1.1 });
});

// —— E. 复杂草图过碎：结构线/装饰线不应把单件拆成多块 ——
scene('E1 盒子+面板分割线(未闭合)', [rect(260, 200, 760, 580)], c => { c.poly(rect(260, 200, 760, 580), { r: 3 }); c.line(260, 300, 640, 300, { r: 2 }); c.line(500, 400, 760, 400, { r: 2 }); });
scene('E2 盒子+多个小圆按键', [rect(260, 200, 760, 580), ellPts(380, 300, 30, 30), ellPts(480, 300, 30, 30)], c => { c.poly(rect(260, 200, 760, 580), { r: 3 }); c.ellipse(380, 300, 30, 30, { r: 2.5 }); c.ellipse(480, 300, 30, 30, { r: 2.5 }); });
scene('E3 圆柱(中线透视椭圆+排线)', [[[360, 240], [660, 240], [660, 600], [360, 600]]], c => {
  c.ellipse(510, 240, 150, 40, { r: 3 });
  c.line(360, 240, 360, 600, { r: 3 }); c.line(660, 240, 660, 600, { r: 3 });
  c.ellipse(510, 600, 150, 40, { r: 3 }, 0, Math.PI);
  c.ellipse(510, 600, 150, 40, { r: 1.5, v: 140 }, Math.PI, Math.PI * 2);
  c.hatch([560, 260, 655, 600], { spacing: 9, v: 80, angle: 1.3 });
});

function run(sc) {
  const c = canvas(sc.name.length * 7919 + 13);
  sc.build(c);
  const t0 = Date.now();
  const opts = { minPixels: Math.round(W * H / 9000), minArea: W * H * 0.00065, maxParts: 16, granularity: 'standard', ...sc.opts };
  const det = vectorize.detectFromImage(c.rgba, W, H, opts);
  const ms = Date.now() - t0;
  const preds = det.parts.map(p => rasterize(p.points.map(q => [q.x, q.y])));
  const gts = sc.expect.map(rasterize);
  const used = new Set();
  const matched = gts.map(g => {
    let best = 0, bi = -1;
    preds.forEach((p, i) => { if (used.has(i)) return; const v = iou(g, p); if (v > best) { best = v; bi = i; } });
    if (best >= 0.5) used.add(bi);
    return best;
  });
  const hit = matched.filter(v => v >= 0.5).length;
  const extra = preds.length - used.size;
  const ok = hit === gts.length && extra === 0;
  return { name: sc.name, expect: gts.length, got: preds.length, hit, extra, ious: matched.map(v => +v.toFixed(2)), reason: det.reason || '', mode: det.mode, ms, ok };
}

if (require.main === module) {
  const results = SCENES.filter(s => !ONLY || s.name.includes(ONLY)).map(run);
  if (JSON_OUT) console.log(JSON.stringify(results, null, 2));
  else {
    for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} | ${r.name} | 期望 ${r.expect} 得 ${r.got} | 命中 ${r.hit} 多余 ${r.extra} | IoU ${r.ious.join(',')} | ${r.reason} ${r.ms}ms`);
    const pass = results.filter(r => r.ok).length;
    console.log(`\n通过 ${pass}/${results.length}`);
  }
  if (STRICT && results.some(r => !r.ok)) process.exit(1);
}
module.exports = { SCENES, run };
