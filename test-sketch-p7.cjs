// P7 草图阶段实时辅助 → 造型探索
// 覆盖三件事：档位数值单调、风格底词/负向词守住「白底无场景」、Qwen 通道不再套摄影脚手架。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function renderHarness() {
  const live = [], qwen = [], canvases = [];
  const png = () => new Blob(['png'], { type: 'image/png' });
  const context2d = () => ({
    fillStyle: '', strokeStyle: '', lineWidth: 1, lineJoin: '', lineCap: '', globalAlpha: 1,
    fillRect() {}, drawImage() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, fill() {}, stroke() {},
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData() {}
  });
  const document = {
    createElement: tag => {
      if (tag !== 'canvas') throw new Error('unexpected ' + tag);
      const canvas = { width: 0, height: 0, getContext: () => context2d(), toBlob: cb => cb(png()) };
      canvases.push(canvas);
      return canvas;
    }
  };
  const window = {
    WuyingShapeModel: require('./dist/shape-model.js'),
    WuyingComfy: {
      renderLive: async options => { live.push(options); return { blob: png() }; },
      renderQwen: async options => { qwen.push(options); return { blob: png() }; }
    },
    WuyingWorkspaceRender: null
  };
  const context = vm.createContext({
    window, document, Blob, Uint8ClampedArray,
    createImageBitmap: async () => ({ width: 640, height: 480, close() {} }),
    fetch: async () => ({ json: async () => ({ ControlNetLoader: { input: { required: { control_net_name: [['control_v11p_sd15_scribble_fp16']] } } } }) })
  });
  vm.runInContext(fs.readFileSync(__dirname + '/dist/workspace-render.js', 'utf8'), context);
  return { render: window.WuyingWorkspaceRender, live, qwen, png, canvases };
}

const base = () => ({
  endpoint: 'http://127.0.0.1:8188',
  checkpoint: 'v1-5-pruned-emaonly-fp16.safetensors',
  controlnet: 'control_v11p_sd15_scribble_fp16',
  prompt: 'a desk lamp'
});

test('探索幅度三档：控制强度递减、重画力度递增、控制截断点递减', () => {
  const { render } = renderHarness();
  assert.equal(render.exploreTiers.map(tier => tier.id).join(','), 'tight,balanced,loose');
  const [tight, balanced, loose] = render.exploreTiers;
  assert.ok(tight.controlStrength > balanced.controlStrength && balanced.controlStrength > loose.controlStrength);
  assert.ok(tight.denoise < balanced.denoise && balanced.denoise < loose.denoise);
  assert.ok(tight.endPercent > balanced.endPercent && balanced.endPercent > loose.endPercent);
  // 贴线档靠 ControlNet 锁线（强度接近 1、全程不松手），而不是靠压低重画力度：
  // 压低 denoise 只会原样保留用户的浅灰底图，模型没机会铺明暗。
  assert.ok(tight.controlStrength >= .9, '贴线档条件强度必须接近满值');
  assert.equal(tight.endPercent, 1, '贴线档 ControlNet 必须全程有效');
  assert.ok(tight.denoise >= .6, '贴线档也要给模型留出铺明暗的余地');
  assert.equal(render.exploreTier('nope').id, 'balanced');
  assert.equal(render.exploreTier(undefined).id, 'balanced');
});

test('风格底词固定在白底灰模/马克笔，负向词把照片级与场景全部推走', () => {
  const { render } = renderHarness();
  const style = render.sketchStyleDirective();
  assert.match(style, /marker/i);
  assert.match(style, /grey|gray/i);
  assert.match(style, /plain white (paper|background)/i);
  assert.match(style, /one single product/i, '必须写死单件，否则模型会在空白处补出别的产品');
  assert.match(style, /no other objects/i);
  assert.match(style, /no scene/i);
  assert.match(style, /no (scene|background|environment)/i);
  assert.match(style, /no color/i, '材质必须中性，不能提前评价 CMF');
  const negative = render.sketchNegative;
  for (const word of ['photo', 'photorealistic', '3d render', 'scene', 'environment', 'room', 'grass', 'props', 'colored materials']) {
    assert.match(negative, new RegExp(word, 'i'), '负向词缺少 ' + word);
  }
  assert.doesNotMatch(negative, /illustration/, '草图阶段本身就是插画风，不能把它写进负向词');
});

test('造型倾向：三组对偶可组合，非法值被忽略，再点一次即取消', () => {
  const { render } = renderHarness();
  // 跨 vm realm 的数组不能直接 deepEqual（原型不同），逐项比。
  assert.equal(render.exploreTendencies.map(group => group.id).join(','), 'density,form,weight');
  assert.equal(render.sketchTendencyDirective({}), '');
  assert.equal(render.sketchTendencyDirective(null), '');
  const filtered = render.tendencySelection({ density: 'bogus', form: 'organic' });
  assert.equal(filtered.density, undefined);
  assert.equal(filtered.form, 'organic');
  const text = render.sketchTendencyDirective({ density: 'simple', form: 'geometric', weight: 'light' });
  assert.match(text, /simplified form/);
  assert.match(text, /straight edges/);
  assert.match(text, /slim sections/);
  // 只写进选择的那一边，另一边不能出现
  assert.doesNotMatch(text, /layered form/);
  assert.doesNotMatch(text, /organic form/);
  assert.match(render.sketchStyleDirective({ form: 'organic' }), /Form tendency: organic form/);
  assert.doesNotMatch(render.sketchStyleDirective({ form: '' }), /Form tendency/);
});

test('explorePlan 一次给出档位全部参数，界面与出图共用同一份数值', () => {
  const { render } = renderHarness();
  const plan = render.explorePlan({ tier: 'loose', tendency: { weight: 'heavy' } });
  assert.equal(plan.id, 'loose');
  assert.equal(plan.label, '发散');
  assert.equal(plan.negative, render.sketchNegative);
  assert.match(plan.style, /marker/i);
  assert.match(plan.style, /weighty/);
  assert.equal(plan.controlStrength, render.exploreTiers[2].controlStrength);
});

test('SD 实时：带 explore 时走档位参数，负向词换成草图版', async () => {
  const { render, live, png } = renderHarness();
  await render.generate({
    ...base(), kind: 'render', source: png(), live: true, liveTier: 'balanced',
    size: { width: 640, height: 480 },
    explore: { tier: 'tight', tendency: { form: 'geometric' } }
  });
  assert.equal(live.length, 1);
  const call = live[0];
  assert.equal(call.input, 'sketch');
  assert.equal(call.controlStrength, .95, 'ConditionNet 强度走档位，不再和滑块耦合');
  assert.equal(call.denoiseOverride, .62, '贴线档保留足够重画力度铺明暗');
  assert.equal(call.endPercent, 1);
  assert.match(call.prompt, /a desk lamp/);
  assert.ok(call.prompt.startsWith('Grey marker'), '风格底词必须打头，否则会被 77 token 截断挤掉');
  assert.match(call.prompt, /marker/i);
  assert.match(call.prompt, /geometric form/);
  assert.match(call.negative, /photorealistic/);
  assert.match(call.negative, /no environment|environment/);
  assert.doesNotMatch(call.negative, /bad anatomy/, '草图版负向词不应沿用产品摄影那一套');
});

test('SD 实时：不带 explore 时行为完全不变（回归保护）', async () => {
  const { render, live, png } = renderHarness();
  await render.generate({ ...base(), kind: 'render', source: png(), live: true, strength: .6, size: { width: 640, height: 480 } });
  const call = live[0];
  assert.equal(call.controlStrength, undefined);
  assert.equal(call.denoiseOverride, undefined);
  assert.doesNotMatch(call.prompt, /marker/i);
  assert.match(call.negative, /bad anatomy/);
});

test('Qwen 通道：造型探索不再追加产品摄影脚手架，负向词同步换成草图版', async () => {
  const { render, qwen, png } = renderHarness();
  await render.generate({
    ...base(), kind: 'render', source: png(), live: true,
    checkpoint: 'qwen_image_2.1_turbo_int8_convrot.safetensors',
    size: { width: 640, height: 480 },
    explore: { tier: 'balanced' }
  });
  assert.equal(qwen.length, 1);
  const call = qwen[0];
  assert.doesNotMatch(call.prompt, /Photorealistic product design render/, '草图阶段必须是灰模，不能是产品摄影');
  assert.match(call.prompt, /marker/i);
  assert.match(call.negative, /photorealistic/);
  assert.doesNotMatch(call.negative, /distorted silhouette/, '草图阶段不该带成品级的还原约束');
});

test('liveWorkflow：档位重画力度覆盖公式下限，且以草图本身作 latent 起点', () => {
  const { liveWorkflow } = require('./dist/comfy.js');
  const job = {
    checkpoint: 'v1-5-pruned-emaonly-fp16.safetensors',
    input: 'sketch', quality: 'live', inputImage: 'lines.png', prompt: 'lamp',
    controlnet: 'control_v11p_sd15_scribble_fp16'
  };
  const plain = liveWorkflow({ ...job, strength: .6 });
  // 原行为：空 latent 全重画，靠条件图控形
  assert.equal(plain[8].class_type, 'EmptyLatentImage');
  const explore = liveWorkflow({ ...job, strength: .95, controlStrength: .95, denoiseOverride: .62, endPercent: 1 });
  assert.equal(explore[7].inputs.strength, .95);
  assert.equal(explore[7].inputs.end_percent, 1);
  assert.equal(explore[8].class_type, 'VAEEncode', '贴线档必须以草图作 latent 起点');
  const [scaleId] = explore[8].inputs.pixels;
  const [loadId] = explore[scaleId].inputs.image;
  assert.equal(explore[loadId].inputs.image, 'lines.png', '没有配色参考时用草图本身');
  assert.equal(explore[9].inputs.denoise, .62);
  // 档位显式给的力度优先于公式（.85 - .95*.14 ≈ .717）
  assert.notEqual(explore[9].inputs.denoise, plain[9].inputs.denoise);
});

test('liveWorkflow：有配色参考时贴线档仍以配色图作 latent 起点', () => {
  const { liveWorkflow } = require('./dist/comfy.js');
  const graph = liveWorkflow({
    checkpoint: 'v1-5-pruned-emaonly-fp16.safetensors',
    input: 'sketch', quality: 'live', inputImage: 'lines.png', colorGuide: 'colors.png',
    prompt: 'lamp', controlnet: 'control_v11p_sd15_scribble_fp16',
    strength: .95, controlStrength: .95, denoiseOverride: .62
  });
  const [scaleId] = graph[8].inputs.pixels;
  const [loadId] = graph[scaleId].inputs.image;
  assert.equal(graph[loadId].inputs.image, 'colors.png');
  assert.equal(graph[9].inputs.denoise, .62);
});

test('草图均衡实时直接在采样尺寸对齐输入，其余实时任务沿用原尺寸', async () => {
  const { render, live, png, canvases } = renderHarness();
  const request={...base(),kind:'render',source:png(),live:true,liveTier:'balanced'};
  await render.generate({...request,explore:{tier:'balanced'}});
  assert.deepEqual([canvases[0].width,canvases[0].height],[800,640]);
  assert.equal(live[0].sketchPreview,true);
  assert.equal(live[0].controlStrength,.88);
  canvases.length=0;
  await render.generate(request);
  assert.deepEqual([canvases[0].width,canvases[0].height],[1280,1024]);
  assert.equal(live[1].sketchPreview,false);
});

test('草图实时造型请求使用纯线稿语义与轮廓倾向', async () => {
  const {render,live,png}=renderHarness();
  await render.generate({...base(),kind:'render',source:png(),live:true,explore:{tier:'balanced',lineOnly:true,tendency:{form:'geometric'}}});
  assert.match(live[0].prompt,/black and white industrial design line drawing/i);
  assert.match(live[0].prompt,/geometric form/i);
  assert.match(live[0].negative,/surface finish/i);
  assert.doesNotMatch(live[0].prompt,/marker planes/i);
});

test('Qwen Krea 式实时渲染：统一档位表、中文导演指令与参考图软化预处理', async () => {
  const { render, qwen, png } = renderHarness();
  assert.deepEqual({ ...render.qwenLiveConfig('speed') }, { resolution: 768, steps: 8 });
  assert.deepEqual({ ...render.qwenLiveConfig('balanced') }, { resolution: 896, steps: 10 });
  assert.deepEqual({ ...render.qwenLiveConfig('quality') }, { resolution: 1024, steps: 12 });
  assert.deepEqual({ ...render.qwenLiveConfig('quality', true) }, { resolution: 640, steps: 8 });
  const studioPrompt = render.buildQwenLivePrompt({
    tier: 'balanced', style: 'studio', tendency: { form: 'organic' }, brief: '出行 · 拖拉机', theme: '哑光军绿'
  });
  assert.match(studioPrompt, /图1/);
  assert.match(studioPrompt, /出行 · 拖拉机/);
  assert.match(studioPrompt, /有机曲面/);
  assert.match(studioPrompt, /哑光军绿/);
  assert.match(studioPrompt, /KeyShot/);
  const clayPrompt = render.buildQwenLivePrompt({ tier: 'loose', style: 'clay', brief: '灯具 · 台灯' });
  assert.match(clayPrompt, /油泥白模/);
  assert.match(clayPrompt, /造型发散/);
  await render.generate({
    ...base(), kind: 'render', source: png(), live: true, liveTier: 'balanced',
    checkpoint: 'qwen_image_2.1_turbo_int8_convrot.safetensors',
    qwenPrompt: studioPrompt,
    explore: { tier: 'balanced', style: 'studio' }
  });
  assert.equal(qwen.length, 1);
  assert.equal(qwen[0].resolution, 896);
  assert.equal(qwen[0].steps, 10);
  assert.equal(qwen[0].prompt, studioPrompt);
});

test('手绘渲染画质保护：正向指令不含负面干扰词、denoise 处于稳定区间、忠实/彩色/橡皮手绘不被几何改写覆盖', async () => {
  const { render } = renderHarness();
  for (const tier of render.exploreTiers) {
    assert.doesNotMatch(tier.directive || '', /\b(wobbly|crooked|naive|crude)\b/i, tier.id + ' 正向提示不应包含负面干扰词');
  }
  const balanced = render.exploreTier('balanced');
  const loose = render.exploreTier('loose');
  assert.ok(balanced.denoise <= .75, '推敲档 denoise 不应过高冲散草图结构：' + balanced.denoise);
  assert.ok(loose.denoise <= .85, '发散档 denoise 应保留可控结构：' + loose.denoise);

  // 注入模拟规范化引擎，确认 strict 档 / 含橡皮擦 / 含彩色笔触时自动跳过几何改写
  const origEngine = globalThis.WuyingSketchRationalize;
  let called = 0;
  const fakeEngine = {
    rationalizeLayers: () => { called += 1; return { hasInk: true }; },
    renderRationalizedCanvas: () => ({})
  };
  const stroke = { points: [{ x: .2, y: .2 }, { x: .8, y: .8 }], size: 4, color: '#22242b' };
  const baseAsset = { width: 1024, height: 768, layers: [{ kind: 'ink', visible: true, opacity: 1, strokes: [stroke] }] };
  // 通过 renderHarness 的 window 上下文测试 rationalizeSource
  const { render: r2 } = (() => {
    const context = {
      window: {}, URL, Blob, Uint8Array, Promise,
      WuyingSketchRationalize: fakeEngine,
      createImageBitmap: async () => ({ width: 640, height: 480, close() {} }),
      document: { createElement: () => ({ width: 0, height: 0, getContext: () => ({ fillStyle: '', fillRect() {}, drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(4) }), putImageData() {} }), toBlob: cb => cb(new Blob([new Uint8Array([137,80,78,71])], { type: 'image/png' })) }) }
    };
    context.window = context;
    context.window.WuyingComfy = { renderLive: async () => ({ blob: new Blob() }), renderQwen: async () => ({ blob: new Blob() }), renderRegion: async () => ({ blob: new Blob() }) };
    vm.runInNewContext(fs.readFileSync(require('node:path').join(__dirname, 'dist', 'workspace-render.js'), 'utf8'), context);
    return { render: context.window.WuyingWorkspaceRender };
  })();
  assert.equal(await r2.rationalizeSource(baseAsset, { tier: 'strict' }), null, '忠实档不应改写用户原始手绘');
  assert.equal(await r2.rationalizeSource({
    ...baseAsset,
    layers: [{ kind: 'ink', visible: true, opacity: 1, strokes: [stroke, { ...stroke, erase: true }] }]
  }, { tier: 'balanced' }), null, '含橡皮擦笔触时不应跳过擦除结果');
  assert.equal(await r2.rationalizeSource({
    ...baseAsset,
    layers: [{ kind: 'ink', visible: true, opacity: 1, strokes: [{ ...stroke, color: '#d9534f' }] }]
  }, { tier: 'balanced' }), null, '含彩色铺色笔触时不应被改写成纯黑线');
  assert.equal(called, 0);
  if (origEngine !== undefined) globalThis.WuyingSketchRationalize = origEngine;
});
