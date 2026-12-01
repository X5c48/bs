// 部件推敲页 · 三维体块预览小窗渲染（从 shape-studio.js 拆分）
// 真透视投影 + 三点布光油泥着色 + 分件材质层次 + 地面投影；只负责生成 SVG 节点，交互留在 shape-studio.js。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WuyingShapePeek = factory();
})(globalThis, function () {
  'use strict';

  const PEEK_CLAY_TONES = ['#ece7dc', '#dfe3eb', '#e4ddd2', '#d5dce6', '#e8e1d5', '#d9dfe8', '#e2dad0', '#cfd7e3'];

  function shadeClay(hex, shade, spec = 0, depthFade = 1) {
    const n = parseInt(hex.slice(1), 16);
    const r0 = (n >> 16) & 255, g0 = (n >> 8) & 255, b0 = n & 255;
    const cool = (1 - shade) * 10;
    const warm = shade * 6 + spec * 95;
    const k = shade * depthFade;
    const clamp255 = v => Math.max(24, Math.min(252, Math.round(v)));
    return 'rgb(' + clamp255(r0 * k + warm) + ',' + clamp255(g0 * k + warm * 0.85 + cool * 0.2) + ',' + clamp255(b0 * k + cool + spec * 75) + ')';
  }

  function baseToneOf(part, index, picked) {
    if (picked) return '#dbe4ff';
    if (part.locked) return '#c7c3ba';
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
        faces: model.blockFaces(item.centered, orbit.az, orbit.el).map(face => ({ ...face, points: face.points.map(perspPt) }))
      }));
    // 全局面片级画家排序（远→近），并在极近深度（<=1.5）时优先让高层级内嵌部件浮于父表面之上，
    // 消除复杂多部件旋转时的前后穿插与内嵌遮挡错乱（与 block-render.js 保持一致）。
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
        allFaces.push({ part, index, layer, face });
      }
    }
    allFaces.sort((a, b) => {
      const diff = (b.face.depth || 0) - (a.face.depth || 0);
      if (Math.abs(diff) <= 1.5 && a.layer !== b.layer) return a.layer - b.layer;
      return diff;
    });
    if (!Number.isFinite(minX)) return null;
    return { drawn, faces: allFaces, minX, minY, maxX, maxY, minD, maxD };
  }

  function stop(svg, offset, color, opacity) {
    const node = svg('stop');
    node.setAttribute('offset', offset);
    node.setAttribute('stop-color', color);
    if (opacity != null) node.setAttribute('stop-opacity', opacity);
    return node;
  }

  // 渲染到 peekSvg；deps: { model, orbit, isSelected(id), svg(tag) }
  function render(peekSvg, list, { model, orbit, isSelected = () => false, svg }) {
    const geo = layout(list, model, orbit);
    if (!geo) { if (!list.length) peekSvg.replaceChildren(); return false; }
    const { drawn, minX, minY, maxX, maxY, minD, maxD } = geo;
    const spanW = Math.max(10, maxX - minX), spanH = Math.max(10, maxY - minY);
    const padX = Math.max(16, spanW * 0.10), padTop = Math.max(14, spanH * 0.10), padBottom = Math.max(24, spanH * 0.16);
    const vbX = minX - padX, vbY = minY - padTop, vbW = spanW + padX * 2, vbH = spanH + padTop + padBottom;
    peekSvg.setAttribute('viewBox', vbX.toFixed(1) + ' ' + vbY.toFixed(1) + ' ' + vbW.toFixed(1) + ' ' + vbH.toFixed(1));

    const nodes = [];
    const defs = svg('defs');
    const bgGrad = svg('radialGradient');
    bgGrad.setAttribute('id', 'peekStudioBg');
    bgGrad.setAttribute('cx', '50%'); bgGrad.setAttribute('cy', '42%'); bgGrad.setAttribute('r', '68%');
    bgGrad.append(stop(svg, '0%', '#2c2f38'), stop(svg, '100%', '#191b21'));
    const shGrad = svg('radialGradient');
    shGrad.setAttribute('id', 'peekShadowGrad');
    shGrad.append(stop(svg, '0%', '#000000', '0.46'), stop(svg, '65%', '#000000', '0.16'), stop(svg, '100%', '#000000', '0'));
    defs.append(bgGrad, shGrad);
    nodes.push(defs);

    const bgRect = svg('rect');
    bgRect.setAttribute('x', vbX.toFixed(1)); bgRect.setAttribute('y', vbY.toFixed(1));
    bgRect.setAttribute('width', vbW.toFixed(1)); bgRect.setAttribute('height', vbH.toFixed(1));
    bgRect.setAttribute('fill', 'url(#peekStudioBg)');
    nodes.push(bgRect);

    const shadow = svg('ellipse');
    shadow.setAttribute('cx', ((minX + maxX) / 2).toFixed(1));
    shadow.setAttribute('cy', (maxY + spanH * 0.035).toFixed(1));
    shadow.setAttribute('rx', (spanW * 0.48).toFixed(1));
    shadow.setAttribute('ry', Math.max(6, spanH * 0.09).toFixed(1));
    shadow.setAttribute('fill', 'url(#peekShadowGrad)');
    nodes.push(shadow);

    const dSpan = Math.max(1e-4, maxD - minD);
    const strokeUnit = Math.max(0.55, Math.min(1.3, vbW / 360));
    const sortedFaces = geo.faces || [];
    for (const { part, index, layer, face } of sortedFaces) {
      const picked = isSelected(part.id);
      const baseHex = baseToneOf(part, index, picked);
      const isCap = face.id === 'front' || face.id === 'back';
      const depthNorm = Number.isFinite(face.depth) ? (1 - (face.depth - minD) / dSpan) : 0.5;
      // 增强立体明暗层次：前/后盖面与侧壁区分微弱环境光遮蔽，近景略亮、远景略沉，内嵌层带轻浮雕对比
      const surfaceLift = isCap ? 1.03 : 0.94;
      const layerLift = layer > 0 ? 1.04 : 1;
      const node = svg('polygon');
      node.setAttribute('points', face.points.map(p => p.x.toFixed(1) + ',' + p.y.toFixed(1)).join(' '));
      node.setAttribute('fill', shadeClay(baseHex, face.shade, face.spec || 0, (0.84 + 0.18 * depthNorm) * surfaceLift * layerLift));
      if (picked) {
        node.setAttribute('stroke', isCap ? '#5b7cff' : '#3b5be0');
        node.setAttribute('stroke-width', (isCap ? strokeUnit * 2.1 : strokeUnit * 1.2).toFixed(2));
      } else if (isCap) {
        node.setAttribute('stroke', layer > 0 ? 'rgba(255,255,255,0.34)' : 'rgba(255,255,255,0.22)');
        node.setAttribute('stroke-width', (strokeUnit * 0.85).toFixed(2));
      } else {
        node.setAttribute('stroke', 'rgba(18,22,30,0.32)');
        node.setAttribute('stroke-width', (strokeUnit * 0.65).toFixed(2));
      }
      node.setAttribute('stroke-linejoin', 'round');
      node.dataset.partId = part.id;
      node.style.cursor = 'pointer';
      const title = svg('title'); title.textContent = part.name + '（点击选中，双击重置视角）'; node.append(title);
      nodes.push(node);
    }
    peekSvg.replaceChildren(...nodes);
    return true;
  }

  return { PEEK_CLAY_TONES, shadeClay, baseToneOf, layout, render };
});
