// 物映 2026-12-10 全流程测试：核心 / 异常 / 边界场景手工核对（保留在平台 tools 目录）
// 原计划用 ego 浏览器执行；ego 渲染器故障，改用 Playwright 完成同等页面核对。
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
function loadPlaywright() {
  const cache = path.join(os.homedir(), 'AppData/Local/npm-cache/_npx');
  for (const dir of fs.existsSync(cache) ? fs.readdirSync(cache) : []) {
    const candidate = path.join(cache, dir, 'node_modules/playwright');
    if (fs.existsSync(candidate)) return require(candidate);
  }
  return require('playwright');
}
const { chromium } = loadPlaywright();
const BASE = 'http://127.0.0.1:8881';
const results = [];
function record(id, name, expected, actual, pass) {
  results.push({ id, name, expected, actual, status: pass ? '通过' : '失败' });
  console.log(`${pass ? '✔' : '✘'} ${id} ${name} · 实际：${actual}`);
}
const strokes = [
  [[.35,.86],[.65,.86]], [[.5,.86],[.5,.5]], [[.5,.5],[.62,.36]],
  [[.40,.36],[.84,.36],[.74,.18],[.50,.18],[.40,.36]]
].map(points => ({ color: '#202020', size: 6, points: points.map(([x, y]) => ({ x, y })) }));

(async () => {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  let ids;

  // C-01 核心：文件页加载与工作区接口
  await page.goto(BASE + '/files.html', { timeout: 20000 });
  await page.waitForFunction(() => window.WuyingProjects && window.WuyingWorkspace, undefined, { timeout: 15000 });
  ids = await page.evaluate(async (s) => {
    const project = await window.WuyingProjects.create('e2e-1210-' + Date.now());
    const store = window.WuyingWorkspace.open(project.id);
    const assetId = crypto.randomUUID(), layer = crypto.randomUUID(), now = Date.now();
    await store.change(doc => {
      doc.assets[assetId] = { id: assetId, name: '台灯草图', x: 80, y: 80, width: 1024, height: 768,
        createdAt: now, updatedAt: now, layers: [{ id: layer, name: '手绘 1', kind: 'ink', visible: true, opacity: 1, strokes: s }] };
    });
    return { projectId: project.id, assetId };
  }, strokes);
  const files = await page.evaluate(async () => {
    const r = await fetch('/api/workspace/health', { cache: 'no-store' });
    return { title: document.title, ready: document.readyState, hasProjects: !!window.WuyingProjects, health: r.status };
  });
  record('C-01', '文件页与健康接口', '标题正确、complete、命名空间就绪、health 200',
    `${files.title} / ${files.ready} / Projects=${files.hasProjects} / health=${files.health}`,
    files.title.includes('物映') && files.ready === 'complete' && files.hasProjects && files.health === 200);

  // C-02 边界：云端隧道端点在线
  const cloud = await page.evaluate(async () => {
    try { const r = await fetch('http://127.0.0.1:8190/system_stats'); return r.status; } catch (e) { return 0; }
  });
  record('C-02', '云端 8190 端点', '200', String(cloud), cloud === 200);

  // C-03 异常：不可达端点显示明确错误
  const unreachable = await page.evaluate(async () => {
    try { await fetch('http://127.0.0.1:8199/system_stats'); return 'unexpected-success'; }
    catch (e) { return String(e.name || e); }
  });
  record('C-03', '不可达端点异常', '抛出可被捕获的网络错误', unreachable, unreachable !== 'unexpected-success');

  // C-04 核心：后台管理页可读且配置状态可见
  await page.goto(BASE + '/admin.html', { timeout: 20000 });
  const admin = await page.evaluate(() => ({ title: document.title, hint: (document.body.innerText.match(/密钥|API/g) || []).length }));
  record('C-04', '后台管理页配置状态', '页面载入并提示密钥配置', `${admin.title} / 密钥提示词=${admin.hint}`, admin.title.includes('管理') && admin.hint > 0);

  // C-05 边界：草图模块折叠抽屉存在，未展开时选择器不可见
  await page.goto(`${BASE}/image-studio.html?project=${ids.projectId}&asset=${ids.assetId}`, { timeout: 20000 });
  await page.waitForSelector('#studioShell:not([hidden])', { timeout: 20000 });
  const drawer = await page.evaluate(() => {
    const d = document.querySelector('#studioMoreTools');
    const kind = document.querySelector('#studioKind');
    return { hasDrawer: !!d, hasKind: !!kind, kindVisible: kind ? !!(kind.offsetWidth || kind.offsetHeight || kind.getClientRects().length) : null };
  });
  record('C-05', '草图模块折叠入口', '抽屉与选择器存在；未展开时选择器不可见', JSON.stringify(drawer), drawer.hasDrawer && drawer.hasKind && drawer.kindVisible === false);

  // C-06 边界：精细微调页本机精修区块状态
  await page.goto(`${BASE}/shape-studio.html?project=${ids.projectId}&asset=${ids.assetId}`, { timeout: 20000 });
  const refine = await page.evaluate(() => {
    const el = document.querySelector('#partPrompt');
    const sec = el?.closest('section');
    return { hasPrompt: !!el, sectionHidden: sec?.hidden ?? null, visible: el ? !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length) : null };
  });
  record('C-06', '本机精修区块', '旧 #partPrompt 区块默认隐藏', JSON.stringify(refine), refine.hasPrompt && refine.sectionHidden === true && refine.visible === false);

  // C-07 异常：预览版明确声明无生成能力（用 Node 层 fetch 绕过 CORS）
  let preview = { status: 0, body: {} };
  try {
    const r = await fetch('http://127.0.0.1:8893/preview-health');
    preview = { status: r.status, body: await r.json() };
  } catch (e) { preview.body = { error: String(e) }; }
  record('C-07', '预览能力声明', 'generation=false 且给出原因', `${preview.status} / generation=${preview.body?.generation}`, preview.status === 200 && preview.body?.generation === false);

  // C-08 核心：页面无未捕获异常
  record('C-08', '控制台异常', '0 个未捕获 JS 错误', String(errors.length), errors.length === 0);

  // 清理临时项目
  await page.goto(BASE + '/files.html');
  await page.waitForFunction(() => window.WuyingProjects?.remove, undefined, { timeout: 15000 });
  await page.evaluate(id => window.WuyingProjects.remove(id), ids.projectId).catch(() => {});

  console.log('SUMMARY=' + JSON.stringify({ total: results.length, passed: results.filter(r => r.status === '通过').length, failed: results.filter(r => r.status === '失败').length }));
  await browser.close();
})().catch(e => { console.error('FATAL=' + String(e)); process.exit(1); });
