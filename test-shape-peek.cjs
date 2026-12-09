'use strict';
// 部件推敲页三维体块预览小窗（dist/shape-peek.js，从 shape-studio.js 拆分）的无头回归
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const shapeModel = require('./dist/shape-model.js');
const peek = require('./dist/shape-peek.js');

const size = { width: 1000, height: 800 };
function lampParts() {
  return [
    shapeModel.createPart('base', 'rectangle', '底座', { x: 500, y: 660, width: 320, height: 80, depth: 160, z: 0, angle: 0, locked: false }, size),
    shapeModel.createPart('stem', 'rectangle', '支架', { x: 500, y: 450, width: 44, height: 340, depth: 44, z: 0, angle: 0, locked: true }, size),
    shapeModel.createPart('shade', 'ellipse', '灯罩', { x: 500, y: 210, width: 360, height: 190, depth: 220, z: 0, angle: 0, locked: false }, size)
  ];
}

// 最小 SVG 桩：只记录属性与子节点
function fakeNode(tag) {
  return {
    tag, attrs: {}, children: [], dataset: {}, style: {}, textContent: '',
    setAttribute(k, v) { this.attrs[k] = String(v); },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; }
  };
}
const orbit = { az: 0.5, el: 0.42 };
const deps = (extra = {}) => ({ model: shapeModel, orbit, svg: fakeNode, ...extra });

describe('体块预览小窗渲染 (dist/shape-peek.js)', () => {
  it('空部件列表清空画面并返回 false', () => {
    const root = fakeNode('svg');
    root.children = [fakeNode('polygon')];
    assert.equal(peek.render(root, [], deps()), false);
    assert.equal(root.children.length, 0);
    assert.equal(peek.layout([], shapeModel, orbit), null);
  });

  it('台灯三部件：输出背景、地面投影与每个部件的可点选面片，坐标全部有限且落在 viewBox 内', () => {
    const root = fakeNode('svg');
    const parts = lampParts();
    assert.equal(peek.render(root, parts, deps()), true);
    const [vbX, vbY, vbW, vbH] = root.attrs.viewBox.split(' ').map(Number);
    assert.ok([vbX, vbY, vbW, vbH].every(Number.isFinite) && vbW > 0 && vbH > 0);
    assert.deepEqual(root.children.slice(0, 3).map(n => n.tag), ['defs', 'rect', 'ellipse']);
    const polys = root.children.filter(n => n.tag === 'polygon');
    assert.deepEqual([...new Set(polys.map(n => n.dataset.partId))].sort(), ['base', 'shade', 'stem']);
    for (const node of polys) {
      assert.match(node.attrs.fill, /^rgb\(\d+,\d+,\d+\)$/);
      for (const pair of node.attrs.points.split(' ')) {
        const [x, y] = pair.split(',').map(Number);
        assert.ok(Number.isFinite(x) && Number.isFinite(y), '面片坐标必须有限');
        assert.ok(x >= vbX - 0.2 && x <= vbX + vbW + 0.2 && y >= vbY - 0.2 && y <= vbY + vbH + 0.2, '面片不得超出 viewBox');
      }
      assert.equal(node.children[0].tag, 'title');
    }
  });

  it('选中部件用蓝色描边，未选中的不带蓝边；转动视角后面片几何改变', () => {
    const root = fakeNode('svg');
    peek.render(root, lampParts(), deps({ isSelected: id => id === 'shade' }));
    const polys = root.children.filter(n => n.tag === 'polygon');
    const blue = polys.filter(n => /^#(5b7cff|3b5be0)$/.test(n.attrs.stroke));
    assert.ok(blue.length > 0);
    assert.ok(blue.every(n => n.dataset.partId === 'shade'));
    assert.ok(polys.filter(n => n.dataset.partId !== 'shade').every(n => !/^#/.test(n.attrs.stroke)));

    const before = polys.map(n => n.attrs.points).join('|');
    const turned = fakeNode('svg');
    peek.render(turned, lampParts(), { model: shapeModel, orbit: { az: 1.3, el: -0.2 }, svg: fakeNode });
    assert.notEqual(turned.children.filter(n => n.tag === 'polygon').map(n => n.attrs.points).join('|'), before);
  });

  it('底色分层：选中 > 锁定 > 底座/内嵌命名 > 轮换油泥色；shadeClay 钳制在 24~252', () => {
    assert.equal(peek.baseToneOf({ name: '灯罩', locked: true }, 0, true), '#dbe4ff');
    assert.equal(peek.baseToneOf({ name: '底座', locked: true }, 0, false), '#c7c3ba');
    assert.equal(peek.baseToneOf({ name: '底座' }, 0, false), '#b9bec7');
    assert.equal(peek.baseToneOf({ name: '内嵌屏' }, 0, false), '#d4dbe6');
    assert.equal(peek.baseToneOf({ name: '部件 9' }, 9, false), peek.PEEK_CLAY_TONES[1]);
    for (const [shade, spec] of [[0, 0], [1, 1], [0.5, 0.18]]) {
      const rgb = peek.shadeClay('#ece7dc', shade, spec, 1.02).match(/\d+/g).map(Number);
      assert.ok(rgb.every(v => v >= 24 && v <= 252));
    }
    assert.ok(peek.shadeClay('#ece7dc', 0.9) !== peek.shadeClay('#ece7dc', 0.3), '明暗面必须有色差');
  });

  it('shape-studio.html 在 shape-studio.js 之前加载 shape-peek.js，页面脚本不再内联渲染实现', () => {
    const html = fs.readFileSync(path.join(__dirname, 'dist', 'shape-studio.html'), 'utf8');
    const js = fs.readFileSync(path.join(__dirname, 'dist', 'shape-studio.js'), 'utf8');
    const idxPeek = html.indexOf('shape-peek.js');
    assert.ok(idxPeek > html.indexOf('shape-model.js') && html.indexOf('shape-studio.js') > idxPeek);
    assert.ok(js.includes('window.WuyingShapePeek.render('));
    assert.ok(!js.includes('function shadeClay') && !js.includes('peekStudioBg'));
  });

  it('传入 refUrl 与 refSize 时将产品细节图按仿射矩阵投影贴附到三维正面盖面', () => {
    const root = fakeNode('svg');
    peek.render(root, lampParts(), deps({ refUrl: 'blob:test-ref', refSize: { width: 1000, height: 800 } }));
    const groups = root.children.filter(n => n.tag === 'g');
    assert.ok(groups.length >= 1, '正面可见时应生成裁切贴图组');
    const img = groups[0].children[0];
    assert.equal(img.tag, 'image');
    assert.equal(img.attrs.href, 'blob:test-ref');
    assert.match(img.attrs.transform, /^matrix\(/);
  });

  it('偏心内嵌部件在左右斜视角旋转下均稳定浮于父表面之上，平滑曲面隐藏竖向分片线并生成光泽/倒角高光', () => {
    const body = shapeModel.createPart('body', 'rectangle', '主体', { x: 500, y: 400, width: 500, height: 240, angle: 0 }, size);
    const rightKnob = shapeModel.createPart('rknob', 'ellipse', '右侧内嵌旋钮', { x: 670, y: 400, width: 64, height: 64, angle: 0 }, size);
    const leftScreen = shapeModel.createPart('lscr', 'ellipse', '左侧内嵌屏', { x: 330, y: 400, width: 80, height: 80, angle: 0 }, size);
    const assembled = shapeModel.harmonizeStructure([body, rightKnob, leftScreen], [
      { role: 'body', proportionClass: 'body', depthLayer: 0, parentIndex: -1 },
      { role: 'inset', proportionClass: 'inset', depthLayer: 1, parentIndex: 0 },
      { role: 'inset', proportionClass: 'inset', depthLayer: 1, parentIndex: 0 }
    ], size);
    for (const [az, el] of [[0.5, 0.42], [-0.5, 0.42], [0.85, 0.35], [-0.85, 0.35]]) {
      const geo = peek.layout(assembled, shapeModel, { az, el });
      const iBody = geo.faces.findIndex(f => f.part.id === 'body' && f.face.id === 'front');
      const iRight = geo.faces.findIndex(f => f.part.id === 'rknob' && f.face.id === 'front');
      const iLeft = geo.faces.findIndex(f => f.part.id === 'lscr' && f.face.id === 'front');
      assert.ok(iBody >= 0 && iRight > iBody && iLeft > iBody,
        `az=${az} el=${el} 偏心内嵌件必须全部绘制在父盖面之后: body=${iBody}, r=${iRight}, l=${iLeft}`);
    }
    const root = fakeNode('svg');
    peek.render(root, assembled, deps());
    const smoothWalls = root.children.filter(n => n.tag === 'polygon' && n.dataset.partId === 'rknob' && n.attrs.stroke === n.attrs.fill);
    assert.ok(smoothWalls.length > 0, '圆形侧壁应使用同色描边平滑衔接，不产生竖向条纹');
    const paths = root.children.filter(n => n.tag === 'path');
    assert.ok(paths.some(p => p.attrs.fill === 'url(#peekCapSheen)'), '盖面应叠加柔光箱渐变光泽');
    assert.ok(paths.some(p => p.attrs.stroke && p.attrs.stroke.includes('255,255,255')), '盖面应生成受光侧倒角高光');
  });
});
