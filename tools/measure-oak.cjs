// Local studio test with a light oak table on a neutral grey background.
// Estimate tilt from orthogonal edges under weak perspective. No mesh input.
const {decodePng}=require('./png-lib.cjs'),fs=require('node:fs');
function measure(file){
  const {width:w,height:h,data,channels:c}=decodePng(fs.readFileSync(file));
  const wood=(x,y)=>{const i=(y*w+x)*c;return data[i]-data[i+2]>18};
  const span=y=>{
    let l=0,r=w-1;
    while(l<w&&!wood(l,y))l++;
    while(r>l&&!wood(r,y))r--;
    return l===w?0:r-l+1;
  };
  const top=[];
  for(let x=0;x<w;x++)for(let y=0;y<h*.4;y++)if(wood(x,y)&&wood(x,y+1)&&wood(x,y+2)){
    top.push({x,y});break;
  }
  if(top.length<w*.2)throw Error('No reliable tabletop mask '+file);
  const apex=top.reduce((a,b)=>a.y<=b.y?a:b);
  const slope=pts=>{
    const p=pts.slice(Math.floor(pts.length*.13),Math.ceil(pts.length*.87));
    const avg=k=>p.reduce((s,q)=>s+q[k],0)/p.length,x=avg('x'),y=avg('y');
    return p.reduce((s,q)=>s+(q.x-x)*(q.y-y),0)/p.reduce((s,q)=>s+(q.x-x)**2,0);
  };
  const first=top[0],last=top.at(-1);
  if(top.map(p=>p.y).sort((a,b)=>a-b)[Math.floor(.9*top.length)]-apex.y<h*.025){
    const shelf=Math.max(...Array.from({length:Math.floor(.16*h)},(_,i)=>span(Math.round(h*.56)+i)));
    return {width:last.x-first.x+1,shelf,ratio:(last.x-first.x+1)/shelf};
  }
  const left=slope(top.filter(p=>p.x<apex.x)),right=slope(top.filter(p=>p.x>apex.x));
  if(!(left<0&&right>0))throw Error('Invalid edge directions '+file);
  const yaw=Math.atan(Math.sqrt(-right/left))*180/Math.PI;
  return {leftPixels:apex.x-first.x,rightPixels:last.x-apex.x,
    yawIfFrontOnLeft:Math.round(yaw),yawIfFrontOnRight:Math.round(yaw-90),
    elevation:Math.round(Math.asin(Math.sqrt(-left*right))*180/Math.PI)};
}
for(const file of process.argv.slice(2))console.log(file,measure(file));