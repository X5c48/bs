// 多视角局部锁定 IoU 自动化评测核心库（零 Canvas 依赖，Node 与浏览器双端 UMD 通用）
// 服务于「精细微调」模块（规划 §0.3 / §6.7）：
// 1) 纯 JS 扫描线多边形光栅化 + 固定参考相机帧 3D 投影（消除未锁部件形变引起的全局重居中偏移）
// 2) 多视角锁定部件剪影 IoU / Dice / 质心偏移 / 包围盒偏差评测（阈值 IoU >= 0.90）
// 3) 阶段 3 节点级位精确校验（0.00 px）+ 像素级锁定区域零差异校验（MAE / PSNR）
// 4) 三视图包围盒对齐校验（< 3%）+ 锁定部件材质冻结指令一致性校验
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./shape-model.js'),
      require('./block-render.js'),
      require('./ortho-sheet.js'),
      require('./design-model.js')
    );
  } else {
    root.WuyingLockIouEval = factory(
      root.WuyingShapeModel,
      root.WuyingBlockRender,
      root.WuyingOrthoSheet,
      root.WuyingDesignModel
    );
  }
})(globalThis, function (shapeModel, blockRender, orthoSheet, designModel) {
  'use strict';

  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  const round = (v, digits = 4) => {
    if (!Number.isFinite(v)) return v;
    const f = 10 ** digits;
    return Math.round(v * f) / f;
  };

  // 默认 15 视角矩阵：12 方位（每 30° 环绕，俯仰 15°）+ 正视 / 右侧视 / 顶俯视
  const DEFAULT_VIEWS = [
    ...Array.from({ length: 12 }, (_, i) => ({
      name: `ring-${String(i * 30).padStart(3, '0')}`,
      azimuth: i * 30,
      elevation: 15
    })),
    { name: 'front-0', azimuth: 0, elevation: 0 },
    { name: 'side-90', azimuth: 90, elevation: 0 },
    { name: 'top-80', azimuth: 0, elevation: 80 }
  ];

  // 从资产解析部件清单与方案级锁定表（优先 design.locks，兜底 part.locked）
  function resolveLockedSet(asset) {
    const locks = designModel?.locksOf ? designModel.locksOf(asset) : {};
    const parts = Array.isArray(asset?.draft?.parts) ? asset.draft.parts : [];
    const set = new Set();
    for (const part of parts) {
      const isLocked = Object.prototype.hasOwnProperty.call(locks, part.id) ? !!locks[part.id] : !!part.locked;
      if (isLocked) set.add(part.id);
    }
    return set;
  }

  // 计算一组部件的共享世界参考相机帧（中心 cx,cy,cz 与外接球半径 radius）
  function computeReferenceFrame(parts) {
    const list = shapeModel.normalizeParts ? shapeModel.normalizeParts(parts || []) : (parts || []);
    if (!list.length) return { cx: 0, cy: 0, cz: 0, radius: 1 };
    const boxes = list.map(p => shapeModel.outlineBounds(p));
    const depth = shapeModel.depthSpan(list);
    const cx = (Math.min(...boxes.map(b => b.x)) + Math.max(...boxes.map(b => b.x + b.width))) / 2;
    const cy = (Math.min(...boxes.map(b => b.y)) + Math.max(...boxes.map(b => b.y + b.height))) / 2;
    const cz = (depth.min + depth.max) / 2;
    let radius = 1;
    for (const part of list) {
      const centered = { ...part, x: part.x - cx, y: part.y - cy, z: part.z - cz };
      const farZ = Math.abs(centered.z) + centered.depth / 2;
      for (const p of shapeModel.polygon(centered)) {
        radius = Math.max(radius, Math.hypot(p.x, p.y, farZ));
      }
    }
    return { cx, cy, cz, radius };
  }

  // 在固定参考相机帧下投影全部部件面片（与 block-render.js 球面坐标和透视公式严格对齐）
  function projectPartsFixedFrame(parts, { azimuth = 0, elevation = 0, width = 256, height = 256, frame = null } = {}) {
    const list = shapeModel.normalizeParts ? shapeModel.normalizeParts(parts || []) : (parts || []);
    if (!list.length) {
      return { faces: [], frame: frame || { cx: 0, cy: 0, cz: 0, radius: 1 }, width, height, azimuth: 0, elevation: 0 };
    }
    const ref = frame || computeReferenceFrame(list);
    const normAz = ((Number(azimuth) || 0) % 360 + 360) % 360;
    const normEl = clamp(Number(elevation) || 0, -85, 85);
    const az = -normAz * Math.PI / 180;
    const el = normEl * Math.PI / 180;
    const radius = Math.max(1, ref.radius);
    const scale = Math.min(width, height) * 0.40 / radius;
    const oblique = Math.abs(Math.sin(az)) > 0.05 || (Math.abs(el) > 0.05 && Math.abs(el) < 1.45);
    const fov = radius * 6.5;

    const rawFaces = [];
    list.forEach((part, partIndex) => {
      const centered = { ...part, x: part.x - ref.cx, y: part.y - ref.cy, z: part.z - ref.cz };
      const pFaces = shapeModel.blockFaces(centered, az, el);
      for (const f of pFaces) {
        const avgD = f.points.reduce((s, pt) => s + pt.d, 0) / Math.max(1, f.points.length);
        rawFaces.push({
          id: f.id,
          partId: part.id,
          partName: part.name || part.id,
          partIndex,
          locked: !!part.locked,
          avgD,
          points: f.points.map(p => {
            const persp = oblique ? fov / Math.max(radius * 2, fov + p.d) : 1;
            return {
              x: width / 2 + p.x * scale * persp,
              y: height / 2 + p.y * scale * persp
            };
          })
        });
      }
    });

    rawFaces.sort((a, b) => b.avgD - a.avgD);
    return { faces: rawFaces, frame: ref, width, height, azimuth: normAz, elevation: normEl };
  }

  // 纯 JS 偶奇扫描线多边形填充（零外部依赖，支持凹多边形与任意多个面片）
  function rasterizePolygons(polygons, width, height, value = 1, targetMask = null) {
    const mask = targetMask || new Uint8Array(width * height);
    if (!Array.isArray(polygons) || !polygons.length) return mask;
    for (const poly of polygons) {
      if (!Array.isArray(poly) || poly.length < 3) continue;
      let minY = Infinity, maxY = -Infinity;
      for (const pt of poly) {
        if (pt.y < minY) minY = pt.y;
        if (pt.y > maxY) maxY = pt.y;
      }
      const y0 = Math.max(0, Math.floor(minY));
      const y1 = Math.min(height - 1, Math.ceil(maxY));
      if (y0 > y1) continue;
      const n = poly.length;
      const xs = [];
      for (let y = y0; y <= y1; y += 1) {
        const sy = y + 0.5;
        xs.length = 0;
        for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
          const a = poly[i], b = poly[j];
          if ((a.y <= sy && b.y > sy) || (b.y <= sy && a.y > sy)) {
            const t = (sy - a.y) / (b.y - a.y);
            xs.push(a.x + t * (b.x - a.x));
          }
        }
        if (xs.length < 2) continue;
        xs.sort((u, v) => u - v);
        const rowOffset = y * width;
        for (let k = 0; k + 1 < xs.length; k += 2) {
          const x0 = Math.max(0, Math.ceil(xs[k] - 0.5));
          const x1 = Math.min(width - 1, Math.floor(xs[k + 1] - 0.5));
          for (let x = x0; x <= x1; x += 1) {
            mask[rowOffset + x] = value;
          }
        }
      }
    }
    return mask;
  }

  // 计算两张二值掩膜的 IoU、Dice、质心像素偏移和包围盒偏差率
  function computeMaskIoU(maskA, maskB, width, height) {
    const total = width * height;
    let inter = 0, union = 0, areaA = 0, areaB = 0;
    let sumAx = 0, sumAy = 0, sumBx = 0, sumBy = 0;
    let minAx = Infinity, maxAx = -Infinity, minAy = Infinity, maxAy = -Infinity;
    let minBx = Infinity, maxBx = -Infinity, minBy = Infinity, maxBy = -Infinity;

    for (let idx = 0; idx < total; idx += 1) {
      const a = maskA[idx] > 0;
      const b = maskB[idx] > 0;
      if (!a && !b) continue;
      const x = idx % width;
      const y = (idx - x) / width;
      if (a) {
        areaA += 1; sumAx += x; sumAy += y;
        if (x < minAx) minAx = x; if (x > maxAx) maxAx = x;
        if (y < minAy) minAy = y; if (y > maxAy) maxAy = y;
      }
      if (b) {
        areaB += 1; sumBx += x; sumBy += y;
        if (x < minBx) minBx = x; if (x > maxBx) maxBx = x;
        if (y < minBy) minBy = y; if (y > maxBy) maxBy = y;
      }
      if (a && b) inter += 1;
      union += 1;
    }

    const iou = union > 0 ? inter / union : 1;
    const dice = (areaA + areaB) > 0 ? (2 * inter) / (areaA + areaB) : 1;
    let centroidShiftPx = 0;
    if (areaA > 0 && areaB > 0) {
      centroidShiftPx = Math.hypot(sumAx / areaA - sumBx / areaB, sumAy / areaA - sumBy / areaB);
    } else if (areaA !== areaB) {
      centroidShiftPx = Math.hypot(width, height);
    }

    let bboxDeviationRatio = 0;
    if (areaA > 0 && areaB > 0) {
      const wA = maxAx - minAx + 1, hA = maxAy - minAy + 1;
      const wB = maxBx - minBx + 1, hB = maxBy - minBy + 1;
      const refDim = Math.max(1, Math.max(wA, hA, wB, hB));
      bboxDeviationRatio = Math.max(
        Math.abs(minAx - minBx),
        Math.abs(maxAx - maxBx),
        Math.abs(minAy - minBy),
        Math.abs(maxAy - maxBy)
      ) / refDim;
    } else if (areaA !== areaB) {
      bboxDeviationRatio = 1;
    }

    return {
      iou: round(iou, 4),
      dice: round(dice, 4),
      intersection: inter,
      union,
      areaA,
      areaB,
      centroidShiftPx: round(centroidShiftPx, 3),
      bboxDeviationRatio: round(bboxDeviationRatio, 4)
    };
  }

  // 阶段 3 像素级锁定一致性校验（在锁定掩膜内统计 RGB 像素差异、变化率与 PSNR）
  function evaluatePixelLock(rgbaA, rgbaB, width, height, lockedMask, { diffThreshold = 0 } = {}) {
    const total = width * height;
    let lockedPixels = 0;
    let changedPixels = 0;
    let sumAbsDiff = 0;
    let sumSqDiff = 0;
    let maxAbsDiff = 0;
    let unlockedPixels = 0;
    let unlockedChangedPixels = 0;

    for (let idx = 0; idx < total; idx += 1) {
      const off = idx * 4;
      const dr = Math.abs((rgbaA[off] || 0) - (rgbaB[off] || 0));
      const dg = Math.abs((rgbaA[off + 1] || 0) - (rgbaB[off + 1] || 0));
      const db = Math.abs((rgbaA[off + 2] || 0) - (rgbaB[off + 2] || 0));
      const maxCh = Math.max(dr, dg, db);
      if (lockedMask[idx] > 0) {
        lockedPixels += 1;
        sumAbsDiff += (dr + dg + db) / 3;
        sumSqDiff += (dr * dr + dg * dg + db * db) / 3;
        if (maxCh > maxAbsDiff) maxAbsDiff = maxCh;
        if (maxCh > diffThreshold) changedPixels += 1;
      } else {
        unlockedPixels += 1;
        if (maxCh > diffThreshold) unlockedChangedPixels += 1;
      }
    }

    const meanAbsDiff = lockedPixels > 0 ? sumAbsDiff / lockedPixels : 0;
    const mse = lockedPixels > 0 ? sumSqDiff / lockedPixels : 0;
    const psnr = mse <= 1e-12 ? Infinity : 10 * Math.log10((255 * 255) / mse);
    const changedRatio = lockedPixels > 0 ? changedPixels / lockedPixels : 0;
    const unlockedChangedRatio = unlockedPixels > 0 ? unlockedChangedPixels / unlockedPixels : 0;

    return {
      lockedPixels,
      changedPixels,
      changedRatio: round(changedRatio, 6),
      meanAbsDiff: round(meanAbsDiff, 4),
      maxAbsDiff,
      psnr: Number.isFinite(psnr) ? round(psnr, 2) : Infinity,
      unlockedChangedRatio: round(unlockedChangedRatio, 4),
      zeroDiffPass: changedPixels === 0
    };
  }

  // 节点级位精确锁定检查：比对修改前后所有锁定部件的世界坐标轮廓顶点与深度参数
  function evaluateLockedNodes(assetBefore, assetAfter) {
    const lockedBefore = resolveLockedSet(assetBefore);
    const partsBefore = shapeModel.normalizeParts(assetBefore?.draft?.parts || []);
    const partsAfter = shapeModel.normalizeParts(assetAfter?.draft?.parts || []);
    const afterById = new Map(partsAfter.map(p => [p.id, p]));

    let maxNodeErrorPx = 0;
    let missingCount = 0;
    const details = [];

    for (const before of partsBefore) {
      if (!lockedBefore.has(before.id)) continue;
      const after = afterById.get(before.id);
      if (!after) {
        missingCount += 1;
        maxNodeErrorPx = Infinity;
        details.push({ id: before.id, name: before.name, missing: true, maxErrorPx: Infinity });
        continue;
      }
      const polyA = shapeModel.polygon(before);
      const polyB = shapeModel.polygon(after);
      let partErr = Math.max(
        Math.abs((before.z || 0) - (after.z || 0)),
        Math.abs((before.depth || 0) - (after.depth || 0))
      );
      if (polyA.length !== polyB.length) {
        partErr = Infinity;
      } else {
        for (let i = 0; i < polyA.length; i += 1) {
          partErr = Math.max(partErr, Math.hypot(polyA[i].x - polyB[i].x, polyA[i].y - polyB[i].y));
        }
      }
      if (partErr > maxNodeErrorPx) maxNodeErrorPx = partErr;
      details.push({
        id: before.id,
        name: before.name,
        missing: false,
        maxErrorPx: Number.isFinite(partErr) ? round(partErr, 4) : Infinity
      });
    }

    return {
      lockedCount: lockedBefore.size,
      missingCount,
      maxNodeErrorPx: Number.isFinite(maxNodeErrorPx) ? round(maxNodeErrorPx, 4) : Infinity,
      bitExact: missingCount === 0 && maxNodeErrorPx <= 1e-6,
      details
    };
  }

  // 三视图共享包围盒对齐检查（直接复用 WuyingOrthoSheet.checkAlignment）
  function evaluateTriViewAlignment(asset, threshold = 0.03) {
    const parts = shapeModel.normalizeParts(asset?.draft?.parts || []);
    if (!parts.length || !orthoSheet) {
      return { ok: true, maxDiff: 0, threshold, checks: [] };
    }
    const frontBoxes = parts.map(p => ({ box: shapeModel.outlineBounds(p) }));
    const sideBoxes = parts.map(p => ({ box: shapeModel.sideRect(p) }));
    const topBoxes = parts.map(p => ({ box: shapeModel.topRect(p) }));
    const frontBox = orthoSheet.viewBounds(frontBoxes);
    const sideBox = orthoSheet.viewBounds(sideBoxes);
    const topBox = orthoSheet.viewBounds(topBoxes);
    return orthoSheet.checkAlignment(frontBox, sideBox, topBox, threshold);
  }

  // 锁定部件材质冻结提示词一致性检查（确保编辑未锁部件后，中英文冻结指令保持不变）
  function evaluateMaterialFreeze(assetBefore, assetAfter) {
    if (!blockRender?.lockedMaterialDirective) {
      return { ok: true, zhBefore: '', zhAfter: '', enBefore: '', enAfter: '' };
    }
    const zhBefore = blockRender.lockedMaterialDirective(assetBefore, { lang: 'zh' });
    const zhAfter = blockRender.lockedMaterialDirective(assetAfter, { lang: 'zh' });
    const enBefore = blockRender.lockedMaterialDirective(assetBefore, { lang: 'en' });
    const enAfter = blockRender.lockedMaterialDirective(assetAfter, { lang: 'en' });
    return {
      ok: zhBefore === zhAfter && enBefore === enAfter,
      zhBefore,
      zhAfter,
      enBefore,
      enAfter
    };
  }

  // 构建正视图锁定部件掩膜（供阶段 3 像素级锁定评测使用）
  function buildFrontLockedMask(asset, width, height) {
    const lockedSet = resolveLockedSet(asset);
    const parts = shapeModel.normalizeParts(asset?.draft?.parts || []);
    const srcW = Math.max(1, Number(asset?.width) || width);
    const srcH = Math.max(1, Number(asset?.height) || height);
    const sx = width / srcW;
    const sy = height / srcH;
    const polygons = [];
    for (const part of parts) {
      if (!lockedSet.has(part.id)) continue;
      polygons.push(shapeModel.polygon(part).map(p => ({ x: p.x * sx, y: p.y * sy })));
    }
    return rasterizePolygons(polygons, width, height);
  }

  // 主评测入口：多视角局部锁定一致性评测
  function evaluateMultiViewLockConsistency(assetBefore, assetAfter, options = {}) {
    const width = Math.max(64, Math.round(Number(options.width) || 256));
    const height = Math.max(64, Math.round(Number(options.height) || 256));
    const views = Array.isArray(options.views) && options.views.length ? options.views : DEFAULT_VIEWS;
    const iouThreshold = Number.isFinite(options.iouThreshold) ? options.iouThreshold : 0.90;
    const alignThreshold = Number.isFinite(options.alignThreshold) ? options.alignThreshold : 0.03;
    const requireUnlockedChange = options.requireUnlockedChange !== false;

    const partsBefore = shapeModel.normalizeParts(assetBefore?.draft?.parts || []);
    const partsAfter = shapeModel.normalizeParts(assetAfter?.draft?.parts || []);
    const lockedBefore = resolveLockedSet(assetBefore);
    const lockedAfter = resolveLockedSet(assetAfter);
    // 参考帧以修改前部件集合为准，保证多视角评估在同一固定机位世界坐标系下进行
    const refFrame = options.autoFrame ? null : computeReferenceFrame(partsBefore);

    const perView = [];
    let sumLockedIoU = 0;
    let minLockedIoU = 1;
    let maxCentroidShiftPx = 0;
    let maxBboxDeviation = 0;
    let sumUnlockedChange = 0;
    let passedViews = 0;

    for (const view of views) {
      const projA = projectPartsFixedFrame(partsBefore, {
        azimuth: view.azimuth, elevation: view.elevation, width, height, frame: refFrame
      });
      const projB = projectPartsFixedFrame(partsAfter, {
        azimuth: view.azimuth, elevation: view.elevation, width, height, frame: refFrame
      });

      const lockedPolysA = projA.faces.filter(f => lockedBefore.has(f.partId)).map(f => f.points);
      const lockedPolysB = projB.faces.filter(f => lockedAfter.has(f.partId)).map(f => f.points);
      const unlockedPolysA = projA.faces.filter(f => !lockedBefore.has(f.partId)).map(f => f.points);
      const unlockedPolysB = projB.faces.filter(f => !lockedAfter.has(f.partId)).map(f => f.points);

      const lockedMaskA = rasterizePolygons(lockedPolysA, width, height);
      const lockedMaskB = rasterizePolygons(lockedPolysB, width, height);
      const unlockedMaskA = rasterizePolygons(unlockedPolysA, width, height);
      const unlockedMaskB = rasterizePolygons(unlockedPolysB, width, height);

      const lockedMetrics = computeMaskIoU(lockedMaskA, lockedMaskB, width, height);
      const unlockedMetrics = computeMaskIoU(unlockedMaskA, unlockedMaskB, width, height);
      const unlockedChangeRatio = round(1 - unlockedMetrics.iou, 4);
      const viewPass = lockedMetrics.iou >= iouThreshold;

      if (viewPass) passedViews += 1;
      sumLockedIoU += lockedMetrics.iou;
      if (lockedMetrics.iou < minLockedIoU) minLockedIoU = lockedMetrics.iou;
      if (lockedMetrics.centroidShiftPx > maxCentroidShiftPx) maxCentroidShiftPx = lockedMetrics.centroidShiftPx;
      if (lockedMetrics.bboxDeviationRatio > maxBboxDeviation) maxBboxDeviation = lockedMetrics.bboxDeviationRatio;
      sumUnlockedChange += unlockedChangeRatio;

      perView.push({
        name: view.name || `az${view.azimuth}_el${view.elevation}`,
        azimuth: view.azimuth,
        elevation: view.elevation,
        lockedIoU: lockedMetrics.iou,
        lockedDice: lockedMetrics.dice,
        centroidShiftPx: lockedMetrics.centroidShiftPx,
        bboxDeviationRatio: lockedMetrics.bboxDeviationRatio,
        lockedAreaA: lockedMetrics.areaA,
        lockedAreaB: lockedMetrics.areaB,
        unlockedIoU: unlockedMetrics.iou,
        unlockedChangeRatio,
        pass: viewPass
      });
    }

    const totalViews = perView.length;
    const meanLockedIoU = totalViews > 0 ? round(sumLockedIoU / totalViews, 4) : 1;
    const meanUnlockedChangeRatio = totalViews > 0 ? round(sumUnlockedChange / totalViews, 4) : 0;
    const nodeCheck = evaluateLockedNodes(assetBefore, assetAfter);
    const orthoCheck = evaluateTriViewAlignment(assetAfter, alignThreshold);
    const materialFreezeCheck = evaluateMaterialFreeze(assetBefore, assetAfter);

    let pixelLockCheck = null;
    if (options.rgbaBefore && options.rgbaAfter && options.pixelWidth && options.pixelHeight) {
      const frontMask = buildFrontLockedMask(assetBefore, options.pixelWidth, options.pixelHeight);
      pixelLockCheck = evaluatePixelLock(
        options.rgbaBefore,
        options.rgbaAfter,
        options.pixelWidth,
        options.pixelHeight,
        frontMask,
        { diffThreshold: options.pixelDiffThreshold || 0 }
      );
    }

    const unlockedEditedOk = !requireUnlockedChange || meanUnlockedChangeRatio > 0;
    const pass = (
      passedViews === totalViews &&
      minLockedIoU >= iouThreshold &&
      nodeCheck.bitExact &&
      orthoCheck.ok &&
      materialFreezeCheck.ok &&
      unlockedEditedOk &&
      (!pixelLockCheck || pixelLockCheck.zeroDiffPass)
    );

    return {
      name: options.name || assetAfter?.name || assetBefore?.name || 'unnamed',
      width,
      height,
      iouThreshold,
      alignThreshold,
      lockedCount: lockedBefore.size,
      totalParts: partsAfter.length,
      totalViews,
      passedViews,
      meanLockedIoU,
      minLockedIoU: round(minLockedIoU, 4),
      maxCentroidShiftPx: round(maxCentroidShiftPx, 3),
      maxBboxDeviationRatio: round(maxBboxDeviation, 4),
      meanUnlockedChangeRatio,
      nodeCheck,
      orthoCheck,
      materialFreezeCheck,
      pixelLockCheck,
      pass,
      perView
    };
  }

  // 生成论文/汇报级 Markdown 评测报告
  function formatMarkdownReport(suite) {
    const cases = Array.isArray(suite?.cases) ? suite.cases : [];
    const lines = [
      '# 物映平台 · 精细微调多视角局部锁定 IoU 自动化评测报告',
      '',
      `- 生成时间：${suite?.generatedAt || new Date().toISOString()}`,
      `- 评测模式：${suite?.mode || 'offline'}`,
      `- 渲染分辨率：${suite?.resolution || '256×256'} · 视角矩阵：${suite?.viewCount || DEFAULT_VIEWS.length} 视角（12 方位 30° 环绕 + 正/侧/俯视）`,
      `- 判定阈值：锁定部件多视角剪影 IoU ≥ 0.90 · 节点位精确误差 = 0.00 px · 三视图对齐偏差 < 3.0% · 阶段 3 锁定区像素零差异`,
      '',
      '## 汇总结果',
      '',
      '| 用例 | 类型 | 锁定/总部件 | 通过视角 | 平均锁定 IoU | 最低锁定 IoU | 最大质心偏移 | 节点误差 | 三视图偏差 | 未锁区变化率 | 像素锁 | 结论 |',
      '| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |'
    ];

    for (const c of cases) {
      const r = c.report;
      const role = c.expectPass === false ? '负对照(篡改检测)' : '正例(局部锁定)';
      const nodeTxt = r.nodeCheck.bitExact ? '0.00 px' : `${r.nodeCheck.maxNodeErrorPx} px`;
      const orthoTxt = `${(r.orthoCheck.maxDiff * 100).toFixed(2)}%`;
      const unlockTxt = `${(r.meanUnlockedChangeRatio * 100).toFixed(1)}%`;
      const pixelTxt = r.pixelLockCheck
        ? (r.pixelLockCheck.zeroDiffPass ? '0 diff (∞ dB)' : `${(r.pixelLockCheck.changedRatio * 100).toFixed(2)}%`)
        : '—';
      const verdict = c.expectPass === false
        ? (!r.pass ? 'PASS（成功检出篡改）' : 'FAIL（漏检篡改）')
        : (r.pass ? 'PASS' : 'FAIL');
      lines.push(
        `| ${c.label} | ${role} | ${r.lockedCount}/${r.totalParts} | ${r.passedViews}/${r.totalViews} | ${r.meanLockedIoU.toFixed(4)} | ${r.minLockedIoU.toFixed(4)} | ${r.maxCentroidShiftPx.toFixed(2)} px | ${nodeTxt} | ${orthoTxt} | ${unlockTxt} | ${pixelTxt} | ${verdict} |`
      );
    }

    lines.push('', '## 分视角明细（正例最低 IoU 与未锁区响应）', '');
    for (const c of cases) {
      const r = c.report;
      lines.push(`### ${c.label}`);
      lines.push('');
      lines.push('| 视角 | 方位° | 俯仰° | 锁定 IoU | 锁定 Dice | 质心偏移(px) | 未锁区变化率 | 判定 |');
      lines.push('| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |');
      for (const v of r.perView) {
        lines.push(`| ${v.name} | ${v.azimuth}° | ${v.elevation}° | ${v.lockedIoU.toFixed(4)} | ${v.lockedDice.toFixed(4)} | ${v.centroidShiftPx.toFixed(2)} | ${(v.unlockedChangeRatio * 100).toFixed(1)}% | ${v.pass ? 'PASS' : 'FAIL'} |`);
      }
      lines.push('');
    }

    return lines.join('\n');
  }

  return {
    DEFAULT_VIEWS,
    resolveLockedSet,
    computeReferenceFrame,
    projectPartsFixedFrame,
    rasterizePolygons,
    computeMaskIoU,
    evaluatePixelLock,
    evaluateLockedNodes,
    evaluateTriViewAlignment,
    evaluateMaterialFreeze,
    buildFrontLockedMask,
    evaluateMultiViewLockConsistency,
    formatMarkdownReport
  };
});
