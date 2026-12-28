// P4 标准三视图：正视直出 + 侧/俯视结构投影 + 包围盒对齐校验(<3%) + 部件投影区间配对与锁定继承 + SVG/PNG 工程图纸导出。
// 纯函数可直接在 Node 单测；浏览器侧调用 buildOrthoSvg / exportOrthoPng 生成论文与汇报级标准三视图。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WuyingOrthoSheet = factory();
})(globalThis, function () {
  'use strict';

  const round = (v, digits = 2) => {
    const f = 10 ** digits;
    return Math.round((Number(v) || 0) * f) / f;
  };
  const escapeXml = text => String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  // 计算一组部件的包围盒汇总（支持 front/side/top 任意视图部件列表）
  function viewBounds(items) {
    if (!Array.isArray(items) || !items.length) return { minX: 0, maxX: 0, minY: 0, maxY: 0, width: 0, height: 0 };
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const item of items) {
      const b = item.box || item.bounds || item;
      if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
      minX = Math.min(minX, b.x);
      maxX = Math.max(maxX, b.x + (b.width || 0));
      minY = Math.min(minY, b.y);
      maxY = Math.max(maxY, b.y + (b.height || 0));
    }
    if (!Number.isFinite(minX)) return { minX: 0, maxX: 0, minY: 0, maxY: 0, width: 0, height: 0 };
    return { minX: round(minX), maxX: round(maxX), minY: round(minY), maxY: round(maxY), width: round(maxX - minX), height: round(maxY - minY) };
  }

  // 三视图包围盒对齐检查（规划 §6.4 第 4 阶段：正视高=侧视高、正视宽=俯视宽、侧视宽=俯视深；偏差 > 3% 标黄）
  function checkAlignment(frontBox, sideBox, topBox, threshold = 0.03) {
    const diffRatio = (a, b) => {
      const m = Math.max(Math.abs(a || 0), Math.abs(b || 0));
      return m > 1e-6 ? Math.abs((a || 0) - (b || 0)) / m : 0;
    };
    const heightDiff = diffRatio(frontBox?.height, sideBox?.height);
    const widthDiff = diffRatio(frontBox?.width, topBox?.width);
    const depthDiff = diffRatio(sideBox?.width, topBox?.height);
    const maxDiff = Math.max(heightDiff, widthDiff, depthDiff);
    const checks = [
      { id: 'height', label: '正视高 ↔ 侧视高', a: round(frontBox?.height), b: round(sideBox?.height), ratio: round(heightDiff, 4), warn: heightDiff > threshold },
      { id: 'width', label: '正视宽 ↔ 俯视宽', a: round(frontBox?.width), b: round(topBox?.width), ratio: round(widthDiff, 4), warn: widthDiff > threshold },
      { id: 'depth', label: '侧视宽 ↔ 俯视深', a: round(sideBox?.width), b: round(topBox?.height), ratio: round(depthDiff, 4), warn: depthDiff > threshold }
    ];
    return {
      ok: maxDiff <= threshold,
      warn: maxDiff > threshold,
      threshold,
      maxDiff: round(maxDiff, 4),
      checks
    };
  }

  // 自动缩放对齐：把侧视/俯视的候选框缩放到与正视共享包围盒一致（偏差归零）
  function normalizeAlignment(frontBox, sideItems, topItems) {
    const sb = viewBounds(sideItems);
    const tb = viewBounds(topItems);
    const targetH = frontBox.height || sb.height || 1;
    const targetW = frontBox.width || tb.width || 1;
    const targetD = sb.width || tb.height || 1;
    const sy = sb.height > 1e-6 ? targetH / sb.height : 1;
    const sx = tb.width > 1e-6 ? targetW / tb.width : 1;
    const sd = tb.height > 1e-6 ? targetD / tb.height : 1;
    const scaleBox = (b, ox, oy, kx, ky, tx, ty) => ({
      x: round(tx + (b.x - ox) * kx),
      y: round(ty + (b.y - oy) * ky),
      width: round(b.width * kx),
      height: round(b.height * ky)
    });
    const alignedSide = (sideItems || []).map(item => {
      const b = item.box || item.bounds;
      return b ? { ...item, box: scaleBox(b, sb.minX, sb.minY, 1, sy, sb.minX, frontBox.minY) } : item;
    });
    const alignedTop = (topItems || []).map(item => {
      const b = item.box || item.bounds;
      return b ? { ...item, box: scaleBox(b, tb.minX, tb.minY, sx, sd, frontBox.minX, tb.minY) } : item;
    });
    return { side: alignedSide, top: alignedTop };
  }

  // 校验 AI 生成的对齐前原始侧/俯视图包围盒偏差，再调用 normalizeAlignment 返回对齐前后对照结果
  // 避免仅对同一份 3D x/y/z 投影做“自证校验”
  function evaluateRawOrthoAlignment(frontBox, rawSideItems, rawTopItems, threshold = 0.03) {
    const rawSideBox = viewBounds(rawSideItems);
    const rawTopBox = viewBounds(rawTopItems);
    const before = checkAlignment(frontBox, rawSideBox, rawTopBox, threshold);
    const aligned = normalizeAlignment(frontBox, rawSideItems, rawTopItems);
    const alignedSideBox = viewBounds(aligned.side);
    const alignedTopBox = viewBounds(aligned.top);
    const after = checkAlignment(frontBox, alignedSideBox, alignedTopBox, threshold);
    return {
      threshold,
      frontBox: { ...frontBox },
      rawBounds: { side: rawSideBox, top: rawTopBox },
      alignedBounds: { side: alignedSideBox, top: alignedTopBox },
      before,
      after,
      aligned,
      neededNormalization: !before.ok || before.maxDiff > 0,
      improvement: round(Math.max(0, before.maxDiff - after.maxDiff), 4)
    };
  }

  // 一维投影区间重叠度（IoU）：侧视按 Y 区间与正视配对，俯视按 X 区间与正视配对。
  function intervalIou(a0, a1, b0, b1) {
    const inter = Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
    const union = Math.max(a1, b1) - Math.min(a0, b0);
    return union > 1e-6 ? inter / union : 0;
  }

  // 部件投影配对与锁定继承（规划 §6.4）：
  // 侧/俯视候选部件按投影区间重叠度与正视部件贪心配对，继承 partId、name 和 locks[partId]；配不上的标 onlyInView: true。
  // 当同一候选与多个正视部件在目标轴上高度重合（次优分差 < ambiguityMargin 且均 >= minIou）时，
  // 标记 ambiguous: true 与 candidateIds，若候选间存在锁定冲突则不静默继承锁定，防止对称/等高部件错配。
  function pairViewParts(frontParts, view, candidates, locks = {}, minIou = 0.28, options = {}) {
    const axis = view === 'top' ? 'x' : 'y';
    const ambiguityMargin = Number.isFinite(options.ambiguityMargin) ? Math.max(0, options.ambiguityMargin) : 0.08;
    const span = b => axis === 'x' ? [b.x, b.x + b.width] : [b.y, b.y + b.height];
    const pairs = [];
    const candMatches = new Map();
    const frontById = new Map((frontParts || []).map(fp => [fp.id, fp]));

    (candidates || []).forEach((cand, ci) => {
      const cb = cand.box || cand.bounds;
      if (!cb) return;
      const [c0, c1] = span(cb);
      const hits = [];
      (frontParts || []).forEach((fp, fi) => {
        const fb = fp.box || fp.bounds;
        if (!fb) return;
        const [f0, f1] = span(fb);
        const score = intervalIou(c0, c1, f0, f1);
        if (score >= minIou) {
          pairs.push({ ci, fi, score });
          hits.push({ fi, id: fp.id, score });
        }
      });
      hits.sort((a, b) => b.score - a.score);
      candMatches.set(ci, hits);
    });

    pairs.sort((a, b) => b.score - a.score);
    const usedFront = new Set();
    const matched = new Map();
    for (const pair of pairs) {
      if (matched.has(pair.ci) || usedFront.has(pair.fi)) continue;
      matched.set(pair.ci, { front: frontParts[pair.fi], score: round(pair.score, 3) });
      usedFront.add(pair.fi);
    }

    return (candidates || []).map((cand, ci) => {
      const hit = matched.get(ci);
      const hits = candMatches.get(ci) || [];
      const isAmbiguous = hits.length >= 2 && (hits[0].score - hits[1].score) < ambiguityMargin;
      const candidateIds = isAmbiguous
        ? hits.filter(h => (hits[0].score - h.score) < ambiguityMargin).map(h => h.id)
        : (hit ? [hit.front.id] : []);

      if (hit) {
        const id = hit.front.id;
        let locked = !!(locks[id] ?? hit.front.locked);
        let lockConflict = false;
        if (isAmbiguous) {
          const lockStates = candidateIds.map(cid => !!(locks[cid] ?? frontById.get(cid)?.locked));
          lockConflict = new Set(lockStates).size > 1;
          // 存在锁定状态冲突时不静默继承锁定，需人工确认归属
          if (lockConflict) locked = false;
        }
        return {
          ...cand,
          partId: id,
          name: hit.front.name || cand.name || id,
          locked,
          matchScore: hit.score,
          onlyInView: false,
          ambiguous: isAmbiguous,
          candidateIds,
          lockConflict
        };
      }
      return {
        ...cand,
        partId: cand.id || (view + '-only-' + (ci + 1)),
        name: cand.name || '仅此视图部件 ' + (ci + 1),
        locked: false,
        matchScore: 0,
        onlyInView: true,
        ambiguous: isAmbiguous,
        candidateIds,
        lockConflict: false
      };
    });
  }

  // 从 orthoSnapshot 构建三视图共享几何指标与每格投影盒
  function analyzeSnapshot(snapshot, { sideView = 'left' } = {}) {
    const parts = Array.isArray(snapshot?.parts) ? snapshot.parts : [];
    if (!parts.length) {
      return {
        parts: [],
        bounds: { x: { center: 0, span: 0, min: 0, max: 0 }, y: { center: 0, span: 0, min: 0, max: 0 }, z: { center: 0, span: 0, min: 0, max: 0 } },
        alignment: checkAlignment({ width: 0, height: 0 }, { width: 0, height: 0 }, { width: 0, height: 0 }),
        lockedCount: 0,
        sideView
      };
    }
    const extent = (starts, ends) => {
      const min = Math.min(...starts), max = Math.max(...ends);
      return { min: round(min), max: round(max), center: round((min + max) / 2), span: round(Math.max(1, max - min)) };
    };
    const x = extent(parts.map(p => p.box.x), parts.map(p => p.box.x + p.box.width));
    const y = extent(parts.map(p => p.box.y), parts.map(p => p.box.y + p.box.height));
    const z = extent(parts.map(p => p.z - p.depth / 2), parts.map(p => p.z + p.depth / 2));
    const frontBox = { minX: x.min, minY: y.min, width: x.span, height: y.span };
    const sideBox = { minX: z.min, minY: y.min, width: z.span, height: y.span };
    const topBox = { minX: x.min, minY: z.min, width: x.span, height: z.span };
    return {
      parts,
      bounds: { x, y, z },
      alignment: checkAlignment(frontBox, sideBox, topBox),
      lockedCount: parts.filter(p => p.locked).length,
      sideView: sideView === 'right' ? 'right' : 'left'
    };
  }

  function outlinePathD(outline) {
    const nodes = outline?.nodes;
    if (!Array.isArray(nodes) || !nodes.length) return '';
    let d = `M ${round(nodes[0].point.x)} ${round(nodes[0].point.y)}`;
    for (let i = 0; i < nodes.length; i += 1) {
      const a = nodes[i], b = nodes[(i + 1) % nodes.length];
      d += ` C ${round(a.out.x)} ${round(a.out.y)}, ${round(b.in.x)} ${round(b.in.y)}, ${round(b.point.x)} ${round(b.point.y)}`;
    }
    return d + ' Z';
  }

  function outlinePointsOf(outline, box) {
    const nodes = outline?.nodes;
    if (Array.isArray(nodes) && nodes.length >= 3) {
      return nodes.map(n => n.point).filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y));
    }
    if (!box) return [];
    return [
      { x: box.x, y: box.y },
      { x: box.x + box.width, y: box.y },
      { x: box.x + box.width, y: box.y + box.height },
      { x: box.x, y: box.y + box.height }
    ];
  }

  // 提取结构投影特征（轴心、开口间隙、底座基准与轮廓前后轮廓带），避免侧视/俯视退化为单个纯矩形
  function extractViewFeatures(parts) {
    const list = Array.isArray(parts) ? parts.filter(p => p?.box) : [];
    if (!list.length) return { axes: [], bases: [], openings: [], profiles: new Map(), baseLineY: 0 };
    const minX = Math.min(...list.map(p => p.box.x));
    const maxX = Math.max(...list.map(p => p.box.x + p.box.width));
    const minY = Math.min(...list.map(p => p.box.y));
    const maxY = Math.max(...list.map(p => p.box.y + p.box.height));
    const spanX = Math.max(1, maxX - minX);
    const spanY = Math.max(1, maxY - minY);
    const totalArea = spanX * spanY;

    const axisRe = /轴|铰|枢|销|转轴|hinge|axis|pivot|shaft/i;
    const baseRe = /底|座|脚|垫|托|base|foot|pad|stand/i;

    const bases = [];
    const axes = [];
    const profiles = new Map();

    for (const part of list) {
      const b = part.box;
      const name = String(part.name || '');
      const bottomDist = maxY - (b.y + b.height);
      const isBase = baseRe.test(name) || (bottomDist <= spanY * 0.12 && b.width >= spanX * 0.25);
      if (isBase) {
        bases.push({
          partId: part.id,
          name: name || part.id,
          x: round(b.x),
          y: round(b.y),
          width: round(b.width),
          height: round(b.height),
          z: round(part.z),
          depth: round(part.depth),
          bottomY: round(b.y + b.height)
        });
      }
      const areaRatio = (b.width * b.height) / totalArea;
      const aspect = Math.max(b.width, b.height) / Math.max(1, Math.min(b.width, b.height));
      const isAxis = axisRe.test(name) || (!isBase && areaRatio > 0.002 && areaRatio <= 0.085 && aspect <= 1.85);
      if (isAxis) {
        axes.push({
          partId: part.id,
          name: name || part.id,
          cx: round(b.x + b.width / 2),
          cy: round(b.y + b.height / 2),
          cz: round(part.z),
          radius: round(Math.max(4, Math.min(b.width, b.height) * 0.35))
        });
      }
      // 采样部件在左/右半区（前/后端）的竖向高度分布，在侧视图绘制台阶/收口辅助轮廓线
      const pts = outlinePointsOf(part.outline, b);
      const midX = b.x + b.width / 2;
      const leftPts = pts.filter(p => p.x <= midX + b.width * 0.12);
      const rightPts = pts.filter(p => p.x >= midX - b.width * 0.12);
      if (leftPts.length >= 2 && rightPts.length >= 2) {
        const lMin = Math.min(...leftPts.map(p => p.y));
        const lMax = Math.max(...leftPts.map(p => p.y));
        const rMin = Math.min(...rightPts.map(p => p.y));
        const rMax = Math.max(...rightPts.map(p => p.y));
        const topStep = Math.abs(lMin - rMin);
        const botStep = Math.abs(lMax - rMax);
        if (topStep >= Math.max(4, b.height * 0.12) || botStep >= Math.max(4, b.height * 0.12)) {
          profiles.set(part.id, {
            frontMinY: round(lMin),
            frontMaxY: round(lMax),
            rearMinY: round(rMin),
            rearMaxY: round(rMax),
            stepY: round(botStep >= topStep ? Math.min(lMax, rMax) : Math.max(lMin, rMin))
          });
        }
      }
    }

    // 开口间隙检测：查找在水平方向重合、竖直方向存在净空开口的上下部件对（如上压盖与底座之间的开口）
    const openings = [];
    const sortedByY = [...list].sort((a, b) => a.box.y - b.box.y);
    for (let i = 0; i < sortedByY.length; i += 1) {
      for (let j = i + 1; j < sortedByY.length; j += 1) {
        const upper = sortedByY[i], lower = sortedByY[j];
        const gapY0 = upper.box.y + upper.box.height;
        const gapY1 = lower.box.y;
        const gapH = gapY1 - gapY0;
        if (gapH < Math.max(4, spanY * 0.025) || gapH > spanY * 0.55) continue;
        const ovX0 = Math.max(upper.box.x, lower.box.x);
        const ovX1 = Math.min(upper.box.x + upper.box.width, lower.box.x + lower.box.width);
        const minW = Math.min(upper.box.width, lower.box.width);
        if (ovX1 - ovX0 < Math.max(8, minW * 0.25)) continue;
        const blocked = list.some(other => {
          if (other.id === upper.id || other.id === lower.id) return false;
          const ob = other.box;
          const oy = Math.min(gapY1, ob.y + ob.height) - Math.max(gapY0, ob.y);
          const ox = Math.min(ovX1, ob.x + ob.width) - Math.max(ovX0, ob.x);
          return oy > gapH * 0.55 && ox > (ovX1 - ovX0) * 0.6;
        });
        if (!blocked) {
          openings.push({
            upperId: upper.id,
            lowerId: lower.id,
            x0: round(ovX0),
            x1: round(ovX1),
            y0: round(gapY0),
            y1: round(gapY1),
            height: round(gapH),
            zMin: round(Math.min(upper.z - upper.depth / 2, lower.z - lower.depth / 2)),
            zMax: round(Math.max(upper.z + upper.depth / 2, lower.z + lower.depth / 2))
          });
        }
      }
    }

    return {
      axes,
      bases,
      openings: openings.slice(0, 3),
      profiles,
      baseLineY: round(maxY)
    };
  }

  // 生成标准四格工程三视图 SVG（左上正视 / 右上侧视 / 左下俯视 / 右下工程图签与对齐校验）
  function buildOrthoSvg(snapshot, options = {}) {
    const width = Math.max(800, Math.round(Number(options.width) || 1600));
    const height = Math.max(600, Math.round(Number(options.height) || 1200));
    const sideView = options.sideView === 'right' ? 'right' : 'left';
    const showDimensions = options.dimensions !== false;
    const showGuides = options.guides !== false;
    const selectedPartId = options.selectedPartId ? String(options.selectedPartId) : '';
    const title = String(options.title || '物映标准三视图').trim();
    const brief = String(options.brief || '').trim();
    const info = analyzeSnapshot(snapshot, { sideView });
    const { x, y, z } = info.bounds;
    const parts = info.parts;
    const features = extractViewFeatures(parts);
    const indexById = new Map(parts.map((p, idx) => [p.id, idx + 1]));

    const pad = 42;
    const gap = 22;
    const cellW = (width - pad * 2 - gap) / 2;
    const cellH = (height - pad * 2 - gap) / 2;
    const innerPad = 56;
    const maxWorldW = Math.max(1, x.span, z.span);
    const maxWorldH = Math.max(1, y.span, z.span);
    const scale = Math.min((cellW - innerPad * 2) / maxWorldW, (cellH - innerPad * 2) / maxWorldH);

    const cells = {
      front: { x: pad, y: pad, w: cellW, h: cellH, title: '正视图 FRONT · 确认轮廓', inferred: false },
      side: { x: pad + cellW + gap, y: pad, w: cellW, h: cellH, title: sideView === 'right' ? '右视图 RIGHT · 深度推测面' : '左视图 LEFT · 深度推测面', inferred: true },
      top: { x: pad, y: pad + cellH + gap, w: cellW, h: cellH, title: '俯视图 TOP · 深度推测面', inferred: true },
      meta: { x: pad + cellW + gap, y: pad + cellH + gap, w: cellW, h: cellH }
    };

    const frontCx = cells.front.x + cellW / 2;
    const frontCy = cells.front.y + cellH / 2 + 8;
    const sideCx = cells.side.x + cellW / 2;
    const sideCy = frontCy; // 正视高 = 侧视高，严格同行对齐
    const topCx = frontCx;  // 正视宽 = 俯视宽，严格同列对齐
    const topCy = cells.top.y + cellH / 2 + 8;

    const invScale = 1 / Math.max(scale, 1e-4);
    const dashInferred = `${round(5 * invScale, 2)} ${round(3 * invScale, 2)}`;
    const dashStep = `${round(3.5 * invScale, 2)} ${round(2.5 * invScale, 2)}`;
    const dashCenter = `${round(10 * invScale, 2)} ${round(4 * invScale, 2)} ${round(2 * invScale, 2)} ${round(4 * invScale, 2)}`;
    const badgeFont = round(10.5 * invScale, 2);
    const badgeR = round(8.5 * invScale, 2);

    const drawPart = (part, view) => {
      const isSelected = !!selectedPartId && part.id === selectedPartId;
      const isInferred = view !== 'front';
      const stroke = isSelected ? '#6d5ef7' : part.locked ? '#2f4fd8' : isInferred ? '#4b5568' : '#24262e';
      const fill = isSelected
        ? '#e9e5ff'
        : part.color && /^#[0-9a-fA-F]{6}$/.test(part.color)
          ? part.color
          : part.locked
            ? '#eef2ff'
            : isInferred
              ? '#eef1f7'
              : '#f4f4f6';
      const fillOpacity = isInferred ? (isSelected ? '0.78' : '0.58') : (isSelected ? '0.92' : '0.84');
      const sw = round((isSelected ? 2.8 : part.locked ? 2.1 : 1.5) * invScale, 3);
      const dashAttr = isInferred && !part.locked && !isSelected ? ` stroke-dasharray="${dashInferred}"` : '';
      const hatchId = isSelected ? 'orthoSelectedHatch' : part.locked ? 'orthoLockedHatch' : 'orthoInferredHatch';
      const idx = indexById.get(part.id) || 1;
      const tip = `${idx}. ${part.name || part.id} · W ${Math.round(part.box.width)} × H ${Math.round(part.box.height)} × 厚 ${Math.round(part.depth)} px${isInferred ? '（深度推测面）' : '（确认轮廓）'}${part.locked ? ' · 已锁定' : ''}`;
      const attrs = `class="ortho-part${isSelected ? ' is-selected' : ''}" data-part-id="${escapeXml(part.id)}" data-part-name="${escapeXml(part.name || part.id)}" data-view="${view}" data-inferred="${isInferred}" data-locked="${!!part.locked}" data-selected="${isSelected}" style="cursor:pointer"`;

      if (view === 'front') {
        const d = outlinePathD(part.outline);
        const cx = round(part.box.x + part.box.width / 2);
        const cy = round(part.box.y + part.box.height / 2);
        return `<g ${attrs}><title>${escapeXml(tip)}</title>` +
          `<path d="${d}" fill="${fill}" fill-opacity="${fillOpacity}" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round"/>` +
          `<circle cx="${cx}" cy="${cy}" r="${badgeR}" fill="${isSelected ? '#6d5ef7' : part.locked ? '#2f4fd8' : '#323846'}" fill-opacity="0.82"/>` +
          `<text x="${cx}" y="${round(cy + badgeFont * 0.35)}" text-anchor="middle" fill="#ffffff" font-size="${badgeFont}" font-weight="700" font-family="sans-serif">${idx}</text></g>`;
      }
      if (view === 'side') {
        const rx = sideView === 'right' ? -(part.z + part.depth / 2) : (part.z - part.depth / 2);
        const ry = part.box.y;
        const rw = part.depth;
        const rh = part.box.height;
        const profile = features.profiles.get(part.id);
        const stepLine = profile
          ? `<line x1="${round(rx)}" y1="${profile.stepY}" x2="${round(rx + rw)}" y2="${profile.stepY}" stroke="${stroke}" stroke-width="${round(1 * invScale, 3)}" stroke-dasharray="${dashStep}" stroke-opacity="0.72"/>`
          : '';
        const cx = round(rx + rw / 2);
        const cy = round(ry + rh / 2);
        return `<g ${attrs}><title>${escapeXml(tip)}</title>` +
          `<rect x="${round(rx)}" y="${round(ry)}" width="${round(rw)}" height="${round(rh)}" fill="${fill}" fill-opacity="${fillOpacity}" stroke="${stroke}" stroke-width="${sw}"${dashAttr} stroke-linejoin="round"/>` +
          `<rect x="${round(rx)}" y="${round(ry)}" width="${round(rw)}" height="${round(rh)}" fill="url(#${hatchId})" pointer-events="none"/>` +
          stepLine +
          `<circle cx="${cx}" cy="${cy}" r="${round(badgeR * 0.88)}" fill="${isSelected ? '#6d5ef7' : part.locked ? '#2f4fd8' : '#4a5568'}" fill-opacity="0.82"/>` +
          `<text x="${cx}" y="${round(cy + badgeFont * 0.32)}" text-anchor="middle" fill="#ffffff" font-size="${round(badgeFont * 0.9)}" font-weight="700" font-family="sans-serif">${idx}</text></g>`;
      }
      const tx = part.box.x;
      const ty = part.z - part.depth / 2;
      const tw = part.box.width;
      const th = part.depth;
      const cx = round(tx + tw / 2);
      const cy = round(ty + th / 2);
      return `<g ${attrs}><title>${escapeXml(tip)}</title>` +
        `<rect x="${round(tx)}" y="${round(ty)}" width="${round(tw)}" height="${round(th)}" fill="${fill}" fill-opacity="${fillOpacity}" stroke="${stroke}" stroke-width="${sw}"${dashAttr} stroke-linejoin="round"/>` +
        `<rect x="${round(tx)}" y="${round(ty)}" width="${round(tw)}" height="${round(th)}" fill="url(#${hatchId})" pointer-events="none"/>` +
        `<circle cx="${cx}" cy="${cy}" r="${round(badgeR * 0.88)}" fill="${isSelected ? '#6d5ef7' : part.locked ? '#2f4fd8' : '#4a5568'}" fill-opacity="0.82"/>` +
        `<text x="${cx}" y="${round(cy + badgeFont * 0.32)}" text-anchor="middle" fill="#ffffff" font-size="${round(badgeFont * 0.9)}" font-weight="700" font-family="sans-serif">${idx}</text></g>`;
    };

    const sortedFor = view => [...parts].sort((a, b) => {
      if (selectedPartId) {
        if (a.id === selectedPartId) return 1;
        if (b.id === selectedPartId) return -1;
      }
      const key = p => view === 'front' ? p.z + p.depth / 2 : view === 'side' ? (sideView === 'right' ? p.box.x : -p.box.x) : -p.box.y;
      return key(a) - key(b);
    });

    // 轴心、开口、底座结构投影叠加层（位于世界坐标系内）
    const featureOverlay = view => {
      if (!parts.length) return '';
      const els = [];
      const thin = round(1.1 * invScale, 3);
      const labelFs = round(10 * invScale, 2);
      const sideXOf = zVal => sideView === 'right' ? -zVal : zVal;
      // 1) 底座基准投影
      if (features.bases.length) {
        if (view === 'front') {
          els.push(`<line class="ortho-base-datum" x1="${round(x.min - 12 * invScale)}" y1="${features.baseLineY}" x2="${round(x.max + 12 * invScale)}" y2="${features.baseLineY}" stroke="#1f8a5b" stroke-width="${round(1.4 * invScale, 3)}" stroke-dasharray="${dashStep}"/>`);
          els.push(`<text x="${round(x.max + 6 * invScale)}" y="${round(features.baseLineY - 4 * invScale)}" fill="#1f8a5b" font-size="${labelFs}" font-weight="600" font-family="sans-serif">底座基准</text>`);
        } else if (view === 'side') {
          const z0 = Math.min(sideXOf(z.min), sideXOf(z.max));
          const z1 = Math.max(sideXOf(z.min), sideXOf(z.max));
          els.push(`<line class="ortho-base-datum" x1="${round(z0 - 12 * invScale)}" y1="${features.baseLineY}" x2="${round(z1 + 12 * invScale)}" y2="${features.baseLineY}" stroke="#1f8a5b" stroke-width="${round(1.4 * invScale, 3)}" stroke-dasharray="${dashStep}"/>`);
          els.push(`<text x="${round(z1 + 4 * invScale)}" y="${round(features.baseLineY - 4 * invScale)}" fill="#1f8a5b" font-size="${labelFs}" font-weight="600" font-family="sans-serif">底座</text>`);
        } else {
          for (const b of features.bases) {
            els.push(`<rect class="ortho-base-footprint" x="${b.x}" y="${round(b.z - b.depth / 2)}" width="${b.width}" height="${b.depth}" fill="none" stroke="#1f8a5b" stroke-width="${round(1.5 * invScale, 3)}" stroke-dasharray="${dashInferred}" pointer-events="none"/>`);
          }
        }
      }
      // 2) 中心轴线与检测到的轴心投影
      if (view === 'front') {
        els.push(`<line class="ortho-axis-line" x1="${x.center}" y1="${round(y.min - 10 * invScale)}" x2="${x.center}" y2="${round(y.max + 10 * invScale)}" stroke="#7c8599" stroke-width="${thin}" stroke-dasharray="${dashCenter}" opacity="0.65" pointer-events="none"/>`);
      } else if (view === 'side') {
        const sc = sideXOf(z.center);
        els.push(`<line class="ortho-axis-line" x1="${sc}" y1="${round(y.min - 10 * invScale)}" x2="${sc}" y2="${round(y.max + 10 * invScale)}" stroke="#7c8599" stroke-width="${thin}" stroke-dasharray="${dashCenter}" opacity="0.65" pointer-events="none"/>`);
      } else {
        els.push(`<line class="ortho-axis-line" x1="${round(x.min - 10 * invScale)}" y1="${z.center}" x2="${round(x.max + 10 * invScale)}" y2="${z.center}" stroke="#7c8599" stroke-width="${thin}" stroke-dasharray="${dashCenter}" opacity="0.65" pointer-events="none"/>`);
      }
      for (const ax of features.axes) {
        const cross = round(8 * invScale, 2);
        if (view === 'front') {
          els.push(`<g class="ortho-axis-mark" data-part-id="${escapeXml(ax.partId)}" stroke="#d97706" stroke-width="${round(1.3 * invScale, 3)}" pointer-events="none"><line x1="${round(ax.cx - cross)}" y1="${ax.cy}" x2="${round(ax.cx + cross)}" y2="${ax.cy}"/><line x1="${ax.cx}" y1="${round(ax.cy - cross)}" x2="${ax.cx}" y2="${round(ax.cy + cross)}"/><circle cx="${ax.cx}" cy="${ax.cy}" r="${round(3.5 * invScale, 2)}" fill="none"/></g>`);
        } else if (view === 'side') {
          const sx = sideXOf(ax.cz);
          els.push(`<g class="ortho-axis-mark" data-part-id="${escapeXml(ax.partId)}" stroke="#d97706" stroke-width="${round(1.3 * invScale, 3)}" pointer-events="none"><line x1="${round(sx - cross)}" y1="${ax.cy}" x2="${round(sx + cross)}" y2="${ax.cy}"/><circle cx="${sx}" cy="${ax.cy}" r="${round(3.5 * invScale, 2)}" fill="none"/><text x="${round(sx + cross + 3 * invScale)}" y="${round(ax.cy + labelFs * 0.35)}" stroke="none" fill="#b45309" font-size="${labelFs}" font-weight="600" font-family="sans-serif">轴心</text></g>`);
        } else {
          els.push(`<g class="ortho-axis-mark" data-part-id="${escapeXml(ax.partId)}" stroke="#d97706" stroke-width="${round(1.3 * invScale, 3)}" pointer-events="none"><line x1="${ax.cx}" y1="${round(ax.cz - cross)}" x2="${ax.cx}" y2="${round(ax.cz + cross)}"/><circle cx="${ax.cx}" cy="${ax.cz}" r="${round(3.5 * invScale, 2)}" fill="none"/></g>`);
        }
      }
      // 3) 开口间隙投影（正视 + 侧视）
      for (const op of features.openings) {
        const midY = round((op.y0 + op.y1) / 2);
        if (view === 'front') {
          const mx = round((op.x0 + op.x1) / 2);
          els.push(`<g class="ortho-opening-mark" pointer-events="none"><rect x="${op.x0}" y="${op.y0}" width="${round(op.x1 - op.x0)}" height="${op.height}" fill="#f59e0b" fill-opacity="0.1" stroke="#d97706" stroke-width="${thin}" stroke-dasharray="${dashStep}"/><text x="${mx}" y="${round(midY + labelFs * 0.35)}" text-anchor="middle" fill="#b45309" font-size="${labelFs}" font-weight="600" font-family="sans-serif">开口 ${Math.round(op.height)}</text></g>`);
        } else if (view === 'side') {
          const z0 = Math.min(sideXOf(op.zMin), sideXOf(op.zMax));
          const z1 = Math.max(sideXOf(op.zMin), sideXOf(op.zMax));
          els.push(`<g class="ortho-opening-mark" pointer-events="none"><rect x="${round(z0)}" y="${op.y0}" width="${round(Math.max(4, z1 - z0))}" height="${op.height}" fill="#f59e0b" fill-opacity="0.12" stroke="#d97706" stroke-width="${thin}" stroke-dasharray="${dashStep}"/><text x="${round((z0 + z1) / 2)}" y="${round(midY + labelFs * 0.35)}" text-anchor="middle" fill="#b45309" font-size="${labelFs}" font-weight="600" font-family="sans-serif">开口</text></g>`);
        }
      }
      return `<g class="ortho-features ortho-features-${view}">${els.join('')}</g>`;
    };

    const frontSvg = sortedFor('front').map(p => drawPart(p, 'front')).join('') + featureOverlay('front');
    const sideSvg = sortedFor('side').map(p => drawPart(p, 'side')).join('') + featureOverlay('side');
    const topSvg = sortedFor('top').map(p => drawPart(p, 'top')).join('') + featureOverlay('top');

    // 投影对齐虚线（正视↔侧视水平对齐，正视↔俯视竖直对齐）+ 选中部件跨视图联动投影线
    const guides = [];
    if (showGuides && parts.length) {
      const fTop = round(frontCy - (y.span / 2) * scale);
      const fBot = round(frontCy + (y.span / 2) * scale);
      const fLeft = round(frontCx - (x.span / 2) * scale);
      const fRight = round(frontCx + (x.span / 2) * scale);
      const sLeft = round(sideCx - (z.span / 2) * scale);
      const sRight = round(sideCx + (z.span / 2) * scale);
      const tTop = round(topCy - (z.span / 2) * scale);
      const tBot = round(topCy + (z.span / 2) * scale);
      guides.push(`<line x1="${fLeft}" y1="${fTop}" x2="${sRight}" y2="${fTop}" stroke="#9ca3b8" stroke-width="1" stroke-dasharray="5 5"/>`);
      guides.push(`<line x1="${fLeft}" y1="${fBot}" x2="${sRight}" y2="${fBot}" stroke="#9ca3b8" stroke-width="1" stroke-dasharray="5 5"/>`);
      guides.push(`<line x1="${fLeft}" y1="${fTop}" x2="${fLeft}" y2="${tBot}" stroke="#9ca3b8" stroke-width="1" stroke-dasharray="5 5"/>`);
      guides.push(`<line x1="${fRight}" y1="${fTop}" x2="${fRight}" y2="${tBot}" stroke="#9ca3b8" stroke-width="1" stroke-dasharray="5 5"/>`);

      if (selectedPartId) {
        const sp = parts.find(p => p.id === selectedPartId);
        if (sp) {
          const pTop = round(frontCy + (sp.box.y - y.center) * scale);
          const pBot = round(frontCy + (sp.box.y + sp.box.height - y.center) * scale);
          const pLeft = round(frontCx + (sp.box.x - x.center) * scale);
          const pRight = round(frontCx + (sp.box.x + sp.box.width - x.center) * scale);
          guides.push(`<line class="ortho-part-align" x1="${pLeft}" y1="${pTop}" x2="${sRight}" y2="${pTop}" stroke="#6d5ef7" stroke-width="1.35" stroke-dasharray="4 3"/>`);
          guides.push(`<line class="ortho-part-align" x1="${pLeft}" y1="${pBot}" x2="${sRight}" y2="${pBot}" stroke="#6d5ef7" stroke-width="1.35" stroke-dasharray="4 3"/>`);
          guides.push(`<line class="ortho-part-align" x1="${pLeft}" y1="${pTop}" x2="${pLeft}" y2="${tBot}" stroke="#6d5ef7" stroke-width="1.35" stroke-dasharray="4 3"/>`);
          guides.push(`<line class="ortho-part-align" x1="${pRight}" y1="${pTop}" x2="${pRight}" y2="${tBot}" stroke="#6d5ef7" stroke-width="1.35" stroke-dasharray="4 3"/>`);
        }
      }

      if (showDimensions) {
        const dim = (x1, y1, x2, y2, label, tx, ty) =>
          `<g class="dim" stroke="#5b6173" fill="#464b5c" font-size="12" font-family="sans-serif">` +
          `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke-width="1"/>` +
          `<circle cx="${x1}" cy="${y1}" r="2.2"/><circle cx="${x2}" cy="${y2}" r="2.2"/>` +
          `<text x="${tx}" y="${ty}" text-anchor="middle" stroke="none">${escapeXml(label)}</text></g>`;
        // 正视总宽
        guides.push(dim(fLeft, round(fBot + 22), fRight, round(fBot + 22), `W ${Math.round(x.span)} px`, round((fLeft + fRight) / 2), round(fBot + 37)));
        // 正视总高
        guides.push(dim(round(fLeft - 22), fTop, round(fLeft - 22), fBot, `H ${Math.round(y.span)} px`, round(fLeft - 44), round((fTop + fBot) / 2 + 4)));
        // 侧视总深
        guides.push(dim(sLeft, round(fBot + 22), sRight, round(fBot + 22), `D ${Math.round(z.span)} px`, round((sLeft + sRight) / 2), round(fBot + 37)));
        // 俯视总深
        guides.push(dim(round(fLeft - 22), tTop, round(fLeft - 22), tBot, `D ${Math.round(z.span)} px`, round(fLeft - 44), round((tTop + tBot) / 2 + 4)));
      }
    }

    const alignColor = info.alignment.ok ? '#1f8a5b' : '#b7791f';
    const alignText = info.alignment.ok
      ? `对齐通过 · 最大偏差 ${(info.alignment.maxDiff * 100).toFixed(1)}%（< 3%）`
      : `偏差告警 · 最大偏差 ${(info.alignment.maxDiff * 100).toFixed(1)}%（> 3%）`;

    const meta = cells.meta;
    const lockedNames = parts.filter(p => p.locked).map(p => p.name || p.id);
    const activePart = selectedPartId ? parts.find(p => p.id === selectedPartId) : null;
    const featureSummary = [
      `轴心 ${features.axes.length}`,
      `开口 ${features.openings.length}`,
      `底座 ${features.bases.length}`
    ].join(' · ');
    const legendItems = parts.slice(0, 6).map((p, idx) => {
      const isSel = p.id === selectedPartId;
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const lx = meta.x + 24 + col * Math.floor((meta.w - 48) / 2);
      const ly = meta.y + 376 + row * 24;
      const label = `${idx + 1}. ${String(p.name || p.id).slice(0, 12)}（厚 ${Math.round(p.depth)}）`;
      return `<g class="ortho-part ortho-legend-item" data-part-id="${escapeXml(p.id)}" data-part-name="${escapeXml(p.name || p.id)}" data-selected="${isSel}" style="cursor:pointer">` +
        `<rect x="${lx - 4}" y="${ly - 14}" width="${Math.floor((meta.w - 56) / 2)}" height="20" rx="4" fill="${isSel ? '#ece9ff' : 'transparent'}" stroke="${isSel ? '#6d5ef7' : 'none'}"/>` +
        `<text x="${lx + 2}" y="${ly}" fill="${isSel ? '#4c3ce0' : p.locked ? '#2f4fd8' : '#3d4252'}" font-size="11.5" font-weight="${isSel ? '700' : '500'}" font-family="sans-serif">${escapeXml(label)}</text></g>`;
    }).join('');

    const metaSvg = [
      `<rect x="${meta.x}" y="${meta.y}" width="${meta.w}" height="${meta.h}" rx="8" fill="#fafafd" stroke="#d4d7e2" stroke-width="1.2"/>`,
      `<text x="${meta.x + 24}" y="${meta.y + 38}" fill="#1b1d24" font-size="18" font-weight="700" font-family="sans-serif">${escapeXml(title)}</text>`,
      brief ? `<text x="${meta.x + 24}" y="${meta.y + 62}" fill="#5b6070" font-size="12.5" font-family="sans-serif">产品方向：${escapeXml(brief.slice(0, 44))}</text>` : '',
      `<line x1="${meta.x + 24}" y1="${meta.y + 76}" x2="${meta.x + meta.w - 24}" y2="${meta.y + 76}" stroke="#e2e5ef" stroke-width="1"/>`,
      `<text x="${meta.x + 24}" y="${meta.y + 102}" fill="#2b2e3a" font-size="13" font-weight="600" font-family="sans-serif">包围盒尺寸（共享世界坐标）</text>`,
      `<text x="${meta.x + 24}" y="${meta.y + 124}" fill="#4a4f61" font-size="13" font-family="monospace">W ${Math.round(x.span)} × H ${Math.round(y.span)} × D ${Math.round(z.span)} px</text>`,
      `<text x="${meta.x + 24}" y="${meta.y + 154}" fill="${alignColor}" font-size="13" font-weight="600" font-family="sans-serif">${escapeXml(alignText)}</text>`,
      ...info.alignment.checks.map((c, idx) =>
        `<text x="${meta.x + 24}" y="${meta.y + 176 + idx * 19}" fill="${c.warn ? '#b7791f' : '#5b6070'}" font-size="12" font-family="sans-serif">· ${escapeXml(c.label)}：${Math.round(c.a)} / ${Math.round(c.b)}（偏差 ${(c.ratio * 100).toFixed(1)}%）</text>`
      ),
      `<text x="${meta.x + 24}" y="${meta.y + 246}" fill="#2f4fd8" font-size="12.5" font-weight="600" font-family="sans-serif">锁定部件：${info.lockedCount} / ${parts.length}</text>`,
      lockedNames.length
        ? `<text x="${meta.x + 24}" y="${meta.y + 266}" fill="#4a4f61" font-size="11.5" font-family="sans-serif">${escapeXml(lockedNames.slice(0, 6).join('、') + (lockedNames.length > 6 ? ' 等' : ''))}</text>`
        : `<text x="${meta.x + 24}" y="${meta.y + 266}" fill="#7c8194" font-size="11.5" font-family="sans-serif">暂无锁定部件（靛蓝实线表示锁定部件）</text>`,
      `<text x="${meta.x + 24}" y="${meta.y + 294}" fill="#374151" font-size="12" font-weight="600" font-family="sans-serif">图例说明：斜纹虚框 = 深度推测面 · 橘色标 = 轴心/开口 · 绿色线 = 底座基准</text>`,
      `<text x="${meta.x + 24}" y="${meta.y + 314}" fill="#5b6070" font-size="11.5" font-family="sans-serif">结构核对：${escapeXml(featureSummary)}${activePart ? ` · 当前联动：${escapeXml(activePart.name || activePart.id)}（W${Math.round(activePart.box.width)}×H${Math.round(activePart.box.height)}×D${Math.round(activePart.depth)}）` : ' · 点击任意视图部件可跨视图联动选中'}</text>`,
      `<text x="${meta.x + 24}" y="${meta.y + 346}" fill="#2b2e3a" font-size="12" font-weight="600" font-family="sans-serif">部件投影索引（点击联动高亮）</text>`,
      legendItems,
      `<text x="${meta.x + 24}" y="${meta.y + meta.h - 20}" fill="#7c8194" font-size="11" font-family="sans-serif">投影标准：${sideView === 'right' ? '右视图投影' : '国标第一角投影（左视）'} · 物映 Wuying</text>`
    ].join('');

    const frameRect = c =>
      `<rect x="${c.x}" y="${c.y}" width="${c.w}" height="${c.h}" rx="8" fill="#ffffff" stroke="#d4d7e2" stroke-width="1.2"/>` +
      `<text x="${c.x + 16}" y="${c.y + 26}" fill="#686d80" font-size="12" font-weight="600" font-family="sans-serif">${c.title}</text>` +
      (c.inferred
        ? `<g class="ortho-inferred-badge"><rect x="${round(c.x + c.w - 134)}" y="${c.y + 10}" width="118" height="22" rx="11" fill="#fff7ed" stroke="#f59e0b" stroke-width="1"/><text x="${round(c.x + c.w - 75)}" y="${c.y + 25}" text-anchor="middle" fill="#b45309" font-size="10.5" font-weight="600" font-family="sans-serif">推测面 · 按厚度投影</text></g>`
        : '');

    const defsSvg = `<defs>` +
      `<pattern id="orthoInferredHatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="8" stroke="#94a3b8" stroke-width="1.2" stroke-opacity="0.34"/></pattern>` +
      `<pattern id="orthoLockedHatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="8" stroke="#2f4fd8" stroke-width="1.3" stroke-opacity="0.28"/></pattern>` +
      `<pattern id="orthoSelectedHatch" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="7" stroke="#6d5ef7" stroke-width="1.5" stroke-opacity="0.34"/></pattern>` +
      `</defs>`;

    const sideOffsetX = sideView === 'right' ? z.center : -z.center;
    return [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`,
      defsSvg,
      `<rect width="${width}" height="${height}" fill="#f6f7fb"/>`,
      frameRect(cells.front),
      frameRect(cells.side),
      frameRect(cells.top),
      metaSvg,
      `<g class="ortho-guides">${guides.join('')}</g>`,
      `<g transform="translate(${round(frontCx)},${round(frontCy)}) scale(${round(scale, 5)}) translate(${round(-x.center)},${round(-y.center)})">${frontSvg}</g>`,
      `<g transform="translate(${round(sideCx)},${round(sideCy)}) scale(${round(scale, 5)}) translate(${round(sideOffsetX)},${round(-y.center)})">${sideSvg}</g>`,
      `<g transform="translate(${round(topCx)},${round(topCy)}) scale(${round(scale, 5)}) translate(${round(-x.center)},${round(-z.center)})">${topSvg}</g>`,
      `</svg>`
    ].join('');
  }

  // 浏览器端将 SVG 图纸栅格化为高清 PNG Blob
  async function exportOrthoPng(snapshot, options = {}) {
    const svgText = buildOrthoSvg(snapshot, options);
    const width = Math.max(800, Math.round(Number(options.width) || 1600));
    const height = Math.max(600, Math.round(Number(options.height) || 1200));
    const svgBlob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    try {
      const img = await new Promise((resolve, reject) => {
        const node = new Image();
        node.onload = () => resolve(node);
        node.onerror = () => reject(new Error('三视图图纸栅格化失败。'));
        node.src = url;
      });
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      return await new Promise((resolve, reject) => {
        canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('无法导出 PNG 图纸。')), 'image/png');
      });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  return {
    viewBounds,
    checkAlignment,
    normalizeAlignment,
    evaluateRawOrthoAlignment,
    intervalIou,
    pairViewParts,
    analyzeSnapshot,
    extractViewFeatures,
    buildOrthoSvg,
    exportOrthoPng
  };
});
