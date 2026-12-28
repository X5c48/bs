// 造型流程阶段状态（整体规划 P0 收口）：冻结快照 + 过期标记 + 前进条件。
// 纯函数、无 DOM，供图像工作室与部件推敲两页共用；数据落在 asset.flow.stages。
(function(root,factory){
  if(typeof module==='object'&&module.exports) module.exports=factory();
  else root.WuyingFlowStages=factory();
})(globalThis,function(){
  'use strict';
  const ORDER=['sketch','refine','ortho','render'];
  const STAGE_NAMES={sketch:'草图探索',refine:'造型推敲',ortho:'三视图',render:'产品呈现'};
  const round=value=>Math.round(value*100)/100;

  // 画布图层摘要：图层增删、显隐、透明度、笔迹数量与笔迹几何都会改变签名。
  // 用于判断「上游草图改过了没有」（对照进入下一阶段时冻结的快照）。
  // 旧版快照只采样每层前 64 笔，每笔最多 24 点。仅用于读取历史项目。
  function legacyStrokeSig(strokes){
    return (strokes||[]).slice(0,64).map(stroke=>{
      const points=stroke.points||[];
      const stride=Math.max(1,Math.ceil(points.length/24));
      return [
        stroke.erase?'e':'d',
        points.filter((_,i)=>i%stride===0).map(p=>[Math.round(p.x),Math.round(p.y)]),
        Math.round(stroke.size||0)
      ];
    });
  }
  // Keep persisted snapshots compact even on long sketches. Include interior points,
  // pen pressure and style so editing an earlier stroke invalidates the live result.
  function strokeSig(strokes){
    let h=2166136261;
    const add=n=>{h=Math.imul(h^(n|0),16777619)};
    for(const stroke of strokes||[]){
      const {points=[],...style}=stroke;
      for(const c of JSON.stringify(style))add(c.charCodeAt(0));
      add(points.length);
      for(const p of points){
        const scale=Math.abs(p.x)<=1&&Math.abs(p.y)<=1?10000:10;
        add(Math.round(p.x*scale));add(Math.round(p.y*scale));
        add(Math.round((p.pressure??p.p??1)*1000));
      }
    }
    return h>>>0;
  }
  function nextStep(stage,{art,draft,changed,reference,count,pending,locked,ready,confirmed,working}={}){
    if(stage==='sketch'){
      if(changed&&art)return ['草图已修改','更新分件底图，保留已编辑的部件。','更新底图并核对'];
      if(draft)return ['继续调整造型','打开已有部件和体块，保留当前修改。','继续造型推敲'];
      if(art)return ['把草图拆成部件','自动识别轮廓，下一步可单独调整。','自动分件'];
      return ['从一张产品图开始','导入产品图，或直接在画布上绘制。','导入图片'];
    }
    if(stage==='refine'){
      if(!count)return reference?['识别产品结构','先按轮廓拆分，细小零件可用精细拆分。','自动分件']:
        ['建立产品结构','沿外轮廓描画，或用几何形状组合。','描轮廓'];
      return [count+' 个部件 · '+locked+' 个已锁定',pending?'对照原图检查漏件和粘连，选中部件可局部重分。':'旋转体块检查比例，当前角度会带入产品呈现。','去确认机位'];
    }
    if(working)return ['正在更新白模','完成后可旋转机位，检查轮廓和遮挡。'];
    if(confirmed)return ['设置材质与光照','效果图使用原产品和造型修改，白模只提供机位。'];
    if(ready)return ['确认拍摄角度','拖动角度球查看产品，满意后确认机位。'];
    return ['选择拍摄角度','拖动角度球调整视角，再生成白模核对。'];
  }
  function layersSig(layers,legacy=false){
    return JSON.stringify((layers||[]).map(layer=>[
      layer.id,layer.kind||'',layer.blobId||null,
      layer.visible!==false,round(layer.opacity==null?1:layer.opacity),
      (layer.strokes||[]).length,layer.kind==='ink'?(legacy?legacyStrokeSig:strokeSig)(layer.strokes):null,
      ...(legacy?[]:[layer.blendMode||'source-over'])
    ]));
  }

  // 把 fromStage 之后所有已存在的阶段条目标记为 stale（或清除）。
  // 只动已有条目：用户从没到过的阶段不显示橙点。
  function markStale(flow,fromStage,stale=true){
    const stages=flow.stages||(flow.stages={});
    const from=ORDER.indexOf(fromStage);
    if(from<0) return flow;
    for(const stage of ORDER.slice(from+1)){
      if(stages[stage]) stages[stage]={...stages[stage],stale};
    }
    return flow;
  }

  // 记录进入某阶段的冻结快照，并清除该阶段的过期标记。
  function capture(flow,stage,snapshot){
    const stages=flow.stages||(flow.stages={});
    const previous=stages[stage]||{};
    stages[stage]={...previous,snapshot,at:Date.now(),stale:false};
    return flow;
  }

  // 与冻结快照比较：旧版快照（无笔迹几何）按旧口径比较，避免升级后全量误报过期。
  function sigMatches(layers,snapshotSig){
    if(typeof snapshotSig!=='string') return false;
    let parsed;
    try{ parsed=JSON.parse(snapshotSig); }catch{ return false; }
    if(!Array.isArray(parsed)) return false;
    const current=JSON.parse(layersSig(layers,parsed.some(e=>Array.isArray(e)&&e.length===7)));
    const isLegacy=parsed.some(entry=>Array.isArray(entry)&&entry.length===6);
    if(isLegacy){
      if(parsed.length!==current.length) return false;
      return parsed.every((entry,index)=>{
        const now=current[index];
        return Array.isArray(now)&&entry[0]===now[0]&&entry[1]===now[1]&&entry[2]===now[2]
          &&entry[3]===now[3]&&entry[4]===now[4]&&entry[5]===now[5];
      });
    }
    return JSON.stringify(current)===snapshotSig;
  }

  function staleOf(flow,stage){
    return !!(flow&&flow.stages&&flow.stages[stage]&&flow.stages[stage].stale);
  }

  function normalizeStage(stage){
    return ORDER.includes(stage)?stage:'sketch';
  }

  // 一键转线稿：保留原有草图笔迹并自动降低可见非线稿图层的不透明度，新增「整理线稿」正片叠底图层置顶。
  function applyLineartLayers(layers,{id,blobId,name='整理线稿',sketchOpacity=.35}={}){
    if(!id||!blobId) throw new Error('缺少线稿图层标识或图像编号。');
    const target=sketchOpacity!=null&&(typeof sketchOpacity!=='string'||sketchOpacity.trim()!=='')&&Number.isFinite(Number(sketchOpacity))?Math.min(1,Math.max(0,Number(sketchOpacity))):.35;
    const next=(layers||[]).map(layer=>{
      if(layer.visible===false||layer.lineart) return {...layer};
      const raw=Number.isFinite(layer.opacity)?Math.min(1,Math.max(0,layer.opacity)):1;
      return {...layer,opacity:Math.min(raw,target)};
    });
    next.push({
      id,name,kind:'image',blobId,visible:true,opacity:1,blendMode:'multiply',lineart:true
    });
    return next;
  }

  return {nextStep,ORDER,STAGE_NAMES,layersSig,sigMatches,strokeSig,markStale,capture,staleOf,normalizeStage,applyLineartLayers};
});
