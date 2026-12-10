'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createCloudGpuManager, hasSshAlias } = require('./server/cloud-gpu.cjs');
const { createWorkspaceServer } = require('./server/workspace-api.cjs');

test('云端 GPU 管理器：识别 ~/.ssh/config 别名、自动拉起隧道并在关闭时下发远端关机', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wuying-cloud-'));
  const cfg = path.join(dir, 'config');
  fs.writeFileSync(cfg, 'Host wuying-gpu\n  HostName connect.westc.seetacloud.com\n  Port 56453\n', 'utf8');
  assert.equal(hasSshAlias('wuying-gpu', cfg), true);
  assert.equal(hasSshAlias('other-host', cfg), false);

  const sshCalls = [];
  let tunnelSpawned = 0, tunnelKilled = 0;
  let ready = false;
  const fakeSpawn = () => {
    tunnelSpawned += 1;
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { tunnelKilled += 1; child.emit('close', 0); };
    ready = true;
    return child;
  };
  const mgr = createCloudGpuManager({
    alias: 'wuying-gpu',
    localPort: 18190,
    remotePort: 6006,
    sshConfigPath: cfg,
    spawnFn: fakeSpawn,
    probeFn: async () => ready,
    runSshFn: async (alias, cmd) => { sshCalls.push({ alias, cmd }); return { stdout: 'OK', stderr: '' }; }
  });

  const ok = await mgr.start();
  assert.equal(ok, true);
  assert.equal(tunnelSpawned, 1);
  assert.equal(mgr.status().state, 'ready');
  assert.equal(mgr.status().endpoint, 'http://127.0.0.1:18190');
  assert.match(sshCalls[0].cmd, /start-comfyui\.sh/);

  const stopped = await mgr.stop({ shutdownHost: true });
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.shutdownHost, true);
  assert.equal(tunnelKilled, 1);
  assert.equal(mgr.status().state, 'stopped');
  assert.match(sshCalls[1].cmd, /stop-comfyui\.sh/);
  assert.match(sshCalls[1].cmd, /shutdown -h now/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('工作区服务：健康接口透出云端状态、心跳接口正常且关机接口联动停云端', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wuying-ws-cloud-'));
  let stopArgs = null;
  const fakeCloud = {
    isConfigured: () => true,
    warmStart() {},
    status: () => ({ configured: true, state: 'ready', ready: true, endpoint: 'http://127.0.0.1:8190' }),
    stop: async opts => { stopArgs = opts; return { stopped: true, shutdownHost: !!opts.shutdownHost }; }
  };
  const server = createWorkspaceServer({ directory: dir, cloudGpuManager: fakeCloud });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = 'http://127.0.0.1:' + port;

  try {
    const hRes = await fetch(origin + '/api/workspace/health');
    const health = await hRes.json();
    assert.equal(health.workspace, 2);
    assert.equal(health.comfyProxy, true);
    assert.equal(health.cloudGpu.ready, true);

    const hbRes = await fetch(origin + '/api/workspace/heartbeat', { method: 'POST', headers: { Origin: origin } });
    assert.equal(hbRes.status, 200);
    const hb = await hbRes.json();
    assert.equal(hb.ok, true);

    const sdRes = await fetch(origin + '/api/workspace/shutdown', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ shutdownCloud: true })
    });
    assert.equal(sdRes.status, 200);
    const sd = await sdRes.json();
    assert.equal(sd.ok, true);
    assert.deepEqual(stopArgs, { shutdownHost: true });
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FLUX.2 Klein 4B：工作流构建（ReferenceLatent + Flux2Scheduler 4步）与模型识别', () => {
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(__dirname, 'dist', 'comfy.js'), 'utf8');
  const sandbox = { window: {}, crypto, URL, URLSearchParams, Blob, FormData, Headers, Response, AbortSignal, AbortController, Math, Number, String, Object, Array, Set, Map, Promise, Error, JSON, RegExp };
  vm.runInNewContext(src, sandbox);
  const { flux2KleinWorkflow } = sandbox.window.WuyingComfy;
  const g = flux2KleinWorkflow({
    checkpoint: 'flux-2-klein-4b-fp8.safetensors',
    prompt: 'minimalist desk lamp, brushed aluminum',
    reference: 'wuying-live/sketch.webp [temp]',
    width: 896,
    height: 672,
    steps: 4,
    seed: 7
  });
  assert.equal(g['1'].class_type, 'UNETLoader');
  assert.equal(g['1'].inputs.unet_name, 'flux-2-klein-4b-fp8.safetensors');
  assert.equal(g['2'].inputs.clip_name, 'qwen_3_4b_fp8_flux2.safetensors');
  assert.equal(g['2'].inputs.type, 'flux2');
  assert.equal(g['3'].inputs.vae_name, 'flux2-vae.safetensors');
  assert.equal(g['9'].class_type, 'Flux2Scheduler');
  assert.equal(g['9'].inputs.steps, 4);
  assert.equal(g['11'].class_type, 'SaveImage');
  assert.equal(g['17'].class_type, 'ReferenceLatent');
  assert.deepEqual([...g['7'].inputs.positive], ['17', 0]);

  const g9 = flux2KleinWorkflow({
    checkpoint: 'flux-2-klein-9b-fp8.safetensors',
    prompt: 'minimalist desk lamp, brushed aluminum',
    reference: 'wuying-live/sketch.webp [temp]',
    width: 896,
    height: 672,
    steps: 4,
    live: true,
    seed: 9
  });
  assert.equal(g9['1'].inputs.unet_name, 'flux-2-klein-9b-fp8.safetensors');
  assert.equal(g9['2'].inputs.clip_name, 'qwen_3_8b_fp8mixed.safetensors');
  assert.equal(g9['11'].class_type, 'PreviewImage');
});

test('实时造型探索提速：qwen live 走 PreviewImage、liveWorkflow 复用单次 LoadImage、createLatestPreview 重模型可中断过时帧', async () => {
  const vm = require('node:vm');
  const comfySrc = fs.readFileSync(path.join(__dirname, 'dist', 'comfy.js'), 'utf8');
  const sb = { window: {}, crypto, URL, URLSearchParams, Blob, FormData, Headers, Response, AbortSignal, AbortController, Math, Number, String, Object, Array, Set, Map, Promise, Error, JSON, RegExp };
  vm.runInNewContext(comfySrc, sb);
  const { qwenWorkflow, liveWorkflow } = sb.window.WuyingComfy;
  assert.equal(qwenWorkflow({ checkpoint: 'qwen_image_2.1_turbo_int8_convrot.safetensors', prompt: 'lamp', live: true })['11'].class_type, 'PreviewImage');
  assert.equal(qwenWorkflow({ checkpoint: 'qwen_image_2.1_turbo_int8_convrot.safetensors', prompt: 'lamp' })['11'].class_type, 'SaveImage');
  const gSketch = liveWorkflow({ input: 'sketch', quality: 'live', checkpoint: 'v1-5.safetensors', controlnet: 'scribble.safetensors', strength: 0.7, prompt: 'lamp', inputImage: 'sketch.webp', seed: 1, denoiseOverride: 0.55, sketchPreview: true });
  assert.equal(gSketch['14'], undefined, '无 colorGuide 时应复用节点 4 的 LoadImage');
  assert.deepEqual([...gSketch['15'].inputs.image], ['4', 0]);
  assert.equal(gSketch['9'].inputs.steps, 11);

  const renderSrc = fs.readFileSync(path.join(__dirname, 'dist', 'workspace-render.js'), 'utf8');
  const rsb = { window: {}, Blob, URL, Math, Number, String, Object, Array, Set, Map, WeakMap, Promise, Error, JSON, RegExp, AbortController, AbortSignal, setTimeout, clearTimeout };
  vm.runInNewContext(renderSrc, rsb);
  const { createLatestPreview } = rsb.window.WuyingWorkspaceRender;
  const aborted = [];
  const started = [];
  let releaseFirst;
  const live = createLatestPreview({
    debounce: 20,
    keepRunning: true,
    interruptRunning: () => true,
    render: (input, signal) => new Promise((resolve, reject) => {
      started.push(input);
      signal.addEventListener('abort', () => { aborted.push(input); reject(new Error('aborted')); });
      if (input === 'frame-1') releaseFirst = resolve;
      else setTimeout(() => resolve(input), 15);
    }),
    onState: () => {}
  });
  live.schedule('frame-1');
  await new Promise(r => setTimeout(r, 35));
  live.schedule('frame-2');
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(aborted, ['frame-1']);
  assert.deepEqual(started, ['frame-1', 'frame-2']);

  // 原图+手绘融合指令验证：Qwen 与 FLUX.2 Klein 均必须明确理解原图与手绘并禁止黑线铁丝/突围
  const qImgInk = rsb.window.WuyingWorkspaceRender.buildQwenLivePrompt({
    tier: 'balanced', style: 'studio', brief: '灯具 · 台灯', hasImage: true, hasInk: true
  });
  assert.match(qImgInk, /完全相同的材质/);
  assert.match(qImgInk, /黑色铁丝/);
  assert.match(qImgInk, /突围/);

  // 回归：rationalizeSource(fast, maxDim) 必须在 rationalizeLayers 之前缩放，避免坐标与画布尺寸错位导致画面偏移裁切
  const sizesSeen = [];
  rsb.window.WuyingSketchRationalize = {
    rationalizeLayers: (_layers, opts) => { sizesSeen.push(['analyze', opts.width, opts.height]); return { hasInk: true }; },
    renderRationalizedCanvas: (_a, opts) => {
      sizesSeen.push(['render', opts.width, opts.height]);
      return { toBlob: (cb, type) => cb(new Blob([new Uint8Array([1, 2, 3])], { type: type || 'image/png' })) };
    }
  };
  await rsb.window.WuyingWorkspaceRender.rationalizeSource(
    { width: 1024, height: 768, layers: [{ kind: 'ink', visible: true, strokes: [{ points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }] }] }] },
    { tier: 'balanced', fast: true, maxDim: 768 }
  );
  assert.deepEqual(sizesSeen, [['analyze', 768, 576], ['render', 768, 576]]);
});
