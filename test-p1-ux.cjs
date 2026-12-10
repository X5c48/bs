'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { saveStageViewState, loadStageViewState } = require('./dist/media-cache.js');

test('P1 跨阶段视图状态持久化：合并写入、读取恢复与无 Storage 容错', () => {
  const bag = new Map();
  const fakeStorage = {
    getItem: k => (bag.has(k) ? bag.get(k) : null),
    setItem: (k, v) => bag.set(k, String(v))
  };
  assert.equal(loadStageViewState('p1:a1', fakeStorage), null);
  saveStageViewState('p1:a1', { curtainSplit: 64, prompt: 'matte aluminum lamp' }, fakeStorage);
  saveStageViewState('p1:a1', { curtainSplit: 72 }, fakeStorage);

  const restored = loadStageViewState('p1:a1', fakeStorage);
  assert.equal(restored.curtainSplit, 72);
  assert.equal(restored.prompt, 'matte aluminum lamp');
  assert.equal(typeof restored.updatedAt, 'number');
  // 无 storage 时不抛错
  assert.equal(loadStageViewState('p1:a1', null), null);
});

test('P1 workspace-composite.toFastBlob：不透明画布优先 WebP，透明或不支持时回退 PNG', async () => {
  const src = fs.readFileSync(path.join(__dirname, 'dist', 'workspace-composite.js'), 'utf8');
  function loadComposite(supportWebp) {
    const ctx = {
      fillStyle: '', globalAlpha: 1, globalCompositeOperation: 'source-over',
      fillRect() {}, drawImage() {}, save() {}, restore() {}, translate() {}, rotate() {},
      beginPath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {}, stroke() {}, fill() {}
    };
    const fakeDoc = {
      createElement: () => ({
        width: 0, height: 0,
        getContext: () => ctx,
        toBlob(cb, mime) {
          if (mime === 'image/webp' && supportWebp) cb(new Blob(['webp-bytes'], { type: 'image/webp' }));
          else cb(new Blob(['png-bytes'], { type: 'image/png' }));
        }
      })
    };
    const sandbox = { globalThis: {}, document: fakeDoc, Math, Number, Object, Array, Map, Promise, Error };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(src, sandbox);
    return sandbox.WuyingWorkspaceComposite;
  }

  const opaqueAsset = { width: 320, height: 240, layers: [] };
  const transparentAsset = { width: 320, height: 240, transparent: true, layers: [] };

  const webpApi = loadComposite(true);
  const b1 = await webpApi.toFastBlob(opaqueAsset, {});
  assert.equal(b1.type, 'image/webp');
  const b2 = await webpApi.toFastBlob(transparentAsset, {});
  assert.equal(b2.type, 'image/png');
  const b3 = await webpApi.toFastBlob(opaqueAsset, {}, { format: 'png' });
  assert.equal(b3.type, 'image/png');

  const pngOnlyApi = loadComposite(false);
  const b4 = await pngOnlyApi.toFastBlob(opaqueAsset, {});
  assert.equal(b4.type, 'image/png');
});

test('P1 comfy.renderLive 支持 WebP 轻量上传扩展名并透传批量 onPreview', async () => {
  const src = fs.readFileSync(path.join(__dirname, 'dist', 'comfy.js'), 'utf8');
  const uploads = [];
  const fakeFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/upload/image')) {
      const file = init.body.get('image');
      uploads.push({ name: file.name, type: file.type });
      return new Response(JSON.stringify({ name: file.name, subfolder: 'wuying-live', type: 'temp' }), { status: 200 });
    }
    if (u.endsWith('/prompt')) {
      return new Response(JSON.stringify({ prompt_id: 'pid-webp-1' }), { status: 200 });
    }
    if (u.includes('/history/pid-webp-1')) {
      return new Response(JSON.stringify({
        'pid-webp-1': {
          status: { completed: true },
          outputs: { '11': { images: [{ filename: 'out.png', subfolder: '', type: 'output' }] } }
        }
      }), { status: 200 });
    }
    if (u.includes('/view')) {
      return new Response(new Blob(['out-png'], { type: 'image/png' }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };
  const sandbox = {
    window: { location: { protocol: 'https:', hostname: 'example.com' } },
    fetch: fakeFetch, Response, Headers, FormData, Blob, URL, URLSearchParams, AbortSignal, AbortController,
    crypto, setTimeout, clearTimeout, Math, Number, String, Object, Array, Set, Map, Promise, Error, JSON, RegExp
  };
  vm.runInNewContext(src, sandbox);

  const webpBlob = new Blob(['webp-data'], { type: 'image/webp' });
  const result = await sandbox.window.WuyingComfy.renderLive({
    endpoint: 'http://127.0.0.1:8188',
    checkpoint: 'v1-5-pruned-emaonly-fp16.safetensors',
    controlnet: 'control_v11p_sd15_scribble_fp16.safetensors',
    input: 'sketch',
    quality: 'final',
    prompt: 'sleek desk lamp',
    sourceImage: webpBlob,
    slot: 'live-webp',
    strength: 0.8
  });
  assert.equal(result.blob.type, 'image/png');
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].name, 'wuying-live-webp-input.webp');
  assert.equal(uploads[0].type, 'image/webp');
});

test('P1 浮动高频生成条、渲染态选区与批量采样槽位接线校验', () => {
  const read = file => fs.readFileSync(path.join(__dirname, 'dist', file), 'utf8');
  const html = read('image-studio.html');
  const css = read('image-studio.css');
  const js = read('image-studio.js');
  const wf = read('workspace-workflow.js');
  const wr = read('workspace-render.js');

  assert.match(html, /id="studioQuickDock"/);
  assert.match(html, /id="quickSelectTools"/);
  assert.match(html, /id="quickPrompt"/);
  assert.match(html, /id="quickGenerate"/);
  assert.match(css, /\.quick-dock\b/);
  assert.match(css, /\.candidate\.skeleton img\.skeleton-preview/);
  // 渲染阶段继续保持 .editor-tools 隐藏以兼容既有 E2E，同时在 beginPointer 放行区域选区工具
  assert.match(css, /body\[data-module="render"\] :is\(\.editor-tools/);
  assert.match(js, /document\.body\.dataset\.module==='render'&&!isAreaTool\(\)/);
  assert.match(js, /function syncQuickDock\(\)/);
  assert.match(js, /function updateRunningPreview\(/);
  assert.match(js, /compose\.toFastBlob/);
  assert.match(js, /WuyingMediaCache\.saveStageViewState/);
  assert.match(js, /WuyingMediaCache\.loadStageViewState/);
  assert.match(wf, /onPreview:previewBlob=>onPreview/);
  assert.match(wr, /onPreview:\s*options\.onPreview/);
});
