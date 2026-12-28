// Replay a closed, isolated e2e-product workspace containing a real Hunyuan sketch assembly.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_PATH||'playwright');
const {DatabaseSync}=require('node:sqlite');
const source=path.resolve(process.argv[2]);
const out=fs.mkdtempSync(path.join(process.env.WY_OUT||require('node:os').tmpdir(),'finish-'));
console.log(out);
const db=new DatabaseSync(path.join(source,'workspace.sqlite'),{readOnly:true});
const rows=db.prepare('select id,document from projects').all();
assert.equal(rows.length,1);
const row=rows[0],asset=Object.values(JSON.parse(row.document).assets).find(a=>a.draft?.mesh3d);
assert.ok(asset?.draft.mesh3d.sourceSig.includes('|sketch3|'));
db.close();
fs.cpSync(source,out,{recursive:true,filter:file=>file===source||['workspace.sqlite','media'].includes(path.relative(source,file).split(path.sep)[0])});
const server=require('../server/workspace-api.cjs').createWorkspaceServer({directory:out,staticDirectory:path.resolve(__dirname,'../dist'),autoStartCloud:false,autoStartComfy:false});
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH});
 const p=await browser.newPage({viewport:{width:1440,height:900}});
 try{
 server.listen(0,'127.0.0.1');await require('node:events').once(server,'listening');
 const origin='http://127.0.0.1:'+server.address().port;
 await p.route('**/*',r=>r.request().url().startsWith(origin+'/')?r.continue():r.abort());
 p.on('pageerror',e=>console.log(e.message));
 await p.goto(origin+'/shape-studio.html?project='+row.id+'&asset='+asset.id);
 const canvas=p.locator('#peekClay[data-engine="hunyuan3d"]:not([hidden])');
 const settled=()=>p.waitForFunction(()=>{const c=document.querySelector('#peekClay');return c.dataset.frame&&c.dataset.frame===c.dataset.requested});
 await canvas.waitFor();await settled();
 await p.locator('#shapeParts li button').first().click();await settled();
 const first=await canvas.evaluate(c=>c.toDataURL());
 await p.click('#toggleLock');await p.waitForSelector('#toggleLock[aria-pressed=true]:enabled');await settled();
 assert.equal(await canvas.evaluate((c,url)=>c.toDataURL()===url,first),true);
 console.log('lock pixels stable');
 await p.click('#railRender');
 const check=async(angle)=>{
   await p.waitForFunction(az=>WuyingWorkspace.open(new URLSearchParams(location.search).get('project')).read().then(d=>{
     const m=d.assets[new URLSearchParams(location.search).get('asset')].render?.mold;
     return !!m&&(az==null||m.angles.azimuth===az&&m.angles.elevation===0)
   }),angle);
   await p.waitForSelector('#runFinal:enabled');
   const snapshot=await p.evaluate(async()=>{
     const q=new URLSearchParams(location.search),a=(await WuyingWorkspace.open(q.get('project')).read()).assets[q.get('asset')];
     return [a.render.mold.clay,a.render.mold.angles,a.render.mold.material,a.draft.parts[0].locked];
   });
   console.log(snapshot[0].engine,snapshot[1],snapshot[2]);
   assert.equal(snapshot[0].meshBlobId,asset.draft.mesh3d.blobId);assert.ok(snapshot[3]);
 };
 await check(null);
 const target=asset.draft.parts.find((a,i)=>i&&a.depthLayer>0);
 assert.ok(target);
 const material=target.name+' 红色金属';
 await p.evaluate(()=>{for(let n=document.querySelector('#moldMaterial');n;n=n.parentElement)if(n.tagName==='DETAILS')n.open=true});
 await p.fill('#moldMaterial',material);
 await p.click('#clayFront');await check(0);
 const capture=async (angle,blue=false)=>{
   const result=await p.evaluate(async({target})=>{
     const q=new URLSearchParams(location.search),store=WuyingWorkspace.open(q.get('project')),a=(await store.read()).assets[q.get('asset')];
     const m=a.render.mold,finishes=WuyingBlockRender.partPalette(a,[document.querySelector('#finalPrompt').value,m.material].filter(Boolean).join('；'));
     const blob=await WuyingProductInput.prepare(a,store,m.angles,{size:{width:420,height:420},finishes});
     const bmp=await createImageBitmap(blob),c=document.createElement('canvas');c.width=c.height=420;
     c.getContext('2d').drawImage(bmp,0,0);bmp.close();
     return {image:c.toDataURL().split(',')[1],finish:finishes.find(x=>x.id===target)};
   },{target:target.id});
   const buf=Buffer.from(result.image,'base64');fs.writeFileSync(path.join(out,angle+'.png'),buf);
   assert.equal(result.finish.color,blue?'#1467d1':'#cf3030');assert.equal(result.finish.material,blue?'塑料':'金属');
   return buf;
 };
 const front=await capture('front');
 const turn=async angle=>{
   await p.locator('#studioAngleSphere svg').evaluate(el=>{
     for(let i=0;i<6;i++)el.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',shiftKey:true,bubbles:true}));
   });
   await check(angle);
 };
 await turn(90);await capture('side');await turn(180);const rear=await capture('rear');
 await p.reload();await check(180);
 await p.click('#clayFront');await check(0);
 assert.ok(front.equals(await capture('reset')));
 await p.evaluate(()=>{for(let n=document.querySelector('#moldMaterial');n;n=n.parentElement)if(n.tagName==='DETAILS')n.open=true});
 await p.fill('#moldMaterial','');
 await p.click('#clayRight');await check(90);
 assert.equal(await p.inputValue('#moldMaterial'),'','cleared finish came back');
 const blue=target.name+' 蓝色塑料，'+asset.draft.parts[0].name+' 绿色金属';
 await p.fill('#finalPrompt',blue);
 const cameraUrl=p.url();
 await p.goto(origin+'/shape-studio.html?project='+row.id+'&asset='+asset.id);
 await canvas.waitFor();await settled();
 await p.goto(cameraUrl);await check(90);

 assert.equal(await p.inputValue('#finalPrompt'),blue);
 assert.ok((await p.textContent('#moldMeta')).includes(target.name+' #1467d1 塑料'));
 assert.ok(!(await p.textContent('#moldMeta')).includes('#258856'));
 await turn(180);
 assert.ok(rear.equals(await capture('blue-rear',true)),'front finish leaked onto the back');
 await p.click('#clayFront');await check(0);
 assert.ok(!front.equals(await capture('blue-front',true)),'finish did not change');

 console.log('PASS locked mesh, persistent materials and camera cycle');
 }finally{await p.screenshot({path:out+'/last.png'});await browser.close();server.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
