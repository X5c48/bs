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
  const query='?project='+encodeURIComponent(project?.id||'');
  const toBoard=assetId=>'workbench.html'+query+'&asset='+encodeURIComponent(assetId);
  const toDraft=assetId=>'shape-studio.html'+query+'&asset='+encodeURIComponent(assetId);
  const toImage=assetId=>'image-studio.html'+query+'&asset='+encodeURIComponent(assetId);
  const store=project?window.WuyingWorkspace.open(project.id):null;
  const urls=window.WuyingMediaCache.createUrlCache({maxEntries:60});
  const uid=()=>crypto.randomUUID();
  let doc, selected=undefined, selectedIds=new Set(), trace=false, marqueeMode=false, splitMode=false, gesture, busy=false, controller, comparison;
  let triView=false, orbit={az:0.5,el:0.42}, peekDrag=null;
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
  const show=(message,error=false)=>{
    $('shapeStatus').textContent=message;
    $('shapeStatus').dataset.error=String(error);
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
  function viewRect(part,mode,layout){
    const rect=mode==='side'?model.sideRect(part):model.topRect(part);
    const node=svg('rect');
    if(mode==='side'){
      node.setAttribute('x',layout.side.x+rect.x-layout.span.min);
      node.setAttribute('y',rect.y);
      node.setAttribute('width',rect.width);node.setAttribute('height',rect.height);
    }else{
      node.setAttribute('x',rect.x);
      node.setAttribute('y',layout.top.y+rect.y-layout.span.min);
      node.setAttribute('width',rect.width);node.setAttribute('height',rect.height);
    }
    node.setAttribute('class','shape-stroke');
    node.dataset.part=part.id;
    node.dataset.selected=String(part.id===selected);
    node.dataset.locked=String(isLocked(part));
    node.dataset.suggested=String(isSuggested(part));
    const title=svg('title');title.textContent=part.name;node.append(title);
    return node;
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

  function renderCanvas(){
    const current=asset();
    const layout=gesture?.layout||(triView?triLayout():null);
    if(layout) canvas.setAttribute('viewBox','-10 -10 '+(layout.width+20)+' '+(layout.height+20));
    else measure(canvas,current);
    $('shapeSheet').style.setProperty('--sheet-ratio',(layout?layout.width+'/'+layout.height:current.width+'/'+current.height));
    const shownOf=part=>{
      if(gesture?.kind==='move-multi'&&gesture.movedMap?.has(part.id)) return gesture.movedMap.get(part.id);
      return gesture?.part?.id===part.id?gesture.part:part;
    };
    const nodes=[];
    if(layout){
      const {gap,span,side,top}=layout,current0=current;
      nodes.push(guideLine(current0.width+gap/2,0,current0.width+gap/2,current0.height));
      nodes.push(guideLine(0,current0.height+gap/2,current0.width,current0.height+gap/2));
      // 视图对齐参考线：正视高度 ↔ 侧视高度、正视宽度 ↔ 俯视宽度（同源几何的直观证明）
      const boxes=parts().map(part=>model.outlineBounds(shownOf(part)));
      if(boxes.length){
        const left=Math.min(...boxes.map(box=>box.x)),right=Math.max(...boxes.map(box=>box.x+box.width));
        const topY=Math.min(...boxes.map(box=>box.y)),bottomY=Math.max(...boxes.map(box=>box.y+box.height));
        nodes.push(guideLine(0,topY,side.x,topY,'view-align'));
        nodes.push(guideLine(0,bottomY,side.x,bottomY,'view-align'));
        nodes.push(guideLine(left,0,left,top.y,'view-align'));
        nodes.push(guideLine(right,0,right,top.y,'view-align'));
      }
      for(const part of parts()){
        const shown=shownOf(part);
        nodes.push(drawPolygon(shown,{selected:part.id===selected}));
        nodes.push(viewRect(shown,'side',layout),viewRect(shown,'top',layout));
      }
      const active=shownOf(parts().find(part=>part.id===selected)||{});
      for(const part of [active]){
        if(part?.id) nodes.push(depthHandle(part,'side',layout),depthHandle(part,'top',layout));
      }
      const spanRounded=Math.round(span.max-span.min);
      nodes.push(viewLabel('正视 '+current0.width+'×'+current0.height,current0.width/2,current0.height+gap*0.55));
      nodes.push(viewLabel('侧视 厚 '+spanRounded,side.x+side.w/2,current0.height+gap*0.55));
      // 俯视标签放在俯视格上方（放在下方会超出 viewBox 被裁掉）
      nodes.push(viewLabel('俯视 '+current0.width+'×'+spanRounded,current0.width/2,top.y-10));
    }else{
      const invalid=gesture?.kind==='node'&&gesture.invalid===true;
      const previewMarquee=gesture?.kind==='marquee'?marqueeRectOf(gesture):null;
      const previewHits=previewMarquee?new Set(partsInMarquee(previewMarquee)):null;
      for(const part of parts()){
        const shown=shownOf(part);
        const sel=previewHits?(gesture.additive?(isSelected(part.id)||previewHits.has(part.id)):previewHits.has(part.id)):isSelected(part.id);
        nodes.push(drawPolygon(shown,{selected:sel,invalid:invalid&&part.id===selected}));
      }
      const active=parts().find(part=>part.id===selected);
      if(active&&!isLocked(active)&&!trace&&!marqueeMode&&!splitMode&&selectedIds.size<=1){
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
    canvas.replaceChildren(...nodes.filter(Boolean));
    const ref=current.draft.reference, image=$('shapeReference'), useRef=!layout&&!!ref&&$('showReference').checked;
    $('referenceToggle').hidden=!ref||triView;
    $('shapeSheet').dataset.reference=String(useRef);
    image.hidden=!useRef;
    if(useRef) void cachedUrl(ref.blobId).then(url=>{if(url&&asset()?.draft.reference?.blobId===ref.blobId)image.src=url;});
    $('shapeSheet').dataset.trace=String(trace&&!layout);
    $('shapeSheet').dataset.marquee=String(marqueeMode&&!layout);
    $('shapeSheet').dataset.split=String(splitMode&&!layout);
    $('tracePart').setAttribute('aria-pressed',String(trace));
    $('marqueeTool').setAttribute('aria-pressed',String(marqueeMode));
    $('splitPart').setAttribute('aria-pressed',String(splitMode));
    renderPeek();
  }

  // ── 三维体块预览小窗：投影与油泥着色在 shape-peek.js，这里只管取数与交互 ──
  const peekSvg=$('peekSvg');
  let peekRefCache={blobId:'',url:''};
  function renderPeek(){
    const list=parts().map(part=>gesture?.kind==='move-multi'&&gesture.movedMap?.has(part.id)?gesture.movedMap.get(part.id):gesture?.part?.id===part.id?gesture.part:part);
    $('shapePeek').hidden=!list.length;
    const current=asset();
    const refBlobId=current?.render?.final?.blobId||current?.render?.mold?.blobId||current?.draft?.reference?.blobId||'';
    if(refBlobId&&peekRefCache.blobId!==refBlobId){
      peekRefCache={blobId:refBlobId,url:''};
      void cachedUrl(refBlobId).then(url=>{
        if(url&&peekRefCache.blobId===refBlobId){ peekRefCache.url=url; renderPeek(); }
      });
    }else if(!refBlobId){
      peekRefCache={blobId:'',url:''};
    }
    const refSize=current?{width:current.width||1024,height:current.height||768}:null;
    window.WuyingShapePeek.render(peekSvg,list,{model,orbit,isSelected,svg,refUrl:peekRefCache.url,refSize});
    const readout=$('peekAngleReadout');
    if(readout){
      const azDeg=Math.round((-orbit.az*180/Math.PI)%360);
      const sAz=azDeg>180?azDeg-360:azDeg<-180?azDeg+360:azDeg;
      const elDeg=Math.round(orbit.el*180/Math.PI);
      readout.textContent='水平 '+(sAz>0?'+'+sAz:sAz)+'° · 俯仰 '+(elDeg>0?'+'+elDeg:elDeg)+'°';
    }
  }
  peekSvg.onpointerdown=event=>{
    if(event.button!==0) return;
    peekDrag={x:event.clientX,y:event.clientY,az:orbit.az,el:orbit.el,moved:false,hitPartId:event.target?.dataset?.partId||null};
    try{ peekSvg.setPointerCapture(event.pointerId); }catch{}
    event.preventDefault();
  };
  peekSvg.onpointermove=event=>{
    if(!peekDrag) return;
    const dx=event.clientX-peekDrag.x,dy=event.clientY-peekDrag.y;
    if(Math.hypot(dx,dy)>3) peekDrag.moved=true;
    orbit.az=peekDrag.az+dx*0.008;
    orbit.el=Math.min(1.2,Math.max(-1.2,peekDrag.el+dy*0.006));
    renderPeek();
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
    if(drag?.moved&&sceneCtrl?.isOpen()&&parts().length) void sceneCtrl.syncFromParts();
  };
  peekSvg.onpointercancel=()=>{peekDrag=null;};
  function resetPeekOrbit(){
    orbit.az=0.5; orbit.el=0.38;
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
    $('removePart').textContent=multi?'删除选中部件 ('+unlockedPicked.length+')':'删除选中部件';
    $('removePart').title=multi?(unlockedPicked.length?'删除 '+unlockedPicked.length+' 个未锁定部件':'选中部件均已锁定，先解锁再删除。')
      :isLocked(part)?'先解锁此部件，再删除。':part?'删除「'+part.name+'」':'请先选择一个部件。';
    $('removePart').disabled=busy||!unlockedPicked.length;
    for(const key of ['generateVariants','variantField','variantAmount','partAiRun','partPrompt']) $(key).disabled=restricted||multi;
    for(const key of ['tracePart','addRectangle','addEllipse','loadExample','toggleLock','vectorize','splitGranularity','lockOthers','marqueeTool','selectAllParts']) $(key).disabled=busy;
    $('tracePart').disabled=busy||triView;
    $('marqueeTool').disabled=busy||triView;
    $('splitPart').disabled=busy||triView||!part||isLocked(part)||multi;
    if($('splitPart').disabled&&splitMode) splitMode=false;
    $('mergeParts').textContent=unlockedPicked.length>=2?'合并部件 ('+unlockedPicked.length+')':'合并部件';
    $('mergeParts').disabled=busy||unlockedPicked.length<2;
    $('selectAllParts').disabled=busy||!parts().length;
    $('undoDraft').disabled=busy||!undoStack.length;
    $('redoDraft').disabled=busy||!redoStack.length;
    $('partAiCancel').hidden=!controller;
  }

  function renderControls(){
    const items=parts();
    const validIds=new Set(items.map(p=>p.id));
    for(const pid of [...selectedIds]) if(!validIds.has(pid)) selectedIds.delete(pid);
    if(selected&&!validIds.has(selected)) selected=null;
    if(!selected&&selectedIds.size) selected=[...selectedIds].at(-1);
    if(selected===undefined&&items.length) selectSingle(items.at(-1).id);
    if(selected&&!selectedIds.has(selected)) selectedIds.add(selected);
    const pickedCount=selectedIds.size;
    $('partCount').textContent=items.length+' 个 · '+(pickedCount>1?'已选 '+pickedCount+' · ':'')+items.filter(isLocked).length+' 锁定';
    $('triToggleWrap').hidden=!items.length;
    $('shapeParts').replaceChildren(...items.map(part=>{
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
      button.append(element('span',part.name),element('small',isLocked(part)?'已锁定':isSuggested(part)?'建议':model.shapeNames[part.shape]));
      row.append(button);return row;
    }));
    const part=active(), picked=selectedParts();
    $('choosePart').hidden=!!part;
    $('shapePartDetails').hidden=!part;
    $('toggleLock').hidden=!picked.length;
    $('lockOthers').hidden=!picked.length||items.length<=picked.length;
    const hideSplit=!asset().draft.reference||triView;
    $('vectorize').hidden=hideSplit;
    $('splitGranularity').hidden=hideSplit;
    $('loadExample').hidden=!!parts().length||!!asset().draft.reference;
    if(picked.length){
      const allLocked=picked.every(isLocked);
      $('toggleLock').textContent=picked.length>1?(allLocked?'全部解锁':'全部锁定'):(isLocked(part)?'解除锁定':'锁定部件');
      $('toggleLock').setAttribute('aria-pressed',String(allLocked));
      if(part) for(const [key,control] of Object.entries(fields)) control.value=part[key];
    }
    syncTidy();
    $('shapeHint').textContent=trace?'在画布沿部件边缘拖动，松开后闭合轮廓。':
      marqueeMode?'在画布上拖出选框即可批量框选部件（按住 Shift 叠加选择），选好后可一起拖动、锁定、规整或按 Delete 删除。':
      picked.length>1?'已选中 '+picked.length+' 个部件：可直接一起拖动位置、批量锁定、规整或按 Delete 删除（Ctrl+Z 撤回）。':
      triView?'正视格拖动部件；侧视格左右拖、俯视格前后拖调整深度位置；方块手柄调整厚度。':
      items.length?'空白处拖动可框选，Ctrl+A 全选，Ctrl+Z 撤回；选中部件可拖动位置或改节点。':'添加基本形状，用「描轮廓」沿底图勾画，或用「识别轮廓拆分部件」自动拆分线稿。';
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
    const view=svg('svg');measure(view,asset());view.setAttribute('aria-hidden','true');
    const dirty=new Set(changes.map(change=>change.id));
    for(const part of currentParts) view.append(drawPolygon(part,{changed:dirty.has(part.id)}));
    for(const change of changes.filter(item=>item.type==='removed')){
      const removed=baseline.find(part=>part.id===change.id);
      if(removed) view.append(drawPolygon(removed,{removed:true}));
    }
    card.append(element('strong',title),view);
    for(const change of changes) card.append(element('p',differenceText(change)));
    if(!entry){card.append(element('p','生成时保存的原稿'));return card;}
    if(!changes.length)card.append(element('p','部件参数一致'));
    const controls=element('div',null,'shape-tools');
    if(entry.id!==id) controls.append(link('打开编辑',toDraft(entry.id)));
    const adopt=action(entry.adopted?'已采用':'采用',()=>void adoptVersion(entry.id));
    adopt.disabled=!!entry.adopted||busy;controls.append(adopt);
    card.append(controls);return card;
  }

  function renderVersions(){
    const root=family(), holder=$('shapeVersions');
    holder.replaceChildren();
    $('exportComparison').hidden=!root;
    if(!root){
      holder.append(element('p','选一个未锁定部件，用规则推敲生成候选后，可查看被改动的轮廓和参数。','shape-muted'));
      return;
    }
    holder.append(versionCard(root.root.parentName+' · 原稿',root.root.parts,[]));
    for(const entry of root.items){
      holder.append(versionCard(entry.name,entry.draft.parts,model.diff(root.root.parts,entry.draft.parts),{entry,baseline:root.root.parts}));
    }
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
        else actions.append(action('放到工作台',()=>void task(async()=>{
          doc=await store.change(current=>flow.promoteOutput(current,job.id,output.id));
          show('精修图已放到工作台。');
        })));
        card.append(actions);
        holder.append(card);
      }
    }
  }

  function render(){
    if(!asset()?.draft) return;
    $('shapeTitle').textContent=asset().name;
    document.title=asset().name+' · 部件推敲 · 物映';
    $('shapeDimensions').textContent=asset().width+' × '+asset().height+' px';
    // 过期标记：三视图归到产品渲染下，任一取景方式的旧结果过期都在同一段提示。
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

  async function saveDraft(updater,message,{recordHistory=true}={}){
    const revision=asset().draft.revision;
    const beforeParts=recordHistory?structuredClone(asset().draft.parts):null;
    let afterParts=null;
    try{
      doc=await store.change(current=>{
        const draft=liveAsset(current,revision);
        const frontView=draft.design?.views?.front;
        if(frontView&&!frontView.renderBase&&draft.draft.reference){
          frontView.renderBase={blobId:draft.draft.reference.blobId,parts:structuredClone(draft.draft.parts),revision};
        }
        const next=updater(draft.draft.parts,draft);
        const previous=draft.draft.parts;
        if(frontView?.renderBase){
          for(const part of next) if(!previous.some(item=>item.id===part.id)&&!frontView.renderBase.parts.some(item=>item.id===part.id)){
            frontView.renderBase.parts.push(structuredClone(part));
          }
        }
        draft.draft.parts=next;
        afterParts=recordHistory?structuredClone(next):null;
        draft.draft.revision=uid();
        if(draft.design?.views?.front){
          const front=draft.design.views.front;
          for(const part of next){
            if(previous.find(old=>old.id===part.id)!==part) front.outlines[part.id]=model.outline(part);
          }
          for(const old of previous) if(!next.some(part=>part.id===old.id)) delete front.outlines[old.id];
          front.revision=draft.design.revision=draft.draft.revision;
        }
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
      undoStack.push({before:beforeParts,after:afterParts});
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
      },label,{recordHistory:false});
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

  function nextName(items){return '部件 '+(items.length+1);}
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
  $('marqueeTool').onclick=()=>{ marqueeMode=!marqueeMode; if(marqueeMode){ trace=false; splitMode=false; } renderControls(); renderCanvas(); };
  $('tracePart').onclick=()=>{ trace=!trace; if(trace){ marqueeMode=false; splitMode=false; } renderControls(); renderCanvas(); };
  $('splitPart').onclick=()=>{ splitMode=!splitMode; if(splitMode){ trace=false; marqueeMode=false; show('在选中部件上拖出一条切分线，将其一分为二。'); } renderControls(); renderCanvas(); };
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
    renderControls();renderCanvas();
  };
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
  async function vectorizeReference(){
    const ref=asset()?.draft?.reference;
    if(!ref) throw new Error('这份草稿没有底图：先回到草图阶段转线稿或选中实时造型，再进入微调。');
    const url=await cachedUrl(ref.blobId);
    if(!url) throw new Error('底图读取失败，请回到草图重新进入微调。');
    const image=await new Promise((resolve,reject)=>{
      const node=new Image();
      node.onload=()=>resolve(node);
      node.onerror=()=>reject(new Error('底图解码失败，请重新转线稿。'));
      node.src=url;
    });
    const source=asset();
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
    const pixels=context.getImageData(0,0,sheet.width,sheet.height);
    const granularity=$('splitGranularity')?.value||'standard';
    const maxParts=granularity==='coarse'?8:granularity==='fine'?22:16;
    const minAreaFactor=granularity==='coarse'?0.0018:granularity==='fine'?0.00055:0.00065;
    const vecOpts={minPixels:Math.round(sheet.width*sheet.height/9000),minArea:sheet.width*sheet.height*minAreaFactor,maxParts,granularity};
    const detected=window.WuyingCompute?await window.WuyingCompute.detectFromImage(pixels.data,sheet.width,sheet.height,vecOpts):vectorize.detectFromImage(pixels.data,sheet.width,sheet.height,vecOpts);
    const found=detected.parts;
    if(!found.length) throw new Error('底图里没找到可拆分的轮廓线。可切换到「精细拆分」，或用「描轮廓」手动添加部件。');
    let created=0, curvedCount=0, insetCount=0;
    const modeLabel=detected.mode==='render'?'三维轮廓分件':'线稿轮廓分件';
    const granLabel=granularity==='coarse'?'粗分':granularity==='fine'?'精细':'标准';
    const roleTag=role=>({body:'主体',top:'上部',support:'底部',inset:'内嵌'})[role]||'';
    const boxIouFn=vectorize.boxIou||((a,b)=>{
      const x0=Math.max(a.x,b.x),y0=Math.max(a.y,b.y);
      const x1=Math.min(a.x+a.width,b.x+b.width),y1=Math.min(a.y+a.height,b.y+b.height);
      if(x1<=x0||y1<=y0) return 0;
      const inter=(x1-x0)*(y1-y0),union=a.width*a.height+b.width*b.height-inter;
      return union>0?inter/union:0;
    });
    await saveDraft((items,source0)=>{
      // 保留已锁定的部件，替换旧的未锁定部件，并跳过与已锁部件高度重叠的候选，避免反复拆分重叠
      const next=items.filter(isLocked);
      const lockedBoxes=next.map(item=>model.outlineBounds(item));
      const newParts=[],newLayouts=[],origToNew=new Map();
      for(let idx=0;idx<found.length;idx++){
        const candidate=found[idx];
        if(candidate.bounds&&lockedBoxes.some(lb=>boxIouFn(lb,candidate.bounds)>=0.72)) continue;
        try {
          const role=candidate.layout?.role||'part';
          const seq=String(next.length+newParts.length+1).padStart(2,'0');
          const tag=roleTag(role);
          const label=tag?'部件 '+seq+'（'+tag+'）':'部件 '+seq;
          const traced=model.tracePart(uid(),label,candidate.points,source0,{preSimplified:true});
          let chosen=traced;
          // 仅对内嵌部件或孤立无接触拼接的部件自动尝试规整，避免标准几何体替换破坏相邻部件严丝合缝的共享边界
          const canAutoRegularize=(candidate.layout?.depthLayer||0)>0||!(candidate.layout?.connections?.length);
          if(canAutoRegularize){
            const fit=model.regularize(traced,source0);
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
          origToNew.set(idx,newParts.length);
          newParts.push(chosen);
          newLayouts.push(candidate.layout?{...candidate.layout}:{});
          created++;
        }
        catch{ /* 轮廓不闭合或过于复杂：跳过，不打断其余部件 */ }
      }
      if(!created) throw new Error('识别到的轮廓不够闭合，可切换到「精细拆分」或先整理线稿再试。');
      // 重映射 parentIndex / symmetricPair / attachTo 到新数组索引，再统一执行 3D 体积比例与空间装配求解
      const mappedLayouts=newLayouts.map(lay=>{
        const remap=k=>(typeof k==='number'&&origToNew.has(k))?origToNew.get(k):-1;
        return {
          ...lay,
          parentIndex:remap(lay.parentIndex),
          overlapParentIndex:remap(lay.overlapParentIndex),
          attachTo:remap(lay.attachTo),
          symmetricPair:remap(lay.symmetricPair)
        };
      });
      const assembled=model.harmonizeStructure
        ? model.harmonizeStructure(newParts,mappedLayouts,source0)
        : newParts;
      for(const p of assembled) next.push({...p,confirmed:false});
      return next;
    },()=>'已按'+modeLabel+'（'+granLabel+'）解析并拆分为 '+created+' 个建议部件'
      +(insetCount?'（含 '+insetCount+' 个内嵌层级部件）':'')
      +'，锁定或微调即自动确认。');
    if(created){ selected=null; selectedIds=new Set(); }
  }
  $('vectorize').onclick=()=>void task(vectorizeReference);
  $('splitGranularity').onchange=()=>{ if(asset()?.draft?.reference&&!busy) void task(vectorizeReference); };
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
  $('partForm').onsubmit=event=>{
    event.preventDefault();
    const part=active();
    if(!part||isLocked(part)) return;
    const patch=Object.fromEntries(Object.entries(fields).map(([key,control])=>[key,key==='name'?control.value:control.valueAsNumber]));
    void task(()=>saveDraft((items,source)=>model.updatePart(items,part.id,patch,source),'已更新 '+part.name+' 的参数。'));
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
      ?'建议规整为'+tidyNames[suggestion.target]+'（匹配 '+Math.round(suggestion.score*100)+'%）'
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
      let count=0,lineage;
      try{
        doc=await store.change(current=>{
          const parent=liveAsset(current,revision);
          lineage=model.snapshot(parent);
          const list=model.variants(parent.draft.parts,part.id,key,amount,parent);
          count=list.length;
          list.forEach((candidate,index)=>{
            const id=uid(),time=Date.now(), reference=parent.draft.reference;
            current.assets[id]={id,name:part.name+' · '+candidate.label,...childPosition(current,parent,index),
              width:parent.width,height:parent.height,layers:[],createdAt:time,updatedAt:time,
              draft:{revision:uid(),parts:candidate.parts,lineage,...(reference?{reference}:{})}};
          });
        });
      }catch(error){doc=await store.read();throw error;}
      comparison=lineage;
      show('已生成 '+count+' 个可编辑候选。只有 '+part.name+' 的'+model.labels[key]+'发生变化。');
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
    if(event.key==='Tab'&&!event.ctrlKey&&!event.metaKey&&!event.altKey){event.preventDefault();setFocusCanvas();return;}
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
        show('已完成 '+part.name+' 的精修，可查看结果或放到工作台。');
      }catch(error){
        if(signal.aborted) show('已停止精修。');else throw error;
      }finally{controller=undefined;doc=await store.read();}
    });
  };
  $('partAiCancel').onclick=()=>controller?.abort();

  // ── P8 Krea 式 50/50 实时交互场景编辑（由独立模块 shape-scene-controller.js 管理） ──
  const boardQuery='?project='+encodeURIComponent(project?.id||'');
  $('railSketch').href='image-studio.html'+boardQuery+'&asset='+encodeURIComponent(id);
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
    },
    onAfterClose:()=>{renderControls();renderCanvas();}
  }):null;

  // ── 阶段轨道：微调完成去产品渲染（三视图在展示区切换）/ 回草图（P0：前进条件 + 冻结快照）──
  async function goStage(event,stage){
    event.preventDefault();
    // 前进条件：离开微调至少要有 1 个部件，或者已有从实时造型带入的参考图 / 实时辅助结果图
    const hasLiveImage=!!(asset()?.draft?.reference?.fromLive||sceneCtrl?.hasResult());
    if(stage!=='sketch'&&!parts().length&&!hasLiveImage){
      show('还没有部件：先描轮廓、矢量化底图或添加形状，再去下一阶段。',true);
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
          const elNorm=Math.max(-85,Math.min(85,Math.round(orbit.el*180/Math.PI)));
          target.render={...(target.render||{}),camera:{azimuth:azNorm,elevation:elNorm}};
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
    if(event.persisted&&store) void store.read().then(next=>{doc=next;render();}).catch(error=>show(error.message,true));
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
        const png=await window.WuyingWorkspaceComposite.toPng(asset(),store).catch(()=>null);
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
      $('shapeImage').href=toImage(id);$('shapeImage').hidden=false;
      $('shapeFlowRail').hidden=false;
      $('shapeProject').textContent=project.name;
      $('shapeShell').hidden=false;
      render();
      sceneCtrl?.syncControls();
      // 从「实时造型探索 → 进精细微调」带入的底图自动执行轮廓提取与曲线优化
      const params=new URLSearchParams(location.search);
      if(params.get('autovectorize')==='1'){
        params.delete('autovectorize');
        history.replaceState(null,'',location.pathname+'?'+params.toString());
        if(!parts().length&&asset()?.draft?.reference){
          await task(vectorizeReference);
        }
      }
    }catch(error){show(error.message,true);}
  }
  void init();
})();

