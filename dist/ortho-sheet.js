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

  // 生成标准四格工程三视图 SVG（左上正视 / 右上侧视 / 左下俯视 / 右下工程图签与对齐校验）
  function buildOrthoSvg(snapshot, options = {}) {
    const width = Math.max(800, Math.round(Number(options.width) || 1600));
    const height = Math.max(600, Math.round(Number(options.height) || 1200));
    const sideView = options.sideView === 'right' ? 'right' : 'left';
    const showDimensions = options.dimensions !== false;
    const showGuides = options.guides !== false;
    const title = String(options.title || '物映标准三视图').trim();
    const brief = String(options.brief || '').trim();
    const info = analyzeSnapshot(snapshot, { sideView });
    const { x, y, z } = info.bounds;
    const parts = info.parts;

    const pad = 42;
    const gap = 22;
    const cellW = (width - pad * 2 - gap) / 2;
    const cellH = (height - pad * 2 - gap) / 2;
    const innerPad = 56;
    const maxWorldW = Math.max(1, x.span, z.span);
    const maxWorldH = Math.max(1, y.span, z.span);
    const scale = Math.min((cellW - innerPad * 2) / maxWorldW, (cellH - innerPad * 2) / maxWorldH);

    const cells = {
      front: { x: pad, y: pad, w: cellW, h: cellH, title: '正视图 FRONT' },
      side: { x: pad + cellW + gap, y: pad, w: cellW, h: cellH, title: sideView === 'right' ? '右视图 RIGHT' : '左视图 LEFT' },
      top: { x: pad, y: pad + cellH + gap, w: cellW, h: cellH, title: '俯视图 TOP' },
      meta: { x: pad + cellW + gap, y: pad + cellH + gap, w: cellW, h: cellH }
    };

    const frontCx = cells.front.x + cellW / 2;
    const frontCy = cells.front.y + cellH / 2 + 8;
    const sideCx = cells.side.x + cellW / 2;
    const sideCy = frontCy; // 正视高 = 侧视高，严格同行对齐
    const topCx = frontCx;  // 正视宽 = 俯视宽，严格同列对齐
    const topCy = cells.top.y + cellH / 2 + 8;

    const drawPart = (part, view) => {
      const stroke = part.locked ? '#2f4fd8' : '#24262e';
      const fill = part.locked ? '#eef2ff' : '#f4f4f6';
      const sw = round((part.locked ? 2.1 : 1.5) / scale, 3);
      if (view === 'front') {
        const d = outlinePathD(part.outline);
        return `<path d="${d}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round"/>`;
      }
      if (view === 'side') {
        const rx = sideView === 'right' ? -(part.z + part.depth / 2) : (part.z - part.depth / 2);
        return `<rect x="${round(rx)}" y="${round(part.box.y)}" width="${round(part.depth)}" height="${round(part.box.height)}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round"/>`;
      }
      return `<rect x="${round(part.box.x)}" y="${round(part.z - part.depth / 2)}" width="${round(part.box.width)}" height="${round(part.depth)}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round"/>`;
    };

    const sortedFor = view => [...parts].sort((a, b) => {
      const key = p => view === 'front' ? p.z + p.depth / 2 : view === 'side' ? (sideView === 'right' ? p.box.x : -p.box.x) : -p.box.y;
      return key(a) - key(b);
    });

    const frontSvg = sortedFor('front').map(p => drawPart(p, 'front')).join('');
    const sideSvg = sortedFor('side').map(p => drawPart(p, 'side')).join('');
    const topSvg = sortedFor('top').map(p => drawPart(p, 'top')).join('');

    // 投影对齐虚线（正视↔侧视水平对齐，正视↔俯视竖直对齐）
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
    const metaSvg = [
      `<rect x="${meta.x}" y="${meta.y}" width="${meta.w}" height="${meta.h}" rx="8" fill="#fafafd" stroke="#d4d7e2" stroke-width="1.2"/>`,
      `<text x="${meta.x + 24}" y="${meta.y + 40}" fill="#1b1d24" font-size="18" font-weight="700" font-family="sans-serif">${escapeXml(title)}</text>`,
      brief ? `<text x="${meta.x + 24}" y="${meta.y + 66}" fill="#5b6070" font-size="13" font-family="sans-serif">产品方向：${escapeXml(brief.slice(0, 44))}</text>` : '',
      `<line x1="${meta.x + 24}" y1="${meta.y + 84}" x2="${meta.x + meta.w - 24}" y2="${meta.y + 84}" stroke="#e2e5ef" stroke-width="1"/>`,
      `<text x="${meta.x + 24}" y="${meta.y + 114}" fill="#2b2e3a" font-size="13" font-weight="600" font-family="sans-serif">包围盒尺寸（共享世界坐标）</text>`,
      `<text x="${meta.x + 24}" y="${meta.y + 138}" fill="#4a4f61" font-size="13" font-family="monospace">W ${Math.round(x.span)} × H ${Math.round(y.span)} × D ${Math.round(z.span)} px</text>`,
      `<text x="${meta.x + 24}" y="${meta.y + 172}" fill="${alignColor}" font-size="13" font-weight="600" font-family="sans-serif">${escapeXml(alignText)}</text>`,
      ...info.alignment.checks.map((c, idx) =>
        `<text x="${meta.x + 24}" y="${meta.y + 196 + idx * 20}" fill="${c.warn ? '#b7791f' : '#5b6070'}" font-size="12" font-family="sans-serif">· ${escapeXml(c.label)}：${Math.round(c.a)} / ${Math.round(c.b)}（偏差 ${(c.ratio * 100).toFixed(1)}%）</text>`
      ),
      `<text x="${meta.x + 24}" y="${meta.y + 274}" fill="#2f4fd8" font-size="13" font-weight="600" font-family="sans-serif">锁定部件：${info.lockedCount} / ${parts.length}</text>`,
      lockedNames.length
        ? `<text x="${meta.x + 24}" y="${meta.y + 296}" fill="#4a4f61" font-size="12" font-family="sans-serif">${escapeXml(lockedNames.slice(0, 6).join('、') + (lockedNames.length > 6 ? ' 等' : ''))}</text>`
        : `<text x="${meta.x + 24}" y="${meta.y + 296}" fill="#7c8194" font-size="12" font-family="sans-serif">暂无锁定部件（靛蓝实线表示锁定部件）</text>`,
      `<text x="${meta.x + 24}" y="${meta.y + meta.h - 22}" fill="#7c8194" font-size="11" font-family="sans-serif">投影标准：${sideView === 'right' ? '右视图投影' : '国标第一角投影（左视）'} · 物映 Wuying</text>`
    ].join('');

    const frameRect = c =>
      `<rect x="${c.x}" y="${c.y}" width="${c.w}" height="${c.h}" rx="8" fill="#ffffff" stroke="#d4d7e2" stroke-width="1.2"/>` +
      `<text x="${c.x + 16}" y="${c.y + 26}" fill="#686d80" font-size="12" font-weight="600" font-family="sans-serif">${c.title}</text>`;

    const sideOffsetX = sideView === 'right' ? z.center : -z.center;
    return [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`,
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
    buildOrthoSvg,
    exportOrthoPng
  };
});
