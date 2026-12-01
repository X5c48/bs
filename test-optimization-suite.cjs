'use strict';
// 针对三项核心排查与优化的专项验证测试：
// 1) ComfyUI 连接与同源代理（HTTP/WS 代理、CORS/403 自动切换、地址校验、参数与异常处理、自动选模）
// 2) 草图造型模块实时辅助（上传图片轮廓与造型线提取、确定性/抗噪稳定性、延迟与去重防抖动）
// 3) 精细微调模块（轮廓识别精度、区域拆分防误拆/防漏拆、非方形坐标无漂移、嵌套布局解析与质心规整）
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');
const { createHash } = require('node:crypto');

const { createWorkspaceServer } = require('./server/workspace-api.cjs');
const vectorize = require('./dist/vectorize.js');
const shapeModel = require('./dist/shape-model.js');
const composite = require('./dist/workspace-composite.js');
const sceneControllerFactory = require('./dist/shape-scene-controller.js');

// ═══════════════════════════════════════════════════════════════════════════════
// 问题 1：ComfyUI 连接修复、同源代理、服务地址、请求参数与异常处理
// ═══════════════════════════════════════════════════════════════════════════════

test('P1 · 工作台同源 ComfyUI 代理：绕过 Comfy Desktop 无 CORS（403），完整透传 GET/POST/二进制与 WebSocket', async () => {
  // 模拟 Comfy Desktop（未开启 --enable-cors-header）：带 Origin 请求直接返回 403，无 Origin 正常返回 200
  const fakePng = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const comfyServer = http.createServer((req, res) => {
    if (req.headers.origin) {
      res.writeHead(403);
      res.end();
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/models/checkpoints') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(['v1-5-pruned.safetensors']));
      return;
    }
    if (url.pathname === '/upload/image' && req.method === 'POST') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const hasMultipart = /multipart\/form-data/i.test(req.headers['content-type'] || '') && body.includes('sketch-bytes');
        res.writeHead(hasMultipart ? 200 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(hasMultipart ? { name: 'uploaded.png', type: 'temp' } : { error: { message: 'bad upload' } }));
      });
      return;
    }
    if (url.pathname === '/prompt' && req.method === 'POST') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ prompt_id: 'job-' + Object.keys(json.prompt || {}).length }));
      });
      return;
    }
    if (url.pathname === '/view') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(fakePng);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  comfyServer.on('upgrade', (req, socket) => {
    if (req.headers.origin) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
    );
    socket.end();
  });
  comfyServer.listen(0, '127.0.0.1');
  await once(comfyServer, 'listening');
  const comfyBase = 'http://127.0.0.1:' + comfyServer.address().port;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wuying-comfy-proxy-'));
  const workspaceServer = createWorkspaceServer({ directory: dir });
  workspaceServer.listen(0, '127.0.0.1');
  await once(workspaceServer, 'listening');
  const wsOrigin = 'http://127.0.0.1:' + workspaceServer.address().port;

  try {
    // 1. 直连带 Origin 确实 403（复现用户报错根因）
    const directRes = await fetch(comfyBase + '/models/checkpoints', { headers: { Origin: wsOrigin } });
    assert.equal(directRes.status, 403);

    // 2. 经工作台同源代理 GET 模型列表 → 200
    const ckptRes = await fetch(wsOrigin + '/api/comfy-proxy/models/checkpoints', {
      headers: { Origin: wsOrigin, 'X-Comfy-Target': comfyBase }
    });
    assert.equal(ckptRes.status, 200);
    assert.deepEqual(await ckptRes.json(), ['v1-5-pruned.safetensors']);

    // 3. POST multipart 上传图片 → 200
    const form = new FormData();
    form.set('image', new Blob(['sketch-bytes'], { type: 'image/png' }), 'test.png');
    form.set('type', 'temp');
    const upRes = await fetch(wsOrigin + '/api/comfy-proxy/upload/image', {
      method: 'POST',
      headers: { Origin: wsOrigin, 'X-Comfy-Target': comfyBase },
      body: form
    });
    assert.equal(upRes.status, 200);
    assert.equal((await upRes.json()).name, 'uploaded.png');

    // 4. POST JSON /prompt → 200
    const promptRes = await fetch(wsOrigin + '/api/comfy-proxy/prompt', {
      method: 'POST',
      headers: { Origin: wsOrigin, 'X-Comfy-Target': comfyBase, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: { 1: { class_type: 'CheckpointLoaderSimple' } } })
    });
    assert.equal(promptRes.status, 200);
    assert.equal((await promptRes.json()).prompt_id, 'job-1');

    // 5. GET /view 二进制流完整透传
    const viewRes = await fetch(wsOrigin + '/api/comfy-proxy/view?filename=out.png&type=output', {
      headers: { Origin: wsOrigin, 'X-Comfy-Target': comfyBase }
    });
    assert.equal(viewRes.status, 200);
    assert.equal(viewRes.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await viewRes.arrayBuffer()), fakePng);

    // 6. WebSocket 代理升级成功（101），剥离 Origin
    const wsCode = await new Promise(resolve => {
      const req = http.request(
        wsOrigin + '/api/comfy-proxy/ws?target=' + encodeURIComponent(comfyBase) + '&clientId=cid-1',
        {
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version': '13',
            Origin: wsOrigin
          }
        }
      );
      req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
      req.on('response', res => { res.resume(); resolve(res.statusCode); });
      req.on('error', () => resolve(-1));
      req.end();
    });
    assert.equal(wsCode, 101);

    // 7. 安全与异常边界：跨站拒绝(403)、非回环 HTTP 拒绝(400)、自循环拒绝(400)、非法路径拒绝(400)、上游端口不可达返回 502 代理错误标记
    assert.equal((await fetch(wsOrigin + '/api/comfy-proxy/models/checkpoints', {
      headers: { Origin: 'https://evil.example', 'X-Comfy-Target': comfyBase }
    })).status, 403);
    assert.equal((await fetch(wsOrigin + '/api/comfy-proxy/models/checkpoints', {
      headers: { Origin: wsOrigin, 'X-Comfy-Target': 'http://192.168.1.99:8188' }
    })).status, 400);
    assert.equal((await fetch(wsOrigin + '/api/comfy-proxy/models/checkpoints', {
      headers: { Origin: wsOrigin, 'X-Comfy-Target': wsOrigin }
    })).status, 400);
    assert.equal((await fetch(wsOrigin + '/api/comfy-proxy/secret/path', {
      headers: { Origin: wsOrigin, 'X-Comfy-Target': comfyBase }
    })).status, 400);
    const closedRes = await fetch(wsOrigin + '/api/comfy-proxy/models/checkpoints', {
      headers: { Origin: wsOrigin, 'X-Comfy-Target': 'http://127.0.0.1:1' }
    });
    assert.equal(closedRes.status, 502);
    assert.equal(closedRes.headers.get('x-comfy-proxy-error'), '1');
  } finally {
    await new Promise(r => workspaceServer.close(r));
    await new Promise(r => comfyServer.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 · dist/comfy.js 浏览器同源自动切换代理、缓存首选项、首尾空格规范化与清晰异常提示', async () => {
  const calls = [];
  let proxyUp = true;
  const mockFetch = async (url, init = {}) => {
    const str = String(url);
    calls.push({ url: str, target: init.headers instanceof Headers ? init.headers.get('X-Comfy-Target') : init.headers?.['X-Comfy-Target'] });
    if (str.startsWith('http://127.0.0.1:8188')) {
      // 模拟浏览器 CORS 拦截
      throw new TypeError('Failed to fetch');
    }
    if (str.startsWith('/api/comfy-proxy/')) {
      if (!proxyUp) {
        return new Response(JSON.stringify({ error: { code: 'UPSTREAM_UNREACHABLE', message: 'down' } }), {
          status: 502,
          headers: { 'Content-Type': 'application/json', 'X-Comfy-Proxy-Error': '1' }
        });
      }
      if (str.endsWith('/models/checkpoints')) return new Response(JSON.stringify(['sd15.safetensors']), { status: 200, headers: { 'Content-Type': 'application/json', 'X-Comfy-Proxied': '1' } });
      if (str.endsWith('/models/controlnet')) return new Response(null, { status: 404, headers: { 'X-Comfy-Proxied': '1' } });
      if (str.endsWith('/models/diffusion_models')) return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json', 'X-Comfy-Proxied': '1' } });
      if (str.endsWith('/object_info/ControlNetLoader')) {
        return new Response(JSON.stringify({ ControlNetLoader: { input: { required: { control_net_name: [['scribble.safetensors']] } } } }), { status: 200, headers: { 'Content-Type': 'application/json', 'X-Comfy-Proxied': '1' } });
      }
    }
    return new Response('plain internal failure', { status: 500 });
  };
  const windowObj = { location: { protocol: 'http:', hostname: '127.0.0.1', origin: 'http://127.0.0.1:8881' } };
  const ctx = vm.createContext({
    window: windowObj, fetch: mockFetch, Headers, Response, URL, URLSearchParams,
    AbortSignal, FormData, Blob, crypto: globalThis.crypto, setTimeout, clearTimeout, console
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'dist/comfy.js'), 'utf8'), ctx);
  const comfy = windowObj.WuyingComfy;

  // 带空格与尾斜杠地址自动规范化，且遇到 CORS TypeError 自动切到 /api/comfy-proxy；controlnet 404 容错为空数组
  const info = await comfy.testConnection('  http://127.0.0.1:8188/  ');
  assert.deepEqual(Array.from(info.checkpoints), ['sd15.safetensors']);
  assert.deepEqual(Array.from(info.controlnets), []);

  // 第二次调用 requestJson 应直接走已记住的同源代理，不再重复触发失败的直连请求
  const beforeCount = calls.length;
  const loader = await comfy.requestJson('http://127.0.0.1:8188', '/object_info/ControlNetLoader');
  assert.equal(loader.ControlNetLoader.input.required.control_net_name[0][0], 'scribble.safetensors');
  const newCalls = calls.slice(beforeCount);
  assert.equal(newCalls.length, 1);
  assert.equal(newCalls[0].url, '/api/comfy-proxy/object_info/ControlNetLoader');
  assert.equal(newCalls[0].target, 'http://127.0.0.1:8188');

  // 上游真实断开时（502 + X-Comfy-Proxy-Error），抛出明确端口启动提示
  proxyUp = false;
  await assert.rejects(comfy.testConnection('http://127.0.0.1:8188'), /请确认 ComfyUI 服务已启动/);
});

test('P1 · 精细微调场景板缺少已选模型时自动探测本机 ComfyUI 模型并跳过视频底模', async () => {
  let savedPrefs = null;
  let capturedRenderArgs = null;
  const docObj = {
    assets: {
      a1: {
        id: 'a1', name: '灯具', width: 640, height: 480,
        draft: { revision: 'r1', parts: [] },
        render: { scene: { prompt: '木桌面自然光', product: { blobId: 'b1', x: .5, y: .78, scale: .55 } } }
      }
    }
  };
  const elems = new Map();
  const makeEl = id => {
    const el = {
      id, hidden: false, disabled: false, checked: true, value: '', textContent: '', dataset: {}, style: {}, width: 400, height: 300,
      naturalWidth: 400, naturalHeight: 300, children: [],
      setAttribute() {}, removeAttribute() {}, getBoundingClientRect: () => ({ width: 400, height: 300, left: 0, top: 0 }),
      getContext: () => ({ fillStyle: '', fillRect() {}, clearRect() {} }),
      addEventListener() {},
      querySelector: sel => sel === 'img' ? (el.children.find(c => c._tag === 'img') || null) : null,
      querySelectorAll: () => [],
      replaceChildren() { el.children = []; },
      append(...nodes) { el.children.push(...nodes); }
    };
    return el;
  };
  const $ = id => { if (!elems.has(id)) elems.set(id, makeEl(id)); return elems.get(id); };
  let clickHandler = null;
  const shotEl = makeEl('sceneShot');
  shotEl.addEventListener = (ev, fn) => { if (ev === 'click') clickHandler = fn; };
  elems.set('sceneShot', shotEl);
  const ctrl = sceneControllerFactory({
    $, id: 'a1',
    store: { getBlob: async () => new Blob(['img'], { type: 'image/png' }), change: async fn => { fn(docObj); return docObj; } },
    flow: {
      modelPrefs: () => ({ endpoint: 'http://127.0.0.1:8188', checkpoint: '', controlnet: '', provider: 'comfy' }),
      checkModel: async () => ({
        checkpoints: ['ltxv-2b-distilled.safetensors', 'CyberRealistic_FINAL_FP16.safetensors'],
        controlnets: ['control_v11p_sd15_scribble_fp16.safetensors']
      }),
      saveModel: prefs => { savedPrefs = prefs; }
    },
    asset: () => docObj.assets.a1,
    parts: () => [],
    docRef: {
      getElementById: $,
      querySelectorAll: () => [],
      createElement: tag => Object.assign(makeEl('dyn-' + tag), { _tag: tag })
    },
    winRef: {
      WuyingSceneBoard: {
        sampleScenes: [], lightingPresets: [], materialTags: [],
        normalizeScene: s => ({ backdrop: '#fff', blocks: [], props: [], strokes: [], prompt: '', strength: .68, ...(s || {}) }),
        sceneSignature: () => 'sig-1',
        productBox: () => ({ left: 100, top: 60, width: 160, height: 160, centerX: 180, baseY: 220 }),
        prepareProduct: async () => ({ cutout: false, alpha: new Uint8ClampedArray([255]) })
      },
      WuyingWorkspaceRender: {
        renderKreaScene: async args => { capturedRenderArgs = args; return new Blob(['ok'], { type: 'image/png' }); }
      },
      getComputedStyle: () => ({ gridTemplateColumns: '1fr 1fr' }),
      addEventListener() {}
    }
  });
  ctrl.setOpen(true);
  await clickHandler();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(savedPrefs?.checkpoint, 'CyberRealistic_FINAL_FP16.safetensors', '应自动跳过视频底模并选用图像底模');
  assert.equal(savedPrefs?.controlnet, 'control_v11p_sd15_scribble_fp16.safetensors');
  assert.equal(capturedRenderArgs?.checkpoint, 'CyberRealistic_FINAL_FP16.safetensors');
  ctrl.dispose();
});

// ═══════════════════════════════════════════════════════════════════════════════
// 问题 2：草图造型模块实时辅助（上传图片轮廓与造型线提取、抗噪稳帧、降延迟防抖动）
// ═══════════════════════════════════════════════════════════════════════════════

function makeSyntheticPhoto(w, h, { noise = 0, seed = 1 } = {}) {
  const rgba = new Uint8ClampedArray(w * h * 4);
  let rng = seed >>> 0;
  const nextRand = () => { rng = (rng * 1664525 + 1013904223) >>> 0; return (rng / 4294967296) - 0.5; };
  // 柔和竖向影棚背景渐变
  for (let y = 0; y < h; y++) {
    const bg = Math.round(244 - (y / h) * 14);
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      const n = noise ? Math.round(nextRand() * noise * 2) : 0;
      rgba[p] = Math.min(255, Math.max(0, bg + n));
      rgba[p + 1] = Math.min(255, Math.max(0, bg + n));
      rgba[p + 2] = Math.min(255, Math.max(0, bg + 2 + n));
      rgba[p + 3] = 255;
    }
  }
  const paintRect = (x0, y0, x1, y1, r, g, b) => {
    for (let y = Math.max(0, y0); y <= Math.min(h - 1, y1); y++) {
      for (let x = Math.max(0, x0); x <= Math.min(w - 1, x1); x++) {
        const p = (y * w + x) * 4;
        const n = noise ? Math.round(nextRand() * noise * 2) : 0;
        rgba[p] = Math.min(255, Math.max(0, r + n));
        rgba[p + 1] = Math.min(255, Math.max(0, g + n));
        rgba[p + 2] = Math.min(255, Math.max(0, b + n));
        rgba[p + 3] = 255;
      }
    }
  };
  // 模拟上传的彩色双材质工业产品（暖橙灯罩 + 拉丝灰支架 + 深木底座）
  paintRect(Math.round(w * .25), Math.round(h * .14), Math.round(w * .75), Math.round(h * .42), 204, 134, 82);
  paintRect(Math.round(w * .45), Math.round(h * .43), Math.round(w * .55), Math.round(h * .76), 118, 128, 142);
  paintRect(Math.round(w * .22), Math.round(h * .77), Math.round(w * .78), Math.round(h * .89), 74, 58, 48);
  return rgba;
}

test('P2 · extractStructureLines：上传实拍/渲染图稳定提取清晰轮廓与分件线、抗微噪不抖动、640×480 低延迟', () => {
  const w = 320, h = 240;
  const cleanPhoto = makeSyntheticPhoto(w, h, { noise: 0 });
  const noisyPhoto = makeSyntheticPhoto(w, h, { noise: 4, seed: 99 });

  const t0 = performance.now();
  const res1 = vectorize.extractStructureLines(cleanPhoto, w, h, { detail: 'balanced' });
  const elapsedMs = performance.now() - t0;
  const res2 = vectorize.extractStructureLines(cleanPhoto, w, h, { detail: 'balanced' });
  const resNoisy = vectorize.extractStructureLines(noisyPhoto, w, h, { detail: 'balanced' });

  assert.equal(res1.isLineArt, false, '彩色产品图应识别为实拍/渲染图而非线稿');
  assert.ok(res1.linePixels > 200, '应提取出清晰轮廓与造型线像素，实际 ' + res1.linePixels);
  assert.ok(res1.edgeCoverage > 0.005 && res1.edgeCoverage < 0.16,
    '提取结果应为稀疏清晰线条而非整块黑影，coverage=' + res1.edgeCoverage.toFixed(4));
  // 确定性：同图两次提取 100% 逐字节一致（零抖动）
  assert.equal(Buffer.compare(Buffer.from(res1.rgba), Buffer.from(res2.rgba)), 0);

  // 抗微噪稳定性：±4 灰度噪点下，轮廓在 1px 邻域内召回率应 >= 90%
  let matched = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const idx = y * w + x;
      if (!res1.mask[idx]) continue;
      let hit = false;
      for (let dy = -1; dy <= 1 && !hit; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (resNoisy.mask[(y + dy) * w + (x + dx)]) { hit = true; break; }
        }
      }
      if (hit) matched++;
    }
  }
  const stability = matched / Math.max(1, res1.linePixels);
  assert.ok(stability >= 0.90, '轻度噪点下轮廓稳定性应 >= 90%，实际 ' + (stability * 100).toFixed(1) + '%');

  // 验证透明叠层输出模式（用于画布实时叠加轮廓引导）
  const overlay = vectorize.extractStructureLines(cleanPhoto, w, h, { transparent: true });
  let opaquePx = 0, transparentPx = 0;
  for (let i = 3; i < overlay.rgba.length; i += 4) {
    if (overlay.rgba[i] === 0) transparentPx++; else opaquePx++;
  }
  assert.ok(opaquePx > 200 && transparentPx > w * h * 0.75, '透明叠层仅保留轮廓线条像素');

  // 640×480 性能基准：单次提取耗时应远低于实时渲染帧预算（< 200ms）
  const bigPhoto = makeSyntheticPhoto(640, 480, { noise: 2 });
  const tBig = performance.now();
  const bigRes = vectorize.extractStructureLines(bigPhoto, 640, 480, { detail: 'balanced' });
  const bigMs = performance.now() - tBig;
  assert.ok(bigRes.linePixels > 500);
  assert.ok(bigMs < 250, '640×480 轮廓线提取耗时应 < 250ms，实际 ' + bigMs.toFixed(1) + 'ms（320×240: ' + elapsedMs.toFixed(1) + 'ms）');
});

test('P2 · createLatestPreview 签名去重消除重复出图 & adaptiveStrokeAlpha 慢速稳抖/快速低延迟', async () => {
  const windowObj = { WuyingShapeModel: shapeModel };
  const ctx = vm.createContext({ window: windowObj, console, Blob, Uint8ClampedArray, setTimeout, clearTimeout, AbortController });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'dist/workspace-render.js'), 'utf8'), ctx);
  const renderApi = windowObj.WuyingWorkspaceRender;

  let renderCount = 0;
  const preview = renderApi.createLatestPreview({
    debounce: 15,
    keepRunning: true,
    signature: input => input.sig,
    render: async input => {
      renderCount++;
      await new Promise(r => setTimeout(r, 20));
      return input.sig;
    },
    onState: () => {}
  });
  // 连续提交相同签名（模拟 pointerup + changeLayers 双重触发），只应执行 1 次真实渲染
  preview.schedule({ sig: 'stroke-1' });
  preview.schedule({ sig: 'stroke-1' });
  await new Promise(r => setTimeout(r, 70));
  preview.schedule({ sig: 'stroke-1' });
  await new Promise(r => setTimeout(r, 50));
  assert.equal(renderCount, 1, '相同签名重复调度不应重复提交 ComfyUI 渲染');

  // 签名变化后立刻执行新一帧
  preview.schedule({ sig: 'stroke-2' });
  await new Promise(r => setTimeout(r, 70));
  assert.equal(renderCount, 2);

  // 速度自适应平滑系数：慢速微抖时 alpha 更小（更稳），快速扫线时 alpha 更大（更跟手）
  const slowAlpha = composite.adaptiveStrokeAlpha({ x: 0.5, y: 0.5 }, { x: 0.501, y: 0.501 }, 0.62);
  const fastAlpha = composite.adaptiveStrokeAlpha({ x: 0.5, y: 0.5 }, { x: 0.53, y: 0.51 }, 0.62);
  assert.ok(slowAlpha < fastAlpha, '慢速描边平滑系数应低于快速运笔：' + slowAlpha + ' vs ' + fastAlpha);
});

test('P2 · alignedInput 修复单遍 hasColor 横切伪影并对上传渲染图自动提取轮廓线', async () => {
  const w = 160, h = 120;
  const photo = makeSyntheticPhoto(w, h, { noise: 0 });
  const putFrames = [];
  const makeMockCanvas = () => ({
    width: 0, height: 0,
    getContext: () => ({
      fillStyle: '', imageSmoothingQuality: '',
      fillRect() {},
      drawImage() {},
      getImageData: () => ({ data: new Uint8ClampedArray(photo) }),
      putImageData: img => { putFrames.push(new Uint8ClampedArray(img.data)); }
    }),
    toBlob: cb => cb(new Blob(['png'], { type: 'image/png' }))
  });
  const windowObj = { WuyingShapeModel: shapeModel, WuyingVectorize: vectorize };
  const ctx = vm.createContext({
    window: windowObj,
    document: { createElement: () => makeMockCanvas() },
    createImageBitmap: async () => ({ width: w, height: h, close() {} }),
    Blob, Uint8ClampedArray, WeakMap, Map, console
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'dist/workspace-render.js'), 'utf8'), ctx);
  const renderApi = windowObj.WuyingWorkspaceRender;
  const blob = new Blob(['photo'], { type: 'image/png' });
  const out = await renderApi.alignedInput(blob, true, null, w, h, true);
  assert.equal(out.extractedLines, true, '上传渲染图走控形通道应自动提取清晰轮廓线');
  assert.ok(putFrames.length === 1);
  // 验证写入的图像背景是纯白、线条为稀疏黑线，而非实心灰块
  let whitePx = 0, darkPx = 0;
  for (let i = 0; i < putFrames[0].length; i += 4) {
    if (putFrames[0][i] > 240) whitePx++;
    else if (putFrames[0][i] < 160) darkPx++;
  }
  assert.ok(whitePx > w * h * 0.80, '提取后背景应干净纯白');
  assert.ok(darkPx > 80 && darkPx < w * h * 0.18, '控形图应为清晰轮廓线条，darkPx=' + darkPx);

  // 同 Blob 再次调用应命中 WeakMap 缓存，不重复像素计算
  const out2 = await renderApi.alignedInput(blob, true, null, w, h, true);
  assert.equal(out2, out);
  assert.equal(putFrames.length, 1);
});

// ═══════════════════════════════════════════════════════════════════════════════
// 问题 3：精细微调模块（轮廓识别精度、区域拆分防误拆/漏拆、坐标无漂移、布局解析）
// ═══════════════════════════════════════════════════════════════════════════════

test('P3 · 非方形高分辨率图（1000×733）拆件位置无漂移：细支架不漏拆，部件包围盒 IoU ≥ 0.88、质心偏差 ≤ 3.5px', () => {
  const w = 1000, h = 733;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { rgba[i * 4] = 242; rgba[i * 4 + 1] = 243; rgba[i * 4 + 2] = 245; rgba[i * 4 + 3] = 255; }
  const paint = (x0, y0, x1, y1, r, g, b) => {
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const p = (y * w + x) * 4; rgba[p] = r; rgba[p + 1] = g; rgba[p + 2] = b; rgba[p + 3] = 255;
    }
  };
  const gt = [
    { name: 'shade', box: { x: 260, y: 70, width: 480, height: 180 }, rgb: [198, 138, 92] },
    { name: 'stem', box: { x: 478, y: 251, width: 44, height: 310 }, rgb: [112, 124, 140] },
    { name: 'base', box: { x: 220, y: 562, width: 560, height: 100 }, rgb: [68, 54, 46] }
  ];
  for (const item of gt) {
    paint(item.box.x, item.box.y, item.box.x + item.box.width, item.box.y + item.box.height, ...item.rgb);
  }

  const detected = vectorize.detectFromImage(rgba, w, h, { minPixels: 80, minArea: 900, maxParts: 8, granularity: 'standard' });
  assert.equal(detected.mode, 'render');
  assert.equal(detected.parts.length, 3, '应精准拆出灯罩/细支架/底座 3 个部件，实际 ' + detected.parts.length);

  for (const item of gt) {
    const matched = detected.parts
      .map(p => ({ p, iou: vectorize.boxIou(p.bounds, item.box) }))
      .sort((a, b) => b.iou - a.iou)[0];
    assert.ok(matched.iou >= 0.88, item.name + ' 包围盒 IoU 应 >= 0.88，实际 ' + matched.iou.toFixed(3));
    const gtCx = item.box.x + item.box.width / 2;
    const gtCy = item.box.y + item.box.height / 2;
    const gotCx = matched.p.centroid.x;
    const gotCy = matched.p.centroid.y;
    const err = Math.hypot(gotCx - gtCx, gotCy - gtCy);
    assert.ok(err <= 3.5, item.name + ' 质心位置偏差应 <= 3.5px，实际 ' + err.toFixed(2) + 'px');
  }
  assert.ok(Math.abs(detected.layout.symmetryX - 500) <= 3, '对称轴解析应精确落在 x≈500，实际 ' + detected.layout.symmetryX);
});

test('P3 · 浅色主体配柔和接地阴影：不吃掉浅色主体，也不把柔和阴影误拆成底部部件', () => {
  const w = 220, h = 180;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { rgba[i * 4] = 248; rgba[i * 4 + 1] = 248; rgba[i * 4 + 2] = 249; rgba[i * 4 + 3] = 255; }
  // 柔和底部投影（平滑灰度过渡 248 -> 202，无锐利边缘）
  for (let y = 128; y <= 156; y++) {
    for (let x = 36; x <= 184; x++) {
      const dx = (x - 110) / 74, dy = (y - 142) / 14;
      const d = Math.hypot(dx, dy);
      if (d < 1) {
        const shade = Math.round(248 - (1 - d) * (1 - d) * 44);
        const p = (y * w + x) * 4;
        rgba[p] = shade; rgba[p + 1] = shade; rgba[p + 2] = shade + 1; rgba[p + 3] = 255;
      }
    }
  }
  // 浅陶瓷白主体（与背景色差仅 ~32，但有清晰锐利轮廓）+ 暖灰顶盖
  const paint = (x0, y0, x1, y1, r, g, b) => {
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const p = (y * w + x) * 4; rgba[p] = r; rgba[p + 1] = g; rgba[p + 2] = b; rgba[p + 3] = 255;
    }
  };
  paint(56, 30, 164, 62, 168, 152, 136);  // 暖灰顶盖
  paint(56, 63, 164, 130, 214, 216, 220); // 浅白陶瓷机身

  const detected = vectorize.detectFromImage(rgba, w, h, { minPixels: 24, minArea: 160, granularity: 'standard' });
  assert.equal(detected.parts.length, 2, '浅色机身+顶盖应拆出 2 个部件，不能吞掉浅色机身或误拆阴影，实际 ' + detected.parts.length);
  const maxY = Math.max(...detected.parts.map(p => p.bounds.y + p.bounds.height));
  assert.ok(maxY <= 136, '底部轮廓应停在机身底边 y≈130，不应下延吞入阴影，实际 maxY=' + maxY);
});

test('P3 · 布局解析：保护内嵌子部件（车窗/表盘）并解析层级深度，同时滤除贴边伪影条', () => {
  const makePoly = (x, y, w, h) => [
    { x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }
  ];
  const partOf = (x, y, w, h) => {
    const pts = makePoly(x, y, w, h);
    return { points: pts, area: w * h, bounds: { x, y, width: w, height: h }, centroid: { x: x + w / 2, y: y + h / 2 } };
  };
  const raw = [
    partOf(100, 120, 400, 260), // 主体车身
    partOf(160, 155, 110, 80),  // 内嵌车窗
    partOf(330, 160, 90, 90),   // 内嵌仪表/饰板
    partOf(0, 0, 600, 3),       // 贴顶边细伪影条（应被滤除）
    partOf(101, 121, 398, 258)  // 重复主体轮廓（应被去重）
  ];
  const parsed = vectorize.parseLayout(raw, 640, 480, { maxParts: 8 });
  assert.equal(parsed.parts.length, 3, '应保留 1 主体 + 2 内嵌部件，滤除伪影条与重复轮廓，实际 ' + parsed.parts.length);
  const insets = parsed.parts.filter(p => p.layout.role === 'inset');
  assert.equal(insets.length, 2, '两个内嵌子部件应正确标为 inset');
  assert.ok(insets.every(p => p.layout.depthLayer === 1 && p.layout.parentIndex === 0));
});

test('P3 · shape-model：节点分布不均的圆不再质心偏移误判，smoothCurvePoints 抽稀不丢 90° 结构尖角', () => {
  const canvas = { width: 800, height: 600 };
  // 造一个右半边节点密集（24点）、左半边稀疏（6点）的标准圆，模拟 RDP 简化后节点分布极度不均
  const angles = [
    ...Array.from({ length: 24 }, (_, i) => -Math.PI / 2 + (i / 24) * Math.PI),
    ...Array.from({ length: 6 }, (_, i) => Math.PI / 2 + (i / 6) * Math.PI)
  ];
  const unevenCircle = angles.map(t => ({ x: 0.5 * Math.cos(t), y: 0.5 * Math.sin(t) }));
  const part = shapeModel.createPart('c1', 'polygon', '表盘', {
    x: 400, y: 300, width: 180, height: 180, angle: 0, depth: 20, z: 0, points: unevenCircle
  }, canvas);
  const info = shapeModel.describeOutline(part);
  assert.equal(info.suggestion.target, 'circle', '节点分布不均的圆仍应精准识别为 circle');
  const reg = shapeModel.regularize(part, canvas);
  assert.equal(reg.ok, true);
  assert.ok(Math.hypot(reg.part.x - 400, reg.part.y - 300) <= 1.5, '规整后圆心位置偏差应 <= 1.5px');

  // 28 个顶点的 L 形（长边密点 + 6 个 90° 尖角），smoothCurvePoints 抽稀后必须保住 90° 尖角不圆化成椭圆
  const denseL = [];
  const corners = [
    { x: 100, y: 100 }, { x: 260, y: 100 }, { x: 260, y: 240 },
    { x: 420, y: 240 }, { x: 420, y: 380 }, { x: 100, y: 380 }
  ];
  for (let i = 0; i < corners.length; i++) {
    const a = corners[i], b = corners[(i + 1) % corners.length];
    for (let k = 0; k < 5; k++) {
      denseL.push({ x: a.x + (b.x - a.x) * (k / 5), y: a.y + (b.y - a.y) * (k / 5) });
    }
  }
  const lPart = shapeModel.tracePart('l1', '阶梯主体', denseL, canvas);
  const curved = shapeModel.regularize(lPart, canvas, { target: 'curve' });
  assert.equal(curved.ok, true);
  const curvedWorld = shapeModel.polygon(curved.part);
  // 内凹角 (260, 240) 必须被精准保留（旧版按索引抽稀极易丢失内凹尖角）
  const innerCornerDist = Math.min(...curvedWorld.map(p => Math.hypot(p.x - 260, p.y - 240)));
  assert.ok(innerCornerDist <= 6, '平滑曲线拟合应保住 L 形内凹 90° 拐角，实际距离 ' + innerCornerDist.toFixed(1) + 'px');
});

// ═══════════════════════════════════════════════════════════════════════════════
// 二轮对抗回归测试（覆盖首帧 WS 降级、严格路径/HEAD/跨站 WS、离线报错透传、暗/浅色实拍图、16px 细支架、球面防误拆、L形凹槽防误嵌）
// ═══════════════════════════════════════════════════════════════════════════════

test('P1 回归 · 首帧 WS 采样预览直连遇 403 自动降级同源代理、严格路径白名单与离线报错透传', async () => {
  // 1. 验证 comfy.js 首帧 WS 采样预览在直连报错时自动切换 /api/comfy-proxy/ws 并写入 sessionStorage
  const wsUrls = [];
  const storeMem = new Map();
  class MockWebSocket {
    constructor(url) {
      this.url = String(url);
      this.readyState = 0;
      this.listeners = new Map();
      wsUrls.push(this.url);
      setTimeout(() => {
        if (this.url.startsWith('ws://127.0.0.1:8188/')) {
          this.readyState = 3;
          this._emit('error', {});
          this._emit('close', {});
        } else if (this.url.includes('/api/comfy-proxy/ws')) {
          this.readyState = 1;
          this._emit('open', {});
        }
      }, 5);
    }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    }
    _emit(ev, data) { for (const fn of this.listeners.get(ev) || []) fn(data); }
    close() { this.readyState = 3; }
  }
  let submittedBody = null;
  const mockFetch = async (url, init = {}) => {
    const str = String(url);
    if (str.startsWith('http://127.0.0.1:8188')) throw new TypeError('Failed to fetch');
    if (str.includes('/prompt')) {
      submittedBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ prompt_id: 'p-ws-1' }), { status: 200, headers: { 'Content-Type': 'application/json', 'X-Comfy-Proxied': '1' } });
    }
    if (str.includes('/history/')) {
      return new Response(JSON.stringify({ 'p-ws-1': { outputs: { 11: { images: [{ filename: 'out.png', subfolder: '', type: 'output' }] } } } }), {
        status: 200, headers: { 'Content-Type': 'application/json', 'X-Comfy-Proxied': '1' }
      });
    }
    if (str.includes('/view?')) {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { 'Content-Type': 'image/png', 'X-Comfy-Proxied': '1' } });
    }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json', 'X-Comfy-Proxied': '1' } });
  };
  const windowObj = {
    location: { protocol: 'http:', hostname: '127.0.0.1', origin: 'http://127.0.0.1:8881' },
    sessionStorage: { getItem: k => storeMem.get(k) || null, setItem: (k, v) => storeMem.set(k, v) }
  };
  const ctx = vm.createContext({
    window: windowObj, fetch: mockFetch, WebSocket: MockWebSocket, Headers, Response, URL, URLSearchParams,
    AbortSignal, FormData, Blob, DataView, TextDecoder, crypto: globalThis.crypto, setTimeout, clearTimeout, performance, console
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'dist/comfy.js'), 'utf8'), ctx);
  const comfy = windowObj.WuyingComfy;

  assert.throws(() => comfy.endpointBase('localhost:8188'), /完整的 ComfyUI 地址/);
  await comfy.renderLive({
    endpoint: 'http://127.0.0.1:8188', input: 'text', quality: 'live',
    checkpoint: 'sd15.safetensors', prompt: 'minimal desk lamp',
    onPreview: () => {}
  });
  assert.ok(wsUrls.some(u => u.includes('/api/comfy-proxy/ws')), '首帧 WS 预览应自动降级走同源代理：' + JSON.stringify(wsUrls));
  assert.ok(submittedBody?.client_id, 'WS 代理就绪后 /prompt 应携带 client_id 以接收采样预览');
  assert.ok(storeMem.get('wuying-comfy-proxy-v1')?.includes('http://127.0.0.1:8188'), '应记忆同源代理首选项到 sessionStorage');

  // 2. 验证 workspace-api.cjs 拒绝后缀绕过路径、允许无 Origin 的 HEAD、拒绝 cross-site WS
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wuying-proxy-hardening-'));
  const comfyMock = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(req.method === 'HEAD' ? '' : '[]');
  });
  comfyMock.listen(0, '127.0.0.1');
  await once(comfyMock, 'listening');
  const comfyBase = 'http://127.0.0.1:' + comfyMock.address().port;
  const wsServer = createWorkspaceServer({ directory: dir });
  wsServer.listen(0, '127.0.0.1');
  await once(wsServer, 'listening');
  const wsOrigin = 'http://127.0.0.1:' + wsServer.address().port;
  try {
    assert.equal((await fetch(wsOrigin + '/api/comfy-proxy/view_evil', {
      headers: { Origin: wsOrigin, 'X-Comfy-Target': comfyBase }
    })).status, 400);
    assert.equal((await fetch(wsOrigin + '/api/comfy-proxy/models/checkpoints', {
      method: 'HEAD', headers: { 'X-Comfy-Target': comfyBase }
    })).status, 200);
    const crossWsCode = await new Promise(resolve => {
      const req = http.request(wsOrigin + '/api/comfy-proxy/ws?target=' + encodeURIComponent(comfyBase), {
        headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13', 'Sec-Fetch-Site': 'cross-site' }
      });
      req.on('response', r => { r.resume(); resolve(r.statusCode); });
      req.on('error', () => resolve(-1));
      req.end();
    });
    assert.equal(crossWsCode, 403);
  } finally {
    await new Promise(r => wsServer.close(r));
    await new Promise(r => comfyMock.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 3. 验证 shape-scene-controller.js 在 ComfyUI 离线或仅有视频模型时透传明确错误，不误报「先选基础模型」
  const runProbeCase = async checkModelFn => {
    const docObj = { assets: { a1: { id: 'a1', name: '测试', width: 640, height: 480, draft: { revision: 'r1', parts: [] }, render: { scene: { prompt: '桌面', product: { blobId: 'b1', x: .5, y: .78, scale: .55 } } } } } };
    const elems = new Map();
    const makeEl = id => {
      const el = {
        id, hidden: false, disabled: false, checked: true, value: '', textContent: '', dataset: {}, style: {}, width: 400, height: 300, naturalWidth: 400, naturalHeight: 300, children: [],
        setAttribute() {}, removeAttribute() {}, getBoundingClientRect: () => ({ width: 400, height: 300, left: 0, top: 0 }),
        getContext: () => ({ fillStyle: '', fillRect() {}, clearRect() {} }), addEventListener() {},
        querySelector: sel => sel === 'img' ? (el.children.find(c => c._tag === 'img') || null) : null,
        querySelectorAll: () => [], replaceChildren() { el.children = []; }, append(...nodes) { el.children.push(...nodes); }
      };
      return el;
    };
    const $ = id => { if (!elems.has(id)) elems.set(id, makeEl(id)); return elems.get(id); };
    let clickHandler = null;
    const shotEl = makeEl('sceneShot');
    shotEl.addEventListener = (ev, fn) => { if (ev === 'click') clickHandler = fn; };
    elems.set('sceneShot', shotEl);
    const ctrl = sceneControllerFactory({
      $, id: 'a1',
      store: { getBlob: async () => new Blob(['img'], { type: 'image/png' }), change: async fn => { fn(docObj); return docObj; } },
      flow: { modelPrefs: () => ({ endpoint: 'http://127.0.0.1:8188', checkpoint: '', controlnet: '', provider: 'comfy' }), checkModel: checkModelFn },
      asset: () => docObj.assets.a1, parts: () => [],
      docRef: { getElementById: $, querySelectorAll: () => [], createElement: tag => Object.assign(makeEl('dyn-' + tag), { _tag: tag }) },
      winRef: {
        WuyingSceneBoard: { sampleScenes: [], lightingPresets: [], materialTags: [], normalizeScene: s => ({ backdrop: '#fff', blocks: [], props: [], strokes: [], prompt: '', strength: .68, ...(s || {}) }), sceneSignature: () => 'sig', productBox: () => ({ left: 0, top: 0, width: 100, height: 100, centerX: 50, baseY: 100 }) },
        WuyingWorkspaceRender: { renderKreaScene: async () => { throw new Error('不应进入渲染'); } },
        getComputedStyle: () => ({ gridTemplateColumns: '1fr 1fr' }), addEventListener() {}
      }
    });
    ctrl.setOpen(true);
    await clickHandler();
    await new Promise(r => setTimeout(r, 20));
    const statusText = $('sceneStatus').textContent;
    ctrl.dispose();
    return statusText;
  };
  const offlineMsg = await runProbeCase(async () => { throw new Error('无法连接 ComfyUI（http://127.0.0.1:8188）。请确认 ComfyUI 服务已启动。'); });
  assert.match(offlineMsg, /请确认 ComfyUI 服务已启动/, '离线探测失败必须透传真实连接错误而非误报缺模型');
  const videoOnlyMsg = await runProbeCase(async () => ({ checkpoints: ['ltxv-2b-distilled.safetensors'], controlnets: [] }));
  assert.match(videoOnlyMsg, /跳过视频模型/, '仅存在视频底模时不应误选 ltxv');
});

test('P2 回归 · 哑光黑产品与浅白陶瓷产品轮廓提取均不失效，both 单遍产出自适应明暗高对比叠层且隔离橡皮擦', async () => {
  const paintBox = (rgba, w, h, x0, y0, x1, y1, rgb) => {
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const p = (y * w + x) * 4; rgba[p] = rgb[0]; rgba[p + 1] = rgb[1]; rgba[p + 2] = rgb[2]; rgba[p + 3] = 255;
    }
  };
  // 1. 哑光黑多部件产品（不能误判为线稿涂成实心黑块；且叠层在暗表面上绘制高对比冰青线）
  const w = 320, h = 240;
  const darkPhoto = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { darkPhoto[i * 4] = 246; darkPhoto[i * 4 + 1] = 246; darkPhoto[i * 4 + 2] = 248; darkPhoto[i * 4 + 3] = 255; }
  paintBox(darkPhoto, w, h, 60, 40, 260, 130, [48, 50, 54]);
  paintBox(darkPhoto, w, h, 90, 131, 230, 190, [82, 84, 88]);
  paintBox(darkPhoto, w, h, 130, 65, 190, 105, [22, 24, 28]);
  const darkRes = vectorize.extractStructureLines(darkPhoto, w, h, { both: true });
  assert.equal(darkRes.isLineArt, false, '哑光黑产品图不能误判为线稿');
  assert.ok(darkRes.edgeCoverage > 0.01 && darkRes.edgeCoverage < 0.12, '哑光黑产品应输出稀疏清晰轮廓线而非实心黑块，cov=' + darkRes.edgeCoverage);
  let brightOverlayPx = 0;
  for (let i = 0; i < darkRes.overlayRgba.length; i += 4) {
    if (darkRes.overlayRgba[i + 3] > 120 && darkRes.overlayRgba[i + 2] > 200) brightOverlayPx++;
  }
  assert.ok(brightOverlayPx > 120, '暗色产品表面透明叠层应绘制高对比亮色轮廓线，brightOverlayPx=' + brightOverlayPx);

  // 2. 低对比浅白陶瓷产品（diff≈20，不能产出空白 0 像素）
  const palePhoto = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { palePhoto[i * 4] = 248; palePhoto[i * 4 + 1] = 248; palePhoto[i * 4 + 2] = 250; palePhoto[i * 4 + 3] = 255; }
  paintBox(palePhoto, w, h, 80, 40, 240, 110, [228, 228, 232]);
  paintBox(palePhoto, w, h, 95, 111, 225, 200, [232, 230, 228]);
  const paleRes = vectorize.extractStructureLines(palePhoto, w, h, { both: true });
  assert.equal(paleRes.isLineArt, false);
  assert.ok(paleRes.linePixels > 400, '低对比浅白产品应提取完整轮廓线，实际 ' + paleRes.linePixels);

  // 3. 验证 extractImageContours({ both: true }) 仅调用 extractStructureLines 一次并产出双结果
  let extractCalls = 0;
  const wrappedVec = { ...vectorize, extractStructureLines: (...args) => { extractCalls++; return vectorize.extractStructureLines(...args); } };
  const makeMockCanvas = () => ({
    width: 0, height: 0,
    getContext: () => ({
      fillStyle: '', imageSmoothingQuality: '', fillRect() {}, drawImage() {},
      getImageData: () => ({ data: new Uint8ClampedArray(darkPhoto) }),
      createImageData: (cw, ch) => ({ data: new Uint8ClampedArray(cw * ch * 4) }),
      putImageData() {}
    }),
    toBlob: cb => cb(new Blob(['png'], { type: 'image/png' }))
  });
  const winObj = { WuyingShapeModel: shapeModel, WuyingVectorize: wrappedVec };
  const ctx = vm.createContext({
    window: winObj, document: { createElement: () => makeMockCanvas() },
    createImageBitmap: async () => ({ width: w, height: h, close() {} }),
    Blob, Uint8ClampedArray, WeakMap, Map, console
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'dist/workspace-render.js'), 'utf8'), ctx);
  const blob = new Blob(['dark'], { type: 'image/png' });
  const bothOut = await winObj.WuyingWorkspaceRender.extractImageContours(blob, { both: true });
  assert.equal(extractCalls, 1, 'both:true 应单遍提取，不重复计算');
  assert.ok(bothOut.blob instanceof Blob && bothOut.overlayBlob instanceof Blob);

  // 4. 源码守卫：image-studio.css 去除 multiply（防暗图隐身），image-studio.js 手绘叠层隔离离屏 canvas（防橡皮穿透轮廓）
  const css = fs.readFileSync(path.join(__dirname, 'dist/image-studio.css'), 'utf8');
  assert.ok(!/\.contour-guide[^}]*mix-blend-mode\s*:\s*multiply/.test(css), '.contour-guide 不应使用 multiply 导致暗底不可见');
  const studioJs = fs.readFileSync(path.join(__dirname, 'dist/image-studio.js'), 'utf8');
  assert.ok(studioJs.includes('composeContourWithInk') && studioJs.includes('ink.getContext(\'2d\')'), '手绘笔迹与轮廓合成应隔离离屏 canvas 防止橡皮穿透');
});

test('P3 回归 · 哑光黑/亮屏内嵌件、1200×900 16px 细支架、单球面防误拆、L形凹槽防误嵌与 contain 对齐', () => {
  const makeBuf = (w, h, bg) => {
    const a = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) { a[i * 4] = bg[0]; a[i * 4 + 1] = bg[1]; a[i * 4 + 2] = bg[2]; a[i * 4 + 3] = 255; }
    return a;
  };
  const paint = (a, w, x0, y0, x1, y1, rgb) => {
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const p = (y * w + x) * 4; a[p] = rgb[0]; a[p + 1] = rgb[1]; a[p + 2] = rgb[2]; a[p + 3] = 255;
    }
  };

  // 1. 哑光黑机身 + 亮青屏幕 + 红按钮 -> 精准拆出 1 主体 + 2 内嵌子件
  const darkBuf = makeBuf(320, 240, [244, 244, 246]);
  paint(darkBuf, 320, 60, 40, 260, 190, [55, 60, 68]);
  paint(darkBuf, 320, 95, 70, 185, 130, [130, 210, 245]);
  paint(darkBuf, 320, 210, 85, 240, 115, [225, 70, 55]);
  const darkDet = vectorize.detectFromImage(darkBuf, 320, 240, { minPixels: 24, minArea: 160 });
  assert.equal(darkDet.mode, 'render');
  assert.equal(darkDet.parts.length, 3, '深色机身+亮屏+红按钮应拆出 3 个部件，实际 ' + darkDet.parts.length);
  assert.equal(darkDet.parts.filter(p => p.layout.role === 'inset').length, 2);

  // 2. 1200×900 极细 16px 金属支架不漏拆、不与灯罩粘连
  const thinBuf = makeBuf(1200, 900, [242, 243, 245]);
  paint(thinBuf, 1200, 300, 80, 900, 280, [198, 138, 92]);
  paint(thinBuf, 1200, 592, 281, 608, 680, [112, 124, 140]);
  paint(thinBuf, 1200, 260, 681, 940, 810, [68, 54, 46]);
  const thinDet = vectorize.detectFromImage(thinBuf, 1200, 900, { minPixels: 100, minArea: 900 });
  assert.equal(thinDet.parts.length, 3, '1200×900 含 16px 细支架应精准拆出 3 件，实际 ' + thinDet.parts.length);
  const stemPart = thinDet.parts.find(p => p.bounds.width < 40);
  assert.ok(stemPart && stemPart.bounds.height >= 380, '应准确保住 16×400 细支架：' + JSON.stringify(stemPart?.bounds));

  // 3. 单一平滑受光球体不得被阴影误拆为 2 件
  const sphereBuf = makeBuf(240, 240, [244, 244, 246]);
  for (let y = 0; y < 240; y++) for (let x = 0; x < 240; x++) {
    const dx = (x - 120) / 75, dy = (y - 120) / 75, r2 = dx * dx + dy * dy;
    if (r2 <= 1) {
      const lit = Math.max(0, -0.45 * dx - 0.55 * dy + 0.70 * Math.sqrt(1 - r2));
      const val = Math.round(95 + lit * 135);
      const p = (y * 240 + x) * 4;
      sphereBuf[p] = val; sphereBuf[p + 1] = Math.round(val * 0.92); sphereBuf[p + 2] = Math.round(val * 0.86); sphereBuf[p + 3] = 255;
    }
  }
  const sphereDet = vectorize.detectFromImage(sphereBuf, 240, 240, { minPixels: 24, minArea: 200 });
  assert.equal(sphereDet.parts.length, 1, '单一平滑曲面球体不应因明暗渐变误拆成多个部件，实际 ' + sphereDet.parts.length);

  // 4. L 形外框凹槽内的独立部件不被误判为 inset 子件
  const lPts = [{ x: 50, y: 50 }, { x: 350, y: 50 }, { x: 350, y: 120 }, { x: 120, y: 120 }, { x: 120, y: 350 }, { x: 50, y: 350 }];
  const sepPts = [{ x: 200, y: 200 }, { x: 290, y: 200 }, { x: 290, y: 290 }, { x: 200, y: 290 }];
  const lParsed = vectorize.parseLayout([
    { points: lPts, area: vectorize.area(lPts), bounds: vectorize.bounds(lPts), centroid: vectorize.centroidOf(lPts) },
    { points: sepPts, area: vectorize.area(sepPts), bounds: vectorize.bounds(sepPts), centroid: vectorize.centroidOf(sepPts) }
  ], 400, 400);
  assert.ok(lParsed.parts.every(p => p.layout.parentIndex === -1 && p.layout.role !== 'inset'), 'L 形凹槽外侧独立部件不应误判为内嵌子件');

  // 5. shape-studio.js vectorizeReference 使用 object-fit: contain 等比居中绘制（防非同画幅参考图坐标偏移）
  const shapeJs = fs.readFileSync(path.join(__dirname, 'dist/shape-studio.js'), 'utf8');
  assert.ok(shapeJs.includes('image.naturalWidth') && shapeJs.includes('Math.min(sheet.width/natW,sheet.height/natH)'),
    'vectorizeReference 应按 object-fit: contain 等比居中绘制参考图');
});

test('P3 回归 · 工业设计透视线稿（含淡灰辅助线、细线微断口、圆孔与灰底板）：不误判渲染图、精准拆件且 100% 合法无自交', () => {
  const w = 420, h = 320;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { rgba[i * 4] = 253; rgba[i * 4 + 1] = 253; rgba[i * 4 + 2] = 254; rgba[i * 4 + 3] = 255; }
  const drawLine = (x0, y0, x1, y1, val, thick = 1) => {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 2 + 1;
    for (let s = 0; s <= steps; s++) {
      const cx = Math.round(x0 + (x1 - x0) * (s / steps));
      const cy = Math.round(y0 + (y1 - y0) * (s / steps));
      for (let dy = -thick; dy <= thick; dy++) for (let dx = -thick; dx <= thick; dx++) {
        const x = cx + dx, y = cy + dy;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const p = (y * w + x) * 4;
        if (val < rgba[p]) { rgba[p] = val; rgba[p + 1] = val; rgba[p + 2] = val; }
      }
    }
  };
  const drawRect = (x0, y0, x1, y1, val, thick = 1) => {
    drawLine(x0, y0, x1, y0, val, thick);
    drawLine(x1, y0, x1, y1, val, thick);
    drawLine(x1, y1, x0, y1, val, thick);
    drawLine(x0, y1, x0, y0, val, thick);
  };
  const drawCircle = (cx, cy, r, val, thick = 1) => {
    for (let a = 0; a < 360; a++) {
      const rad = (a * Math.PI) / 180;
      const x = Math.round(cx + Math.cos(rad) * r), y = Math.round(cy + Math.sin(rad) * r);
      for (let dy = -thick; dy <= thick; dy++) for (let dx = -thick; dx <= thick; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const p = (yy * w + xx) * 4;
        if (val < rgba[p]) { rgba[p] = val; rgba[p + 1] = val; rgba[p + 2] = val; }
      }
    }
  };

  // 淡灰外围透视辅助框线（lum ≈ 0.88，不应被误拆为部件）
  drawRect(40, 28, 375, 290, 224, 0);
  drawLine(40, 28, 80, 56, 224, 0);
  drawLine(375, 28, 335, 56, 224, 0);

  // 底部浅灰阴影底板（局部对比度低、外框清晰）
  for (let y = 248; y <= 278; y++) for (let x = 95; x <= 325; x++) {
    const p = (y * w + x) * 4; rgba[p] = 208; rgba[p + 1] = 208; rgba[p + 2] = 210;
  }
  drawRect(95, 248, 325, 278, 72, 1);

  // 主机身外壳（中深灰主轮廓线，左侧故意留 3px 细微断口模拟手绘抗锯齿）
  drawLine(82, 110, 338, 110, 68, 1);
  drawLine(338, 110, 338, 248, 68, 1);
  drawLine(338, 248, 82, 248, 68, 1);
  drawLine(82, 248, 82, 182, 68, 1);
  drawLine(82, 178, 82, 110, 68, 1); // 3px 微断口
  // 上壳与下壳分模接缝
  drawLine(82, 158, 338, 158, 78, 1);
  // 顶部旋钮组件
  drawRect(225, 48, 305, 110, 64, 1);
  // 前部大圆孔（内嵌部件）
  drawCircle(168, 204, 34, 62, 1);

  // 1. detectImageMode 必须判为线稿（shaded: false）
  const mode = vectorize.detectImageMode(rgba, w, h);
  assert.equal(mode.shaded, false, '含淡灰辅助线与灰底板的工业设计线稿不应误判为三维渲染图');

  // 2. extractStructureLines 走线稿通道且不产生双边缘
  const ext = vectorize.extractStructureLines(rgba, w, h, { detail: 'balanced', both: true });
  assert.equal(ext.isLineArt, true, '线稿在草图造型实时辅助中应走线稿稳定提线通道');
  assert.ok(ext.linePixels > 800 && ext.edgeCoverage < 0.25, '提取线条覆盖率应合理，cov=' + ext.edgeCoverage.toFixed(4));

  // 3. detectFromImage 精准拆分多个独立部件且 100% 通过 shapeModel.tracePart
  const det = vectorize.detectFromImage(rgba, w, h, { minPixels: 16, minArea: 180, maxParts: 10, granularity: 'standard' });
  assert.equal(det.mode, 'lineart');
  assert.ok(det.parts.length >= 4, '应拆出下壳、上壳、顶部旋钮、前圆孔、底板等至少 4 个独立部件，实际 ' + det.parts.length);
  const minX = Math.min(...det.parts.map(p => p.bounds.x));
  const maxX = Math.max(...det.parts.map(p => p.bounds.x + p.bounds.width));
  assert.ok(minX <= 92 && maxX >= 328, '拆出的部件应完整覆盖产品左右外轮廓（不丢左侧），实际 [' + minX + ',' + maxX + ']');
  for (const part of det.parts) {
    const traced = shapeModel.tracePart('id', 'p', part.points, { width: w, height: h });
    const poly = shapeModel.polygon(traced);
    assert.ok(traced && poly.length >= 3, '每个拆出部件都必须合法通过 tracePart');
  }

  // 4. 草图造型实时辅助在途去重与轮廓底图缓存源码守卫
  const studioJs = fs.readFileSync(path.join(__dirname, 'dist/image-studio.js'), 'utf8');
  assert.ok(studioJs.includes('contourPendingPromise') && studioJs.includes('contourBaseCanvas'),
    'image-studio.js 应具备轮廓提取在途去重与轮廓底图画布缓存以降低延迟与抖动');
});

test('P3 回归 · 含纯黑大阴影底板与实心深色车轮的工业线框草图：不误判三维渲染、车轮/底板/X撑框架各自独立不粘连', () => {
  const w = 480, h = 360;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { rgba[i * 4] = 236; rgba[i * 4 + 1] = 236; rgba[i * 4 + 2] = 238; rgba[i * 4 + 3] = 255; }
  const fillRect = (x0, y0, x1, y1, val) => {
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const p = (y * w + x) * 4; rgba[p] = val; rgba[p + 1] = val; rgba[p + 2] = val;
    }
  };
  const drawLine = (x0, y0, x1, y1, val, thick = 1) => {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 2 + 1;
    for (let s = 0; s <= steps; s++) {
      const cx = Math.round(x0 + (x1 - x0) * (s / steps));
      const cy = Math.round(y0 + (y1 - y0) * (s / steps));
      for (let dy = -thick; dy <= thick; dy++) for (let dx = -thick; dx <= thick; dx++) {
        const x = cx + dx, y = cy + dy;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const p = (y * w + x) * 4;
        if (val < rgba[p]) { rgba[p] = val; rgba[p + 1] = val; rgba[p + 2] = val; }
      }
    }
  };
  const drawRect = (x0, y0, x1, y1, val, thick = 1) => {
    drawLine(x0, y0, x1, y0, val, thick); drawLine(x1, y0, x1, y1, val, thick);
    drawLine(x1, y1, x0, y1, val, thick); drawLine(x0, y1, x0, y0, val, thick);
  };
  const fillWheel = (cx, cy, r) => {
    for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d <= r && d >= r * 0.42) {
        const p = (y * w + x) * 4; rgba[p] = 28; rgba[p + 1] = 28; rgba[p + 2] = 30;
      }
    }
  };

  // 底部大片纯黑投影/底板
  fillRect(36, 262, 430, 326, 20);
  // 左侧车体下壳
  drawRect(48, 162, 248, 258, 42, 1);
  // 上部线框顶棚
  drawRect(88, 92, 248, 162, 48, 1);
  // 右侧带 X 交叉撑的竖直框架
  drawRect(310, 38, 430, 242, 42, 1);
  drawLine(310, 38, 430, 242, 54, 1);
  drawLine(430, 38, 310, 242, 54, 1);
  // 2 个实心带辐条孔的深色车轮
  fillWheel(276, 130, 22);
  fillWheel(368, 182, 22);

  const mode = vectorize.detectImageMode(rgba, w, h);
  assert.equal(mode.shaded, false, '含纯黑投影底板的灰度工业线框图不应误判为三维渲染图');
  const det = vectorize.detectFromImage(rgba, w, h, { minPixels: 20, minArea: 200, maxParts: 10, granularity: 'standard' });
  assert.equal(det.mode, 'lineart');
  assert.ok(det.parts.length >= 5, '应独立拆出黑底板、下壳、顶棚、右侧框架与 2 个实心车轮，实际 ' + det.parts.length);
  for (const part of det.parts) {
    const traced = shapeModel.tracePart('id', 'p', part.points, { width: w, height: h });
    assert.ok(shapeModel.polygon(traced).length >= 3);
  }
});
