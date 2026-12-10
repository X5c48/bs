// P5 2.5D 分层体块代理渲染：由部件棱柱体块按角度球机位生成深度图 / 透明体块灰模 / 分区核验图（Region Map），
// 并根据方案级 design.locks 与部件材质表编译「语义级锁定部件材质冻结」提示词指令，支持场景板角度球联动。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./shape-model.js'), require('./design-model.js'));
  else root.WuyingBlockRender = factory(root.WuyingShapeModel, root.WuyingDesignModel);
})(globalThis, function (shapeModel, designModel) {
  'use strict';

  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  const round = (v, digits = 2) => {
    const f = 10 ** digits;
    return Math.round((Number(v) || 0) * f) / f;
  };
  const REGION_PALETTE = ['#2f4fd8', '#d9534f', '#2ca02c', '#e69f00', '#8c564b', '#9467bd', '#17becf', '#e377c2'];

  // 按与 angle-sphere.js 完全一致的球面坐标约定（az 取负号，el 取正号）投影全部部件面片
  function projectParts(parts, azimuth = 0, elevation = 0, width = 640, height = 480) {
    if (!shapeModel || !Array.isArray(parts) || !parts.length) {
      return { faces: [], radius: 1, scale: 1, width, height, azimuth: 0, elevation: 0, minD: 0, maxD: 0 };
    }
    const list = shapeModel.normalizeParts ? shapeModel.normalizeParts(parts) : parts;
    const normAz = ((Number(azimuth) || 0) % 360 + 360) % 360;
    const normEl = clamp(Number(elevation) || 0, -85, 85);
    const az = -normAz * Math.PI / 180;
    const el = normEl * Math.PI / 180;
    const boxes = list.map(p => shapeModel.outlineBounds(p));
    const depth = shapeModel.depthSpan(list);
    const cx = (Math.min(...boxes.map(b => b.x)) + Math.max(...boxes.map(b => b.x + b.width))) / 2;
    const cy = (Math.min(...boxes.map(b => b.y)) + Math.max(...boxes.map(b => b.y + b.height))) / 2;
    const cz = (depth.min + depth.max) / 2;

    let radius = 1;
    const rawFaces = [];
    list.forEach((part, partIndex) => {
      const centered = { ...part, x: part.x - cx, y: part.y - cy, z: part.z - cz };
      const farZ = Math.abs(centered.z) + centered.depth / 2;
      for (const p of shapeModel.polygon(centered)) radius = Math.max(radius, Math.hypot(p.x, p.y, farZ));
      const pFaces = shapeModel.blockFaces(centered, az, el);
      for (const f of pFaces) {
        const avgD = f.points.reduce((s, pt) => s + pt.d, 0) / Math.max(1, f.points.length);
        rawFaces.push({
          ...f,
          face: f,
          orthoPoints: f.points,
          partId: part.id,
          parentId: part.parentId || '',
          partName: part.name || part.id,
          partIndex,
          layer: Number(part.depthLayer) || (/内嵌/.test(part.name || '') ? 1 : 0),
          depthLayer: Number(part.depthLayer) || (/内嵌/.test(part.name || '') ? 1 : 0),
          locked: !!part.locked,
          avgD
        });
      }
    });

    if (!rawFaces.length) {
      return { faces: [], radius, scale: 1, width, height, azimuth: normAz, elevation: normEl, minD: 0, maxD: 0 };
    }

    let minD = Infinity, maxD = -Infinity;
    for (const f of rawFaces) {
      if (f.avgD < minD) minD = f.avgD;
      if (f.avgD > maxD) maxD = f.avgD;
    }
    const spanD = Math.max(1e-4, maxD - minD);
    const scale = Math.min(width, height) * 0.40 / radius;
    const oblique = Math.abs(Math.sin(az)) > 0.05 || (Math.abs(el) > 0.05 && Math.abs(el) < 1.45);
    const fov = radius * 5.8;

    // 精确平面深度 + 父子层级拓扑排序（与 shape-peek.js 共用求解器，消除偏心内嵌件遮挡错乱与 Z-fighting）
    const orderedRaw = typeof shapeModel.sortProjectedFaces === 'function'
      ? shapeModel.sortProjectedFaces(rawFaces, { az, el })
      : rawFaces.sort((a, b) => {
          const diff = b.avgD - a.avgD;
          if (Math.abs(diff) <= 1.5 && a.depthLayer !== b.depthLayer) return a.depthLayer - b.depthLayer;
          return diff;
        });
    const faces = orderedRaw
      .map(f => {
        // depthNorm: 1 = 最近（白），0 = 最远（深灰），对齐 ControlNet Depth 约定
        const depthNorm = clamp(1 - (f.avgD - minD) / spanD, 0, 1);
        const screenPoints = f.points.map(p => {
          const persp = oblique ? fov / Math.max(radius * 2, fov + p.d) : 1;
          return {
            x: round(width / 2 + p.x * scale * persp),
            y: round(height / 2 + p.y * scale * persp),
            d: round(p.d)
          };
        });
        return {
          id: f.id,
          partId: f.partId,
          partName: f.partName,
          partIndex: f.partIndex,
          locked: f.locked,
          shade: f.shade,
          smoothWall: !!f.smoothWall,
          avgD: round(f.avgD),
          depthNorm: round(depthNorm, 4),
          regionColor: REGION_PALETTE[f.partIndex % REGION_PALETTE.length],
          points: screenPoints
        };
      });

    return { faces, radius: round(radius), scale: round(scale, 5), width, height, azimuth: normAz, elevation: normEl, minD: round(minD), maxD: round(maxD) };
  }

  // 从资产的方案级锁定表（design.locks）与部件材质表提取锁定部件清单
  function lockedPartSpecs(asset) {
    const parts = Array.isArray(asset?.draft?.parts) ? asset.draft.parts : [];
    const locks = designModel?.locksOf
      ? designModel.locksOf(asset)
      : (asset?.design?.locks || Object.fromEntries(parts.filter(p => p.locked).map(p => [p.id, true])));
    const meta = asset?.design?.parts || {};
    const locked = [];
    for (const part of parts) {
      if (!locks[part.id]) continue;
      const info = meta[part.id] || {};
      locked.push({
        id: part.id,
        name: info.name || part.name || part.id,
        material: String(info.material || part.material || '').trim(),
        color: String(info.color || part.color || '').trim()
      });
    }
    return locked;
  }

  // 锁定部件材质冻结提示词（规划 §6.4 / §6.7）：换场景或全局材质词时，锁定部件的造型与既有材质保持不变。
  function lockedMaterialDirective(asset, { lang = 'zh' } = {}) {
    const locked = lockedPartSpecs(asset);
    if (!locked.length) return '';
    if (lang === 'en') {
      const items = locked.map(p => {
        const finish = [p.material, p.color].filter(Boolean).join(' ');
        return finish ? `"${p.name}" (${finish})` : `"${p.name}"`;
      });
      return `Locked component freeze (preserve exact geometry, proportions and confirmed finish, do NOT override with new global style/scene prompt): ${items.join(', ')}.`;
    }
    const items = locked.map(p => {
      const finish = [p.material, p.color].filter(Boolean).join(' / ');
      return finish ? `「${p.name}」（固定材质与色彩：${finish}）` : `「${p.name}」（保持既有外观与造型不变）`;
    });
    return `锁定部件冻结约束（严禁改形、严禁被全局材质或场景提示词覆盖）：${items.join('、')}。`;
  }

  // 视角几何摘要（用于验证 30° 步进 12 张视角单调无重合、以及锁定部件位置一致性）
  function viewSignature(parts, azimuth, elevation) {
    const proj = projectParts(parts, azimuth, elevation, 512, 512);
    if (!proj.faces.length) return { count: 0, width: 0, height: 0, centroidX: 0, centroidY: 0, frontFaceX: 0 };
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    let sumX = 0, sumY = 0, pts = 0;
    let frontX = 0, frontN = 0;
    for (const f of proj.faces) {
      for (const p of f.points) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
        sumX += p.x; sumY += p.y; pts += 1;
        if (f.id === 'front') { frontX += p.x; frontN += 1; }
      }
    }
    return {
      count: proj.faces.length,
      width: round(maxX - minX),
      height: round(maxY - minY),
      centroidX: round(sumX / Math.max(1, pts)),
      centroidY: round(sumY / Math.max(1, pts)),
      frontFaceX: frontN ? round(frontX / frontN) : 0
    };
  }

  function makeCanvas(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(16, Math.round(width));
    canvas.height = Math.max(16, Math.round(height));
    return canvas;
  }

  function toPng(canvas) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('无法导出体块引导图。')), 'image/png');
    });
  }

  function drawFacePath(ctx, points) {
    ctx.beginPath();
    points.forEach((p, idx) => idx ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
    ctx.closePath();
  }

  // 渲染 3D 深度图（黑底 + 近白远暗，直接作为 ControlNet Depth 条件图）
  async function renderDepthBlob(parts, width, height, azimuth, elevation) {
    const proj = projectParts(parts, azimuth, elevation, width, height);
    if (!proj.faces.length) return null;
    const canvas = makeCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (const f of proj.faces) {
      const v = Math.round(64 + 186 * f.depthNorm);
      ctx.fillStyle = `rgb(${v},${v},${v})`;
      drawFacePath(ctx, f.points);
      ctx.fill();
    }
    const blob = await toPng(canvas);
    canvas.width = canvas.height = 0;
    return blob;
  }

  // 渲染透明底 3D 雕塑白模（无黑线框，细腻哑光纯白油泥着色，直接放入场景板作精确视角白模对象）
  async function renderBlockClayBlob(parts, width, height, azimuth, elevation) {
    const proj = projectParts(parts, azimuth, elevation, width, height);
    if (!proj.faces.length) return null;
    const canvas = makeCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const f of proj.faces) {
      const isCap = f.id === 'front' || f.id === 'back';
      const k = (0.88 + 0.14 * f.depthNorm) * (isCap ? 1.03 : 0.96);
      const base = 172 + 76 * f.shade * k;
      const cool = (1 - f.shade) * 8;
      const warm = f.shade * 4;
      const r = Math.min(252, Math.max(96, Math.round(base + warm)));
      const g = Math.min(251, Math.max(96, Math.round(base + warm * 0.85)));
      const b = Math.min(250, Math.max(100, Math.round(base + cool * 0.6)));
      const fillStr = `rgb(${r},${g},${b})`;
      ctx.fillStyle = fillStr;
      ctx.strokeStyle = isCap ? 'rgba(255,255,255,0.34)' : f.smoothWall ? fillStr : 'rgba(110,118,132,0.18)';
      ctx.lineWidth = Math.max(0.6, Math.min(1.1, canvas.width / 560));
      ctx.lineJoin = 'round';
      drawFacePath(ctx, f.points);
      ctx.fill();
      ctx.stroke();
    }
    const blob = await toPng(canvas);
    canvas.width = canvas.height = 0;
    return blob;
  }

  // 渲染部件分区色块图（Region Map，每个部件 ID 映射唯一色块，供锁定区域可视化与核验）
  async function renderRegionMapBlob(parts, width, height, azimuth, elevation) {
    const proj = projectParts(parts, azimuth, elevation, width, height);
    if (!proj.faces.length) return null;
    const canvas = makeCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (const f of proj.faces) {
      ctx.fillStyle = f.regionColor;
      drawFacePath(ctx, f.points);
      ctx.fill();
    }
    const blob = await toPng(canvas);
    canvas.width = canvas.height = 0;
    return blob;
  }

  return {
    projectParts,
    lockedPartSpecs,
    lockedMaterialDirective,
    viewSignature,
    renderDepthBlob,
    renderBlockClayBlob,
    renderRegionMapBlob
  };
});
