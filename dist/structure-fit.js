import {surfaceMesh} from './studio-surfaces.js';
import {draw} from './sculta-geometry.js';

// Register visible surfaces against a single, isolated product on a plain background.
const N=112;
function bounds(mask,w,h){
  let l=w,t=h,r=-1,b=-1;
  for(let i=0;i<mask.length;i++)if(mask[i]){
    const x=i%w,y=Math.floor(i/w);
    l=Math.min(l,x);r=Math.max(r,x);t=Math.min(t,y);b=Math.max(b,y);
  }
  return {x:(l+r)/2,y:(t+b)/2,w:r-l+1,h:b-t+1};
}
function observe(rgba,w,h){
  const rgb=new Uint8Array(w*h*3),mask=new Uint8Array(w*h),edge=new Uint8Array(w*h);
  for(let i=0;i<w*h;i++)for(let k=0;k<3;k++)
    rgb[i*3+k]=255-(255-rgba[i*4+k])*rgba[i*4+3]/255;
  const median=a=>a.sort((a,b)=>a-b)[a.length>>1];
  const bg=[0,1,2].map(k=>median(Array.from({length:64},(_,i)=>{
    const x=i%2?w-1:0,y=Math.floor(i/2*(h-1)/32);
    return rgb[3*(y*w+x)+k];
  })));
  for(let i=0;i<w*h;i++){
    for(let k=0;k<3;k++){
      const j=3*i+k;
      if(Math.abs(rgb[j]-bg[k])>24)mask[i]=1;
      if(i%w&&i>=w)edge[i]=Math.max(edge[i],Math.abs(rgb[j]-rgb[j-3]),Math.abs(rgb[j]-rgb[j-3*w]));
    }
  }
  return {rgb,mask,edge,box:bounds(mask,w,h),w,h};
}
export function scene(parts,preview=false){
  const lo=Math.min(...parts.map(p=>p.z-p.depth/2)),hi=Math.max(...parts.map(p=>p.z+p.depth/2));
  const objects=parts.map((p,id)=>surfaceMesh({...p,x:p.x-500,y:p.y-400,z:p.z-(lo+hi)/2},id,preview));
  const b=[Infinity,Infinity,-Infinity,-Infinity];
  for(const {v} of objects)for(let i=0;i<v.length;i+=3){
    b[0]=Math.min(b[0],v[i]);b[1]=Math.min(b[1],v[i+1]);
    b[2]=Math.max(b[2],v[i]);b[3]=Math.max(b[3],v[i+1]);
  }
  let radius=0;
  for(const {v} of objects)for(let i=0;i<v.length;i+=3){
    v[i]-=(b[0]+b[2])/2;v[i+1]-=(b[1]+b[3])/2;
    radius=Math.max(radius,1000*Math.hypot(v[i],v[i+1],v[i+2]));
  }
  return {objects,radius,cx:500+500*(b[0]+b[2]),cy:400-500*(b[1]+b[3]),width:1000*(b[2]-b[0]),height:1000*(b[3]-b[1])};
}
function compare(input,mesh,azimuth,elevation){
  const {rgb,mask,edge,box,w,h}=input;
  const ids=draw(mesh.objects,{width:N,height:N,azimuth,elevation,radius:mesh.radius,partIds:new Int16Array(N*N)});
  const bb=bounds(Uint8Array.from(ids,id=>id>=0),N,N);
  const sx=box.w/bb.w,sy=box.h/bb.h;
  const stretch=Math.abs(Math.log(sx/sy));
  if(stretch>.44)return null;
  let union=0,intersection=0,sum=0,count=0,inside=0,hits=0;
  const samples=mesh.objects.map(()=>[]);
  const reach=Math.max(1,Math.round(Math.max(sx,sy)*1.35));
  for(let i=0;i<ids.length;i++){
    const id=ids[i],x=Math.round(box.x+(i%N-bb.x)*sx),y=Math.round(box.y+(Math.floor(i/N)-bb.y)*sy);
    const j=x+y*w,valid=x>=0&&x<w&&y>=0&&y<h;
    const fg=valid&&mask[j];
    if(fg||id>=0)union++;
    if(fg&&id>=0)intersection++;
    if(!valid||id<0)continue;
    const near=[ids[i-1],ids[i+1],ids[i-N],ids[i+N]];
    if(near.every(k=>k===id)){
      if(fg)samples[id].push(j*3);
      continue;
    }
    let strength=0;
    for(let d=-reach;d<=reach;d++){
      if(x+d>=0&&x+d<w)strength=Math.max(strength,edge[j+d]);
      if(y+d>=0&&y+d<h)strength=Math.max(strength,edge[j+d*w]);
    }
    const value=Math.min(1,strength/38);
    sum+=value;count++;
    if(near.every(k=>k>=0)){inside++;hits+=value}
  }
  const iou=intersection/union,alignment=sum/Math.max(count,1),internal=hits/Math.max(inside,1);
  const score=.54*iou+.21*alignment+.25*internal-.28*stretch;
  const colors=samples.map(indices=>{
    if(indices.length<3)return null;
    indices.sort((a,b)=>rgb[a]+rgb[a+1]+rgb[a+2]-rgb[b]-rgb[b+1]-rgb[b+2]);
    const j=indices[Math.floor(indices.length*.55)];
    return '#'+Array.from(rgb.subarray(j,j+3),v=>v.toString(16).padStart(2,'0')).join('');
  });
  return {score,iou,alignment,internal,azimuth,elevation,colors,sx,sy,projection:bb};
}
export function fitStructure(rgba,w,h,library){
  const input=observe(rgba,w,h),{box}=input;
  if(Math.min(box.w,box.h)<64||box.w>=w*.99||box.h>=h*.99)return null;
  const candidates=[];
  for(const [key,product] of Object.entries(library)){
    const mesh=scene(product.parts,true);
    let best=null;
    function probe(az,el){
      const match=compare(input,mesh,az,el);
      if(match&&(!best||match.score>best.score))best=match;
    }
    for(const az of [-44,-30,-15,0,15,30,44])for(const el of [0,16,28])probe(az,el);
    if(!best)continue;
    const {azimuth:az,elevation:el}=best;
    for(const da of [-6,0,6])for(const de of [-6,0,6])probe(az+da,el+de);
    candidates.push({...best,key,product,mesh});
  }
  candidates.sort((a,b)=>b.score-a.score);
  const top=candidates[0];
  if(!top)return null;
  const {mesh,product,sx,sy,...match}=top;
  const margin=top.score-(candidates[1]?.score||0);
  const accepted=top.score>=.70&&top.iou>=.64&&top.internal>=.46&&margin>=.035;
  // Orthographic editable assembly. Keep circular sections circular and all thin controls editable.
  const scale=Math.min(.94*w/mesh.width,.94*h/mesh.height,Math.sqrt(sx*sy)*N*.4/mesh.radius);
  const center=(v,size,span)=>Math.max(.49*span*scale,Math.min(size-.49*span*scale,v));
  const cx=center(box.x,w,mesh.width*1.04),cy=center(box.y,h,mesh.height*1.04);
  const parts=product.parts.map((p,i)=>({
    name:p.name,shape:p.shape,surface:p.surface,wall:p.wall,angle:p.angle,
    x:cx+(p.x-mesh.cx)*scale,y:cy+(p.y-mesh.cy)*scale,z:p.z*scale,
    width:Math.max(3,p.width*scale),height:Math.max(3,p.height*scale),depth:Math.max(4,p.depth*scale),
    sampledColor:match.colors[i],confirmed:false
  }));
  return {...match,margin,accepted,name:product.name,parts,box};
}
// Joint bilateral label refinement. IDs stay local to the projected surface and
// votes across a strong image edge have little weight. Do not invent hidden masks.
export function segmentVisible(rgba,w,h,fit,library){
  const size=512,len=size*size,{box,projection:b}=fit;
  const {objects,radius}=scene(library[fit.key].parts,true);
  const ids=draw(objects,{width:size,height:size,radius,azimuth:fit.azimuth,
    elevation:fit.elevation,partIds:new Int16Array(len)});
  const pixels=new Uint8ClampedArray(len*4),labels=new Int16Array(len).fill(-1);
  const unit=Math.max(box.w,box.h)/(size*.86);
  for(let i=0;i<len;i++){
    const dx=(i%size-size/2)*unit,dy=(Math.floor(i/size)-size/2)*unit;
    const x=Math.round(box.x+dx),y=Math.round(box.y+dy);
    const u=Math.round((b.x+dx*b.w/box.w)*size/N),v=Math.round((b.y+dy*b.h/box.h)*size/N);
    if(u>=0&&u<size&&v>=0&&v<size)labels[i]=ids[u+v*size];
    const j=(y*w+x)*4;
    const a=x>=0&&x<w&&y>=0&&y<h?rgba[j+3]/255:0;
    for(let k=0;k<3;k++)pixels[4*i+k]=a?rgba[j+k]*a+250*(1-a):250;
    pixels[4*i+3]=255;
  }
  const votes=new Float32Array(fit.parts.length+1),owners=labels.slice();
  const samples=fit.parts.map(()=>[]);
  for(let y=6;y<size-6;y++)for(let x=6;x<size-6;x++){
    const i=y*size+x,j=i*4;
    votes.fill(0);
    let best=0;
    for(let dy=-6;dy<=6;dy+=2)for(let dx=-6;dx<=6;dx+=2){
      const q=i+dy*size+dx,k=q*4,id=labels[q]+1;
      const diff=(pixels[j]-pixels[k])**2+(pixels[j+1]-pixels[k+1])**2+(pixels[j+2]-pixels[k+2])**2;
      votes[id]+=1/(1+(dx*dx+dy*dy)/16+diff/420);
      if(votes[id]>votes[best])best=id;
    }
    owners[i]=best-1;
    if(best&&votes[best]>7)samples[best-1].push(j);
  }
  for(let id=0;id<samples.length;id++){
    const group=samples[id];
    if(group.length<20)continue;
    let l=size,t=size,r=0,bottom=0;
    for(const j of group){
      const x=j/4%size,y=Math.floor(j/4/size);
      l=Math.min(l,x);t=Math.min(t,y);r=Math.max(r,x);bottom=Math.max(bottom,y);
    }
    fit.parts[id].photoBox={x:box.x+((l+r-size)/2)*unit,y:box.y+((t+bottom-size)/2)*unit,
      width:(r-l+1)*unit,height:(bottom-t+1)*unit};
    const light=j=>pixels[j]+pixels[j+1]+pixels[j+2];
    group.sort((a,b)=>light(a)-light(b));
    const j=group[Math.floor(group.length*.55)];
    fit.parts[id].sampledColor=fit.colors[id]='#'+Array.from(pixels.subarray(j,j+3),v=>v.toString(16).padStart(2,'0')).join('');
  }
  for(let i=0;i<len;i++){
    const id=owners[i];
    if(id<0)continue;
    const edge=owners[i-1]!==id||owners[i-size]!==id;
    for(let k=0;k<3;k++){
      const color=145+100*Math.cos(id*2.4+k*2.094);
      pixels[i*4+k]=edge?255:.55*pixels[i*4+k]+.45*color;
    }
  }
  return pixels;
}
