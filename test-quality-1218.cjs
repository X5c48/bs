// 2026-12-18 功能质量优化回归：#30 开放线识别出口、#32 近空白成图检测、#35 折叠区命中、#36 重做白模保留材质、
// #37 精修结果置顶与自动上画布、部件命名统一、导航 E2E 缺依赖跳过。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vec = require('./dist/vectorize.js');
const flow = require('./dist/workspace-workflow.js');
const read = name => fs.readFileSync(path.join(__dirname, 'dist', name), 'utf8');

const W = 1024, H = 768;
function sketch(draw) {
  const rgba = new Uint8ClampedArray(W * H * 4).fill(255);
  const stroke = (x0, y0, x1, y1, r = 2) => {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
    for (let i = 0; i <= steps; i++) {
      const cx = Math.round(x0 + (x1 - x0) * i / steps), cy = Math.round(y0 + (y1 - y0) * i / steps);
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        if (dx * dx + dy * dy > r * r) continue;
        const x = cx + dx, y = cy + dy;
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const p = (y * W + x) * 4; rgba[p] = rgba[p + 1] = rgba[p + 2] = 20;
      }
    }
  };
  draw(stroke);
  return rgba;
}
const opts = g => ({ minPixels: Math.round(W * H / 9000), minArea: W * H * 0.00065, maxParts: 16, granularity: g });

test('#30 单条开放线（直线/弧线/折线/U 形/缺口矩形）不再被当成 1 个主体部件，返回 open-stroke 原因', () => {
  const cases = {
    直线: s => s(200, 400, 800, 400),
    折线: s => { s(200, 300, 400, 500); s(400, 500, 600, 300); s(600, 300, 800, 500); },
    U形: s => { s(300, 200, 300, 600); s(300, 600, 700, 600); s(700, 600, 700, 200); },
    缺口矩形: s => { s(300, 200, 690, 200); s(700, 210, 700, 600); s(700, 600, 300, 600); s(300, 600, 300, 200); }
  };
  for (const [name, draw] of Object.entries(cases)) for (const g of ['standard', 'fine']) {
    const res = vec.detectFromImage(sketch(draw), W, H, opts(g));
    assert.equal(res.parts.length, 0, name + '/' + g + ' 应识别为 0 个部件');
    assert.equal(res.reason, 'open-stroke', name + '/' + g + ' 应附 open-stroke 原因');
  }
});

test('#30 闭合矩形与圆仍识别为 1 个部件，不受开放线出口影响', () => {
  const rect = vec.detectFromImage(sketch(s => { s(300, 200, 700, 200); s(700, 200, 700, 600); s(700, 600, 300, 600); s(300, 600, 300, 200); }), W, H, opts('standard'));
  assert.equal(rect.parts.length, 1);
  assert.equal(rect.reason, undefined);
  const circle = vec.detectFromImage(sketch(s => {
    let p = [712, 384];
    for (let t = 1; t <= 60; t++) { const a = t / 60 * 2 * Math.PI, q = [Math.round(512 + 200 * Math.cos(a)), Math.round(384 + 200 * Math.sin(a))]; s(p[0], p[1], q[0], q[1]); p = q; }
  }), W, H, opts('standard'));
  assert.equal(circle.parts.length, 1);
});

test('#30 精细微调页对 open-stroke 给出专门的失败提示（走 task 的错误态）', () => {
  const src = read('shape-studio.js');
  assert.match(src, /detected\.reason==='open-stroke'\) throw new Error\('只识别到一条没有闭合的线/);
});

test('#32 imageBlankness：透明/近白判空白，有造型像素判非空白', () => {
  const n = 64 * 64, blank = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) { blank[i * 4] = blank[i * 4 + 1] = blank[i * 4 + 2] = 250; blank[i * 4 + 3] = i % 2 ? 0 : 255; }
  assert.equal(flow.imageBlankness(blank).blank, true);
  const backdrop = new Uint8ClampedArray(n*4);
  for(let i=0;i<n;i++) backdrop.set([242,241,239,255],i*4);
  assert.equal(flow.imageBlankness(backdrop).blank,true);
  for(let i=0;i<n/8;i++) backdrop.set([212,216,221,255],i*4);
  assert.equal(flow.imageBlankness(backdrop).blank,false);
  const product = blank.slice();
  for (let i = 0; i < n * 0.2; i++) { product[i * 4] = 140; product[i * 4 + 1] = 100; product[i * 4 + 2] = 60; product[i * 4 + 3] = 255; }
  const r = flow.imageBlankness(product);
  assert.equal(r.blank, false);
  assert.ok(r.inkRatio > 0.15);
  assert.equal(flow.imageBlankness(new Uint8ClampedArray(0)).blank, true);
});

test('#32 精修近空白成图标记 nearBlank，画布状态与结果卡片给出提示', () => {
  const wf = read('workspace-workflow.js'), studio = read('image-studio.js');
  assert.match(wf, /if\(finalRender&&typeof OffscreenCanvas==='function'\)/);
  assert.match(wf, /nearBlank\?\{nearBlank:true\}:\{\}/);
  assert.match(studio, /finalOutput\?\.nearBlank\) status\(\$\('#flowStatus'\),'本次成图接近空白/);
  assert.match(studio, /output\.nearBlank \? '近空白'/);
});

test('#35 折叠区关闭时内部控件 display:none，不参与命中测试', () => {
  assert.match(read('shape-studio.css'), /\.shape-more:not\(\[open\]\) > :not\(summary\)\{display:none !important\}/);
});

test('#36 重做白模沿用材质草稿或上一版已确认材质，只让确认状态失效', () => {
  const src = read('image-studio.js');
  assert.match(src, /const materialDraft=\$\('#moldMaterial'\)\.value\.trim\(\);/);
  assert.ok(src.includes("const keptMaterial=$('#moldMaterial').dataset.mold===target.render?.mold?.assetId?materialDraft:(target.render?.mold?.material||'');"));
  assert.match(src, /\.\.\.\(keptMaterial\?\{material:keptMaterial\}:\{\}\)/);
  // 新白模对象里没有 confirmedAt，确认状态自然失效
  const block = src.slice(src.indexOf('const keptMaterial'), src.indexOf('final:null};', src.indexOf('const keptMaterial')));
  assert.doesNotMatch(block, /confirmedAt/);
});

test('#37 精修结果在列表置顶，完成后自动放到主画布', () => {
  const src = read('image-studio.js');
  assert.match(src, /\(b\.settings\?\.finalRender===true\) - \(a\.settings\?\.finalRender===true\)/);
  assert.match(src, /picked=finalOutput\?\{jobId:id,outputId:finalOutput\.id\}:null;/);
});

test('手动添加部件命名与自动识别统一为两位序号，删过部件后不重号', () => {
  const src = read('shape-studio.js');
  const body = src.slice(src.indexOf('function nextName(items){'), src.indexOf('function addShape('));
  const nextName = new Function('return ' + body.trim())();
  assert.equal(nextName([]), '部件 01');
  assert.equal(nextName([{ name: '部件 01（主体）' }, { name: '支杆 02' }, { name: '底座 03' }]), '部件 04');
  assert.equal(nextName([{ name: '部件 01' }, { name: '部件 05' }]), '部件 06');
  assert.equal(nextName([{ name: '灯罩' }]), '部件 02');
});

test('重识别状态文案注明保留的锁定部件与总数（R-05）', () => {
  assert.match(read('shape-studio.js'), /另保留 '\+keptLocked\+' 个'.*共 '\+totalAfter\+' 个'/);
});

test('云端启动失败不再被吞：非 404 失败停下并提示原因，404 仍允许直连 8190', () => {
  const src = read('admin.js');
  assert.doesNotMatch(src, /cloud\/start',\{method:'POST',credentials:'same-origin'\}\)\.catch\(\(\)=>\{\}\)/);
  assert.match(src, /if\(!res\.ok&&res\.status!==404\) startProblem=/);
  assert.match(src, /if\(startProblem\)\{[\s\S]*?return;\s*\}/);
});

test('Sculta 白模引擎 wasm 缺失时给出可读错误，不再直接抛 Wasm 编译异常', () => {
  const src = read('sculta-worker.js');
  assert.match(src, /if\(!res\.ok\) throw new Error\('Sculta 白模引擎文件缺失/);
});

test('导航 E2E 在缺 Playwright 时跳过而不是让门禁变红', () => {
  const src = fs.readFileSync(path.join(__dirname, 'test-navigation.cjs'), 'utf8');
  assert.match(src, /e\.code!=='MODULE_NOT_FOUND'\)throw e/);
  assert.match(src, /skip:'未找到 playwright/);
});
test('粗 U 形开放线不生成实体，闭合后恢复一个部件',()=>{
  for(const closed of [false,true]){
    const pixels=sketch(s=>{
      s(300,200,300,600,10);s(300,600,700,600,10);s(700,600,700,200,10);
      if(closed)s(300,200,700,200,10);
    });
    const result=vec.detectFromImage(pixels,W,H,opts('standard'));
    assert.equal(result.parts.length,Number(closed));
    if(!closed)assert.equal(result.reason,'open-stroke');
  }
});
test('本机首次连接优先使用已验证的 Qwen，保留用户已有选择及其他服务的顺序',()=>{
  const sd='v1-5.safetensors',qwen='qwen_image_2.1_turbo_int8_convrot.safetensors';
  const local='http://127.0.0.1:8188';
  assert.equal(flow.preferredCheckpoint([sd,qwen],'',local),qwen);
  assert.equal(flow.preferredCheckpoint([sd,qwen],sd,local),sd);
  assert.equal(flow.preferredCheckpoint([sd],'',local),sd);
  assert.equal(flow.preferredCheckpoint([sd,qwen],'','http://127.0.0.1:8190'),sd);
});

test('FLUX 读取编码器目录，缺少同规格编码器时在提交前提示',async()=>{
  const calls=[];
  const sandbox={window:{},URL,AbortController,AbortSignal,Response,Blob,Headers,crypto,setTimeout,clearTimeout,
    fetch:async url=>{calls.push(url);return Response.json(['qwen3vl_8b_int8_convrot.safetensors']);}};
  require('node:vm').runInNewContext(read('comfy.js'),sandbox);
  const endpoint='http://127.0.0.1:8188';
  await assert.rejects(sandbox.window.WuyingComfy.renderFlux2Klein({endpoint,checkpoint:'flux-2-klein-4b-fp8.safetensors',prompt:'desk lamp'}),/4B 文本编码器/);
  assert.deepEqual(calls,[endpoint+'/models/text_encoders']);
});

test('#12 手绘线稿稳健性：开放线与外部杂线不成件，排线/交叉排线不拆碎，断线与相接轮廓保持稳定', () => {
  const ev = require('./tools/eval-lineart-robustness.cjs');
  const mustPass = [
    'A1 单条直线', 'A2 粗直线 r6', 'A4 U 形细', 'A5 U 形粗 r7 抖动', 'A8 两条平行直线',
    'B1 矩形+地平线', 'B2 矩形+外部 U 形', 'B3 矩形+外部斜线',
    'C1 矩形+排线', 'C2 矩形+密排线深色', 'C3 矩形+半边排线阴影', 'C4 矩形四边各断 14px', 'C5 矩形断 24px 一处', 'C6 矩形重描双线', 'C7 圆+交叉排线',
    'D1 上下相接两盒', 'D2 左右相接带断口', 'D3 盒+顶部椭圆盖', 'D4 三段台灯(排线)', 'D5 水壶(机身+盖+壶嘴+把手)', 'D6 订书机(上盖+底座)排线',
    'E1 盒子+面板分割线(未闭合)', 'E2 盒子+多个小圆按键'
  ];
  for (const name of mustPass) {
    const sc = ev.SCENES.find(s => s.name === name);
    assert.ok(sc, '缺少测试场景: ' + name);
    const r = ev.run(sc);
    assert.equal(r.ok, true, `${name} 应通过，实际 期望=${r.expect} 得=${r.got} 命中=${r.hit} 多余=${r.extra} IoU=${r.ious.join(',')}`);
  }
  // 跨粒度稳定性：关键排线/相接/C形把手场景在粗/标准/精细三档结果一致
  for (const name of ['C2 矩形+密排线深色', 'C7 圆+交叉排线', 'D4 三段台灯(排线)', 'D5 水壶(机身+盖+壶嘴+把手)', 'D6 订书机(上盖+底座)排线']) {
    const sc = ev.SCENES.find(s => s.name === name);
    for (const granularity of ['coarse', 'fine']) {
      const r = ev.run({ ...sc, opts: { granularity } });
      assert.equal(r.ok, true, `${name}/${granularity} 应保持稳定，实际 期望=${r.expect} 得=${r.got} IoU=${r.ious.join(',')}`);
    }
  }
});
