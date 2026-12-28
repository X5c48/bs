// Isolate snapshot cost. These timings do not include network, GPU or image encoding.
const {liveSnapshot}=require('../dist/workspace-render.js');
const {layersSig}=require('../dist/flow-stages.js');
const {performance}=require('node:perf_hooks');
const asset={width:1024,height:768,layers:[{id:'ink',kind:'ink',strokes:[]}],flow:{stage:'sketch'}};
const stroke=i=>({size:3,color:'#111',points:Array.from({length:100},(_,j)=>({x:i/100,y:j/100}))});
const measure=fn=>{
  const samples=[];
  for(let i=0;i<28;i++){
    const before=performance.now();
    fn(asset);
    if(i>=3)samples.push(performance.now()-before);
  }
  return samples.sort((a,b)=>a-b)[12];
};
for(const scenario of ['ink','history','long drawing']){
  asset.layers[0].strokes=Array.from({length:scenario==='long drawing'?75:5},(_,i)=>stroke(i));
  if(scenario==='history'){
    asset.render={history:Array.from({length:15},()=>({parts:Array.from({length:16},(_,i)=>stroke(i))}))};
  }
  const before=measure(a=>structuredClone(a)),after=measure(a=>liveSnapshot(a)),signature=measure(a=>layersSig(a.layers));
  console.log(scenario,{beforeMs:+before.toFixed(3),afterMs:+after.toFixed(3),speedup:+(before/after).toFixed(1),signatureMs:+signature.toFixed(3)});
}