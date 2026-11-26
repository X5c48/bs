(function(root,factory){
  if(typeof module==='object'&&module.exports) module.exports=factory(require('./sketch-rules.js'));
  else root.WuyingShapeModel=factory(root.WuyingSketchRules);
})(globalThis,function(rules){
  'use strict';
  const labels={x:'中心 X',y:'中心 Y',width:'宽度',height:'高度',depth:'厚度',z:'深度位置',angle:'角度',name:'名称',shape:'轮廓'};
  const shapeNames={rectangle:'矩形',ellipse:'椭圆',polygon:'描线'};
  const fields=['x','y','width','height','angle'];
  const spatialFields=[...fields,'depth','z'];
  const rect=[{x:-.5,y:-.5},{x:.5,y:-.5},{x:.5,y:.5},{x:-.5,y:.5}];
  const oval=Array.from({length:40},(_,i)=>{
    const t=i/40*Math.PI*2;
    return {x:.5*Math.cos(t),y:.5*Math.sin(t)};
  });
  const round=value=>Math.round(value*100)/100;
  const caption=(value,key)=>key==='angle'?value+'°':typeof value==='number'?value+' px':String(value);
  const clone=value=>structuredClone(value);

  function polygon(part){
    const points=part.shape==='polygon'?part.points:part.shape==='ellipse'?oval:rect;
    const curved=part.shape==='polygon'&&points.some(p=>p.in||p.out);
    const outline=curved?rules.inspect(localOutline(points)):null;
    return (outline?.ok?outline.points.slice(0,-1):points).map(p=>world(part,p));
  }

  function world(part,{x,y}){
    const rad=part.angle*Math.PI/180,c=Math.cos(rad),s=Math.sin(rad);
    return {x:part.x+x*part.width*c-y*part.height*s,y:part.y+x*part.width*s+y*part.height*c};
  }
  function localOutline(points){
    return {closed:true,nodes:points.map(p=>({point:{x:p.x,y:p.y},in:p.in||p,out:p.out||p}))};
  }
  function outline(part){
    if(part.shape!=='polygon') return localOutline(polygon(part));
    return {closed:true,nodes:localOutline(part.points).nodes.map(n=>({
      point:world(part,n.point),in:world(part,n.in),out:world(part,n.out)
    }))};
  }
  const mix=(a,b,t)=>({x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t});
  function splitControls(a,b,t){
    const left=mix(a,a.out||a,t),middle=mix(a.out||a,b.in||b,t),right=mix(b.in||b,b,t);
    const incoming=mix(left,middle,t),outgoing=mix(middle,right,t);
    return {left,right,node:{...mix(incoming,outgoing,t),in:incoming,out:outgoing}};
  }
  function nearestSegment(part,point){
    let best={distance:Infinity};
    part.points.forEach((a,index)=>{
      const b=part.points[(index+1)%part.points.length];
      let previous=world(part,a);
      for(let step=1;step<=32;step++){
        const next=world(part,splitControls(a,b,step/32).node);
        const dx=next.x-previous.x,dy=next.y-previous.y;
        const fraction=Math.max(0,Math.min(1,((point.x-previous.x)*dx+(point.y-previous.y)*dy)/(dx*dx+dy*dy||1)));
        const distance=Math.hypot(previous.x+fraction*dx-point.x,previous.y+fraction*dy-point.y);
        if(distance<best.distance) best={index,t:(step-1+fraction)/32,distance};
        previous=next;
      }
    });
    return best;
  }
  function editNode(part,index,kind,local,independent=false){
    if(part.locked||part.shape!=='polygon'||!part.points[index]) throw new Error('请选择可编辑的节点。');
    const points=clone(part.points),a=points[index],b=points[(index+1)%points.length];
    if(kind==='insert'){
      const {left,right,node}=splitControls(a,b,local);
      a.out=left;b.in=right;points.splice(index+1,0,node);
    }else if(kind==='delete'){
      points.splice(index,1);
    }else if(kind==='in'||kind==='out'){
      a[kind]=local;
      if(!independent) a[kind==='in'?'out':'in']={x:2*a.x-local.x,y:2*a.y-local.y};
    }else{
      const x=Math.max(-.5,Math.min(.5,local.x)),y=Math.max(-.5,Math.min(.5,local.y));
      for(const side of ['in','out']) if(a[side]) a[side]={x:a[side].x+x-a.x,y:a[side].y+y-a.y};
      a.x=x;a.y=y;
    }
    const check=rules.inspect(localOutline(points));
    if(!check.ok) return {ok:false,reason:check.reason==='crossing'?'crossing':'invalid'};
    return {ok:true,part:{...part,points}};
  }

  function validate(part,size){
    if(!fields.every(key=>Number.isFinite(part[key]))) throw new Error('请填写有效的部件参数。');
    if(!Number.isFinite(part.depth)||!Number.isFinite(part.z)) throw new Error('请填写有效的部件厚度与深度位置。');
    // 细长部件（表针、指示箭头等）允许窄到 3px；再窄描线闭合都难保证
    if(part.width<3||part.height<3) throw new Error('部件宽高至少为 3 像素。');
    if(part.depth<4) throw new Error('部件厚度至少为 4 像素。');
    if(Math.abs(part.angle)>180) throw new Error('角度应在 -180° 至 180° 之间。');
    if(polygon(part).some(({x,y})=>x<-.001||y<-.001||x>size.width+.001||y>size.height+.001)){
      throw new Error('轮廓超出画布，请缩小、移动或调整角度。');
    }
    return part;
  }

  const defaultDepth=values=>Math.max(4,round(Math.min(values.width||40,values.height||40)*0.6));

  function createPart(id,shape,name,values,size){
    if(!Object.hasOwn(shapeNames,shape)) throw new Error('未知部件轮廓。');
    const title=String(name||'').trim().slice(0,60);
    if(!title) throw new Error('请填写部件名称。');
    const part={id,shape,name:title,locked:values.locked===true};
    for(const key of fields) part[key]=round(values[key]);
    part.depth=Number.isFinite(values.depth)?round(values.depth):defaultDepth(values);
    part.z=Number.isFinite(values.z)?round(values.z):0;
    if(shape==='polygon') part.points=clone(values.points);
    return validate(part,size);
  }

  function tracePart(id,name,stroke,size){
    const reject=()=>new Error('请描出一个闭合、面积足够且不自交的轮廓。');
    if(!Array.isArray(stroke)||stroke.length<3) throw reject();
    // 细长笔画（表针、指示线）：全局容差会把两条近似平行的边简化成自交的退化形状。
    // 用笔画自身包围盒收窄容差，细部件保住两边的节点，重试时再放宽一档。
    const xs=stroke.map(p=>p.x),ys=stroke.map(p=>p.y);
    const strokeSpan=Math.max(Math.max(...xs)-Math.min(...xs),Math.max(...ys)-Math.min(...ys));
    const base=Math.max(.8,Math.max(size.width,size.height)/450);
    const tolerance=Math.min(base,Math.max(.6,strokeSpan/10));
    let points=stroke.filter((p,i)=>!i||Math.hypot(p.x-stroke[i-1].x,p.y-stroke[i-1].y)>.25);
    if(points.length>3&&Math.hypot(points[0].x-points.at(-1).x,points[0].y-points.at(-1).y)<tolerance*2) points.pop();
    let accepted=null;
    for(const t of [tolerance*tolerance,base*base,(tolerance/2)**2]){
      let simplified=rules.simplifyStroke(points,t);
      if(simplified.length>3&&Math.hypot(simplified[0].x-simplified.at(-1).x,simplified[0].y-simplified.at(-1).y)<t) simplified.pop();
      if(simplified.length<3||simplified.length>90) continue;
      const nodes=simplified.map(point=>({point,in:point,out:point}));
      const check=rules.inspect({closed:true,nodes});
      if(check.ok){ accepted=simplified; break; }
    }
    if(!accepted) throw reject();
    const points2=accepted;
    const {x,y,width,height}=rules.inspect({closed:true,nodes:points2.map(point=>({point,in:point,out:point}))}).bounds;
    return createPart(id,'polygon',name,{x:x+width/2,y:y+height/2,width,height,angle:0,
      points:points2.map(p=>({x:(p.x-x)/width-.5,y:(p.y-y)/height-.5}))},size);
  }

  function find(parts,id){
    const part=parts.find(item=>item.id===id);
    if(!part) throw new Error('请先选择一个部件。');
    return part;
  }

  // ── 规整化：把描线轮廓吸附成标准几何，产物仍是 polygon（节点可继续拖，控制权不丢）──
  const TAU=Math.PI*2;
  function measureOutline(points){
    const n=points.length;
    let area=0,perimeter=0,minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity,cx=0,cy=0;
    for(let i=0;i<n;i++){
      const a=points[i],b=points[(i+1)%n];
      area+=a.x*b.y-b.x*a.y;
      perimeter+=Math.hypot(b.x-a.x,b.y-a.y);
      minX=Math.min(minX,a.x);maxX=Math.max(maxX,a.x);
      minY=Math.min(minY,a.y);maxY=Math.max(maxY,a.y);
      cx+=a.x;cy+=a.y;
    }
    area=Math.abs(area)/2;cx/=n;cy/=n;
    const width=maxX-minX,height=maxY-minY;
    let meanR=0;
    const radii=points.map(point=>Math.hypot(point.x-cx,point.y-cy));
    for(const radius of radii) meanR+=radius;
    meanR/=n;
    let variance=0;
    for(const radius of radii) variance+=(radius-meanR)**2;
    variance/=n;
    // 归一化半径离散度：按包围盒把轮廓拉成单位框后，椭圆也会变成圆——
    // 用它判断「椭圆度」，避免 2:1 的长椭圆被当成自由形。
    const normalizedRadii=points.map(point=>Math.hypot((point.x-cx)/(width||1),(point.y-cy)/(height||1)));
    let meanN=0;
    for(const radius of normalizedRadii) meanN+=radius;
    meanN/=n;
    let varianceN=0;
    for(const radius of normalizedRadii) varianceN+=(radius-meanN)**2;
    varianceN/=n;
    // 角部留白：完美矩形角点贴着包围盒角，圆角矩形会内缩约 0.41r。
    // 用它把「矩形」和「圆角矩形」分开（两者 rectFill 都接近 1）。
    const corners=[[minX,minY],[maxX,minY],[maxX,maxY],[minX,maxY]];
    let gap=0;
    for(const [qx,qy] of corners){
      let best=Infinity;
      for(const point of points) best=Math.min(best,Math.hypot(point.x-qx,point.y-qy));
      gap+=best;
    }
    const cornerGap=gap/4/Math.max(1,Math.min(width,height));
    return {
      cx,cy,width,height,minX,minY,maxX,maxY,area,perimeter,
      circularity:perimeter>0?4*Math.PI*area/(perimeter*perimeter):0,
      rectFill:width*height>0?area/(width*height):0,
      aspect:height>0?width/height:1,
      radialCv:meanR>0?Math.sqrt(variance)/meanR:1,
      normalizedCv:meanN>0?Math.sqrt(varianceN)/meanN:1,
      cornerGap,
      nodes:n
    };
  }

  // 复合矩形（阶梯/L形/T形等正交折线轮廓）拟合：
  // 基于用户手绘轮廓优化线条，而不是强行压成单一矩形框：
  // 1) 合并手抖产生的共线碎点；2) ±20° 内的近水平/近竖直边吸附正交，斜边保留；
  // 3) 接近共线的同向边对齐同一坐标；4) 精确求相邻直线交点得到利落可编辑节点。
  function simplifyClosedPoly(points,minLen,angleDeg=14){
    let pts=points.map(p=>({x:p.x,y:p.y}));
    const cosLimit=Math.cos(angleDeg*Math.PI/180);
    for(let pass=0;pass<4;pass++){
      let changed=false;
      for(let i=0;i<pts.length&&pts.length>4;i++){
        const a=pts[(i-1+pts.length)%pts.length],b=pts[i],c=pts[(i+1)%pts.length];
        const v1x=b.x-a.x,v1y=b.y-a.y,v2x=c.x-b.x,v2y=c.y-b.y;
        const l1=Math.hypot(v1x,v1y),l2=Math.hypot(v2x,v2y);
        if(l1<minLen||l2<minLen){ pts.splice(i,1); changed=true; break; }
        const dot=(v1x*v2x+v1y*v2y)/(l1*l2);
        if(dot>=cosLimit){ pts.splice(i,1); changed=true; break; }
      }
      if(!changed) break;
    }
    return pts;
  }

  function rectilinearScore(points,m){
    const minSide=Math.max(1,Math.min(m.width,m.height));
    const pts=simplifyClosedPoly(points,Math.max(2,minSide*.035),14);
    if(pts.length<5) return {axisRatio:0,edges:pts.length};
    let total=0,axis=0;
    for(let i=0;i<pts.length;i++){
      const a=pts[i],b=pts[(i+1)%pts.length];
      const dx=Math.abs(b.x-a.x),dy=Math.abs(b.y-a.y),len=Math.hypot(dx,dy);
      total+=len;
      const deg=Math.atan2(dy,dx)*180/Math.PI;
      if(deg<=20||deg>=70) axis+=len;
    }
    return {axisRatio:total>0?axis/total:0,edges:pts.length};
  }

  function compoundRectPoints(points,m){
    const minSide=Math.max(1,Math.min(m.width,m.height));
    const pts=simplifyClosedPoly(points,Math.max(2.5,minSide*.04),15);
    if(pts.length<4) return null;
    // 为每条边分类：H（水平）/ V（竖直）/ D（斜边保留）
    let edges=[];
    for(let i=0;i<pts.length;i++){
      const a=pts[i],b=pts[(i+1)%pts.length];
      const dx=b.x-a.x,dy=b.y-a.y,len=Math.hypot(dx,dy);
      if(len<1e-3) continue;
      const deg=Math.atan2(Math.abs(dy),Math.abs(dx))*180/Math.PI;
      if(deg<=20) edges.push({type:'H',val:(a.y+b.y)/2,a,b,len});
      else if(deg>=70) edges.push({type:'V',val:(a.x+b.x)/2,a,b,len});
      else edges.push({type:'D',a,b,len});
    }
    if(edges.length<4) return null;
    // 合并相邻同向 H+H 或 V+V 边（消除手绘直边上的小折弯）
    let merged=true;
    while(merged&&edges.length>4){
      merged=false;
      for(let i=0;i<edges.length;i++){
        const cur=edges[i],nxt=edges[(i+1)%edges.length];
        if((cur.type==='H'&&nxt.type==='H')||(cur.type==='V'&&nxt.type==='V')){
          const totalLen=cur.len+nxt.len;
          const val=(cur.val*cur.len+nxt.val*nxt.len)/totalLen;
          edges[i]={type:cur.type,val,a:cur.a,b:nxt.b,len:totalLen};
          edges.splice((i+1)%edges.length,1);
          merged=true;
          break;
        }
      }
    }
    // 同向近似共线坐标聚类（误差在宽/高 4.5% 内对齐同一轴线）
    const clusterAxis=(type,tol)=>{
      const group=edges.filter(e=>e.type===type).sort((u,v)=>u.val-v.val);
      let start=0;
      while(start<group.length){
        let end=start+1;
        while(end<group.length&&group[end].val-group[start].val<=tol) end++;
        const slice=group.slice(start,end);
        const wSum=slice.reduce((s,e)=>s+e.len,0);
        const avg=slice.reduce((s,e)=>s+e.val*e.len,0)/Math.max(1e-6,wSum);
        for(const e of slice) e.val=avg;
        start=end;
      }
    };
    clusterAxis('H',Math.max(3,m.height*.045));
    clusterAxis('V',Math.max(3,m.width*.045));

    // 求相邻两条边的交点
    const lineOf=e=>{
      if(e.type==='H') return {a:0,b:1,c:e.val};
      if(e.type==='V') return {a:1,b:0,c:e.val};
      const a=e.b.y-e.a.y,b=e.a.x-e.b.x;
      return {a,b,c:a*e.a.x+b*e.a.y};
    };
    const out=[];
    for(let i=0;i<edges.length;i++){
      const prev=edges[(i-1+edges.length)%edges.length],cur=edges[i];
      let pt;
      if(prev.type==='H'&&cur.type==='V') pt={x:cur.val,y:prev.val};
      else if(prev.type==='V'&&cur.type==='H') pt={x:prev.val,y:cur.val};
      else{
        const L1=lineOf(prev),L2=lineOf(cur);
        const det=L1.a*L2.b-L2.a*L1.b;
        const fallback=cur.a;
        if(Math.abs(det)>1e-3){
          const ix=(L1.c*L2.b-L2.c*L1.b)/det,iy=(L1.a*L2.c-L2.a*L1.c)/det;
          pt=Math.hypot(ix-fallback.x,iy-fallback.y)<=minSide*.45?{x:ix,y:iy}:{x:fallback.x,y:fallback.y};
        }else pt={x:fallback.x,y:fallback.y};
      }
      if(!out.length||Math.hypot(pt.x-out.at(-1).x,pt.y-out.at(-1).y)>1.5) out.push(pt);
    }
    if(out.length>1&&Math.hypot(out[0].x-out.at(-1).x,out[0].y-out.at(-1).y)<=1.5) out.pop();
    if(out.length<4) return null;
    // 校验不自交：若偶发自交则安全退回 null
    if(!rules.inspect(localOutline(out)).ok) return null;
    return out;
  }

  // 推荐目标形 + 匹配度；支持正交阶梯/L形等「复合矩形」，真正自由形仍给 null，避免把花瓶/星形强行掰坏
  function suggestShape(m,points){
    const nearSquare=Math.abs(m.aspect-1)<=.18;
    // 手绘圆的抖动通常在 ±8%，阈值太紧会把「画得不圆」误判成自由形
    const elliptic=m.normalizedCv<=.115;
    // 先按面积率排掉矩形/圆角矩形（两者 rectFill 都接近 1），再判椭圆度
    if(m.rectFill>=.93&&m.cornerGap<.025) return {target:'rectangle',score:Math.min(1,m.rectFill)};
    if(m.rectFill>=.9) return {target:'rounded',score:Math.min(1,m.rectFill*.95)};
    if(elliptic&&nearSquare) return {target:'circle',score:Math.max(0,1-m.normalizedCv*4)};
    if(elliptic) return {target:'ellipse',score:Math.max(0,1-m.normalizedCv*4)};
    if(m.rectFill>=.8) return {target:'rounded',score:Math.min(1,m.rectFill*.95)};
    if(Array.isArray(points)&&points.length>=5){
      const rectInfo=rectilinearScore(points,m);
      if(rectInfo.axisRatio>=.62&&rectInfo.edges>=5&&compoundRectPoints(points,m)){
        return {target:'compound',score:Math.min(.96,.55+rectInfo.axisRatio*.4)};
      }
    }
    return {target:null,score:0};
  }

  // 平滑完整曲线拟合：保留明显结构尖角，对其余节点做轻度位置松弛并生成 C1 连续的 Catmull-Rom 贝塞尔手柄
  function smoothCurvePoints(points,m){
    const minSide=Math.max(1,Math.min(m.width,m.height));
    let pts=simplifyClosedPoly(points,Math.max(4,minSide*.045),10);
    if(pts.length<3) return null;
    // 节点过多时按弧长均匀抽稀到最多 20 个，保证每个锚点都清晰可拖
    if(pts.length>20){
      const step=pts.length/20;
      pts=Array.from({length:20},(_,i)=>pts[Math.floor(i*step)%pts.length]);
    }
    const n=pts.length;
    const isCorner=new Array(n).fill(false);
    for(let i=0;i<n;i++){
      const a=pts[(i-1+n)%n],b=pts[i],c=pts[(i+1)%n];
      const v1x=b.x-a.x,v1y=b.y-a.y,v2x=c.x-b.x,v2y=c.y-b.y;
      const l1=Math.hypot(v1x,v1y),l2=Math.hypot(v2x,v2y);
      if(l1<1e-3||l2<1e-3) continue;
      const cos=Math.max(-1,Math.min(1,(v1x*v2x+v1y*v2y)/(l1*l2)));
      const turnDeg=Math.acos(cos)*180/Math.PI;
      if(turnDeg>=62) isCorner[i]=true;
    }
    // 仅对非尖角平滑节点做一轮轻度拉普拉斯去锯齿
    const relaxed=pts.map((p,i)=>{
      if(isCorner[i]) return {x:p.x,y:p.y};
      const prev=pts[(i-1+n)%n],next=pts[(i+1)%n];
      return {x:prev.x*.2+p.x*.6+next.x*.2,y:prev.y*.2+p.y*.6+next.y*.2};
    });
    // 计算平滑贝塞尔手柄（世界坐标），限制手柄长度不超过邻边 36%，防止自交成环
    const curved=relaxed.map((p,i)=>{
      if(isCorner[i]) return {x:p.x,y:p.y,in:{x:p.x,y:p.y},out:{x:p.x,y:p.y}};
      const prev=relaxed[(i-1+n)%n],next=relaxed[(i+1)%n];
      const tx=(next.x-prev.x)*.5,ty=(next.y-prev.y)*.5;
      const tLen=Math.hypot(tx,ty);
      if(tLen<1e-3) return {x:p.x,y:p.y,in:{x:p.x,y:p.y},out:{x:p.x,y:p.y}};
      const ux=tx/tLen,uy=ty/tLen;
      const dPrev=Math.hypot(p.x-prev.x,p.y-prev.y),dNext=Math.hypot(next.x-p.x,next.y-p.y);
      const hIn=Math.min(tLen*.34,dPrev*.36),hOut=Math.min(tLen*.34,dNext*.36);
      return {
        x:p.x,y:p.y,
        in:{x:p.x-ux*hIn,y:p.y-uy*hIn},
        out:{x:p.x+ux*hOut,y:p.y+uy*hOut}
      };
    });
    if(!rules.inspect(localOutline(curved)).ok) return null;
    return curved;
  }

  // 生成标准形轮廓点（世界坐标）。圆/椭圆 16 点、矩形 4 点、圆角矩形 12 点、复合矩形/平滑曲线按手绘特征保留节点。
  function standardPoints(target,m,corner=.16,sourcePoints=null){
    const {cx,cy,width,height,minX,minY,maxX,maxY}=m;
    if(target==='compound'&&Array.isArray(sourcePoints)) return compoundRectPoints(sourcePoints,m);
    if(target==='curve'&&Array.isArray(sourcePoints)) return smoothCurvePoints(sourcePoints,m);
    if(target==='circle'){
      const radius=(width+height)/4;
      return Array.from({length:16},(_,i)=>{const t=i/16*TAU;return {x:cx+radius*Math.cos(t),y:cy+radius*Math.sin(t)};});
    }
    if(target==='ellipse'){
      return Array.from({length:16},(_,i)=>{const t=i/16*TAU;return {x:cx+width/2*Math.cos(t),y:cy+height/2*Math.sin(t)};});
    }
    if(target==='rectangle') return [{x:minX,y:minY},{x:maxX,y:minY},{x:maxX,y:maxY},{x:minX,y:maxY}];
    if(target==='rounded'){
      const radius=Math.min(width,height)*Math.max(.02,Math.min(.45,corner));
      const points=[];
      const corners=[[minX+radius,minY+radius,Math.PI,1.5*Math.PI],[maxX-radius,minY+radius,1.5*Math.PI,2*Math.PI],
        [maxX-radius,maxY-radius,0,.5*Math.PI],[minX+radius,maxY-radius,.5*Math.PI,Math.PI]];
      for(const [ox,oy,from,to] of corners){
        for(let step=0;step<3;step++){const t=from+(to-from)*step/2;points.push({x:ox+radius*Math.cos(t),y:oy+radius*Math.sin(t)});}
      }
      return points;
    }
    return null;
  }

  // 把部件规整成 target；不传 target 时按推荐走。锁定部件拒绝，自由形拒绝（除非显式指定）。
  function regularize(part,size,options={}){
    if(!part) throw new Error('请先选择一个部件。');
    if(part.locked) throw new Error('部件已锁定，先解锁再规整。');
    if(part.shape==='polygon'&&(part.points||[]).length<3) throw new Error('这个部件没有可规整的轮廓。');
    const points=polygon(part);
    if(points.length<3) throw new Error('这个部件没有可规整的轮廓。');
    const metrics=measureOutline(points);
    const suggestion=suggestShape(metrics,points);
    const target=options.target||suggestion.target;
    if(!target) return {ok:false,reason:'freeform',metrics,suggestion,message:'这个轮廓更像自由造型，规整会丢掉特征。需要的话可以手动选一个标准形。'};
    const standard=standardPoints(target,metrics,options.corner,points);
    if(!standard||standard.length<3) return {ok:false,reason:'unsupported',metrics,suggestion,message:'暂不支持这种标准形。'};
    let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
    for(const point of standard){
      minX=Math.min(minX,point.x);maxX=Math.max(maxX,point.x);
      minY=Math.min(minY,point.y);maxY=Math.max(maxY,point.y);
    }
    const width=Math.max(3,maxX-minX),height=Math.max(3,maxY-minY);
    const next={
      ...clone(part),
      shape:'polygon',
      angle:0,
      x:minX+width/2,
      y:minY+height/2,
      width,
      height,
      points:standard.map(point=>{
        const norm=p=>({x:round((p.x-minX)/width-.5),y:round((p.y-minY)/height-.5)});
        const base=norm(point);
        if(point.in&&point.out) return {...base,in:norm(point.in),out:norm(point.out)};
        return base;
      })
    };
    if(target==='circle'||target==='ellipse'){
      const step=2*Math.PI/next.points.length;
      const tangent=2/3*Math.tan(step/4);
      next.points=next.points.map((_,index)=>{
        const t=index*step, x=.5*Math.cos(t),y=.5*Math.sin(t);
        const dx=-Math.sin(t)*tangent,dy=Math.cos(t)*tangent;
        return {x,y,in:{x:x-dx,y:y-dy},out:{x:x+dx,y:y+dy}};
      });
    }
    try{ validate(next,size); }
    catch(error){
      // 圆化可能把轮廓顶出画布，按比例收回到边界内
      const scale=Math.min(1,(size.width-4)/width,(size.height-4)/height);
      if(scale>=.999) return {ok:false,reason:'out-of-canvas',metrics,suggestion,message:error.message};
      next.width=Math.max(3,round(width*scale));
      next.height=Math.max(3,round(height*scale));
      next.x=Math.min(size.width-next.width/2-1,Math.max(next.width/2+1,next.x));
      next.y=Math.min(size.height-next.height/2-1,Math.max(next.height/2+1,next.y));
      validate(next,size);
    }
    next.updatedAt=part.updatedAt;
    next.name=part.name;
    return {ok:true,part:next,target,score:suggestion.target===target?suggestion.score:null,
      suggestion,metrics,changed:target!==(part.shape==='polygon'?'freeform':part.shape)};
  }

  // 轮廓特征（供 UI 显示匹配度，不落盘）
  function describeOutline(part){
    const points=polygon(part);
    if(points.length<3) return null;
    const metrics=measureOutline(points);
    return {metrics,suggestion:suggestShape(metrics,points)};
  }

  function updatePart(parts,id,patch,size){
    const part=find(parts,id);
    const lockOnly=Object.keys(patch).length===1&&typeof patch.locked==='boolean';
    if(part.locked&&!lockOnly) throw new Error('该部件已锁定，请先解除锁定。');
    const next={...part};
    if(lockOnly) next.locked=patch.locked;
    else{
      for(const key of fields) if(Object.hasOwn(patch,key)) next[key]=round(patch[key]);
      for(const key of ['depth','z']) if(Object.hasOwn(patch,key)) next[key]=round(patch[key]);
      // 描线部件拖节点：points 是归一化局部坐标，只对多边形开放
      if(Array.isArray(patch.points)&&next.shape==='polygon'){
        if(!rules.inspect(localOutline(patch.points)).ok) throw new Error('轮廓必须闭合且不自交。');
        next.points=clone(patch.points);
      }
      if(Object.hasOwn(patch,'name')){
        next.name=String(patch.name||'').trim().slice(0,60);
        if(!next.name) throw new Error('请填写部件名称。');
      }
    }
    validate(next,size);
    if(!lockOnly&&part.shape==='polygon'&&parts.some(item=>item.locked)){
      const fixed=parts.filter(item=>item.locked).flatMap(item=>outline(item).nodes.map(n=>n.point));
      const retained=outline(next).nodes.map(n=>n.point);
      const same=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y)<.001;
      if(outline(part).nodes.some(({point})=>fixed.some(p=>same(p,point))&&!retained.some(p=>same(p,point)))){
        throw new Error('与锁定部件共用的节点不能移动或删除。');
      }
    }
    return parts.map(item=>item.id===id?next:item);
  }

  function removePart(parts,id){
    if(find(parts,id).locked) throw new Error('该部件已锁定，请先解除锁定。');
    return parts.filter(part=>part.id!==id);
  }

  function variants(parts,id,key,amount,size){
    const part=find(parts,id);
    if(part.locked) throw new Error('该部件已锁定，请选择可改的部件。');
    if(!['width','height','angle','depth'].includes(key)||!Number.isFinite(amount)||amount<5||amount>40){
      throw new Error('请选择宽度、高度、角度或厚度，幅度应在 5 至 40 之间。');
    }
    const result=[], seen=new Set([part[key]]);
    for(const weight of [-1,.5,1]){
      const value=round(part[key]+weight*amount*(key==='angle'?1:part[key]/100));
      if(seen.has(value)) continue;
      let next;
      try { next=updatePart(parts,id,{[key]:value},size); }
      catch { continue; }
      seen.add(value);
      const delta=weight*amount, suffix=key==='angle'?'°':'%';
      result.push({parts:clone(next),label:labels[key]+' '+(delta>0?'+':'')+delta+suffix});
    }
    if(!result.length) throw new Error('候选超出画布或参数范围，请减小变动幅度。');
    return result;
  }

  // 拖动描线部件的一个节点（归一化局部坐标，钳在部件包围盒内）。
  // 自交/退化时返回 {ok:false,reason}，调用方据此丢弃本次移动（自动回退到上一合法形状）。
  function moveNode(part,index,local){
    if(part.shape!=='polygon'||!Array.isArray(part.points)) throw new Error('只有描线部件可以拖动节点。');
    if(part.locked) throw new Error('该部件已锁定，请先解除锁定。');
    if(!Number.isInteger(index)||index<0||index>=part.points.length) throw new Error('节点不存在。');
    return editNode(part,index,'anchor',local);
  }

  function diff(base,next){
    const previous=new Map(base.map(part=>[part.id,part]));
    const changes=[];
    for(const part of next){
      const before=previous.get(part.id);
      previous.delete(part.id);
      if(!before){
        changes.push({id:part.id,name:part.name,type:'added',fields:[]});
        continue;
      }
      const changed=[...spatialFields,'name','shape'].filter(key=>before[key]!==part[key])
        .map(key=>({key,label:labels[key],before:before[key],after:part[key]}));
      if(part.shape==='polygon'&&before.shape==='polygon'&&JSON.stringify(before.points)!==JSON.stringify(part.points)){
        if(before.points.length!==part.points.length){
          changed.push({key:'nodes',label:'节点数量',before:String(before.points.length),after:String(part.points.length)});
        }else{
          const format=p=>[p,p.in,p.out].filter(Boolean).map(q=>'('+[q.x,q.y].map(v=>Number(v.toFixed(4))).join(', ')+')').join(' ');
          part.points.forEach((p,index)=>{
            const old=before.points[index];
            if(JSON.stringify(old)!==JSON.stringify(p)) changed.push({key:'node',label:'节点 '+(index+1)+'（局部坐标）',before:format(old),after:format(p)});
          });
        }
      }
      if(changed.length) changes.push({id:part.id,name:part.name,type:'changed',fields:changed});
    }
    for(const part of previous.values()) changes.push({id:part.id,name:part.name,type:'removed',fields:[]});
    return changes;
  }

  function editRegion(parts,id,size){
    const target=find(parts,id);
    if(target.locked) throw new Error('该部件已锁定，请选择可改的部件。');
    const normalized=part=>polygon(part).map(({x,y})=>({x:Math.min(1,Math.max(0,x/size.width)),y:Math.min(1,Math.max(0,y/size.height))}));
    return {points:normalized(target),protectedAreas:parts.filter(part=>part.id!==id).map(normalized)};
  }

  function snapshot(asset){
    return {parentId:asset.id,parentName:asset.name,revision:asset.draft.revision,parts:clone(asset.draft.parts)};
  }

  /* ── 深度维度：迁移、三视图推导、体块投影（融合自 11-04 结构空间原型） ── */

  // 旧草稿部件缺 depth/z 时返回 true（读取处据此一次性迁移落盘）
  function needsNormalize(parts){
    return Array.isArray(parts)&&parts.some(part=>!Number.isFinite(part?.depth)||!Number.isFinite(part?.z));
  }
  function normalizeParts(parts){
    return (parts||[]).map(part=>{
      if(Number.isFinite(part.depth)&&Number.isFinite(part.z)) return part;
      const next={...part};
      if(!Number.isFinite(next.depth)) next.depth=defaultDepth(next);
      if(!Number.isFinite(next.z)) next.z=0;
      next.depth=round(next.depth);
      return next;
    });
  }

  // 轮廓的轴对齐包围盒（已含旋转）。侧视/俯视与体块都用它，
  // 保证「角度改了，三视图与体块仍是同一个物体」。
  function outlineBounds(part){
    const points=polygon(part);
    let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
    for(const {x,y} of points){
      if(x<minX)minX=x; if(x>maxX)maxX=x;
      if(y<minY)minY=y; if(y>maxY)maxY=y;
    }
    return {x:minX,y:minY,width:maxX-minX,height:maxY-minY};
  }

  // 侧视投影：横轴=深度，竖轴=旋转后轮廓的高度区间
  function sideRect(part){
    const box=outlineBounds(part);
    return {x:part.z-part.depth/2,y:box.y,width:part.depth,height:box.height};
  }
  // 俯视投影：横轴=旋转后轮廓的宽度区间，纵轴=深度
  function topRect(part){
    const box=outlineBounds(part);
    return {x:box.x,y:part.z-part.depth/2,width:box.width,height:part.depth};
  }
  // 所有部件占用的深度区间（三视图格宽与对齐用）
  function depthSpan(parts){
    if(!parts.length) return {min:0,max:0};
    let min=Infinity,max=-Infinity;
    for(const part of parts){
      min=Math.min(min,part.z-part.depth/2);
      max=Math.max(max,part.z+part.depth/2);
    }
    return {min,max};
  }

  // 体块投影（P2/P5）：把部件真实轮廓沿深度挤成棱柱，再按方位/俯仰投影。
  // 与二维轮廓、侧/俯视同一份几何，所以转动角度时体块与三视图始终是同一个物体。
  // 返回可见面（远→近），shade∈[0.3,1] 供页面配色。
  function blockFaces(part,az=0.5,el=0.42){
    const outline=polygon(part);
    if(outline.length<3) return [];
    const half=Math.max(2,part.depth/2);
    // 统一绕向：屏幕坐标下鞋带面积为正=顺时针，此时边 (dx,dy) 的外法线为 (dy,-dx)
    let signed=0;
    for(let i=0;i<outline.length;i++){
      const a=outline[i],b=outline[(i+1)%outline.length];
      signed+=a.x*b.y-b.x*a.y;
    }
    const ring=signed<0?[...outline].reverse():outline;
    const ca=Math.cos(az),sa=Math.sin(az),ce=Math.cos(el),se=Math.sin(el);
    const project=(x,y,z)=>{
      const x1=x*ca-z*sa,z1=x*sa+z*ca;
      return {x:x1,y:y*ce-z1*se,d:y*se+z1*ce};
    };
    const rotateNormal=(nx,ny,nz)=>{
      const rx=nx*ca-nz*sa,rz=nx*sa+nz*ca;
      return {x:rx,y:ny*ce-rz*se,z:ny*se+rz*ce};
    };
    const light=rotateNormal(-0.45,-0.72,-0.53);
    const faceOf=(id,normal,points3)=>{
      const projected=points3.map(([x,y,z])=>project(x,y,z));
      return {id,normal:rotateNormal(normal[0],normal[1],normal[2]),
        depth:projected.reduce((sum,p)=>sum+p.d,0)/projected.length,points:projected};
    };
    const faces=[
      faceOf('front',[0,0,-1],ring.map(p=>[p.x,p.y,part.z-half])),
      faceOf('back',[0,0,1],ring.map(p=>[p.x,p.y,part.z+half]))
    ];
    for(let i=0;i<ring.length;i++){
      const a=ring[i],b=ring[(i+1)%ring.length];
      const dx=b.x-a.x,dy=b.y-a.y,len=Math.hypot(dx,dy)||1;
      faces.push(faceOf('wall-'+i,[dy/len,-dx/len,0],
        [[a.x,a.y,part.z-half],[b.x,b.y,part.z-half],[b.x,b.y,part.z+half],[a.x,a.y,part.z+half]]));
    }
    return faces
      .filter(face=>face.normal.z<0) // 法线朝向相机（观察系 z 分量为负）才可见
      .map(face=>{
        const shade=Math.min(1,Math.max(0.3,
          0.45+0.55*Math.max(0,face.normal.x*light.x+face.normal.y*light.y+face.normal.z*light.z)));
        return {id:face.id,points:face.points,shade};
      })
      .sort((a,b)=>b.depth-a.depth);
  }
  // 部件在观察系中的中心深度（多部件画家算法排序用：远的先画）
  function blockDepth(part,az){
    const ca=Math.cos(az),sa=Math.sin(az);
    return part.x*sa+part.z*ca;
  }

  return {labels,shapeNames,caption,polygon,createPart,tracePart,updatePart,removePart,variants,diff,editRegion,snapshot,moveNode,editNode,nearestSegment,outline,world,
    needsNormalize,normalizeParts,outlineBounds,sideRect,topRect,depthSpan,blockFaces,blockDepth,defaultDepth,
    regularize,describeOutline,measureOutline,suggestShape,standardPoints};
});

