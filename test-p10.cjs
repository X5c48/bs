'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function makeRenderHarness({ cloudOk = false, qwenAvailable = true } = {}) {
  const calls = [];
  const statuses = [];
  const png = tag => new Blob([tag], { type: 'image/png' });
  class MockFileReader {
    readAsDataURL() { this.result = 'data:image/png;base64,AAAA'; this.onload?.(); }
  }
  const window = {
    WuyingShapeModel: require('./dist/shape-model.js'),
    WuyingPlatformApi: {
      request: async (path, body) => {
        calls.push({ kind: 'imageapi', path, body });
        if (!cloudOk) throw new Error('云端图片接口 502');
        return png('cloud-ok');
      }
    },
    WuyingComfy: {
      testConnection: async endpoint => {
        calls.push({ kind: 'testConnection', endpoint });
        return { checkpoints: [], controlnets: [], qwen: qwenAvailable ? ['qwen_image_2.1_turbo_int8_convrot.safetensors'] : [] };
      },
      renderQwen: async opts => {
        calls.push({ kind: 'qwen', ...opts });
        return { blob: png('qwen-fallback-ok') };
      },
      renderLive: async opts => {
        calls.push({ kind: 'live', ...opts });
        return { blob: png('sd-ok') };
      }
    },
    WuyingSceneBoard: {
      normalizeScene: input => ({
        backdrop: '#f0eeea', blocks: [], props: [], strokes: [], product: null,
        prompt: '', lighting: 'studio', material: '', scene: 'studio', strength: .68, seed: 0,
        ...(input || {})
      }),
      compose: async (scene, size) => ({ image: png('composed-scene'), width: size.width, height: size.height }),
      scenePrompt: (scene, extra) => 'SCENE[' + (scene.prompt || '') + '|' + (extra || '') + ']',
      sceneQwenPrompt: (scene, extra) => 'QWEN-SCENE[' + (scene.prompt || '') + '|' + (extra || '') + ']',
      sceneNegative: 'NEG'
    }
  };
  const context = vm.createContext({
    window,
    fetch: async (url) => {
      calls.push({ kind: 'fetch', url });
      if (!cloudOk) return { ok: false, json: async () => ({ error: '云端超时' }) };
      return { ok: true, blob: async () => png('cloud-ok') };
    },
    FileReader: MockFileReader,
    createImageBitmap: async () => ({ width: 512, height: 512, close() {} }),
    document: { createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {}, fillRect() {} }), toBlob: cb => cb(png('resized')) }) },
    Blob, Uint8ClampedArray, Uint32Array,
    crypto: { getRandomValues: arr => { arr[0] = 42; return arr; } },
    Math, Number, Object, Array, String, JSON, Promise, Error, console
  });
  vm.runInContext(fs.readFileSync(__dirname + '/dist/workspace-render.js', 'utf8'), context);
  return { render: window.WuyingWorkspaceRender, calls, statuses, png };
}

test('P10: 产品渲染交付图优先走云端 API，成功时不触发本机 Qwen 回落', async () => {
  const { render, calls, png } = makeRenderHarness({ cloudOk: true });
  const out = await render.generate({
    kind: 'render',
    provider: 'imageapi',
    apiProfile: { id: 'apilio-1', revision: 1 },
    source: png('clay'),
    prompt: 'matte ceramic lamp',
    fallbackEndpoint: 'http://127.0.0.1:8188',
    fallbackCheckpoint: 'qwen_image_2.1_turbo_int8_convrot.safetensors',
    size: { width: 512, height: 512 }
  });
  assert.equal(calls.some(c => c.kind === 'imageapi'), true);
  assert.equal(calls.some(c => c.kind === 'qwen'), false);
  assert.ok(out instanceof Blob);
});

test('P10: 云端图片 API 失败时自动回落本机 Qwen 通道（16 步高清晰度）', async () => {
  const { render, calls, statuses, png } = makeRenderHarness({ cloudOk: false, qwenAvailable: true });
  const out = await render.generate({
    kind: 'render',
    provider: 'imageapi',
    apiProfile: { id: 'apilio-1', revision: 1 },
    source: png('clay'),
    prompt: 'matte ceramic lamp',
    fallbackEndpoint: 'http://127.0.0.1:8188',
    fallbackCheckpoint: 'qwen_image_2.1_turbo_int8_convrot.safetensors',
    size: { width: 512, height: 512 },
    onStatus: msg => statuses.push(msg)
  });
  assert.equal(calls.some(c => c.kind === 'imageapi'), true);
  const qwenCall = calls.find(c => c.kind === 'qwen');
  assert.ok(qwenCall, '云端失败后必须自动回落到本机 Qwen');
  assert.equal(qwenCall.steps, 16);
  assert.equal(await out.text(), 'qwen-fallback-ok');
  assert.ok(statuses.some(s => /自动回落本机 Qwen/.test(s)));
});

test('P10: 实物渲染高清交付图（!liveTier）优先走云端，失败时自动探测并回落本机 Qwen', async () => {
  const { render, calls } = makeRenderHarness({ cloudOk: false, qwenAvailable: true });
  const out = await render.renderKreaScene({
    scene: { prompt: '户外草地', lighting: 'daylight' },
    size: { width: 512, height: 512 },
    resolve: async () => null,
    provider: 'imageapi',
    apiProfile: { id: 'apilio-1', revision: 1 },
    fallbackEndpoint: 'http://127.0.0.1:8188',
    checkpoint: 'v1-5.safetensors',
    seed: 7
  });
  assert.equal(calls.some(c => c.kind === 'imageapi'), true, '先尝试云端图片接口');
  assert.equal(calls.some(c => c.kind === 'testConnection'), true, '未直接配 Qwen 时自动探测本机 Qwen');
  const qwenCall = calls.find(c => c.kind === 'qwen');
  assert.ok(qwenCall, '探测到本机 Qwen 后自动回落出图');
  assert.match(qwenCall.prompt, /QWEN-SCENE\[户外草地/);
  assert.equal(await out.text(), 'qwen-fallback-ok');
});

test('P10: 用户主动取消 AbortError 不触发本机回落', async () => {
  const { render, calls, png } = makeRenderHarness({ cloudOk: false, qwenAvailable: true });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => render.deliverCloudWithQwenFallback({
      runCloud: async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; },
      sourceImage: png('s'),
      options: { fallbackCheckpoint: 'qwen_image_2.1_turbo_int8_convrot.safetensors' },
      signal: controller.signal
    }),
    { name: 'AbortError' }
  );
  assert.equal(calls.some(c => c.kind === 'qwen'), false);
});

test('指环成图在本机和接口失败回落时沿用机位输入，普通产品不改变采样',async()=>{
  const {render,calls,png}=makeRenderHarness();
  const source=png('camera'),size={width:1024,height:757};
  const opts={kind:'render',source,size,prompt:'satin',productCamera:{azimuth:328,elevation:18},grip:true,
    endpoint:'http://127.0.0.1:8188',checkpoint:'qwen_image_2.1_turbo_int8_convrot.safetensors',seed:1};
  await render.generate(opts);
  await render.generate({...opts,provider:'imageapi',apiProfile:{id:'test',revision:1},fallbackCheckpoint:opts.checkpoint});
  await render.generate({...opts,grip:false});
  assert.deepEqual(calls.filter(c=>c.kind==='qwen').map(c=>c.fittedSize),[size,size,undefined]);
  await render.generate({...opts,checkpoint:'v1-5-pruned-emaonly-fp16.safetensors'});
  const sd=calls.find(c=>c.kind==='live');
  assert.equal(sd.refinePreview,true);
  assert.equal(sd.denoiseOverride,.20);
  assert.equal(sd.latentWidth,sd.finalWidth);
  assert.equal(sd.latentHeight,sd.finalHeight);
});
