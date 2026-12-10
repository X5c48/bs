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

  // 真实渲染图像端到端一致性评测（纯 JS，零外部依赖）
  // 评估真实生成图（beforeRgba -> afterRgba）在锁定区域的保形度与未锁定区域的有效编辑响应：
  // 1) 锁定区像素 MAE / PSNR / 低误差保形率（支持 diffThreshold 容忍轻微光影噪声）
  // 2) 锁定区 Sobel 边缘梯度幅值余弦相似度、边缘重合 IoU 与边缘召回率（抗整体亮度/光影漂移）
  // 3) 未锁定区有效编辑变化率（验证“该改的改了、该锁的没变”）
  function evaluateRenderedConsistency(beforeRgba, afterRgba, width, height, lockedMask, options = {}) {
    const w = Math.max(1, Math.round(Number(width) || 0));
    const h = Math.max(1, Math.round(Number(height) || 0));
    const total = w * h;
    const diffThreshold = Number.isFinite(options.diffThreshold) ? Math.max(0, options.diffThreshold) : 12;
    const unlockedDiffThreshold = Number.isFinite(options.unlockedDiffThreshold)
      ? Math.max(0, options.unlockedDiffThreshold)
      : diffThreshold;
    const edgeThreshold = Number.isFinite(options.edgeThreshold) ? Math.max(1, options.edgeThreshold) : 24;
    const minPreserveRatio = Number.isFinite(options.minPreserveRatio) ? options.minPreserveRatio : 0.85;
    const minEdgeCosine = Number.isFinite(options.minEdgeCosine) ? options.minEdgeCosine : 0.85;
    const minUnlockedChangeRatio = Number.isFinite(options.minUnlockedChangeRatio) ? options.minUnlockedChangeRatio : 0.05;
    const requireUnlockedChange = options.requireUnlockedChange !== false;

    const grayA = new Float32Array(total);
    const grayB = new Float32Array(total);

    let lockedPixels = 0;
    let lockedPreservedPixels = 0;
    let lockedChangedPixels = 0;
    let sumLockedMae = 0;
    let sumLockedMse = 0;
    let lockedMaxAbsDiff = 0;

    let unlockedPixels = 0;
    let unlockedChangedPixels = 0;
    let sumUnlockedMae = 0;

    for (let idx = 0; idx < total; idx += 1) {
      const off = idx * 4;
      const rA = beforeRgba[off] || 0;
      const gA = beforeRgba[off + 1] || 0;
      const bA = beforeRgba[off + 2] || 0;
      const rB = afterRgba[off] || 0;
      const gB = afterRgba[off + 1] || 0;
      const bB = afterRgba[off + 2] || 0;

      grayA[idx] = 0.299 * rA + 0.587 * gA + 0.114 * bA;
      grayB[idx] = 0.299 * rB + 0.587 * gB + 0.114 * bB;

      const dr = Math.abs(rA - rB);
      const dg = Math.abs(gA - gB);
      const db = Math.abs(bA - bB);
      const maxCh = Math.max(dr, dg, db);
      const pixMae = (dr + dg + db) / 3;
      const pixMse = (dr * dr + dg * dg + db * db) / 3;

      if (lockedMask && lockedMask[idx] > 0) {
        lockedPixels += 1;
        sumLockedMae += pixMae;
        sumLockedMse += pixMse;
        if (maxCh > lockedMaxAbsDiff) lockedMaxAbsDiff = maxCh;
        if (maxCh <= diffThreshold) {
          lockedPreservedPixels += 1;
        } else {
          lockedChangedPixels += 1;
        }
      } else {
        unlockedPixels += 1;
        sumUnlockedMae += pixMae;
        if (maxCh > unlockedDiffThreshold) {
          unlockedChangedPixels += 1;
        }
      }
    }

    // 在锁定区域内部计算 Sobel 梯度幅值余弦相似度与边缘重合度
    // 优先仅在 3×3 邻域全部位于锁定掩膜内的内部像素上计算，避免未锁区合法重绘在掩膜边界引入伪梯度
    const isLockedAt = (x, y) => (
      x >= 0 && x < w && y >= 0 && y < h && lockedMask && lockedMask[y * w + x] > 0
    );
    const isInteriorLocked = (x, y) => (
      x > 0 && x < w - 1 && y > 0 && y < h - 1 &&
      isLockedAt(x - 1, y - 1) && isLockedAt(x, y - 1) && isLockedAt(x + 1, y - 1) &&
      isLockedAt(x - 1, y) && isLockedAt(x, y) && isLockedAt(x + 1, y) &&
      isLockedAt(x - 1, y + 1) && isLockedAt(x, y + 1) && isLockedAt(x + 1, y + 1)
    );
    const sampleGray = (arr, x, y) => {
      const cx = x < 0 ? 0 : (x >= w ? w - 1 : x);
      const cy = y < 0 ? 0 : (y >= h ? h - 1 : y);
      return arr[cy * w + cx];
    };
    const sobelMag = (arr, x, y) => {
      const tl = sampleGray(arr, x - 1, y - 1);
      const tc = sampleGray(arr, x, y - 1);
      const tr = sampleGray(arr, x + 1, y - 1);
      const ml = sampleGray(arr, x - 1, y);
      const mr = sampleGray(arr, x + 1, y);
      const bl = sampleGray(arr, x - 1, y + 1);
      const bc = sampleGray(arr, x, y + 1);
      const br = sampleGray(arr, x + 1, y + 1);
      const gx = (-tl + tr) + 2 * (-ml + mr) + (-bl + br);
      const gy = (-tl - 2 * tc - tr) + (bl + 2 * bc + br);
      return Math.hypot(gx, gy) / 4;
    };

    const accumulateSobel = requireInterior => {
      let count = 0;
      let dot = 0;
      let normA2 = 0;
      let normB2 = 0;
      let inter = 0;
      let union = 0;
      let cntA = 0;
      let cntB = 0;
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          if (requireInterior ? !isInteriorLocked(x, y) : !isLockedAt(x, y)) continue;
          count += 1;
          const magA = sobelMag(grayA, x, y);
          const magB = sobelMag(grayB, x, y);
          dot += magA * magB;
          normA2 += magA * magA;
          normB2 += magB * magB;
          const isEdgeA = magA >= edgeThreshold;
          const isEdgeB = magB >= edgeThreshold;
          if (isEdgeA) cntA += 1;
          if (isEdgeB) cntB += 1;
          if (isEdgeA && isEdgeB) inter += 1;
          if (isEdgeA || isEdgeB) union += 1;
        }
      }
      return { count, dot, normA2, normB2, inter, union, cntA, cntB };
    };

    let sobelStats = accumulateSobel(true);
    if (sobelStats.count === 0) sobelStats = accumulateSobel(false);
    const {
      dot: gradDot,
      normA2: gradNormA2,
      normB2: gradNormB2,
      inter: edgeInter,
      union: edgeUnion,
      cntA: edgeCountA,
      cntB: edgeCountB
    } = sobelStats;

    const lockedMae = lockedPixels > 0 ? sumLockedMae / lockedPixels : 0;
    const lockedMse = lockedPixels > 0 ? sumLockedMse / lockedPixels : 0;
    const lockedPsnr = lockedMse <= 1e-12 ? Infinity : 10 * Math.log10((255 * 255) / lockedMse);
    const lockedPreserveRatio = lockedPixels > 0 ? lockedPreservedPixels / lockedPixels : 1;
    const lockedChangedRatio = lockedPixels > 0 ? lockedChangedPixels / lockedPixels : 0;
    const unlockedMae = unlockedPixels > 0 ? sumUnlockedMae / unlockedPixels : 0;
    const unlockedChangedRatio = unlockedPixels > 0 ? unlockedChangedPixels / unlockedPixels : 0;

    let edgeGradientCosine = 1;
    if (gradNormA2 <= 1e-12 && gradNormB2 <= 1e-12) {
      edgeGradientCosine = 1;
    } else if (gradNormA2 <= 1e-12 || gradNormB2 <= 1e-12) {
      edgeGradientCosine = 0;
    } else {
      edgeGradientCosine = clamp(gradDot / (Math.sqrt(gradNormA2) * Math.sqrt(gradNormB2)), 0, 1);
    }
    const edgeOverlapIoU = edgeUnion > 0 ? edgeInter / edgeUnion : 1;
    const edgeRecall = edgeCountA > 0 ? edgeInter / edgeCountA : (edgeCountB === 0 ? 1 : 0);

    const unlockedEditedOk = !requireUnlockedChange || unlockedChangedRatio >= minUnlockedChangeRatio;
    const pass = (
      lockedPreserveRatio >= minPreserveRatio &&
      edgeGradientCosine >= minEdgeCosine &&
      unlockedEditedOk
    );

    return {
      evaluationKind: 'renderedConsistency',
      label: options.label || '',
      width: w,
      height: h,
      diffThreshold,
      unlockedDiffThreshold,
      edgeThreshold,
      lockedPixels,
      lockedPreservedPixels,
      lockedChangedPixels,
      lockedMae: round(lockedMae, 4),
      lockedMaxAbsDiff,
      lockedPsnr: Number.isFinite(lockedPsnr) ? round(lockedPsnr, 2) : Infinity,
      lockedPreserveRatio: round(lockedPreserveRatio, 4),
      lockedChangedRatio: round(lockedChangedRatio, 4),
      edgeGradientCosine: round(edgeGradientCosine, 4),
      edgeOverlapIoU: round(edgeOverlapIoU, 4),
      edgeRecall: round(edgeRecall, 4),
      unlockedPixels,
      unlockedChangedPixels,
      unlockedMae: round(unlockedMae, 4),
      unlockedChangedRatio: round(unlockedChangedRatio, 4),
      thresholds: {
        minPreserveRatio,
        minEdgeCosine,
        minUnlockedChangeRatio,
        requireUnlockedChange
      },
      pass
    };
  }

  // 对比 Baseline（无局部锁定）与物映局部锁定管线的真实渲染图像评测结果
  function compareBaselineVsLocked(baselineReport, lockedReport) {
    const base = baselineReport || {};
    const locked = lockedReport || {};
    const baseMae = Number(base.lockedMae) || 0;
    const lockedMae = Number(locked.lockedMae) || 0;
    const maeDelta = round(lockedMae - baseMae, 4);
    const maeReductionRatio = baseMae > 1e-6 ? round((baseMae - lockedMae) / baseMae, 4) : 0;

    let psnrDelta = 0;
    if (Number.isFinite(locked.lockedPsnr) && Number.isFinite(base.lockedPsnr)) {
      psnrDelta = round(locked.lockedPsnr - base.lockedPsnr, 2);
    } else if (locked.lockedPsnr === Infinity && Number.isFinite(base.lockedPsnr)) {
      psnrDelta = Infinity;
    } else if (Number.isFinite(locked.lockedPsnr) && base.lockedPsnr === Infinity) {
      psnrDelta = -Infinity;
    }

    const basePreserve = Number(base.lockedPreserveRatio) || 0;
    const lockedPreserve = Number(locked.lockedPreserveRatio) || 0;
    const preserveRatioDelta = round(lockedPreserve - basePreserve, 4);

    const baseEdge = Number(base.edgeGradientCosine) || 0;
    const lockedEdge = Number(locked.edgeGradientCosine) || 0;
    const edgeCosineDelta = round(lockedEdge - baseEdge, 4);

    const baseEdgeIoU = Number(base.edgeOverlapIoU) || 0;
    const lockedEdgeIoU = Number(locked.edgeOverlapIoU) || 0;
    const edgeOverlapDelta = round(lockedEdgeIoU - baseEdgeIoU, 4);

    const baseUnlock = Number(base.unlockedChangedRatio) || 0;
    const lockedUnlock = Number(locked.unlockedChangedRatio) || 0;
    const unlockedChangeDelta = round(lockedUnlock - baseUnlock, 4);

    const betterMae = lockedMae < baseMae - 1e-6;
    const betterPreserve = lockedPreserve > basePreserve + 1e-6;
    const betterEdge = lockedEdge > baseEdge + 1e-6;
    const noRegression = (
      lockedMae <= baseMae + 1e-6 &&
      lockedPreserve >= basePreserve - 1e-6 &&
      lockedEdge >= baseEdge - 1e-6
    );
    const lockedWins = noRegression && (betterMae || betterPreserve || betterEdge);

    return {
      evaluationKind: 'renderedComparison',
      label: locked.label || base.label || 'Baseline vs 物映局部锁定',
      baseline: base,
      locked,
      deltas: {
        maeDelta,
        maeReductionRatio,
        psnrDelta,
        preserveRatioDelta,
        edgeCosineDelta,
        edgeOverlapDelta,
        unlockedChangeDelta
      },
      lockedWins,
      summary: lockedWins
        ? `物映局部锁定优于 Baseline（锁定区 MAE 变化 ${maeDelta}，保形率 ${(preserveRatioDelta * 100).toFixed(1)} pp，边缘相似度 ${(edgeCosineDelta * 100).toFixed(1)} pp）`
        : '物映局部锁定未显著优于 Baseline，需核查掩膜与渲染约束'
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
    let renderedConsistency = null;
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
      renderedConsistency = evaluateRenderedConsistency(
        options.rgbaBefore,
        options.rgbaAfter,
        options.pixelWidth,
        options.pixelHeight,
        frontMask,
        {
          label: options.name || assetAfter?.name || assetBefore?.name || '',
          diffThreshold: Number.isFinite(options.renderedDiffThreshold) ? options.renderedDiffThreshold : 12,
          requireUnlockedChange,
          ...(options.renderedOptions || {})
        }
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

    const geometricSanityCheck = {
      isSelfProjectionCheck: true,
      note: '基于同一份 2.5D 矢量部件几何投影的离线自检，仅用于回归防篡改校验，不替代真实生成图像的端到端评测',
      totalViews,
      passedViews,
      meanLockedIoU,
      minLockedIoU: round(minLockedIoU, 4),
      maxCentroidShiftPx: round(maxCentroidShiftPx, 3),
      maxBboxDeviationRatio: round(maxBboxDeviation, 4),
      meanUnlockedChangeRatio,
      nodeBitExact: nodeCheck.bitExact,
      orthoOk: orthoCheck.ok,
      materialFreezeOk: materialFreezeCheck.ok,
      pass
    };

    return {
      evaluationKind: 'geometricSanityCheck',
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
      geometricSanityCheck,
      renderedConsistency,
      pass,
      perView
    };
  }

  // 生成论文/汇报级 Markdown 评测报告（明确区分几何投影自检与真实渲染图像评测）
  function formatMarkdownReport(suite) {
    const cases = Array.isArray(suite?.cases) ? suite.cases : [];
    const renderedComparisons = Array.isArray(suite?.renderedComparisons) ? suite.renderedComparisons : [];
    const renderedCases = Array.isArray(suite?.renderedCases) ? suite.renderedCases : [];
    const fmtPsnr = v => (v === Infinity ? '∞ dB' : `${Number(v || 0).toFixed(2)} dB`);
    const lines = [
      '# 物映平台 · 精细微调多视角局部锁定自动化评测报告',
      '',
      `- 生成时间：${suite?.generatedAt || new Date().toISOString()}`,
      `- 评测模式：${suite?.mode || 'offline'}`,
      `- 渲染分辨率：${suite?.resolution || '256×256'} · 视角矩阵：${suite?.viewCount || DEFAULT_VIEWS.length} 视角（12 方位 30° 环绕 + 正/侧/俯视）`,
      `- 评测分层说明：报告严格区分「几何投影自检（geometricSanityCheck，离线矢量投影回归校验）」与「真实渲染图像评测（renderedConsistency，真实出图像素与 Sobel 轮廓评测）」。`,
      `- 几何自检阈值：锁定部件多视角剪影 IoU ≥ 0.90 · 节点位精确误差 = 0.00 px · 三视图对齐偏差 < 3.0% · 阶段 3 锁定区像素零差异`,
      '',
      '## 几何投影自检汇总（geometricSanityCheck）',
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

    if (renderedComparisons.length) {
      lines.push(
        '',
        '## 真实渲染图像评测：Baseline vs 物映对比（renderedConsistency）',
        '',
        '| 场景 | 方案 | 容差阈值 | 锁定区 MAE | 锁定区 PSNR | 低误差保形率 | 边缘梯度相似度 | 边缘重合 IoU | 未锁区变化率 | 结论 |',
        '| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |'
      );
      for (const item of renderedComparisons) {
        const cmp = item.comparison || item;
        const label = item.label || cmp.label || '对比场景';
        const b = cmp.baseline || {};
        const l = cmp.locked || {};
        lines.push(
          `| ${label} | Baseline（无锁定） | ±${b.diffThreshold ?? 12} | ${Number(b.lockedMae || 0).toFixed(2)} | ${fmtPsnr(b.lockedPsnr)} | ${(Number(b.lockedPreserveRatio || 0) * 100).toFixed(1)}% | ${Number(b.edgeGradientCosine || 0).toFixed(4)} | ${Number(b.edgeOverlapIoU || 0).toFixed(4)} | ${(Number(b.unlockedChangedRatio || 0) * 100).toFixed(1)}% | ${b.pass ? 'PASS' : 'FAIL'} |`
        );
        lines.push(
          `| ${label} | 物映局部锁定 | ±${l.diffThreshold ?? 12} | ${Number(l.lockedMae || 0).toFixed(2)} | ${fmtPsnr(l.lockedPsnr)} | ${(Number(l.lockedPreserveRatio || 0) * 100).toFixed(1)}% | ${Number(l.edgeGradientCosine || 0).toFixed(4)} | ${Number(l.edgeOverlapIoU || 0).toFixed(4)} | ${(Number(l.unlockedChangedRatio || 0) * 100).toFixed(1)}% | ${cmp.lockedWins ? 'WIN / ' : ''}${l.pass ? 'PASS' : 'FAIL'} |`
        );
      }
    }

    if (renderedCases.length) {
      lines.push(
        '',
        '## 真实渲染图像单项评测（renderedConsistency）',
        '',
        '| 场景 | 容差阈值 | 锁定区 MAE | 锁定区 PSNR | 低误差保形率 | 边缘梯度相似度 | 边缘重合 IoU | 未锁区变化率 | 结论 |',
        '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |'
      );
      for (const item of renderedCases) {
        const rc = item.report || item;
        const label = item.label || rc.label || '渲染场景';
        lines.push(
          `| ${label} | ±${rc.diffThreshold ?? 12} | ${Number(rc.lockedMae || 0).toFixed(2)} | ${fmtPsnr(rc.lockedPsnr)} | ${(Number(rc.lockedPreserveRatio || 0) * 100).toFixed(1)}% | ${Number(rc.edgeGradientCosine || 0).toFixed(4)} | ${Number(rc.edgeOverlapIoU || 0).toFixed(4)} | ${(Number(rc.unlockedChangedRatio || 0) * 100).toFixed(1)}% | ${rc.pass ? 'PASS' : 'FAIL'} |`
        );
      }
    }

    lines.push('', '## 几何投影自检分视角明细（正例最低 IoU 与未锁区响应）', '');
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
    evaluateRenderedConsistency,
    compareBaselineVsLocked,
    evaluateLockedNodes,
    evaluateTriViewAlignment,
    evaluateMaterialFreeze,
    buildFrontLockedMask,
    evaluateMultiViewLockConsistency,
    formatMarkdownReport
  };
});
