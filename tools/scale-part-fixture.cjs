'use strict';

// 图像用双线性插值，离散标签仅取最近邻。两者共用像素中心映射。
module.exports = function scalePartFixture(scene,factor){
  const {w,h,rgba,gt=[]}=scene;
  const targetW=Math.round(w*factor),targetH=Math.round(h*factor);
  const scaled=new Uint8ClampedArray(targetW*targetH*4);
  const labels=gt.map(part=>({...part,mask:new Uint8Array(targetW*targetH)}));
  for(let y=0;y<targetH;y++){
    const sy=Math.max(0,Math.min(h-1,(y+.5)*h/targetH-.5));
    const y0=Math.floor(sy),y1=Math.min(h-1,y0+1),fy=sy-y0;
    for(let x=0;x<targetW;x++){
      const sx=Math.max(0,Math.min(w-1,(x+.5)*w/targetW-.5));
      const x0=Math.floor(sx),x1=Math.min(w-1,x0+1),fx=sx-x0;
      const nearest=Math.round(sy)*w+Math.round(sx);
      for(let i=0;i<gt.length;i++) labels[i].mask[y*targetW+x]=gt[i].mask[nearest];
      for(let channel=0;channel<4;channel++){
        const at=(px,py)=>rgba[(py*w+px)*4+channel];
        scaled[(y*targetW+x)*4+channel]
          =(1-fy)*((1-fx)*at(x0,y0)+fx*at(x1,y0))+fy*((1-fx)*at(x0,y1)+fx*at(x1,y1));
      }
    }
  }
  return {...scene,w:targetW,h:targetH,rgba:scaled,gt:labels};
};
