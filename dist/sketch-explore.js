// 草图造型模块 · 造型发散与造型裂变（纯逻辑，无 DOM 依赖，可在 Node 里测）
// 裂变：对草图笔迹做矢量几何变换——产物仍是可编辑的 stroke，不是一张死图。
// 发散：同一造型按不同设计方向出图，用来快速铺开概念。
( function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WuyingSketchExplore = factory();
} )(globalThis, function () {
  'use strict';

  const clamp01 = value => Math.min(1, Math.max(0, value));

  // Continuous deformations share the same subject frame across strokes.
  // An upper component can move independently in appearance while its joins stay connected.
  const heightAt=(point,frame)=>frame.height>.001?clamp01((frame.bottom-point.y)/frame.height):.5;
  const transforms = [
    { id:'slender', label:'修长', note:'收紧轮廓，拉高上部并保留底部落点', apply:(p,c)=>{
      const t=heightAt(p,c);
      return {x:c.x+(p.x-c.x)*(.94-.28*t), y:p.y-c.height*.19*t*t};
    } },
    { id:'sturdy', label:'敦实', note:'加宽下部，压低上部比例', apply:(p,c)=>{
      const t=heightAt(p,c);
      return {x:c.x+(p.x-c.x)*(1.36-.24*t), y:p.y+c.height*.18*t*t};
    } },
    { id:'lean', label:'前倾', note:'上部前移，下部保持稳定', apply:(p,c)=>{
      const t=heightAt(p,c);
      return {x:p.x+Math.max(c.width,c.height*.45)*.25*t*t, y:p.y};
    } },
    { id:'mirror', label:'镜像', note:'左右翻转对照', apply:p=>({x:1-p.x, y:p.y}) },
    { id:'offset', label:'分层错位', note:'上下体量错开，中段平滑衔接', apply:(p,c)=>{
      const t=heightAt(p,c),amount=Math.max(c.width,c.height*.45)*.18;
      return {x:p.x+amount*(2*t*t*(3-2*t)-1), y:p.y};
    } },
    { id:'round', label:'圆化', note:'外轮廓收圆，保留内部细节的位置关系', apply:(p,c)=>{
      const dx=p.x-c.x,dy=p.y-c.y,radius=Math.hypot(dx,dy);
      if(radius<1e-4||!c.avgR) return {x:p.x,y:p.y};
      const shift=radius>c.avgR?1-(1-c.avgR/radius)*.45:1;
      return {x:c.x+dx*shift, y:c.y+dy*shift};
    } }
  ];

  const byId = id => transforms.find(item => item.id === id) || null;

  // 收集所有笔迹点，给出重心与平均半径（圆化需要）
  function frameOf(layers) {
    let minX=Infinity, minY=Infinity, maxX=-Infinity, maxY=-Infinity;
    const points=[];
    for (const layer of layers || []) {
      if (layer.visible === false || layer.opacity===0 || (layer.kind && layer.kind!=='ink')) continue;
      for (const stroke of layer.strokes || []) {
        if(stroke.erase) continue;
        for (const point of stroke.points || []) {
          if(!Number.isFinite(point.x)||!Number.isFinite(point.y)) continue;
          points.push(point);
          if(point.x<minX) minX=point.x; if(point.x>maxX) maxX=point.x;
          if(point.y<minY) minY=point.y; if(point.y>maxY) maxY=point.y;
        }
      }
    }
    if (!points.length) return null;
    const cx=(minX+maxX)/2, cy=(minY+maxY)/2;
    let sum=0;
    for (const point of points) sum+=Math.hypot(point.x-cx, point.y-cy);
    return { x:cx, y:cy, avgR:sum/points.length, count:points.length, width:maxX-minX,height:maxY-minY,bottom:maxY };
  }

  function compact(points){
    if(points.length<=240) return points;
    // 每个区间保留偏离首尾连线最远的一点，同时考虑压感突变。
    const kept=[points[0]];
    for(let k=0;k<238;k++){
      const start=Math.floor(k*(points.length-2)/238);
      const end=Math.floor((k+1)*(points.length-2)/238)+1;
      const a=points[start], b=points[end];
      const dx=b.x-a.x, dy=b.y-a.y;
      let best=-1, index=start+1;
      for(let i=start+1;i<end;i++){
        const p=points[i];
        const t=clamp01(((p.x-a.x)*dx+(p.y-a.y)*dy)/(dx*dx+dy*dy||1));
        const dp=(p.p??.5)-(a.p??.5)*(1-t)-(b.p??.5)*t;
        const error=(p.x-a.x-t*dx)**2+(p.y-a.y-t*dy)**2+(.005*dp)**2;
        if(error>best){best=error;index=i;}
      }
      kept.push(points[index]);
    }
    kept.push(points.at(-1));
    return kept;
  }

  function fitLayers(layers){
    const f=frameOf(layers);
    if(!f) return layers;
    // 所有图层共享比例与平移，避免逐点截断压平外轮廓。
    const scale=Math.min(1,.98/f.width,.98/f.height);
    const offset=(center,span)=>Math.min(.99-(center+span/2)*scale,Math.max(0,.01-(center-span/2)*scale));
    const dx=offset(f.x,f.width),dy=offset(f.y,f.height);
    for(const layer of layers) for(const stroke of layer.strokes){
      stroke.points=compact(stroke.points.map(p=>({...p,x:clamp01(p.x*scale+dx),y:clamp01(p.y*scale+dy)})));
      stroke.size=stroke.size && stroke.size*scale;
    }
    return layers;
  }

  // 裂变：返回若干变体 {id,label,note,layers}；layers 结构与源资产一致，可直接落盘继续编辑
  function fission(asset, options = {}) {
    const layers = asset?.layers || [];
    const frame = frameOf(layers);
    if (!frame) return [];
    const wanted = Array.isArray(options.ids) && options.ids.length
      ? options.ids.map(byId).filter(Boolean)
      : ['slender','sturdy','lean','offset','round','mirror'].map(byId);
    const count = Number.isInteger(options.count) && options.count > 0 ? options.count : wanted.length;
    return wanted.slice(0, count).map(transform => ({
      id: transform.id,
      label: transform.label,
      note: transform.note,
      layers: fitLayers(layers
        .filter(layer => layer.visible !== false && layer.opacity!==0 && (!layer.kind||layer.kind==='ink'))
        .map(layer => ({
          ...layer,
          id: layer.id,
          strokes: (layer.strokes || []).map(stroke => ({...stroke, points:(stroke.points||[]).map(p=>({...p,...transform.apply(p,frame)}))}))
        })))
    }));
  }

  // 发散用的设计方向；prompt 同时给 SD 与 Qwen 通道使用
  const directions = [
    { id:'minimal', label:'极简几何', prompt:'ultra-minimal geometric product design, clean straight edges, simplified construction and fewer part breaks' },
    { id:'organic', label:'有机曲面', prompt:'organic soft product design, continuous curved surfaces, rounded transitions and continuous contours' },
    { id:'industrial', label:'复古工业', prompt:'retro industrial product design, exposed fasteners, stepped housing with visible joints, utilitarian details' },
    { id:'precise', label:'科技精密', prompt:'precision engineered product design, tight tolerances, thin sections and carefully aligned joints' },
    { id:'soft', label:'软性圆润', prompt:'soft-touch rounded product design, generous fillets, thick contours and friendly proportions' },
    { id:'faceted', label:'硬朗棱面', prompt:'faceted angular product design, planar surfaces and crisp chamfers and distinct panel breaks' }
  ];

  function chooseDirections(count) {
    const n = Number.isInteger(count) && count > 0 ? count : directions.length;
    return directions.slice(0, Math.min(n, directions.length));
  }

  // 发散：逐方向出图。generate 由调用方注入（workbench 传 workspace-render），便于测试与复用。
  async function diverge(options) {
    const { asset, source, generate, count, signal, onStatus, strength = .72 } = options;
    if (!asset || !source || typeof generate !== 'function') throw new Error('造型发散缺少源图或出图通道。');
    const picked = chooseDirections(count);
    const results = [];
    for (const [index, direction] of picked.entries()) {
      signal?.throwIfAborted?.();
      onStatus?.('方向 ' + (index + 1) + '/' + picked.length + ' · ' + direction.label);
      const blob = await generate({
        kind: 'render',
        source,
        prompt: direction.prompt,
        strength,
        size: { width: asset.width || 1024, height: asset.height || 768 },
        explore:{tier:'loose',lineOnly:true},
        seed: (Date.now() + index * 7919) >>> 0,
        signal
      });
      signal?.throwIfAborted?.();
      results.push({ id: direction.id, label: direction.label, prompt: direction.prompt, blob });
    }
    return results;
  }

  return { transforms, directions, byId, frameOf, fission, diverge, chooseDirections };
});
