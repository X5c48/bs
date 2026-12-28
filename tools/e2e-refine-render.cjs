// 精细微调 + 产品渲染两个模块的端到端验收：
// 微调：手绘轮廓 → 规整化为标准圆 → 节点仍可拖动
// 运行 node tools/e2e-refine-render.cjs，使用临时数据库和本地投影引擎。
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

function loadPlaywright() {
  if(process.env.PLAYWRIGHT_PATH) return require(process.env.PLAYWRIGHT_PATH);
  const cache = path.join(os.homedir(), 'AppData/Local/npm-cache/_npx');
  for (const dir of fs.existsSync(cache) ? fs.readdirSync(cache) : []) {
    const candidate = path.join(cache, dir, 'node_modules/playwright');
    if (fs.existsSync(candidate)) return require(candidate);
  }
  return require('playwright');
}

const server=require('../server/workspace-api.cjs').createWorkspaceServer({
  directory:fs.mkdtempSync(path.join(os.tmpdir(),'wy-refine-')),staticDirectory:path.resolve(__dirname,'../dist')
});
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? '✔ ' : '✘ ') + name + (detail ? ' · ' + detail : ''));
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
  const playwright = loadPlaywright();
  const browser = await playwright.chromium.launch({
    executablePath: process.env.CHROME_PATH || undefined,
    args: ['--no-sandbox', '--use-gl=swiftshader', '--enable-unsafe-swiftshader']
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  // 预置出图来源，否则渲染页会先弹「模型连接」而不是走流程
  await page.addInitScript(() => {
    try {
      localStorage.setItem('wuying-workspace-model-v1', JSON.stringify({
        provider: 'comfy', endpoint: 'http://127.0.0.1:8188',
        checkpoint: 'v1-5-pruned-emaonly-fp16.safetensors', controlnet: 'control_v11p_sd15_scribble_fp16.safetensors'
      }));
    } catch {}
  });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let projectId = null;

  try {
    server.listen(0,'127.0.0.1');
    await require('node:events').once(server,'listening');
    const origin='http://127.0.0.1:'+server.address().port;
    await page.goto(origin + '/files.html');
    projectId = await page.evaluate(async () => (await window.WuyingProjects.create('三模块E2E')).id);

    // 造一个「画得不圆」的表盘部件：24 点，半径带抖动
    const assetId = await page.evaluate(async pid => {
      const store = window.WuyingWorkspace.open(pid);
      const id = crypto.randomUUID(), now = Date.now();
      const points = Array.from({ length: 24 }, (_, i) => {
        const t = i / 24 * Math.PI * 2;
        const r = .5 + (i % 4 === 0 ? .06 : i % 3 === 0 ? -.05 : 0);
        return { x: Math.round(r * Math.cos(t) * 1000) / 1000, y: Math.round(r * Math.sin(t) * 1000) / 1000 };
      });
      await store.change(doc => {
        doc.assets[id] = {
          id, name: '挂钟表盘', x: 80, y: 80, width: 800, height: 600, createdAt: now, updatedAt: now, layers: [],
          flow: { stage: 'render' },
          draft: { revision: 'r0', parts: [{
            id: 'dial', shape: 'polygon', name: '表盘', locked: false,
            x: 400, y: 300, width: 220, height: 220, angle: 0, depth: 26, z: 0, points
          }] }
        };
      });
      return id;
    }, projectId);

    // ── 精细微调模块 ──
    await page.goto(origin + '/shape-studio.html?project=' + projectId + '&asset=' + assetId);
    await page.waitForSelector('#shapeShell:not([hidden])', { timeout: 15000 });
    if (!await page.isVisible('#tidySuggest')) {
      await page.focus('#tidyTitle');
      await page.keyboard.press('Tab');
      check('Tab 跳过折叠的轮廓调整控件',await page.evaluate(()=>!document.activeElement.closest('#tidyTools')));
      await page.keyboard.press('Shift+f');
      check('Shift+F 切换纯净画布',await page.getAttribute('body','data-focus-canvas')==='true');
      await page.keyboard.press('Shift+f');
      await page.click('#tidyTitle');
    }
    await page.waitForSelector('#tidySuggest', { timeout: 10000 });

    const tidyCopy = await page.evaluate(() => ({
      hint: document.querySelector('#tidyHint')?.textContent || '',
      suggest: document.querySelector('#tidySuggest')?.textContent || '',
      disabled: document.querySelector('#tidySuggest')?.disabled,
      manual: [...document.querySelectorAll('[data-tidy]')].map(b => b.textContent.trim())
    }));
    check('微调页出现「规整化」区块并给出建议', /建议规整为圆/.test(tidyCopy.suggest) && !tidyCopy.disabled,
      tidyCopy.suggest);
    check('提供手动规整标准形入口（含复合矩形与平滑曲线）',
      tidyCopy.manual.join('/') === '圆/椭圆/矩形/圆角矩形/复合矩形/平滑曲线', tidyCopy.manual.join('/'));

    await page.click('#tidySuggest');
    await page.waitForFunction(async pid => {
      const doc = await window.WuyingWorkspace.open(pid).read();
      const part = Object.values(doc.assets).flatMap(a => a.draft?.parts || [])[0];
      return part?.points?.length === 16;
    }, projectId, { timeout: 15000 });
    const tidy = await page.evaluate(async pid => {
      const doc = await window.WuyingWorkspace.open(pid).read();
      const part = Object.values(doc.assets).flatMap(a => a.draft?.parts || [])[0];
      return {
        shape: part.shape, nodes: part.points.length,
        ratio: Math.round(part.width / part.height * 100) / 100,
        name: part.name
      };
    }, projectId);
    check('规整后吸附成标准圆（宽高相等）', Math.abs(tidy.ratio - 1) < .03, '宽高比 ' + tidy.ratio);
    check('规整后仍是 polygon，节点保留 16 个', tidy.shape === 'polygon' && tidy.nodes === 16, JSON.stringify(tidy));
    check('部件名称保留', tidy.name === '表盘');

    // 节点仍可拖：画布上有可交互节点手柄
    const handles = await page.evaluate(() => document.querySelectorAll('#shapeCanvas circle[data-node]').length);
    check('规整后画布仍有可拖节点手柄', handles >= 8, handles + ' 个');

    // ── 产品渲染模块 ──
    await page.click('#railRender');
    await page.waitForSelector('body[data-module=render]');
    await page.waitForSelector('#studioStage', { timeout: 15000 });
    await sleep(900);

    const order=await page.evaluate(()=>['directionGroup','angleGroup','renderFlow'].map(id=>document.getElementById(id).getBoundingClientRect().top));
    check('设计方向、机位与白模、材质与光照按顺序排列',order[0]<order[1]&&order[1]<order[2],order.join(' → '));
    const steps = await page.evaluate(() => ({
      moldReady: !document.querySelector('#runMold').disabled,
      finalDisabled: document.querySelector('#runFinal')?.disabled,
      hasDescription: !!document.querySelector('#finalPrompt'),
      sphereMounted: document.querySelector('#studioAngleSphere')?.children.length > 0
    }));
    check('两步状态初始为「白模可做、精修锁定」', steps.moldReady && steps.finalDisabled,
      JSON.stringify(steps));
    check('精细渲染有独立的描述输入区', steps.hasDescription);
    check('3D 角度球已挂载', steps.sphereMounted);

    // 画笔与橡皮尺寸分离（图像编辑室同样适用）
    const brushes = await page.evaluate(() => ({
      brush: !!document.querySelector('#studioSize'),
      erase: !!document.querySelector('#studioEraseSize'),
      brushLabel: document.querySelector('#studioSizeField')?.textContent.trim().slice(0, 4),
      eraseLabel: document.querySelector('#studioEraseField')?.textContent.trim().slice(0, 4),
      brushActive: document.querySelector('#studioSizeField')?.classList.contains('is-active')
    }));
    check('画笔与橡皮是两个独立尺寸入口',
      brushes.brush && brushes.erase && brushes.brushLabel !== brushes.eraseLabel,
      JSON.stringify(brushes));
    // 渲染阶段按设计隐藏画笔工具栏（这一阶段不画草图）。橡皮高亮的实际点击验证
    // 放到最后切回草图阶段再做，避免中途 reload 打断白模/精修的状态机。
    const toolsHidden = await page.evaluate(() => {
      const tools = document.querySelector('.editor-tools');
      return tools ? getComputedStyle(tools).display === 'none' : null;
    });
    check('渲染阶段隐藏画笔工具栏', toolsHidden === true, String(toolsHidden));

    await page.evaluate(()=>{
      const run=window.WuyingWorkflow.run;
      window.WuyingWorkflow.run=async(store,request,...rest)=>{
        window.__moldRequest=request;
        return run(store,request,...rest);
      };
    });
    await page.waitForSelector('#moldConfirm:enabled');
    await page.click('#moldOptions summary');
    await page.fill('#moldMaterial','哑光铝合金');
    await page.click('#moldConfirm');
    await page.waitForSelector('#runFinal:enabled');
    await page.click('#runMold');
    await page.waitForSelector('#moldConfirm:enabled');
    check('重做白模保留材质并重置确认',await page.inputValue('#moldMaterial')==='哑光铝合金' && await page.isDisabled('#runFinal'));
    if (await page.locator('#moldConfirm').isEnabled()) await page.click('#moldConfirm');
    await page.waitForFunction(() => document.querySelector('#runFinal')?.disabled === false, null, { timeout: 10000 })
      .catch(async () => {
        const diag = await page.evaluate(() => ({
          status: document.querySelector('#flowStatus')?.textContent,
          dialog: !document.querySelector('#studioModelDialog')?.hidden,
          runType: typeof window.WuyingWorkflow.run,
          ready: (() => { try { return window.WuyingWorkflow.ready(JSON.parse(localStorage.getItem('wuying-workspace-model-v1') || '{}')); } catch (e) { return String(e); } })()
        }));
        console.log('白模未完成，诊断:', JSON.stringify(diag));
      });
    await sleep(400);
    const afterMold = await page.evaluate(async pid => {
      const doc = await window.WuyingWorkspace.open(pid).read();
      const target = Object.values(doc.assets).find(a => a.render?.mold);
      return {
        finalDisabled: document.querySelector('#runFinal')?.disabled,
        previewShown: !document.querySelector('#moldPreview')?.hidden,
        meta: document.querySelector('#studioAngleLabel')?.textContent || '',
        mold: target?.render?.mold || null,
        request: window.__moldRequest
      };
    }, projectId);
    check('白模完成后精修解锁', afterMold.finalDisabled === false);
    const noDupView = !/(正视|右侧|左侧|后视|顶视|底视|右前|左前|右后|左后)\s*·\s*\1/.test(afterMold.meta);
    check('白模预览与机位信息显示', afterMold.previewShown && /(水平|俯仰|正视|侧视|背视|右侧|左侧|后视)/.test(afterMold.meta) && noDupView, afterMold.meta);
    check('白模请求带当前机位（多视角一致的基础）',
      !!afterMold.request?.viewAngles && Object.keys(afterMold.request.viewAngles).length === 1,
      JSON.stringify(afterMold.request?.viewAngles));
    check('白模结果与角度存进资产', !!afterMold.mold?.angles, JSON.stringify(afterMold.mold?.angles));

    // 注入异常输出，验证检测、入库和用户提示，不请求外部推理。
    await page.evaluate(()=>{
      window.WuyingWorkspaceRender.generate=async()=>{
        const canvas=new OffscreenCanvas(800,600),ctx=canvas.getContext('2d');
        ctx.fillStyle='#f2f1ef';ctx.fillRect(0,0,800,600);
        return canvas.convertToBlob();
      };
    });
    await page.fill('#finalPrompt','银色表盘');
    await page.click('#runFinal');
    await page.waitForSelector('.candidate-badge:text-is("近空白")',{state:'attached',timeout:12000});
    check('异常精修图同时显示警告和徽标', (await page.textContent('#flowStatus')).includes('接近空白'));
    // 切回草图阶段验证画笔/橡皮入口的互斥高亮（渲染阶段工具栏是隐藏的，点不到）。
    await page.click('[data-stage=sketch]');
    await page.waitForSelector('[data-tool="erase"]');
    await page.waitForSelector('#studioStage', { timeout: 20000 });
    await sleep(1000);
    await page.click('[data-tool="erase"]');
    await sleep(250);
    const toolSwitch = await page.evaluate(() => ({
      eraseActive: document.querySelector('#studioEraseField')?.classList.contains('is-active'),
      brushActive: document.querySelector('#studioSizeField')?.classList.contains('is-active')
    }));
    check('切到橡皮时高亮橡皮入口', toolSwitch.eraseActive && !toolSwitch.brushActive, JSON.stringify(toolSwitch));

    check('无页面脚本错误', errors.length === 0, errors.slice(0, 2).join(' | '));
  } finally {
    await browser.close();
    server.close();
  }

  const failed = results.filter(item => !item.ok);
  console.log('\n==== ' + (results.length - failed.length) + '/' + results.length + ' 通过 ====');
  if (failed.length) { console.log('失败项：' + failed.map(item => item.name).join('；')); process.exitCode = 1; }
})();
