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
  const urls=new Map();
  const uid=()=>crypto.randomUUID();
  let doc, selected=undefined, selectedIds=new Set(), trace=false, marqueeMode=false, gesture, busy=false, controller, comparison;
  let triView=false, orbit={az:0.5,el:0.42}, peekDrag=null;
  const undoStack=[], redoStack=[], MAX_UNDO=50;

  const asset=()=>doc?.assets?.[id];
  const parts=()=>asset()?.draft?.parts||[];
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
    node.dataset.locked=String(part.locked);
    node.dataset.changed=String(changed);
    node.dataset.removed=String(removed);
    const title=svg('title');title.textContent=part.name;node.append(title);
    return node;
  }

  // 描线部件的节点手柄（P2）：选中、未锁定、非三视图时显示，拖锚点改轮廓
  let pickedNode=null;
  function nodeHandlesOf(part,invalid){
    if(!part||part.locked||part.shape!=='polygon'||!Array.isArray(part.points)) return [];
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
    if(!urls.has(blobId)) urls.set(blobId,store.getBlob(blobId).then(blob=>blob?URL.createObjectURL(blob):null).catch(()=>null));
    return urls.get(blobId);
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
    node.dataset.locked=String(part.locked);
    const title=svg('title');title.textContent=part.name;node.append(title);
    return node;
  }
  function depthHandle(part,mode,layout){
    if(part.locked||part.id!==selected) return null;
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
      if(active&&!active.locked&&!trace&&!marqueeMode&&selectedIds.size<=1){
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
    $('tracePart').setAttribute('aria-pressed',String(trace));
    $('marqueeTool').setAttribute('aria-pressed',String(marqueeMode));
    renderPeek();
  }

  // ── 体块预览小窗：部件包围盒挤出，与画布同步，可拖拽旋转 ──
  const peekSvg=$('peekSvg');
  function tint(hex,k){
    const n=parseInt(hex.slice(1),16),c=v=>Math.round(v*k);
    return 'rgb('+c(n>>16&255)+','+c(n>>8&255)+','+c(n&255)+')';
  }
  function renderPeek(){
    const list=parts().map(part=>gesture?.kind==='move-multi'&&gesture.movedMap?.has(part.id)?gesture.movedMap.get(part.id):gesture?.part?.id===part.id?gesture.part:part);
    $('shapePeek').hidden=!list.length;
    if(!list.length){peekSvg.replaceChildren();return;}
    const drawn=[...list]
      .sort((a,b)=>model.blockDepth(b,orbit.az)-model.blockDepth(a,orbit.az))
      .map(part=>({part,faces:model.blockFaces(part,orbit.az,orbit.el)}));
    let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
    for(const {faces} of drawn) for(const face of faces) for(const p of face.points){
      minX=Math.min(minX,p.x);minY=Math.min(minY,p.y);
      maxX=Math.max(maxX,p.x);maxY=Math.max(maxY,p.y);
    }
    if(!Number.isFinite(minX)) return;
    const pad=Math.max(8,(maxX-minX)*0.06);
    peekSvg.setAttribute('viewBox',(minX-pad).toFixed(1)+' '+(minY-pad).toFixed(1)+' '
      +(maxX-minX+pad*2).toFixed(1)+' '+(maxY-minY+pad*2).toFixed(1));
    const nodes=[];
    for(const {part,faces} of drawn){
      for(const face of faces){
        const node=svg('polygon');
        node.setAttribute('points',face.points.map(p=>p.x.toFixed(1)+','+p.y.toFixed(1)).join(' '));
        node.setAttribute('fill',tint(part.locked?'#d9d5cb':'#ece8dc',face.shade));
        node.setAttribute('stroke',isSelected(part.id)?'#2f4fd8':part.locked?'#b3afa4':'#8a867b');
        node.setAttribute('stroke-width',isSelected(part.id)?'2':'0.75');
        node.setAttribute('stroke-linejoin','round');
        const title=svg('title');title.textContent=part.name;node.append(title);
        nodes.push(node);
      }
    }
    peekSvg.replaceChildren(...nodes);
  }
  peekSvg.onpointerdown=event=>{
    if(event.button!==0) return;
    peekDrag={x:event.clientX,y:event.clientY,az:orbit.az,el:orbit.el};
    peekSvg.setPointerCapture(event.pointerId);
    event.preventDefault();
  };
  peekSvg.onpointermove=event=>{
    if(!peekDrag) return;
    orbit.az=peekDrag.az+(event.clientX-peekDrag.x)*0.008;
    orbit.el=Math.min(1.2,Math.max(-1.2,peekDrag.el+(event.clientY-peekDrag.y)*0.006));
    renderPeek();
  };
  peekSvg.onpointerup=()=>{
    const dragged=!!peekDrag;
    peekDrag=null;
    if(dragged&&sceneOpen&&parts().length) void syncSceneBlockFromParts();
  };
  peekSvg.onpointercancel=()=>{peekDrag=null;};

  function updateButtons(){
    const part=active(), picked=selectedParts(), unlockedPicked=picked.filter(p=>!p.locked);
    const restricted=busy||!part||part.locked;
    const multi=picked.length>1;
    $('partFields').disabled=restricted||multi;
    $('removePart').textContent=multi?'删除选中部件 ('+unlockedPicked.length+')':'删除选中部件';
    $('removePart').title=multi?(unlockedPicked.length?'删除 '+unlockedPicked.length+' 个未锁定部件':'选中部件均已锁定，先解锁再删除。')
      :part?.locked?'先解锁此部件，再删除。':part?'删除「'+part.name+'」':'请先选择一个部件。';
    $('removePart').disabled=busy||!unlockedPicked.length;
    for(const key of ['generateVariants','variantField','variantAmount','partAiRun','partPrompt']) $(key).disabled=restricted||multi;
    for(const key of ['tracePart','addRectangle','addEllipse','loadExample','toggleLock','vectorize','splitGranularity','lockOthers','marqueeTool','selectAllParts']) $(key).disabled=busy;
    $('tracePart').disabled=busy||triView;
    $('marqueeTool').disabled=busy||triView;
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
    $('partCount').textContent=items.length+' 个 · '+(pickedCount>1?'已选 '+pickedCount+' · ':'')+items.filter(part=>part.locked).length+' 锁定';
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
      button.append(element('span',part.name),element('small',part.locked?'已锁定':model.shapeNames[part.shape]));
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
      const allLocked=picked.every(p=>p.locked);
      $('toggleLock').textContent=picked.length>1?(allLocked?'全部解锁':'全部锁定'):(part.locked?'解除锁定':'锁定部件');
      $('toggleLock').setAttribute('aria-pressed',String(allLocked));
      if(part) for(const [key,control] of Object.entries(fields)) control.value=part[key];
    }
    syncTidy();
    $('shapeHint').textContent=trace?'在画布沿部件边缘拖动，松开后闭合轮廓。':
      marqueeMode?'在画布上拖出选框即可批量框选部件（按住 Shift 叠加选择），选好后可一起拖动、锁定、规整或按 Delete 删除。':
      picked.length>1?'已选中 '+picked.length+' 个部件：可直接一起拖动位置、批量锁定、规整或按 Delete 删除（Ctrl+Z 撤回）。':
      triView?'正视格拖动部件；侧视格左右拖、俯视格前后拖调整深度位置；方块手柄调整厚度。':
      items.length?'空白处拖动可框选，Ctrl+A 全选，Ctrl+Z 撤回；选中部件可拖动位置或改节点。':'添加基本形状，用「描轮廓」沿底图勾画，或用「矢量化并规整底图」自动拆分线稿。';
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
    if(sceneOpen&&parts().length) void syncSceneBlockFromParts();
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
  $('marqueeTool').onclick=()=>{
    marqueeMode=!marqueeMode;
    if(marqueeMode) trace=false;
    renderControls();renderCanvas();
  };
  $('tracePart').onclick=()=>{
    trace=!trace;
    if(trace) marqueeMode=false;
    renderControls();renderCanvas();
  };
  $('showReference').onchange=renderCanvas;
  $('triToggle').onchange=()=>{
    triView=$('triToggle').checked;
    if(triView&&sceneOpen) setSceneOpen(false);
    if(triView&&trace){ trace=false; $('tracePart').setAttribute('aria-pressed','false'); }
    if(triView&&marqueeMode){ marqueeMode=false; $('marqueeTool').setAttribute('aria-pressed','false'); }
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
    const nextLocked=!picked.every(p=>p.locked);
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
      return items.map(item=>({...item,locked:!keep.has(item.id)}));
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
    context.drawImage(image,0,0,sheet.width,sheet.height);
    const pixels=context.getImageData(0,0,sheet.width,sheet.height);
    const granularity=$('splitGranularity')?.value||'standard';
    const maxParts=granularity==='coarse'?6:granularity==='fine'?14:10;
    const minAreaFactor=granularity==='coarse'?0.0022:granularity==='fine'?0.0007:0.0012;
    const detected=vectorize.detectFromImage(pixels.data,sheet.width,sheet.height,
      {minPixels:Math.round(sheet.width*sheet.height/9000),minArea:sheet.width*sheet.height*minAreaFactor,maxParts,granularity});
    const found=detected.parts;
    if(!found.length) throw new Error('底图里没找到可拆分的轮廓线：可切换到「精细拆分」，或先回到草图跑一次「整理线稿」再试。');
    let created=0, curvedCount=0;
    const modeLabel=detected.mode==='render'?'三维轮廓分件':'线稿轮廓分件';
    const granLabel=granularity==='coarse'?'粗分':granularity==='fine'?'精细':'标准';
    await saveDraft((items,source0)=>{
      // 保留已锁定的部件，替换旧的未锁定部件，避免反复点拆分造成重叠重复（Ctrl+Z 可一键撤回）
      const next=items.filter(item=>item.locked);
      for(const candidate of found){
        try {
          const traced=model.tracePart(uid(),nextName(next),candidate.points,source0);
          const fit=model.regularize(traced,source0);
          const accept=fit.ok && (fit.target==='compound' ? fit.score>=.72 : fit.score>=.82);
          if(accept){
            next.push(fit.part);
          }else{
            // 非规则几何/复合矩形的有机轮廓自动转为平滑可调的完整贝塞尔曲线
            const smooth=model.regularize(traced,source0,{target:'curve'});
            if(smooth.ok){ next.push(smooth.part); curvedCount++; }
            else next.push(traced);
          }
          created++;
        }
        catch{ /* 轮廓不闭合或过于复杂：跳过，不打断其余部件 */ }
      }
      if(!created) throw new Error('识别到的轮廓不够闭合，可切换到「精细拆分」或先整理线稿再试。');
      return next;
    },()=>'已按'+modeLabel+'（'+granLabel+'）拆分为 '+created+' 个独立部件'
      +(curvedCount?'（含 '+curvedCount+' 条平滑曲线，可拖节点、框选或 Ctrl+Z 撤回）':'')+'。');
    if(created){ selected=null; selectedIds=new Set(); }
  }
  $('vectorize').onclick=()=>void task(vectorizeReference);
  $('splitGranularity').onchange=()=>{ if(asset()?.draft?.reference&&!busy) void task(vectorizeReference); };
  function removeSelectedParts(){
    const picked=selectedParts().filter(p=>!p.locked);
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
    if(!part||part.locked) return;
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
    const unlockedPolys=picked.filter(p=>!p.locked&&p.shape==='polygon');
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
    if(part.locked){hint.textContent='部件已锁定，先解除锁定再规整。';suggest.hidden=false;suggest.textContent='按建议规整';return;}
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
    const picked=selectedParts().filter(p=>!p.locked&&p.shape==='polygon');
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
    if(!part||part.locked) return;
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
    if(busy||trace||triView||part?.shape!=='polygon'||part.locked) return;
    const hit=model.nearestSegment(part,canvasPoint(event));
    if(hit.distance*canvas.getScreenCTM().a>10||hit.t<.002||hit.t>.998) return;
    const result=model.editNode(part,hit.index,'insert',hit.t);
    if(result.ok) pickedNode={id:part.id,index:hit.index+1};
    commitNodes(part,result,'已在线段上添加节点。');
    return true;
  }
  document.addEventListener('keydown',event=>{
    if(busy||gesture) return;
    const tag=document.activeElement?.tagName;
    if(tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT'||document.activeElement?.isContentEditable) return;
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
      if(part&&!part.locked&&pickedNode?.id===part.id&&selectedIds.size<=1){
        event.preventDefault();
        const result=model.editNode(part,pickedNode.index,'delete');
        if(result.ok) pickedNode=null;
        commitNodes(part,result,'已删除选中节点。');
      }else if(selectedParts().some(p=>!p.locked)){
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
      if(!part||part.locked) return;
      gesture={id:event.pointerId,kind:'scale',sx:Number(event.target.dataset.sx),sy:Number(event.target.dataset.sy),start,source:part,part};
    }else if(trace&&!layout){
      gesture={id:event.pointerId,points:[start]};
    }else if(marqueeMode&&!layout){
      gesture={id:event.pointerId,kind:'marquee',start,current:start,additive:event.shiftKey};
    }else{
      const nodeEl=event.target.closest('[data-node]');
      if(nodeEl){
        // P2 节点拖动：描线部件的锚点，未锁定时才可拖
        const part=parts().find(item=>item.id===nodeEl.dataset.part);
        if(part&&!part.locked&&part.shape==='polygon'){
          pickedNode={id:part.id,index:Number(nodeEl.dataset.node)};
          canvas.focus({preventScroll:true});
          selectSingle(part.id);renderControls();
          gesture={id:event.pointerId,control:nodeEl.dataset.control,kind:'node',index:Number(nodeEl.dataset.node),source:part,part,layout:null,invalid:false};
        }
      }else{
      const handle=event.target.closest('[data-handle]');
      if(handle){
        const part=parts().find(item=>item.id===handle.dataset.part);
        if(part&&!part.locked){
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
          const movers=selectedParts().filter(p=>!p.locked);
          if(!layout&&movers.length>1){
            gesture={id:event.pointerId,kind:'move-multi',start,sources:movers,movedMap:new Map(movers.map(p=>[p.id,p])),dx:0,dy:0};
          }else if(!part.locked){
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
  canvas.onpointermove=event=>{
    if(gesture?.id!==event.pointerId) return;
    const point=canvasPoint(event);
    if(gesture.points){
      const last=gesture.points.at(-1);
      if(gesture.points.length<700&&Math.hypot(last.x-point.x,last.y-point.y)>.9) gesture.points.push(point);
    }else if(gesture.kind==='node'){
      // P2：屏幕坐标 → 部件归一化局部坐标（逆旋转 + 逆缩放），自交/退化就保持上一合法形状
      const part=gesture.source;
      const angle=part.angle*Math.PI/180,c=Math.cos(angle),s=Math.sin(angle);
      const dx=point.x-part.x,dy=point.y-part.y;
      const local={x:(dx*c+dy*s)/(part.width||1),y:(-dx*s+dy*c)/(part.height||1)};
      const result=model.editNode(part,gesture.index,gesture.control||'anchor',local,event.altKey);
      if(result.ok){ gesture.part=result.part; gesture.invalid=false; }
      else gesture.invalid=true;
    }else if(gesture.kind==='scale'){
      const {source,start}=gesture,rad=source.angle*Math.PI/180;
      const dx=point.x-start.x,dy=point.y-start.y;
      const width=source.width+2*gesture.sx*(dx*Math.cos(rad)+dy*Math.sin(rad));
      const height=event.shiftKey?source.height*width/source.width:source.height+2*gesture.sy*(dy*Math.cos(rad)-dx*Math.sin(rad));
      try{gesture.part=model.updatePart([source],source.id,{width,height},asset())[0];}catch{}
    }else if(gesture.kind==='marquee'){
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
    renderCanvas();
  };
  canvas.onpointerup=event=>{
    if(gesture?.id!==event.pointerId) return;
    const final=gesture;
    gesture=undefined;renderCanvas();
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
  canvas.onpointercancel=()=>{gesture=undefined;renderCanvas();};

  $('partAiForm').onsubmit=event=>{
    event.preventDefault();
    const part=active(), draft=asset().draft;
    if(!part||part.locked) return;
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

  // ── P8 Krea 式 50/50 实时交互场景编辑（替代原实时辅助） ──
  const sceneApi=()=>window.WuyingSceneBoard;
  const sceneSwatches=['#d64538','#e87a2e','#e5b949','#6e9c4f','#6da9d8','#4d699e','#9e744f','#4e5058','#dfd3bc','#f4f4f2'];
  const SCENE_URL_CACHE_LIMIT=12;
  let sceneOpen=false, sceneBusy=false, scenePending=null, sceneTimer=0, sceneRevision=0;
  let scenePreviewUrl='', sceneSamplingUrl='', sceneResult=null, sceneAbort=null, sceneActiveAutomatic=false;
  let sceneTool='select', sceneSelected=null, sceneTier='speed';
  let scenePaintSeq=0, scenePaintRaf=0, sceneLastRenderedSig='';
  let scenePromptTimer=0, scenePendingPrompt=null;
  let sceneStrengthTimer=0, scenePendingStrength=null;
  let sceneWheelTimer=0, scenePendingWheel=null;
  const sceneBrush={color:'#d64538',size:38,opacity:.95,layer:'front'};
  const sceneItemUrls=new Map();

  function setSceneStatus(message,error=false){
    const el=$('sceneStatus');
    if(!el) return;
    el.textContent=message||'';
    el.dataset.error=String(!!error);
  }
  function sceneOf(){
    const api=sceneApi();
    return api?api.normalizeScene(asset()?.render?.scene):null;
  }
  async function writeScene(mutate,extraBlobs=[]){
    const api=sceneApi();
    if(!api) return null;
    let snapshot=null;
    try{
      doc=await store.change(current=>{
        const target=current.assets[id];
        if(!target) return;
        const scene=api.normalizeScene(target.render?.scene);
        mutate(scene);
        snapshot=scene;
        target.render={...(target.render||{}),scene};
      },extraBlobs);
      return snapshot;
    }catch(error){
      setSceneStatus('保存场景状态失败：'+(error?.message||'请稍后重试'),true);
      return null;
    }
  }
  async function flushScenePendingEdits(){
    const hasPrompt=scenePendingPrompt!==null;
    const hasStrength=scenePendingStrength!==null;
    const hasWheel=scenePendingWheel!==null;
    if(!hasPrompt&&!hasStrength&&!hasWheel) return;
    clearTimeout(scenePromptTimer); scenePromptTimer=0;
    clearTimeout(sceneStrengthTimer); sceneStrengthTimer=0;
    clearTimeout(sceneWheelTimer); sceneWheelTimer=0;
    const promptVal=scenePendingPrompt; scenePendingPrompt=null;
    const strengthVal=scenePendingStrength; scenePendingStrength=null;
    const wheelVal=scenePendingWheel; scenePendingWheel=null;
    await writeScene(scene=>{
      if(hasPrompt) scene.prompt=promptVal;
      if(hasStrength) scene.strength=strengthVal;
      if(hasWheel&&wheelVal){
        const target=findSceneItem(scene,wheelVal.kind,wheelVal.id);
        if(target) target.scale=wheelVal.scale;
      }
    });
  }
  function orbitDegrees(){
    return {
      azimuth:Math.round((orbit.az||0)*180/Math.PI),
      elevation:Math.round((orbit.el||0)*180/Math.PI)
    };
  }
  async function syncSceneBlockFromParts(){
    const list=parts();
    if(!list.length||!window.WuyingBlockRender?.renderBlockClayBlob) return false;
    try{
      const deg=orbitDegrees();
      const blob=await window.WuyingBlockRender.renderBlockClayBlob(list,640,640,deg.azimuth,deg.elevation);
      if(!blob) return false;
      const blobId=uid();
      await writeScene(scene=>{
        const base=scene.product||sceneApi().newProduct({blobId,source:'block'});
        scene.product={...base,blobId,cutoutBlobId:blobId,source:'block',angle:deg};
      },[{id:blobId,blob}]);
      sceneLastRenderedSig='';
      if(sceneOpen){
        await paintScene();
        setSceneStatus('已同步当前体块造型（水平 '+deg.azimuth+'° / 俯仰 '+deg.elevation+'°）。');
        scheduleSceneShot(200);
      }
      return true;
    }catch{ return false; }
  }
  function sceneProductSource(){
    const current=asset();
    if(current?.render?.mold?.blobId) return {blobId:current.render.mold.blobId,source:'mold'};
    if(current?.render?.final?.blobId) return {blobId:current.render.final.blobId,source:'final'};
    if(current?.draft?.reference?.blobId) return {blobId:current.draft.reference.blobId,source:'reference'};
    const layers=current?.layers||[];
    for(let i=layers.length-1;i>=0;i-=1){
      if(layers[i]?.visible!==false&&layers[i]?.blobId) return {blobId:layers[i].blobId,source:'layer'};
    }
    return null;
  }
  function sceneHasContent(scene){
    if(!scene) return false;
    return !!(scene.product||scene.props?.length||scene.strokes?.length||scene.blocks?.length||String(scene.prompt||'').trim());
  }
  function sceneSizes(){
    const stage=$('shapeStage');
    const current=asset();
    const srcW=current?.width||1024;
    const srcH=current?.height||768;
    if(sceneOpen&&stage&&stage.clientWidth>120&&stage.clientHeight>120){
      const cols=getComputedStyle(stage).gridTemplateColumns.trim().split(/\s+/).length;
      const stacked=cols===1;
      const dockReserve=stacked?176:160;
      const availW=stacked?Math.max(120,stage.clientWidth-32):Math.max(120,(stage.clientWidth-32-14)/2);
      const availH=stacked?Math.max(100,(stage.clientHeight-dockReserve-14)/2-28):Math.max(120,stage.clientHeight-dockReserve-30);
      const scale=Math.min(availW/srcW,availH/srcH);
      return {width:Math.max(96,Math.floor(srcW*scale)),height:Math.max(72,Math.floor(srcH*scale))};
    }
    const scale=Math.min(480/srcW,360/srcH);
    return {width:Math.max(96,Math.floor(srcW*scale)),height:Math.max(72,Math.floor(srcH*scale))};
  }
  function pruneSceneItemUrls(keepKeys=new Set()){
    for(const [key,url] of [...sceneItemUrls.entries()]){
      if(!keepKeys.has(key)&&sceneItemUrls.size>SCENE_URL_CACHE_LIMIT){
        URL.revokeObjectURL(url);
        sceneItemUrls.delete(key);
      }
    }
  }
  async function resolveSceneDisplayUrl(cacheKey,blobId,cutout=false){
    if(sceneItemUrls.has(cacheKey)){
      const hit=sceneItemUrls.get(cacheKey);
      sceneItemUrls.delete(cacheKey);
      sceneItemUrls.set(cacheKey,hit);
      return hit;
    }
    const blob=await store.getBlob(blobId).catch(()=>null);
    if(!blob) return '';
    let finalBlob=blob;
    if(cutout&&sceneApi()?.prepareProduct){
      try{
        const prepared=await sceneApi().prepareProduct(blob,{cacheKey:'disp:'+blobId});
        if(prepared?.canvas){
          finalBlob=await new Promise(resolve=>prepared.canvas.toBlob(b=>resolve(b||blob),'image/png'));
        }
      }catch{}
    }
    const url=URL.createObjectURL(finalBlob);
    sceneItemUrls.set(cacheKey,url);
    pruneSceneItemUrls(new Set([cacheKey]));
    return url;
  }
  function waitImgSize(img){
    return new Promise(resolve=>{
      if(img.naturalWidth>0) return resolve();
      img.addEventListener('load',resolve,{once:true});
      img.addEventListener('error',resolve,{once:true});
      setTimeout(resolve,2000);
    });
  }
  function paintSceneStrokeLayers(scene,width,height,activeStroke=null,onlyLayer=null){
    const api=sceneApi();
    if(!api) return;
    const list=activeStroke?[...(scene?.strokes||[]),activeStroke]:(scene?.strokes||[]);
    const targets=onlyLayer==='back'
      ?[['scenePaintBack','back']]
      :onlyLayer==='front'
        ?[['scenePaintFront','front']]
        :[['scenePaintBack','back'],['scenePaintFront','front']];
    for(const [canvasId,layerName] of targets){
      const c=$(canvasId);
      if(!c) continue;
      if(c.width!==width||c.height!==height){c.width=width;c.height=height;}
      const ctx=c.getContext('2d');
      ctx.clearRect(0,0,width,height);
      if(list.length) api.renderStrokes(ctx,list,width,height,layerName);
    }
  }
  function setSceneSelection(next){
    sceneSelected=next;
    for(const el of document.querySelectorAll('#sceneLayer .scene-item')){
      const match=!!next&&el.dataset.itemKind===next.kind&&el.dataset.itemId===next.id;
      el.dataset.selected=String(match);
    }
  }
  function setSceneTool(tool){
    sceneTool=tool==='brush'||tool==='erase'?tool:'select';
    const board=$('studioSceneBoard');
    if(board) board.dataset.sceneTool=sceneTool;
    for(const btn of document.querySelectorAll('[data-scene-tool]')){
      btn.setAttribute('aria-pressed',String(btn.dataset.sceneTool===sceneTool));
    }
    if(sceneTool!=='select') setSceneSelection(null);
    const cursor=$('sceneBrushCursor');
    if(cursor&&sceneTool==='select') cursor.hidden=true;
    const tip=$('sceneTip');
    if(tip){
      tip.textContent=sceneTool==='brush'
        ?'画笔模式：直接涂色块/画人物 · 右侧实时生成实景'
        :sceneTool==='erase'
          ?'橡皮模式：擦除当前层的手绘笔迹'
          :'选择模式：拖动移动 · 拉四角缩放 · Delete 删除';
    }
  }
  function syncBrushUi(){
    const dot=$('sceneColorDot');
    if(dot) dot.style.background=sceneBrush.color;
    const summary=$('sceneBrushSummary');
    if(summary) summary.textContent=Math.round(sceneBrush.size)+'px';
    const colorInput=$('sceneBrushColor');
    if(colorInput&&document.activeElement!==colorInput) colorInput.value=sceneBrush.color;
    const opInput=$('sceneBrushOpacity');
    if(opInput) opInput.value=String(Math.round(sceneBrush.opacity*100));
    const opOut=$('sceneBrushOpacityVal');
    if(opOut) opOut.textContent=Math.round(sceneBrush.opacity*100)+'%';
    const szInput=$('sceneBrushSize');
    if(szInput) szInput.value=String(Math.round(sceneBrush.size));
    const szOut=$('sceneBrushSizeVal');
    if(szOut) szOut.textContent=Math.round(sceneBrush.size)+' px';
    for(const sw of document.querySelectorAll('#sceneSwatches .scene-swatch')){
      sw.setAttribute('aria-pressed',String(sw.dataset.color?.toLowerCase()===sceneBrush.color.toLowerCase()));
    }
    for(const btn of document.querySelectorAll('[data-paint-layer]')){
      btn.setAttribute('aria-pressed',String(btn.dataset.paintLayer===sceneBrush.layer));
    }
  }
  function createSceneItemEl(kind,itemId){
    const wrap=document.createElement('div');
    wrap.className='scene-item';
    wrap.dataset.itemKind=kind;
    wrap.dataset.itemId=itemId;
    wrap.dataset.selected='false';
    const img=document.createElement('img');
    if(kind==='product') img.id='sceneProduct';
    img.alt=kind==='product'?'场景中的产品':'场景素材';
    img.draggable=false;
    wrap.append(img);
    for(const corner of ['nw','ne','sw','se']){
      const handle=document.createElement('span');
      handle.className='scene-handle';
      handle.dataset.corner=corner;
      wrap.append(handle);
    }
    const del=document.createElement('button');
    del.type='button';
    del.className='scene-item-del';
    del.title='删除对象';
    del.setAttribute('aria-label','删除对象');
    del.textContent='×';
    del.addEventListener('pointerdown',event=>event.stopPropagation());
    del.addEventListener('click',event=>{
      event.stopPropagation();
      void removeSceneItem(kind,itemId);
    });
    wrap.append(del);
    bindSceneItem(wrap,img,kind,itemId);
    return wrap;
  }
  async function removeSceneItem(kind,itemId){
    await writeScene(scene=>{
      if(kind==='product') scene.product=null;
      else scene.props=(scene.props||[]).filter(p=>p.id!==itemId);
    });
    setSceneSelection(null);
    await paintScene();
    scheduleSceneShot();
  }
  async function paintScene(){
    const api=sceneApi();
    if(!api||!sceneOpen) return;
    const paintId=++scenePaintSeq;
    const scene=sceneOf();
    const current=asset();
    if(!scene||!current) return;
    const {width,height}=sceneSizes();
    const host=$('studioSceneBoard');
    host.style.width=width+'px';
    host.style.height=height+'px';
    const previewFrame=$('scenePreviewFrame');
    if(previewFrame){
      previewFrame.style.width=width+'px';
      previewFrame.style.height=height+'px';
    }
    const bd=$('sceneBackdrop');
    if(bd.width!==width||bd.height!==height){bd.width=width;bd.height=height;}
    const context=bd.getContext('2d');
    context.fillStyle=scene.backdrop;
    context.fillRect(0,0,width,height);
    for(const block of [...scene.blocks].sort((a,b)=>b.y-a.y)){
      context.fillStyle=block.color;
      context.fillRect(block.x*width,block.y*height,block.w*width,block.h*height);
    }
    paintSceneStrokeLayers(scene,width,height);
    const layer=$('sceneLayer');
    const wanted=[];
    for(const prop of scene.props||[]){
      wanted.push({kind:'prop',id:prop.id,item:prop,blobId:prop.blobId,cutout:true});
    }
    if(scene.product){
      const imageId=scene.product.cutoutBlobId||scene.product.blobId;
      wanted.push({kind:'product',id:'product',item:scene.product,blobId:imageId,fallbackBlobId:scene.product.blobId,cutout:!scene.product.cutoutBlobId});
    }
    const wantedKeys=new Set(wanted.map(entry=>entry.kind+':'+entry.id));
    for(const child of [...layer.querySelectorAll('.scene-item')]){
      const key=child.dataset.itemKind+':'+child.dataset.itemId;
      if(!wantedKeys.has(key)) child.remove();
    }
    const empty=$('sceneEmpty');
    if(empty) empty.hidden=!!(scene.product||(scene.props&&scene.props.length)||(scene.strokes&&scene.strokes.length));
    const activeCacheKeys=new Set();
    for(const entry of wanted){
      if(paintId!==scenePaintSeq||!sceneOpen) return;
      let wrap=layer.querySelector(`.scene-item[data-item-kind="${entry.kind}"][data-item-id="${entry.id}"]`);
      if(!wrap){
        wrap=createSceneItemEl(entry.kind,entry.id);
        layer.append(wrap);
      }
      const img=wrap.querySelector('img');
      const cacheKey=entry.blobId+(entry.cutout?':cutout':':raw');
      activeCacheKeys.add(cacheKey);
      if(img.dataset.blob!==cacheKey){
        let url=await resolveSceneDisplayUrl(cacheKey,entry.blobId,entry.cutout);
        if(paintId!==scenePaintSeq||!sceneOpen) return;
        if(!url&&entry.fallbackBlobId){
          const fbKey=entry.fallbackBlobId+':cutout';
          activeCacheKeys.add(fbKey);
          url=await resolveSceneDisplayUrl(fbKey,entry.fallbackBlobId,true);
          if(paintId!==scenePaintSeq||!sceneOpen) return;
        }
        if(!url) continue;
        img.dataset.blob=cacheKey;
        img.src=url;
        await waitImgSize(img);
        if(paintId!==scenePaintSeq||!sceneOpen) return;
      }
      const box=api.productBox(entry.item,width,height,img.naturalWidth||1,img.naturalHeight||1);
      if(!box) continue;
      wrap.style.left=box.left+'px';
      wrap.style.top=box.top+'px';
      wrap.style.width=box.width+'px';
      wrap.style.height=box.height+'px';
      wrap.style.transform='rotate('+(Number(entry.item.rotate)||0)+'deg)';
      const isPicked=!!sceneSelected&&sceneSelected.kind===entry.kind&&sceneSelected.id===entry.id;
      wrap.dataset.selected=String(isPicked);
    }
    pruneSceneItemUrls(activeCacheKeys);
  }
  function findSceneItem(scene,kind,itemId){
    if(!scene) return null;
    if(kind==='product') return scene.product;
    return (scene.props||[]).find(p=>p.id===itemId)||null;
  }
  function bindSceneItem(wrap,img,kind,itemId){
    let drag=null;
    const api=sceneApi();
    wrap.addEventListener('pointerdown',event=>{
      if(event.button!==0||sceneTool!=='select') return;
      event.preventDefault();
      event.stopPropagation();
      setSceneSelection({kind,id:itemId});
      const rect=$('studioSceneBoard').getBoundingClientRect();
      const scene=sceneOf();
      const item=findSceneItem(scene,kind,itemId);
      if(!item) return;
      const handle=event.target.closest('.scene-handle');
      if(handle){
        const box=api.productBox(item,rect.width,rect.height,img.naturalWidth||1,img.naturalHeight||1);
        const cx=rect.left+box.centerX, cy=rect.top+box.baseY-box.height/2;
        const startDist=Math.max(12,Math.hypot(event.clientX-cx,event.clientY-cy));
        drag={mode:'resize',cx,cy,startDist,scale:item.scale,width:rect.width,height:rect.height,item};
      }else{
        drag={mode:'move',startX:event.clientX,startY:event.clientY,x:item.x,y:item.y,width:rect.width,height:rect.height};
      }
      wrap.dataset.drag='true';
      wrap.setPointerCapture(event.pointerId);
    });
    wrap.addEventListener('pointermove',event=>{
      if(!drag) return;
      const scene=sceneOf();
      const item=findSceneItem(scene,kind,itemId);
      if(!item) return;
      if(drag.mode==='resize'){
        const dist=Math.max(8,Math.hypot(event.clientX-drag.cx,event.clientY-drag.cy));
        const nextScale=Math.min(1.4,Math.max(.08,drag.scale*(dist/drag.startDist)));
        drag.nextScale=nextScale;
        const box=api.productBox({...item,scale:nextScale},drag.width,drag.height,img.naturalWidth||1,img.naturalHeight||1);
        if(!box) return;
        wrap.style.left=box.left+'px';wrap.style.top=box.top+'px';wrap.style.width=box.width+'px';wrap.style.height=box.height+'px';
        return;
      }
      const x=Math.min(1.08,Math.max(-.08,drag.x+(event.clientX-drag.startX)/drag.width));
      const y=Math.min(1.06,Math.max(.06,drag.y+(event.clientY-drag.startY)/drag.height));
      const box=api.productBox({...item,x,y},drag.width,drag.height,img.naturalWidth||1,img.naturalHeight||1);
      if(!box) return;
      wrap.style.left=box.left+'px';wrap.style.top=box.top+'px';
    });
    wrap.addEventListener('pointerup',async event=>{
      if(!drag) return;
      const currentDrag=drag;
      drag=null;
      wrap.dataset.drag='false';
      if(currentDrag.mode==='resize'){
        if(!currentDrag.nextScale) return;
        await writeScene(scene=>{
          const target=findSceneItem(scene,kind,itemId);
          if(target) target.scale=currentDrag.nextScale;
        });
        scheduleSceneShot(220);
        return;
      }
      const deltaX=event.clientX-currentDrag.startX, deltaY=event.clientY-currentDrag.startY;
      if(Math.abs(deltaX)<1&&Math.abs(deltaY)<1) return;
      await writeScene(scene=>{
        const target=findSceneItem(scene,kind,itemId);
        if(!target) return;
        target.x=Math.min(1.08,Math.max(-.08,currentDrag.x+deltaX/currentDrag.width));
        target.y=Math.min(1.06,Math.max(.06,currentDrag.y+deltaY/currentDrag.height));
      });
      scheduleSceneShot(220);
    });
    const cancelDrag=()=>{
      if(!drag) return;
      drag=null;
      wrap.dataset.drag='false';
      void paintScene();
    };
    wrap.addEventListener('pointercancel',cancelDrag);
    wrap.addEventListener('lostpointercapture',cancelDrag);
    wrap.addEventListener('wheel',event=>{
      if(sceneTool!=='select') return;
      event.preventDefault();
      const scene=sceneOf();
      const item=findSceneItem(scene,kind,itemId);
      if(!item) return;
      const baseScale=scenePendingWheel&&scenePendingWheel.kind===kind&&scenePendingWheel.id===itemId
        ?scenePendingWheel.scale:item.scale;
      const scale=Math.min(1.4,Math.max(.08,baseScale*(event.deltaY>0?.94:1.06)));
      scenePendingWheel={kind,id:itemId,scale};
      const rect=$('studioSceneBoard').getBoundingClientRect();
      const box=api.productBox({...item,scale},rect.width,rect.height,img.naturalWidth||1,img.naturalHeight||1);
      if(box){
        wrap.style.left=box.left+'px';wrap.style.top=box.top+'px';wrap.style.width=box.width+'px';wrap.style.height=box.height+'px';
      }
      clearTimeout(sceneWheelTimer);
      sceneWheelTimer=setTimeout(async()=>{
        await flushScenePendingEdits();
        scheduleSceneShot(200);
      },160);
    },{passive:false});
  }
  function bindScenePaintCanvas(){
    const front=$('scenePaintFront');
    const cursor=$('sceneBrushCursor');
    const board=$('studioSceneBoard');
    if(!front||!board) return;
    let activeStroke=null, lastClient=null, cachedSceneForPaint=null;
    const scheduleStrokeRedraw=()=>{
      if(scenePaintRaf) return;
      scenePaintRaf=requestAnimationFrame(()=>{
        scenePaintRaf=0;
        if(!activeStroke||!sceneOpen) return;
        paintSceneStrokeLayers(cachedSceneForPaint||sceneOf(),front.width,front.height,activeStroke,activeStroke.layer);
      });
    };
    const updateCursor=event=>{
      if(!cursor) return;
      if(sceneTool==='select'){cursor.hidden=true;return;}
      const rect=board.getBoundingClientRect();
      const x=event.clientX-rect.left, y=event.clientY-rect.top;
      const d=Math.max(6,sceneBrush.size);
      cursor.hidden=false;
      cursor.style.left=x+'px';cursor.style.top=y+'px';cursor.style.width=d+'px';cursor.style.height=d+'px';
      cursor.style.background=sceneTool==='erase'?'rgba(255,255,255,0.2)':sceneBrush.color+'44';
    };
    front.addEventListener('pointerenter',updateCursor);
    front.addEventListener('pointerleave',()=>{if(cursor&&!activeStroke) cursor.hidden=true;});
    front.addEventListener('pointerdown',event=>{
      if(event.button!==0||sceneTool==='select') return;
      event.preventDefault();
      const pop=$('sceneBrushPop');
      if(pop&&!pop.hidden){pop.hidden=true;$('sceneBrushPopBtn')?.setAttribute('aria-expanded','false');}
      const rect=front.getBoundingClientRect();
      if(!(rect.width>0)||!(rect.height>0)) return;
      const nx=Math.min(1,Math.max(0,(event.clientX-rect.left)/rect.width));
      const ny=Math.min(1,Math.max(0,(event.clientY-rect.top)/rect.height));
      const relSize=sceneBrush.size/Math.max(1,Math.min(rect.width,rect.height));
      cachedSceneForPaint=sceneOf();
      activeStroke=sceneApi().newStroke({
        color:sceneBrush.color,size:relSize,opacity:sceneBrush.opacity,
        erase:sceneTool==='erase',layer:sceneBrush.layer,points:[{x:nx,y:ny}]
      });
      lastClient={x:event.clientX,y:event.clientY};
      front.setPointerCapture(event.pointerId);
      const empty=$('sceneEmpty');
      if(empty) empty.hidden=true;
      paintSceneStrokeLayers(cachedSceneForPaint,front.width,front.height,activeStroke,activeStroke.layer);
      updateCursor(event);
    });
    front.addEventListener('pointermove',event=>{
      updateCursor(event);
      if(!activeStroke) return;
      if(lastClient&&Math.hypot(event.clientX-lastClient.x,event.clientY-lastClient.y)<2) return;
      lastClient={x:event.clientX,y:event.clientY};
      const rect=front.getBoundingClientRect();
      const nx=Math.min(1,Math.max(0,(event.clientX-rect.left)/rect.width));
      const ny=Math.min(1,Math.max(0,(event.clientY-rect.top)/rect.height));
      activeStroke.points.push({x:nx,y:ny});
      scheduleStrokeRedraw();
    });
    const finishStroke=async()=>{
      if(!activeStroke) return;
      if(scenePaintRaf){cancelAnimationFrame(scenePaintRaf);scenePaintRaf=0;}
      const committed=activeStroke;
      activeStroke=null;lastClient=null;cachedSceneForPaint=null;
      await writeScene(scene=>{scene.strokes=[...(scene.strokes||[]),committed];});
      paintSceneStrokeLayers(sceneOf(),front.width,front.height,null,committed.layer);
      scheduleSceneShot(180);
    };
    front.addEventListener('pointerup',()=>void finishStroke());
    front.addEventListener('pointercancel',()=>void finishStroke());
    front.addEventListener('lostpointercapture',()=>void finishStroke());
  }
  function setScenePreviewState(dotState,text,elapsed=''){
    const dot=$('scenePreviewDot');
    if(dot) dot.dataset.state=dotState;
    const label=$('scenePreviewState');
    if(label) label.textContent=text;
    const time=$('scenePreviewTime');
    if(time) time.textContent=elapsed;
    const progress=$('scenePreviewProgress');
    if(progress) progress.hidden=dotState!=='running';
    const retry=$('scenePreviewRetry');
    if(retry) retry.hidden=dotState!=='error';
  }
  function setSceneAdoptEnabled(enabled){
    const adopt=$('sceneAdopt');
    if(adopt) adopt.disabled=!enabled;
    const dockAdopt=$('sceneDockAdopt');
    if(dockAdopt) dockAdopt.disabled=!enabled;
    const toRender=$('sceneToRender');
    if(toRender) toRender.disabled=!enabled;
  }
  function showSceneSampling(blob){
    if(!blob||!sceneOpen) return;
    if(sceneSamplingUrl) URL.revokeObjectURL(sceneSamplingUrl);
    sceneSamplingUrl=URL.createObjectURL(blob);
    const img=$('sceneSamplingImage');
    if(img){img.src=sceneSamplingUrl;img.hidden=false;}
    const empty=$('scenePreviewEmpty');
    if(empty) empty.hidden=true;
  }
  function clearSceneSampling(){
    const img=$('sceneSamplingImage');
    if(img){img.hidden=true;img.removeAttribute('src');}
    if(sceneSamplingUrl){URL.revokeObjectURL(sceneSamplingUrl);sceneSamplingUrl='';}
  }
  function showScenePreview(blob,elapsedMs=0){
    if(scenePreviewUrl) URL.revokeObjectURL(scenePreviewUrl);
    scenePreviewUrl=URL.createObjectURL(blob);
    const img=$('scenePreviewImage');
    img.src=scenePreviewUrl;img.hidden=false;
    clearSceneSampling();
    const empty=$('scenePreviewEmpty');
    if(empty) empty.hidden=true;
    $('scenePreview').hidden=false;
    const sec=elapsedMs>0?(elapsedMs/1000).toFixed(1)+' s':'';
    setScenePreviewState('fresh','已同步最新画面',sec);
  }
  const cutoutFallbacks=new Set();
  async function prepareSceneCutout(product,modelPrefs,revision){
    if(!product||(product.cutoutBlobId&&await store.getBlob(product.cutoutBlobId))) return;
    const sourceId=product.blobId;
    const cacheKey=(modelPrefs.endpoint||'')+'|'+sourceId;
    if(!modelPrefs.endpoint||cutoutFallbacks.has(cacheKey)) return;
    try{
      const source=await store.getBlob(sourceId);
      if(!source) return;
      const prepared=await sceneApi().prepareProduct(source);
      if(!prepared.cutout){cutoutFallbacks.add(cacheKey);return;}
      if(sceneOpen&&revision===sceneRevision) setSceneStatus('正在分离产品与原背景…');
      const {blob}=await window.WuyingComfy.runImageTool({
        kind:'cutout',endpoint:modelPrefs.endpoint,sourceImage:source,slot:'scene-cutout-'+id.slice(0,28)
      });
      const check=await sceneApi().prepareProduct(blob);
      if(check.cutout||!check.alpha.some(a=>a>=230)) throw new Error('没有得到可用的透明主体。');
      const blobId=uid();
      doc=await store.change(current=>{
        const target=current.assets[id]?.render?.scene?.product;
        if(target?.blobId===sourceId) target.cutoutBlobId=blobId;
      },[{id:blobId,blob}]);
      product.cutoutBlobId=blobId;
      if(sceneOpen&&sceneOf()?.product?.blobId===sourceId) void paintScene();
    }catch{
      cutoutFallbacks.add(cacheKey);
      if(sceneOpen&&revision===sceneRevision) setSceneStatus('暂用基础抠图处理原背景。');
    }
  }
  function sceneBriefDirective(){
    const brief=asset()?.flow?.brief||{};
    return [$('partPrompt')?.value?.trim(),brief.category,brief.text].filter(Boolean).join(', ');
  }
  async function shotScene(automatic=false,{force=false}={}){
    if(!sceneOpen) return;
    if(!automatic) clearTimeout(sceneTimer);
    await flushScenePendingEdits();
    const scene=sceneOf();
    if(!scene) return;
    if(!sceneHasContent(scene)){
      setSceneStatus('先在左侧画几笔色块、导入素材或放入造型，再开始实时渲染。',true);
      setScenePreviewState('idle','等待场景输入');
      return;
    }
    if(sceneBusy){
      scenePending=scenePending===false?false:automatic;
      if(sceneActiveAutomatic&&sceneAbort){try{sceneAbort.abort();}catch{}}
      return;
    }
    const modelPrefs=flow.modelPrefs();
    const source=asset();
    const longEdge=automatic?(sceneTier==='quality'?896:sceneTier==='balanced'?768:640):1024;
    const scale=Math.min(1,longEdge/Math.max(source.width,source.height));
    const size={width:Math.round(source.width*scale),height:Math.round(source.height*scale)};
    const extraPrompt=[
      sceneBriefDirective(),
      window.WuyingBlockRender?.lockedMaterialDirective
        ?window.WuyingBlockRender.lockedMaterialDirective(asset(),{lang:/^qwen[_ ]?image[_ ]?2\.?1/i.test(String(modelPrefs.checkpoint||''))?'zh':'en'})
        :''
    ].filter(Boolean).join(' ');
    const renderSig=(sceneApi()?.sceneSignature?sceneApi().sceneSignature(scene,size,extraPrompt):'')
      +'|'+String(modelPrefs.checkpoint||'')+'|'+(automatic?sceneTier:'final');
    if(automatic&&!force&&sceneResult&&renderSig&&renderSig===sceneLastRenderedSig){
      setSceneAdoptEnabled(true);
      setScenePreviewState('fresh','已同步最新画面');
      return;
    }
    const revision=sceneRevision;
    const startedAt=performance.now();
    sceneAbort=new AbortController();
    sceneActiveAutomatic=!!automatic;
    setSceneAdoptEnabled(false);
    sceneBusy=true;
    $('sceneShot').disabled=true;
    const dockShot=$('sceneDockShot');
    if(dockShot) dockShot.disabled=true;
    setScenePreviewState('running',automatic?'实时渲染中…':'高清渲染中…');
    setSceneStatus(automatic?'正在实时合成实景…':'正在生成高清实景…');
    try{
      const isQwen=/^qwen[_ ]?image[_ ]?2\.?1/i.test(String(modelPrefs.checkpoint||''));
      if(scene.product&&!isQwen) await prepareSceneCutout(scene.product,modelPrefs,revision);
      if(!sceneOpen||revision!==sceneRevision) return;
      let deliveryProfile=null;
      if(!automatic&&modelPrefs.provider==='imageapi'&&modelPrefs.apiProfileId&&window.WuyingPlatformApi?.getProfile){
        deliveryProfile=await window.WuyingPlatformApi.getProfile(modelPrefs.apiProfileId,{signal:sceneAbort.signal}).catch(()=>null);
      }
      const runner=window.WuyingWorkspaceRender.renderKreaScene||window.WuyingWorkspaceRender.renderSceneBoard;
      const blob=await runner({
        scene,size,prompt:extraPrompt,
        liveTier:automatic?sceneTier:undefined,
        resolve:blobId=>store.getBlob(blobId),
        provider:!automatic?modelPrefs.provider:'comfy',
        cloudModel:modelPrefs.cloudModel,
        apiProfile:deliveryProfile,
        fallbackEndpoint:modelPrefs.endpoint,
        fallbackCheckpoint:modelPrefs.checkpoint,
        endpoint:modelPrefs.endpoint,
        checkpoint:modelPrefs.checkpoint,
        controlnet:modelPrefs.controlnet,
        seed:scene.seed||Number.parseInt(id.slice(0,8),16),
        slot:'scene-'+id.slice(0,28),
        signal:sceneAbort.signal,
        onPreview:previewBlob=>{
          if(sceneOpen&&revision===sceneRevision) showSceneSampling(previewBlob);
        },
        onStatus:message=>{
          if(!sceneOpen||revision!==sceneRevision) return;
          const text=typeof message==='string'?message:'正在实时渲染…';
          setSceneStatus(text);
          setScenePreviewState('running',text);
        }
      });
      if(!sceneOpen||revision!==sceneRevision) return;
      sceneResult=blob;
      sceneLastRenderedSig=renderSig;
      setSceneAdoptEnabled(true);
      showScenePreview(blob,performance.now()-startedAt);
      setSceneStatus('实时实景已更新，可点「采用为版本」或「以此图进渲染」。');
    }catch(error){
      if(error?.name==='AbortError'||sceneAbort?.signal?.aborted){
        clearSceneSampling();
      }else if(sceneOpen&&revision===sceneRevision){
        clearSceneSampling();
        if(sceneResult) setSceneAdoptEnabled(true);
        const detail=error?.message||'生成失败';
        setScenePreviewState('error',sceneResult?'更新失败（保留上一帧）':detail);
        setSceneStatus(detail+(sceneResult?' · 已保留上一帧，可点击「重试」。':''),true);
      }
    }finally{
      sceneBusy=false;sceneActiveAutomatic=false;sceneAbort=null;
      $('sceneShot').disabled=false;
      if(dockShot) dockShot.disabled=false;
      const next=scenePending;
      scenePending=null;
      if(sceneOpen&&next!==null&&(!next||$('sceneLive').checked)) void shotScene(next);
    }
  }
  function scheduleSceneShot(delayMs=240){
    sceneRevision+=1;
    if(scenePending!==false) scenePending=null;
    if(!sceneResult) setSceneAdoptEnabled(false);
    if(sceneResult) setScenePreviewState('stale','画布已更新 · 准备渲染');
    clearTimeout(sceneTimer);
    if(!$('sceneLive').checked||!sceneOpen||!sceneHasContent(sceneOf())) return;
    if(sceneBusy&&sceneActiveAutomatic&&sceneAbort){
      if(scenePending!==false) scenePending=true;
      try{sceneAbort.abort();}catch{}
      return;
    }
    sceneTimer=setTimeout(()=>{if(sceneOpen&&$('sceneLive').checked) void shotScene(true);},delayMs);
  }
  function syncSceneControls(){
    const api=sceneApi();
    const scene=sceneOf();
    if(!api||!scene) return;
    for(const button of document.querySelectorAll('#scenePresets [data-preset]')){
      button.setAttribute('aria-pressed',String(button.dataset.preset===scene.scene));
    }
    for(const button of document.querySelectorAll('#sceneLightings [data-lighting]')){
      button.setAttribute('aria-pressed',String(button.dataset.lighting===scene.lighting));
    }
    for(const button of document.querySelectorAll('#sceneMaterials [data-material]')){
      button.setAttribute('aria-pressed',String(button.dataset.material===scene.material));
    }
    if(document.activeElement!==$('scenePrompt')&&scenePendingPrompt===null) $('scenePrompt').value=scene.prompt||'';
    const dockPrompt=$('sceneDockPrompt');
    if(dockPrompt&&document.activeElement!==dockPrompt&&scenePendingPrompt===null) dockPrompt.value=scene.prompt||'';
    const dockLive=$('sceneDockLive');
    if(dockLive) dockLive.checked=$('sceneLive').checked;
    const strengthPct=Math.round((scenePendingStrength!==null?scenePendingStrength:(Number(scene.strength)||.68))*100);
    const strengthInput=$('sceneStrength');
    if(strengthInput&&document.activeElement!==strengthInput&&scenePendingStrength===null) strengthInput.value=String(strengthPct);
    const strengthOut=$('sceneStrengthVal');
    if(strengthOut) strengthOut.textContent=strengthPct+'%';
    for(const btn of document.querySelectorAll('#sceneTier [data-scene-tier]')){
      btn.setAttribute('aria-pressed',String(btn.dataset.sceneTier===sceneTier));
    }
    $('sceneBackdropInput').value=scene.backdrop||'#f0eeea';
    $('sceneToggle').setAttribute('aria-pressed',String(sceneOpen));
    $('sceneToggle').textContent=sceneOpen?'关闭实时预览':'开启实时预览';
    syncBrushUi();
  }
  function setSceneOpen(on){
    const stage=$('shapeStage');
    const sheet=$('shapeSheet');
    sceneOpen=!!on;
    if(on){
      if(triView){triView=false;$('triToggle').checked=false;}
      if(trace){trace=false;$('tracePart').setAttribute('aria-pressed','false');}
      if(marqueeMode){marqueeMode=false;$('marqueeTool').setAttribute('aria-pressed','false');}
      if(stage) stage.dataset.scene='true';
    }else{
      void flushScenePendingEdits();
      clearTimeout(sceneTimer);
      if(scenePaintRaf){cancelAnimationFrame(scenePaintRaf);scenePaintRaf=0;}
      try{sceneAbort?.abort();}catch{}
      sceneRevision+=1;scenePending=null;sceneResult=null;sceneLastRenderedSig='';
      setSceneAdoptEnabled(false);
      clearSceneSampling();
      const img=$('scenePreviewImage');
      if(img){img.hidden=true;img.removeAttribute('src');}
      if(scenePreviewUrl){URL.revokeObjectURL(scenePreviewUrl);scenePreviewUrl='';}
      const empty=$('scenePreviewEmpty');
      if(empty) empty.hidden=false;
      setScenePreviewState('idle','等待场景输入');
      if(stage) delete stage.dataset.scene;
      const pop=$('sceneBrushPop');
      if(pop) pop.hidden=true;
      for(const url of sceneItemUrls.values()) URL.revokeObjectURL(url);
      sceneItemUrls.clear();
      sceneApi()?.clearPreparedCache?.();
    }
    if(sheet) sheet.hidden=sceneOpen;
    $('studioSceneBoard').hidden=!sceneOpen;
    $('scenePreview').hidden=!sceneOpen;
    const dock=$('sceneDock');
    if(dock) dock.hidden=!sceneOpen;
    const sceneMore=$('sceneMore');
    if(sceneOpen&&sceneMore) sceneMore.open=true;
    syncSceneControls();
    if(sceneOpen) void paintScene();
    else {renderControls();renderCanvas();}
  }
  async function placeSceneProduct(){
    const api=sceneApi();
    if(!api) return;
    if(parts().length&&window.WuyingBlockRender?.renderBlockClayBlob){
      if(!sceneOpen) setSceneOpen(true);
      const ok=await syncSceneBlockFromParts();
      if(ok){
        setSceneTool('select');
        setSceneSelection({kind:'product',id:'product'});
        return;
      }
    }
    const source=sceneProductSource();
    if(!source){
      setSceneStatus('还没有部件造型或白模。你可以先添加部件、直接画笔涂色，或导入素材。',true);
      return;
    }
    await writeScene(scene=>{
      const base=scene.product||api.newProduct(source);
      scene.product={...base,blobId:source.blobId,source:source.source};
      if(base.blobId!==source.blobId) delete scene.product.cutoutBlobId;
    });
    if(!sceneOpen) setSceneOpen(true);
    setSceneTool('select');
    setSceneSelection({kind:'product',id:'product'});
    await paintScene();
    const label=source.source==='mold'?'白模':source.source==='final'?'效果图':source.source==='reference'?'底图':'当前图层';
    setSceneStatus(label+'已放入场景，拖动摆放或拉角缩放。');
    scheduleSceneShot(220);
  }
  async function importScenePropFile(file){
    if(!file) return;
    const api=sceneApi();
    if(!api) return;
    const blobId=uid();
    const jitterX=(Math.random()-.5)*.18;
    const jitterY=(Math.random()-.5)*.08;
    const prop=api.newProp({
      blobId,
      x:Math.min(.82,Math.max(.18,.42+jitterX)),
      y:Math.min(.88,Math.max(.45,.76+jitterY)),
      scale:.36,
      name:file.name||'素材'
    });
    await writeScene(scene=>{scene.props=[...(scene.props||[]),prop];},[{id:blobId,blob:file}]);
    if(!sceneOpen) setSceneOpen(true);
    setSceneTool('select');
    setSceneSelection({kind:'prop',id:prop.id});
    await paintScene();
    setSceneStatus('已导入素材并自动去白底，拖动摆放位置。');
    scheduleSceneShot(220);
  }
  async function adoptSceneResult(){
    if(!sceneResult) return;
    const blob=sceneResult, blobId=uid(), childId=uid();
    await task(async()=>{
      doc=await store.change(current=>{
        const parent=current.assets[id];
        if(!parent) return;
        const time=Date.now();
        const front=parent.design?.views?.front;
        if(front) front.renderBase={blobId,parts:structuredClone(parent.draft?.parts||[]),revision:parent.draft?.revision||uid()};
        parent.updatedAt=time;
        const child=structuredClone(parent);
        Object.assign(child,{id:childId,name:parent.name+' · 实时场景',...childPosition(current,parent,0),createdAt:time,adopted:true,
          layers:[{id:uid(),kind:'image',name:'采用的实时场景',blobId,opacity:1,visible:true}]});
        current.assets[childId]=child;
      },[{id:blobId,blob}]);
      setSceneStatus('已采用实时场景并保存为新版本。');
      show('已采用实时场景并保存版本。');
    });
  }
  async function sendSceneToRender(){
    if(!sceneResult) return;
    const blob=sceneResult, blobId=uid();
    await task(async()=>{
      doc=await store.change(current=>{
        const target=current.assets[id];
        if(!target) return;
        target.layers ||= [];
        const existingIdx=target.layers.findIndex(l=>l.kind==='image'&&l.fromRefine);
        const layer={id:uid(),name:'微调实时场景底图',kind:'image',blobId,visible:true,opacity:1,fromRefine:true};
        if(existingIdx>=0) target.layers.splice(existingIdx,1,layer);
        else target.layers.push(layer);
        const next={...(target.flow||{}),stage:'render'};
        next.stages={...(target.flow?.stages||{})};
        if(target.draft?.revision) stageBook.capture(next,'refine',{revision:target.draft.revision});
        target.flow=next;
        target.updatedAt=Date.now();
      },[{id:blobId,blob}]);
      location.assign(stepHref.render);
    });
  }
  function buildSceneControls(){
    const api=sceneApi();
    if(!api) return;
    const fill=(host,items,key,pick)=>{
      host.replaceChildren(...items.map(item=>{
        const button=document.createElement('button');
        button.type='button';
        button.textContent=item.label;
        button.dataset[key]=item.id;
        button.setAttribute('aria-pressed','false');
        button.addEventListener('click',()=>void pick(item));
        return button;
      }));
    };
    fill($('scenePresets'),api.sampleScenes,'preset',async item=>{
      await writeScene(scene=>{
        scene.backdrop=item.backdrop;
        scene.blocks=item.blocks.map((block,index)=>({id:'scene-block-'+index,...block}));
        scene.scene=item.id;
      });
      syncSceneControls();
      await paintScene();
      scheduleSceneShot();
    });
    fill($('sceneLightings'),api.lightingPresets,'lighting',async item=>{
      await writeScene(scene=>{scene.lighting=item.id;});
      syncSceneControls();
      scheduleSceneShot();
    });
    fill($('sceneMaterials'),api.materialTags,'material',async item=>{
      const scene=sceneOf();
      const next=scene?.material===item.id?'':item.id;
      await writeScene(s=>{s.material=next;});
      syncSceneControls();
      scheduleSceneShot();
    });
    const swatchHost=$('sceneSwatches');
    if(swatchHost){
      swatchHost.replaceChildren(...sceneSwatches.map(hex=>{
        const btn=document.createElement('button');
        btn.type='button';
        btn.className='scene-swatch';
        btn.dataset.color=hex;
        btn.style.background=hex;
        btn.title=hex;
        btn.setAttribute('aria-label','选择颜色 '+hex);
        btn.setAttribute('aria-pressed',String(hex===sceneBrush.color));
        btn.addEventListener('click',()=>{
          sceneBrush.color=hex;
          if(sceneTool==='select'||sceneTool==='erase') setSceneTool('brush');
          syncBrushUi();
        });
        return btn;
      }));
    }
    for(const btn of document.querySelectorAll('[data-scene-tool]')){
      btn.addEventListener('click',()=>setSceneTool(btn.dataset.sceneTool));
    }
    for(const btn of document.querySelectorAll('[data-paint-layer]')){
      btn.addEventListener('click',()=>{
        sceneBrush.layer=btn.dataset.paintLayer==='back'?'back':'front';
        syncBrushUi();
      });
    }
    $('sceneBrushPopBtn')?.addEventListener('click',()=>{
      const pop=$('sceneBrushPop');
      if(!pop) return;
      pop.hidden=!pop.hidden;
      $('sceneBrushPopBtn').setAttribute('aria-expanded',String(!pop.hidden));
    });
    $('sceneBrushColor')?.addEventListener('input',event=>{
      sceneBrush.color=event.target.value;
      if(sceneTool!=='brush') setSceneTool('brush');
      syncBrushUi();
    });
    $('sceneBrushOpacity')?.addEventListener('input',event=>{
      sceneBrush.opacity=Math.min(1,Math.max(.15,Number(event.target.value)/100));
      syncBrushUi();
    });
    $('sceneBrushSize')?.addEventListener('input',event=>{
      sceneBrush.size=Math.min(140,Math.max(6,Number(event.target.value)));
      syncBrushUi();
    });
    $('sceneLayer')?.addEventListener('pointerdown',event=>{
      if(event.target===$('sceneLayer')) setSceneSelection(null);
    });
    bindScenePaintCanvas();
    $('sceneToggle').addEventListener('click',()=>{
      setSceneOpen(!sceneOpen);
      if(!sceneOpen) return;
      if(!sceneOf()?.product&&(parts().length||sceneProductSource())) void placeSceneProduct();
      else if(sceneHasContent(sceneOf())) scheduleSceneShot();
    });
    $('sceneUseMold').addEventListener('click',()=>void placeSceneProduct());
    $('sceneUseMoldInPanel').addEventListener('click',()=>void placeSceneProduct());
    $('sceneDockProduct')?.addEventListener('click',()=>void placeSceneProduct());
    $('sceneEmptyBrush')?.addEventListener('click',()=>{
      setSceneTool('brush');
      const empty=$('sceneEmpty');
      if(empty) empty.hidden=true;
    });
    const triggerPropUpload=()=>$('scenePropFile')?.click();
    $('sceneDockPropBtn')?.addEventListener('click',triggerPropUpload);
    $('sceneEmptyProp')?.addEventListener('click',triggerPropUpload);
    $('scenePropFile')?.addEventListener('change',async event=>{
      const file=event.target.files?.[0];
      event.target.value='';
      if(file) await importScenePropFile(file);
    });
    const addSceneBlock=async()=>{
      await writeScene(scene=>{
        scene.blocks.push({id:'scene-block-'+Date.now().toString(36),color:sceneBrush.color||'#c9bda8',x:.12,y:.74,w:.76,h:.14});
      });
      await paintScene();
      scheduleSceneShot();
    };
    $('sceneAddBlock').addEventListener('click',()=>void addSceneBlock());
    $('sceneDockBlock')?.addEventListener('click',()=>void addSceneBlock());
    const undoSceneStroke=async()=>{
      const scene=sceneOf();
      if(!scene?.strokes?.length) return;
      await writeScene(s=>{s.strokes=s.strokes.slice(0,-1);});
      await paintScene();
      scheduleSceneShot(220);
    };
    $('sceneDockUndo')?.addEventListener('click',()=>void undoSceneStroke());
    $('sceneDockClear')?.addEventListener('click',async()=>{
      if(!sceneOf()?.strokes?.length) return;
      await writeScene(s=>{s.strokes=[];});
      await paintScene();
      scheduleSceneShot(220);
    });
    $('sceneShot').addEventListener('click',()=>void shotScene(false,{force:true}));
    $('sceneDockShot')?.addEventListener('click',()=>void shotScene(false,{force:true}));
    $('scenePreviewRetry')?.addEventListener('click',()=>void shotScene(true,{force:true}));
    const toggleSceneLive=checked=>{
      $('sceneLive').checked=checked;
      const dockLive=$('sceneDockLive');
      if(dockLive) dockLive.checked=checked;
      if(checked) scheduleSceneShot(160);
      else{clearTimeout(sceneTimer);if(scenePending===true) scenePending=null;}
    };
    $('sceneLive').addEventListener('change',event=>toggleSceneLive(event.target.checked));
    $('sceneDockLive')?.addEventListener('change',event=>toggleSceneLive(event.target.checked));
    const rerollSeed=async()=>{
      await flushScenePendingEdits();
      await writeScene(scene=>{scene.seed=Math.floor(Math.random()*1e9);});
      sceneLastRenderedSig='';
      setSceneStatus('已换种子，重新出图…');
      void shotScene(false,{force:true});
    };
    $('sceneSeed').addEventListener('click',()=>void rerollSeed());
    $('sceneDockSeed')?.addEventListener('click',()=>void rerollSeed());
    $('sceneStrength')?.addEventListener('input',event=>{
      const pct=Math.min(90,Math.max(35,Number(event.target.value)||68));
      const out=$('sceneStrengthVal');
      if(out) out.textContent=pct+'%';
      scenePendingStrength=pct/100;
      clearTimeout(sceneStrengthTimer);
      sceneStrengthTimer=setTimeout(async()=>{
        await flushScenePendingEdits();
        scheduleSceneShot(200);
      },220);
    });
    for(const btn of document.querySelectorAll('#sceneTier [data-scene-tier]')){
      btn.addEventListener('click',()=>{
        sceneTier=btn.dataset.sceneTier||'speed';
        syncSceneControls();
        scheduleSceneShot(160);
      });
    }
    $('sceneBackdropInput').addEventListener('change',async event=>{
      await flushScenePendingEdits();
      await writeScene(scene=>{scene.backdrop=event.target.value;});
      await paintScene();
      scheduleSceneShot();
    });
    const handlePromptInput=(value,sourceEl)=>{
      if(sourceEl!==$('scenePrompt')) $('scenePrompt').value=value;
      const dockPrompt=$('sceneDockPrompt');
      if(dockPrompt&&sourceEl!==dockPrompt) dockPrompt.value=value;
      scenePendingPrompt=value;
      clearTimeout(scenePromptTimer);
      clearTimeout(sceneTimer);sceneRevision+=1;
      if(scenePending!==false) scenePending=null;
      if(sceneResult) setScenePreviewState('stale','环境描述已更新 · 准备渲染');
      scenePromptTimer=setTimeout(async()=>{
        await flushScenePendingEdits();
        scheduleSceneShot(180);
      },360);
    };
    $('scenePrompt').addEventListener('input',event=>handlePromptInput(event.target.value,event.target));
    $('sceneDockPrompt')?.addEventListener('input',event=>handlePromptInput(event.target.value,event.target));
    $('sceneDockPrompt')?.addEventListener('keydown',async event=>{
      if(event.key==='Enter'&&!event.shiftKey){
        event.preventDefault();
        scenePendingPrompt=event.target.value;
        await flushScenePendingEdits();
        void shotScene(true,{force:true});
      }
    });
    $('sceneAdopt').addEventListener('click',()=>void adoptSceneResult());
    $('sceneDockAdopt')?.addEventListener('click',()=>void adoptSceneResult());
    $('sceneToRender')?.addEventListener('click',()=>void sendSceneToRender());
    window.addEventListener('resize',()=>{if(sceneOpen) void paintScene();});
    window.addEventListener('keydown',event=>{
      if(!sceneOpen) return;
      const tag=document.activeElement?.tagName;
      if(tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT') return;
      if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='z'){
        event.preventDefault();
        void undoSceneStroke();
        return;
      }
      if((event.key==='Delete'||event.key==='Backspace')&&sceneSelected){
        event.preventDefault();
        void removeSceneItem(sceneSelected.kind,sceneSelected.id);
        return;
      }
      if(event.key==='v'||event.key==='V') setSceneTool('select');
      else if(event.key==='b'||event.key==='B') setSceneTool('brush');
      else if(event.key==='e'||event.key==='E') setSceneTool('erase');
      else if(event.key==='['){sceneBrush.size=Math.max(6,sceneBrush.size-6);syncBrushUi();}
      else if(event.key===']'){sceneBrush.size=Math.min(140,sceneBrush.size+6);syncBrushUi();}
    });
    setSceneTool('select');
  }
  buildSceneControls();


















  // ── 阶段轨道：微调完成去产品渲染（三视图在展示区切换）/ 回草图（P0：前进条件 + 冻结快照）──
  const boardQuery='?project='+encodeURIComponent(project?.id||'');
  $('railSketch').href='image-studio.html'+boardQuery+'&asset='+encodeURIComponent(id);
  $('railRender').href='image-studio.html'+boardQuery+'&asset='+encodeURIComponent(id)+'&stage=render';
  const stepHref={sketch:$('railSketch').href,render:$('railRender').href};
  async function goStage(event,stage){
    event.preventDefault();
    // 前进条件：离开微调至少要有 1 个部件，或者已有从实时造型带入的参考图 / 实时辅助结果图
    const hasLiveImage=!!(asset()?.draft?.reference?.fromLive||sceneResult);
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
        // 冻结快照：离开微调时把当前结构修订号存档，三视图/渲染以它判定过期
        if(stage!=='sketch'&&target.draft?.revision){
          stageBook.capture(next,'refine',{revision:target.draft.revision});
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
    try{sceneAbort?.abort();}catch{}
    if(!event.persisted){
      if(scenePreviewUrl) URL.revokeObjectURL(scenePreviewUrl);
      if(sceneSamplingUrl) URL.revokeObjectURL(sceneSamplingUrl);
      for(const url of sceneItemUrls.values()) URL.revokeObjectURL(url);
      sceneItemUrls.clear();
      sceneApi()?.clearPreparedCache?.();
      for(const pending of urls.values()) void pending.then(url=>{if(url)URL.revokeObjectURL(url);});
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
        show('部件草稿已迁移到方案结构 design，锁定改存方案级锁定表。');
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
      syncSceneControls();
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

