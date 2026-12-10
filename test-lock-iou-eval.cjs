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
    assert.equal(report.evaluationKind, 'geometricSanityCheck');
    assert.equal(report.geometricSanityCheck.isSelfProjectionCheck, true);
  });

  it('evaluateRenderedConsistency：容忍锁定区轻微光影噪声，同时检出轮廓偏移并统计未锁区有效编辑', () => {
    const w = 64, h = 64;
    // 锁定区在左半区 [4..30, 8..56]，内部带清晰几何边缘（模拟产品轮廓纹理）
    const lockedMask = lockEval.rasterizePolygons([[{ x: 4, y: 8 }, { x: 30, y: 8 }, { x: 30, y: 56 }, { x: 4, y: 56 }]], w, h);
    const beforeRgba = new Uint8ClampedArray(w * h * 4);
    const lockedAfterRgba = new Uint8ClampedArray(w * h * 4);
    const baselineAfterRgba = new Uint8ClampedArray(w * h * 4);

    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const idx = y * w + x;
        const off = idx * 4;
        // 锁定区内部构建一个清晰高亮矩形轮廓 [10..24, 18..46]
        const insideFeature = x >= 10 && x <= 24 && y >= 18 && y <= 46;
        const baseVal = insideFeature ? 210 : 60;
        beforeRgba[off] = baseVal;
        beforeRgba[off + 1] = baseVal;
        beforeRgba[off + 2] = baseVal;
        beforeRgba[off + 3] = 255;

        if (lockedMask[idx]) {
          // 物映局部锁定：锁定区仅有轻微光影噪声 (+6)，轮廓完全保持
          const noisy = Math.min(255, baseVal + 6);
          lockedAfterRgba[off] = noisy;
          lockedAfterRgba[off + 1] = noisy;
          lockedAfterRgba[off + 2] = noisy;
          lockedAfterRgba[off + 3] = 255;

          // Baseline（无锁定）：锁定区内部轮廓发生平移篡改（向右偏移 5px 且色偏）
          const shiftedFeature = x >= 15 && x <= 29 && y >= 22 && y <= 50;
          const badVal = shiftedFeature ? 185 : 95;
          baselineAfterRgba[off] = badVal;
          baselineAfterRgba[off + 1] = badVal - 15;
          baselineAfterRgba[off + 2] = badVal + 10;
          baselineAfterRgba[off + 3] = 255;
        } else {
          // 未锁区：两种方案都执行了明显的材质/光影重绘
          lockedAfterRgba[off] = 230;
          lockedAfterRgba[off + 1] = 120;
          lockedAfterRgba[off + 2] = 50;
          lockedAfterRgba[off + 3] = 255;

          baselineAfterRgba[off] = 225;
          baselineAfterRgba[off + 1] = 115;
          baselineAfterRgba[off + 2] = 55;
          baselineAfterRgba[off + 3] = 255;
        }
      }
    }

    const lockedReport = lockEval.evaluateRenderedConsistency(beforeRgba, lockedAfterRgba, w, h, lockedMask, {
      label: '台灯换材质与光影',
      diffThreshold: 12
    });
    assert.equal(lockedReport.evaluationKind, 'renderedConsistency');
    assert.equal(lockedReport.pass, true);
    assert.equal(lockedReport.lockedPreserveRatio, 1);
    assert.ok(lockedReport.lockedMae <= 6.01 && lockedReport.lockedMae >= 5.99);
    assert.ok(lockedReport.lockedPsnr > 30);
    assert.ok(lockedReport.edgeGradientCosine > 0.99, '轻微均匀光影噪声下 Sobel 边缘梯度相似度应接近 1');
    assert.equal(lockedReport.edgeOverlapIoU, 1);
    assert.equal(lockedReport.unlockedChangedRatio, 1);

    // 更严格容差 diffThreshold=4 时，+6 噪声应被判为超出容差
    const strictReport = lockEval.evaluateRenderedConsistency(beforeRgba, lockedAfterRgba, w, h, lockedMask, {
      diffThreshold: 4
    });
    assert.equal(strictReport.lockedPreserveRatio, 0);
    assert.equal(strictReport.pass, false);

    // Baseline 评测应检出轮廓偏移与保形失败
    const baselineReport = lockEval.evaluateRenderedConsistency(beforeRgba, baselineAfterRgba, w, h, lockedMask, {
      label: '台灯换材质与光影',
      diffThreshold: 12
    });
    assert.equal(baselineReport.pass, false);
    assert.ok(baselineReport.lockedMae > 30);
    assert.ok(baselineReport.lockedPreserveRatio < 0.2);
    assert.ok(baselineReport.edgeGradientCosine < 0.7);

    // Baseline vs 物映对比
    const cmp = lockEval.compareBaselineVsLocked(baselineReport, lockedReport);
    assert.equal(cmp.evaluationKind, 'renderedComparison');
    assert.equal(cmp.lockedWins, true);
    assert.ok(cmp.deltas.maeDelta < -20);
    assert.ok(cmp.deltas.maeReductionRatio > 0.7);
    assert.ok(cmp.deltas.preserveRatioDelta > 0.8);
    assert.ok(cmp.deltas.edgeCosineDelta > 0.2);

    // Markdown 报告应同时区分几何投影自检与真实渲染 Baseline vs 物映对比表
    const md = lockEval.formatMarkdownReport({
      mode: 'hybrid',
      cases: [],
      renderedComparisons: [{ label: '台灯换材质与光影', comparison: cmp }]
    });
    assert.ok(md.includes('geometricSanityCheck'));
    assert.ok(md.includes('renderedConsistency'));
    assert.ok(md.includes('Baseline（无锁定）'));
    assert.ok(md.includes('物映局部锁定'));
    assert.ok(md.includes('WIN / PASS'));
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
  });
});
