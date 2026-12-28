// node tools/e2e-product.cjs 输入.png或.jpg 产品名 [材质要求]，不传材质时只测分件。测试固定种子，仅访问本地服务。
const [, ,inputPath,product,brief]=process.argv;
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_PATH||'playwright');
const out=fs.mkdtempSync(path.join(process.env.WY_OUT||require('node:os').tmpdir(),'product-'));
const server=require('../server/workspace-api.cjs').createWorkspaceServer({directory:out,staticDirectory:path.resolve(__dirname,'../dist'),autoStartCloud:false,autoStartComfy:false});
(async()=>{
 console.log(out);
 const endpoint='http://127.0.0.1:'+(Number(process.env.COMFY_PORT)||8188);
 const checkpoint=({flux:'flux-2-klein-4b-fp8.safetensors',qwen:'qwen_image_2.1_turbo_int8_convrot.safetensors'})[process.env.WY_MODEL||'qwen']||'v1-5-pruned-emaonly-fp16.safetensors';
 console.log(checkpoint);
 if(brief&&!process.env.WY_REPLAY_PNG&&!process.env.WY_PROJECTIONS) assert.ok((await (await fetch(endpoint+'/models/'+(checkpoint.startsWith('v1')?'checkpoints':'diffusion_models'))).json()).includes(checkpoint));
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH});
 const p=await browser.newPage({viewport:{width:1440,height:900}});
 if(process.env.WY_ORBIT==='drawing')await p.route(/(127\.0\.0\.1:8188|\/api\/comfy-proxy)/,route=>route.abort());
 try{
 server.listen(0,'127.0.0.1');await require('node:events').once(server,'listening');
 const origin='http://127.0.0.1:'+server.address().port;
 p.setDefaultTimeout(40000);
 p.on('pageerror',e=>console.log(e.message));
 await p.addInitScript(m=>localStorage.setItem('wuying-workspace-model-v1',JSON.stringify(m)),{provider:'comfy',endpoint,checkpoint,controlnet:'control_v11p_sd15_scribble_fp16.safetensors'});
 await p.goto(origin+'/files.html');
 const query=await p.evaluate(async ({bytes,product,type,guided,short,region})=>{
 const pid=(await WuyingProjects.create(product)).id;
 const id=crypto.randomUUID(),blobId=crypto.randomUUID(),now=Date.now();
 let blob=new Blob([Uint8Array.from(atob(bytes),c=>c.charCodeAt(0))],{type});
 if(region){
   const [x,y,w,h]=region.split(',').map(Number);
   const image=await createImageBitmap(blob,x,y,w,h);
   const canvas=new OffscreenCanvas(w,h);
   canvas.getContext('2d').drawImage(image,0,0);
   blob=await canvas.convertToBlob();
   image.close();
 }
 if(short){
   const image=await createImageBitmap(blob),scale=short/Math.min(image.width,image.height);
   const canvas=new OffscreenCanvas(Math.round(image.width*scale),Math.round(image.height*scale));
   canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);
   blob=await canvas.convertToBlob({type:'image/jpeg',quality:.72});
   image.close();
 }
 const {width,height}=await createImageBitmap(blob);
 await WuyingWorkspace.open(pid).change(d=>{d.assets[id]={id,name:product,x:0,y:0,width,height,createdAt:now,updatedAt:now,layers:[{id:'l',name:'线稿',kind:'image',blobId,visible:true,opacity:1}],flow:{stage:guided?'sketch':'refine'},draft:guided?{revision:'empty',parts:[]}:{revision:'r0',reference:{blobId,assetId:id},parts:[]}}},[{id:blobId,blob}]);
 return '?project='+pid+'&asset='+id;
 },{region:process.env.WY_REGION,short:Number(process.env.WY_SHORT),guided:!!process.env.WY_GUIDED,type:/\.jpe?g$/i.test(inputPath)?'image/jpeg':'image/png',bytes:fs.readFileSync(inputPath).toString('base64'),product});
 if(process.env.WY_MASK)await p.addInitScript(()=>{
   const original=window.fetch;
   window.fetch=async(...args)=>{
     const response=await original(...args);
     if(String(args[0]).endsWith('/api/sam2/auto')&&response.ok){
       window.maskSent=!!JSON.parse(args[1].body).mask;
     }
     return response;
   };
 });
 const split=async()=>{await p.click('#vectorize');await p.waitForSelector('#vectorize:enabled');};
 // Confirmation now happens on generation. Mold-only checks must not start inference.
 const readyForRender=()=>p.waitForSelector('#runFinal:visible:enabled',{timeout:90000});
 const parts=()=>p.evaluate(async()=>{const q=new URLSearchParams(location.search);return (await WuyingWorkspace.open(q.get('project')).read()).assets[q.get('asset')].draft.parts});
 if(process.env.WY_LIVE_TEST){
   await p.goto(origin+'/image-studio.html'+query+'&stage=sketch');
   await p.waitForSelector('#sketchGuide button:visible');
   await p.evaluate(()=>document.querySelector('#studioLivePrompt').value='A compact desktop stapler with an ivory polymer shell, steel slides, satin metallic base. Preserve all gaps and exact outlines.');
   const tier=process.env.WY_TIER||'quality';
   assert.ok(['speed','balanced','quality'].includes(tier));
   const start=Date.now();
   await p.click('#studioLive');
   await p.click('[data-live-tier='+tier+']');
   await p.waitForFunction(()=>['done','failed'].includes(document.querySelector('#studioLiveDot').dataset.state),null,{timeout:240000});
   console.log('live',Date.now()-start,await p.textContent('#studioLiveState'));
   assert.equal(await p.getAttribute('#studioLiveDot','data-state'),'done');
   await p.click('#studioLivePause');
   const data=await p.evaluate(async()=>{
     const img=document.querySelector('#studioLiveImage');
     await img.decode();
     const blob=await (await fetch(img.src)).blob();
     const src=await new Promise(ok=>{const r=new FileReader();r.onload=()=>ok(r.result);r.readAsDataURL(blob)});
     return {src,width:img.naturalWidth,height:img.naturalHeight};
   });
   console.log(data.width,data.height);
   fs.writeFileSync(out+'/live.'+(data.src.includes('image/webp')?'webp':'png'),Buffer.from(data.src.split(',')[1],'base64'));
   await p.screenshot({path:out+'/live-screen.png'});
   return;
 }
 if(process.env.WY_GUIDED){
   await p.goto(origin+'/image-studio.html'+query+'&stage=sketch');
   await p.waitForSelector('#sketchGuide button:visible');
   assert.equal(await p.textContent('#sketchGuide button'),'自动分件');
   await p.screenshot({path:out+'/sketch.png'});
   await p.click('#sketchGuide button');
   await p.waitForURL('**/shape-studio.html*');
   await p.waitForSelector('#shapeParts li button');
   await p.waitForSelector('#vectorize:enabled');
 }else await p.goto(origin+'/shape-studio.html'+query);
 if(process.env.WY_STRUCTURE){
   await p.selectOption('#splitGranularity','structure');
   await p.waitForSelector('#fitDialog[open]');
   await p.screenshot({path:out+'/fit.png'});
   await p.click('#fitLayer');
   await p.locator('#fitPreview').screenshot({path:out+'/mask.png'});
   await p.click('#fitDialog button[value=cancel]');
   await p.waitForSelector('#vectorize:enabled');
   assert.equal((await parts()).length,0);
   await p.click('#vectorize');
   await p.click('#fitDialog button[value=apply]');
   await p.waitForSelector('#vectorize:enabled');
   assert.ok((await parts()).every(part=>part.surface&&part.confirmed===false));
   assert.equal((await parts()).length,Number(process.env.WY_STRUCTURE));
 }else if(!process.env.WY_GUIDED)await split();
 const status=await p.textContent('#shapeStatus');
 console.log(status);
 if(process.env.WY_MASK)assert.ok(/BiRefNet/.test(status)||await p.evaluate(()=>window.maskSent));
 const list=await parts();
 console.log(product,list.map(a=>[a.name,...[a.x,a.y,a.width,a.height].map(Math.round)].join(' ')));
 fs.writeFileSync(out+'/parts.json',JSON.stringify(list,null,2));
 if(process.env.WY_PEEK){
   await p.waitForFunction(()=>{const c=document.querySelector('#peekClay');if(c.dataset.error)throw Error(c.dataset.error);return !c.hidden});
   await p.locator('#shapePeek').screenshot({path:out+'/peek.png'});
   if(process.env.WY_ORBIT){
     const clay=p.locator('#peekClay');
     const settled=async()=>{
       await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
       await p.waitForFunction(()=>{
         const c=document.querySelector('#peekClay');
         return !c.hidden&&c.dataset.frame&&c.dataset.frame===c.dataset.requested;
       });
     };
     const capture=async engine=>{
       await settled();
       const box=await p.locator('#peekSvg').boundingBox();
       const x=box.x+box.width*.5,y=box.y+box.height*.55;
       const original=await clay.evaluate(el=>el.toDataURL());
       await clay.screenshot({path:out+'/'+engine+'-default.png'});
       const start=(await p.textContent('#peekAngleReadout')).match(/[-+]?\d+/g).map(Number);
       let previous=start[0],pitch=start[1];
       for(const [angle,el] of [[0,0],[45,0],[90,0],[180,0],[270,0],[360,55]]){
         if(angle!==previous||el!==pitch){
           await p.mouse.move(x,y);
           await p.mouse.down();
           await p.mouse.move(x-(angle-previous)*Math.PI/180/.008,y+(el-pitch)*Math.PI/180/.006,{steps:5});
           await p.mouse.up();
         }
         previous=angle;pitch=el;
         await settled();
         const label=await p.textContent('#peekAngleReadout');
         const name=el?'top':angle===270?'-90':angle;
         const [azimuth,elevation]=label.match(/[-+]?\d+/g).map(Number);
         assert.ok(Math.abs((azimuth-angle+540)%360-180)<=1&&Math.abs(el-elevation)<=1,label);
         const active=await clay.getAttribute('data-engine');
         if(active!==engine)throw Error('unexpected preview '+active+' at '+label);
         console.log(engine,name,label);
         await clay.screenshot({path:out+'/'+engine+'-'+name+'.png'});
       }
       await p.click('#peekResetBtn');
       await settled();
       assert.ok(await clay.evaluate((el,src)=>el.toDataURL()===src,original),'复位后体块未恢复');
       console.log('reset ok');
     };
     if(await clay.getAttribute('data-engine')==='parts')await capture('parts');
     if(process.env.WY_LOCK_ORBIT){
       await p.click('#selectAllParts');
       await settled();
       const selected=await clay.evaluate(c=>c.toDataURL());
       for(const [button,locked] of [['toggleLock',true],['undoDraft',false],['redoDraft',true]]){
         await p.click('#'+button);
         await p.waitForFunction(value=>document.querySelector('#toggleLock').getAttribute('aria-pressed')===String(value),locked);
         await settled();
         assert.ok((await parts()).every(part=>!!part.locked===locked));
         await clay.screenshot({path:out+'/'+button+'.png'});
         assert.ok(await clay.evaluate((c,src)=>c.toDataURL()===src,selected),button+' changed geometry');
         console.log(button,'stable');
       }
       await p.reload();
       await p.waitForSelector('#peekClay[data-engine="parts"]:not([hidden])');
       await settled();
       await p.click('#selectAllParts');
       await settled();
       assert.ok(await clay.evaluate((c,src)=>c.toDataURL()===src,selected),'locked reload changed geometry');
       console.log('lock reload stable');
       if(process.env.WY_LOCK_CAMERA){
         const expected=await p.evaluate(parts=>WuyingAssembly.frame(parts)?'frame':WuyingAssembly.grip(parts)?'grip':'studio',list);
         await p.click('#railRender');
         await readyForRender();
         const check=async()=>{
           await p.waitForSelector('.sphere-subject image');
           const mold=await p.evaluate(async()=>{
             const q=new URLSearchParams(location.search);
             return (await WuyingWorkspace.open(q.get('project')).read()).assets[q.get('asset')].render.mold;
           });
           assert.equal(mold.clay.assembly,expected);
           return mold.blobId;
         };
         const before=await check();
         await p.locator('.angle-sphere').first().press('ArrowRight');
         await p.waitForFunction(async id=>{
           const q=new URLSearchParams(location.search);
           const mold=(await WuyingWorkspace.open(q.get('project')).read()).assets[q.get('asset')].render.mold;
           return mold?.blobId&&mold.blobId!==id;
         },before);
         await readyForRender();
         await check();
         await p.screenshot({path:out+'/locked-camera.png'});
         console.log('lock camera stable',expected);
       }
       return;
     }
     if(process.env.WY_ORBIT==='drawing'||await p.isHidden('#peekMesh3d'))return;
     if(process.env.WY_ORBIT==='model'&&await p.getAttribute('#peekMesh3d','aria-pressed')==='false')await p.click('#peekMesh3d');
     await p.waitForSelector('#peekClay[data-engine="hunyuan3d"]:not([hidden])',{timeout:205000});
     await capture('hunyuan3d');
     if(process.env.WY_ORBIT==='auto'){
       assert.equal(Number(await clay.getAttribute('data-pickable')),list.length);
       const initial=await clay.evaluate(el=>el.toDataURL());
       await p.reload();
       await p.waitForSelector('#peekClay[data-engine="hunyuan3d"]:not([hidden])');
       await settled();
       assert.ok(await clay.evaluate((el,src)=>el.toDataURL()===src,initial),'刷新后重建网格不一致');
       const point=await clay.evaluate(el=>{
         const {width:w,height:h}=el,rect=el.getBoundingClientRect();
         const rgba=el.getContext('2d').getImageData(0,0,w,h).data;
         for(let y=8;y<h-8;y+=4)for(let x=8;x<w-8;x+=4){
           if([0,6,-6,6*w,-6*w].every(d=>rgba[4*(y*w+x+d)+3]===255))
             return {x:rect.left+x*rect.width/w,y:rect.top+y*rect.height/h};
         }
       });
       assert.ok(point);
       await p.mouse.click(point.x,point.y);
       await p.waitForFunction(()=>!document.querySelector('#peekSolo').disabled);
       assert.equal(await clay.getAttribute('data-engine'),'hunyuan3d');
       console.log('pick after reload ok');
       await p.click('#peekMesh3d');
       await p.waitForSelector('#peekClay[data-engine="parts"]:not([hidden])');
       assert.deepEqual(await parts(),list);
       console.log('reload and switch ok');
     }
     return;
   }
   if(process.env.WY_RECON){
     await p.waitForSelector('#peekClay[data-engine="hunyuan3d"]:not([hidden])',{timeout:210000});
     await p.locator('#shapePeek').screenshot({path:out+'/reconstructed.png'});
     const rendered=await p.locator('#peekClay').evaluate(el=>el.toDataURL());
     await p.reload();
     await p.waitForSelector('#peekClay[data-engine="hunyuan3d"]:not([hidden])');
     await p.locator('#shapePeek').screenshot({path:out+'/reloaded.png'});
     assert.equal(await p.locator('#peekClay').evaluate((el,expected)=>el.toDataURL()===expected,rendered),true);
     return;
   }
   if(process.env.WY_PEEK_VIEWS){
     const solid=()=>p.waitForSelector('#peekClay:not([hidden])');
     const clayPixels=()=>p.locator('#peekClay').evaluate(el=>el.toDataURL());
     const initialPixels=await clayPixels();
     const snap=async name=>{await solid();await p.locator('#shapePeek').screenshot({path:out+'/'+name+'.png'})};
     const box=await p.locator('#peekSvg').boundingBox();
     const x=box.x+box.width*.74,y=box.y+box.height*.5;
     await p.mouse.move(x,y);await p.mouse.down();
     await p.mouse.move(x-125,y-35,{steps:16});
     assert.ok(await p.isVisible('#peekClay:not([hidden])'));
     await p.mouse.up();
     await p.waitForFunction(()=>document.querySelector('#peekAngleReadout').textContent.includes('+29'));
     await p.waitForTimeout(500);await snap('turned');
     await p.click('#peekResetBtn');await p.waitForTimeout(500);
     await p.click('#peekSeparate');await snap('separated');
     await p.click('#peekSeparate');await snap('restored');
     assert.ok(await clayPixels()===initialPixels,'恢复装配后体块发生变化');
     assert.deepEqual(await parts(),list);
     if(!process.env.WY_RING_CHECK){
       await p.locator('#selectAllParts').evaluate(el=>el.click());
       await p.click('#toggleLock');
       await p.waitForSelector('#toggleLock[aria-pressed="true"]:enabled');
       assert.ok((await parts()).every(a=>a.locked&&a.confirmed));
       await p.reload();await snap('locked');
       assert.ok(await clayPixels()===initialPixels,'全锁刷新后预览有变化');
       console.log('PASS locked preview pixels');
       return;
     }
   }
   if(process.env.WY_RING_CHECK){
     const fit=p.locator('#peekGrip');
     assert.equal(await fit.getAttribute('aria-pressed'),'true');
     await fit.click();
     await p.waitForSelector('#peekClay:not([hidden])');
     assert.equal(await fit.getAttribute('aria-pressed'),'false');
     await p.locator('#shapePeek').screenshot({path:out+'/raw.png'});
     await fit.click();
     await p.waitForFunction(()=>document.querySelector('#peekGrip').getAttribute('aria-pressed')==='true'&&
       !document.querySelector('#peekClay').hidden);
     const box=await p.locator('#peekSvg').boundingBox();
     const x=box.x+box.width*.75,y=box.y+box.height*.5;
     await p.mouse.move(x,y);
     await p.mouse.down();
     await p.mouse.move(x-125,y-35,{steps:12});
     assert.equal(await p.isVisible('#peekClay:not([hidden])'),true);
     await p.mouse.up();
     await p.waitForFunction(()=>document.querySelector('#peekAngleReadout').textContent.includes('+29'));
     await p.waitForTimeout(450);
     await p.locator('#shapePeek').screenshot({path:out+'/right.png'});
     await p.mouse.move(x-125,y-35);
     await p.mouse.down();
     await p.mouse.move(x-62.5,y-70,{steps:10});
     await p.mouse.up();
     await p.waitForFunction(()=>document.querySelector('#peekAngleReadout').textContent.includes('俯仰 0°'));
     await p.waitForTimeout(450);
     await p.locator('#shapePeek').screenshot({path:out+'/front.png'});
     await p.click('#peekResetBtn');
     await p.click('#peekSeparate');
     assert.equal(await fit.isVisible(),false);
     await p.click('#peekSeparate');
     await p.waitForSelector('#peekClay:not([hidden])');
     assert.deepEqual(await parts(),list);
   }
   if(process.env.WY_GUIDED){
     await p.screenshot({path:out+'/refine.png'});
     assert.ok(await p.locator('#shapeCanvas .review-tint').count());
     await p.click('#partMap');
     assert.equal(await p.locator('#shapeCanvas .review-tint').count(),0);
     await p.click('#partMap');
     await p.click('#peekSeparate');
     await p.waitForSelector('#peekClay:not([hidden])');
     await p.locator('#shapePeek').screenshot({path:out+'/separated.png'});
     await p.click('#peekSeparate');
     await p.waitForSelector('#peekClay:not([hidden])');
   }
   await p.click('#peekExpand');
   await p.waitForSelector('#shapePeek:fullscreen #peekClay:not([hidden])');
   await p.waitForFunction(()=>document.querySelector('#peekClay').width>700);
   await p.screenshot({path:out+'/large.png'});
   await p.click('#peekExpand');
   await p.waitForSelector('#shapePeek:not(:fullscreen)');
   await p.waitForSelector('#peekClay:not([hidden])');
   await p.waitForFunction(()=>{
     const c=document.querySelector('#peekClay');
     return !c.hidden&&c.width<700&&c.clientWidth>0;
   });
   const position=await p.locator('#peekClay').evaluate(canvas=>{
     const {width:w,height:h}=canvas,pixels=canvas.getContext('2d').getImageData(0,0,w,h).data;
     const x=Math.round(w/2);
     for(let y=4;y<h-4;y++)if([0,-3,3,-3*w,3*w].every(d=>pixels[4*(w*y+x+d)+3]===255))
       return {x:x*canvas.clientWidth/w,y:y*canvas.clientHeight/h};
     throw Error('No visible surface in preview');
   });
   await p.locator('#peekSvg').click({position});
   await p.click('#peekSolo');
   await p.waitForSelector('#peekSolo[aria-pressed=true]');
   await p.waitForSelector('#peekClay:not([hidden])');
   await p.locator('#shapePeek').screenshot({path:out+'/solo.png'});
   await p.click('#peekSolo');
   assert.deepEqual(await parts(),list);
 }
 await p.screenshot({path:out+'/parts.png'});
 if(process.env.WY_RING_CHECK){
   const keys=list.filter(a=>a.name.startsWith('按键 '));
   assert.equal(keys.length,4);
   const key=keys.reduce((a,b)=>a.width<b.width?a:b);
   await p.locator('#shapeParts li button').filter({hasText:key.name}).first().click();
   await p.click('#toggleLock');
   await p.waitForSelector('#toggleLock[aria-pressed="true"]:enabled');
   await split();
   await p.reload();
   await p.waitForSelector('#shapeParts li');
   const after=await parts();
   assert.equal(after.length,list.length);
   assert.equal(after.filter(a=>a.name.startsWith('按键 ')).length,4);
   const kept=after.find(a=>a.id===key.id);
   assert.ok(kept?.locked);
   for(const field of ['name','x','y','width','height','points'])assert.deepEqual(kept[field],key[field]);
   console.log('Locked key preserved after split and reload',key.name);
   fs.writeFileSync(out+'/resplit.json',JSON.stringify(after,null,2));
   if(process.env.WY_GRIP_MOLD){
     const assembly=()=>p.evaluate(async()=>{
       const q=new URLSearchParams(location.search);
       const items=(await WuyingWorkspace.open(q.get('project')).read()).assets[q.get('asset')].draft.parts;
       return WuyingAssembly.grip(items);
     });
     const before=await assembly();
     assert.ok(before?.[0].gripProfile);
     const byId=(pieces,items)=>pieces.map(piece=>({...piece,source:items[piece.source].id}));
     const original=await p.evaluate(items=>WuyingAssembly.grip(items),list);
     assert.deepEqual(byId(before,after),byId(original,list));
     await p.locator('#selectAllParts').evaluate(el=>el.click());
     await p.click('#toggleLock');
     await p.waitForSelector('#toggleLock[aria-pressed="true"]:enabled');
     assert.ok((await parts()).every(a=>a.locked&&a.confirmed));
     assert.deepEqual(await assembly(),before);
     await p.reload();
     await p.waitForSelector('#peekGrip[aria-pressed="true"]');
     await p.waitForSelector('#peekClay:not([hidden])');
     await p.locator('#shapePeek').screenshot({path:out+'/locked.png'});
     await p.click('#railRender');
     const readMold=()=>p.evaluate(async()=>{
       const q=new URLSearchParams(location.search);
       return (await WuyingWorkspace.open(q.get('project')).read()).assets[q.get('asset')].render.mold;
     });
     await readyForRender();
     assert.deepEqual(await assembly(),before);
     assert.equal((await readMold()).clay.assembly,'grip');
     await p.waitForSelector('.sphere-subject image');
     await p.screenshot({path:out+'/camera.png'});
     await p.uncheck('#frameAssembly');
     await readyForRender();
     assert.equal((await readMold()).clay.assembly,'studio');
     await p.check('#frameAssembly');
     await readyForRender();
     assert.equal((await readMold()).clay.assembly,'grip');
     await p.click('#clayFront');
     await readyForRender();
     const front=await readMold();
     assert.ok(front.clay.assembly==='grip'&&front.angles.azimuth===0);
     await p.reload();
     await p.waitForSelector('#runFinal:enabled');
     assert.deepEqual(await readMold(),front);
     assert.deepEqual(await assembly(),before);
     const alpha=await p.evaluate(async id=>{
       const q=new URLSearchParams(location.search),store=WuyingWorkspace.open(q.get('project'));
       const image=await createImageBitmap(await store.getBlob(id));
       const c=new OffscreenCanvas(200,200),ctx=c.getContext('2d');
       ctx.drawImage(image,0,0,200,200);
       image.close();
       return [[100,132],[65,132],[135,132],[100,96],[100,173]].map(([x,y])=>ctx.getImageData(x,y,1,1).data[3]);
     },front.blobId);
     assert.deepEqual(alpha,[0,255,255,255,255]);
     await p.waitForSelector('.sphere-subject image');
     await p.screenshot({path:out+'/front-mold.png'});
     await p.click('#studioFlowRail [data-stage="refine"]');
     await p.waitForSelector('#peekGrip[aria-pressed="true"]');
     await p.waitForSelector('#peekClay:not([hidden])');
     assert.deepEqual(await assembly(),before);
     await p.click('#railRender');
     await p.waitForSelector('#runFinal:enabled');
     assert.deepEqual(await readMold(),front);
     console.log('PASS locked grip, camera, front mold and reload');
   }
 }
 if(process.env.WY_GUIDED){
   await p.setViewportSize({width:1280,height:720});
   await p.locator('#shapeParts li button').first().click();
   assert.ok(await p.isVisible('#splitPart'));
   assert.equal(await p.isVisible('#mergeParts'),false);
   await p.screenshot({path:out+'/selected.png'});
   await p.locator('#shapeParts li button').nth(1).click({modifiers:['Shift']});
   assert.ok(await p.isVisible('#mergeParts'));
   await p.setViewportSize({width:1440,height:900});
   const calls=await p.evaluate(async()=>{
     const compute=window.WuyingCompute,fn=compute.detectFromImage;
     let calls=0;
     compute.detectFromImage=(...args)=>{calls++;return fn.apply(compute,args)};
     const button=document.querySelector('#vectorize');
     button.click();
     while(button.disabled)await new Promise(r=>setTimeout(r,20));
     return calls;
   });
   assert.equal(calls,0);
   assert.equal((await parts()).length,list.length);
   await p.locator('#shapeParts li button').first().click();
   const part=(await parts())[0],width=Number((part.width*.94).toFixed(2));
   await p.locator('#partParamsSection').evaluate(el=>el.open=true);
   await p.fill('#partWidth',String(width));
   assert.equal(await p.textContent('#partGuide button'),'保存并去确认机位');
   assert.equal((await parts())[0].width,part.width);
   await p.click('#partGuide button');
   await readyForRender();
   assert.equal((await parts())[0].width,width);
   await p.screenshot({path:out+'/camera.png'});
   for(const id of ['clayLeft','clayRight','clayTop','clayHero']){
     await p.click('#'+id);
     assert.equal(await p.getAttribute('#'+id,'aria-pressed'),'true');
     assert.equal(await p.isVisible('#cameraRisk'),id!=='clayHero');
   }
   await readyForRender();
   await p.screenshot({path:out+'/material.png'});
   console.log('PASS guided flow');
 }
 if(!brief)return;
 assert.ok(list.length);
 if(process.env.WY_EDIT){
   const part=list.find(p=>p.name==='握把')||list[0],width=Number((part.width*Number(process.env.WY_FACTOR||.80)).toFixed(2));
   await p.locator('#shapeParts li button').filter({hasText:part.name}).first().click();
   await p.locator('#partParamsSection').evaluate(el=>el.open=true);
   await p.fill('#partWidth',String(width));
   await p.click('#savePart');
   await p.waitForSelector('#vectorize:enabled');
   await p.reload();await p.waitForSelector('#vectorize:enabled');
   assert.ok(Math.abs((await parts()).find(p=>p.id===part.id).width-width)<.02);
 }
 if(process.env.WY_CAD)await p.addInitScript(()=>document.addEventListener('DOMContentLoaded',()=>{
   const choice=document.querySelector('#clayEngineSelect');
   if(choice)choice.value='sculta';
 }));
 if(!process.env.WY_GUIDED&&!process.env.WY_GRIP_MOLD)await p.click('#railRender');
 await readyForRender();
 const views=(process.env.WY_VIEW||'').split(',');
 const readAttempt=()=>p.evaluate(async()=>{
   const q=new URLSearchParams(location.search);
   return (await WuyingWorkspace.open(q.get('project')).read()).assets[q.get('asset')].render?.finalAttempt?.id;
 });
 const projectParts=()=>p.evaluate(async()=>{
   const q=new URLSearchParams(location.search);
   return (await WuyingWorkspace.open(q.get('project')).read()).assets[q.get('asset')].draft.parts;
 });
 const originalParts=views.length>1?await projectParts():null;
 for(const view of views){
 if(view){
   assert.ok(['clayFront','clayHero','clayOpposite','clayLeft','clayRight','clayTop'].includes(view));
   await p.click('#'+view);
   await readyForRender();
 }
 const dir=views.length>1?path.join(out,view):out;
 if(views.length>1)fs.mkdirSync(dir,{recursive:true});
 if(view===views[0]){
 const seed=Number(process.env.WY_SEED||121518);
 assert.ok(Number.isSafeInteger(seed)&&seed>=0&&seed<=0xffffffff);
 console.log('seed',seed);
 await p.evaluate(seed=>{
   const run=WuyingWorkflow.run;
   WuyingWorkflow.run=(store,request,...args)=>run(store,{...request,seed},...args);
 },seed);
 // 回放已生成的原始图，只复测后处理、入库与导出，不计作新推理。
 if(process.env.WY_REPLAY_PNG){
   const replay=fs.readFileSync(process.env.WY_REPLAY_PNG);
   console.log('REPLAY',process.env.WY_REPLAY_PNG);
   fs.writeFileSync(out+'/replay.txt',path.basename(process.env.WY_REPLAY_PNG));
   await p.evaluate(bytes=>{
     WuyingComfy.renderQwen=async()=>({blob:new Blob([Uint8Array.from(atob(bytes),c=>c.charCodeAt(0))],{type:'image/png'})});
   },replay.toString('base64'));
 }
 }
 if(process.env.WY_PROJECTIONS){
   const result=await p.evaluate(async()=>{
     const q=new URLSearchParams(location.search),store=WuyingWorkspace.open(q.get('project'));
     const asset=(await store.read()).assets[q.get('asset')],mold=asset.render.mold;
     const meta={size:{width:1024,height:Math.round(1024*asset.height/asset.width)},finishes:WuyingBlockRender.partPalette(asset)};
     const blob=await WuyingProductInput.prepare(asset,store,mold.angles,meta);
     if(!meta.fittedView&&!meta.grip)throw Error(JSON.stringify(mold.clay));
     const png=await new Promise(ok=>{const r=new FileReader();r.onload=()=>ok(r.result);r.readAsDataURL(blob)});
     return {png,angles:mold.angles,engine:mold.clay.engine};
   });
   fs.writeFileSync(dir+'/actual-input.png',Buffer.from(result.png.split(',')[1],'base64'));
   console.log(view,result.engine,result.angles);
   if(originalParts)assert.deepEqual(await projectParts(),originalParts);
   continue;
 }
 const previous=await readAttempt();
 await p.fill('#finalPrompt',brief+'，'+product+', professional studio product photograph, softbox lighting, realistic materials');
 await p.screenshot({path:dir+'/mold.png'});if(process.env.WY_MOLD_ONLY==='1')return;
 await p.click('#runFinal');
 const deadline=Date.now()+600000;
 while((previous&&await readAttempt()===previous)||!await p.evaluate(async()=>{const q=new URLSearchParams(location.search);const r=(await WuyingWorkspace.open(q.get('project')).read()).assets[q.get('asset')].render;return ['done','failed'].includes(r?.finalAttempt?.status)})){if(Date.now()>deadline)throw Error('精修超时');await p.waitForTimeout(400)}
 console.log(await p.textContent('#moldMeta'));
 const inspected=await p.evaluate(async()=>{
   const q=new URLSearchParams(location.search),s=WuyingWorkspace.open(q.get('project')),d=await s.read(),id=q.get('asset'),a=d.assets[id];
   const j=d.jobs[a.render.finalAttempt.id];
   if(!j)throw Error(a.render.finalAttempt.error);
   if(!a.render.mold.confirmedAt||j.sourceId!==id||j.settings.preserveMold||j.references.length||j.finishMask||!j.settings.productCamera||
      j.inputBlobId===a.render.mold.blobId||!a.render.final)throw Error(a.render.finalAttempt.error||'Incorrect final input');
   if(a.render.mold.projected&&['sculta','hunyuan3d'].includes(a.render.mold.clay?.engine)&&!j.settings.fittedView&&!j.settings.grip)throw Error('missing camera projection');
   const image=await s.getBlob(j.inputBlobId);
   const url=await new Promise(ok=>{const r=new FileReader();r.onload=()=>ok(r.result);r.readAsDataURL(image)});
   return {url,camera:j.settings.productCamera,edited:j.prompt.includes('Design changes'),angles:a.render.mold.angles};
 });
 assert.deepEqual(inspected.camera,inspected.angles);
 const expected={clayLeft:[270,0],clayRight:[90,0],clayTop:[0,85],clayFront:[0,0],clayHero:[328,18],clayOpposite:[32,18]}[view];
 if(originalParts)assert.deepEqual(await projectParts(),originalParts);
 if(expected)assert.deepEqual([inspected.camera.azimuth,inspected.camera.elevation],expected);
 if(process.env.WY_EDIT)assert.ok(inspected.edited);
 fs.writeFileSync(dir+'/actual-input.png',Buffer.from(inspected.url.split(',')[1],'base64'));
 console.log('PASS product input',inspected.camera,'edits',inspected.edited);
 const result=await p.evaluate(async()=>{const q=new URLSearchParams(location.search),s=WuyingWorkspace.open(q.get('project')),d=await s.read(),r=d.assets[q.get('asset')].render;
 if(!r.final?.blobId)throw Error(r.finalAttempt.error||'未生成');
 return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await (await s.getBlob(r.final.blobId)).arrayBuffer())))});
 await p.waitForSelector('.result-card [aria-pressed=true] .candidate-badge:text-is("HD")',{state:'attached'});
 const [file]=await Promise.all([p.waitForEvent('download'),p.click('#studioExport')]);await file.saveAs(dir+'/export.png');
 assert.ok(require('node:crypto').createHash('sha256').update(fs.readFileSync(dir+'/export.png')).digest().equals(Buffer.from(result)),'导出与成图不一致');
 console.log('PASS PNG SHA-256',Buffer.from(result).toString('hex'));
 }
 }finally{await p.screenshot({path:out+'/last.png'});await browser.close();server.close()}
})().catch(e=>{console.error(e);process.exitCode=1});

