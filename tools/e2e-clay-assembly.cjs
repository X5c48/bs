// Isolated presentation test. Read only draft geometry from a project export.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_PATH||'playwright');
const out=fs.mkdtempSync(path.join(process.env.WY_OUT||require('node:os').tmpdir(),'clay-'));
const isPng=/\.png$/i.test(process.argv[2]);
function readProduct(){
  if(!isPng){
    const {document}=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
    return Object.values(document.assets).find(a=>a.draft?.parts?.length);
  }
  const {decodePng}=require('./png-lib.cjs'),src=decodePng(fs.readFileSync(process.argv[2]));
  const [left,top,width,height]=process.argv[3].split(',').map(Number);
  const rgba=new Uint8ClampedArray(width*height*4);
  for(let i=0;i<width*height;i++){
    const j=((top+Math.floor(i/width))*src.width+left+i%width)*src.channels;
    rgba.set(src.data.subarray(j,j+3),i*4);rgba[4*i+3]=255;
  }
  const fit=require('../dist/structure-fit.js').fitStructure(rgba,width,height,require('../dist/product-structures.js'));
  assert.ok(fit.accepted);
  const model=require('../dist/shape-model.js');
  return {width,height,draft:{parts:fit.parts.map((p,i)=>model.createPart('p'+i,p.shape,p.name,p,{width,height}))}};
}
const {width,height,draft}=readProduct();
const server=require('../server/workspace-api.cjs').createWorkspaceServer({directory:out,staticDirectory:path.resolve(__dirname,'../dist'),autoStartCloud:false,autoStartComfy:false});
(async()=>{
  console.log(out);
  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH});
  const p=await browser.newPage({viewport:{width:1600,height:960}});
  try{
    server.listen(0,'127.0.0.1');await require('node:events').once(server,'listening');
    const origin='http://127.0.0.1:'+server.address().port;
    p.on('pageerror',e=>console.error(e.message));
    p.on('console',msg=>{if(msg.type()==='warning')console.log(msg.text().slice(0,120))});
    await p.goto(origin+'/files.html');
    const query=await p.evaluate(async ({width,height,parts})=>{
      const pid=(await WuyingProjects.create('结构白模复测')).id;
      const id=crypto.randomUUID(),now=Date.now();
      await WuyingWorkspace.open(pid).change(d=>{d.assets[id]={id,name:'草图 1',x:0,y:0,width,height,createdAt:now,updatedAt:now,layers:[],flow:{stage:'render'},draft:{revision:'r0',parts}}});
      return '?project='+pid+'&asset='+id+'&stage=render';
    },{width,height,parts:draft.parts});
    await p.goto(origin+'/image-studio.html'+query);
    for(const view of ['clayHero','clayFront','clayOpposite']){
      if(view!=='clayHero')await p.click('#'+view);
      await p.waitForFunction(async view=>{
        const q=new URLSearchParams(location.search),store=WuyingWorkspace.open(q.get('project'));
        const a=(await store.read()).assets[q.get('asset')],m=a.render?.mold;
        if(!m||m.angles.azimuth!==({clayHero:328,clayFront:0,clayOpposite:32})[view])return false;
        return true;
      },view,{timeout:15000});
      await p.waitForSelector('#moldConfirm:enabled');
      const result=await p.evaluate(async()=>{
        const q=new URLSearchParams(location.search),store=WuyingWorkspace.open(q.get('project'));
        const testMold=(await store.read()).assets[q.get('asset')].render.mold;
        const image=await createImageBitmap(await store.getBlob(testMold.blobId));
        const canvas=document.createElement('canvas');canvas.width=960;canvas.height=Math.round(960*image.height/image.width);
        const ctx=canvas.getContext('2d');ctx.fillStyle='#f6f5f3';ctx.fillRect(0,0,960,canvas.height);ctx.drawImage(image,0,0,960,canvas.height);
        return {clay:testMold.clay,width:image.width,url:canvas.toDataURL()};
      });
      console.log(view,result.width,result.clay);
      assert.equal(result.clay.assembly,isPng?'studio':'frame');
      assert.equal(result.width,2048);
      const compared=await p.evaluate(async()=>{
        const q=new URLSearchParams(location.search),store=WuyingWorkspace.open(q.get('project'));
        const {draft,render}= (await store.read()).assets[q.get('asset')];
        const m=render.mold;
        const white=await createImageBitmap(await store.getBlob(m.blobId));
        const r=await WuyingClay.render(draft.parts,white.width,white.height,m.angles.azimuth,m.angles.elevation,draft.parts.map(()=>[110,120,140]),undefined,[],m.clay.assembly);
        const color=await createImageBitmap(r.blob);
        const canvas=new OffscreenCanvas(white.width,white.height),ctx=canvas.getContext('2d',{willReadFrequently:true});
        function alpha(img){ctx.clearRect(0,0,white.width,white.height);ctx.drawImage(img,0,0);return ctx.getImageData(0,0,white.width,white.height).data}

        const a=alpha(white),b=alpha(color);
        for(let i=3;i<a.length;i+=4)if(a[i]!==b[i]||!!a[i]!==!!r.finishMask[(i-3)/4])return false;
        return true;
      });
      assert.ok(compared,'white and finish projections must align');
      fs.writeFileSync(out+'/'+view+'.png',Buffer.from(result.url.split(',')[1],'base64'));
      await p.waitForTimeout(350);
      await p.screenshot({path:out+'/'+view+'-page.png'});
    }
  }finally{await p.screenshot({path:out+'/last.png'});await browser.close();server.close()}
})().catch(e=>{console.error(e);process.exitCode=1});