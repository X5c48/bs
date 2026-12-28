// P5 2.5D 分层体块代理渲染：由部件棱柱体块按角度球机位生成深度图 / 透明体块灰模 / 分区核验图（Region Map），
// 并根据方案级 design.locks 与部件材质表编译「语义级锁定部件材质冻结」提示词指令，支持场景板角度球联动。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./shape-model.js'), require('./design-model.js'));
  else root.WuyingBlockRender = factory(root.WuyingShapeModel, root.WuyingDesignModel);
})(globalThis, function (shapeModel, designModel) {
  'use strict';

  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
  const round = (v, digits = 2) => {
    const f = 10 ** digits;
    return Math.round((Number(v) || 0) * f) / f;
  };
  const REGION_PALETTE = ['#2f4fd8', '#d9534f', '#2ca02c', '#e69f00', '#8c564b', '#9467bd', '#17becf', '#e377c2'];

  // 按与 angle-sphere.js 完全一致的球面坐标约定（az 取负号，el 取正号）投影全部部件面片
  function projectParts(parts, azimuth = 0, elevation = 0, width = 640, height = 480) {
    if (!shapeModel || !Array.isArray(parts) || !parts.length) {
      return { faces: [], radius: 1, scale: 1, width, height, azimuth: 0, elevation: 0, minD: 0, maxD: 0 };
    }
    const list = shapeModel.normalizeParts ? shapeModel.normalizeParts(parts) : parts;
    const normAz = ((Number(azimuth) || 0) % 360 + 360) % 360;
    const normEl = clamp(Number(elevation) || 0, -85, 85);
    const az = -normAz * Math.PI / 180;
    const el = normEl * Math.PI / 180;
    const boxes = list.map(p => shapeModel.outlineBounds(p));
    const depth = shapeModel.depthSpan(list);
    const cx = (Math.min(...boxes.map(b => b.x)) + Math.max(...boxes.map(b => b.x + b.width))) / 2;
    const cy = (Math.min(...boxes.map(b => b.y)) + Math.max(...boxes.map(b => b.y + b.height))) / 2;
    const cz = (depth.min + depth.max) / 2;

    let radius = 1;
    const rawFaces = [];
    list.forEach((part, partIndex) => {
      const centered = { ...part, x: part.x - cx, y: part.y - cy, z: part.z - cz };
      const farZ = Math.abs(centered.z) + centered.depth / 2;
      for (const p of shapeModel.polygon(centered)) radius = Math.max(radius, Math.hypot(p.x, p.y, farZ));
      const pFaces = shapeModel.blockFaces(centered, az, el);
      for (const f of pFaces) {
        const avgD = f.points.reduce((s, pt) => s + pt.d, 0) / Math.max(1, f.points.length);
        rawFaces.push({
          ...f,
          face: f,
          orthoPoints: f.points,
          partId: part.id,
          parentId: part.parentId || '',
          partName: part.name || part.id,
          partIndex,
          layer: Number(part.depthLayer) || (/内嵌/.test(part.name || '') ? 1 : 0),
          depthLayer: Number(part.depthLayer) || (/内嵌/.test(part.name || '') ? 1 : 0),
          locked: !!part.locked,
          avgD
        });
      }
    });

    if (!rawFaces.length) {
      return { faces: [], radius, scale: 1, width, height, azimuth: normAz, elevation: normEl, minD: 0, maxD: 0 };
    }

    let minD = Infinity, maxD = -Infinity;
    for (const f of rawFaces) {
      if (f.avgD < minD) minD = f.avgD;
      if (f.avgD > maxD) maxD = f.avgD;
    }
    const spanD = Math.max(1e-4, maxD - minD);
    const scale = Math.min(width, height) * 0.40 / radius;
    const oblique = Math.abs(Math.sin(az)) > 0.05 || (Math.abs(el) > 0.05 && Math.abs(el) < 1.45);
    const fov = radius * 5.8;

    // 精确平面深度 + 父子层级拓扑排序（与 shape-peek.js 共用求解器，消除偏心内嵌件遮挡错乱与 Z-fighting）
    const orderedRaw = typeof shapeModel.sortProjectedFaces === 'function'
      ? shapeModel.sortProjectedFaces(rawFaces, { az, el })
      : rawFaces.sort((a, b) => {
          const diff = b.avgD - a.avgD;
          if (Math.abs(diff) <= 1.5 && a.depthLayer !== b.depthLayer) return a.depthLayer - b.depthLayer;
          return diff;
        });
    const faces = orderedRaw
      .map(f => {
        // depthNorm: 1 = 最近（白），0 = 最远（深灰），对齐 ControlNet Depth 约定
        const depthNorm = clamp(1 - (f.avgD - minD) / spanD, 0, 1);
        const screenPoints = f.points.map(p => {
          const persp = oblique ? fov / Math.max(radius * 2, fov + p.d) : 1;
          return {
            x: round(width / 2 + p.x * scale * persp),
            y: round(height / 2 + p.y * scale * persp),
            d: round(p.d)
          };
        });
        return {
          id: f.id,
          partId: f.partId,
          partName: f.partName,
          partIndex: f.partIndex,
          locked: f.locked,
          shade: f.shade,
          smoothWall: !!f.smoothWall,
          avgD: round(f.avgD),
          depthNorm: round(depthNorm, 4),
          regionColor: REGION_PALETTE[f.partIndex % REGION_PALETTE.length],
          points: screenPoints
        };
      });

    return { faces, radius: round(radius), scale: round(scale, 5), width, height, azimuth: normAz, elevation: normEl, minD: round(minD), maxD: round(maxD) };
  }

  // 从资产的方案级锁定表（design.locks）与部件材质表提取锁定部件清单
  function partPalette(asset,text=''){
    const parts=asset.draft?.parts||[];
    const tones={'海蓝':'#0077be','银色':'#a5adb8','浅灰':'#d4d5d6','深灰':'#505865','黑色':'#222326','白色':'#fafafa','红色':'#cf3030','蓝色':'#1467d1','绿色':'#258856'};
    const colorOf=value=>{
      const hex=String(value).match(/#[0-9a-f]{6}\b/i);
      return hex?.[0]||tones[Object.keys(tones).find(key=>value?.includes(key))];
    };
    const clauses=text.split(/[，,、。；;\n]|搭配|配以|(?:和|与|以及)(?=(?:哑光|磨砂|拉丝)?(?:黑色|白色|银色|深灰|浅灰|红色|蓝色|绿色|海蓝|#))/).map(c=>c.trim()).filter(Boolean);
    const normalize=name=>name.replace(/上压盖|顶盖|灯罩|上部/g,'上盖').replace(/底部|灯座/g,'底座').replace(/灯杆/g,'支杆');
    // 只将明确的整机配色应用到未锁定部件，避免把背景色和灯光颜色带到产品上。
    const globalColor=clauses.filter(c=>/^\s*(?:整机|整体|整灯|全机)(?:采用|使用|为|改为|涂成)?\s*(?:哑光|磨砂|拉丝)?(?:#[0-9a-f]{6}|海蓝|银色|浅灰|深灰|黑色|白色|红色|蓝色|绿色)/i.test(c))
      .map(colorOf).find(Boolean);
    const locked=new Set(lockedPartSpecs(asset).map(p=>p.id));
    const bars=parts.filter(part=>part.width>=part.height*2).sort((left,right)=>left.y-right.y);
    const stapler=bars.length>=3&&/钉槽|订书机/.test(text);
    return parts.map(part=>{
      const meta=asset.design?.parts?.[part.id]||{};
      const name=part.name||meta.name||part.id;
      let key=normalize(name).replace(/^部件\s*\d+|[（）]|\s+\d+$/g,'').trim();
      if(key.includes('上盖')) key='上盖';
      if(stapler&&!part.manualName&&bars.includes(part)&&(!key||/^(主体|嵌件|内嵌)$/.test(key))){
        key=part===bars[0]?'上盖':part===bars.at(-1)?'底座':'钉槽';
      }
      // 带编号的指定只作用于该件，优先于同类通用描述。尺寸、色号不作部件编号。
      const numbered=/^(.*?)\s*(\d{1,4})$/.exec(normalize(name).trim());
      const exact=[],group=[];
      for(const clause of clauses){
        const value=normalize(clause);
        const prefix=numbered?.[1]?.trim();
        const token=prefix&&value.includes(prefix)?prefix:key;
        const index=token?value.indexOf(token):-1;
        if(index<0)continue;
        const suffix=value.slice(index+token.length);
        const seq=/^\s*(\d{1,4})(?!\d|\.|mm|cm|%|毫米|厘米)/i.exec(suffix);
        if(seq){
          if(numbered&&Number(seq[1])===Number(numbered[2]))exact.push(clause);
        }else if(key&&value.includes(key))group.push(clause);
      }
      const matches=locked.has(part.id)||part.locked?[]:exact.concat(group);
      const color=colorOf(part.color)||colorOf(meta.color)||colorOf(name)||matches.map(colorOf).find(Boolean)||(!part.locked&&!locked.has(part.id)&&globalColor)||colorOf(part.sampledColor)||'';
      // A colour between finish and substrate must not hide the material (哑光白色塑料).
      const material=part.material||meta.material||matches.map(c=>c.replace(/#[0-9a-f]{6}|海蓝色?|银色|浅灰|深灰|黑色|白色|红色|蓝色|绿色/gi,'')
        .match(/(?:金属)?(?:细孔|穿孔)(?:扬声器)?网罩|(?:哑光|磨砂|拉丝)?(?:铝合金|不锈钢|银钢|金属|塑料|橡胶)|磨砂|哑光/)?.[0]).find(Boolean)||'';
      return {id:part.id,name,color,material};
    });
  }

  function lockedPartSpecs(asset) {
    const parts = Array.isArray(asset?.draft?.parts) ? asset.draft.parts : [];
    const locks = designModel?.locksOf
      ? designModel.locksOf(asset)
      : (asset?.design?.locks || Object.fromEntries(parts.filter(p => p.locked).map(p => [p.id, true])));
    const meta = asset?.design?.parts || {};
    const locked = [];
    for (const part of parts) {
      if (!locks[part.id]) continue;
      const info = meta[part.id] || {};
      locked.push({
        id: part.id,
        name: info.name || part.name || part.id,
        material: String(info.material || part.material || '').trim(),
        color: String(info.color || part.color || '').trim()
      });
    }
    return locked;
  }

  // 锁定部件材质冻结提示词（规划 §6.4 / §6.7）：换场景或全局材质词时，锁定部件的造型与既有材质保持不变。
  function lockedMaterialDirective(asset, { lang = 'zh' } = {}) {
    const locked = lockedPartSpecs(asset);
    if (!locked.length) return '';
    if (lang === 'en') {
      const items = locked.map(p => {
        const finish = [p.material, p.color].filter(Boolean).join(' ');
        return finish ? `"${p.name}" (${finish})` : `"${p.name}"`;
      });
      return `Locked component freeze (preserve exact geometry, proportions and confirmed finish, do NOT override with new global style/scene prompt): ${items.join(', ')}.`;
    }
    const items = locked.map(p => {
      const finish = [p.material, p.color].filter(Boolean).join(' / ');
      return finish ? `「${p.name}」（固定材质与色彩：${finish}）` : `「${p.name}」（保持既有外观与造型不变）`;
    });
    return `锁定部件冻结约束（严禁改形、严禁被全局材质或场景提示词覆盖）：${items.join('、')}。`;
  }

  // 视角几何摘要（用于验证 30° 步进 12 张视角单调无重合、以及锁定部件位置一致性）
  function viewSignature(parts, azimuth, elevation) {
    const proj = projectParts(parts, azimuth, elevation, 512, 512);
    if (!proj.faces.length) return { count: 0, width: 0, height: 0, centroidX: 0, centroidY: 0, frontFaceX: 0 };
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    let sumX = 0, sumY = 0, pts = 0;
    let frontX = 0, frontN = 0;
    for (const f of proj.faces) {
      for (const p of f.points) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
        sumX += p.x; sumY += p.y; pts += 1;
        if (f.id === 'front') { frontX += p.x; frontN += 1; }
      }
    }
    return {
      count: proj.faces.length,
      width: round(maxX - minX),
      height: round(maxY - minY),
      centroidX: round(sumX / Math.max(1, pts)),
      centroidY: round(sumY / Math.max(1, pts)),
      frontFaceX: frontN ? round(frontX / frontN) : 0
    };
  }

  function makeCanvas(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(16, Math.round(width));
    canvas.height = Math.max(16, Math.round(height));
    return canvas;
  }

  function toPng(canvas) {
    return new Promise((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('无法导出体块引导图。')), 'image/png');
    });
  }

  function drawFacePath(ctx, points) {
    ctx.beginPath();
    points.forEach((p, idx) => idx ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
    ctx.closePath();
  }

  // 渲染 3D 深度图（黑底 + 近白远暗，直接作为 ControlNet Depth 条件图）
  async function renderDepthBlob(parts, width, height, azimuth, elevation) {
    const proj = projectParts(parts, azimuth, elevation, width, height);
    if (!proj.faces.length) return null;
    const canvas = makeCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (const f of proj.faces) {
      const v = Math.round(64 + 186 * f.depthNorm);
      ctx.fillStyle = `rgb(${v},${v},${v})`;
      drawFacePath(ctx, f.points);
      ctx.fill();
    }
    const blob = await toPng(canvas);
    canvas.width = canvas.height = 0;
    return blob;
  }

  // 渲染透明底 3D 雕塑白模（无黑线框，细腻哑光纯白油泥着色，直接放入场景板作精确视角白模对象）
  async function renderBlockClayBlob(parts, width, height, azimuth, elevation, colors, finishMask, materials) {
    const proj = projectParts(parts, azimuth, elevation, width, height);
    if (!proj.faces.length) return null;
    const canvas = makeCanvas(width, height);
    const ctx = canvas.getContext('2d');
    const mask=finishMask?makeCanvas(width,height).getContext('2d'):null;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const f of proj.faces) {
      const isCap = f.id === 'front' || f.id === 'back';
      const k = (0.86 + 0.16 * f.depthNorm) * (isCap ? 1.04 : 0.92);
      const base = 148 + 78 * f.shade * k;
      const cool = (1 - f.shade) * 10;
      const warm = f.shade * 4;
      const r = Math.min(234, Math.max(88, Math.round(base + warm)));
      const g = Math.min(233, Math.max(88, Math.round(base + warm * 0.85)));
      const b = Math.min(232, Math.max(92, Math.round(base + cool * 0.6)));
      const tint=colors?.[f.partIndex];
      const fillStr = tint?'rgb('+tint.map(channel=>Math.max(18,Math.min(248,Math.round(channel*(0.76+0.30*f.shade*k))))).join(',')+')':`rgb(${r},${g},${b})`;
      ctx.fillStyle = fillStr;
      ctx.strokeStyle = isCap ? (tint ? 'rgba(20,24,32,0.16)' : 'rgba(64,72,86,0.26)') : f.smoothWall ? fillStr : 'rgba(48,56,70,0.28)';
      ctx.lineWidth = Math.max(0.6, Math.min(1.1, canvas.width / 560));
      ctx.lineJoin = 'round';
      drawFacePath(ctx, f.points);
      ctx.fill();
      // 贴面纹理先裁切到当前面，再由近处面覆盖，避免跨过旋钮与外壳。
      if(isCap&&tint&&/网罩/.test(materials?.[f.partIndex])){
        ctx.save();
        ctx.clip();
        const step=Math.max(3,Math.min(width,height)/140);
        const xs=f.points.map(p=>p.x),ys=f.points.map(p=>p.y);
        const x0=Math.min(...xs),y0=Math.min(...ys),x1=Math.max(...xs),y1=Math.max(...ys);
        ctx.fillStyle='rgba(0,0,0,.68)';
        ctx.beginPath();
        for(let row=0,y=y0;y<=y1;y+=step,row++){
          for(let x=x0+(row%2)*step/2;x<=x1;x+=step){
            ctx.moveTo(x+step*.31,y);
            ctx.arc(x,y,step*.31,0,2*Math.PI);
          }
        }
        ctx.fill();
        ctx.restore();
        drawFacePath(ctx,f.points);
      }
      ctx.stroke();
      // Replay every face, including uncolored occluders, in the same painter order.
      if(mask){
        mask.fillStyle=tint?'#fff':'#000';
        drawFacePath(mask,f.points);
        mask.fill();
        if(!tint){
          mask.lineWidth=ctx.lineWidth;
          mask.lineJoin=ctx.lineJoin;
          mask.strokeStyle='#000';
          mask.stroke();
        }
      }
    }
    if(mask){
      const {data}=mask.getImageData(0,0,canvas.width,canvas.height);
      for(let i=0;i<finishMask.length;i++)finishMask[i]=data[i*4]===255&&data[i*4+3]===255?1:0;
      mask.canvas.width=mask.canvas.height=0;
    }
    const blob = await toPng(canvas);
    canvas.width = canvas.height = 0;
    return blob;
  }

  // 渲染部件分区色块图（Region Map，每个部件 ID 映射唯一色块，供锁定区域可视化与核验）
  async function renderRegionMapBlob(parts, width, height, azimuth, elevation) {
    const proj = projectParts(parts, azimuth, elevation, width, height);
    if (!proj.faces.length) return null;
    const canvas = makeCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (const f of proj.faces) {
      ctx.fillStyle = f.regionColor;
      drawFacePath(ctx, f.points);
      ctx.fill();
    }
    const blob = await toPng(canvas);
    canvas.width = canvas.height = 0;
    return blob;
  }

  return {
    projectParts,
    partPalette,
    lockedPartSpecs,
    lockedMaterialDirective,
    viewSignature,
    renderDepthBlob,
    renderBlockClayBlob,
    renderRegionMapBlob
  };
});
