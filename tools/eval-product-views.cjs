// Read-only comparison of e2e-product camera PNGs. This measures image edges,
// not accuracy of the reconstructed geometry against an unseen physical object.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {decodePng}=require('./png-lib.cjs');
function edges(file){
  const {width:w,height:h,channels:c,data}=decodePng(fs.readFileSync(file));
  assert.ok(c>=3);
  const luma=new Uint8Array(w*h),edge=new Uint8Array(w*h);
  for(let i=0;i<luma.length;i++)luma[i]=(data[c*i]+2*data[c*i+1]+data[c*i+2])/4;
  for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){
    const i=y*w+x;
    edge[i]=Math.max(Math.abs(luma[i+1]-luma[i-1]),Math.abs(luma[i+w]-luma[i-w]));
  }
  return {edge,w,h};
}
function match(a,b){
  const {w,h,edge}=a;
  assert.equal(w,b.w);assert.equal(h,b.h);
  let hits=0,count=0;
  for(let y=3;y<h-3;y++)for(let x=3;x<w-3;x++){
    const i=y*w+x;
    if(edge[i]<24)continue;
    count++;
    let found=false;
    for(let j=-2;j<=2&&!found;j++)for(let k=-2;k<=2;k++){
      if(b.edge[i+j*w+k]>=16){found=true;break}
    }
    if(found)hits++;
  }
  assert.ok(count>100,'Not enough contrast to compare');
  return +(hits/count).toFixed(4);
}
const dirs=process.argv.slice(2);
assert.ok(dirs.length,'Pass one or more e2e-product project directories');
for(const dir of dirs){
  const views=fs.readdirSync(dir).filter(name=>/^clay[A-Z]/.test(name));
  assert.ok(views.length>1);
  const cases=views.map(view=>({view,input:edges(path.join(dir,view,'actual-input.png')),out:edges(path.join(dir,view,'export.png'))}));
  for(const item of cases){
    const retained=match(item.input,item.out),supported=match(item.out,item.input);
    const closest=cases.map(c=>[c.view,match(item.out,c.input)]).sort((a,b)=>b[1]-a[1])[0];
    console.log(path.basename(dir),item.view,JSON.stringify({retained,supported,closest:closest[0]}));
    if(closest[0]!==item.view)process.exitCode=1;
  }
}
