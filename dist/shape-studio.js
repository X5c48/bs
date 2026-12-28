(async () => {
  'use strict';
  if (!await window.WuyingLocalWorkspace.requireProject()) return;
  const $=id=>document.getElementById(id);
  const model=window.WuyingShapeModel, flow=window.WuyingWorkflow;
  const stageBook=window.WuyingFlowStages, designModel=window.WuyingDesignModel;
  const vectorize=window.WuyingVectorize;
  const projects=window.WuyingProjects, project=projects.get(projects.idFromLocation());
  const id=new URLSearchParams(location.search).get('asset');
  const canvas=$('shapeCanvas'), svgNS='http://www.w3.org/2000/svg';
  const fields={name:$('partName'),x:$('partX'),y:$('partY'),width:$('partWidth'),height:$('partHeight'),depth:$('partDepth'),angle:$('partAngle')};
  const finishColor=document.createElement('input');
  function syncSurface(){
    const surface=$('partSurface').value;
    $('partWallLabel').hidden=!['ring','frame'].includes(surface);
    $('partWall').disabled=$('partWallLabel').hidden||$('partSurface').disabled;
    $('surfaceHelp').hidden=!surface;
  }
  $('partSurface').addEventListener('change',syncSurface);
  finishColor.placeholder='#0077be';
  finishColor.pattern='#[0-9a-fA-F]{6}';
  const finishMaterial=document.createElement('input');
  finishMaterial.maxLength=40;
  for(const [title,control] of [['颜色（可选）',finishColor],['材质（可选）',finishMaterial]]){
    const label=document.createElement('label');
    label.append(title,control);
    ($('partScaleWrap')||$('savePart')).before(label);
  }
  const query='?project='+encodeURIComponent(project?.id||'');
  const toBoard=assetId=>'workbench.html'+query+'&asset='+encodeURIComponent(assetId);
  const toDraft=assetId=>'shape-studio.html'+query+'&asset='+encodeURIComponent(assetId);
  const toImage=assetId=>'image-studio.html'+query+'&asset='+encodeURIComponent(assetId);
  const store=project?window.WuyingWorkspace.open(project.id):null;
  const urls=window.WuyingMediaCache.createUrlCache({maxEntries:60});
  const uid=()=>crypto.randomUUID();
  let doc, selected=undefined, selectedIds=new Set(), trace=false, marqueeMode=false, splitMode=false, samPickMode=false, gesture, busy=false, controller, comparison;
  let triView=false, orbit={az:0.5,el:0.42}, peekDrag=null, renderCanvasSeq=0, freshVersionIds=new Set();
  const undoStack=[], redoStack=[], MAX_UNDO=50;

  const asset=()=>doc?.assets?.[id];
  const parts=()=>asset()?.draft?.parts||[];
  const isLocked=part=>!!part&&(designModel?.isLocked?designModel.isLocked(asset(),part.id):!!part.locked);
  const isSuggested=part=>!!part&&part.confirmed===false&&!isLocked(part);
  const active=()=>parts().find(part=>part.id===selected);
  const isSelected=partId=>selectedIds.has(partId)||partId===selected;
  const selectedParts=()=>parts().filter(part=>isSelected(part.id));
  function setSelection(ids, primary=null){
    const valid=new Set(parts().map(p=>p.id));
    selectedIds=new Set([...ids].filter(pid=>valid.has(pid)));
    if(primary&&selectedIds.has(primary)) selected=primary;
    else selected=[...selectedIds].at(-1)||null;
    if(selectedIds.size>1) pickedNode=null;
  }
  function selectSingle(partId){
    selected=partId||null;
    selectedIds=partId?new Set([partId]):new Set();
  }
  function marqueeRectOf(g){
    const x=Math.min(g.start.x,g.current.x), y=Math.min(g.start.y,g.current.y);
    return {x,y,width:Math.abs(g.current.x-g.start.x),height:Math.abs(g.current.y-g.start.y)};
  }
  function rectsOverlap(a,b){
    return a.x<=b.x+b.width && a.x+a.width>=b.x && a.y<=b.y+b.height && a.y+a.height>=b.y;
  }
  function partsInMarquee(rect){
    return parts().filter(part=>rectsOverlap(model.outlineBounds(part),rect)).map(part=>part.id);
  }
  let statusTimer=0;
  const show=(message,error=false)=>{
    const el=$('shapeStatus');
    el.textContent=message;
    el.dataset.error=String(error);
    el.dataset.faded='false';
    if(statusTimer){clearTimeout(statusTimer);statusTimer=0;}
    if(message&&!error){
      statusTimer=setTimeout(()=>{el.dataset.faded='true';},4500);
    }
  };
  function element(tag,text,cls){
    const node=document.createElement(tag);
    if(text) node.textContent=text;
    if(cls) node.className=cls;
    return node;
  }
  function action(text,click){
    const button=element('button',text);button.type='button';button.onclick=click;return button;
  }
  function link(text,href){
    const anchor=element('a',text,'shape-button');anchor.href=href;return anchor;
  }
  function svg(tag){return document.createElementNS(svgNS,tag);}
  function measure(target,source){target.setAttribute('viewBox','0 0 '+source.width+' '+source.height);}
  const pointString=points=>points.map(({x,y})=>x+','+y).join(' ');
  function drawPolygon(part,{selected=false,changed=false,removed=false,invalid=false}={}){
    const node=svg('polygon');
    node.setAttribute('points',pointString(model.polygon(part)));
    node.setAttribute('class','shape-stroke'+(invalid?' is-invalid':''));
    if(part.color&&!selected&&!invalid) node.style.fill=part.color;
    node.dataset.part=part.id;
    node.dataset.selected=String(selected);
    node.dataset.locked=String(isLocked(part));
    node.dataset.suggested=String(isSuggested(part));
    node.dataset.changed=String(changed);
    node.dataset.removed=String(removed);
    const title=svg('title');title.textContent=part.name;node.append(title);
    return node;
  }

  // 描线部件的节点手柄（P2）：选中、未锁定、非三视图时显示，拖锚点改轮廓
  let pickedNode=null;
  function nodeHandlesOf(part,invalid){
    if(!part||isLocked(part)||part.shape!=='polygon'||!Array.isArray(part.points)) return [];
    const angle=part.angle*Math.PI/180,c=Math.cos(angle),s=Math.sin(angle);
    return part.points.flatMap((point,index)=>{
      const x=part.x+point.x*part.width*c-point.y*part.height*s;
      const y=part.y+point.x*part.width*s+point.y*part.height*c;
      const node=svg('circle');
      node.setAttribute('cx',x);node.setAttribute('cy',y);node.setAttribute('r',4.2);
      node.setAttribute('class','shape-node'+(invalid?' is-invalid':''));
      node.style.cursor='crosshair';
      node.dataset.node=String(index);node.dataset.part=part.id;
      if(pickedNode?.id!==part.id||pickedNode.index!==index) return [node];
      node.style.stroke='#d25913';
      const handles=[];
      for(const side of ['in','out']){
        const actual=model.world(part,point[side]||point);
        // 零长度手柄显示在锚点两侧，直到第一次拖动才写入轮廓。
        if(Math.hypot(actual.x-x,actual.y-y)<1) actual.x+=side==='in'?-14:14;
        handles.push(guideLine(x,y,actual.x,actual.y));
        const handle=node.cloneNode(false);
        handle.dataset.control=side;
        handle.setAttribute('cx',actual.x);handle.setAttribute('cy',actual.y);
        handle.style.fill='#ffb477'; handles.push(handle);
      }
      return [...handles,node];
    });
  }
  function cachedUrl(blobId){
    return urls.get(blobId,id=>store.getBlob(id).then(blob=>blob?URL.createObjectURL(blob):null));
  }

  // ── 三视图布局（融合自结构空间原型）：正视=现有轮廓，侧视/俯视由部件深度推导 ──
  function triLayout(){
    const current=asset(), span=model.depthSpan(parts());
    const depth=Math.max(span.max-span.min,Math.round(current.height*0.3),60);
    const gap=Math.round(current.width*0.12);
    return {gap,span,side:{x:current.width+gap,w:depth},top:{y:current.height+gap,h:depth},
      width:current.width+gap+depth,height:current.height+gap+depth};
  }
  function guideLine(x1,y1,x2,y2,cls='view-sep'){
    const node=svg('line');
    node.setAttribute('x1',x1);node.setAttribute('y1',y1);
    node.setAttribute('x2',x2);node.setAttribute('y2',y2);
    node.setAttribute('class',cls);
    return node;
  }
  function viewLabel(text,x,y){
    const node=svg('text');
    node.setAttribute('x',x);node.setAttribute('y',y);
    node.setAttribute('text-anchor','middle');node.setAttribute('class','view-label');
    node.textContent=text;
    return node;
  }
  function triDefs(){
    const defs=svg('defs');
    const makePattern=(id,stroke,opacity)=>{
      const pat=svg('pattern');
      pat.setAttribute('id',id);pat.setAttribute('width','8');pat.setAttribute('height','8');
      pat.setAttribute('patternUnits','userSpaceOnUse');pat.setAttribute('patternTransform','rotate(45)');
      const ln=svg('line');
      ln.setAttribute('x1','0');ln.setAttribute('y1','0');ln.setAttribute('x2','0');ln.setAttribute('y2','8');
      ln.setAttribute('stroke',stroke);ln.setAttribute('stroke-width','1.2');ln.setAttribute('stroke-opacity',String(opacity));
      pat.append(ln);return pat;
    };
    defs.append(makePattern('triInferredHatch','#64748b',0.32),makePattern('triSelectedHatch','#6d5ef7',0.36));
    return defs;
  }
  function viewRect(part,mode,layout){
    const rect=mode==='side'?model.sideRect(part):model.topRect(part);
    const rx=mode==='side'?layout.side.x+rect.x-layout.span.min:rect.x;
    const ry=mode==='side'?rect.y:layout.top.y+rect.y-layout.span.min;
    const group=svg('g');
    group.dataset.part=part.id;
    group.dataset.view=mode;
    group.dataset.inferred='true';
    const node=svg('rect');
    node.setAttribute('x',rx);node.setAttribute('y',ry);
    node.setAttribute('width',rect.width);node.setAttribute('height',rect.height);
    node.setAttribute('class','shape-stroke');
    if(part.color&&part.id!==selected) node.style.fill=part.color;
    node.dataset.part=part.id;
    node.dataset.view=mode;
    node.dataset.inferred='true';
    node.dataset.selected=String(part.id===selected);
    node.dataset.locked=String(isLocked(part));
    node.dataset.suggested=String(isSuggested(part));
    const hatch=svg('rect');
    hatch.setAttribute('x',rx);hatch.setAttribute('y',ry);
    hatch.setAttribute('width',rect.width);hatch.setAttribute('height',rect.height);
    hatch.setAttribute('fill',part.id===selected?'url(#triSelectedHatch)':'url(#triInferredHatch)');
    hatch.style.pointerEvents='none';
    const title=svg('title');
    title.textContent=part.name+'（'+(mode==='side'?'侧视':'俯视')+'深度推测面 · 厚 '+Math.round(part.depth)+' px）';
    group.append(title,node,hatch);
    return group;
  }
  function depthHandle(part,mode,layout){
    if(isLocked(part)||part.id!==selected) return null;
    const size=7,node=svg('rect');
    let hx,hy;
    if(mode==='side'){
      hx=layout.side.x+part.z+part.depth/2-layout.span.min;hy=part.y;
    }else{
      hx=part.x;hy=layout.top.y+part.z+part.depth/2-layout.span.min;
    }
    node.setAttribute('x',hx-size/2);node.setAttribute('y',hy-size/2);
    node.setAttribute('width',size);node.setAttribute('height',size);node.setAttribute('rx',1.5);
    node.setAttribute('class','shape-handle');
    node.style.cursor=mode==='side'?'ew-resize':'ns-resize';
    node.dataset.handle='depth-'+mode;node.dataset.part=part.id;
    const title=svg('title');title.textContent='拖动调整厚度';node.append(title);
    return node;
  }

  const mapColors=['#6757ce','#168c89','#c26c27','#b33e77','#2a79bd','#6c8426'];
  const partTint=index=>mapColors[index%mapColors.length];
  let showMap=true,formPreview=null,formDirty=false;
  function formPart(part){
    return formPreview?.id===part.id&&part.id===selected?formPreview:part;
  }
  $('partMap').onclick=()=>{
    showMap=!showMap;
    $('partMap').setAttribute('aria-pressed',String(showMap));
    renderControls();renderCanvas();
  };
  function renderCanvas(){
    if(canvasRaf){cancelAnimationFrame(canvasRaf);canvasRaf=0;}
    const seq=++renderCanvasSeq;
    const current=asset();
    const layout=gesture?.layout||(triView?triLayout():null);
    const sheet=$('shapeSheet'), image=$('shapeReference'), ref=current.draft.reference;
    const useRef=!layout&&!!ref&&$('showReference').checked;
    const shownOf=part=>{
      if(gesture?.kind==='move-multi'&&gesture.movedMap?.has(part.id)) return gesture.movedMap.get(part.id);
      return gesture?.part?.id===part.id?gesture.part:formPart(part);
    };
    const nodes=[];
    if(layout){
      const {gap,span,side,top}=layout,current0=current;
      nodes.push(triDefs());
      nodes.push(guideLine(current0.width+gap/2,0,current0.width+gap/2,current0.height));
      nodes.push(guideLine(0,current0.height+gap/2,current0.width,current0.height+gap/2));
      // 视图对齐参考线：正视高度 ↔ 侧视高度、正视宽度 ↔ 俯视宽度（同源几何的直观证明）
      const shownList=parts().map(part=>shownOf(part));
      const boxes=shownList.map(part=>model.outlineBounds(part));
      if(boxes.length){
        const left=Math.min(...boxes.map(box=>box.x)),right=Math.max(...boxes.map(box=>box.x+box.width));
        const topY=Math.min(...boxes.map(box=>box.y)),bottomY=Math.max(...boxes.map(box=>box.y+box.height));
        nodes.push(guideLine(0,topY,side.x+side.w,topY,'view-align'));
        nodes.push(guideLine(0,bottomY,side.x+side.w,bottomY,'view-align'));
        nodes.push(guideLine(left,0,left,top.y+top.h,'view-align'));
        nodes.push(guideLine(right,0,right,top.y+top.h,'view-align'));
        // 底座基准线（正视 ↔ 侧视）
        nodes.push(guideLine(Math.max(0,left-18),bottomY,side.x+side.w,bottomY,'view-base-datum'));
      }
      const orderedTri=[...shownList].sort((a,b)=>(a.id===selected?1:b.id===selected?-1:0));
      for(const shown of orderedTri){
        nodes.push(drawPolygon(shown,{selected:shown.id===selected}));
        nodes.push(viewRect(shown,'side',layout),viewRect(shown,'top',layout));
      }
      // 轴心与开口结构特征投影（复用 ortho-sheet 纯函数）
      const orthoApi=window.WuyingOrthoSheet;
      if(orthoApi?.extractViewFeatures&&shownList.length){
        const feats=orthoApi.extractViewFeatures(shownList.map(p=>({id:p.id,name:p.name,box:model.outlineBounds(p),z:p.z,depth:p.depth})));
        for(const ax of feats.axes){
          const sx=side.x+ax.cz-span.min, ty=top.y+ax.cz-span.min;
          nodes.push(guideLine(ax.cx,ax.cy-10,ax.cx,ax.cy+10,'view-axis'));
          nodes.push(guideLine(ax.cx-10,ax.cy,sx+10,ax.cy,'view-axis'));
          nodes.push(guideLine(ax.cx,ax.cy,ax.cx,ty+10,'view-axis'));
        }
        for(const op of feats.openings){
          const rSide=svg('rect');
          rSide.setAttribute('class','view-opening');
          rSide.setAttribute('x',side.x+op.zMin-span.min);rSide.setAttribute('y',op.y0);
          rSide.setAttribute('width',Math.max(4,op.zMax-op.zMin));rSide.setAttribute('height',op.height);
          nodes.push(rSide);
        }
      }
      const activePart=shownList.find(part=>part.id===selected);
      if(activePart){
        const ab=model.outlineBounds(activePart);
        const sRight=side.x+(activePart.z+activePart.depth/2)-span.min;
        const tBot=top.y+(activePart.z+activePart.depth/2)-span.min;
        nodes.push(guideLine(ab.x,ab.y,sRight,ab.y,'view-align-selected'));
        nodes.push(guideLine(ab.x,ab.y+ab.height,sRight,ab.y+ab.height,'view-align-selected'));
        nodes.push(guideLine(ab.x,ab.y,ab.x,tBot,'view-align-selected'));
        nodes.push(guideLine(ab.x+ab.width,ab.y,ab.x+ab.width,tBot,'view-align-selected'));
        nodes.push(depthHandle(activePart,'side',layout),depthHandle(activePart,'top',layout));
      }
      const spanRounded=Math.round(span.max-span.min);
      nodes.push(viewLabel('正视（确认轮廓）'+current0.width+'×'+current0.height,current0.width/2,current0.height+gap*0.55));
      nodes.push(viewLabel('侧视（深度推测面）厚 '+spanRounded,side.x+side.w/2,current0.height+gap*0.55));
      // 俯视标签放在俯视格上方（放在下方会超出 viewBox 被裁掉）
      nodes.push(viewLabel('俯视（深度推测面）'+current0.width+'×'+spanRounded,current0.width/2,top.y-10));
    }else{
      const invalid=gesture?.kind==='node'&&gesture.invalid===true;
      const previewMarquee=gesture?.kind==='marquee'?marqueeRectOf(gesture):null;
      const previewHits=previewMarquee?new Set(partsInMarquee(previewMarquee)):null;
      for(const [index,part] of parts().entries()){
        const shown=shownOf(part);
        const sel=previewHits?(gesture.additive?(isSelected(part.id)||previewHits.has(part.id)):previewHits.has(part.id)):isSelected(part.id);
        const polygon=drawPolygon(shown,{selected:sel,invalid:invalid&&part.id===selected});
        if(showMap&&isSuggested(part)&&!sel&&!part.color){
          polygon.style.setProperty('--part-tint',partTint(index));
          polygon.classList.add('review-tint');
        }
        nodes.push(polygon);
      }
      const active=parts().find(part=>part.id===selected);
      if(active&&!isLocked(active)&&!trace&&!marqueeMode&&!splitMode&&!samPickMode&&selectedIds.size<=1){
        const shown=shownOf(active);
        for(const sx of [-1,1]) for(const sy of [-1,1]){
          const corner=model.world(shown,{x:sx*(.5+8/shown.width),y:sy*(.5+8/shown.height)});
          const handle=svg('rect');
          handle.setAttribute('x',corner.x-4.5);handle.setAttribute('y',corner.y-4.5);
          handle.setAttribute('width',9);handle.setAttribute('height',9);
          handle.setAttribute('class','shape-handle');handle.dataset.scale=active.id;
          handle.dataset.sx=sx;handle.dataset.sy=sy;
          handle.style.cursor=sx===sy?'nwse-resize':'nesw-resize';nodes.push(handle);
        }
        nodes.push(...nodeHandlesOf(shown,invalid));
      }
      if(previewMarquee&&(previewMarquee.width>1||previewMarquee.height>1)){
        const box=svg('rect');
        box.setAttribute('class','marquee-box');
        box.setAttribute('x',previewMarquee.x);box.setAttribute('y',previewMarquee.y);
        box.setAttribute('width',previewMarquee.width);box.setAttribute('height',previewMarquee.height);
        nodes.push(box);
      }
    }
    if(gesture?.kind==='split'){
      const cut=svg('line');cut.setAttribute('class','split-line');
      cut.setAttribute('x1',gesture.start.x);cut.setAttribute('y1',gesture.start.y);cut.setAttribute('x2',gesture.current.x);cut.setAttribute('y2',gesture.current.y);
      nodes.push(cut);
    }
    if(gesture?.points){
      // 描线预览必须进 nodes 一起提交：之前是单独 append，紧接着 replaceChildren 就把它抹掉了，
      // 表现为「描轮廓时看不到自己画的线」。
      const line=svg('polyline');line.setAttribute('class','trace-line');line.setAttribute('points',pointString(gesture.points));
      nodes.push(line);
    }
    // 原子同步提交：进入三视图先隐藏底图再切 viewBox/轮廓；退出三视图先切单图 viewBox/轮廓再显示底图，消除新旧轮廓与底图短暂叠加
    if(!useRef){
      image.hidden=true;
      sheet.dataset.triview=String(!!layout);
      sheet.dataset.reference='false';
      setReviewSource(false);
    }
    if(layout) canvas.setAttribute('viewBox','-10 -10 '+(layout.width+20)+' '+(layout.height+20));
    else measure(canvas,current);
    sheet.style.setProperty('--sheet-aspect',layout?layout.width/layout.height:current.width/current.height);
    sheet.style.setProperty('--sheet-ratio',(layout?layout.width+'/'+layout.height:current.width+'/'+current.height));
    canvas.replaceChildren(...nodes.filter(Boolean));
    if(useRef){
      sheet.dataset.triview='false';
      sheet.dataset.reference='true';
      image.hidden=false;
      void cachedUrl(ref.blobId).then(url=>{
        if(seq!==renderCanvasSeq||triView||!$('showReference').checked||asset()?.draft.reference?.blobId!==ref.blobId) return;
        if(url) image.src=url;
      });
    }
    $('referenceToggle').hidden=!ref||triView;
    $('reviewSource').hidden=!useRef||!parts().length;
    sheet.dataset.trace=String(trace&&!layout);
    sheet.dataset.marquee=String(marqueeMode&&!layout);
    sheet.dataset.split=String((splitMode||samPickMode)&&!layout);
    $('tracePart').setAttribute('aria-pressed',String(trace));
    $('marqueeTool').setAttribute('aria-pressed',String(marqueeMode));
    $('splitPart').setAttribute('aria-pressed',String(splitMode));
    if($('samPickPart')) $('samPickPart').setAttribute('aria-pressed',String(samPickMode));
    renderPeek();
  }

  // ── 三维体块预览小窗：投影与油泥着色在 shape-peek.js，这里只管取数与交互 ──
  const peekSvg=$('peekSvg');
  let peekRefCache={blobId:'',url:''};
  const peekClay=$('peekClay'),viewport=peekClay.parentElement;
  let peekSolo=false,peekSeparate=false,peekForce3d=true;
  let fitGrip=true;
  let peekMeshMode=false,peekMeshBusy=false,peekMeshMem={blobId:'',buf:null,sourceSig:''};
  let autoMeshAttemptedSig='',photoForeground=null;
  const localComfyEndpoint=()=>typeof location!=='undefined'&&['localhost','127.0.0.1','[::1]'].includes(location.hostname)?'http://127.0.0.1:8188':'';
  function mesh3dSig(cur){
    const editDesc=cur?.draft?.reference?.sourceKind!=='ortho-sketch'&&window.WuyingProductInput?.describe?window.WuyingProductInput.describe(cur,{azimuth:0,elevation:0}):'';
    const editTag=editDesc?'edit:'+String(cur?.draft?.revision||0):'base';
    const refKey=cur?.draft?.reference?.blobId||cur?.layers?.find(l=>l.kind==='image'&&l.blobId)?.blobId||'';
    const sketch=window.WuyingAssembly.sketchSignature(cur);
    if(sketch)return sketch;
    return refKey+'|'+editTag+'|biref5';
  }
  async function loadCachedMesh3d(cur){
    const sig=mesh3dSig(cur);
    if(peekMeshMem.buf&&peekMeshMem.sourceSig===sig)return peekMeshMem;
    const entry=cur?.draft?.mesh3d;
    if(!entry?.blobId||entry.sourceSig!==sig)return null;
    if(peekMeshMem.blobId===entry.blobId&&peekMeshMem.buf){peekMeshMem.sourceSig=sig;return peekMeshMem;}
    const blob=await store.getBlob(entry.blobId).catch(()=>null);
    if(!blob)return null;
    peekMeshMem={blobId:entry.blobId,buf:await blob.arrayBuffer(),sourceSig:sig};
    return peekMeshMem;
  }
  async function reconstructPeekMesh3d(){
    const cur=asset();
    const endpoint=localComfyEndpoint();
    if(!cur||!endpoint||!window.WuyingClay?.reconstruct||peekMeshBusy)return null;
    const cached=await loadCachedMesh3d(cur);
    if(cached)return cached;
    peekMeshBusy=true;
    const btn=$('peekMesh3d');
    if(btn){btn.setAttribute('aria-busy','true');btn.textContent='重建 3D 中…';}
    try{
      const ckpt=await window.WuyingComfy?.detectHunyuan3DCheckpoint?.(endpoint).catch(()=>null);
      if(!ckpt){show('本机 ComfyUI 未检测到 Hunyuan3D-2 模型，继续使用 Sculta 分件体块。',true);return null;}
      const editDesc=window.WuyingProductInput?.describe?window.WuyingProductInput.describe(cur,{azimuth:0,elevation:0}):'';
      const refId=cur.draft?.reference?.blobId;
      const sourceImage=(editDesc&&window.WuyingProductInput?.prepare
        ? await window.WuyingProductInput.prepare(cur,store,{azimuth:0,elevation:0}).catch(()=>null)
        : null)
        ||(refId?await store.getBlob(refId).catch(()=>null):null)
        ||await window.WuyingWorkspaceComposite?.toPng?.(cur,store);
      if(!sourceImage){show('缺少可用于真 3D 重建的底图。',true);return null;}
      const sig=mesh3dSig(cur);
      const hasPhoto=cur.draft.reference?.sourceKind!=='ortho-sketch'&&parts().some(p=>!!p.sampledColor);
      const drawingParts=hasPhoto?undefined:window.WuyingAssembly.previewParts(cur.draft.parts,cur.draft.productBase?.parts);
      const rec=await window.WuyingClay.reconstruct('hunyuan3d',{endpoint,sourceImage,checkpoint:ckpt,drawingParts,allowDepth:!cur.draft.parts.some(p=>p.locked||p.confirmed!==false),foreground:!editDesc&&photoForeground?.id===refId?photoForeground?.blob:null,removeBg:hasPhoto,onStatus:msg=>show(msg)});
      const meshBlobId=uid();
      await store.change(current=>{
        const t=current.assets[cur.id];
        if(t?.draft&&mesh3dSig(t)===sig) t.draft.mesh3d={blobId:meshBlobId,engine:'hunyuan3d',checkpoint:rec.checkpoint,sourceSig:sig,at:Date.now()};
      },[{id:meshBlobId,blob:new Blob([rec.glb],{type:'model/gltf-binary'})}]);
      if(mesh3dSig(asset())!==sig)return null;
      peekMeshMem={blobId:meshBlobId,buf:rec.glb,sourceSig:sig};
      show(drawingParts?'已用混元估计纵深，保留草图分件。可旋转并点选部件。':'已用 Hunyuan3D-2 + BiRefNet 重建真 3D 体块，进入产品呈现将自动复用。');
      return peekMeshMem;
    }catch(err){
      show('真 3D 重建失败，已保持 Sculta 分件体块：'+(err?.message||err),true);
      return null;
    }finally{
      peekMeshBusy=false;
      if(btn)btn.removeAttribute('aria-busy');
    }
  }
  $('peekGrip').onclick=()=>{fitGrip=!fitGrip;renderPeek()};
  if($('peekMesh3d')) $('peekMesh3d').onclick=async()=>{
    if(peekMeshBusy)return;
    const cur=asset(), sig=mesh3dSig(cur);
    const hasCurrent=(cur?.draft?.mesh3d?.sourceSig===sig)||(peekMeshMem.sourceSig===sig&&!!peekMeshMem.buf);
    const stale=peekMeshMode&&!hasCurrent;
    if(peekMeshMode&&!stale){autoMeshAttemptedSig=sig;peekMeshMode=false;renderPeek();return;}
    peekMeshMode=true;
    const ready=await reconstructPeekMesh3d();
    if(!ready)peekMeshMode=false;
    renderPeek();
  };
  const isObliqueRenderSource=cur=>{
    const ref=cur?.draft?.reference;
    const list=cur?.draft?.parts||[];
    if(!ref||!list.length||list.some(p=>p.surface))return false;
    if(ref.sourceKind==='oblique-render')return true;
    if(ref.sourceKind==='ortho-sketch')return false;
    // 兼容旧项目：仅三维渲染分件会写入 sampledColor 且无手动参数曲面
    return list.some(p=>!!p.sampledColor);
  };
  $('peekSeparate').onclick=()=>{peekSeparate=!peekSeparate;renderPeek()};
  $('peekSolo').onclick=()=>{peekSolo=!peekSolo;renderPeek()};
  if($('peek3dToggle')) $('peek3dToggle').onclick=()=>{peekForce3d=!peekForce3d;renderPeek()};
  function previewList(list){
    if(formPreview)list=list.map(formPart);
    if(peekSolo)return list.filter(p=>isSelected(p.id));
    if(!peekSeparate||list.length<2)return list;
    const cx=list.reduce((sum,p)=>sum+p.x,0)/list.length;
    const cy=list.reduce((sum,p)=>sum+p.y,0)/list.length;
    return list.map(p=>({...p,x:p.x+(p.x-cx)*.42,y:p.y+(p.y-cy)*.42,
      z:(p.z||0)*1.6+(p.depthLayer||0)*p.depth*.65}));

  }
  let peekGeneration=0,peekTimer,peekHits,peekRendering=false,peekPending;
  async function drawPrecisePeek(){
    if(peekRendering||!peekPending)return;
    const {list,generation,az,el,assembly,profiles,solo,separate}=peekPending;
    peekPending=null;
    peekRendering=true;
    try{
      const ratio=Math.min(2,Math.max(1.5,devicePixelRatio||1)),box=viewport.getBoundingClientRect();
      const scale=Math.min(ratio,(peekDrag?480:2048)/Math.max(box.width,box.height));
      const w=Math.round(box.width*scale),h=Math.round(box.height*scale);
      if(w<32||h<32)return;
      const draft=asset()?.draft;
      if(assembly==='studio'&&peekMeshMode&&!solo&&!separate&&window.WuyingClay?.renderGlb){
        const cached=gesture||formPreview?null:await loadCachedMesh3d(asset());
        if(cached){
          const result=await window.WuyingClay.renderGlb(cached.buf,cached.blobId,w,h,-az*180/Math.PI,el*180/Math.PI,undefined,list.filter(p=>isSelected(p.id)).map(p=>p.id));
          if(!result?.blob||generation!==peekGeneration&&!peekDrag)return;
          const bitmap=await createImageBitmap(result.blob);
          try{
            if(generation!==peekGeneration&&!peekDrag)return;
            peekClay.width=w;peekClay.height=h;
            peekClay.getContext('2d').drawImage(bitmap,0,0);
            peekClay.dataset.frame=String(generation);
            peekClay.dataset.engine='hunyuan3d';
            peekClay.dataset.pickable=String(result.hits?result.ids.length:0);
            peekHits=result.hits?{ids:result.ids,pixels:result.hits}:null;
            peekClay.hidden=false;
          }finally{bitmap.close()}
          return;
        }
      }
      // Preview the current editable parts, including their picking IDs.
      // A reconstruction cached by the rendering stage may predate the edit.
      const colors=list.map(p=>{
        if(isSelected(p.id))return [159,149,250];
        const color=p.color||p.sampledColor;
        return /^#[a-f0-9]{6}$/i.test(color)?color.slice(1).match(/../g).map(v=>parseInt(v,16)):null;
      });
      const ref=draft?.reference?.blobId;
      const image=ref&&list.some(p=>p.sampledColor)?await store.getBlob(ref).catch(()=>null):null;
      const originals=new Map((draft?.productBase?.parts||[]).map(p=>[p.id,p]));
      const items=list.map(p=>{
        const base=originals.get(p.id)||p;
        return {color:p.color||p.sampledColor,material:p.material,tinted:!!p.color,selected:isSelected(p.id),
          x:p.x,y:p.y,baseX:base.x,baseY:base.y,scaleX:base.width/p.width,scaleY:base.height/p.height,
          angle:((base.angle||0)-(p.angle||0))*Math.PI/180};
      });
      const display={solo,separate,items,image,ref};
      const result=await window.WuyingClay.render(profiles,w,h,-az*180/Math.PI,el*180/Math.PI,
        colors.some(Boolean)?colors:undefined,undefined,undefined,assembly,true,display);
      if(!result.hits||generation!==peekGeneration&&!peekDrag){result.bitmap?.close();return}
      const bitmap=result.bitmap||await createImageBitmap(result.blob);
      try{
        if(generation!==peekGeneration&&!peekDrag)return;
        peekClay.width=w;peekClay.height=h;
        peekClay.getContext('2d').drawImage(bitmap,0,0);
        peekClay.dataset.frame=String(generation);
        peekClay.dataset.engine='parts';
        peekHits={ids:list.map(p=>p.id),pixels:result.hits};
        peekClay.hidden=false;
      }finally{bitmap.close()}
    }catch(error){peekClay.hidden=true;peekClay.dataset.error=error.message}
    finally{peekRendering=false;if(peekPending)void drawPrecisePeek()}
  }
  function schedulePrecisePeek(list){
    clearTimeout(peekTimer);peekGeneration++;peekPending=null;delete peekClay.dataset.error;
    peekClay.dataset.requested=String(peekGeneration);
    if(peekSolo||peekSeparate)list=parts();
    const profiles=window.WuyingAssembly.previewParts(list,asset()?.draft?.productBase?.parts);
    const canFit=!!window.WuyingAssembly.grip(profiles);
    const grip=canFit&&fitGrip;
    const assembly=grip?'grip':window.WuyingAssembly.frame(profiles)?'frame':'studio';
    $('peekGrip').hidden=!canFit||peekSolo||peekSeparate;
    $('peekGrip').setAttribute('aria-pressed',String(grip));
    $('peekGrip').textContent=grip?'推测装配':'原始分件';
    const meshBtn=$('peekMesh3d');
    if(meshBtn){
      const cur=asset();
      const canMesh=!canFit&&assembly==='studio'&&!peekSolo&&!peekSeparate&&!!window.WuyingClay?.renderGlb&&
        !!(cur?.draft?.reference?.blobId||cur?.draft?.mesh3d?.blobId)&&(!!localComfyEndpoint()||!!cur?.draft?.mesh3d?.blobId);
      const sig=mesh3dSig(cur);
      const hasCurrentMesh=(cur?.draft?.mesh3d?.sourceSig===sig)||(peekMeshMem.sourceSig===sig&&!!peekMeshMem.buf);
      const autoSketch=cur?.draft?.reference?.sourceKind==='ortho-sketch'&&list.length>=2&&
        list.every(p=>p.confirmed===false&&!p.locked&&p.suggestedName);
      if(canMesh&&hasCurrentMesh&&!peekMeshMode&&autoMeshAttemptedSig!==sig){
        peekMeshMode=true; autoMeshAttemptedSig=sig;
      }else if(canMesh&&list.length&&!gesture&&!formPreview&&$('peekSection').open&&!hasCurrentMesh&&!peekMeshBusy&&autoMeshAttemptedSig!==sig&&(autoSketch||list.some(p=>!!p.sampledColor))&&localComfyEndpoint()){
        autoMeshAttemptedSig=sig;
        peekMeshMode=true;
        void reconstructPeekMesh3d().then(ok=>{if(!ok)peekMeshMode=false;renderPeek();});
      }
      const staleMesh=peekMeshMode&&!hasCurrentMesh;
      meshBtn.hidden=!canMesh;
      meshBtn.setAttribute('aria-pressed',String(peekMeshMode&&canMesh&&!staleMesh));
      if(!peekMeshBusy) meshBtn.textContent=staleMesh?'更新真 3D':(peekMeshMode&&canMesh?'切回分件体块':'真 3D 体块');
    }
    const mode=[assembly,peekMeshMode,peekSolo,peekSeparate,list.map(p=>p.id).join(',')].join('|');
    if(gesture||!list.length||peekClay.dataset.mode!==mode)peekClay.hidden=true;
    if(peekClay.dataset.mode!==mode)delete peekClay.dataset.engine;
    peekClay.dataset.mode=mode;
    if(!list.length||gesture||!$('peekSection').open||isObliqueRenderSource(asset())&&!peekForce3d)return;
    const request={list,generation:peekGeneration,assembly,profiles,solo:peekSolo,separate:peekSeparate,...orbit};
    if(peekDrag){
      peekPending=request;void drawPrecisePeek()
      return;
    }
    peekTimer=setTimeout(()=>{peekPending=request;void drawPrecisePeek()},90);
  }
  function pickPeek(event){
    if(peekClay.hidden||!peekHits)return event.target?.dataset?.partId||null;
    const box=peekClay.getBoundingClientRect();
    const x=Math.floor((event.clientX-box.left)*peekClay.width/box.width);
    const y=Math.floor((event.clientY-box.top)*peekClay.height/box.height);
    if(x<0||y<0||x>=peekClay.width||y>=peekClay.height)return null;
    return peekHits.ids[peekHits.pixels[y*peekClay.width+x]]||null;
  }
  $('peekExpand').onclick=async()=>{
    // The previous hit buffer belongs to a different viewport until layout settles.
    peekClay.hidden=true;peekGeneration++;peekPending=null;clearTimeout(peekTimer);
    try{
      if(document.fullscreenElement=== $('shapePeek'))await document.exitFullscreen();
      else await $('shapePeek').requestFullscreen();
    }catch{show('浏览器未允许全屏预览。',true);renderPeek()}
  };
  document.addEventListener('fullscreenchange',()=>{
    const expanded=document.fullscreenElement===$('shapePeek');
    $('peekExpand').textContent=expanded?'收起':'放大';
    $('peekExpand').setAttribute('aria-expanded',String(expanded));
    renderPeek();
  });
  new ResizeObserver(()=>{if(asset()?.draft)schedulePrecisePeek(previewList(parts()))}).observe(viewport);
  let orbitInitialized=false;
  function renderPeek(){
    if(!parts().some(p=>isSelected(p.id)))peekSolo=false;
    if(parts().length<2)peekSeparate=false;
    $('peekSeparate').hidden=peekSolo||parts().length<2;
    $('peekSeparate').setAttribute('aria-pressed',String(peekSeparate));
    $('peekSeparate').textContent=peekSeparate?'恢复装配':'分开展示';
    $('peekSolo').disabled=!parts().some(p=>isSelected(p.id));
    $('peekSolo').setAttribute('aria-pressed',String(peekSolo));
    $('peekSolo').textContent=peekSolo?'全部':'单看';
    const list=previewList(parts().map(part=>gesture?.kind==='move-multi'&&gesture.movedMap?.has(part.id)?gesture.movedMap.get(part.id):gesture?.part?.id===part.id?gesture.part:part));
    $('shapePeek').hidden=!list.length;
    if($('peekSection')) $('peekSection').hidden=!list.length;
    const current=asset();
    if(!orbitInitialized&&list.length){
      if(isObliqueRenderSource(current)){orbit.az=0;orbit.el=0}
      orbitInitialized=true;
    }
    const planeOnly=isObliqueRenderSource(current)&&!peekForce3d;
    const banner=$('peekModeBanner'),toggle3d=$('peek3dToggle');
    if(banner) banner.hidden=!planeOnly;
    if(toggle3d){
      toggle3d.hidden=!isObliqueRenderSource(current);
      toggle3d.setAttribute('aria-pressed',String(peekForce3d));
      toggle3d.textContent=peekForce3d?'切回平面':'体块预览';
    }
    if(planeOnly) $('peekSeparate').hidden=true;
    const refBlobId=current?.draft?.reference?.blobId||'';
    if(refBlobId&&peekRefCache.blobId!==refBlobId){
      peekRefCache={blobId:refBlobId,url:''};
      void cachedUrl(refBlobId).then(url=>{
        if(url&&peekRefCache.blobId===refBlobId){ peekRefCache.url=url; renderPeek(); }
      });
    }else if(!refBlobId){
      peekRefCache={blobId:'',url:''};
    }
    const refSize=current?{width:current.width||1024,height:current.height||768}:null;
    const activeOrbit=planeOnly?{az:0,el:0}:orbit;
    if(planeOnly){
      clearTimeout(peekTimer);peekGeneration++;peekPending=null;peekClay.hidden=true;
    }else{
      schedulePrecisePeek(list);
    }
    window.WuyingShapePeek.render(peekSvg,list,{model,orbit:activeOrbit,isSelected,svg,refUrl:peekRefCache.url,refSize});
    const readout=$('peekAngleReadout');
    if(readout){
      if(planeOnly){
        readout.textContent='原图平面';
      }else{
        const azDeg=Math.round((-orbit.az*180/Math.PI)%360);
        const sAz=azDeg>180?azDeg-360:azDeg<-180?azDeg+360:azDeg;
        const elDeg=Math.round(orbit.el*180/Math.PI);
        readout.textContent='水平 '+(sAz>0?'+'+sAz:sAz)+'° · 俯仰 '+(elDeg>0?'+'+elDeg:elDeg)+'°';
      }
    }
  }
  peekSvg.onpointerdown=event=>{
    if(event.button!==0) return;
    peekDrag={x:event.clientX,y:event.clientY,az:orbit.az,el:orbit.el,moved:false,hitPartId:pickPeek(event)};
    try{ peekSvg.setPointerCapture(event.pointerId); }catch{}
    event.preventDefault();
  };
  let orbitFrame;
  peekSvg.onpointermove=event=>{
    if(!peekDrag) return;
    const dx=event.clientX-peekDrag.x,dy=event.clientY-peekDrag.y;
    if(Math.hypot(dx,dy)>3) peekDrag.moved=true;
    orbit.az=peekDrag.az+dx*0.008;
    orbit.el=Math.min(1.2,Math.max(-1.2,peekDrag.el+dy*0.006));
    if(!orbitFrame)orbitFrame=requestAnimationFrame(()=>{orbitFrame=null;renderPeek()});
  };
  peekSvg.onpointerup=()=>{
    const drag=peekDrag;
    peekDrag=null;
    if(drag&&!drag.moved&&drag.hitPartId){
      selected=drag.hitPartId;
      selectedIds=new Set([drag.hitPartId]);
      render();
      return;
    }
    schedulePrecisePeek(previewList(parts()));
    if(drag?.moved&&sceneCtrl?.isOpen()&&parts().length) void sceneCtrl.syncFromParts();
  };
  peekSvg.onpointercancel=()=>{peekDrag=null;renderPeek()};
  function resetPeekOrbit(){
    const photo=isObliqueRenderSource(asset());
    orbit.az=photo?0:0.5; orbit.el=photo?0:0.42;
    renderPeek();
    if(sceneCtrl?.isOpen()&&parts().length) void sceneCtrl.syncFromParts();
  }
  peekSvg.ondblclick=resetPeekOrbit;
  if($('peekResetBtn')) $('peekResetBtn').onclick=resetPeekOrbit;

  function updateButtons(){
    const part=active(), picked=selectedParts(), unlockedPicked=picked.filter(p=>!isLocked(p));
    const restricted=busy||!part||isLocked(part);
    const multi=picked.length>1;
    $('partFields').disabled=restricted||multi;
    if($('savePart')) $('savePart').disabled=restricted||multi;
    $('removePart').textContent=multi?'删除选中部件 ('+unlockedPicked.length+')':'删除选中部件';
    $('removePart').title=multi?(unlockedPicked.length?'删除 '+unlockedPicked.length+' 个未锁定部件':'选中部件均已锁定，先解锁再删除。')
      :isLocked(part)?'先解锁此部件，再删除。':part?'删除「'+part.name+'」':'请先选择一个部件。';
    $('removePart').disabled=busy||!unlockedPicked.length;
    for(const key of ['generateVariants','variantField','variantAmount','partAiRun','partPrompt']) $(key).disabled=restricted||multi;
    for(const key of ['tracePart','addRectangle','addEllipse','loadExample','toggleLock','vectorize','splitGranularity','lockOthers','marqueeTool','selectAllParts']) $(key).disabled=busy;
    $('vectorize').disabled=busy||(parts().length>0&&parts().every(isLocked));
    $('partGuide').querySelector('button').disabled=busy;
    $('tracePart').disabled=busy||triView;
    $('marqueeTool').disabled=busy||triView;
    $('splitPart').hidden=!part||multi||triView||isLocked(part);
    $('mergeParts').hidden=!multi;
    $('splitPart').disabled=busy||triView||!part||isLocked(part)||multi;
    localSplit.disabled=busy||triView||!unlockedPicked.length||unlockedPicked.length!==picked.length;
    if($('splitPart').disabled&&splitMode) splitMode=false;
    if($('samPickPart')){
      const hasRef=Boolean(asset()?.draft?.reference?.blobId);
      $('samPickPart').hidden=triView||!hasRef;
      $('samPickPart').disabled=busy||triView||!hasRef;
      if($('samPickPart').disabled&&samPickMode) samPickMode=false;
    }
    $('mergeParts').textContent=unlockedPicked.length>=2?'合并部件 ('+unlockedPicked.length+')':'合并部件';
    $('mergeParts').disabled=busy||unlockedPicked.length<2;
    $('selectAllParts').disabled=busy||!parts().length;
    $('undoDraft').disabled=busy||!undoStack.length;
    $('redoDraft').disabled=busy||!redoStack.length;
    $('partAiCancel').hidden=!controller;
  }

  function setReviewSource(on){
    $('shapeSheet').classList.toggle('source-only',on);
    $('reviewSource').setAttribute('aria-pressed',String(on));
    $('reviewSource').textContent=on?'返回轮廓':'对照原图';
  }
  $('reviewSource').onclick=()=>setReviewSource(!$('shapeSheet').classList.contains('source-only'));
  function renderControls(){
    formPreview=null;formDirty=false;
    const items=parts();
    const validIds=new Set(items.map(p=>p.id));
    for(const pid of [...selectedIds]) if(!validIds.has(pid)) selectedIds.delete(pid);
    if(selected&&!validIds.has(selected)) selected=null;
    if(!selected&&selectedIds.size) selected=[...selectedIds].at(-1);
    if(selected===undefined&&items.length) selectSingle(items.some(p=>p.suggestedName)?null:items.findLast(p=>!isLocked(p))?.id||null);
    if(selected&&!selectedIds.has(selected)) selectedIds.add(selected);
    const pickedCount=selectedIds.size;
    $('partCount').textContent=items.length+' 个 · '+(pickedCount>1?'已选 '+pickedCount+' · ':'')+items.filter(isLocked).length+' 锁定';
    const pendingCount=items.filter(isSuggested).length;
    const guide=stageBook.nextStep('refine',{count:items.length,locked:items.filter(isLocked).length,pending:pendingCount,reference:!!asset().draft.reference});
    const panel=$('partGuide');
    panel.querySelector('strong').textContent=guide[0];
    panel.querySelector('p').textContent=guide[1];
    panel.querySelector('button').textContent=guide[2];
    panel.hidden=triView||!!sceneCtrl?.isOpen();
    $('reviewCount').textContent=pickedCount?'已选 '+pickedCount+' 件':pendingCount?'待核对 '+pendingCount+' 件':items.length?'部件已确认':'选择拆分方式，或手动描画部件';
    const picked=selectedParts(), lockedCount=picked.filter(isLocked).length;
    const hideSplit=!asset().draft.reference||triView;
    const canResplit=!hideSplit&&picked.length>0&&!lockedCount;
    const onlySelected=picked.length>0&&picked.length<items.length;
    if(pickedCount>1)panel.querySelector('p').textContent=canResplit
      ?'可合并选中部件，或只重分选中部件。'
      :lockedCount?(hideSplit?'选区含锁定件，请先解锁再编辑。':'选区含锁定件。只选未锁定部件后可重分选区。')
      :'可合并选中的未锁定部件。';
    else if(pickedCount===1)panel.querySelector('p').textContent=lockedCount?'已锁定，解锁后可编辑。'
      :onlySelected?'点「只改选中件」可锁定其他部件。':'调整尺寸后保存。';
    $('reviewSource').hidden=!items.length||triView||!asset().draft.reference||!$('showReference').checked;
    setReviewSource(false);
    $('triToggleWrap').hidden=!items.length;
    $('partMap').hidden=triView||!pendingCount;
    $('shapeParts').replaceChildren(...items.map((part,index)=>{
      const row=element('li');
      const button=action('',event=>{
        if(busy) return;
        if(event?.shiftKey||event?.ctrlKey||event?.metaKey){
          const next=new Set(selectedIds);
          if(next.has(part.id)) next.delete(part.id); else next.add(part.id);
          setSelection(next,next.has(part.id)?part.id:null);
        }else{
          selectSingle(part.id);
        }
        trace=false;marqueeMode=false;
        renderControls();renderCanvas();
      });
      button.setAttribute('aria-pressed',String(isSelected(part.id)));
      button.append(element('span',part.name),element('small',isLocked(part)?'已锁定':''));
      if(showMap&&!triView&&isSuggested(part)&&!part.color){
        button.style.setProperty('--part-tint',partTint(index));
        button.classList.add('review-tint');
      }
      const locate=on=>{
        for(const node of canvas.querySelectorAll('.shape-stroke'))if(node.dataset.part===part.id)node.classList.toggle('is-located',on);
      };
      for(const event of ['mouseenter','focus'])button.addEventListener(event,()=>locate(true));
      for(const event of ['mouseleave','blur'])button.addEventListener(event,()=>locate(false));
      row.append(button);return row;
    }));
    const part=active();
    $('choosePart').hidden=!!part;
    $('shapePartDetails').hidden=!part;
    if($('partSaveBar')) $('partSaveBar').hidden=!part||!$('partParamsSection')?.open;
    if($('partParamsSection')&&!$('partParamsSection').dataset.saveWired){
      $('partParamsSection').dataset.saveWired='1';
      $('partParamsSection').addEventListener('toggle',()=>{
        if($('partSaveBar')) $('partSaveBar').hidden=!active()||!$('partParamsSection').open;
      });
    }
    if($('partCurrentBar')){
      $('partCurrentBar').hidden=!part;
      if(part){
        const meta=asset().design?.parts?.[part.id];
        const partColor=part.color??meta?.color??'';
        const partMat=part.material??meta?.material??'';
        $('partCurrentName').textContent=picked.length>1?`${part.name}（共选 ${picked.length} 件）`:part.name;
        $('partCurrentMeta').textContent=`W ${Math.round(part.width)} × H ${Math.round(part.height)} × 厚 ${Math.round(part.depth)} px`+(partMat?' · '+partMat:'');
        const badge=$('partCurrentBadge');
        badge.textContent=lockedCount&&lockedCount<picked.length?lockedCount+' 件已锁定':lockedCount?'已锁定':'可编辑';
        badge.dataset.locked=String(lockedCount>0);
        const swatch=$('partCurrentSwatch');
        swatch.hidden=!/^#[0-9a-fA-F]{6}$/.test(partColor);
        if(!swatch.hidden) swatch.style.background=partColor;
      }
    }
    $('toggleLock').hidden=!picked.length;
    $('lockOthers').hidden=!onlySelected;
    $('vectorize').hidden=hideSplit;
    localSplit.hidden=!canResplit;
    $('vectorize').textContent=items.length?'重分全部未锁部件':'自动分件';
    $('vectorize').title=items.length&&items.every(isLocked)?'所有部件均已锁定，请先解锁需要重分的部件。'
      :items.length?'重新识别整张底图，替换所有未锁定部件，包括选区外的部件。':'从底图识别可独立编辑的部件';
    $('splitGranularity').hidden=true;
    $('loadExample').hidden=!!parts().length||!!asset().draft.reference;
    if(picked.length){
      const allLocked=picked.every(isLocked);
      $('toggleLock').textContent=picked.length>1?(allLocked?'解锁':'锁定')+'选中 '+picked.length+' 件':(isLocked(part)?'解锁部件':'锁定选中部件');
      $('toggleLock').setAttribute('aria-pressed',String(allLocked));
      if(part) for(const [key,control] of Object.entries(fields)) control.value=part[key];
      if(part){
        const meta=asset().design?.parts?.[part.id];
        finishColor.value=part.color??meta?.color??'';
        finishMaterial.value=part.material??meta?.material??'';
        $('partZ').value=part.z??0;
        $('partSurface').value=part.surface||'';
        $('partWall').value=part.wall??18;
        $('partZ').disabled=$('partSurface').disabled=isLocked(part)||picked.length>1;
        syncSurface();
        finishColor.disabled=finishMaterial.disabled=isLocked(part)||picked.length>1;
      }
    }
    syncTidy();
    $('shapeHint').textContent=trace?'在画布沿部件边缘拖动，松开后闭合轮廓。':
      marqueeMode?'在画布上拖出选框即可批量框选部件（按住 Shift 叠加选择），选好后可一起拖动、锁定、规整或按 Delete 删除。':
      picked.length>1?'已选中 '+picked.length+' 个部件：可直接一起拖动位置、批量锁定、规整或按 Delete 删除（Ctrl+Z 撤回）。':
      triView?'正视格拖动部件；侧视格左右拖、俯视格前后拖调整深度位置；方块手柄调整厚度。':
      items.length?'空白处拖动可框选，Ctrl+A 全选，Ctrl+Z 撤回；选中部件可拖动位置或改节点。':'添加基本形状，用「描轮廓」沿底图勾画，或用「自动分件」拆分线稿。';
    updateButtons();
  }

  function family(){
    const current=asset();
    const candidates=Object.values(doc.assets).filter(item=>item.draft?.lineage);
    const own=candidates.filter(item=>item.draft.lineage.parentId===current.id).sort((a,b)=>b.createdAt-a.createdAt);
    const root=comparison||own[0]?.draft.lineage||current.draft.lineage;
    if(!root) return null;
    return {root,items:candidates.filter(item=>{
      const parent=item.draft.lineage;
      return parent.parentId===root.parentId&&parent.revision===root.revision;
    }).sort((a,b)=>a.createdAt-b.createdAt)};
  }
  function differenceText(change){
    if(change.type==='added') return '新增 '+change.name;
    if(change.type==='removed') return '移除 '+change.name;
    return change.name+' · '+change.fields.map(field=>
      field.label+' '+model.caption(field.before,field.key)+' → '+model.caption(field.after,field.key)).join('，');
  }

  function versionCard(title,currentParts,changes,{entry,baseline}={}){
    const card=element('article',null,'shape-version');
    card.dataset.current=String(entry?.id===id);
    if(entry?.id){
      card.dataset.versionId=entry.id;
      if(freshVersionIds.has(entry.id)) card.dataset.fresh='true';
    }
    const view=svg('svg');measure(view,asset());view.setAttribute('aria-hidden','true');
    const dirty=new Set(changes.map(change=>change.id));
    for(const part of currentParts) view.append(drawPolygon(part,{changed:dirty.has(part.id)}));
    for(const change of changes.filter(item=>item.type==='removed')){
      const removed=baseline.find(part=>part.id===change.id);
      if(removed) view.append(drawPolygon(removed,{removed:true}));
    }
    const heading=element('strong',title);
    if(entry?.id&&freshVersionIds.has(entry.id)) heading.append(element('span','新增','shape-version-fresh'));
    card.append(heading,view);
    for(const change of changes) card.append(element('p',differenceText(change)));
    if(!entry){card.append(element('p','生成时保存的原稿'));return card;}
    if(!changes.length)card.append(element('p','部件参数一致'));
    const controls=element('div',null,'shape-tools');
    if(entry.id!==id) controls.append(link('打开编辑',toDraft(entry.id)));
    const adopt=action(entry.adopted?'已采用':'采用',()=>void adoptVersion(entry.id));
    adopt.disabled=!!entry.adopted||busy;controls.append(adopt);
    card.append(controls);return card;
  }

  function scrollToComparison(highlightIds=[]){
    if(highlightIds.length) freshVersionIds=new Set(highlightIds);
    const target=(highlightIds[0]&&document.querySelector(`[data-version-id="${highlightIds[0]}"]`))||$('shapeComparison');
    if(target?.scrollIntoView) target.scrollIntoView({behavior:'smooth',block:'nearest'});
  }
  function syncComparisonShortcuts(){
    const root=family();
    const aiJobs=Object.values(doc?.jobs||{}).filter(job=>job.sourceId===id&&job.partSource&&job.outputs?.length);
    const aiCount=aiJobs.reduce((sum,job)=>sum+job.outputs.length,0);
    const total=(root?.items?.length||0)+aiCount;
    const jump=$('jumpComparison');
    if(jump){
      jump.hidden=!total;
      jump.textContent='部件对照 ('+total+') ↓';
    }
    const badge=$('compareCountBadge');
    if(badge){
      badge.hidden=!total;
      badge.textContent=total+' 个候选';
    }
  }
  function renderVersions(){
    const root=family(), holder=$('shapeVersions');
    holder.replaceChildren();
    $('exportComparison').hidden=!root;
    if(!root){
      holder.append(element('p','选一个未锁定部件，用规则推敲生成候选后，可查看被改动的轮廓和参数。','shape-muted'));
      syncComparisonShortcuts();
      return;
    }
    holder.append(versionCard(root.root.parentName+' · 原稿',root.root.parts,[]));
    for(const entry of root.items){
      holder.append(versionCard(entry.name,entry.draft.parts,model.diff(root.root.parts,entry.draft.parts),{entry,baseline:root.root.parts}));
    }
    syncComparisonShortcuts();
  }

  function renderAi(){
    const jobs=Object.values(doc.jobs).filter(job=>job.sourceId===id&&job.partSource&&job.outputs?.length).sort((a,b)=>b.createdAt-a.createdAt);
    $('shapeAiResults').hidden=!jobs.length;
    const holder=$('aiResultList');
    holder.replaceChildren();
    for(const job of jobs){
      for(const output of job.outputs){
        const card=element('article',null,'shape-version');
        const img=element('img');img.alt=output.name;
        void cachedUrl(output.blobId).then(url=>{if(url&&img.isConnected)img.src=url;});
        card.append(element('strong',output.name),img,
          element('p','目标部件：'+job.partSource.name+' · '+job.protectedAreas.length+' 个部件保留'));
        const onBoard=doc.assets[output.id];
        const actions=element('div',null,'shape-tools');
        if(onBoard) actions.append(link('查看图卡',toBoard(output.id)));
        else actions.append(action('放到设计工作台',()=>void task(async()=>{
          doc=await store.change(current=>flow.promoteOutput(current,job.id,output.id));
          show('精修图已放到设计工作台。');
        })));
        card.append(actions);
        holder.append(card);
      }
    }
    syncComparisonShortcuts();
  }

  function render(){
    if(!asset()?.draft) return;
    $('shapeTitle').textContent=asset().name;
    document.title=asset().name+' · '+project.name+' · 造型推敲 · 物映';
    $('shapeDimensions').textContent=asset().width+' × '+asset().height+' px';
    // 过期标记：三视图归到产品呈现下，任一取景方式的旧结果过期都在同一段提示。
    $('railRender').classList.toggle('is-stale',
      stageBook.staleOf(asset()?.flow,'render')||stageBook.staleOf(asset()?.flow,'ortho'));
    renderControls();renderCanvas();renderVersions();renderAi();
  }

  async function task(action){
    if(busy) return;
    busy=true;updateButtons();
    try{await action();}
    catch(error){show(error.message,true);}
    finally{busy=false;render();}
  }

  function liveAsset(current,revision){
    const found=current.assets[id];
    if(!found?.draft) throw new Error('这张部件草稿已移除。');
    if(found.draft.revision!==revision) throw new Error('草稿在另一处更新了。请重新操作。');
    return found;
  }

  async function saveDraft(updater,message,{recordHistory=true,register=false,restoreBase}={}){
    const revision=asset().draft.revision;
    const beforeParts=recordHistory?structuredClone(asset().draft.parts):null;
    const beforeBase=recordHistory?structuredClone(asset().draft.productBase):undefined;
    const beforeKind=asset().draft.reference?.sourceKind;
    let afterParts=null;
    try{
      doc=await store.change(current=>{
        const draft=liveAsset(current,revision);
        const frontView=draft.design?.views?.front;
        const next=updater(draft.draft.parts,draft);
        const previous=draft.draft.parts;
        const refId=draft.draft.reference?.blobId;
        if(restoreBase){
          draft.draft.productBase=structuredClone(restoreBase.value);
          const ref=draft.draft.reference;
          if(ref){
            if(restoreBase.kind===undefined)delete ref.sourceKind;
            else ref.sourceKind=restoreBase.kind;
          }
        }
        else if(register&&!previous.some(isLocked))draft.draft.productBase={blobId:refId,parts:structuredClone(next)};
        else if(!draft.draft.productBase||draft.draft.productBase.blobId!==refId||!previous.length){
          const original=frontView?.renderBase;
          const base=original?.blobId===refId&&original?.parts?.length?original.parts:
            draft.draft.lineage?.parts?.length?draft.draft.lineage.parts:previous.length?previous:next;
          draft.draft.productBase={blobId:refId,parts:structuredClone(base)};
        }else{
          // Newly added parts join productBase so later edits can compare against their initial geometry.
          for(const part of next) if(!previous.some(item=>item.id===part.id)&&!draft.draft.productBase.parts.some(item=>item.id===part.id)){
            draft.draft.productBase.parts.push(structuredClone(part));
          }
        }
        draft.draft.parts=next;
        delete draft.draft.autoSplit;
        afterParts=recordHistory?structuredClone(next):null;
        draft.draft.revision=uid();
        if(designModel?.syncFromDraft) designModel.syncFromDraft(draft,next,previous,model);
        // P0 过期标记：部件结构修订号变了，基于旧修订号生成的三视图/渲染结果标过期
        if(draft.flow?.stages&&(draft.flow.stages.ortho||draft.flow.stages.render)){
          const flowNext={...draft.flow,stages:{...draft.flow.stages}};
          stageBook.markStale(flowNext,'refine');
          draft.flow=flowNext;
        }
        draft.updatedAt=Math.max(Date.now(),(draft.updatedAt||0)+1);
      });
    }catch(error){doc=await store.read();throw error;}
    if(recordHistory&&beforeParts&&afterParts&&JSON.stringify(beforeParts)!==JSON.stringify(afterParts)){
      undoStack.push({before:beforeParts,after:afterParts,beforeBase,afterBase:structuredClone(asset().draft.productBase),beforeKind,afterKind:asset().draft.reference?.sourceKind});
      if(undoStack.length>MAX_UNDO) undoStack.shift();
      redoStack.length=0;
    }
    show(typeof message==='function'?message():message);
    if(sceneCtrl?.isOpen()&&parts().length) void sceneCtrl.syncFromParts();
  }
  async function stepDraftHistory(from,to,key,label){
    if(busy||!from.length) return;
    const entry=from.pop();
    const targetParts=structuredClone(entry[key]);
    await task(async()=>{
      await saveDraft((items,source)=>{
        for(const p of targetParts) designModel.applyLock(source,p.id,!!p.locked);
        return targetParts;
      },label,{recordHistory:false,restoreBase:{value:entry[key+'Base'],kind:entry[key+'Kind']}});
      to.push(entry);
      pickedNode=null;
      const valid=new Set(targetParts.map(p=>p.id));
      setSelection([...selectedIds].filter(pid=>valid.has(pid)));
    });
  }
  const undoDraft=()=>stepDraftHistory(undoStack,redoStack,'before','已撤回上一步操作。');
  const redoDraft=()=>stepDraftHistory(redoStack,undoStack,'after','已重做操作。');
  function selectAllParts(){
    const items=parts();
    if(busy||!items.length) return;
    trace=false;marqueeMode=false;
    setSelection(items.map(p=>p.id));
    renderControls();renderCanvas();
    show('已全选 '+items.length+' 个部件，可一起拖动、锁定、规整或删除。');
  }

  // 与自动识别的「部件 01」保持同一格式；删过部件后按现有最大序号顺延，避免重号
  function nextName(items){
    let max=items.length;
    for(const item of items){
      const m=/(\d+)\s*$/.exec(item.name||'');
      if(m) max=Math.max(max,Number(m[1]));
    }
    return '部件 '+String(max+1).padStart(2,'0');
  }
  function addShape(shape){
    return task(async()=>{
      const partId=uid();
      await saveDraft((items,source)=>[...items,model.createPart(partId,shape,nextName(items),{
        x:source.width/2,y:source.height/2,width:source.width*.27,height:source.height*.22,angle:0
      },source)],'已添加部件，可拖动位置或设置参数。');
      selectSingle(partId);trace=false;marqueeMode=false;
    });
  }

  $('addRectangle').onclick=()=>void addShape('rectangle');
  $('addEllipse').onclick=()=>void addShape('ellipse');
  $('undoDraft').onclick=()=>void undoDraft();
  $('redoDraft').onclick=()=>void redoDraft();
  $('selectAllParts').onclick=()=>selectAllParts();
  function clearDesignParts(source,ids){
    if(!source.design) return;
    for(const rid of ids){ delete source.design.parts[rid]; delete source.design.locks[rid]; for(const v of Object.values(source.design.views||{})) if(v.outlines) delete v.outlines[rid]; }
  }
  $('marqueeTool').onclick=()=>{ marqueeMode=!marqueeMode; if(marqueeMode){ trace=false; splitMode=false; samPickMode=false; } renderControls(); renderCanvas(); };
  $('tracePart').onclick=()=>{ trace=!trace; if(trace){ marqueeMode=false; splitMode=false; samPickMode=false; } renderControls(); renderCanvas(); };
  $('splitPart').onclick=()=>{ splitMode=!splitMode; if(splitMode){ trace=false; marqueeMode=false; samPickMode=false; show('在选中部件上拖出一条切分线，将其一分为二。'); } renderControls(); renderCanvas(); };
  if($('samPickPart')) $('samPickPart').onclick=()=>{ samPickMode=!samPickMode; if(samPickMode){ trace=false; marqueeMode=false; splitMode=false; show('SAM 2.1 点选分件已开启：在底图上点击任意部件即可精准抠出（Esc 退出）。'); } renderControls(); renderCanvas(); };
  $('mergeParts').onclick=()=>{
    const targets=selectedParts().filter(p=>!isLocked(p));
    if(targets.length<2) return;
    const newId=uid();
    void task(async()=>{
      await saveDraft((items,source)=>{ const res=model.mergeParts(items,targets.map(p=>p.id),newId,source); clearDesignParts(source,res.removedIds); return res.parts; },'已将 '+targets.length+' 个部件合并为「'+targets[0].name+'」（Ctrl+Z 可撤回）。');
      selectSingle(newId);
    });
  };
  $('showReference').onchange=renderCanvas;
  $('triToggle').onchange=()=>{
    triView=$('triToggle').checked;
    if(triView&&sceneCtrl?.isOpen()) sceneCtrl.setOpen(false);
    if(triView&&trace){ trace=false; $('tracePart').setAttribute('aria-pressed','false'); }
    if(triView&&marqueeMode){ marqueeMode=false; $('marqueeTool').setAttribute('aria-pressed','false'); }
    if(triView&&splitMode){ splitMode=false; $('splitPart').setAttribute('aria-pressed','false'); }
    if(triView&&samPickMode){ samPickMode=false; if($('samPickPart')) $('samPickPart').setAttribute('aria-pressed','false'); }
    renderCanvas();renderControls();
  };
  // 按任务折叠右栏：展开「规则推敲」或「调整轮廓形状」时收起其他非核心区，同时顶部当前部件条与底部保存入口保持固定可见
  for(const drawerId of ['partParamsSection','tidyTools','shapeMoreTools','peekSection']){
    const drawer=$(drawerId);
    if(!drawer) continue;
    drawer.addEventListener('toggle',()=>{
      if(!drawer.open) return;
      if(drawerId==='shapeMoreTools'){
        if($('tidyTools')) $('tidyTools').open=false;
        if($('peekSection')) $('peekSection').open=false;
        if($('sceneMore')) $('sceneMore').open=false;
        requestAnimationFrame(()=>drawer.scrollIntoView({behavior:'smooth',block:'nearest'}));
      }else if(drawerId==='tidyTools'){
        if($('shapeMoreTools')) $('shapeMoreTools').open=false;
      }
    });
  }
  $('jumpComparison')?.addEventListener('click',()=>scrollToComparison());
  $('backToCanvas')?.addEventListener('click',()=>{
    window.scrollTo({top:0,behavior:'smooth'});
  });
  $('loadExample').onclick=()=>void task(async()=>{
    await saveDraft((items,source)=>{
      if(items.length) return items;
      const template=[
        ['灯座','rectangle',.50,.82,.43,.10,true],
        ['支架','rectangle',.50,.56,.059,.44,true],
        ['灯罩','ellipse',.50,.28,.47,.27,false]
      ];
      return template.map(([name,shape,x,y,width,height,locked])=>model.createPart(uid(),shape,name,{
        x:x*source.width,y:y*source.height,width:width*source.width,height:height*source.height,angle:0,locked
      },source));
    },'已载入台灯，灯座与支架已锁定。可试着改变灯罩宽度。');
  });
  $('toggleLock').onclick=()=>void task(async()=>{
    const picked=selectedParts();
    if(!picked.length) return;
    const nextLocked=!picked.every(isLocked);
    await saveDraft((items,source)=>{
      let cur=items;
      for(const p of picked){
        designModel.applyLock(source,p.id,nextLocked);
        cur=model.updatePart(cur,p.id,{locked:nextLocked},source);
      }
      return cur;
    },picked.length>1?(nextLocked?'已锁定选中的 '+picked.length+' 个部件。':'已解锁选中的 '+picked.length+' 个部件。')
      :(nextLocked?'已锁定 '+picked[0].name+'。':'已解除 '+picked[0].name+' 的锁定。'));
  });
  // 锁定其余：只留当前选中部件可改（微调最常用的一步）
  $('lockOthers').onclick=()=>void task(async()=>{
    const picked=selectedParts();
    if(!picked.length) return;
    const keep=new Set(picked.map(p=>p.id));
    await saveDraft((items,source)=>{
      for(const item of items) designModel.applyLock(source,item.id,!keep.has(item.id));
      return items.map(item=>({...item,locked:!keep.has(item.id),...(!keep.has(item.id)&&item.confirmed===false?{confirmed:true}:{})}));
    },picked.length>1?'已锁定其余部件，保留选中的 '+picked.length+' 个部件可改。':'已锁定其余部件，只保留「'+picked[0].name+'」可改。');
  });
  // 矢量化底图：兼容线稿与三维渲染图 → 自动识别轮廓 → 规则几何/复合矩形/平滑曲线优化 → 逐个描线部件
  const localSplit=action('只重分选中部件',()=>void task(()=>splitReference(true)));
  $('localSplitSlot').replaceWith(localSplit);
  async function vectorizeReference(){
    return splitReference(false);
  }
  async function fitProduct(pixels,revision){
    if(parts().some(isLocked))throw Error('结构拟合需要全图。已保留锁定件，请用精细拆分或重分选区。');
    show('正在比对产品轮廓、内部接缝与视角…');
    const worker=new Worker('structure-worker.js',{type:'module'});
    let result,timeout;
    try{
      result=await new Promise((resolve,reject)=>{
        timeout=setTimeout(()=>reject(Error('结构拟合超时，请尝试精细拆分。')),25000);
        worker.onerror=()=>reject(Error('结构拟合未能运行，请尝试精细拆分。'));
        worker.onmessage=e=>resolve(e.data);
        worker.postMessage(pixels,[pixels.data.buffer]);
      });
    }finally{ clearTimeout(timeout);worker.terminate(); }
    if(!result)throw Error('结构匹配不足，原稿已保留。请使用纯色背景单品图，或选择精细拆分。');
    const {fit,pixels:preview}=result;
    const dialog=$('fitDialog');
    $('fitTitle').textContent=fit.name+' · '+fit.parts.length+' 个建议部件';
    const layer=$('fitLayer'),canvas=$('fitPreview');
    function paint(overlay){
      canvas.width=overlay?512:720;canvas.height=overlay?512:560;
      canvas.getContext('2d').putImageData(new ImageData(overlay?result.overlay:preview,canvas.width,canvas.height),0,0);
      canvas.setAttribute('aria-label',overlay?'可见部件估计边界':'拟合白模');
      layer.textContent=overlay?'查看白模':'查看原图分件';
      layer.onclick=()=>paint(!overlay);
    }
    paint(false);
    $('fitSummary').textContent='估计视角 '+fit.azimuth+'° / '+fit.elevation+'° · '+fit.colors.filter(Boolean).length+' 件可从原图取色';
    dialog.returnValue='cancel';
    await new Promise(resolve=>{
      dialog.addEventListener('close',resolve,{once:true});
      dialog.showModal();
    });
    layer.onclick=null;
    if(dialog.returnValue!=='apply'){show('已保留原稿。');return}
    if(asset().draft.revision!==revision)throw Error('底稿已变化，请重新拟合。');
    await saveDraft((items,source)=>{
      if(items.some(isLocked))throw Error('已保留锁定件。');
      return fit.parts.map(p=>({
        ...model.createPart(uid(),p.shape,p.name,p,source),
        sampledColor:p.sampledColor||undefined,suggestedName:p.name,structureSource:fit.key,photoBox:p.photoBox
      }));
    },'已采用'+fit.name+'的正视结构，底图已隐藏。可在产品呈现中旋转检查白模。',{register:true});
    selected=null;selectedIds=new Set();
    $('showReference').checked=false;
    orbit.az=-fit.azimuth*Math.PI/180;orbit.el=fit.elevation*Math.PI/180;
  }
  // Compare both assemblies in the same image coordinates. Use the mask only
  // as evidence for the silhouette, never as a replacement for interior edges.
  function silhouetteFit(parts,mask){
    const canvas=document.createElement('canvas');
    canvas.width=mask.width;canvas.height=mask.height;
    const ctx=canvas.getContext('2d');
    for(const part of parts){
      ctx.beginPath();
      for(const p of part.points)ctx.lineTo(p.x,p.y);
      ctx.fill();
    }
    const coverage=ctx.getImageData(0,0,mask.width,mask.height).data;
    let union=0,hit=0;
    for(let i=3;i<coverage.length;i+=4){
      const a=coverage[i]>=128,b=mask.data[i]>=128;
      if(a||b)union++;
      if(a&&b)hit++;
    }
    return hit/Math.max(1,union);
  }
  let samRefSheetCache={key:'',dataUrl:''};
  async function renderReferenceSheet(source,ref){
    const url=await cachedUrl(ref.blobId);
    if(!url) throw new Error('底图读取失败，请回到草图重新进入微调。');
    const image=await new Promise((resolve,reject)=>{
      const node=new Image();
      node.onload=()=>resolve(node);
      node.onerror=()=>reject(new Error('底图解码失败，请重新转线稿。'));
      node.src=url;
    });
    const sheet=document.createElement('canvas');
    sheet.width=source.width;sheet.height=source.height;
    const context=sheet.getContext('2d');
    const natW=image.naturalWidth||sheet.width,natH=image.naturalHeight||sheet.height;
    const fit=Math.min(sheet.width/natW,sheet.height/natH);
    const dw=natW*fit,dh=natH*fit;
    const dx=(sheet.width-dw)/2,dy=(sheet.height-dh)/2;
    context.imageSmoothingQuality='high';
    context.drawImage(image,dx,dy,dw,dh);
    return sheet;
  }
  async function sam2AutoSplit(sheet,maskDataUrl,vecOpts){
    if(typeof location==='undefined'||typeof fetch!=='function'||!['localhost','127.0.0.1','[::1]'].includes(location.hostname)) return null;
    const res=await fetch('/api/sam2/auto',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({
        image:sheet.toDataURL('image/png'),
        ...(maskDataUrl?{mask:maskDataUrl}:{}),
        granularity:vecOpts?.granularity||'standard',
        maxParts:vecOpts?.maxParts||16,
        minArea:vecOpts?.minArea||200
      }),
      signal:AbortSignal.timeout(45000)
    }).catch(()=>null);
    if(!res||!res.ok) return null;
    const data=await res.json().catch(()=>null);
    if(!Array.isArray(data?.parts)||data.parts.length<2) return null;
    const layout=vectorize.parseLayout(data.parts,sheet.width,sheet.height,{maxParts:vecOpts?.maxParts||16,alignSymmetry:false});
    for(const part of layout.parts){
      if(part.sampledColor) continue;
      const hit=data.parts.find(src=>src?.sampledColor&&src.bounds&&part.bounds&&vectorize.boxIou(src.bounds,part.bounds)>.75);
      if(hit) part.sampledColor=hit.sampledColor;
    }
    return {mode:'render',parts:layout.parts,layout,assist:'本机 SAM 2.1'+(maskDataUrl?' + BiRefNet':'')+' 语义分件（'+data.elapsedMs+'ms）'};
  }
  async function sam2PickAt(point){
    const cur=asset(),ref=cur?.draft?.reference;
    if(!cur||!ref) return;
    busy=true; renderControls();
    show('SAM 2.1 正在识别点击位置的部件轮廓…');
    try{
      const cacheKey=ref.blobId+'|'+cur.width+'x'+cur.height;
      let dataUrl=samRefSheetCache.key===cacheKey?samRefSheetCache.dataUrl:'';
      if(!dataUrl){
        const sheet=await renderReferenceSheet(cur,ref);
        dataUrl=sheet.toDataURL('image/png');
        samRefSheetCache={key:cacheKey,dataUrl};
      }
      const res=await fetch('/api/sam2/point',{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({image:dataUrl,points:[[point.x,point.y]],labels:[1],preferSmall:true}),
        signal:AbortSignal.timeout(60000)
      });
      if(!res.ok) throw new Error('SAM 2.1 服务暂不可用（HTTP '+res.status+'）');
      const data=await res.json();
      if(!data?.part?.points?.length) throw new Error('未在该位置识别到有效部件，请点在部件内部重试。');
      const newId=uid();
      const name='点选部件 '+(parts().length+1);
      const traced=model.tracePart(newId,name,data.part.points,cur,{preSimplified:true});
      traced.confirmed=true;
      if(data.part.sampledColor) traced.sampledColor=data.part.sampledColor;
      // 自动识别宿主父部件并设置前后层深，确保点选的子件在 Sculta 3D 预览中自然浮于宿主表面
      const pickedCenter=data.part.centroid||{x:traced.x,y:traced.y};
      const pickedArea=data.part.area||(traced.width*traced.height);
      const host=parts()
        .filter(p=>p.width*p.height>pickedArea*1.35&&vectorize.pointInPolygon(pickedCenter,model.polygon(p)))
        .sort((a,b)=>a.width*a.height-b.width*b.height)[0];
      if(host){
        traced.parentId=host.id;
        traced.depthLayer=(host.depthLayer||0)+1;
      }
      await saveDraft(items=>items.concat(traced),'已用 SAM 2.1 精准抠出「'+name+'」（'+(data.elapsedMs||0)+'ms，Ctrl+Z 可撤回）。');
      selectSingle(newId);
    }catch(err){
      show(err?.message||'SAM 2.1 点选分件失败。',true);
    }finally{
      busy=false; renderControls(); renderCanvas();
    }
  }
  async function photoSplit(sheet,pixels,detect,vecOpts,refId){
    const endpoint='http://127.0.0.1:8188';
    const {width,height}=sheet;
    const baseline=await detect(pixels.data);
    if(baseline.mode!=='render'||typeof location==='undefined'||
      !['localhost','127.0.0.1','[::1]'].includes(location.hostname))return baseline;
    const mode=vectorize.detectImageMode(pixels.data,width,height,{useAlphaBackground:true});
    if(mode.alphaBackground||!mode.shaded)return baseline;
    let maskDataUrl='', masked=null;
    if(window.WuyingComfy?.runImageTool){
      try{
        show('本机 BiRefNet 正在核对主体边缘与背景…');
        const input=document.createElement('canvas'),scale=Math.min(1,1024/Math.max(width,height));
        input.width=Math.max(1,Math.round(width*scale));input.height=Math.max(1,Math.round(height*scale));
        input.getContext('2d').drawImage(sheet,0,0,input.width,input.height);
        const sourceImage=await new Promise(resolve=>input.toBlob(resolve));
        const {blob}=await window.WuyingComfy.runImageTool({kind:'cutout',endpoint,sourceImage,
          slot:'shape-mask-'+crypto.randomUUID(),signal:AbortSignal.timeout(25000)});
        const image=await createImageBitmap(blob);
        const ctx=input.getContext('2d');
        try{
          if(image.width!==input.width||image.height!==input.height)throw Error('蒙版尺寸不符');
          input.width=width;input.height=height;
          ctx.drawImage(image,0,0,width,height);
        }finally{image.close()}
        masked=ctx.getImageData(0,0,width,height);
        let count=0;
        for(let i=0;i<masked.data.length;i+=4){
          for(let j=i;j<i+3;j++)masked.data[j]=pixels.data[j];
          if(masked.data[i+3]>=128)count++;
        }
        if(count>=width*height*.035&&count<=width*height*.94){
          maskDataUrl=input.toDataURL('image/png');
          photoForeground={id:refId,blob};
        }
        else masked=null;
      }catch{masked=null;}
    }
    show('本机 SAM 2.1 正在进行像素级语义分件…');
    const samResult=await sam2AutoSplit(sheet,maskDataUrl,vecOpts).catch(()=>null);
    if(samResult){
      if(!masked){
        // A frame-filling region in a studio shot is usually the floor or background.
        const background=samResult.parts.some(({bounds:b})=>b.width>=width*.98&&b.height>=height*.85);
        if(!background)return samResult;
      }else{
        const score=silhouetteFit(samResult.parts,masked);
        const original=silhouetteFit(baseline.parts,masked);
        if(score>.65&&score>=original-.055)return samResult;
      }
    }
    if(masked){
      try{
        let count=0;
        for(let i=3;i<masked.data.length;i+=4)if(masked.data[i]>=128)count++;
        const candidate=await detect(masked.data);
        const before=silhouetteFit(baseline.parts,masked),after=silhouetteFit(candidate.parts,masked);
        const keepDetails=baseline.parts.every(p=>p.area>count*.12||
          masked.data[(Math.floor(p.centroid.y)*width+Math.floor(p.centroid.x))*4+3]<128||
          candidate.parts.some(q=>vectorize.boxIou(p.bounds,q.bounds)>.45));
        const use=candidate.mode==='render'&&after>.68&&after>before+.008&&
          (keepDetails||before<.6&&after>before+.18)&&candidate.parts.length<=baseline.parts.length+4;
        return {...(use?candidate:baseline),assist:use?'本机 BiRefNet 辅助分件':'BiRefNet 核对后保留原图分件'};
      }catch{}
    }
    return {...baseline,retryMask:!masked,assist:'已用原图分件'};
  }
  const splitCache=new Map();
  async function detectReference(source,ref,granularity,local,targets){
    const url=await cachedUrl(ref.blobId);
    if(!url) throw new Error('底图读取失败，请回到草图重新进入微调。');
    const image=await new Promise((resolve,reject)=>{
      const node=new Image();
      node.onload=()=>resolve(node);
      node.onerror=()=>reject(new Error('底图解码失败，请重新转线稿。'));
      node.src=url;
    });
    const sheet=document.createElement('canvas');
    sheet.width=source.width;sheet.height=source.height;
    const context=sheet.getContext('2d');
    // 与 #shapeReference 的 CSS `object-fit: contain` 严格对齐：等比居中绘制，避免非同画幅参考图被拉伸导致部件位置整体偏移
    const natW=image.naturalWidth||sheet.width,natH=image.naturalHeight||sheet.height;
    const fit=Math.min(sheet.width/natW,sheet.height/natH);
    const dw=natW*fit,dh=natH*fit;
    const dx=(sheet.width-dw)/2,dy=(sheet.height-dh)/2;
    context.imageSmoothingQuality='high';
    context.drawImage(image,dx,dy,dw,dh);
    if(local){
      context.globalCompositeOperation='destination-in';
      context.beginPath();
      for(const part of targets){
        const points=model.polygon(part);
        context.moveTo(points[0].x,points[0].y);
        for(const point of points.slice(1)) context.lineTo(point.x,point.y);
        context.closePath();
      }
      context.fill();
      context.globalCompositeOperation='destination-over';
      context.fillStyle='#fff';
      context.fillRect(0,0,sheet.width,sheet.height);
    }
    const pixels=context.getImageData(0,0,sheet.width,sheet.height);
    if(granularity==='structure')return fitProduct(pixels,source.draft.revision);
    const maxParts=granularity==='coarse'?8:granularity==='fine'?22:16;
    const fine=granularity==='fine';
    const minAreaFactor=granularity==='coarse'?0.0018:fine?0.00016:0.00065;
    const area=local?targets.reduce((total,part)=>total+part.width*part.height,0):sheet.width*sheet.height;
    const vecOpts={minPixels:Math.max(8,Math.round(area/(fine?24000:9000))),minArea:Math.max(24,area*minAreaFactor),maxParts,granularity};
    const detect=data=>window.WuyingCompute?.detectFromImage
      ? window.WuyingCompute.detectFromImage(data,sheet.width,sheet.height,vecOpts)
      : vectorize.detectFromImage(data,sheet.width,sheet.height,vecOpts);
    return local?detect(pixels.data):photoSplit(sheet,pixels,detect,vecOpts,ref.blobId);
  }
  async function splitReference(local){
    const targets=local?selectedParts():[];
    if(local&&(!targets.length||targets.some(isLocked))) throw new Error('请只选择未锁定的部件。');
    const targetIds=new Set(targets.map(part=>part.id));
    const granularity=$('splitGranularity')?.value||'standard';
    if(local&&granularity==='structure') throw Error('结构拟合仅支持整张单品图。');
    if(local&&targets.length===2&&granularity==='coarse'){
      const [rail,lip]=targets.sort((first,second)=>second.width-first.width);
      if(model.isDecorativeLip(rail,lip)){
        await saveDraft((items,source)=>joinLip(items,rail,lip,source),'已将内部装饰线两侧合为一个部件，可撤回。');
        selectSingle(rail.id);
        return;
      }
    }
    const ref=asset()?.draft?.reference;
    if(!ref) throw new Error('这份草稿没有底图：先回到草图阶段转线稿或选中实时造型，再进入微调。');
    const source=asset(),revision=source.draft.revision;
    const key=JSON.stringify([ref.blobId,source.width,source.height,granularity]);
    if(granularity==='structure')return detectReference(source,ref,granularity,local,targets);
    // Blob IDs refer to immutable artwork. Reapply current locks and names on every run.
    // Local masks depend on edited paths and must always be evaluated afresh.
    let detected=local?null:splitCache.get(key);
    if(!detected){
      detected=await detectReference(source,ref,granularity,local,targets);
      if(!local&&!detected.retryMask&&detected.parts.length){
        if(splitCache.size>=3)splitCache.delete(splitCache.keys().next().value);
        splitCache.set(key,structuredClone(detected));
      }
    }else detected=structuredClone(detected);
    if(asset().draft.revision!==revision||asset().draft.reference?.blobId!==ref.blobId)
      throw Error('识别期间底图或部件有更新，请重新分件。');
    const found=detected.parts;
    if(!found.length&&detected.reason==='open-stroke') throw new Error('只识别到一条没有闭合的线，无法当作部件轮廓。请把轮廓画闭合（首尾相接），或用「描轮廓」「矩形」手动添加部件。');
    if(!found.length) throw new Error('底图里没找到可拆分的清晰轮廓，可用「点选分件」或「描轮廓」手动添加部件。');
    let created=0, curvedCount=0, insetCount=0, keptLocked=0, totalAfter=0;
    const modeLabel=detected.mode==='render'?'三维轮廓分件':'线稿轮廓分件';
    const granLabel=granularity==='coarse'?'粗分':granularity==='fine'?'精细':'标准';
    const boxIouFn=vectorize.boxIou||((a,b)=>{
      const x0=Math.max(a.x,b.x),y0=Math.max(a.y,b.y);
      const x1=Math.min(a.x+a.width,b.x+b.width),y1=Math.min(a.y+a.height,b.y+b.height);
      if(x1<=x0||y1<=y0) return 0;
      const inter=(x1-x0)*(y1-y0),union=a.width*a.height+b.width*b.height-inter;
      return union>0?inter/union:0;
    });
    await saveDraft((items,source0)=>{
      if(source0?.draft?.reference&&(!local||!source0.draft.reference.sourceKind)){
        source0.draft.reference={...source0.draft.reference,sourceKind:detected.mode==='render'?'oblique-render':'ortho-sketch'};
      }
      // 保留已锁定的部件，替换旧的未锁定部件，并跳过与已锁部件高度重叠的候选，避免反复拆分重叠
      const locked=items.filter(item=>isLocked(item)||local&&!targetIds.has(item.id));
      keptLocked=locked.length;
      const previous=items.filter(item=>!locked.includes(item)).map(part=>({part,bounds:model.outlineBounds(part)}));
      const lockedBoxes=locked.map(item=>model.outlineBounds(item));
      const lockedScores=locked.map(()=>0);
      const assemblyParts=[...locked];
      const layouts=locked.map(part=>({depthLayer:part.depthLayer}));
      const candidateToPart=new Map();
      for(let idx=0;idx<found.length;idx++){
        const candidate=found[idx];
        let match=-1,bestOverlap=0.58;
        if(candidate.bounds){
          for(let i=0;i<lockedBoxes.length;i++){
            const overlap=boxIouFn(lockedBoxes[i],candidate.bounds);
            if(overlap>=bestOverlap){ match=i; bestOverlap=overlap; }
          }
        }
        if(match>=0){
          // 复用已锁定部件的索引，使新识别的内嵌件仍能定位到已有的父部件。
          candidateToPart.set(idx,match);
          if(bestOverlap>lockedScores[match]){
            lockedScores[match]=bestOverlap;
            layouts[match]={...candidate.layout,depthLayer:locked[match].depthLayer??candidate.layout?.depthLayer};
          }
          continue;
        }
        try {
          // 重识别会把锁定件排在前面，不能再用数组长度推算编号。
          const used=new Set(assemblyParts.map(p=>Number(/(\d+)\s*$/.exec(p.name||'')?.[1])));
          let number=1;
          while(used.has(number)) number++;
          const seq=String(number).padStart(2,'0');
          const label=vectorize.suggestPartName(candidate,seq);
          const traced=model.tracePart(uid(),label,candidate.points,source0,{preSimplified:true});
          let chosen=traced;
          // 仅对内嵌部件或孤立无接触拼接的部件自动尝试规整，避免标准几何体替换破坏相邻部件严丝合缝的共享边界
          const canAutoRegularize=(candidate.layout?.depthLayer||0)>0||!(candidate.layout?.connections?.length);
          if(canAutoRegularize&&!candidate.radial){
            const fit=model.regularize(traced,source0,{preserveOutline:true});
            const origBox=model.outlineBounds(traced);
            const accept=fit.ok && (fit.target==='compound' ? fit.score>=.78 : fit.score>=.85);
            if(accept){
              // 位置偏差守卫：仅当规整为标准几何体且包围盒 IoU ≥ 0.86 时采纳；其余保持精准贴合轮廓线的锐利多边形
              const fitBox=model.outlineBounds(fit.part);
              if(boxIouFn(origBox,fitBox)>=0.86){
                chosen=fit.part;
              }
            }
          }
          if((candidate.layout?.depthLayer||0)>0) insetCount++;
          if(candidate.sampledColor&&!chosen.color) chosen.sampledColor=candidate.sampledColor;
          candidateToPart.set(idx,assemblyParts.length);
          const old=vectorize.matchNamedPart(candidate,previous);
          if(old){
            chosen.id=old.id;
            if(old.manualName||(!old.suggestedName&&!/^部件\s*\d+/.test(old.name))){
              chosen.name=old.name;
              chosen.manualName=true;
            }
            chosen.color=old.color;
            chosen.material=old.material;
            if(old.surface)Object.assign(chosen,{surface:old.surface,wall:old.wall});
          }
          assemblyParts.push({...chosen,suggestedName:label,confirmed:false});
          layouts.push(candidate.layout||{});
          created++;
        }
        catch{ /* 轮廓不闭合或过于复杂：跳过，不打断其余部件 */ }
      }
      if(!created&&candidateToPart.size===found.length)throw new Error('识别结果与锁定部件重合，已保留原有部件。');
      if(!created) throw new Error('识别到的轮廓不够闭合，可切换到「精细拆分」或先整理线稿再试。');
      // 重映射 parentIndex / symmetricPair / attachTo 到新数组索引，再统一执行 3D 体积比例与空间装配求解
      const mappedLayouts=layouts.map(lay=>{
        const remap=index=>candidateToPart.get(index)??-1;
        return {
          ...lay,
          parentIndex:remap(lay.parentIndex),
          overlapParentIndex:remap(lay.overlapParentIndex),
          attachTo:remap(lay.attachTo),
          symmetricPair:remap(lay.symmetricPair)
        };
      });
      let result=model.harmonizeStructure
        ? model.harmonizeStructure(assemblyParts,mappedLayouts,source0,{fixedPartCount:locked.length})
        : assemblyParts;
      for(const [index,partIndex] of candidateToPart){
        const profile=found[index].radial;
        if(partIndex<locked.length)continue;
        if(found[index].strap&&result[partIndex])result[partIndex].depth=Math.max(4,found[index].bounds.width*.065);
        if(!profile)continue;
        const part=result[partIndex],rim=profile.role==='外环',hub=profile.role==='轮毂';
        if(!part)continue;
        Object.assign(part,{z:0,depthLayer:0,parentId:undefined,
          depth:Math.max(4,Math.round(profile.diameter*(rim?.15:hub?.25:.045)))});
        if(rim||hub)part.surface=rim?'ring':'disc';
        if(rim)part.wall=Math.max(5,Math.min(35,profile.wall));
      }
      if(!local&&granularity!=='fine'&&detected.mode!=='render'){
        for(const rail of result.slice(locked.length)){
          if(!result.includes(rail)) continue;
          const lip=result.slice(locked.length).find(part=>part.height<=rail.height*.5&&model.isDecorativeLip(rail,part));
          if(!lip||result.some(part=>part.parentId===lip.id)) continue;
          result=joinLip(result,rail,lip,source0);
          created--;
        }
      }
      totalAfter=result.length;
      return result;
    },()=>(detected.assist?detected.assist+'。':'')+'已按'+modeLabel+'（'+granLabel+'）解析并拆分为 '+created+' 个建议部件'
      +(insetCount?'（含 '+insetCount+' 个内嵌层级部件）':'')
      +(keptLocked?'，另保留 '+keptLocked+' 个'+(local?'未参与识别的':'已锁定')+'部件，共 '+totalAfter+' 个':'')
      +'，锁定或微调即自动确认。',{register:!local});
    if(created){ selected=null; selectedIds=new Set(); }
  }
  function joinLip(items,rail,lip,source){
    const {parts,merged}=model.mergeParts(items,[rail.id,lip.id],rail.id,source);
    Object.assign(merged,{name:rail.name,manualName:rail.manualName,color:rail.color,material:rail.material,
      suggestedName:rail.suggestedName,confirmed:rail.confirmed,z:rail.z,depth:rail.depth,
      parentId:rail.parentId,depthLayer:rail.depthLayer});
    return parts;
  }
  $('vectorize').onclick=()=>void task(vectorizeReference);
  $('splitGranularity').onchange=()=>{
    if($('splitGranularity').value==='structure'){void task(vectorizeReference);return}
    if(selectedParts().length) show('只选未锁定部件后可重分选区。重分全部未锁部件会影响选区外的部件。');
    else if(asset()?.draft?.reference&&!busy) void task(vectorizeReference);
  };
  function removeSelectedParts(){
    const picked=selectedParts().filter(p=>!isLocked(p));
    if(!picked.length) return;
    const removeSet=new Set(picked.map(p=>p.id));
    const firstIndex=parts().findIndex(item=>removeSet.has(item.id));
    return task(async()=>{
      await saveDraft((items,source)=>{
        let remaining=items;
        for(const p of picked){
          remaining=model.removePart(remaining,p.id);
          if(source.design){
            delete source.design.parts[p.id];delete source.design.locks[p.id];
            for(const view of Object.values(source.design.views||{})) if(view.outlines) delete view.outlines[p.id];
          }
        }
        if(source.design){
          const span=model.depthSpan(remaining);
          source.design.bounds.depth=span.max-span.min;
        }
        return remaining;
      },picked.length>1?'已删除 '+picked.length+' 个选中部件（Ctrl+Z 可撤回）。':'已删除 '+picked[0].name+'。');
      pickedNode=null;
      const fallback=parts()[Math.min(firstIndex,parts().length-1)]?.id||null;
      selectSingle(fallback);
    });
  }
  $('removePart').onclick=()=>void removeSelectedParts();
  function readPartPatch(){
    const patch=Object.fromEntries(Object.entries(fields).map(([key,control])=>[key,key==='name'?control.value:control.valueAsNumber]));
    patch.color=finishColor.value;
    patch.z=$('partZ').valueAsNumber;
    patch.surface=$('partSurface').value;
    if(['frame','ring'].includes(patch.surface))patch.wall=$('partWall').valueAsNumber;
    patch.material=finishMaterial.value.trim();
    return patch;
  }
  $('partForm').addEventListener('input',event=>{
    const part=active();
    if(!part||busy||isLocked(part)||selectedIds.size!==1||event.target===$('partScale'))return;
    if(event.target===$('partSurface'))syncSurface();
    formDirty=true;
    formPreview=null;
    const guide=$('partGuide');
    guide.querySelector('button').textContent='保存并去确认机位';
    try{
      formPreview=model.updatePart(parts(),part.id,readPartPatch(),asset()).find(p=>p.id===part.id);
      guide.querySelector('p').textContent='正在预览修改，切换部件前请保存。';
    }catch(error){
      guide.querySelector('p').textContent=error.message;
    }
    renderCanvas();
  });
  function commitPartForm(){
    const part=active(),patch=readPartPatch();
    let updatedName=part.name;
    return saveDraft((items,source)=>{
      const next=model.updatePart(items,part.id,patch,source);
      updatedName=next.find(item=>item.id===part.id)?.name||part.name;
      return next;
    },()=>'已更新 '+updatedName+' 的参数。');
  }
  $('partForm').onsubmit=event=>{
    event.preventDefault();
    if(!active()||isLocked(active())||selectedIds.size!==1)return;
    void task(commitPartForm);
  };
  $('variantField').onchange=()=>{
    $('variantAmountLabel').firstElementChild.textContent=$('variantField').value==='angle'?'幅度（°）':'幅度（%）';
  };

  // ── 规整化：描线吸附标准几何，产物仍是可拖节点 ──
  const tidyNames={circle:'圆',ellipse:'椭圆',rectangle:'矩形',rounded:'圆角矩形',compound:'复合矩形',curve:'平滑曲线'};
  function syncTidy(){
    const part=active(), picked=selectedParts();
    const hint=$('tidyHint'),suggest=$('tidySuggest');
    const buttons=[...document.querySelectorAll('[data-tidy]')];
    const unlockedPolys=picked.filter(p=>!isLocked(p)&&p.shape==='polygon');
    const editable=unlockedPolys.length>0;
    for(const button of buttons) button.disabled=!editable;
    suggest.disabled=!editable;
    if(picked.length>1){
      suggest.hidden=false;
      suggest.textContent='批量按建议规整 ('+unlockedPolys.length+')';
      hint.textContent=unlockedPolys.length?'将对选中的 '+unlockedPolys.length+' 个未锁定描线部件批量规整（Ctrl+Z 可撤回）。':'选中的部件均已锁定或已是标准形。';
      return;
    }
    if(!part){hint.textContent='先选中一个部件。';suggest.hidden=false;suggest.textContent='按建议规整';return;}
    if(isLocked(part)){hint.textContent='部件已锁定，先解除锁定再规整。';suggest.hidden=false;suggest.textContent='按建议规整';return;}
    if(part.shape!=='polygon'){
      hint.textContent='已经是标准'+model.shapeNames[part.shape]+'，拖节点或用参数微调即可。';
      suggest.hidden=false;suggest.textContent='按建议规整';return;
    }
    const info=model.describeOutline(part);
    if(!info){hint.textContent='这个部件没有可规整的轮廓。';return;}
    const {suggestion}=info;
    suggest.hidden=!suggestion.target;
    suggest.textContent=suggestion.target
      ?'建议规整为'+tidyNames[suggestion.target]+'（形状拟合度 '+Math.round(suggestion.score*100)+'%）'
      :'轮廓更接近自由造型';
    hint.textContent=suggestion.target
      ?'吸附成'+tidyNames[suggestion.target]+'后仍是可拖节点，随时能改回局部形状。'
      :'自由造型不会被强行掰圆；需要的话在下面手动选一个标准形。';
  }
  function applyTidy(target){
    const picked=selectedParts().filter(p=>!isLocked(p)&&p.shape==='polygon');
    if(!picked.length||busy) return;
    if(picked.length>1){
      let count=0;
      void task(()=>saveDraft((items,source)=>{
        let cur=items;
        for(const p of picked){
          try{
            const res=model.regularize(p,source,target?{target}:{});
            if(res.ok){
              cur=model.updatePart(cur,p.id,{
                x:res.part.x,y:res.part.y,width:res.part.width,height:res.part.height,
                angle:0,points:res.part.points},source);
              count++;
            }
          }catch{}
        }
        if(!count) throw new Error('选中的部件没有可规整的轮廓。');
        return cur;
      },()=>'已批量规整 '+count+' 个部件（Ctrl+Z 可撤回）。'));
      return;
    }
    const part=picked[0];
    let result;
    try{ result=model.regularize(part,asset(),target?{target}:{}); }
    catch(error){show(error.message,true);return;}
    if(!result.ok){show(result.message||'这个轮廓暂时无法规整。',true);return;}
    if(!target&&!result.changed){show('这个部件已经是所选标准形了。');return;}
    const label=tidyNames[result.target]||'标准形';
    void task(()=>saveDraft((items,source)=>model.updatePart(items,part.id,{
      x:result.part.x,y:result.part.y,width:result.part.width,height:result.part.height,
      angle:0,points:result.part.points},source),'已规整为'+label+'，节点仍可拖动微调。'));
  }
  $('tidySuggest').onclick=()=>applyTidy(null);
  for(const button of document.querySelectorAll('[data-tidy]')) button.onclick=()=>applyTidy(button.dataset.tidy);

  function childPosition(current,source,index){
    const x=source.x+320;
    let y=source.y+index*255;
    const occupied=[...Object.values(current.assets),...Object.values(current.blocks)];
    while(occupied.some(node=>Math.abs(node.x-x)<240&&Math.abs(node.y-y)<224)) y+=255;
    return {x,y};
  }
  $('variantForm').onsubmit=event=>{
    event.preventDefault();
    const part=active(), revision=asset().draft.revision, key=$('variantField').value, amount=$('variantAmount').valueAsNumber;
    if(!part||isLocked(part)) return;
    void task(async()=>{
      let count=0,lineage,createdIds=[];
      try{
        doc=await store.change(current=>{
          const parent=liveAsset(current,revision);
          lineage=model.snapshot(parent);
          const list=model.variants(parent.draft.parts,part.id,key,amount,parent);
          count=list.length;
          list.forEach((candidate,index)=>{
            const id=uid(),time=Date.now(), reference=parent.draft.reference;
            createdIds.push(id);
            current.assets[id]={id,name:part.name+' · '+candidate.label,...childPosition(current,parent,index),
              width:parent.width,height:parent.height,layers:[],createdAt:time,updatedAt:time,
              draft:{revision:uid(),parts:candidate.parts,lineage,productBase:parent.draft.productBase,...(reference?{reference}:{})}};
          });
        });
      }catch(error){doc=await store.read();throw error;}
      comparison=lineage;
      freshVersionIds=new Set(createdIds);
      show('已生成 '+count+' 个可编辑候选。只有 '+part.name+' 的'+model.labels[key]+'发生变化，已定位到下方部件对照。');
      requestAnimationFrame(()=>requestAnimationFrame(()=>scrollToComparison(createdIds)));
    });
  };
  async function adoptVersion(entryId){
    await task(async()=>{
      doc=await store.change(current=>{
        const picked=current.assets[entryId], group=picked?.draft?.lineage;
        if(!group) throw new Error('该候选已不存在。');
        for(const item of Object.values(current.assets)){
          const parent=item.draft?.lineage;
          if(parent?.parentId===group.parentId&&parent.revision===group.revision) item.adopted=item.id===entryId;
        }
      });
      show('已采用该候选。它仍是可以继续编辑的独立草稿。');
    });
  }

  $('exportComparison').onclick=()=>{
    const data=family();
    if(!data) return;
    const output={project:project.name,baseline:data.root,
      versions:data.items.map(item=>({id:item.id,name:item.name,createdAt:item.createdAt,adopted:!!item.adopted,
        changes:model.diff(data.root.parts,item.draft.parts),parts:item.draft.parts}))};
    const url=URL.createObjectURL(new Blob([JSON.stringify(output,null,2)],{type:'application/json'}));
    const anchor=element('a');anchor.download='物映-部件对照.json';anchor.href=url;
    document.body.append(anchor);anchor.click();anchor.remove();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  };

  function canvasPoint(event){
    const p=canvas.createSVGPoint();p.x=event.clientX;p.y=event.clientY;
    const point=p.matrixTransform(canvas.getScreenCTM().inverse());
    const limit=gesture?.layout||(triView?triLayout():asset());
    return {x:Math.min(limit.width,Math.max(0,point.x)),y:Math.min(limit.height,Math.max(0,point.y))};
  }
  function commitNodes(part,result,message){
    if(!result.ok){show('轮廓必须闭合、至少有三个节点且不自交。',true);return;}
    void task(()=>saveDraft((items,source)=>model.updatePart(items,part.id,{points:result.part.points},source),message));
  }
  function insertAt(event){
    const part=active();
    if(busy||trace||triView||part?.shape!=='polygon'||isLocked(part)) return;
    const hit=model.nearestSegment(part,canvasPoint(event));
    if(hit.distance*canvas.getScreenCTM().a>10||hit.t<.002||hit.t>.998) return;
    const result=model.editNode(part,hit.index,'insert',hit.t);
    if(result.ok) pickedNode={id:part.id,index:hit.index+1};
    commitNodes(part,result,'已在线段上添加节点。');
    return true;
  }
  function setFocusCanvas(next){
    const on=typeof next==='boolean'?next:document.body.dataset.focusCanvas!=='true', btn=$('shapeFocusToggle');
    document.body.dataset.focusCanvas=String(on);
    if(btn){btn.setAttribute('aria-pressed',String(on));btn.textContent=on?'展开面板':'纯净画布';}
    requestAnimationFrame(()=>renderCanvas());
  }
  $('shapeFocusToggle')?.addEventListener('click',()=>setFocusCanvas());

  document.addEventListener('keydown',event=>{
    if(busy||gesture) return;
    const tag=document.activeElement?.tagName;
    if(tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT'||document.activeElement?.isContentEditable) return;
    if(event.code==='KeyF'&&event.shiftKey&&!event.repeat&&!event.ctrlKey&&!event.metaKey&&!event.altKey&&!event.target.closest('dialog')){event.preventDefault();setFocusCanvas();return;}
    const mod=event.ctrlKey||event.metaKey;
    if(mod&&event.key.toLowerCase()==='z'){
      event.preventDefault();
      if(event.shiftKey) void redoDraft(); else void undoDraft();
      return;
    }
    if(mod&&event.key.toLowerCase()==='y'){
      event.preventDefault();
      void redoDraft();
      return;
    }
    if(mod&&event.key.toLowerCase()==='a'){
      event.preventDefault();
      selectAllParts();
      return;
    }
    if(event.key==='Escape'&&marqueeMode){
      marqueeMode=false;renderControls();renderCanvas();
      return;
    }
    if((event.key==='Delete'||event.key==='Backspace')&&!triView&&!trace){
      const part=active();
      if(part&&!isLocked(part)&&pickedNode?.id===part.id&&selectedIds.size<=1){
        event.preventDefault();
        const result=model.editNode(part,pickedNode.index,'delete');
        if(result.ok) pickedNode=null;
        commitNodes(part,result,'已删除选中节点。');
      }else if(selectedParts().some(p=>!isLocked(p))){
        event.preventDefault();
        void removeSelectedParts();
      }
    }
  });
  $('scaleApply').onclick=()=>void task(()=>{
    const part=active(),scale=$('partScale').valueAsNumber/100;
    if(!part||!Number.isFinite(scale)||scale<=0) throw new Error('请填写正的缩放比例。');
    return saveDraft((items,source)=>model.updatePart(items,part.id,{width:part.width*scale,height:part.height*scale,depth:part.depth*scale},source),'已按比例缩放部件。');
  });
  let lastPress=null;
  canvas.onpointerdown=event=>{
    if(event.button!==0||busy||gesture) return;
    const layout=triView?triLayout():null;
    const start=canvasPoint(event);
    const previous=lastPress;
    lastPress={x:event.clientX,y:event.clientY,time:event.timeStamp,id:selected};
    if(!trace&&!layout&&!event.target.closest('[data-node],[data-scale]')&&previous?.id===selected&&
       event.timeStamp-previous.time<450&&Math.hypot(previous.x-event.clientX,previous.y-event.clientY)<5&&insertAt(event)){
      lastPress=null;canvas.focus({preventScroll:true});return;
    }
    if(samPickMode&&!layout){
      void sam2PickAt(start);
      return;
    }
    if(event.target.dataset.scale&&!layout&&!marqueeMode){
      const part=active();
      if(!part||isLocked(part)) return;
      gesture={id:event.pointerId,kind:'scale',sx:Number(event.target.dataset.sx),sy:Number(event.target.dataset.sy),start,source:part,part};
    }else if(splitMode&&!layout){
      const part=active();
      if(part&&!isLocked(part)) gesture={id:event.pointerId,kind:'split',start,current:start,source:part};
    }else if(trace&&!layout){
      gesture={id:event.pointerId,points:[start]};
    }else if(marqueeMode&&!layout){
      gesture={id:event.pointerId,kind:'marquee',start,current:start,additive:event.shiftKey};
    }else{
      const nodeEl=event.target.closest('[data-node]');
      if(nodeEl){
        // P2 节点拖动：描线部件的锚点，未锁定时才可拖
        const part=parts().find(item=>item.id===nodeEl.dataset.part);
        if(part&&!isLocked(part)&&part.shape==='polygon'){
          pickedNode={id:part.id,index:Number(nodeEl.dataset.node)};
          canvas.focus({preventScroll:true});
          selectSingle(part.id);renderControls();
          gesture={id:event.pointerId,control:nodeEl.dataset.control,kind:'node',index:Number(nodeEl.dataset.node),source:part,part,layout:null,invalid:false};
        }
      }else{
      const handle=event.target.closest('[data-handle]');
      if(handle){
        const part=parts().find(item=>item.id===handle.dataset.part);
        if(part&&!isLocked(part)){
          selectSingle(part.id);renderControls();
          gesture={id:event.pointerId,kind:'depth',mode:handle.dataset.handle==='depth-side'?'side':'top',
            start,source:part,part,layout};
        }
      }else{
        const part=parts().find(item=>item.id===event.target.closest('[data-part]')?.dataset.part);
        if(!part){
          // 空白处拖动自动发起框选
          if(!layout) gesture={id:event.pointerId,kind:'marquee',start,current:start,additive:event.shiftKey};
          else return;
        }else if(event.shiftKey){
          const next=new Set(selectedIds);
          if(next.has(part.id)) next.delete(part.id); else next.add(part.id);
          setSelection(next,next.has(part.id)?part.id:null);
          renderControls();
        }else{
          if(!isSelected(part.id)) selectSingle(part.id);
          else selected=part.id;
          renderControls();
          const movers=selectedParts().filter(p=>!isLocked(p));
          if(!layout&&movers.length>1){
            gesture={id:event.pointerId,kind:'move-multi',start,sources:movers,movedMap:new Map(movers.map(p=>[p.id,p])),dx:0,dy:0};
          }else if(!isLocked(part)){
            if(!layout) gesture={id:event.pointerId,kind:'move',start,source:part,part,layout};
            else if(start.x>layout.side.x) gesture={id:event.pointerId,kind:'z',axis:'x',start,source:part,part,layout};
            else if(start.y>layout.top.y) gesture={id:event.pointerId,kind:'z',axis:'y',start,source:part,part,layout};
            else gesture={id:event.pointerId,kind:'move',start,source:part,part,layout};
          }
        }
      }
      }
    }
    renderCanvas();
    if(gesture) canvas.setPointerCapture(event.pointerId);
  };
  let canvasRaf=0, dragSyncTimer=0, lastDragSyncAt=0;
  function scheduleCanvasRender(){
    if(canvasRaf) return;
    canvasRaf=requestAnimationFrame(()=>{
      canvasRaf=0;
      renderCanvas();
    });
  }
  function livePartsDuringGesture(){
    if(!gesture) return parts();
    if(gesture.kind==='move-multi'&&gesture.movedMap){
      return parts().map(p=>gesture.movedMap.get(p.id)||p);
    }
    if(gesture.part){
      return parts().map(p=>p.id===gesture.part.id?gesture.part:p);
    }
    return parts();
  }
  // P3 拖动中 140 ms 实时同步体块到右侧实时预览（免落盘直出预览）
  function scheduleDragLiveSync(){
    if(!sceneCtrl?.isOpen()||!gesture||gesture.points||gesture.kind==='marquee'||gesture.kind==='split') return;
    const now=performance.now();
    const elapsed=now-lastDragSyncAt;
    if(elapsed>=140){
      lastDragSyncAt=now;
      clearTimeout(dragSyncTimer);dragSyncTimer=0;
      void sceneCtrl.syncFromParts(livePartsDuringGesture(),{dragging:true});
      return;
    }
    if(dragSyncTimer) return;
    dragSyncTimer=setTimeout(()=>{
      dragSyncTimer=0;
      if(!gesture||!sceneCtrl?.isOpen()) return;
      lastDragSyncAt=performance.now();
      void sceneCtrl.syncFromParts(livePartsDuringGesture(),{dragging:true});
    },Math.max(16,140-elapsed));
  }
  canvas.onpointermove=event=>{
    if(gesture?.id!==event.pointerId) return;
    const samples=gesture.points&&typeof event.getCoalescedEvents==='function'
      ?(event.getCoalescedEvents().length?event.getCoalescedEvents():[event])
      :[event];
    for(const sample of samples){
      const point=canvasPoint(sample);
      if(gesture.points){
        const last=gesture.points.at(-1);
        if(gesture.points.length<700&&Math.hypot(last.x-point.x,last.y-point.y)>.9) gesture.points.push(point);
      }else if(gesture.kind==='node'){
        // P2：屏幕坐标 → 部件归一化局部坐标（逆旋转 + 逆缩放），自交/退化就保持上一合法形状
        const part=gesture.source;
        const angle=part.angle*Math.PI/180,c=Math.cos(angle),s=Math.sin(angle);
        const dx=point.x-part.x,dy=point.y-part.y;
        const local={x:(dx*c+dy*s)/(part.width||1),y:(-dx*s+dy*c)/(part.height||1)};
        const result=model.editNode(part,gesture.index,gesture.control||'anchor',local,sample.altKey);
        if(result.ok){ gesture.part=result.part; gesture.invalid=false; }
        else gesture.invalid=true;
      }else if(gesture.kind==='scale'){
        const {source,start}=gesture,rad=source.angle*Math.PI/180;
        const dx=point.x-start.x,dy=point.y-start.y;
        const width=source.width+2*gesture.sx*(dx*Math.cos(rad)+dy*Math.sin(rad));
        const height=sample.shiftKey?source.height*width/source.width:source.height+2*gesture.sy*(dy*Math.cos(rad)-dx*Math.sin(rad));
        try{gesture.part=model.updatePart([source],source.id,{width,height},asset())[0];}catch{}
      }else if(gesture.kind==='marquee'||gesture.kind==='split'){
        gesture.current=point;
      }else if(gesture.kind==='move-multi'){
        const dx=point.x-gesture.start.x, dy=point.y-gesture.start.y;
        gesture.dx=dx; gesture.dy=dy;
        const nextMap=new Map();
        const size=asset();
        for(const src of gesture.sources){
          try{ nextMap.set(src.id,model.updatePart([src],src.id,{x:src.x+dx,y:src.y+dy},size)[0]); }
          catch{ nextMap.set(src.id,gesture.movedMap.get(src.id)||src); }
        }
        gesture.movedMap=nextMap;
      }else if(gesture.kind==='move'){
        const {source,start}=gesture;
        const patch={x:source.x+point.x-start.x,y:source.y+point.y-start.y};
        try{gesture.part=model.updatePart([source],source.id,patch,asset())[0];}catch{}
      }else if(gesture.kind==='z'){
        const delta=gesture.axis==='x'?point.x-gesture.start.x:point.y-gesture.start.y;
        gesture.part={...gesture.source,z:Math.round((gesture.source.z+delta)*100)/100};
      }else if(gesture.kind==='depth'){
        const delta=gesture.mode==='side'?point.x-gesture.start.x:point.y-gesture.start.y;
        gesture.part={...gesture.source,depth:Math.max(4,Math.round((gesture.source.depth+delta)*100)/100)};
      }
    }
    scheduleCanvasRender();
    scheduleDragLiveSync();
  };
  canvas.onpointerup=event=>{
    if(gesture?.id!==event.pointerId) return;
    if(canvasRaf){cancelAnimationFrame(canvasRaf);canvasRaf=0;}
    clearTimeout(dragSyncTimer);dragSyncTimer=0;
    const final=gesture;
    gesture=undefined;renderCanvas();
    if(final.kind==='split'){
      splitMode=false; const idA=uid(),idB=uid();
      void task(async()=>{
        await saveDraft((items,source)=>{
          const idx=items.findIndex(p=>p.id===final.source.id); if(idx<0) return items;
          const [pA,pB]=model.splitPart(items[idx],final.start,final.current,[idA,idB],source);
          clearDesignParts(source,[final.source.id]);
          const next=[...items]; next.splice(idx,1,pA,pB); return next;
        },'已将「'+final.source.name+'」切分为 2 个部件（Ctrl+Z 可撤回）。');
        setSelection(new Set([idA,idB]),idA);
      });
      return;
    }
    if(final.kind==='marquee'){
      const rect=marqueeRectOf(final);
      if(rect.width>=4||rect.height>=4){
        const hits=partsInMarquee(rect);
        const next=final.additive?new Set([...selectedIds,...hits]):new Set(hits);
        setSelection(next);
        if(hits.length) show('已框选 '+selectedIds.size+' 个部件。');
        else if(!final.additive) show('框选区域内没有部件。');
      }else if(!final.additive){
        // 单击空白处：清除多选
        selectedIds=new Set();selected=null;pickedNode=null;
      }
      renderControls();renderCanvas();
      return;
    }
    if(final.points){
      const partId=uid();
      void task(async()=>{
        await saveDraft((items,source)=>[...items,model.tracePart(partId,nextName(items),final.points,source)],'已添加描线部件。');
        selectSingle(partId);trace=false;
      });
    }else if(final.kind==='move-multi'){
      const changed=[...final.movedMap.values()].filter(p=>{
        const src=final.sources.find(s=>s.id===p.id);
        return src&&(p.x!==src.x||p.y!==src.y);
      });
      if(changed.length){
        void task(()=>saveDraft((items,source)=>{
          let cur=items;
          for(const p of changed) cur=model.updatePart(cur,p.id,{x:p.x,y:p.y},source);
          return cur;
        },'已一起移动 '+changed.length+' 个部件。'));
      }
    }else if(final.kind==='node'){
      if(final.part!==final.source&&JSON.stringify(final.part.points)!==JSON.stringify(final.source.points)){
        void task(()=>saveDraft((items,source)=>model.updatePart(items,final.part.id,{points:final.part.points},source),
          '已调整 '+final.part.name+' 的节点。'));
      }
    }else if(final.kind==='scale'&&final.part!==final.source){
      const {width,height}=final.part;
      void task(()=>saveDraft((items,source)=>model.updatePart(items,final.part.id,{width,height},source),'已缩放部件。'));
    }else if(final.kind==='move'){
      if(final.part.x!==final.source.x||final.part.y!==final.source.y){
        void task(()=>saveDraft((items,source)=>model.updatePart(items,final.part.id,{x:final.part.x,y:final.part.y},source),'已移动 '+final.part.name+'。'));
      }
    }else if(final.kind==='z'){
      if(final.part.z!==final.source.z){
        void task(()=>saveDraft((items,source)=>model.updatePart(items,final.part.id,{z:final.part.z},source),'已调整 '+final.part.name+' 的深度位置。'));
      }
    }else if(final.kind==='depth'){
      if(final.part.depth!==final.source.depth){
        void task(()=>saveDraft((items,source)=>model.updatePart(items,final.part.id,{depth:final.part.depth},source),'已调整 '+final.part.name+' 的厚度。'));
      }
    }
  };
  canvas.onpointercancel=()=>{
    if(canvasRaf){cancelAnimationFrame(canvasRaf);canvasRaf=0;}
    clearTimeout(dragSyncTimer);dragSyncTimer=0;
    gesture=undefined;renderCanvas();
  };

  $('partAiForm').onsubmit=event=>{
    event.preventDefault();
    const part=active(), draft=asset().draft;
    if(!part||isLocked(part)) return;
    const prompt=$('partPrompt').value.trim();
    if(!prompt){show('请输入当前部件需要改动的内容。',true);$('partPrompt').focus();return;}
    const prefs=flow.modelPrefs();
    if(!prefs.checkpoint){show('请在本机模型设置中读取并选择 ComfyUI 基础模型。',true);return;}
    void task(async()=>{
      controller=new AbortController();updateButtons();
      const signal=controller.signal;
      try{
        await flow.run(store,{kind:'modify',sourceId:id,partId:part.id,draftRevision:draft.revision,
          prompt,quantity:1,provider:'comfy',endpoint:prefs.endpoint,checkpoint:prefs.checkpoint},{
          signal,onStatus:message=>show(message)
        });
        show('已完成 '+part.name+' 的精修，已定位到下方结果区。');
        requestAnimationFrame(()=>requestAnimationFrame(()=>$('shapeAiResults')?.scrollIntoView?.({behavior:'smooth',block:'nearest'})));
      }catch(error){
        if(signal.aborted) show('已停止精修。');else throw error;
      }finally{controller=undefined;doc=await store.read();}
    });
  };
  $('partAiCancel').onclick=()=>controller?.abort();

  // ── P8 Krea 式 50/50 实时交互场景编辑（由独立模块 shape-scene-controller.js 管理） ──
  const boardQuery='?project='+encodeURIComponent(project?.id||'');
  $('railSketch').href=toImage(id)+'&stage=explore';
  $('railRender').href='image-studio.html'+boardQuery+'&asset='+encodeURIComponent(id)+'&stage=render';
  const stepHref={sketch:$('railSketch').href,render:$('railRender').href};
  const sceneCtrl=window.WuyingShapeSceneController?window.WuyingShapeSceneController({
    $, id, store, flow, stageBook, uid, show, task, childPosition,
    getStepHref:()=>stepHref,
    setDoc:next=>{doc=next;},
    asset,
    parts,
    getOrbit:()=>orbit,
    onBeforeOpen:()=>{
      if(triView){triView=false;$('triToggle').checked=false;}
      if(trace){trace=false;$('tracePart').setAttribute('aria-pressed','false');}
      if(marqueeMode){marqueeMode=false;$('marqueeTool').setAttribute('aria-pressed','false');}
      if(splitMode){splitMode=false;$('splitPart').setAttribute('aria-pressed','false');}
      if(samPickMode){samPickMode=false;if($('samPickPart'))$('samPickPart').setAttribute('aria-pressed','false');}
    },
    onAfterClose:()=>{renderControls();renderCanvas();}
  }):null;

  // ── 阶段轨道：微调完成去产品呈现（三视图在展示区切换）/ 回草图（P0：前进条件 + 冻结快照）──
  $('partGuide').querySelector('button').onclick=()=>{
    if(busy)return;
    $(parts().length?'railRender':asset().draft.reference?'vectorize':'tracePart').click();
  };
  async function goStage(event,stage){
    event.preventDefault();
    if(busy)return;
    if(stage==='render'&&formDirty&&active()&&!isLocked(active())){
      if(!$('partForm').reportValidity())return;
      busy=true;updateButtons();
      try{await commitPartForm()}
      catch(error){show(error.message,true);return}
      finally{busy=false;updateButtons()}
      render();
    }
    // 前进条件：离开微调至少要有 1 个部件，或者已有从实时造型带入的参考图 / 实时辅助结果图
    const hasLiveImage=!!(asset()?.draft?.reference?.fromLive||sceneCtrl?.hasResult());
    if(stage!=='sketch'&&!parts().length&&!hasLiveImage&&!asset()?.layers?.some(l=>l.visible!==false&&(l.blobId||l.strokes?.length))){
      show('还没有部件：先描轮廓、矢量化底图或添加形状，再切换到产品呈现。',true);
      return;
    }
    try{
      doc=await store.change(current=>{
        const target=current.assets[id];
        if(!target?.flow) return;
        const next={...target.flow,stage};
        next.stages={...(target.flow.stages||{})};
        // 冻结快照：离开微调时把当前结构修订号存档，三视图/渲染以它判定过期，并同步当前三维观察视角至渲染球
        if(stage!=='sketch'&&target.draft?.revision){
          stageBook.capture(next,'refine',{revision:target.draft.revision});
          const azNorm=((Math.round(-orbit.az*180/Math.PI)%360)+360)%360;
          const azSigned=azNorm>180?azNorm-360:azNorm;
          const elNorm=Math.max(-85,Math.min(85,Math.round(orbit.el*180/Math.PI)));
          const hadSavedNonFront=!!(target.render?.camera&&(Math.abs(target.render.camera.azimuth||0)>1||Math.abs(target.render.camera.elevation||0)>1));
          const minorPeekWiggle=isObliqueRenderSource(target)&&!hadSavedNonFront&&Math.abs(azSigned)<=22&&Math.abs(elNorm)<=15;
          const nextCam=minorPeekWiggle?{azimuth:0,elevation:0}:{azimuth:azNorm,elevation:elNorm};
          target.render={...(target.render||{}),camera:nextCam};
          if(window.WuyingAssembly.grip(target.draft.parts))target.render.gripAssembly=fitGrip;
        }
        target.flow=next;
        target.updatedAt=Date.now();
      });
      location.assign(stepHref[stage]);
    }catch(error){ show(error.message,true); }
  }
  for(const [stage,anchor] of [['sketch',$('railSketch')],['render',$('railRender')]]){
    anchor.addEventListener('click',event=>void goStage(event,stage));
  }

  window.addEventListener('pageshow',event=>{
    if(event.persisted&&store) void store.read().then(next=>{
      doc=next;
      fitGrip=asset()?.render?.gripAssembly!==false;
      render();
    }).catch(error=>show(error.message,true));
  });
  window.addEventListener('pagehide',event=>{
    controller?.abort();
    sceneCtrl?.dispose(event.persisted);
    if(!event.persisted){
      urls.clear();
    }
  });

  async function init(){
    try{
      if(!store) throw new Error('找不到这个项目。');
      doc=await store.read();
      if(!asset()?.draft) throw new Error('找不到这份部件草稿。');
      fitGrip=asset().render?.gripAssembly!==false;
      const savedCamera=asset().render?.camera||asset().render?.mold?.angles;
      if(savedCamera&&Number.isFinite(savedCamera.azimuth)&&Number.isFinite(savedCamera.elevation)){
        orbitInitialized=true;
        orbit.az=-savedCamera.azimuth*Math.PI/180;
        orbit.el=savedCamera.elevation*Math.PI/180;
      }
      // 旧草稿迁移：部件补全厚度/深度位置（读取时一次性落盘）
      if(model.needsNormalize(asset().draft.parts)){
        doc=await store.change(current=>{
          const target=current.assets[id];
          if(target?.draft&&model.needsNormalize(target.draft.parts)){
            target.draft.parts=model.normalizeParts(target.draft.parts);
            target.draft.revision=uid();
            target.updatedAt=Date.now();
          }
        });
        show('已为旧草稿的部件补全厚度与深度位置。');
      }
      // P1 数据模型迁移：draft → design（方案级锁定表 + 正视轮廓节点），draft 保留一个周期
      if(designModel.needsMigration(asset())){
        doc=await store.change(current=>{
          const target=current.assets[id];
          if(target&&designModel.migrate(target)) target.updatedAt=Date.now();
        });
      }
      // 草图同步：进入微调后上游草图被改过（refine 过期）时，把底图换成最新画面，
      // 并作废基于旧底图的渲染基准；部件保持可编辑，形状对不上的可重新描轮廓。
      if(stageBook.staleOf(asset()?.flow,'refine')){
        const png=await window.WuyingWorkspaceComposite.toPng(asset(),store,{includeDraft:false}).catch(()=>null);
        if(png){
          const blobId=uid();
          doc=await store.change(next=>{
            const target=next.assets[id];
            if(!target?.draft) return;
            target.draft.reference={...target.draft.reference,blobId,assetId:id,label:target.name};
            if(target.design?.views?.front) delete target.design.views.front.renderBase;
            target.draft.revision=uid();
            if(target.design?.views?.front) target.design.views.front.revision=target.design.revision=target.draft.revision;
            if(target.flow?.stages){
              stageBook.capture(target.flow,'sketch',{blobId,layersSig:stageBook.layersSig(target.layers)});
              if(target.flow.stages.refine) target.flow.stages.refine.stale=false;
            }
            target.updatedAt=Date.now();
          },[{id:blobId,blob:png}]);
          show('草图已修改：底图已同步为最新画面；部件轮廓仍可编辑，形状对不上的可重新描轮廓或矢量化底图。');
        }else{
          show('上游草图已修改：旧部件草稿基于修改前的画面，建议重新描轮廓或矢量化底图。');
        }
      }
      $('file1Review').hidden=project.id!=='bc1df03d-50be-4cc0-aecf-c40795477a69'||id!=='1b49c604-4c03-4e4b-a306-394511ae9879';
      $('shapeBack').href=toBoard(id);
      WuyingNav.assets(()=>doc,store);
      WuyingNav.ready();

      $('shapeFlowRail').hidden=false;
      $('shapeProject').textContent=project.name;
      $('shapeShell').hidden=false;
      render();
      sceneCtrl?.syncControls();
      if(location.hash==='#shapeComparison') requestAnimationFrame(()=>scrollToComparison());
      // 从「实时造型探索 → 进造型推敲」带入的底图自动执行轮廓提取与曲线优化
      const params=new URLSearchParams(location.search);
      if(params.get('scene')==='1'){
        const sd=$('sceneGroupDetails');
        if(sd){ sd.hidden=false; sd.open=true; }
        setTimeout(()=>$('sceneToggle')?.click(),250);
      }
      const requested=params.get('autovectorize')==='1';
      if((requested||asset().draft.autoSplit)&&!parts().length&&asset().draft.reference){
        show('正在识别底图并拆分部件…');
        await task(vectorizeReference);
      }
      if(requested){
        params.delete('autovectorize');
        history.replaceState(null,'',location.pathname+'?'+params.toString());
      }
    }catch(error){show(error.message,true);}
  }
  void init();
})();

