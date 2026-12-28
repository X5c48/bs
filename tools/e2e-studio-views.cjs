const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {chromium}=require(process.env.PLAYWRIGHT_PATH||'playwright');
const items=require('./studio-fixtures.cjs');
const root=fs.mkdtempSync(path.join(process.env.WY_OUT||os.tmpdir(),'views-'));
const server=require('../server/workspace-api.cjs').createWorkspaceServer({directory:root,autoStartCloud:false,autoStartComfy:false});
(async()=>{
 console.log(root);
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH});
 try{
 server.listen(0,'127.0.0.1');await require('node:events').once(server,'listening');
 const origin='http://127.0.0.1:'+server.address().port;
 const p=await browser.newPage();
 await p.goto(origin+'/files.html');
 for(const f of ['sketch-rules','shape-model','block-render','sculta-clay','comfy','workspace-render'])await p.addScriptTag({url:origin+'/'+f+'.js'});
 const endpoint='http://127.0.0.1:'+(Number(process.env.COMFY_PORT)||18188);
 const checkpoint=process.env.WY_MODEL==='flux'?'flux-2-klein-4b-fp8.safetensors':'qwen_image_2.1_turbo_int8_convrot.safetensors';
 const seed=121518;
 const selected=process.argv.slice(2);
 const save=(file,data)=>fs.writeFileSync(path.join(root,file+'.png'),Buffer.from(data.split(',')[1],'base64'));
 const views=process.env.WY_VIEWS||'front,left,right';
 for(const [view,az,el] of [['left',-29,16],['front',0,0],['right',33,16]]){
 if(!views.split(',').includes(view))continue;
 for(const [id,item] of Object.entries(items)){
 if(selected.length&&!selected.includes(id))continue;
 const file=id+'-'+view;
 const result=await p.evaluate(async ({item,az,el})=>{
   for(const part of item.parts)WuyingShapeModel.createPart(part.id,part.shape,part.name,part,{width:1000,height:800});
   const colors=item.parts.map(a=>a.color.slice(1).match(/../g).map(x=>parseInt(x,16)));
   const materials=item.parts.map(a=>a.material);
   const r=await WuyingClay.render(item.parts,960,768,az,el,colors,undefined,materials);
   window.scene=r;
   const data=window.encode=b=>new Promise((ok,fail)=>{const f=new FileReader();f.onload=()=>ok(f.result);f.onerror=fail;f.readAsDataURL(b)});
   return {engine:r.info.engine,image:await data(r.blob)};
 },{item,az,el});
 save(file+'-geometry',result.image);
 console.log(file,result.engine);
 if(process.env.WY_GEOMETRY_ONLY==='1')continue;
 const replay=process.env.WY_STUDIO_REPLAY;
 if(replay){
   if(process.env.WY_MODEL!=='flux')throw Error('回放只支持 FLUX 原图');
   const bytes=fs.readFileSync(path.join(replay,file+'.png')).toString('base64');
   await p.evaluate(bytes=>{
     WuyingComfy.renderFlux2Klein=async()=>({blob:new Blob([Uint8Array.from(atob(bytes),c=>c.charCodeAt(0))],{type:'image/png'})});
   },bytes);
 }
 const prompt=item.name+'，保留输入中每个零件的位置、数量、颜色和空隙，保持原有视角。工业产品棚拍，真实材料与细腻表面、清晰接缝、柔光箱反射，浅灰无缝背景。'+item.parts.map(a=>a.name+a.material).join('、');
 const final=await p.evaluate(async ({endpoint,checkpoint,seed,prompt})=>{
   const {blob,finishMask}=window.scene;
   const result=await WuyingWorkspaceRender.generate({kind:'render',preserveMold:true,source:blob,finishMask,maskSnapshot:{width:960,height:768},provider:'comfy',endpoint,checkpoint,seed,prompt,signal:new AbortController().signal});
   return window.encode(result);
 },{endpoint,checkpoint,seed,prompt});
 save(file,final);
 fs.appendFileSync(path.join(root,'views.jsonl'),JSON.stringify({file,az,el,checkpoint,seed,prompt,replay:!!replay})+'\n');
 console.log('PASS',file);
 }
 }
 }finally{await browser.close();server.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
