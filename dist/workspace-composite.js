(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WuyingWorkspaceComposite = api;
})(globalThis, function (root) {
  'use strict';
  const clamp = (n,min,max) => Math.min(max,Math.max(min,n));
  const blendModes={
    'source-over':'正常',multiply:'正片叠底',screen:'滤色',overlay:'叠加',darken:'变暗',lighten:'变亮'
  };
  const normalizeBlend=value=>Object.hasOwn(blendModes,value)?value:'source-over';
  const isTransparent=asset=>!!(asset.transparent||asset.layers?.find(layer=>layer.visible!==false&&(layer.opacity??1)>0)?.transparent);

  // 速度自适应平滑系数：慢速精细描边更稳（抑制手抖），快速长弧线更跟手（降低延迟）。
  function adaptiveStrokeAlpha(prev, raw, baseAlpha = 0.62) {
    if (!prev || !raw) return clamp(Number(baseAlpha) || 0.62, 0.25, 0.92);
    const step = Math.hypot((raw.x || 0) - (prev.x || 0), (raw.y || 0) - (prev.y || 0));
    const speedT = clamp((step - 0.0012) / 0.018, 0, 1);
    const low = clamp((Number(baseAlpha) || 0.62) - 0.18, 0.32, 0.72);
    const high = clamp((Number(baseAlpha) || 0.62) + 0.20, 0.65, 0.90);
    return low + (high - low) * speedT;
  }

  // 轻度指数平滑（EMA）：保留工业设计草图转角锐度，同时消除高频鼠标/数位板微抖动。
  function smoothStrokePoint(prev, raw, alpha = 0.58) {
    if (!prev) return raw;
    const k = clamp(Number(alpha) || 0.58, 0.1, 1);
    const out = {
      x: prev.x + (raw.x - prev.x) * k,
      y: prev.y + (raw.y - prev.y) * k
    };
    if (Number.isFinite(raw.p)) {
      const prevP = Number.isFinite(prev.p) ? prev.p : raw.p;
      out.p = prevP + (raw.p - prevP) * k;
    }
    return out;
  }

  // 二次贝塞尔中点插值路径：与场景板画笔一致，高速运笔不再出现锯齿折线。
  function drawSmoothPath(ctx, points, width, height) {
    if (!points?.length) return;
    ctx.beginPath();
    ctx.moveTo(points[0].x * width, points[0].y * height);
    if (points.length === 2) {
      ctx.lineTo(points[1].x * width, points[1].y * height);
      return;
    }
    for (let i = 1; i < points.length - 1; i += 1) {
      const cx = points[i].x * width, cy = points[i].y * height;
      const mx = (points[i].x + points[i + 1].x) * 0.5 * width;
      const my = (points[i].y + points[i + 1].y) * 0.5 * height;
      ctx.quadraticCurveTo(cx, cy, mx, my);
    }
    const last = points[points.length - 1];
    ctx.lineTo(last.x * width, last.y * height);
  }

  function drawInk(ctx, strokes, width, height) {
    for (const stroke of strokes || []) {
      if (!stroke.points?.length) continue;
      const baseWidth = clamp(Number(stroke.size) || 4, .5, 150);
      ctx.globalCompositeOperation = stroke.erase ? 'destination-out' : 'source-over';
      ctx.strokeStyle = ctx.fillStyle = stroke.erase ? '#000' : stroke.color || '#202020';
      ctx.lineJoin = ctx.lineCap = 'round';
      const first = stroke.points[0];
      if (stroke.points.length === 1) {
        const pr = Number.isFinite(first.p) && first.p > 0 ? clamp(0.45 + first.p * 0.9, 0.35, 1.35) : 1;
        ctx.beginPath();
        ctx.arc(first.x * width, first.y * height, (baseWidth * pr) / 2, 0, 2 * Math.PI);
        ctx.fill();
        continue;
      }
      const hasPressure = !stroke.erase && stroke.points.some(pt => Number.isFinite(pt.p) && pt.p > 0 && Math.abs(pt.p - 0.5) > 0.04);
      if (hasPressure) {
        for (let i = 0; i < stroke.points.length - 1; i += 1) {
          const a = stroke.points[i], b = stroke.points[i + 1];
          const pAvg = ((Number.isFinite(a.p) ? a.p : 0.5) + (Number.isFinite(b.p) ? b.p : 0.5)) * 0.5;
          ctx.lineWidth = clamp(baseWidth * clamp(0.45 + pAvg * 0.95, 0.35, 1.35), 0.5, 160);
          ctx.beginPath();
          if (i > 0 && i < stroke.points.length - 1) {
            const prev = stroke.points[i - 1];
            ctx.moveTo((prev.x + a.x) * 0.5 * width, (prev.y + a.y) * 0.5 * height);
            ctx.quadraticCurveTo(a.x * width, a.y * height, (a.x + b.x) * 0.5 * width, (a.y + b.y) * 0.5 * height);
          } else {
            ctx.moveTo(a.x * width, a.y * height);
            ctx.lineTo(b.x * width, b.y * height);
          }
          ctx.stroke();
        }
        continue;
      }
      ctx.lineWidth = baseWidth;
      drawSmoothPath(ctx, stroke.points, width, height);
      ctx.stroke();
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  function drawDraft(ctx,draft,width,height){
    ctx.lineWidth=Math.max(1,Math.min(width,height)/190);
    ctx.lineJoin='round';
    ctx.fillStyle='#f7f7f8';
    ctx.strokeStyle='#272833';
    for(const part of draft.parts||[]){
      const points=root.WuyingShapeModel.polygon(part);
      if(!points.length) continue;
      ctx.fillStyle=part.color||'#f7f7f8';
      ctx.beginPath();
      ctx.moveTo(points[0].x,points[0].y);
      for(const p of points.slice(1)) ctx.lineTo(p.x,p.y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
  }

  async function draw(asset, store, target, options = {}) {
    const width = clamp(Math.round(Number(asset.width)||1024),1,4096);
    const height = clamp(Math.round(Number(asset.height)||768),1,4096);
    const flat = document.createElement('canvas');
    flat.width=width; flat.height=height;
    const ctx = flat.getContext('2d');
    if(!isTransparent(asset)){ctx.fillStyle='#fff';ctx.fillRect(0,0,width,height);}
    const includeDraft = options.includeDraft ?? (asset.flow?.stage !== 'sketch');
    const reference=asset.draft?.reference;
    const showParts=includeDraft&&asset.draft?.parts?.length;
    const snapshot=reference?.blobId&&!showParts&&!asset.layers?.some(layer=>layer.kind==='image'&&layer.blobId||reference.assetId===asset.id&&layer.strokes?.length);
    const layers=asset.layers||[];
    if(showParts) drawDraft(ctx,asset.draft,width,height);
    const images = new Map();
    try {
      for (const layer of snapshot?[{kind:'image',blobId:reference.blobId},...layers]:layers) {
        if (layer.visible===false) continue;
        ctx.globalAlpha=Number.isFinite(layer.opacity)?clamp(layer.opacity,0,1):1;
        ctx.globalCompositeOperation=normalizeBlend(layer.blendMode);
        if (layer.kind==='image'&&layer.blobId) {
          let bitmap=images.get(layer.blobId);
          if (!bitmap) {
            const blob=await store.getBlob(layer.blobId);
            if (!blob) throw new Error('图层素材无法读取。');
            bitmap=await createImageBitmap(blob);
            images.set(layer.blobId,bitmap);
          }
          const ratio=Math.min(width/bitmap.width,height/bitmap.height);
          const w=bitmap.width*ratio,h=bitmap.height*ratio;
          ctx.drawImage(bitmap,(width-w)/2,(height-h)/2,w,h);
        } else if (layer.kind==='ink'&&layer.strokes?.length) {
          const ink=document.createElement('canvas');
          ink.width=width;ink.height=height;
          drawInk(ink.getContext('2d'),layer.strokes,width,height);
          ctx.drawImage(ink,0,0);
        }
      }
      target.width=width;target.height=height;
      target.getContext('2d').drawImage(flat,0,0);
    } finally {for (const bitmap of images.values()) bitmap.close();}
  }

  async function toPng(asset,store,options) {
    const canvas=document.createElement('canvas');
    await draw(asset,store,canvas,options);
    return new Promise((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(new Error('无法导出当前图层。')),'image/png'));
  }
  async function toFastBlob(asset,store,options = {}) {
    const canvas=document.createElement('canvas');
    await draw(asset,store,canvas,options);
    let out=canvas;
    const maxDim=Number(options.maxDim)||0;
    if(maxDim>=256&&Math.max(canvas.width,canvas.height)>maxDim){
      const scale=maxDim/Math.max(canvas.width,canvas.height);
      const scaled=document.createElement('canvas');
      scaled.width=Math.max(16,Math.round(canvas.width*scale));
      scaled.height=Math.max(16,Math.round(canvas.height*scale));
      const sctx=scaled.getContext('2d');
      sctx.imageSmoothingQuality='high';
      sctx.drawImage(canvas,0,0,scaled.width,scaled.height);
      out=scaled;
    }
    const quality=clamp(Number(options.quality)||0.85,0.4,0.98);
    const preferWebp=!isTransparent(asset)&&options.format!=='png';
    if(preferWebp){
      const webp=await new Promise(resolve=>out.toBlob(blob=>resolve(blob||null),'image/webp',quality));
      if(webp&&webp.type==='image/webp'&&webp.size>0) return webp;
    }
    return new Promise((resolve,reject)=>out.toBlob(blob=>blob?resolve(blob):reject(new Error('无法导出当前图层。')),'image/png'));
  }
  return {draw,toPng,toFastBlob,drawInk,drawSmoothPath,smoothStrokePoint,adaptiveStrokeAlpha,blendModes,normalizeBlend,isTransparent};
});
