import {loadSculta} from './vendor/sculta/edge.js';
import {build,meshes,draw,seatParts,fitFrontDetails} from './sculta-geometry.js';
import {surfaceMesh} from './studio-surfaces.js';
let engine,cache,glbCache;

import {parseGlb} from './product-glb.js';

self.onmessage=async({data:request})=>{
  try{
    if(request.glb||request.glbKey){
      const {width,height}=request;
      if(!glbCache||glbCache.key!==request.glbKey){
        if(!request.glb)throw Error('glb cache miss');
        const parsed=parseGlb(request.glb);
        glbCache={key:request.glbKey,objects:parsed.objects,info:{engine:'hunyuan3d',version:'2.0',triangles:Math.round(parsed.triangles),rounded:1,joins:0}};
      }
      if(request.product){
        const {renderProduct}=await import('./product-surface.js');
        self.postMessage({blob:await renderProduct(glbCache.objects,request),info:glbCache.info});
        return;
      }
      const aa=width*height<=1100000?2:1;
      const segmented=glbCache.objects.every(o=>o.part);
      const ids=segmented?glbCache.objects.map(o=>o.part):null;
      const pickIds=ids&&request.selection?new Int16Array(width*height*aa*aa):null;
      const colors=pickIds&&request.selection.length?ids.map(id=>request.selection.includes(id)?[159,149,250]:null):undefined;
      const pixels=draw(glbCache.objects,{pickIds,colors,width:width*aa,height:height*aa,azimuth:request.azimuth,elevation:request.elevation,radius:1,fitView:true});
      const canvas=new OffscreenCanvas(width*aa,height*aa);
      canvas.getContext('2d').putImageData(new ImageData(pixels,width*aa,height*aa),0,0);
      const out=new OffscreenCanvas(width,height);
      out.getContext('2d').drawImage(canvas,0,0,width,height);
      const hits=pickIds?new Int16Array(width*height):null;
      if(hits)for(let y=0;y<height;y++)for(let x=0;x<width;x++){
        hits[y*width+x]=pickIds[(y*aa)*width*aa+x*aa];
      }
      self.postMessage({blob:await out.convertToBlob(),info:glbCache.info,hits,ids},hits?[hits.buffer]:[]);
      return;
    }
    const {parts,width,height}=request;
    const key=JSON.stringify(parts);
    if(cache?.key!==key){
      // Parametric pieces and traced outlines must share one placement pass.
      const seated=seatParts(parts);
      const custom=seated.filter(p=>p.surface);
      if(!engine&&custom.length!==parts.length){
        const res=await fetch('./vendor/sculta/sculta.wasm');
        if(!res.ok) throw new Error('Sculta 白模引擎文件缺失（HTTP '+res.status+'），已改用基础白模。');
        engine=await loadSculta(await WebAssembly.compile(await res.arrayBuffer()));
      }
      const base=custom.length===parts.length?null:build(engine,seated,true);
      const objects=base?meshes(base.bytes,parts.length).filter(m=>!seated[m.id].surface):[];
      seated.forEach((p,id)=>{if(p.surface)objects.push(surfaceMesh(p,id))});
      fitFrontDetails(objects,seated);
      cache={key,objects,seated,info:{engine:'sculta',version:'0.4.7',parametric:custom.length,
        rounded:Math.min(parts.length,(base?.rounded||0)+custom.length),joins:base?.joins.length||0}};
    }
    request.seated=cache.seated;
    if(request.product){
      const {renderProduct}=await import('./product-surface.js');
      self.postMessage({blob:await renderProduct(cache.objects,request),info:cache.info});
      return;
    }
    const aa=width*height<=1100000?2:1;
    const finishMask=request.colors&&!request.pick?new Uint8Array(width*height*aa*aa):null;
    const pickIds=request.pick?new Int16Array(width*height*aa*aa):null;
    const display=request.display;
    let objects=cache.objects;
    if(display?.solo)objects=objects.filter(m=>display.items[parts[m.id].source??m.id].selected);
    if(display?.separate){
      // Explode complete, already fitted pieces; do not refit detached outlines.
      objects=objects.map(m=>{
        const p=parts[m.id],v=m.v.slice();
        const offset=[p.x*.55,-p.y*.55,-p.z*.75+(p.layer||0)*p.depth*.5];
        for(let i=0;i<v.length;i++)v[i]+=offset[i%3]/1000;
        return {...m,v};
      });
    }
    let pixels;
    if(display?.image&&!display.separate){
      const {previewDrawing}=await import('./product-surface.js');
      pixels=await previewDrawing(objects,{...request,width:width*aa,height:height*aa},pickIds);
    }else pixels=draw(objects,{...request,pickIds,width:width*aa,height:height*aa,finishMask});
    // Only lock pixels whose entire sample footprint belongs to colored surfaces.
    if(finishMask && aa===2){
      const stride=width*2;
      for(let y=0;y<height;y++)for(let x=0;x<width;x++){
        const i=2*(y*stride+x);
        finishMask[y*width+x]=finishMask[i]&finishMask[i+1]&finishMask[i+stride]&finishMask[i+stride+1];
      }
    }
    const mask=finishMask?.subarray(0,width*height);
    const canvas=new OffscreenCanvas(width*aa,height*aa);
    canvas.getContext('2d').putImageData(new ImageData(pixels,width*aa,height*aa),0,0);
    const out=new OffscreenCanvas(width,height);
    out.getContext('2d').drawImage(canvas,0,0,width,height);
    const hits=pickIds?new Int16Array(width*height):null;
    if(hits)for(let y=0;y<height;y++)for(let x=0;x<width;x++){
      const start=y*width*aa*aa+x*aa;
      let i=pickIds[start];
      if(aa===2){
        const b=pickIds[start+1],c=pickIds[start+2*width],d=pickIds[start+2*width+1];
        // A single sample from the background or a neighbouring edge must not steal a click.
        if(b===c||b===d)i=b;
        else if(c===d&&i!==b)i=c;
      }
      hits[y*width+x]=parts[i]?.source??i;
    }
    if(hits&&out.transferToImageBitmap){
      const bitmap=out.transferToImageBitmap();
      self.postMessage({bitmap,hits,info:cache.info},[bitmap,hits.buffer]);
      return;
    }
    self.postMessage({blob:await out.convertToBlob(),info:cache.info,objects:request.exportParts?cache.objects:undefined,finishMask:mask,hits},[mask?.buffer,hits?.buffer].filter(Boolean));
  }catch(e){self.postMessage({error:String(e.message).slice(0,120)})}
};
