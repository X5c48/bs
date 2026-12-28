'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ortho = require('./dist/ortho-sheet.js');

const readDist = name => fs.readFileSync(path.join(__dirname, 'dist', name), 'utf8');

function rectOutline(x, y, w, h) {
  return {
    closed: true,
    nodes: [
      { point: { x, y }, in: { x, y }, out: { x, y } },
      { point: { x: x + w, y }, in: { x: x + w, y }, out: { x: x + w, y } },
      { point: { x: x + w, y: y + h }, in: { x: x + w, y: y + h }, out: { x: x + w, y: y + h } },
      { point: { x, y: y + h }, in: { x, y: y + h }, out: { x, y: y + h } }
    ]
  };
}

test('07 三视图：标示深度推测面、部件联动选中属性，以及轴心/开口/底座结构投影', () => {
  const snapshot = {
    revision: 'stapler-r1',
    parts: [
      { id: 'cover', name: '海蓝上压盖', locked: true, color: '#0077be', outline: rectOutline(180, 120, 440, 88), box: { x: 180, y: 120, width: 440, height: 88 }, z: 0, depth: 110 },
      { id: 'hinge', name: '后转轴', locked: false, outline: rectOutline(580, 210, 42, 42), box: { x: 580, y: 210, width: 42, height: 42 }, z: 0, depth: 96 },
      { id: 'base', name: '浅灰底座', locked: false, color: '#d4d5d6', outline: rectOutline(170, 268, 460, 52), box: { x: 170, y: 268, width: 460, height: 52 }, z: 0, depth: 120 }
    ]
  };
  const features = ortho.extractViewFeatures(snapshot.parts);
  assert.equal(features.axes.length, 1, '应识别出后转轴轴心投影');
  assert.equal(features.axes[0].partId, 'hinge');
  assert.ok(features.bases.some(b => b.partId === 'base'), '应识别出底座投影');
  assert.ok(features.openings.length >= 1, '应识别出上压盖与底座之间的开口间隙投影');

  const svg = ortho.buildOrthoSvg(snapshot, { title: '订书机', sideView: 'left', selectedPartId: 'cover' });
  assert.match(svg, /左视图 LEFT · 深度推测面/);
  assert.match(svg, /俯视图 TOP · 深度推测面/);
  assert.match(svg, /推测面 · 按厚度投影/);
  assert.match(svg, /id="orthoInferredHatch"/);
  assert.match(svg, /data-part-id="cover"[^>]+data-view="front"[^>]+data-selected="true"/);
  assert.match(svg, /data-part-id="cover"[^>]+data-view="side"[^>]+data-inferred="true"[^>]+data-selected="true"/);
  assert.match(svg, /data-part-id="cover"[^>]+data-view="top"[^>]+data-inferred="true"[^>]+data-selected="true"/);
  assert.match(svg, /class="ortho-part-align"/, '选中部件应绘制跨视图联动对齐线');
  assert.match(svg, /class="ortho-axis-mark"/, '应包含轴心标记');
  assert.match(svg, /class="ortho-opening-mark"/, '应包含开口投影标记');
  assert.match(svg, /class="ortho-base-datum"/, '应包含底座基准投影线');
});

test('10 & 14 部件推敲页：按任务折叠分区、当前部件固定条、保存入口固定与自动滚动结果', () => {
  const html = readDist('shape-studio.html');
  const css = readDist('shape-studio.css');
  const js = readDist('shape-studio.js');

  assert.match(html, /id="partCurrentBar"/, '右栏顶部应有固定当前部件标识条');
  assert.match(html, /id="partParamsSection"/, '基础参数应为可折叠分区');
  assert.match(html, /id="partSaveBar"/, '底部应有固定保存栏');
  assert.match(html, /form="partForm" id="savePart"/, '保存按钮应固定在底部栏并绑定 partForm');
  assert.match(html, /id="jumpComparison"/, '工具栏应有方案对照快捷跳转按钮');
  assert.match(html, /id="backToCanvas"/, '方案对照区应有回到画布入口');
  assert.match(css, /\.shape-prop-head\{/);
  assert.match(css, /\.shape-prop-footer\{/);
  assert.match(css, /\.shape-stage-tools\{position:sticky;top:0/);
  assert.match(js, /function scrollToComparison\(/);
  assert.match(js, /scrollToComparison\(createdIds\)/);
  assert.match(js, /finishColor/);
  assert.match(js, /finishMaterial/);
  assert.match(js, /重分选区/);
});

test('11 工作台：按来源分组、新增方案自动聚焦与一步返回来源草图', () => {
  const html = readDist('workbench.html');
  const css = readDist('workbench.css');
  const js = readDist('workbench.js');

  assert.match(html, /id="wbGroupBar"/);
  assert.match(html, /id="workspaceGroups"/);
  assert.match(html, /id="wbBackToSource"/);
  assert.match(html, /id="wbTidyGroups"/);
  assert.match(html, /id="viewGroups"/);
  assert.match(css, /\.wb-group-bar\{/);
  assert.match(css, /\.wb-group\{/);
  assert.match(js, /function sourceGroups\(/);
  assert.match(js, /function focusNodes\(/);
  assert.match(js, /function focusGroup\(/);
  assert.match(js, /function jumpToSourceSketch\(/);
  assert.match(js, /function tidyBySource\(/);
});

test('12 投影同步与 13 改名提示：原子同步底图/三视图且改名后提示使用新名称', () => {
  const css = readDist('shape-studio.css');
  const js = readDist('shape-studio.js');

  assert.match(css, /\.shape-sheet\[data-triview="true"\] #shapeReference \{ display: none !important/);
  assert.match(js, /renderCanvasSeq/);
  assert.match(js, /sheet\.dataset\.triview=String\(!!layout\)/);
  assert.match(js, /updatedName=next\.find\(item=>item\.id===part\.id\)\?\.name\|\|part\.name/);
  assert.match(js, /\(\)=>'已更新 '\+updatedName\+' 的参数。'/);
  assert.doesNotMatch(js, /'已更新 '\+part\.name\+' 的参数。'/);
});
