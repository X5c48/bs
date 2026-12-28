import {draw} from './sculta-geometry.js';
import {studioReference} from './grip-product.js';

// A product pass consumes the edited drawing and the scene's triangles.
// No preview image is sampled. Unseen surfaces inherit their part's finish.
function finish(item){
  const hex=item.color;
  const color=/^#[0-9a-f]{6}$/i.test(hex)?hex.slice(1).match(/../g).map(v=>parseInt(v,16)):[203,205,208];
  return {color,metal:/金属|钢|铝|metal|steel/i.test(item.material),tinted:item.tinted};
}
export function projectProduct(objects,request,width,height){
  const {product,parts,azimuth,elevation}=request;
  const ids=new Int16Array(width*height),normals=new Float32Array(ids.length*3);
  const sourceXY=product.image?new Float32Array(ids.length*2):null;
  draw(objects,{width,height,azimuth,elevation,radius:request.radius||1,fitView:request.fitView??true,
    partIds:ids,surfaceNormals:normals,sourceXY});
  if(!ids.some(id=>id>=0))throw Error('机位中没有可见表面，请检查造型。');
  const palette=[];
  const bindings=new Map(product.items.map((item,i)=>[item.part,i]));
  for(const {id,part} of objects){
    const source=parts?(parts[id].source??id):part?bindings.get(part):product.primary;
    if(!parts&&part&&source===undefined)throw Error('白模中的部件与当前造型不一致，请重新生成白模。');
    palette[id]=finish(product.items[source]||{});
  }
  return {ids,normals,objects:palette,sourceXY,width,height};
}

let cached;
async function applyDrawing(projection,pixels,request,meshes){
  const {ids,normals,objects,sourceXY}=projection;
  const {image,bounds}=request.product;
  const key=request.display?.ref;
  let decoded=key&&cached?.key===key?cached.data:null;
  if(!decoded){
    const bitmap=await createImageBitmap(image);
    try{
      const ctx=new OffscreenCanvas(bitmap.width,bitmap.height).getContext('2d');
      ctx.drawImage(bitmap,0,0);
      decoded=ctx.getImageData(0,0,bitmap.width,bitmap.height);
      if(key)cached={key,data:decoded};
    }finally{bitmap.close()}
  }
  const {width:w,height:h,data:src}=decoded;
  let sx=1,sy=1,tx=request.center?.x,ty=request.center?.y;
  if(!request.center){
    // Reconstructed meshes use metres, while the original drawing uses pixels.
    let l=Infinity,t=Infinity,r=-Infinity,b=-Infinity;
    for(const {v} of meshes)for(let k=0;k<v.length;k+=3){
      const x=v[k]*1000,y=-v[k+1]*1000;
      l=Math.min(l,x);r=Math.max(r,x);t=Math.min(t,y);b=Math.max(b,y);
    }
    sx=bounds.width/Math.max(1e-6,r-l);sy=bounds.height/Math.max(1e-6,b-t);
    tx=bounds.x-l*sx;ty=bounds.y-t*sy;
  }
  const az=-request.azimuth*Math.PI/180,el=request.elevation*Math.PI/180;
  const ax=Math.sin(az),ay=Math.cos(az)*Math.sin(el),azn=-Math.cos(az)*Math.cos(el);
  for(let i=0;i<ids.length;i++){
    if(ids[i]<0)continue;
    const facing=normals[3*i]*ax+normals[3*i+1]*ay+normals[3*i+2]*azn;
    if(facing<.45)continue;
    let u=sourceXY[i*2]*sx+tx,v=sourceXY[i*2+1]*sy+ty;
    if(request.seated){
      const original=request.parts[ids[i]],seated=request.seated[ids[i]];
      u+=original.x-seated.x;
      v+=original.y-seated.y;
    }
    if(request.display){
      const part=request.parts[ids[i]],info=request.display.items[part.source??ids[i]];
      if(info.selected||info.tinted)continue;
      const dx=u-info.x,dy=v-info.y,co=Math.cos(info.angle),si=Math.sin(info.angle);
      u=info.baseX+(dx*co-dy*si)*info.scaleX;
      v=info.baseY+(dx*si+dy*co)*info.scaleY;
    }
    const x=Math.round(u),y=Math.round(v);
    if(x<0||x>=w||y<0||y>=h)continue;
    const j=4*(y*w+x),item=objects[ids[i]];
    const weight=Math.min(1,(facing-.45)/.5)*src[j+3]/255;
    const luminance=(src[j]+2*src[j+1]+src[j+2])/4;
    if(!weight||luminance>248)continue;
    // Retain details without painting an old finish over an explicit override.
    for(let k=0;k<3;k++){
      const tone=item.tinted?item.color[k]*(.8+.2*luminance/160):src[j+k];
      const target=tone*pixels[i*4+k]/Math.max(36,item.color[k]);
      pixels[i*4+k]+=weight*(target-pixels[i*4+k])*(item.tinted?.5:.85);
    }
  }
}

export async function previewDrawing(meshes,request,hits){
  const {display,width,height}=request;
  const product={...display,items:display.items.map(item=>item.selected?{color:'#9f95fa'}:item)};
  const view={...request,product};
  const projection=projectProduct(meshes,view,width,height);
  hits.set(projection.ids);
  const pixels=studioReference(projection);
  await applyDrawing(projection,pixels,view,meshes);
  for(let i=0;i<hits.length;i++)if(hits[i]<0)pixels[4*i+3]=0;
  return pixels;
}

export async function renderProduct(objects,request){
  const {width,height,product}=request;
  const aa=width*height<=1100000?2:1;
  const projection=projectProduct(objects,request,width*aa,height*aa);
  const pixels=studioReference(projection);
  if(product.image)await applyDrawing(projection,pixels,request,objects);
  const buffer=new OffscreenCanvas(width*aa,height*aa);
  buffer.getContext('2d').putImageData(new ImageData(pixels,width*aa),0,0);
  if(aa===1)return buffer.convertToBlob({type:'image/png'});
  const out=new OffscreenCanvas(width,height);
  out.getContext('2d').drawImage(buffer,0,0,width,height);
  return out.convertToBlob({type:'image/png'});
}
