// Use one local worker per editor. Reuse mesh data for camera-only changes.
(function(g){
  let worker,queue=Promise.resolve(),expiry;
  function stop(){worker?.terminate();worker=null;cachedGlbKey=''}
  function project(parts,width,height,azimuth,elevation,colors,finishMask,materials,assembly,pick=false,product,exportParts=false){
    const model=g.WuyingShapeModel;
    if(!parts?.length||parts.length>48||width*height>4200000)throw Error('size limit');
    const list=model.normalizeParts(parts),boxes=list.map(p=>model.outlineBounds(p));
    const fitted=assembly==='frame'?g.WuyingAssembly?.frame(list):
      assembly==='grip'?g.WuyingAssembly?.grip(list):null;
    if(assembly==='frame'&&!fitted)throw Error('支架结构已变化，请重新生成白模。');
    if(assembly==='grip'&&!fitted)throw Error('指环结构已变化，请重新检查白模。');
    const span=model.depthSpan(list),cz=(span.min+span.max)/2;
    const center=(key,size)=>(Math.min(...boxes.map(b=>b[key]))+Math.max(...boxes.map(b=>b[key]+b[size])))/2;
    const cx=center('x','width'),cy=center('y','height');
    let radius=1;
    const profiles=(fitted||list).map(p=>{
      const z=p.z-cz;
      const poly=model.polygon(p).map(q=>{
        const x=q.x-cx,y=q.y-cy;
        radius=Math.max(radius,Math.hypot(x,y,Math.abs(z)+p.depth/2));
        return [x,y];
      });
      return {poly,partId:p.id,source:p.source,z,x:p.x-cx,y:p.y-cy,width:p.width,height:p.height,shape:p.shape,depth:p.depth,locked:p.locked,autoFit:p.confirmed===false,parentId:p.parentId,layer:p.depthLayer,
        angle:p.angle||0,surface:p.surface||(assembly==='studio'?g.WuyingAssembly?.surface(p):undefined),wall:p.wall,gripProfile:p.gripProfile};
    });
    clearTimeout(expiry);
    worker??=new Worker('sculta-worker.js',{type:'module'});
    let timeout;
    return new Promise((resolve,reject)=>{
      timeout=setTimeout(()=>reject(Error('timeout')),25000);
      worker.onerror=()=>reject(Error('worker'));
      worker.onmessage=({data})=>(data.blob?.size||pick&&data.bitmap)?resolve(data):reject(Error(data.error||'no output'));
      worker.postMessage({exportParts,parts:profiles,width,height,pick,product:pick?undefined:product,display:pick?product:undefined,center:{x:cx,y:cy},fitView:!!assembly||pick,azimuth,elevation,radius:assembly?radius*.86:radius,
        colors:fitted&&colors?profiles.map(p=>colors[p.source]):colors,
        materials:fitted&&materials?profiles.map(p=>materials[p.source]):materials});
    }).finally(()=>{
      clearTimeout(timeout);
      expiry=setTimeout(stop,90000);
    });
  }
  const reconstructors=new Map();
  let cachedGlbKey='';
  function projectGlb(glbBuffer,glbKey,width,height,azimuth,elevation,product,selection){
    clearTimeout(expiry);
    worker??=new Worker('sculta-worker.js',{type:'module'});
    let timeout;
    const sendBuf=cachedGlbKey===glbKey?null:(glbBuffer instanceof ArrayBuffer?glbBuffer.slice(0):glbBuffer);
    return new Promise((resolve,reject)=>{
      timeout=setTimeout(()=>reject(Error('timeout')),25000);
      worker.onerror=()=>reject(Error('worker'));
      worker.onmessage=({data})=>{
        if(data.blob?.size){cachedGlbKey=glbKey;resolve(data);}
        else reject(Error(data.error||'no output'));
      };
      const transfer=sendBuf?[sendBuf]:[];
      worker.postMessage({glb:sendBuf,glbKey,product,selection,width,height,azimuth,elevation},transfer);
    }).finally(()=>{
      clearTimeout(timeout);
      expiry=setTimeout(()=>{cachedGlbKey='';stop();},90000);
    });
  }
  g.WuyingClay={
    // 预留真实单图 3D 重建模型（如 TripoSR / Hunyuan3D / Trellis）扩展接口，
    // 接入后可在斜视渲染图/实拍照片上替代单图 2D 轮廓挤出。
    registerReconstructor(name,fn){
      if(typeof name==='string'&&typeof fn==='function') reconstructors.set(name,fn);
    },
    reconstructors:()=>Array.from(reconstructors.keys()),
    async reconstruct(name,options){
      const fn=reconstructors.get(name)||(name==='hunyuan3d'?g.WuyingComfy?.reconstructHunyuan3D:null)||reconstructors.values().next().value;
      if(!fn)throw Error('未注册单图 3D 重建模型。');
      if(name!=='hunyuan3d'||!options.drawingParts?.length)return fn(options);
      // Give the image encoder a shaded assembly, not black ink on paper.
      // Keep inference separate from the editable part document.
      options.onStatus?.('正在按草图分件生成带有厚度的重建参考…');
      const guide=await g.WuyingClay.render(options.drawingParts,768,768,-12,9,undefined,undefined,undefined,'studio',false,undefined,true);
      if(!guide.blob||guide.info?.engine!=='sculta')throw Error('无法生成带厚度的分件参考');
      const image=await createImageBitmap(guide.blob);
      const canvas=document.createElement('canvas');
      canvas.width=canvas.height=768;
      const ctx=canvas.getContext('2d');
      ctx.fillStyle='#fff';ctx.fillRect(0,0,768,768);
      try{ctx.drawImage(image,0,0)}finally{image.close()}
      const sourceImage=await new Promise(resolve=>canvas.toBlob(resolve));
      const rec=await fn({...options,sourceImage,removeBg:false});
      const {parseGlb}=await import('./product-glb.js');
      const {objects}=parseGlb(rec.glb);
      const {packAssembly}=await import('./assembly-mesh.js');
      const ids=options.drawingParts.map(p=>p.id);
      const glb=packAssembly(guide.objects,ids,objects,options.allowDepth!==false&&options.drawingParts.every(p=>!p.locked&&p.confirmed===false));
      return {...rec,glb};
    },
    renderGlb(glbBuffer,glbKey,width,height,azimuth,elevation,product,selection){
      const task=queue.then(()=>projectGlb(glbBuffer,glbKey,width,height,azimuth,elevation,product,selection)).catch(error=>{
        cachedGlbKey='';stop();throw error;
      });
      queue=task.then(()=>{},()=>{});
      return task;
    },
    product(parts,size,camera,assembly,product){
      const task=queue.then(()=>project(parts,size.width,size.height,camera.azimuth,camera.elevation,
        undefined,undefined,undefined,assembly,false,product)).catch(error=>{stop();throw error});
      queue=task.then(()=>{},()=>{});
      return task;
    },
    render(...args){
      const task=queue.then(()=>project(...args)).catch(async error=>{
        stop();
        console.warn('Sculta fallback:',error.message);
        if(args[9]||args[11]||['frame','grip'].includes(args[8])||args[0]?.some(p=>p.surface))throw Error('曲面白模未生成，请检查部件参数或减少部件数量。'+error.message);
        return {blob:await g.WuyingBlockRender.renderBlockClayBlob(...args),info:{engine:'projection'}};
      });
      queue=task.then(()=>{},()=>{});
      return task;
    }
  };
  if(g.WuyingComfy?.reconstructHunyuan3D){
    g.WuyingClay.registerReconstructor('hunyuan3d',opts=>g.WuyingComfy.reconstructHunyuan3D(opts));
  }
})(globalThis);
