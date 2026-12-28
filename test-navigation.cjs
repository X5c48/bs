const fs=require('node:fs'),assert=require('node:assert/strict'),{once}=require('node:events');
// 浏览器级导航用例：本机没装 Playwright 时跳过，避免 `node --test *.cjs` 门禁因缺依赖变红。
// 真机跑法：PLAYWRIGHT_PATH=<playwright 包路径> node test-navigation.cjs
let chromium;
try{({chromium}=require(process.env.PLAYWRIGHT_PATH||'playwright'));}
catch(e){
 if(e&&e.code!=='MODULE_NOT_FOUND')throw e;
 require('node:test').test('导航 E2E（需要 Playwright）',{skip:'未找到 playwright，设置 PLAYWRIGHT_PATH 后再跑'},()=>{});
}
if(chromium)(async()=>{
 const server=require('./server/workspace-api.cjs').createWorkspaceServer({directory:fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'wy-nav-')),staticDirectory:process.env.NAV_DIST||__dirname+'/dist'});
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const origin='http://127.0.0.1:'+server.address().port;
 let browser;
 try{
 browser=await chromium.launch({executablePath:process.env.CHROME_PATH});
 const p=await browser.newPage({viewport:{width:1366,height:820}});p.setDefaultTimeout(6000);
 const errors=[];
 p.on('pageerror',e=>{errors.push(e.message);console.log(e.stack?.slice(0,350))});
 await p.route('**/*',r=>{const u=new URL(r.request().url());return u.origin!==origin||u.pathname.startsWith('/api/')&&!u.pathname.startsWith('/api/projects')?r.abort():r.continue()});
 const click=s=>p.locator(s).first().click();
 const assetId=()=>new URL(p.url()).searchParams.get('asset');
 const mode=async label=>{
   await p.waitForSelector('header nav[aria-label="编辑模式"] .is-active');
   const labels=await p.locator('header nav .flow-step').allInnerTexts();
   assert.deepEqual(labels,['草图探索','造型推敲','产品呈现']);
   assert.equal(await p.innerText('header nav .is-active'),label);
   assert.equal(assetId(),asset);
   assert.ok(await p.locator('header nav').evaluate(n=>{const a=n.getBoundingClientRect(),b=n.nextElementSibling.getBoundingClientRect();return a.right<=b.left+1||a.top>=b.bottom-1;}),'导航与操作区重叠');
   console.log(label);
 };
 const board=async()=>{
   await p.waitForSelector('.wb-asset[data-selected=true]');
   assert.equal(await p.getAttribute('.wb-asset[data-selected=true]','data-asset'),asset);
   assert.match(await p.title(),/设计工作台/);
 };
 const shot=async name=>{if(process.env.NAV_SHOTS)await p.screenshot({path:process.env.NAV_SHOTS+name+'.png'})};
 const drawer=async()=>{
   await click('.wy-assets');await p.waitForSelector('#projectAssets[open]');
   const box=await p.locator('#projectAssets').boundingBox();
   assert.ok(Math.abs(box.x+box.width-p.viewportSize().width)<2);
 };
 const download=async selector=>{
   const [file]=await Promise.all([p.waitForEvent('download'),click(selector)]);
   assert.equal(await file.failure(),null);
   const data=fs.readFileSync(await file.path());
   assert.equal(data.toString('ascii',1,4),'PNG');assert.ok(data.length>200);
   return data;
 };
 await p.addInitScript(()=>localStorage.setItem('wuying-workspace-model-v1',JSON.stringify({provider:'comfy',checkpoint:'offline-test.safetensors'})));
 await p.goto(origin+'/files.html');await click('#new-file');await p.fill('#file-name','便携式台灯');await click('#confirm-file');
 await p.waitForSelector('#emptySketch');assert.equal(await p.locator('.wb-modes').count(),0);
 await drawer();await p.keyboard.press('Escape');await click('#emptySketch');await p.waitForSelector('#studioFlowRail');
 const asset=assetId();await mode('草图探索');
 const box=await p.locator('#studioOverlay').boundingBox();
 const draw=(x,y)=>p.mouse.move(box.x+box.width*x,box.y+box.height*y,{steps:12});
 await draw(.25,.25);await p.mouse.down();await draw(.75,.25);await draw(.75,.75);await draw(.25,.75);await draw(.25,.25);await p.mouse.up();
 await p.waitForTimeout(400);await shot('sketch');await click('#studioClose');await board();
 await click('#toggleAdopt');await p.waitForSelector('.wb-asset[data-adopted=true]');
 await click('#exploreFission');await p.waitForFunction(()=>document.querySelectorAll('.wb-asset').length>1);
 await drawer();await click('#projectAssets button:text-is("生成记录")');await p.waitForSelector('#projectAssets li img');
 await shot('assets');await click('#projectAssets button:text-is("已采用")');assert.equal(await p.locator('#projectAssets li').count(),1);
 await p.fill('#projectAssets input','不存在');assert.equal(await p.locator('#projectAssets li').count(),0);await p.fill('#projectAssets input','');
 await download('#projectAssets footer button');await click('#projectAssets a:text-is("定位")');await board();
 await shot('board');await click('.wy-edit-links a:text-is("草图探索")');await mode('草图探索');
 await click('[data-stage=refine]');await p.waitForSelector('#shapeFlowRail');await mode('造型推敲');
 await click('#addRectangle');await p.waitForSelector('#toggleLock');await click('#toggleLock');await p.waitForSelector('#toggleLock[aria-pressed=true]');
 await shot('shape');await click('#railRender');await p.waitForSelector('body[data-module=render]');await mode('产品呈现');
 await p.waitForSelector('#runFinal:enabled');await shot('present');
 // Simulate only the external inference response, keeping local projection, compositing and persistence.
 await p.evaluate(()=>{window.WuyingComfy.renderLive=async args=>({blob:args.sourceImage});});
 await p.fill('#finalPrompt','磨砂铝');await click('#runFinal');
 // 在测试进程等待持久化结果，避免把未完成的异步查询当成成功。
 const deadline=Date.now()+14000;
 for(;;){
   const result=await p.evaluate(async()=>{
     const q=new URLSearchParams(location.search);
     const doc=await WuyingWorkspace.open(q.get('project')).read();
     const r=doc.assets[q.get('asset')]?.render;
     return {status:r?.finalAttempt?.status,error:r?.finalAttempt?.error,
       ready:!!r?.final?.assetId && !!doc.assets[r.final.assetId]};
   });
   if(result.status==='done' && result.ready)break;
   if(result.status==='failed'||Date.now()>deadline)throw Error(result.error||'最终成图未保存');
   await p.waitForTimeout(120);
 }
 console.log('PASS local clay, orthographic views and simulated final render');
 const png=await download('#studioExport');
 await click('.wy-settings');await p.waitForSelector('#settingsReturn');await click('#settingsReturn');await p.waitForSelector('body[data-module=render]');await mode('产品呈现');
 await click('[data-stage=refine]');await p.waitForSelector('#shapeFlowRail');await mode('造型推敲');
 await drawer();await click('#projectAssets button:text-is("部件方案")');await p.waitForSelector('#projectAssets li');await click('#projectAssets header button');
 await click('#shapeBack');await board();await click('.wy-edit-links a:text-is("造型推敲")');await mode('造型推敲');await click('#railSketch');await p.waitForSelector('#studioFlowRail');await mode('草图探索');
 await click('#studioClose');await board();await click('.wb-logo');await p.waitForSelector('.file-link');await click('.file-link');
 await p.waitForSelector('.wb-asset');await p.setViewportSize({width:390,height:844});await shot('narrow');await drawer();await shot('mobile-assets');await p.keyboard.press('Escape');
 await p.setViewportSize({width:1366,height:820});
 const count=await p.locator('.wb-asset').count();
 await p.locator('#workbenchUpload').setInputFiles({name:'sample.png',mimeType:'image/png',buffer:png});
 await p.waitForFunction(n=>document.querySelectorAll('.wb-asset').length>n,count);
 await click('.wy-edit-links a:text-is("产品呈现")');await p.waitForSelector('body[data-module=render]');
 assert.notEqual(assetId(),asset);await download('#studioExport');
 await p.setViewportSize({width:390,height:844});await shot('mobile-editor');
 await drawer();await click('#projectAssets button:text-is("生成记录")');
 const target=p.locator('#projectAssets a:text-is("对照")').first();
 const expected=new URL(await target.getAttribute('href'),origin).searchParams.get('compareOutput');
 assert.ok(expected);await target.click();await p.waitForSelector('#studioCompare[open]');
 assert.equal(await p.getAttribute('#studioCompare .compare-cell[aria-pressed=true]','data-output-id'),expected);
 await click('#studioCloseCompare');
 assert.deepEqual(errors,[]);console.log('PASS');
 }finally{await browser?.close();server.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
