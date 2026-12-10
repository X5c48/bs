'use strict';
// 网页画布手感、P3 锁定区实时出帧、P9 实时画质升级单元测试
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const composite = require('./dist/workspace-composite.js');
const shapeModel = require('./dist/shape-model.js');
const comfy = require('./dist/comfy.js');

function loadRender() {
  const window = {
    WuyingShapeModel: shapeModel,
    WuyingComfy: comfy
  };
  const ctx = vm.createContext({ window, console, Blob, Uint8ClampedArray });
  vm.runInContext(fs.readFileSync(__dirname + '/dist/workspace-render.js', 'utf8'), ctx);
  return window.WuyingWorkspaceRender;
}

describe('网页画布手感：EMA 平滑与二次贝塞尔曲线绘制', () => {
  it('smoothStrokePoint 对高频抖动做指数平滑且保留压感 p', () => {
    const prev = { x: 0.2, y: 0.2, p: 0.4 };
    const raw = { x: 0.4, y: 0.3, p: 0.8 };
    const next = composite.smoothStrokePoint(prev, raw, 0.5);
    assert.ok(Math.abs(next.x - 0.3) < 1e-6);
    assert.ok(Math.abs(next.y - 0.25) < 1e-6);
    assert.ok(Math.abs(next.p - 0.6) < 1e-6);
    assert.deepEqual(composite.smoothStrokePoint(null, raw), raw);
  });

  it('drawSmoothPath 与 drawInk 在多点笔迹上使用 quadraticCurveTo 消除折线锯齿', () => {
    const ops = [];
    const mockCtx = {
      beginPath: () => ops.push(['begin']),
      moveTo: (x, y) => ops.push(['move', Math.round(x), Math.round(y)]),
      lineTo: (x, y) => ops.push(['line', Math.round(x), Math.round(y)]),
      quadraticCurveTo: (cx, cy, mx, my) => ops.push(['quad', Math.round(cx), Math.round(cy), Math.round(mx), Math.round(my)]),
      arc: () => ops.push(['arc']),
      fill: () => ops.push(['fill']),
      stroke: () => ops.push(['stroke'])
    };
    const stroke = {
      color: '#222',
      size: 6,
      points: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.2 }, { x: 0.5, y: 0.4 }, { x: 0.8, y: 0.5 }]
    };
    composite.drawInk(mockCtx, [stroke], 100, 100);
    const quads = ops.filter(op => op[0] === 'quad');
    assert.equal(quads.length, 2, '4 点笔迹应生成 2 段二次贝塞尔曲线');
    assert.equal(ops.filter(op => op[0] === 'stroke').length, 1);
  });

  it('image-studio.js 与 shape-studio.js 已接入 getCoalescedEvents 与 rAF 节流', () => {
    const imgJs = fs.readFileSync(__dirname + '/dist/image-studio.js', 'utf8');
    const shapeJs = fs.readFileSync(__dirname + '/dist/shape-studio.js', 'utf8');
    const sceneJs = fs.readFileSync(__dirname + '/dist/shape-scene-controller.js', 'utf8');
    assert.ok(imgJs.includes('getCoalescedEvents'), 'image-studio 应读取高频合并事件');
    assert.ok(imgJs.includes('scheduleOverlayDraw'), 'image-studio 应使用 rAF 合并 overlay 绘制');
    assert.ok(imgJs.includes('drawBrushCursor'), 'image-studio 应绘制 1:1 画笔/橡皮尺寸圆环光标');
    assert.ok(shapeJs.includes('scheduleCanvasRender'), 'shape-studio 应使用 rAF 节流拖拽重绘');
    assert.ok(shapeJs.includes('scheduleDragLiveSync'), 'shape-studio 应支持 P3 拖动中 140ms 实时同步');
    assert.ok(sceneJs.includes('getCoalescedEvents'), '场景板手绘应读取合并事件');
  });
});

describe('P3 锁定区实时出帧规划与安全判定', () => {
  const size = { width: 1000, height: 800 };
  const baseParts = [
    shapeModel.createPart('base', 'rectangle', '底座', { x: 500, y: 640, width: 320, height: 80, depth: 160, z: 0, angle: 0, locked: true }, size),
    shapeModel.createPart('shade', 'ellipse', '灯罩', { x: 500, y: 220, width: 360, height: 180, depth: 200, z: 0, angle: 0, locked: false }, size)
  ];

  it('锁定部件、机位与摆放均未变时，允许复用基准帧锁定区像素', () => {
    const render = loadRender();
    const edited = shapeModel.updatePart(baseParts, 'shade', { width: 440, depth: 240 }, size);
    const plan = render.planLockedLiveFrame({
      prevParts: baseParts,
      nextParts: edited,
      locks: { base: true },
      prevAngle: { azimuth: 30, elevation: 15 },
      nextAngle: { azimuth: 30, elevation: 15 },
      prevPlacement: { x: 0.5, y: 0.78, scale: 0.55, rotate: 0 },
      nextPlacement: { x: 0.5, y: 0.78, scale: 0.55, rotate: 0 },
      hasPrevFrame: true
    });
    assert.equal(plan.canReuseLockedPixels, true);
    assert.equal(plan.lockedCount, 1);
    assert.equal(plan.reason, 'ok');
  });

  it('机位旋转、摆放移动或锁定部件被改动时，自动禁用旧像素复用并刷新基准帧', () => {
    const render = loadRender();
    const movedLocked = baseParts.map(p => (p.id === 'base' ? { ...p, x: p.x + 20 } : p));
    const anglePlan = render.planLockedLiveFrame({
      prevParts: baseParts, nextParts: baseParts, locks: { base: true },
      prevAngle: { azimuth: 0, elevation: 0 }, nextAngle: { azimuth: 30, elevation: 0 },
      hasPrevFrame: true
    });
    assert.equal(anglePlan.canReuseLockedPixels, false);
    assert.equal(anglePlan.reason, 'angle-changed');

    const placementPlan = render.planLockedLiveFrame({
      prevParts: baseParts, nextParts: baseParts, locks: { base: true },
      prevAngle: { azimuth: 0, elevation: 0 }, nextAngle: { azimuth: 0, elevation: 0 },
      prevPlacement: { x: 0.5, y: 0.78, scale: 0.55, rotate: 0 },
      nextPlacement: { x: 0.62, y: 0.78, scale: 0.55, rotate: 0 },
      hasPrevFrame: true
    });
    assert.equal(placementPlan.canReuseLockedPixels, false);
    assert.equal(placementPlan.reason, 'placement-changed');

    const geomPlan = render.planLockedLiveFrame({
      prevParts: baseParts, nextParts: movedLocked, locks: { base: true },
      prevAngle: { azimuth: 0, elevation: 0 }, nextAngle: { azimuth: 0, elevation: 0 },
      hasPrevFrame: true
    });
    assert.equal(geomPlan.canReuseLockedPixels, false);
    assert.equal(geomPlan.reason, 'locked-geometry-changed');

    // design.locks 为空时，即使 part.locked=true 也不得回退读取 part.locked
    const unlockedPlan = render.planLockedLiveFrame({
      prevParts: baseParts, nextParts: baseParts, locks: {},
      prevAngle: { azimuth: 0, elevation: 0 }, nextAngle: { azimuth: 0, elevation: 0 },
      hasPrevFrame: true
    });
    assert.equal(unlockedPlan.canReuseLockedPixels, false);
    assert.equal(unlockedPlan.lockedCount, 0);
    assert.equal(unlockedPlan.reason, 'no-locked-parts');
  });
});

describe('P9 实时画质优化：蒸馏原生分辨率、Lanczos 缩放与局部稳帧', () => {
  it('liveLatentSize 为 FLUX / SDXL-Lightning 自动分配高清原生分辨率并 8 对齐', () => {
    const frame = { width: 1280, height: 960 };
    const fluxSpeed = comfy.liveLatentSize('flux2-klein-4b-fp8.safetensors', frame, 'speed');
    const fluxQual = comfy.liveLatentSize('flux2-klein-4b-fp8.safetensors', frame, 'quality');
    assert.deepEqual(fluxSpeed, { width: 768, height: 576 });
    assert.deepEqual(fluxQual, { width: 1024, height: 768 });

    const sdSpeed = comfy.liveLatentSize('v1-5-pruned.safetensors', frame, 'speed');
    assert.deepEqual(sdSpeed, { width: 640, height: 480 });
  });

  it('liveWorkflow 编码前缩放采用 lanczos 保持草图线条锐度', () => {
    const graph = comfy.liveWorkflow({
      input: 'image',
      quality: 'live',
      tier: 'balanced',
      checkpoint: 'v1-5-pruned.safetensors',
      prompt: 'industrial desk lamp',
      inputImage: 'sketch.png',
      seed: 7
    });
    assert.equal(graph[5].inputs.upscale_method, 'lanczos');
  });

  it('renderSketchLocalLive 已导出且 image-studio.js 接入了 planSketchLocalStability 与采样进度透传', () => {
    const render = loadRender();
    assert.equal(typeof render.renderSketchLocalLive, 'function');
    assert.equal(typeof render.compositeLockedLiveFrame, 'function');
    const imgJs = fs.readFileSync(__dirname + '/dist/image-studio.js', 'utf8');
    assert.ok(imgJs.includes('planSketchLocalStability'), 'image-studio 应启用 P9 笔画局部稳帧');
    assert.ok(imgJs.includes('renderSketchLocalLive'), 'image-studio 应调用局部稳定重绘执行器');
    assert.ok(!imgJs.includes('onStatus:()=>{}'), 'image-studio 不应丢弃 ComfyUI 实时采样步数进度');
  });
});
