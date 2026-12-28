import './product-structures.js';
import {fitStructure,scene,segmentVisible} from './structure-fit.js';
import {draw} from './sculta-geometry.js';

self.onmessage=({data:{data,width,height}})=>{
  const fit=fitStructure(data,width,height,self.WuyingStructures);
  if(!fit?.accepted){ self.postMessage(null);return }
  const mesh=scene(fit.parts);
  const pixels=draw(mesh.objects,{...fit,width:720,height:560,radius:mesh.radius*.92,colors:null});
  const overlay=segmentVisible(data,width,height,fit,self.WuyingStructures);
  self.postMessage({fit,pixels,overlay},[pixels.buffer,overlay.buffer]);
};
