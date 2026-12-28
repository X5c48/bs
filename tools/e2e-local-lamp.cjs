// 使用隔离数据库。WY_MODEL 可选 sd、qwen、flux，WY_SHAPE_ONLY=1 只测分件。
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_PATH||'playwright');
const out=fs.mkdtempSync(path.join(process.env.WY_OUT||require('node:os').tmpdir(),'lamp-'));
const server=require('../server/workspace-api.cjs').createWorkspaceServer({directory:out,staticDirectory:path.resolve(__dirname,'../dist'),autoStartCloud:false,autoStartComfy:false});
(async()=>{
 console.log(out);
 const endpoint='http://127.0.0.1:'+(Number(process.env.COMFY_PORT)||8188);
 const checkpoint=({flux:'flux-2-klein-4b-fp8.safetensors',qwen:'qwen_image_2.1_turbo_int8_convrot.safetensors'})[process.env.WY_MODEL||'qwen']||'v1-5-pruned-emaonly-fp16.safetensors';
 console.log(checkpoint);
 if(process.env.WY_SHAPE_ONLY!=='1') assert.ok((await (await fetch(endpoint+'/models/'+(checkpoint.startsWith('v1')?'checkpoints':'diffusion_models'))).json()).includes(checkpoint));
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH});
 const p=await browser.newPage({viewport:{width:1440,height:900}});
 try{
 server.listen(0,'127.0.0.1');await require('node:events').once(server,'listening');
 const origin='http://127.0.0.1:'+server.address().port;
 p.setDefaultTimeout(12000);
 p.on('pageerror',e=>console.log(e.message));
 await p.addInitScript(m=>localStorage.setItem('wuying-workspace-model-v1',JSON.stringify(m)),{provider:'comfy',endpoint,checkpoint,controlnet:'control_v11p_sd15_scribble_fp16.safetensors'});
 await p.goto(origin+'/files.html');
 const create=kind=>p.evaluate(async kind=>{
 const pid=(await WuyingProjects.create('台灯分件验收')).id;
 const id=crypto.randomUUID(),blobId=crypto.randomUUID(),now=Date.now();
 const canvas=document.createElement('canvas');canvas.width=800;canvas.height=600;
 const c=canvas.getContext('2d');c.fillStyle='white';c.fillRect(0,0,800,600);c.lineWidth=5;
 if(kind==='line'){c.moveTo(150,300);c.lineTo(650,300);c.stroke()}
 else if(kind==='U'||kind==='rect'){
 c.moveTo(200,100);c.lineTo(200,500);c.lineTo(600,500);c.lineTo(600,100);
 if(kind==='rect')c.closePath();c.stroke();
 }else{
 c.moveTo(300,70);c.lineTo(500,70);c.lineTo(565,235);c.lineTo(235,235);c.closePath();c.stroke();
 c.strokeRect(382,248,36,220);c.strokeRect(255,480,290,42);}
 const blob=await new Promise(r=>canvas.toBlob(r));
 await WuyingWorkspace.open(pid).change(d=>{d.assets[id]={id,name:'desk lamp',x:0,y:0,width:800,height:600,createdAt:now,updatedAt:now,layers:[{id:'l',name:'线稿',kind:'image',blobId,visible:true,opacity:1}],flow:{stage:'refine'},draft:{revision:'r0',reference:{blobId,assetId:id},parts:[]}}},[{id:blobId,blob}]);
 return '?project='+pid+'&asset='+id;
 },kind);
 const split=async()=>{await p.click('#vectorize');await p.waitForSelector('#vectorize:enabled');};
 const parts=()=>p.evaluate(async()=>{const q=new URLSearchParams(location.search);return (await WuyingWorkspace.open(q.get('project')).read()).assets[q.get('asset')].draft.parts});
 for(const kind of ['line','U','rect','lamp']){
   const query=await create(kind);
   await p.goto(origin+'/shape-studio.html'+query);
   await p.waitForSelector('#vectorize:enabled');
   if(kind==='lamp')break;
   await split();
   const message=await p.textContent('#shapeStatus');
   console.log(kind,message);
   assert.equal((await parts()).length,kind==='rect'?1:0);
   if(kind!=='rect')assert.match(message,/没有闭合/);
   else {
     await p.click('#addRectangle');
     await p.fill('#partName','部件 03');
     await p.press('#partName','Enter');
     await p.waitForSelector('#shapeStatus:has-text("已更新 部件 03")');
     await p.click('#addEllipse');
     await p.waitForSelector('#partCurrentName:text-is("部件 04")');
     console.log('编号', (await parts()).map(a=>a.name));
   }
 }
 await split();const first=await parts();console.log('parts',first.map(a=>a.name));assert.equal(first.length,3);
 await p.getByText('底座 02',{exact:true}).first().click();await p.click('#toggleLock');await p.waitForSelector('#toggleLock[aria-pressed=true]');
 const locked=(await parts()).find(a=>a.locked);assert.ok(locked);
 await split();const second=await parts();assert.equal(second.length,3);assert.equal(new Set(second.map(a=>a.name.slice(-2))).size,3);assert.deepEqual(second.find(a=>a.id===locked.id),locked);
 assert.match(await p.textContent('#shapeStatus'),/拆分为 2 .*保留 1 .*共 3/);
 await p.screenshot({path:out+'/parts.png'});
 if(process.env.WY_SHAPE_ONLY==='1')return;
 await p.click('#railRender');await p.waitForSelector('#moldConfirm');
 await p.click('#moldOptions summary');
 await p.fill('#moldMaterial','brushed blue aluminum');await p.click('#runMold');
 await p.waitForSelector('#moldConfirm:enabled');assert.equal(await p.inputValue('#moldMaterial'),'brushed blue aluminum');
 await p.click('#moldConfirm');await p.waitForSelector('#runFinal:enabled');
 await p.fill('#finalPrompt','灯罩海蓝色、灯杆银色，modern brushed metal desk lamp, studio product photography, soft shadows');
 await p.screenshot({path:out+'/mold.png'});await p.click('#runFinal');
 const deadline=Date.now()+600000;
 while(!await p.evaluate(async()=>{const q=new URLSearchParams(location.search);const r=(await WuyingWorkspace.open(q.get('project')).read()).assets[q.get('asset')].render;return ['done','failed'].includes(r?.finalAttempt?.status)})){if(Date.now()>deadline)throw Error('精修超时');await p.waitForTimeout(400)}
 await p.waitForSelector('.result-card [aria-pressed=true] .candidate-badge:text-is("HD")',{state:'attached'});
 const result=await p.evaluate(async()=>{const q=new URLSearchParams(location.search),s=WuyingWorkspace.open(q.get('project')),d=await s.read(),r=d.assets[q.get('asset')].render;
 if(!r.final?.blobId)throw Error(r.finalAttempt.error||'未生成');
 return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await (await s.getBlob(r.final.blobId)).arrayBuffer())))});
 const [file]=await Promise.all([p.waitForEvent('download'),p.click('#studioExport')]);await file.saveAs(out+'/export.png');
 assert.ok(require('node:crypto').createHash('sha256').update(fs.readFileSync(out+'/export.png')).digest().equals(Buffer.from(result)),'导出与成图不一致');
 console.log('PASS PNG SHA-256',Buffer.from(result).toString('hex'));
 }finally{console.log((await p.innerText('body')).slice(-390));await p.screenshot({path:out+'/last.png'});await browser.close();server.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
