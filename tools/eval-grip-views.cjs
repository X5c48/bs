// Compare ivory/graphite grip exports from tools/e2e-product.cjs. Pass one or more project directories.
// WY_VIEW may select a subset. This checks visible evidence only, not physical dimensions.
const assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs');
const model=require('../dist/shape-model.js'),{grip}=require('../dist/clay-assembly.js');
function pngReader(){
  try{return require('pngjs').PNG}catch{
    const playwright=path.dirname(require.resolve(process.env.PLAYWRIGHT_PATH||'playwright'));
    const core=path.dirname(require.resolve('playwright-core',{paths:[playwright]}));
    return require(path.join(core,'lib/utilsBundle.js')).PNG;
  }
}
const PNG=pngReader();
const views={clayHero:[328,18],clayOpposite:[32,18],clayFront:[0,0],clayTop:[0,85],clayLeft:[270,0],clayRight:[90,0]};
const read=file=>PNG.sync.read(fs.readFileSync(file));
function measure(input,output,ids,keys,front){
  const {width:w,height:h,data:a}=input,b=output.data;
  assert.deepEqual([output.width,output.height],[w,h]);
  const counts=keys.map(()=>[0,0]);
  let day=0,clear=0,extraDark=0;
  const errors=[];
  for(let y=1;y<h-1;y++){
    const row=ids.subarray(y*w,(y+1)*w);
    const start=row.findIndex(id=>id>=0),end=row.findLastIndex(id=>id>=0);
    if(start<0)continue;
    for(let x=start+1;x<end;x++){
      const i=y*w+x,j=4*i,id=ids[i];
      if(ids[i-1]!==id||ids[i+1]!==id||ids[i-w]!==id||ids[i+w]!==id)continue;
      // A new dark control on an originally plain, light wall is also a failure.
      if(id>=0&&a[j+1]>160&&b[j+1]<115)extraDark++;
      const k=keys.indexOf(id);
      if(k>=0&&a[j+1]<115){
        counts[k][0]++;
        if(b[j+1]<125)counts[k][1]++;
      }
      if(front&&id<0&&y>h*.50&&y<h*.80){
        day++;
        if(Math.abs(a[j+1]-b[j+1])<16&&Math.abs(b[j]-b[j+2])<12)clear++;
      }
    }
    if(front&&y>=h*.4&&y<h*.75){
      // Find the nearest strong luminance transition to the projected rear boundary.
      let best=0,offset=Infinity;
      for(let d=-14;d<=14;d++){
        const j=(y*w+start+d)*4+1;
        const contrast=Math.abs(b[j-8]+b[j-4]-b[j]-b[j+4]);
        if(contrast>best){best=contrast;offset=Math.abs(d)}
      }
      errors.push(offset);
    }
  }
  const visible=counts.filter(([n])=>n>=20);
  return {visible:visible.length,extraDark,keyMin:visible.length?Math.min(...visible.map(([n,k])=>k/n)):null,
    bore:front?clear/Math.max(1,day):null,rearP95:front?errors.sort((x,y)=>x-y)[Math.floor(.95*errors.length)]:null};
}
(async()=>{
 const {projectGrip}=await import('../dist/grip-product.js');
 const dirs=process.argv.slice(2);
 assert.ok(dirs.length,'至少提供一个实测目录');
 for(const view of process.env.WY_VIEW?.split(',')||Object.keys(views)){
   const [azimuth,elevation]=views[view],front=elevation<30&&(azimuth<=32||azimuth===328);
   let baseline;
   for(const dir of dirs){
     const file=name=>path.join(dir,view,name+'.png');
     const input=read(file('actual-input')),output=read(file('export'));
     baseline??=input.data;
     assert.ok(baseline.equals(input.data),view+' 使用的产品输入不同');
     const parts=model.normalizeParts(JSON.parse(fs.readFileSync(path.join(dir,'resplit.json'),'utf8')));
     const pieces=grip(parts);
     const keys=pieces.flatMap((p,i)=>/^按键 /.test(parts[p.source].name)?[i]:[]);
     assert.equal(keys.length,4);
     const {ids}=projectGrip(pieces,parts,[],{azimuth,elevation},input.width,input.height);
     const stats=measure(input,output,ids,keys,front);
     console.log(path.basename(dir),view,JSON.stringify(stats,(_,v)=>typeof v==='number'?+v.toFixed(4):v));
     const missing=(front||view==='clayTop')&&stats.visible!==4;
     const shifted=stats.keyMin!==null&&stats.keyMin<.9;
     const distorted=front&&(stats.bore<.9||stats.rearP95>5);
     if(missing||shifted||distorted||stats.extraDark>input.width*input.height*.0002)process.exitCode=1;
   }
 }
})().catch(e=>{console.error(e);process.exitCode=1});
