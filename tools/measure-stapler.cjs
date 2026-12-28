const fs=require('node:fs'),{decodePng}=require('./png-lib.cjs');
// Diagnostic only for the ivory stapler on a neutral backdrop. Measure visible
// extents and the slope of its lower edge, never infer a 3D angle from one line.
for(const file of process.argv.slice(2)){
  const {data,width:w,height:h,channels:c}=decodePng(fs.readFileSync(file));
  const top=[],bottom=[],edge=[];
  for(let x=0;x<w;x++){
    let ivory=0,base=0,y0=0;
    for(let y=0;y<h;y++){
      const i=(y*w+x)*c,r=data[i],g=data[i+1],b=data[i+2];
      if(r-b>11&&r>145&&g-b>4)ivory++;
      if(y>h*.36&&r<110&&Math.abs(r-b)<15){base++;y0=y}
    }
    if(ivory>=5)top.push(x);
    if(base>=3)bottom.push(x);
    if(y0&&x>w*.38&&x<w*.63)edge.push([x,y0]);
  }
  const span=a=>a.at(-1)-a[0]+1;
  const mean=k=>edge.reduce((s,p)=>s+p[k],0)/edge.length;
  const mx=mean(0),my=mean(1);
  const slope=edge.reduce((s,[x,y])=>s+(x-mx)*(y-my),0)/edge.reduce((s,[x])=>s+(x-mx)**2,0);
  console.log(file,{shell:span(top),base:span(bottom),ratio:+(span(top)/span(bottom)).toFixed(3),edgeDegrees:+(Math.atan(slope)*180/Math.PI).toFixed(1)});
}