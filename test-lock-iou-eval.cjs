'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const shapeModel = require('./dist/shape-model.js');
const designModel = require('./dist/design-model.js');
const lockEval = require('./dist/lock-iou-eval.js');
const sceneControllerFactory = require('./dist/shape-scene-controller.js');

function buildLampAsset() {
  const size = { width: 1000, height: 800 };
  const parts = [
    shapeModel.createPart('base', 'rectangle', '灯座', { x: 500, y: 660, width: 320, height: 80, depth: 160, z: 0, angle: 0, locked: true }, size),
    shapeModel.createPart('stem', 'rectangle', '支架', { x: 500, y: 450, width: 44, height: 340, depth: 44, z: 0, angle: 0, locked: true }, size),
    shapeModel.createPart('shade', 'ellipse', '灯罩', { x: 500, y: 210, width: 360, height: 190, depth: 220, z: 0, angle: 0, locked: false }, size)
  ];
  parts[0].material = '拉丝金属';
  parts[0].color = '钛灰';
  const asset = { id: 'lamp-1', name: '测试台灯', width: 1000, height: 800, draft: { revision: 'r1', parts } };
  designModel.migrate(asset);
  return asset;
}

describe('多视角局部锁定 IoU 评测库 (dist/lock-iou-eval.js)', () => {
  it('扫描线光栅化与掩膜 IoU 计算精度正确', () => {
    const w = 100, h = 100;
    const rectA = [[{ x: 20, y: 20 }, { x: 60, y: 20 }, { x: 60, y: 60 }, { x: 20, y: 60 }]];
    const rectB = [[{ x: 40, y: 20 }, { x: 80, y: 20 }, { x: 80, y: 60 }, { x: 40, y: 60 }]];
    const rectC = [[{ x: 70, y: 70 }, { x: 90, y: 70 }, { x: 90, y: 90 }, { x: 70, y: 90 }]];

    const maskA = lockEval.rasterizePolygons(rectA, w, h);
    const maskB = lockEval.rasterizePolygons(rectB, w, h);
    const maskC = lockEval.rasterizePolygons(rectC, w, h);

    const same = lockEval.computeMaskIoU(maskA, maskA, w, h);
    assert.equal(same.areaA, 1600);
    assert.equal(same.iou, 1);
    assert.equal(same.dice, 1);
    assert.equal(same.centroidShiftPx, 0);

    // 40×40 平移 20px：交集 800，并集 2400，IoU = 1/3 ≈ 0.3333
    const halfShift = lockEval.computeMaskIoU(maskA, maskB, w, h);
    assert.equal(halfShift.intersection, 800);
    assert.equal(halfShift.union, 2400);
    assert.ok(Math.abs(halfShift.iou - 1 / 3) < 1e-3);
    assert.equal(halfShift.centroidShiftPx, 20);

    const disjoint = lockEval.computeMaskIoU(maskA, maskC, w, h);
    assert.equal(disjoint.iou, 0);
    assert.equal(disjoint.intersection, 0);
  });

  it('阶段 3 像素级锁定校验可准确区分零差异与越界篡改', () => {
    const w = 40, h = 40;
    const lockedMask = lockEval.rasterizePolygons([[{ x: 10, y: 10 }, { x: 30, y: 10 }, { x: 30, y: 30 }, { x: 10, y: 30 }]], w, h);
    const rgbaA = new Uint8ClampedArray(w * h * 4);
    const rgbaB = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      const off = i * 4;
      rgbaA[off] = 120; rgbaA[off + 1] = 140; rgbaA[off + 2] = 160; rgbaA[off + 3] = 255;
      if (lockedMask[i]) {
        rgbaB[off] = 120; rgbaB[off + 1] = 140; rgbaB[off + 2] = 160; rgbaB[off + 3] = 255;
      } else {
        rgbaB[off] = 200; rgbaB[off + 1] = 90; rgbaB[off + 2] = 40; rgbaB[off + 3] = 255;
      }
    }

    const okRes = lockEval.evaluatePixelLock(rgbaA, rgbaB, w, h, lockedMask);
    assert.equal(okRes.zeroDiffPass, true);
    assert.equal(okRes.changedPixels, 0);
    assert.equal(okRes.meanAbsDiff, 0);
    assert.equal(okRes.psnr, Infinity);
    assert.equal(okRes.unlockedChangedRatio, 1);

    // 篡改锁定区内部 1 个像素
    const tamperIdx = (15 * w + 15) * 4;
    rgbaB[tamperIdx] = 250;
    const failRes = lockEval.evaluatePixelLock(rgbaA, rgbaB, w, h, lockedMask);
    assert.equal(failRes.zeroDiffPass, false);
    assert.equal(failRes.changedPixels, 1);
    assert.ok(failRes.maxAbsDiff >= 130);
    assert.ok(Number.isFinite(failRes.psnr));
  });

  it('修改未锁定部件时，15 视角锁定剪影 IoU=1.000 且三视图与材质冻结全部通过', () => {
    const before = buildLampAsset();
    const after = structuredClone(before);
    after.draft.parts = shapeModel.updatePart(after.draft.parts, 'shade', { width: 450, depth: 280 }, after);

    const report = lockEval.evaluateMultiViewLockConsistency(before, after, { width: 160, height: 160 });
    assert.equal(report.pass, true);
    assert.equal(report.totalViews, 15);
    assert.equal(report.passedViews, 15);
    assert.equal(report.minLockedIoU, 1);
    assert.equal(report.meanLockedIoU, 1);
    assert.equal(report.maxCentroidShiftPx, 0);
    assert.equal(report.nodeCheck.bitExact, true);
    assert.equal(report.nodeCheck.maxNodeErrorPx, 0);
    assert.equal(report.orthoCheck.ok, true);
    assert.equal(report.materialFreezeCheck.ok, true);
    assert.ok(report.meanUnlockedChangeRatio > 0.05);

    const md = lockEval.formatMarkdownReport({
      mode: 'test',
      cases: [{ label: '台灯', expectPass: true, report }]
    });
    assert.ok(md.includes('台灯'));
    assert.ok(md.includes('PASS'));
  });

  it('篡改已锁定部件时，多视角 IoU 与节点校验必须检出失败', () => {
    const before = buildLampAsset();
    const tampered = structuredClone(before);
    tampered.draft.parts = tampered.draft.parts.map(p => (
      p.id === 'base' ? { ...p, x: p.x + 64, width: p.width + 90 } : p
    ));

    const report = lockEval.evaluateMultiViewLockConsistency(before, tampered, {
      width: 160, height: 160, requireUnlockedChange: false
    });
    assert.equal(report.pass, false);
    assert.ok(report.minLockedIoU < 0.90);
    assert.equal(report.nodeCheck.bitExact, false);
    assert.ok(report.nodeCheck.maxNodeErrorPx > 50);
  });
});

describe('精细微调场景板独立控制器 (dist/shape-scene-controller.js)', () => {
  it('正确导出工厂函数、常量与轨道角换算工具', () => {
    assert.equal(typeof sceneControllerFactory, 'function');
    assert.equal(sceneControllerFactory.create, sceneControllerFactory);
    assert.ok(Array.isArray(sceneControllerFactory.SCENE_SWATCHES));
    assert.equal(sceneControllerFactory.SCENE_URL_CACHE_LIMIT, 12);
    assert.deepEqual(
      sceneControllerFactory.orbitToDegrees({ az: Math.PI / 2, el: Math.PI / 6 }),
      { azimuth: 90, elevation: 30 }
    );
    // orbitToRenderAngles 与 shape-peek 的 +orbit.az 投影方向完全一致（抵消 block-render 内部的 -azimuth 符号）
    const blockRender = require('./dist/block-render.js');
    const renderDeg = sceneControllerFactory.orbitToRenderAngles({ az: Math.PI / 6, el: Math.PI / 12 });
    assert.deepEqual(renderDeg, { azimuth: 330, elevation: 15 });
    const sig = blockRender.viewSignature(buildLampAsset().draft.parts, renderDeg.azimuth, renderDeg.elevation);
    assert.ok(sig.frontFaceX > 256, '正 orbit.az 时 block-render 正面偏移方向必须与 shape-peek 一致');
  });

  it('支持无头实例化、开闭钩子、工具切换与 dispose 清理', () => {
    let beforeOpenCalls = 0;
    let afterCloseCalls = 0;
    const ctrl = sceneControllerFactory({
      $: () => null,
      docRef: null,
      winRef: { addEventListener: () => {} },
      onBeforeOpen: () => { beforeOpenCalls += 1; },
      onAfterClose: () => { afterCloseCalls += 1; }
    });

    assert.equal(ctrl.isOpen(), false);
    assert.equal(ctrl.hasResult(), false);
    assert.equal(ctrl.getTool(), 'select');

    ctrl.setTool('brush');
    assert.equal(ctrl.getTool(), 'brush');
    ctrl.setTool('invalid');
    assert.equal(ctrl.getTool(), 'select');

    ctrl.setOpen(true);
    assert.equal(ctrl.isOpen(), true);
    assert.equal(beforeOpenCalls, 1);

    ctrl.setOpen(false);
    assert.equal(ctrl.isOpen(), false);
    assert.equal(afterCloseCalls, 1);

    assert.doesNotThrow(() => ctrl.dispose(false));
  });

  it('shape-studio.html 与 shape-studio.js 正确接入 shape-scene-controller.js', () => {
    const html = fs.readFileSync(path.join(__dirname, 'dist', 'shape-studio.html'), 'utf8');
    const js = fs.readFileSync(path.join(__dirname, 'dist', 'shape-studio.js'), 'utf8');
    const idxCtrl = html.indexOf('shape-scene-controller.js');
    const idxStudio = html.indexOf('shape-studio.js');
    assert.ok(idxCtrl > 0 && idxStudio > idxCtrl, 'shape-scene-controller.js 必须在 shape-studio.js 之前加载');
    assert.ok(js.includes('window.WuyingShapeSceneController'), 'shape-studio.js 应调用 WuyingShapeSceneController');
    assert.ok(js.split('\n').length < 1400, '拆分后 shape-studio.js 行数应显著下降');
  });
});
