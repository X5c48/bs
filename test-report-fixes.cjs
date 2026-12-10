// 针对《物映_测试总报告_2026-11-30.md》全部修复项的回归测试。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const distDir = path.join(__dirname, 'dist');
const readDist = name => fs.readFileSync(path.join(distDir, name), 'utf8');

test('G-5: angle-sphere 方位角规范化到 [-180, 180] 并带语义标签', () => {
  const window = {};
  vm.runInNewContext(readDist('angle-sphere.js'), { window });
  const sphere = window.WuyingAngleSphere;
  assert.equal(sphere.signedAzimuth(298), -62);
  assert.equal(sphere.signedAzimuth(0), 0);
  assert.equal(sphere.signedAzimuth(180), 180);
  assert.equal(sphere.signedAzimuth(45), 45);
  assert.equal(sphere.signedAzimuth(359), -1);

  const r1 = sphere.formatReadout(298, 0);
  assert.ok(!r1.includes('298'), '不应出现 298° 原始读数');
  assert.match(r1, /-62°/);
  assert.match(r1, /左前|左侧/);

  const r2 = sphere.formatReadout(45, 20);
  assert.match(r2, /右前/);
  assert.match(r2, /\+45°/);
  assert.match(r2, /\+20°/);
});

test('S-5 & S-7: project-store 自动去重项目名并持久化 flowBrief', () => {
  const storeMap = new Map();
  const localStorage = {
    get length() { return storeMap.size; },
    key(i) { return [...storeMap.keys()][i] ?? null; },
    getItem(k) { return storeMap.has(k) ? storeMap.get(k) : null; },
    setItem(k, v) { storeMap.set(k, String(v)); },
    removeItem(k) { storeMap.delete(k); }
  };
  let seq = 0;
  const crypto = { randomUUID: () => `10000000-0000-4000-8000-${String(++seq).padStart(12, '0')}` };
  const sandbox = { localStorage, crypto, URL, URLSearchParams };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(readDist('project-store.js'), sandbox);
  const projects = sandbox.WuyingProjects;

  const p1 = projects.create('未命名项目');
  const p2 = projects.create('未命名项目');
  const p3 = projects.create('未命名项目');
  assert.equal(p1.name, '未命名项目');
  assert.equal(p2.name, '未命名项目 2');
  assert.equal(p3.name, '未命名项目 3');

  const pBrief = projects.create('台灯方案', { flowBrief: { category: '灯具', text: '极简圆角台灯' } });
  assert.deepEqual({ ...projects.get(pBrief.id).flowBrief }, { category: '灯具', text: '极简圆角台灯' });
  projects.update(pBrief.id, { flowBrief: { category: '灯具', text: '金属质感台灯' } });
  assert.deepEqual({ ...projects.get(pBrief.id).flowBrief }, { category: '灯具', text: '金属质感台灯' });
  projects.update(pBrief.id, { flowBrief: null });
  assert.equal(projects.get(pBrief.id).flowBrief, undefined);
});

test('S-9: comfy.js 在服务端 hang 时按 timeoutMs 超时进入失败态', async () => {
  const hungFetch = (_url, init) => new Promise((_resolve, reject) => {
    const keepalive = setTimeout(() => reject(new Error('hungFetch guard timeout')), 5000);
    init?.signal?.addEventListener('abort', () => {
      clearTimeout(keepalive);
      reject(init.signal.reason || Object.assign(new Error('aborted'), { name: 'AbortError' }));
    }, { once: true });
  });
  const window = {};
  const sandbox = {
    window, fetch: hungFetch, URL, URLSearchParams, Headers, FormData, Blob, AbortSignal, AbortController,
    crypto: globalThis.crypto, setTimeout, clearTimeout
  };
  vm.runInNewContext(readDist('comfy.js'), sandbox);
  const comfy = window.WuyingComfy;
  const pngBlob = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' });

  await assert.rejects(
    comfy.renderLive({
      endpoint: 'http://127.0.0.1:8188',
      input: 'sketch',
      quality: 'live',
      checkpoint: 'sd15.safetensors',
      prompt: 'desk lamp',
      sourceImage: pngBlob,
      timeoutMs: 120
    }),
    /超时/
  );
});

test('S-2: vectorize.js 对三段分离手绘细笔迹兜底拆分不再返回 0 部件', () => {
  const vec = require('./dist/vectorize.js');
  const w = 240, h = 240;
  const rgba = new Uint8ClampedArray(w * h * 4);
  rgba.fill(255); // 纯白底

  const drawRect = (x0, y0, x1, y1) => {
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const p = (y * w + x) * 4;
        rgba[p] = 20; rgba[p + 1] = 20; rgba[p + 2] = 20; rgba[p + 3] = 255;
      }
    }
  };
  // 三段互不相连的细线条（模拟台灯：灯罩横线、灯臂竖线、底座横线）
  drawRect(70, 30, 170, 33);   // 灯罩
  drawRect(118, 70, 121, 155); // 灯臂
  drawRect(60, 195, 180, 198); // 底座

  const res = vec.detectFromImage(rgba, w, h, { minPixels: 30, minArea: 400, maxParts: 10, granularity: 'standard' });
  assert.ok(res.parts.length >= 3, `期望拆出至少 3 个分离部件，实际 ${res.parts.length}`);
});

test('S-2 混合草图: 1024x768 闭合灯罩 + 开放灯臂 + 闭合底座完整拆出 3 部件', () => {
  const vec = require('./dist/vectorize.js');
  const w = 1024, h = 768;
  const rgba = new Uint8ClampedArray(w * h * 4).fill(255);
  const stroke = (x0, y0, x1, y1, r = 2) => {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
    for (let i = 0; i <= steps; i++) {
      const cx = Math.round(x0 + (x1 - x0) * i / steps);
      const cy = Math.round(y0 + (y1 - y0) * i / steps);
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (dx * dx + dy * dy > r * r) continue;
          const x = cx + dx, y = cy + dy;
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          const p = (y * w + x) * 4;
          rgba[p] = rgba[p + 1] = rgba[p + 2] = 20; rgba[p + 3] = 255;
        }
      }
    }
  };
  // 闭合灯罩梯形
  stroke(410, 150, 610, 150); stroke(610, 150, 660, 260); stroke(660, 260, 360, 260); stroke(360, 260, 410, 150);
  // 独立开放灯臂竖线
  stroke(512, 275, 512, 540);
  // 闭合底座矩形
  stroke(380, 555, 640, 555); stroke(640, 555, 640, 610); stroke(640, 610, 380, 610); stroke(380, 610, 380, 555);

  const res = vec.detectFromImage(rgba, w, h, {
    minPixels: Math.round(w * h / 9000),
    minArea: w * h * 0.00065,
    maxParts: 22,
    granularity: 'standard'
  });
  assert.ok(res.parts.length >= 3, `期望混合台灯拆出至少 3 个部件，实际 ${res.parts.length}`);
});

test('S-5 & S-7 服务端联调: workspace-api 项目名自动去重、flowBrief 持久化与 PATCH 不覆盖项目名', async () => {
  const os = require('node:os');
  const { once } = require('node:events');
  const { createWorkspaceServer } = require('./server/workspace-api.cjs');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wuying-report-fix-'));
  const server = createWorkspaceServer({ directory: dataDir, dist: distDir, autoStartComfy: false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const api = async (p, method = 'GET', data) => {
      const res = await fetch(origin + p, {
        method,
        headers: { ...(method !== 'GET' ? { Origin: origin } : {}), ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: data !== undefined ? JSON.stringify(data) : undefined
      });
      return { status: res.status, body: await res.json() };
    };
    const r1 = await api('/api/projects', 'POST', { name: '未命名项目', flowBrief: { category: '灯具', text: '极简台灯' } });
    const r2 = await api('/api/projects', 'POST', { name: '未命名项目' });
    const r3 = await api('/api/projects', 'POST', { name: '未命名项目' });
    assert.equal(r1.status, 201);
    assert.equal(r1.body.project.name, '未命名项目');
    assert.deepEqual(r1.body.project.flowBrief, { category: '灯具', text: '极简台灯' });
    assert.equal(r2.body.project.name, '未命名项目 2');
    assert.equal(r3.body.project.name, '未命名项目 3');

    // 只更新 flowBrief 时不得覆盖原项目名
    const p1 = await api('/api/projects/' + r1.body.project.id, 'PATCH', { flowBrief: { category: '灯具', text: '铝制圆角台灯' } });
    assert.equal(p1.status, 200);
    assert.equal(p1.body.project.name, '未命名项目');
    assert.deepEqual(p1.body.project.flowBrief, { category: '灯具', text: '铝制圆角台灯' });

    // 清除 flowBrief
    const p2 = await api('/api/projects/' + r1.body.project.id, 'PATCH', { flowBrief: null });
    assert.equal(p2.status, 200);
    assert.equal(p2.body.project.name, '未命名项目');
    assert.equal(p2.body.project.flowBrief, undefined);

    // 验证 workspace-account.js 覆盖 list 后，project-store.uniqueName 仍基于服务端列表去重
    const projectStoreSandbox = { localStorage: { length: 0, key: () => null, getItem: () => null, setItem() {}, removeItem() {} }, crypto: globalThis.crypto, URL, URLSearchParams };
    projectStoreSandbox.globalThis = projectStoreSandbox;
    vm.runInNewContext(readDist('project-store.js'), projectStoreSandbox);
    const listResp = await api('/api/projects', 'GET');
    projectStoreSandbox.WuyingProjects.list = () => listResp.body.projects;
    assert.equal(projectStoreSandbox.WuyingProjects.uniqueName('未命名项目'), '未命名项目 4');
  } finally {
    await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('S-8 & 文案/结构检查: 无竞品名、无开发态术语、关键交互保护就位', () => {
  const imageHtml = readDist('image-studio.html');
  const shapeHtml = readDist('shape-studio.html');
  const workbenchHtml = readDist('workbench.html');
  const imageJs = readDist('image-studio.js');
  const shapeJs = readDist('shape-studio.js');
  const workbenchJs = readDist('workbench.js');
  const filesJs = readDist('files.js');

  assert.ok(!/title="[^"]*(?:Vizcom|Krea)/i.test(imageHtml), 'image-studio.html title 不应包含竞品名');
  assert.ok(!/aria-label="[^"]*(?:Vizcom|Krea)/i.test(shapeHtml), 'shape-studio.html aria-label 不应包含竞品名');
  const competitorRe = /(?:Vizcom|Krea|Krita)/i;
  for (const file of fs.readdirSync(distDir).filter(name => name.endsWith('.html'))) {
    const visibleHtml = readDist(file).replace(/<!--[\s\S]*?-->/g, '');
    assert.ok(!competitorRe.test(visibleHtml), `${file} 用户可见 HTML 不应包含竞品名`);
  }
  const renderSandbox = { window: {} };
  vm.runInNewContext(readDist('workspace-render.js'), renderSandbox);
  const wr = renderSandbox.window.WuyingWorkspaceRender;
  for (const tier of [...wr.fidelityPresets, ...wr.exploreTiers]) {
    assert.ok(!competitorRe.test(`${tier.label || ''} ${tier.note || ''}`), `保真度档位 ${tier.id} 用户可见文案不应包含竞品名`);
  }
  for (const group of wr.exploreTendencies) {
    const texts = [group.label, ...(group.options || []).map(o => `${o.label || ''} ${o.note || ''}`)].join(' ');
    assert.ok(!competitorRe.test(texts), `造型倾向分组 ${group.id || group.label} 用户可见文案不应包含竞品名`);
  }
  const imageCss = readDist('image-studio.css');
  assert.match(imageCss, /\.layer-order\s*\{[^}]*display:\s*grid/i, 'L-2: .layer-order 应使用 grid 布局');
  assert.ok(!/\.layer-order\s*\{[^}]*flex-wrap/i.test(imageCss), 'L-2: .layer-order 已改为 grid，不应残留 flex-wrap');
  assert.ok(!shapeJs.includes('部件草稿已迁移到方案结构 design'), 'shape-studio.js 不应向用户展示开发态迁移术语');
  assert.ok(imageJs.includes("window.addEventListener('beforeunload'"), 'image-studio.js 应注册 beforeunload 防止出图中断丢数据');
  assert.ok(imageJs.includes('function syncSavedStatus('), 'F-1: image-studio.js 应统一维护保存/生成状态避免误报已保存');
  assert.ok(workbenchJs.includes("location.assign(shapeLink(id)+(source?'&autovectorize=1':''))"), 'S-2: 工作台从图片拆成部件应自动触发矢量化');
  assert.ok(imageJs.includes('请先点击「确认白模与机位」，再点「精细渲染」'), 'S-3: 白模就绪文案应提示先确认白模与机位');
  assert.ok(workbenchHtml.includes('class="wb-primary" id="emptySketch">开始画草图'), 'S-1: 工作台空状态主按钮应为「开始画草图」');
  assert.ok(workbenchHtml.includes('id="emptyDraft" hidden'), 'S-1: 工作台空状态应隐藏「新建部件草稿」');
  assert.ok(filesJs.includes('nameInput.required = true'), 'S-4: 新建与重命名应统一必填校验');
  assert.ok(filesJs.includes('if (!name) {'), 'S-4: 提交时新建与重命名统一拦截空名');
  assert.ok(imageJs.includes("$('#studioLive').textContent=enabled?'实时造型探索：开':'实时造型探索'"), 'G-6: 实时开关按钮文案应随状态切换');
});
