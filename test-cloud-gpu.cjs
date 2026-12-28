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

  assert.equal(g['19'],undefined);
  const anchor=flux2KleinWorkflow({checkpoint:'flux-2-klein-4b-fp8.safetensors',reference:'edited.png',anchorSketch:true,steps:6});
  assert.equal(anchor['9'].inputs.steps,7);
  assert.equal(anchor['19'].class_type,'SplitSigmas');
  assert.equal(anchor['19'].inputs.step,1);
  assert.deepEqual([...anchor['12'].inputs.latent_image],['16',0]);
  assert.deepEqual([...anchor['12'].inputs.sigmas],['19',1]);
  const fitted=flux2KleinWorkflow({checkpoint:'flux-2-klein-4b-fp8.safetensors',reference:'product.png',anchorSketch:true,grip:true,steps:4});
  assert.equal(fitted['15'].inputs.crop,'disabled');
  assert.equal(anchor['15'].inputs.crop,'center');
  assert.equal(fitted['9'].inputs.steps-fitted['19'].inputs.step,4);
  assert.ok(fitted['19'].inputs.step>anchor['19'].inputs.step);
  assert.deepEqual([...fitted['12'].inputs.latent_image],['16',0]);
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

  const shown=[];
  let complete;
  const latest=createLatestPreview({debounce:15,keepRunning:true,interruptRunning:()=>true,
    render:v=>v==='old'?new Promise(resolve=>{complete=resolve}):v,
    onState:s=>{if(s.status==='done')shown.push(s.result)}});
  latest.schedule('old');
  await new Promise(resolve=>setTimeout(resolve,30));
  latest.schedule('new');
  complete('old');
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.deepEqual(shown,['new']);
  assert.equal(latest.stats().dropped,1);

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

test('云端 GPU 双机热备：主机 wuying-gpu 离线时自动切换 wuying-gpu-bak 并停机精确指向在线主机', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wuying-cloud-dual-'));
  const cfg = path.join(dir, 'config');
  fs.writeFileSync(cfg, 'Host wuying-gpu\n  HostName host1\nHost wuying-gpu-bak\n  HostName host2\n', 'utf8');

  const sshCalls = [];
  const tunnelArgs = [];
  let ready = false;
  const fakeSpawn = (_cmd, args) => {
    tunnelArgs.push(args);
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { child.emit('close', 0); };
    ready = true;
    return child;
  };
  const mgr = createCloudGpuManager({
    alias: 'wuying-gpu',
    localPort: 18191,
    sshConfigPath: cfg,
    spawnFn: fakeSpawn,
    probeFn: async () => ready,
    runSshFn: async (target, cmd) => {
      sshCalls.push({ target, cmd });
      if (target === 'wuying-gpu') throw new Error('Connection refused');
      return { stdout: 'OK', stderr: '' };
    }
  });

  const ok = await mgr.start();
  assert.equal(ok, true);
  assert.equal(mgr.status().activeAlias, 'wuying-gpu-bak');
  assert.equal(mgr.status().alias, 'wuying-gpu-bak');
  assert.deepEqual(mgr.status().aliases, ['wuying-gpu', 'wuying-gpu-bak']);
  assert.equal(tunnelArgs[0].at(-1), 'wuying-gpu-bak');

  const stopped = await mgr.stop({ shutdownHost: true });
  assert.equal(stopped.alias, 'wuying-gpu-bak');
  assert.equal(sshCalls.at(-1).target, 'wuying-gpu-bak');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('公网临时隧道：动态注册域名、单端口代理 image-api 且隔离公网管理权限', async () => {
  const http = require('node:http');
  const { createImageServer } = require('./server/image-api.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wuying-public-tunnel-'));
  const imgServer = createImageServer({
    profileFile: path.join(dir, 'image-api.json'),
    profilesFile: path.join(dir, 'image-api-profiles.json'),
    env: {}
  });
  await new Promise(resolve => imgServer.listen(0, '127.0.0.1', resolve));
  const imgPort = imgServer.address().port;

  const server = createWorkspaceServer({ directory: dir, imageApiPort: imgPort });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const localOrigin = 'http://127.0.0.1:' + port;

  const rawReq = (reqPath, { method = 'GET', host, origin, body } = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { host: host || ('127.0.0.1:' + port) };
    if (origin) headers.origin = origin;
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });

  try {
    // 未注册域名应被拒绝
    const denied = await rawReq('/api/workspace/health', { host: 'demo-share.trycloudflare.com' });
    assert.equal(denied.status, 403);

    // 本机动态注册临时隧道域名
    const reg = await rawReq('/api/workspace/public-tunnel', {
      method: 'POST',
      origin: localOrigin,
      body: { host: 'https://demo-share.trycloudflare.com' }
    });
    assert.equal(reg.status, 200);
    assert.deepEqual(JSON.parse(reg.text).hosts, ['demo-share.trycloudflare.com']);

    // 公网域名可访问页面、健康检查、单端口转发的 image-profiles
    const health = await rawReq('/api/workspace/health', { host: 'demo-share.trycloudflare.com' });
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.text).publicAccess, true);

    const profiles = await rawReq('/api/image-api/image-profiles', {
      host: 'demo-share.trycloudflare.com',
      origin: 'https://demo-share.trycloudflare.com'
    });
    assert.equal(profiles.status, 200);
    assert.ok(Array.isArray(JSON.parse(profiles.text).profiles));

    // 公网域名禁止访问 /admin.html、关机与修改 API 配置
    const adminPage = await rawReq('/admin.html', { host: 'demo-share.trycloudflare.com' });
    assert.equal(adminPage.status, 403);

    const shutdown = await rawReq('/api/workspace/shutdown', {
      method: 'POST',
      host: 'demo-share.trycloudflare.com',
      origin: 'https://demo-share.trycloudflare.com',
      body: { shutdownCloud: true }
    });
    assert.equal(shutdown.status, 403);

    const editCfg = await rawReq('/api/image-api/config', {
      method: 'POST',
      host: 'demo-share.trycloudflare.com',
      origin: 'https://demo-share.trycloudflare.com',
      body: { baseUrl: 'https://evil.example/v1', model: 'x' }
    });
    assert.equal(editCfg.status, 403);

    // 注销域名后立即恢复拒绝
    const unreg = await rawReq('/api/workspace/public-tunnel', {
      method: 'POST',
      origin: localOrigin,
      body: { remove: 'demo-share.trycloudflare.com' }
    });
    assert.equal(unreg.status, 200);
    const afterRemove = await rawReq('/api/workspace/health', { host: 'demo-share.trycloudflare.com' });
    assert.equal(afterRemove.status, 403);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => imgServer.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('前端公网兼容：非本机域名下 platform-api 走 /api/image-api/ 且 comfy 强制走 /api/comfy-proxy', async () => {
  const vm = require('node:vm');
  const seen = [];
  const mockFetch = async (url, init) => {
    seen.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json', 'x-comfy-proxied': '1' }),
      json: async () => ({ profiles: [], ok: true })
    };
  };

  // platform-api.js 在公网域名下应走 /api/image-api/
  const pSrc = fs.readFileSync(path.join(__dirname, 'dist', 'platform-api.js'), 'utf8');
  const pSb = {
    window: { location: { protocol: 'https:', hostname: 'demo.trycloudflare.com', origin: 'https://demo.trycloudflare.com' } },
    fetch: mockFetch, crypto, URL, Headers, Object, Array, Set, Error, Promise
  };
  vm.runInNewContext(pSrc, pSb);
  await pSb.window.WuyingPlatformApi.list();
  assert.equal(seen[0].url, '/api/image-api/image-profiles');

  // comfy.js 在公网域名下访问 127.0.0.1:8190 应直接走 /api/comfy-proxy 而不直连访客本机
  const cSrc = fs.readFileSync(path.join(__dirname, 'dist', 'comfy.js'), 'utf8');
  const cSb = {
    window: { location: { protocol: 'https:', hostname: 'demo.trycloudflare.com', origin: 'https://demo.trycloudflare.com' } },
    fetch: mockFetch, crypto, URL, URLSearchParams, Blob, FormData, Headers, Response,
    AbortSignal, AbortController, Math, Number, String, Object, Array, Set, Map, Promise, Error, JSON, RegExp
  };
  vm.runInNewContext(cSrc, cSb);
  await cSb.window.WuyingComfy.requestJson('http://127.0.0.1:8190', '/system_stats');
  assert.equal(seen[1].url, '/api/comfy-proxy/system_stats');
  assert.equal(seen[1].init.headers.get('x-comfy-target'), 'http://127.0.0.1:8190');
});

test('公网口令保护、危险操作拦截、静态资源 gzip/ETag 与首页封面摘要', async () => {
  const http = require('node:http');
  const zlib = require('node:zlib');
  const { createWorkspaceServer } = require('./server/workspace-api.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wuying-sec-perf-'));
  const server = createWorkspaceServer({ directory: dir });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const localOrigin = `http://127.0.0.1:${port}`;
  const pubHost = 'secure-share.trycloudflare.com';
  const pubOrigin = `https://${pubHost}`;

  const rawReq = (reqPath, { method = 'GET', host = `127.0.0.1:${port}`, origin, headers: extra = {}, body, rawBody } = {}) => new Promise((resolve, reject) => {
    const payload = rawBody !== undefined ? rawBody : (body !== undefined ? JSON.stringify(body) : null);
    const headers = { Host: host, ...extra };
    if (origin) headers.Origin = origin;
    if (payload !== null) {
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
      if (rawBody === undefined) headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, buf, text: buf.toString('utf8') });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });

  try {
    // 1. 本机建一个项目并写入带图层的文档，验证 GET /api/projects 返回 activity 与 coverSummary
    const created = await rawReq('/api/projects', { method: 'POST', origin: localOrigin, body: { name: '封面摘要测试' } });
    assert.equal(created.status, 201);
    const project = JSON.parse(created.text).project;
    const assetId = crypto.randomUUID();
    const blobId = crypto.randomUUID();
    const putDoc = await rawReq(`/api/projects/${project.id}/document`, {
      method: 'PUT',
      origin: localOrigin,
      body: {
        revision: 1,
        document: {
          assets: {
            [assetId]: {
              id: assetId,
              updatedAt: Date.now(),
              layers: [{ id: 'l1', kind: 'image', visible: true, blobId }]
            }
          },
          blocks: {},
          jobs: {}
        },
        media: [{ scope: 'workspace', key: blobId, type: 'image/png', data: Buffer.from('fake-png').toString('base64') }]
      }
    });
    assert.equal(putDoc.status, 200);
    const listRes = await rawReq('/api/projects');
    assert.equal(listRes.status, 200);
    const listed = JSON.parse(listRes.text).projects[0];
    assert.equal(typeof listed.activity, 'number');
    assert.deepEqual(listed.coverSummary, { kind: 'blob', blobId });

    // 2. 静态资源返回 no-cache + ETag + gzip，且 If-None-Match 命中 304
    const jsRes = await rawReq('/files.js', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(jsRes.status, 200);
    assert.equal(jsRes.headers['cache-control'], 'no-cache');
    assert.equal(jsRes.headers['content-encoding'], 'gzip');
    assert.ok(jsRes.headers.etag);
    assert.match(zlib.gunzipSync(jsRes.buf).toString('utf8'), /readCover/);
    const notModified = await rawReq('/files.js', { headers: { 'If-None-Match': jsRes.headers.etag } });
    assert.equal(notModified.status, 304);

    // 3. 注册带口令的公网域名
    const reg = await rawReq('/api/workspace/public-tunnel', {
      method: 'POST',
      origin: localOrigin,
      body: { host: pubHost, token: 'SecretPass99', readOnly: false }
    });
    assert.equal(reg.status, 200);
    assert.equal(JSON.parse(reg.text).tokenRequired, true);

    // 无口令访问 API 返回 401，访问 HTML 返回 401 口令页
    const unauthApi = await rawReq('/api/projects', { host: pubHost });
    assert.equal(unauthApi.status, 401);
    const unauthPage = await rawReq('/files.html', { host: pubHost, headers: { Accept: 'text/html' } });
    assert.equal(unauthPage.status, 401);
    assert.match(unauthPage.text, /访问口令/);

    // 带 ?token= 访问页面应 302 种植 HttpOnly Cookie 并跳转去掉 token 参数
    const loginRes = await rawReq('/files.html?token=SecretPass99', { host: pubHost, headers: { 'X-Forwarded-Proto': 'https' } });
    assert.equal(loginRes.status, 302);
    assert.equal(loginRes.headers.location, '/files.html');
    const cookieHeader = Array.isArray(loginRes.headers['set-cookie']) ? loginRes.headers['set-cookie'][0] : String(loginRes.headers['set-cookie'] || '');
    assert.match(cookieHeader, /wuying_share_token=SecretPass99/);
    const cookiePair = cookieHeader.split(';')[0];

    // 持有效 Cookie 可读取项目列表，但禁止删除、导入、备份及 ComfyUI /free /interrupt
    const authList = await rawReq('/api/projects', { host: pubHost, headers: { Cookie: cookiePair } });
    assert.equal(authList.status, 200);

    const pubDel = await rawReq(`/api/projects/${project.id}`, { method: 'DELETE', host: pubHost, origin: pubOrigin, headers: { Cookie: cookiePair } });
    assert.equal(pubDel.status, 403);

    const pubBackup = await rawReq(`/api/projects/${project.id}/backup`, { host: pubHost, headers: { Cookie: cookiePair } });
    assert.equal(pubBackup.status, 403);

    const pubImport = await rawReq('/api/projects/import', { method: 'POST', host: pubHost, origin: pubOrigin, headers: { Cookie: cookiePair }, body: {} });
    assert.equal(pubImport.status, 403);

    const pubFree = await rawReq('/api/comfy-proxy/free', {
      method: 'POST',
      host: pubHost,
      origin: pubOrigin,
      headers: { Cookie: cookiePair, 'X-Comfy-Target': 'http://127.0.0.1:8188' },
      body: {}
    });
    assert.equal(pubFree.status, 403);

    // 切换只读模式后，新建项目也被拦截
    await rawReq('/api/workspace/public-tunnel', {
      method: 'POST',
      origin: localOrigin,
      body: { readOnly: true }
    });
    const pubCreateRO = await rawReq('/api/projects', {
      method: 'POST',
      host: pubHost,
      origin: pubOrigin,
      headers: { Cookie: cookiePair },
      body: { name: '只读拦截' }
    });
    assert.equal(pubCreateRO.status, 403);

    // 4. readJson 超限早停（无 Content-Length 的 chunked 超过 4096 字节直接返回 413）
    const oversized = await rawReq('/api/projects', {
      method: 'POST',
      origin: localOrigin,
      headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
      rawBody: JSON.stringify({ name: 'x'.repeat(6000) })
    });
    assert.equal(oversized.status, 413);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('实时辅助预览云端优先/本地回退，产品精细渲染默认优先走图像 API', async () => {
  const vm = require('node:vm');
  let cloudReady = true;
  const ctx = {
    console,
    Date,
    Math,
    JSON,
    URL,
    AbortSignal,
    localStorage: { getItem: () => null, setItem: () => {} },
    fetch: async (url) => {
      if (String(url).includes('/api/workspace/health')) {
        return {
          ok: true,
          json: async () => ({ cloudGpu: { ready: cloudReady, endpoint: 'http://127.0.0.1:8190' } })
        };
      }
      return { ok: false, json: async () => ({}) };
    },
    WuyingComfy: {
      testConnection: async () => ({ checkpoints: ['flux-2-klein-4b-fp8.safetensors'] })
    }
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  const wfCode = fs.readFileSync(path.join(__dirname, 'dist', 'workspace-workflow.js'), 'utf8');
  vm.runInNewContext(wfCode, ctx);

  // 1. 开启云端时，实时辅助预览自动路由到云端 8190
  const cloudPrefs = await ctx.WuyingWorkflow.resolveLiveModelPrefs(
    { endpoint: 'http://127.0.0.1:8188', checkpoint: 'v1-5-pruned-emaonly-fp16.safetensors' },
    undefined,
    { force: true }
  );
  assert.equal(cloudPrefs.route, 'cloud');
  assert.equal(cloudPrefs.endpoint, 'http://127.0.0.1:8190');

  // 2. 关闭云端时，实时辅助预览自动回退到本地 8188
  cloudReady = false;
  const localPrefs = await ctx.WuyingWorkflow.resolveLiveModelPrefs(
    { endpoint: 'http://127.0.0.1:8188', checkpoint: 'flux-2-klein-4b-fp8.safetensors' },
    undefined,
    { force: true }
  );
  assert.equal(localPrefs.route, 'local');
  assert.equal(localPrefs.endpoint, 'http://127.0.0.1:8188');

  // 3. 产品精细渲染优先查询已配置图像 API 并走 delivery: 'apilio'
  const studioSrc = fs.readFileSync(path.join(__dirname, 'dist', 'image-studio.js'), 'utf8');
  assert.ok(studioSrc.includes('WuyingPlatformApi?.getApilioProfile'), 'runFinal 应自动查询已配置图像 API');
  assert.ok(studioSrc.includes("delivery:'apilio', apiProfileId"), 'finalRequest 应在配置 API 时走 apilio 通道');
});
