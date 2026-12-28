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
 p.setDefaultTimeout(15000);await p.route('**/*',r=>[origin,endpoint].includes(new URL(r.request().url()).origin)?r.continue():r.abort());
 p.on('pageerror',e=>console.log(e.message));
 await p.addInitScript(m=>localStorage.setItem('wuying-workspace-model-v1',JSON.stringify(m)),{provider:'comfy',endpoint,checkpoint,controlnet:'control_v11p_sd15_scribble_fp16.safetensors'});
 await p.goto(origin+'/files.html');
 const create=()=>p.evaluate(async()=>{
 const pid=(await WuyingProjects.create('台灯分件验收')).id;
 const id=crypto.randomUUID(),blobId=crypto.randomUUID(),now=Date.now();
 const canvas=document.createElement('canvas');canvas.width=800;canvas.height=600;
 const c=canvas.getContext('2d');c.fillStyle='white';c.fillRect(0,0,800,600);c.lineWidth=5;
 c.moveTo(300,70);c.lineTo(500,70);c.lineTo(565,235);c.lineTo(235,235);c.closePath();c.stroke();
 c.strokeRect(382,248,36,220);c.strokeRect(255,480,290,42);
 const blob=await new Promise(r=>canvas.toBlob(r));
 await WuyingWorkspace.open(pid).change(d=>{d.assets[id]={id,name:'desk lamp',x:0,y:0,width:800,height:600,createdAt:now,updatedAt:now,layers:[{id:'l',name:'线稿',kind:'image',blobId,visible:true,opacity:1}],flow:{stage:'sketch'},draft:{revision:'empty',parts:[]}}},[{id:blobId,blob}]);
 return '?project='+pid+'&asset='+id;
 });
 const parts=()=>p.evaluate(async()=>{const q=new URLSearchParams(location.search);return (await WuyingWorkspace.open(q.get('project')).read()).assets[q.get('asset')].draft.parts});
 if(process.env.WY_SHAPE_ONLY==='1')await p.route(/127\.0\.0\.1:8188|\/api\/comfy-proxy/,r=>r.abort());
 const blank=await p.evaluate(async()=>{
   const pid=(await WuyingProjects.create('无底图选区检查')).id,id=crypto.randomUUID();
   await WuyingWorkspace.open(pid).change(d=>{d.assets[id]={id,name:'blank',x:0,y:0,width:800,height:600,
     layers:[],flow:{stage:'refine'},draft:{revision:'blank',parts:[]}}});
   return '?project='+pid+'&asset='+id;
 });
 await p.goto(origin+'/shape-studio.html'+blank);
 await p.click('#addRectangle');await p.click('#addEllipse');await p.click('#selectAllParts');
 assert.equal(await p.locator('#shapeParts li button[aria-pressed=true]').count(),2);
 assert.doesNotMatch(await p.innerText('#partGuide'),/重分/);
 assert.ok(await p.isHidden('#vectorize'));
 assert.equal(await p.getByRole('button',{name:'只重分选中部件'}).count(),0);
 console.log('PASS no reference');
 await p.goto(origin+'/files.html');
 const query=await create();
 await p.goto(origin+'/image-studio.html'+query+'&stage=sketch');
 await p.waitForSelector('#sketchGuide button:visible');
 await p.screenshot({path:out+'/sketch.png'});
 await p.click('#sketchGuide button');
 await p.waitForURL('**/shape-studio.html*');
 await p.waitForSelector('#shapeParts li button');
 await p.waitForSelector('#vectorize:enabled');
 const first=(await parts()).sort((a,b)=>a.y-b.y);
 console.log(first.map(a=>[a.name,a.width,a.height,a.id]));
 assert.equal(first.length,3);
 const [shade,stem,base]=first;
 const pick=(a,add=false)=>p.locator('#shapeParts li button').filter({hasText:a.name}).first().click({modifiers:add?['Control']:[]});
 const act=async id=>{await p.click('#'+id);await p.waitForSelector('#vectorize:enabled')};
 const local=p.getByRole('button',{name:'只重分选中部件',exact:true});
 await pick(stem);await act('toggleLock');await pick(shade,true);
 assert.match(await p.innerText('#partGuide'),/含锁定件/);
 assert.equal(await local.count(),0);
 assert.equal(await p.innerText('#partCurrentBadge'),'1 件已锁定');
 assert.equal(await p.innerText('#toggleLock'),'锁定选中 2 件');
 await p.screenshot({path:out+'/mixed.png'});
 await act('toggleLock');assert.equal(await p.innerText('#toggleLock'),'解锁选中 2 件');
 await act('toggleLock');
 await p.click('#selectAllParts');await p.click('#toggleLock');
 await p.waitForSelector('#toggleLock[aria-pressed=true]:enabled');
 assert.equal(await p.isDisabled('#vectorize'),true);
 await act('toggleLock');await pick(shade);
 const prior=await parts();
 await local.click(); await p.waitForSelector('#vectorize:enabled');
 console.log('local',await p.textContent('#shapeStatus'));
 assert.match(await p.textContent('#shapeStatus'),/未参与识别/);
 for(const a of [stem,base])assert.deepEqual((await parts()).find(x=>x.id===a.id),prior.find(x=>x.id===a.id));
 await act('undoDraft');assert.deepEqual(await parts(),prior);
 await pick(shade);await act('lockOthers');
 const before=await parts();
 assert.deepEqual(before.filter(a=>a.locked).map(a=>a.id).sort(),[stem.id,base.id].sort());
 await p.locator('#partParamsSection').evaluate(el=>el.open=true);
 const width=Math.round(shade.width*1.2);
 await p.fill('#partWidth',String(width));await act('savePart');
 const after=await parts();
 assert.equal(after.find(a=>a.id===shade.id).width,width);
 for(const a of before.filter(x=>x.locked))assert.deepEqual(after.find(x=>x.id===a.id),a);
 await act('undoDraft');assert.deepEqual(await parts(),before);
 await act('redoDraft');assert.deepEqual(await parts(),after);
 await p.reload();await p.waitForSelector('#vectorize:enabled');assert.deepEqual(await parts(),after);
 await pick(shade);await p.screenshot({path:out+'/parts.png'});
 // Re-locking after an edit must not restore the original narrower drawing.
 const sample=()=>p.evaluate(async()=>{
   const q=new URLSearchParams(location.search),s=WuyingWorkspace.open(q.get('project'));
   const asset=(await s.read()).assets[q.get('asset')];
   const png=await WuyingProductInput.prepare(asset,s,{azimuth:0,elevation:0});
   const bmp=await createImageBitmap(png);
   const ctx=new OffscreenCanvas(bmp.width,bmp.height).getContext('2d');
   ctx.drawImage(bmp,0,0);bmp.close();
   const pixels=ctx.getImageData(0,0,800,600).data;
   let l=800,r=0;
   for(let y=60;y<240;y++)for(let x=0;x<800;x++)if(pixels[(y*800+x)*4]<100){l=Math.min(l,x);r=Math.max(r,x)}
   return {width:r-l+1,hash:Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',pixels)))};
 });
 const edited=await sample();assert.ok(Math.abs(edited.width-width)<8,'edited ink width '+edited.width);
 await p.click('#toggleLock');await p.waitForSelector('#toggleLock[aria-pressed=true]:enabled');
 assert.deepEqual(await sample(),edited);
 await act('toggleLock');
 console.log('PASS locks/resplit/undo/redo/reload',shade.width,width,'relocked ink',edited.width);
 if(process.env.WY_SHAPE_ONLY==='1')return;
 await p.click('#railRender');
 const ready=()=>p.waitForSelector('#runFinal:visible:enabled',{timeout:120000});
 await ready();
 let previous;
 const records=[];
 for(const [label,finish] of [['matte','灯罩哑光白色塑料，matte white plastic lampshade'],['metal','灯罩海蓝色拉丝金属，blue brushed aluminum lampshade']]){
   await p.fill('#finalPrompt',finish+', desk lamp, silver stem and base, studio photograph');
   await p.screenshot({path:out+'/'+label+'-screen.png'});
   await p.click('#runFinal');
   const deadline=Date.now()+480000;
   while(!await p.evaluate(async old=>{
     const q=new URLSearchParams(location.search),s=WuyingWorkspace.open(q.get('project')),d=await s.read();
     const a=d.assets[q.get('asset')].render.finalAttempt;
     return a&&a.id!==old&&['done','failed','interrupted'].includes(a.status);
   },previous||'')){
     if(Date.now()>deadline)throw Error('等待本机出图超时');
     await p.waitForTimeout(700);
   }
   const result=await p.evaluate(async()=>{
     const q=new URLSearchParams(location.search),s=WuyingWorkspace.open(q.get('project')),d=await s.read();
     const a=d.assets[q.get('asset')],r=a.render,attempt=r.finalAttempt,j=d.jobs[attempt.id];
     if(attempt.status!=='done'||!r.final?.blobId)throw Error(attempt.error||attempt.status);
     const data=async id=>new Promise(async ok=>{const reader=new FileReader();reader.onload=()=>ok(reader.result.split(',')[1]);reader.readAsDataURL(await s.getBlob(id))});
     return {id:attempt.id,seed:j.settings.seed,camera:j.settings.productCamera,finishes:j.settings.finishes,engine:r.mold.clay?.engine,input:await data(j.inputBlobId),png:await data(r.final.blobId)};
   });
   const {png,input,...meta}=result;
   previous=meta.id;console.log(label,meta);
   fs.writeFileSync(out+'/'+label+'-input.png',Buffer.from(input,'base64'));
   await p.waitForSelector('.result-card [aria-pressed=true] .candidate-badge:text-is("HD")',{state:'attached'});
   const [file]=await Promise.all([p.waitForEvent('download'),p.click('#studioExport')]);
   await file.saveAs(out+'/'+label+'.png');
   assert.ok(fs.readFileSync(out+'/'+label+'.png').equals(Buffer.from(png,'base64')));
   assert.deepEqual(await parts(),after);
   records.push(meta);
   if(label==='matte'){await p.reload();await ready()}
 }
 assert.equal(records[0].seed,records[1].seed);
 assert.deepEqual(records[0].camera,records[1].camera);
 assert.notDeepEqual(records[0].finishes,records[1].finishes);
 fs.writeFileSync(out+'/checks.json',JSON.stringify({before,after,records},null,2));
 console.log('PASS two local finishes and byte-identical exports');
 }finally{console.log((await p.innerText('body')).slice(-390));await p.screenshot({path:out+'/last.png'});await browser.close();server.close()}
})().catch(e=>{console.error(e);process.exitCode=1});

