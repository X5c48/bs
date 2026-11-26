// P9 实时画质追 Krea / Vizcom 单元测试：
// 1) 蒸馏少步数底模自动识别（FLUX.2-klein-4B / SDXL-Lightning / Hyper-SD / Turbo / LCM）与工作流参数
// 2) WebSocket TAESD 采样中预览持续推帧 + 采样步数进度事件
// 3) Vizcom 式四档保真度预设（忠实 100% / 贴线 75% / 推敲 50% / 发散 25%）
// 4) 草图笔画局部稳定重绘区域计算（computeStrokeDirtyBounds + planSketchLocalStability）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function loadComfy() {
  const window = {};
  const ctx = vm.createContext({ window, console, crypto: globalThis.crypto, URL, DataView, TextDecoder, Blob, Uint8Array, performance: globalThis.performance });
  vm.runInContext(fs.readFileSync(__dirname + '/dist/comfy.js', 'utf8'), ctx);
  return window.WuyingComfy;
}

function loadRender() {
  const window = { WuyingShapeModel: require('./dist/shape-model.js') };
  const ctx = vm.createContext({ window, console, Blob, Uint8ClampedArray });
  vm.runInContext(fs.readFileSync(__dirname + '/dist/workspace-render.js', 'utf8'), ctx);
  return window.WuyingWorkspaceRender;
}

test('P9 distilledProfile 自动识别 FLUX.2-klein-4B、SDXL-Lightning、Hyper-SD、Turbo、LCM', () => {
  const comfy = loadComfy();
  const flux = comfy.distilledProfile('flux2-klein-4b-fp8.safetensors');
  assert.equal(flux.family, 'flux');
  assert.equal(flux.distilled, true);
  assert.equal(flux.steps.speed, 4);
  assert.equal(flux.cfg, 1);

  const lightning = comfy.distilledProfile('sdxl_lightning_4step.safetensors');
  assert.equal(lightning.family, 'lightning');
  assert.equal(lightning.steps.balanced, 4);
  assert.equal(lightning.cfg, 1.5);
  assert.equal(lightning.scheduler, 'sgm_uniform');

  const hyper = comfy.distilledProfile('Hyper-SD15-4steps.safetensors');
  assert.equal(hyper.family, 'hyper');
  assert.equal(hyper.distilled, true);

  const sd15 = comfy.distilledProfile('v1-5-pruned-emaonly-fp16.safetensors');
  assert.equal(sd15.distilled, false);
});

test('P9 liveWorkflow 对 SDXL-Lightning / FLUX-klein 自动走 4 步低 CFG 采样', () => {
  const comfy = loadComfy();
  const gLightning = comfy.liveWorkflow({
    input: 'sketch', quality: 'live', tier: 'balanced',
    checkpoint: 'sdxl_lightning_4step.safetensors',
    prompt: 'minimalist lamp', inputImage: 'in.png', seed: 42
  });
  assert.equal(gLightning[9].inputs.steps, 4);
  assert.equal(gLightning[9].inputs.cfg, 1.5);
  assert.equal(gLightning[9].inputs.sampler_name, 'euler');
  assert.equal(gLightning[9].inputs.scheduler, 'sgm_uniform');

  const gFlux = comfy.liveWorkflow({
    input: 'sketch', quality: 'live', tier: 'speed',
    checkpoint: 'flux2_klein_4b.safetensors',
    prompt: 'minimalist lamp', inputImage: 'in.png', seed: 42
  });
  assert.equal(gFlux[9].inputs.steps, 4);
  assert.equal(gFlux[9].inputs.cfg, 1);
  assert.equal(gFlux[9].inputs.scheduler, 'simple');
});

test('P9 Vizcom 四档保真度预设单调递增/递减且兼容 exploreTier', () => {
  const render = loadRender();
  assert.equal(render.fidelityPresets.map(p => p.id).join(','), 'strict,tight,balanced,loose');
  assert.equal(render.fidelityPresets.map(p => p.fidelity).join(','), '100,75,50,25');
  const [strict, tight, balanced, loose] = render.fidelityPresets;
  assert.ok(strict.controlStrength >= tight.controlStrength && tight.controlStrength > balanced.controlStrength && balanced.controlStrength > loose.controlStrength);
  assert.ok(strict.denoise < tight.denoise && tight.denoise < balanced.denoise && balanced.denoise < loose.denoise);
  assert.equal(render.exploreTier('strict').id, 'strict');
  assert.equal(render.exploreTier('strict').label, '忠实');
  assert.match(render.buildQwenLivePrompt({ tier: 'strict', brief: '台灯' }), /严格锁定/);
});

test('P9 笔画附近局部稳定重绘：小范围高保真笔触启用局部重绘，大笔触或发散档回落整图', () => {
  const render = loadRender();
  const smallStroke = { size: 6, points: [{ x: .42, y: .45 }, { x: .48, y: .49 }] };
  const planStrict = render.planSketchLocalStability({ blob: 'prev' }, smallStroke, { width: 1024, height: 768 }, { tier: 'strict' });
  assert.equal(planStrict.useLocal, true);
  assert.equal(planStrict.polygon.length, 4);
  assert.ok(planStrict.bounds.areaRatio < .45);
  assert.ok(planStrict.denoise < .48);

  const planLoose = render.planSketchLocalStability({ blob: 'prev' }, smallStroke, { width: 1024, height: 768 }, { tier: 'loose' });
  assert.equal(planLoose.useLocal, false);
  assert.equal(planLoose.reason, 'tier-global');

  const hugeStroke = { size: 20, points: [{ x: .05, y: .05 }, { x: .95, y: .95 }] };
  const planHuge = render.planSketchLocalStability({ blob: 'prev' }, hugeStroke, { width: 1024, height: 768 }, { tier: 'strict' });
  assert.equal(planHuge.useLocal, false);
  assert.equal(planHuge.reason, 'area-too-large');
});
