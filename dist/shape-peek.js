// 部件推敲页 · 三维体块预览小窗渲染（从 shape-studio.js 拆分）
// 真透视投影 + 三点布光油泥着色 + 分件材质层次 + 地面投影；只负责生成 SVG 节点，交互留在 shape-studio.js。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WuyingShapePeek = factory();
})(globalThis, function () {
  'use strict';

  const PEEK_CLAY_TONES = ['#f2ede3', '#dde5f0', '#ede2d3', '#d4e1e6', '#eee5dc', '#dce0ee', '#e6dfd3', '#d5e4df'];

  function shadeClay(hex, shade, spec = 0, depthFade = 1) {
    const n = parseInt(hex.slice(1), 16);
    const r0 = (n >> 16) & 255, g0 = (n >> 8) & 255, b0 = n & 255;
    const cool = (1 - shade) * 18;
    const warm = shade * 11 + spec * 118;
    const k = shade * depthFade;
    const clamp255 = v => Math.max(24, Math.min(252, Math.round(v)));
    return 'rgb(' + clamp255(r0 * k + warm) + ',' + clamp255(g0 * k + warm * 0.88 + cool * 0.28) + ',' + clamp255(b0 * k + cool * 1.15 + spec * 86) + ')';
  }

  function baseToneOf(part, index, picked) {
    if (picked) return '#dbe4ff';
    if (part.locked) return '#c7c3ba';
    const explicit = part.color || part.sampledColor;
    if (typeof explicit === 'string' && /^#[0-9a-f]{6}$/i.test(explicit)) return explicit;
    if (/底座|底部/.test(part.name || '')) return '#b9bec7';
    if (/内嵌/.test(part.name || '')) return '#d4dbe6';
    return PEEK_CLAY_TONES[index % PEEK_CLAY_TONES.length];
  }

  // 计算各部件的透视面片；list 为空或无可见面时返回 null
  function layout(list, model, orbit) {
    if (!list.length) return null;
    const boxes = list.map(p => model.outlineBounds(p));
    const spanZ = model.depthSpan(list);
    const cx = (Math.min(...boxes.map(b => b.x)) + Math.max(...boxes.map(b => b.x + b.width))) / 2;
    const cy = (Math.min(...boxes.map(b => b.y)) + Math.max(...boxes.map(b => b.y + b.height))) / 2;
    const cz = (spanZ.min + spanZ.max) / 2;
    const centeredList = list.map((part, index) => ({
      raw: part, index, centered: { ...part, x: part.x - cx, y: part.y - cy, z: part.z - cz }
    }));
    let radius = 1;
    for (const item of centeredList) {
      const farZ = Math.abs(item.centered.z) + item.centered.depth / 2;
      for (const p of model.polygon(item.centered)) radius = Math.max(radius, Math.hypot(p.x, p.y, farZ));
    }
    const fov = radius * 5.8;
    const perspPt = p => {
      const k = fov / Math.max(radius * 1.8, fov + p.d);
      return { x: p.x * k, y: p.y * k, d: p.d };
    };
    const drawn = centeredList
      .sort((a, b) => model.blockDepth(b.centered, orbit.az, orbit.el) - model.blockDepth(a.centered, orbit.az, orbit.el))
      .map(item => ({
        part: item.raw,
        index: item.index,
        faces: model.blockFaces(item.centered, orbit.az, orbit.el).map(face => ({
          ...face,
          orthoPoints: face.points,
          points: face.points.map(perspPt)
        }))
      }));
    // 全局面片级精确平面深度 + 父子层级拓扑排序（远→近），
    // 彻底消除偏心内嵌件旋转后消失在父表面背后，以及复杂相邻/重叠多部件的前后穿插。
    const allFaces = [];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, minD = Infinity, maxD = -Infinity;
    for (const { part, index, faces } of drawn) {
      const layer = Number(part.depthLayer) || (/内嵌/.test(part.name || '') ? 1 : 0);
      for (const face of faces) {
        if (Number.isFinite(face.depth)) { minD = Math.min(minD, face.depth); maxD = Math.max(maxD, face.depth); }
        for (const p of face.points) {
          minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
          maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
        }
        allFaces.push({ part, partId: part.id, parentId: part.parentId || '', index, layer, face, orthoPoints: face.orthoPoints });
      }
    }
    const sortedFaces = typeof model.sortProjectedFaces === 'function'
      ? model.sortProjectedFaces(allFaces, orbit)
      : allFaces.sort((a, b) => {
          const diff = (b.face.depth || 0) - (a.face.depth || 0);
          if (Math.abs(diff) <= 1.5 && a.layer !== b.layer) return a.layer - b.layer;
          return diff;
        });
    if (!Number.isFinite(minX)) return null;
    return { drawn, faces: sortedFaces, minX, minY, maxX, maxY, minD, maxD, cx, cy, cz, radius, fov };
  }

  function stop(svg, offset, color, opacity) {
    const node = svg('stop');
    node.setAttribute('offset', offset);
    node.setAttribute('stop-color', color);
    if (opacity != null) node.setAttribute('stop-opacity', opacity);
    return node;
  }

  // 计算参考图平面 (0..refW, 0..refH) 投影到部件前表面 (z = zFront) 的精确局部切平面 2D 仿射矩阵：
  // 以部件中心 (anchorX, anchorY) 展开雅可比切基，消除偏心部件旋转时的透视贴图漂移。
  function frontPlaneMatrix(geo, orbit, zFront, refW, refH, anchorX = refW * 0.5, anchorY = refH * 0.5) {
    const ca = Math.cos(orbit.az || 0), sa = Math.sin(orbit.az || 0);
    const ce = Math.cos(orbit.el || 0), se = Math.sin(orbit.el || 0);
    const proj = (x, y) => {
      const lx = x - geo.cx, ly = y - geo.cy;
      const x1 = lx * ca - zFront * sa, z1 = lx * sa + zFront * ca;
      const py = ly * ce - z1 * se, pd = ly * se + z1 * ce;
      const k = geo.fov / Math.max(geo.radius * 1.8, geo.fov + pd);
      return { x: x1 * k, y: py * k };
    };
    const step = Math.max(8, Math.min(refW, refH) * 0.12);
    const pc = proj(anchorX, anchorY);
    const px = proj(anchorX + step, anchorY);
    const py = proj(anchorX, anchorY + step);
    const a = (px.x - pc.x) / step, b = (px.y - pc.y) / step;
    const c = (py.x - pc.x) / step, d = (py.y - pc.y) / step;
    const e = pc.x - a * anchorX - c * anchorY;
    const f = pc.y - b * anchorX - d * anchorY;
    if (![a, b, c, d, e, f].every(Number.isFinite)) return '';
    return `matrix(${a.toFixed(5)} ${b.toFixed(5)} ${c.toFixed(5)} ${d.toFixed(5)} ${e.toFixed(2)} ${f.toFixed(2)})`;
  }

  // 点序列转闭合 SVG path 字符串（用于非交互光泽与投影叠层，不与可点选 polygon 混淆）
  function pointsToPath(points, dx = 0, dy = 0) {
    if (!points || points.length < 3) return '';
    return points.map((p, i) => (i ? 'L' : 'M') + (p.x + dx).toFixed(1) + ',' + (p.y + dy).toFixed(1)).join('') + 'Z';
  }

  // 生成盖面受光斜边高光路径（左上主光方向），强化相邻同色体块间的清晰倒角边界
  function buildRimPath(points, lightX = -0.62, lightY = -0.78) {
    if (!points || points.length < 3) return { lit: '', dark: '' };
    let signed = 0;
    for (let i = 0; i < points.length; i++) {
      const a = points[i], b = points[(i + 1) % points.length];
      signed += a.x * b.y - b.x * a.y;
    }
    const sign = signed >= 0 ? 1 : -1;
    const litSegs = [], darkSegs = [];
    for (let i = 0; i < points.length; i++) {
      const a = points[i], b = points[(i + 1) % points.length];
      const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
      if (len < 1.2) continue;
      // 屏幕坐标 CW 外法线为 (dy, -dx)
      const nx = (dy / len) * sign, ny = (-dx / len) * sign;
      const align = nx * lightX + ny * lightY;
      const seg = `M${a.x.toFixed(1)},${a.y.toFixed(1)}L${b.x.toFixed(1)},${b.y.toFixed(1)}`;
      if (align >= 0.22) litSegs.push(seg);
      else if (align <= -0.28) darkSegs.push(seg);
    }
    return { lit: litSegs.join(' '), dark: darkSegs.join(' ') };
  }

  // 渲染到 peekSvg；deps: { model, orbit, isSelected(id), svg(tag), refUrl?, refSize? }
  function render(peekSvg, list, { model, orbit, isSelected = () => false, svg, refUrl = '', refSize = null }) {
    const geo = layout(list, model, orbit);
    if (!geo) { if (!list.length) peekSvg.replaceChildren(); return false; }
    const { minX, minY, maxX, maxY, minD, maxD } = geo;
    const spanW = Math.max(10, maxX - minX), spanH = Math.max(10, maxY - minY);
    const padX = Math.max(16, spanW * 0.11), padTop = Math.max(14, spanH * 0.10), padBottom = Math.max(26, spanH * 0.18);
    const vbX = minX - padX, vbY = minY - padTop, vbW = spanW + padX * 2, vbH = spanH + padTop + padBottom;
    peekSvg.setAttribute('viewBox', vbX.toFixed(1) + ' ' + vbY.toFixed(1) + ' ' + vbW.toFixed(1) + ' ' + vbH.toFixed(1));

    const nodes = [];
    const defs = svg('defs');
    const bgGrad = svg('radialGradient');
    bgGrad.setAttribute('id', 'peekStudioBg');
    bgGrad.setAttribute('cx', '38%'); bgGrad.setAttribute('cy', '30%'); bgGrad.setAttribute('r', '78%');
    bgGrad.append(stop(svg, '0%', '#383e4c'), stop(svg, '56%', '#242832'), stop(svg, '100%', '#15171e'));
    const shGrad = svg('radialGradient');
    shGrad.setAttribute('id', 'peekShadowGrad');
    shGrad.append(stop(svg, '0%', '#000000', '0.54'), stop(svg, '58%', '#000000', '0.22'), stop(svg, '100%', '#000000', '0'));
    // 柔光箱斜向光泽叠层：打破平面盖面死板纯色，呈现雕塑油泥受光渐变
    const sheenGrad = svg('linearGradient');
    sheenGrad.setAttribute('id', 'peekCapSheen');
    sheenGrad.setAttribute('x1', '0%'); sheenGrad.setAttribute('y1', '0%');
    sheenGrad.setAttribute('x2', '100%'); sheenGrad.setAttribute('y2', '100%');
    sheenGrad.append(
      stop(svg, '0%', '#ffffff', '0.20'),
      stop(svg, '48%', '#ffffff', '0.02'),
      stop(svg, '100%', '#0b101a', '0.16')
    );
    defs.append(bgGrad, shGrad, sheenGrad);
    nodes.push(defs);

    const bgRect = svg('rect');
    bgRect.setAttribute('x', vbX.toFixed(1)); bgRect.setAttribute('y', vbY.toFixed(1));
    bgRect.setAttribute('width', vbW.toFixed(1)); bgRect.setAttribute('height', vbH.toFixed(1));
    bgRect.setAttribute('fill', 'url(#peekStudioBg)');
    nodes.push(bgRect);

    // 随俯仰角自适应扁率的影棚地面软投影（向右下微偏以呼应左上主光）
    const floorTilt = Math.max(0.065, Math.min(0.16, 0.065 + 0.085 * Math.abs(Math.sin(orbit.el || 0))));
    const floorCx = (minX + maxX) / 2;
    const floorCy = maxY + spanH * 0.036;
    const shadow = svg('ellipse');
    shadow.setAttribute('cx', (floorCx + spanW * 0.022).toFixed(1));
    shadow.setAttribute('cy', floorCy.toFixed(1));
    shadow.setAttribute('rx', (spanW * 0.51).toFixed(1));
    shadow.setAttribute('ry', Math.max(6, spanH * floorTilt).toFixed(1));
    shadow.setAttribute('fill', 'url(#peekShadowGrad)');
    nodes.push(shadow);

    // 影棚转盘地环：增强三维空间纵深与角度感（直接挂在根节点，避免占用 <g> 贴图组语义）
    const ringRx = spanW * 0.56, ringRy = Math.max(7, spanH * (floorTilt + 0.014));
    const turntable = svg('ellipse');
    turntable.setAttribute('cx', floorCx.toFixed(1));
    turntable.setAttribute('cy', floorCy.toFixed(1));
    turntable.setAttribute('rx', ringRx.toFixed(1));
    turntable.setAttribute('ry', ringRy.toFixed(1));
    turntable.setAttribute('fill', 'none');
    turntable.setAttribute('stroke', 'rgba(255,255,255,0.11)');
    turntable.setAttribute('stroke-width', Math.max(0.6, vbW / 420).toFixed(2));
    turntable.style.pointerEvents = 'none';
    nodes.push(turntable);
    const innerRing = svg('ellipse');
    innerRing.setAttribute('cx', floorCx.toFixed(1));
    innerRing.setAttribute('cy', floorCy.toFixed(1));
    innerRing.setAttribute('rx', (ringRx * 0.70).toFixed(1));
    innerRing.setAttribute('ry', (ringRy * 0.70).toFixed(1));
    innerRing.setAttribute('fill', 'none');
    innerRing.setAttribute('stroke', 'rgba(255,255,255,0.05)');
    innerRing.setAttribute('stroke-width', Math.max(0.5, vbW / 480).toFixed(2));
    innerRing.style.pointerEvents = 'none';
    nodes.push(innerRing);

    const dSpan = Math.max(1e-4, maxD - minD);
    const strokeUnit = Math.max(0.55, Math.min(1.35, vbW / 350));
    const frontFacing = Math.cos(orbit.az || 0) * Math.cos(orbit.el || 0);
    const canProjectRef = !!(refUrl && refSize && refSize.width > 0 && refSize.height > 0 && frontFacing > 0.14);
    const sortedFaces = geo.faces || [];
    let clipSeq = 0;
    const insetShadowed = new Set();

    for (const { part, index, layer, face } of sortedFaces) {
      const picked = isSelected(part.id);
      const baseHex = baseToneOf(part, index, picked);
      const isCap = face.id === 'front' || face.id === 'back';
      const depthNorm = Number.isFinite(face.depth) ? (1 - (face.depth - minD) / dSpan) : 0.5;
      // 强化立体明暗与空间纵深：前/后盖面通透明亮，侧壁拉开环境光遮蔽反差，近景清透、远景微沉，内嵌层浮雕提亮
      const surfaceLift = isCap ? 1.07 : 0.86;
      const layerLift = layer > 0 ? 1.06 : 1;
      const fillColor = shadeClay(baseHex, face.shade, face.spec || 0, (0.78 + 0.24 * depthNorm) * surfaceLift * layerLift);

      // 内嵌浮雕件（layer > 0）在绘制正面盖面之前先投下一层柔和的接触阴影，让层级凸起一目了然
      if (layer > 0 && isCap && !insetShadowed.has(part.id)) {
        insetShadowed.add(part.id);
        const off = Math.max(1.2, Math.min(4.5, strokeUnit * 2.4));
        const shPath = svg('path');
        shPath.setAttribute('d', pointsToPath(face.points, off, off * 1.15));
        shPath.setAttribute('fill', 'rgba(10,14,22,0.22)');
        shPath.style.pointerEvents = 'none';
        nodes.push(shPath);
      }

      const ptsAttr = face.points.map(p => p.x.toFixed(1) + ',' + p.y.toFixed(1)).join(' ');
      const node = svg('polygon');
      node.setAttribute('points', ptsAttr);
      node.setAttribute('fill', fillColor);
      if (picked) {
        node.setAttribute('stroke', isCap ? '#5b7cff' : '#3b5be0');
        node.setAttribute('stroke-width', (isCap ? strokeUnit * 2.2 : strokeUnit * 1.15).toFixed(2));
      } else if (isCap) {
        // 清晰分件界线：深色微缝描边清晰区隔相邻部件，内嵌层略加深以强化层次
        node.setAttribute('stroke', layer > 0 ? 'rgba(12,18,32,0.44)' : 'rgba(14,18,28,0.34)');
        node.setAttribute('stroke-width', (strokeUnit * (layer > 0 ? 1.05 : 0.92)).toFixed(2));
      } else if (face.smoothWall) {
        // 平滑曲面（圆柱/椭圆/圆角侧壁）隐藏竖向分片线，无缝贴合呈现丝滑三维油泥曲面
        node.setAttribute('stroke', fillColor);
        node.setAttribute('stroke-width', (strokeUnit * 0.55).toFixed(2));
      } else {
        node.setAttribute('stroke', 'rgba(14,18,26,0.32)');
        node.setAttribute('stroke-width', (strokeUnit * 0.72).toFixed(2));
      }
      node.setAttribute('stroke-linejoin', 'round');
      node.dataset.partId = part.id;
      node.style.cursor = 'pointer';
      const title = svg('title'); title.textContent = part.name + '（点击选中，双击重置视角）'; node.append(title);
      nodes.push(node);

      // 棱角结构竖脊线：仅在相邻侧壁形成真实结构棱角时绘制，清晰勾勒方体/阶梯转折
      if (!isCap && !face.smoothWall && face.creasePrev && face.points.length >= 4 && !picked) {
        const pTop = face.points[0], pBot = face.points[3];
        const ln = svg('line');
        ln.setAttribute('x1', pTop.x.toFixed(1)); ln.setAttribute('y1', pTop.y.toFixed(1));
        ln.setAttribute('x2', pBot.x.toFixed(1)); ln.setAttribute('y2', pBot.y.toFixed(1));
        ln.setAttribute('stroke', face.shade > 0.62 ? 'rgba(255,255,255,0.28)' : 'rgba(10,14,22,0.36)');
        ln.setAttribute('stroke-width', (strokeUnit * 0.75).toFixed(2));
        ln.setAttribute('stroke-linecap', 'round');
        ln.style.pointerEvents = 'none';
        nodes.push(ln);
      }

      // 盖面雕塑细节：柔光箱渐变光泽 + 方向性倒角高光/暗缝 + 局部切平面参考图投影
      if (isCap) {
        const sheen = svg('path');
        sheen.setAttribute('d', pointsToPath(face.points));
        sheen.setAttribute('fill', 'url(#peekCapSheen)');
        sheen.style.pointerEvents = 'none';
        nodes.push(sheen);

        if (!picked) {
          const rim = buildRimPath(face.points);
          if (rim.lit) {
            const litPath = svg('path');
            litPath.setAttribute('d', rim.lit);
            litPath.setAttribute('fill', 'none');
            litPath.setAttribute('stroke', layer > 0 ? 'rgba(255,255,255,0.68)' : 'rgba(255,255,255,0.48)');
            litPath.setAttribute('stroke-width', (strokeUnit * 0.95).toFixed(2));
            litPath.setAttribute('stroke-linecap', 'round');
            litPath.style.pointerEvents = 'none';
            nodes.push(litPath);
          }
          if (rim.dark) {
            const darkPath = svg('path');
            darkPath.setAttribute('d', rim.dark);
            darkPath.setAttribute('fill', 'none');
            darkPath.setAttribute('stroke', 'rgba(12,16,26,0.34)');
            darkPath.setAttribute('stroke-width', (strokeUnit * 0.85).toFixed(2));
            darkPath.setAttribute('stroke-linecap', 'round');
            darkPath.style.pointerEvents = 'none';
            nodes.push(darkPath);
          }
        }
      }

      // 正面投影贴附原产品细节图（线稿/渲染纹理），随视角倾斜柔和退让以突出三维油泥立体光影
      if (canProjectRef && face.id === 'front') {
        const zFront = (part.z - geo.cz) - Math.max(2, (part.depth || 20) / 2);
        const mtx = frontPlaneMatrix(geo, orbit, zFront, refSize.width, refSize.height, part.x, part.y);
        if (mtx) {
          const cid = 'peekClip-' + (++clipSeq);
          const cp = svg('clipPath');
          cp.setAttribute('id', cid);
          const cPoly = svg('polygon');
          cPoly.setAttribute('points', ptsAttr);
          cp.append(cPoly);
          defs.append(cp);
          const g = svg('g');
          g.setAttribute('clip-path', `url(#${cid})`);
          g.style.pointerEvents = 'none';
          const imgEl = svg('image');
          imgEl.setAttribute('href', refUrl);
          imgEl.setAttribute('x', '0');
          imgEl.setAttribute('y', '0');
          imgEl.setAttribute('width', String(refSize.width));
          imgEl.setAttribute('height', String(refSize.height));
          imgEl.setAttribute('preserveAspectRatio', 'xMidYMid meet');
          imgEl.setAttribute('transform', mtx);
          const tiltOp = picked ? 0.36 : Math.max(0.28, Math.min(0.64, 0.24 + 0.40 * frontFacing));
          imgEl.setAttribute('opacity', tiltOp.toFixed(2));
          imgEl.style.mixBlendMode = 'multiply';
          g.append(imgEl);
          nodes.push(g);
        }
      }
    }
    peekSvg.replaceChildren(...nodes);
    return true;
  }

  return { PEEK_CLAY_TONES, shadeClay, baseToneOf, layout, render };
});
