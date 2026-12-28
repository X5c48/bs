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
    if(part.surface&&!['case','disc','barrel','nozzle','vessel','ring','frame'].includes(part.surface))throw Error('请选择有效的白模形状。');
    if(part.wall!=null&&(!Number.isFinite(part.wall)||part.wall<5||part.wall>80))throw Error('孔壁比例应在 5% 到 80% 之间。');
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
    if(values.surface)part.surface=values.surface;
    if(values.wall!=null)part.wall=values.wall;
    for(const key of fields) part[key]=round(values[key]);
    part.depth=Number.isFinite(values.depth)?round(values.depth):defaultDepth(values);
    part.z=Number.isFinite(values.z)?round(values.z):0;
    if(Number.isFinite(values.depthLayer)) part.depthLayer=values.depthLayer;
    if(typeof values.parentId==='string'&&values.parentId) part.parentId=values.parentId;
    if(values.confirmed===false) part.confirmed=false;
    if(shape==='polygon') part.points=clone(values.points);
    return validate(part,size);
  }

  function tracePart(id,name,stroke,size,options={}){
    const reject=()=>new Error('请描出一个闭合、面积足够且不自交的轮廓。');
    if(!Array.isArray(stroke)||stroke.length<3) throw reject();
    const inspectStroke=points=>rules.inspect({closed:true,nodes:points.map(point=>({point,in:point,out:point}))});
    let accepted=null,check;
    // 矢量化给出的闭环只移除与起点重合的闭合节点，保留间距较近但独立的节点。
    if(options?.preSimplified){
      const first=stroke[0],last=stroke.at(-1);
      const closed=first.x===last.x&&first.y===last.y;
      const ring=closed?stroke.slice(0,-1):stroke;
      if(ring.length<=90){
        check=inspectStroke(ring);
        if(check.ok) accepted=ring;
      }
    }
    if(!accepted){
      // 细长手绘轮廓用自身跨度收窄简化容差，保留两侧近似平行的边。
      const xs=stroke.map(p=>p.x),ys=stroke.map(p=>p.y);
      const strokeSpan=Math.max(Math.max(...xs)-Math.min(...xs),Math.max(...ys)-Math.min(...ys));
      const base=Math.max(.8,Math.max(size.width,size.height)/450);
      const tolerance=Math.min(base,Math.max(.6,strokeSpan/10));
      const points=stroke.filter((p,i)=>!i||Math.hypot(p.x-stroke[i-1].x,p.y-stroke[i-1].y)>.25);
      if(points.length>3&&Math.hypot(points[0].x-points.at(-1).x,points[0].y-points.at(-1).y)<tolerance*2) points.pop();
      const tolerances=[tolerance*tolerance,base*base,(tolerance/2)**2];
      if(options?.preSimplified){
        tolerances.push((base*2)**2,(base*4)**2,(base*8)**2,(strokeSpan*0.025)**2,(strokeSpan*0.05)**2);
      }
      for(const t of tolerances){
        const simplified=rules.simplifyStroke(points,t);
        if(simplified.length>3&&Math.hypot(simplified[0].x-simplified.at(-1).x,simplified[0].y-simplified.at(-1).y)<Math.sqrt(t)) simplified.pop();
        if(simplified.length<3||simplified.length>90) continue;
        check=inspectStroke(simplified);
        if(check.ok){ accepted=simplified; break; }
      }
      if(!accepted&&points.length>=3&&points.length<=90){
        check=inspectStroke(points);
        if(check.ok) accepted=points;
      }
      // 兜底：自动语义分件（SAM 2.1）的像素边界偶发 1px 细颈自交时，退化为凸包保护大主体不丢失
      if(!accepted&&options?.preSimplified&&points.length>=6&&strokeSpan>=16){
        const sorted=[...points].sort((a,b)=>a.x-b.x||a.y-b.y);
        const cross=(o,a,b)=>(a.x-o.x)*(b.y-o.y)-(a.y-o.y)*(b.x-o.x);
        const lower=[],upper=[];
        for(const pt of sorted){
          while(lower.length>=2&&cross(lower[lower.length-2],lower[lower.length-1],pt)<=0) lower.pop();
          lower.push(pt);
        }
        for(let i=sorted.length-1;i>=0;i--){
          const pt=sorted[i];
          while(upper.length>=2&&cross(upper[upper.length-2],upper[upper.length-1],pt)<=0) upper.pop();
          upper.push(pt);
        }
        lower.pop();upper.pop();
        const hull=lower.concat(upper);
        const hullTol=(strokeSpan*0.015)**2;
        const hullRing=hull.length>90?rules.simplifyStroke(hull,hullTol):hull;
        if(hullRing.length>=3&&hullRing.length<=90){
          check=inspectStroke(hullRing);
          if(check.ok) accepted=hullRing;
        }
      }
    }
    if(!accepted) throw reject();
    const {x,y,width,height}=check.bounds;
    return createPart(id,'polygon',name,{x:x+width/2,y:y+height/2,width,height,angle:0,
      points:accepted.map(p=>({x:(p.x-x)/width-.5,y:(p.y-y)/height-.5}))},size);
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
    let signedArea2=0,cxSum=0,cySum=0,perimeter=0,minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
    for(let i=0;i<n;i++){
      const a=points[i],b=points[(i+1)%n];
      const cross=a.x*b.y-b.x*a.y;
      signedArea2+=cross;
      cxSum+=(a.x+b.x)*cross;
      cySum+=(a.y+b.y)*cross;
      perimeter+=Math.hypot(b.x-a.x,b.y-a.y);
      minX=Math.min(minX,a.x);maxX=Math.max(maxX,a.x);
      minY=Math.min(minY,a.y);maxY=Math.max(maxY,a.y);
    }
    const area=Math.abs(signedArea2)/2;
    const width=maxX-minX,height=maxY-minY;
    // 用多边形面积质心（而非顶点算术均值）计算中心，避免 RDP 节点分布不均导致圆/椭圆中心偏移与误判
    const boxCx=(minX+maxX)/2,boxCy=(minY+maxY)/2;
    const cx=Math.abs(signedArea2)>1e-6?cxSum/(3*signedArea2):boxCx;
    const cy=Math.abs(signedArea2)>1e-6?cySum/(3*signedArea2):boxCy;
    let meanR=0;
    const radii=points.map(point=>Math.hypot(point.x-cx,point.y-cy));
    for(const radius of radii) meanR+=radius;
    meanR/=n;
    let variance=0;
    for(const radius of radii) variance+=(radius-meanR)**2;
    variance/=n;
    // 归一化半径离散度：按包围盒把轮廓拉成单位框后，椭圆也会变成圆——
    // 用它判断「椭圆度」，避免 2:1 的长椭圆被当成自由形。
    const normalizedRadii=points.map(point=>Math.hypot((point.x-boxCx)/(width||1),(point.y-boxCy)/(height||1)));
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

  // 平滑完整曲线拟合：先检测明显结构尖角并严格保留，再按弧长抽稀其余平滑段并生成 C1 连续的 Catmull-Rom 贝塞尔手柄
  function smoothCurvePoints(points,m){
    const minSide=Math.max(1,Math.min(m.width,m.height));
    let pts=simplifyClosedPoly(points,Math.max(4,minSide*.045),10);
    if(pts.length<3) return null;
    const turnAngleAt=(arr,i)=>{
      const len=arr.length;
      const a=arr[(i-1+len)%len],b=arr[i],c=arr[(i+1)%len];
      const v1x=b.x-a.x,v1y=b.y-a.y,v2x=c.x-b.x,v2y=c.y-b.y;
      const l1=Math.hypot(v1x,v1y),l2=Math.hypot(v2x,v2y);
      if(l1<1e-3||l2<1e-3) return 0;
      const cos=Math.max(-1,Math.min(1,(v1x*v2x+v1y*v2y)/(l1*l2)));
      return Math.acos(cos)*180/Math.PI;
    };
    // 节点过多时优先保留结构尖角，再按累计弧长均匀保留其余节点（防止旧版按索引抽稀吞掉关键拐角）
    if(pts.length>20){
      const keep=new Set();
      for(let i=0;i<pts.length;i++) if(turnAngleAt(pts,i)>=58) keep.add(i);
      const cum=[0];
      for(let i=1;i<=pts.length;i++){
        const a=pts[i-1],b=pts[i%pts.length];
        cum.push(cum[i-1]+Math.hypot(b.x-a.x,b.y-a.y));
      }
      const total=cum[pts.length]||1;
      const target=20;
      for(let k=0;k<target&&keep.size<target;k++){
        const want=(k/target)*total;
        let bestIdx=0,bestErr=Infinity;
        for(let i=0;i<pts.length;i++){
          const err=Math.abs(cum[i]-want);
          if(err<bestErr){ bestErr=err; bestIdx=i; }
        }
        keep.add(bestIdx);
      }
      pts=[...keep].sort((a,b)=>a-b).map(i=>pts[i]);
    }
    const n=pts.length;
    const isCorner=new Array(n).fill(false);
    for(let i=0;i<n;i++){
      if(turnAngleAt(pts,i)>=62) isCorner[i]=true;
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
    if(options.preserveOutline&&sampleOutlineIou(points,polygon(next),metrics)<.99){
      return {ok:false,reason:'outline-change',metrics,suggestion};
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
    if(lockOnly){
      next.locked=patch.locked;
      if(patch.locked===true&&next.confirmed===false) next.confirmed=true;
    }else{
      for(const key of fields) if(Object.hasOwn(patch,key)) next[key]=round(patch[key]);
      for(const key of ['depth','z']) if(Object.hasOwn(patch,key)) next[key]=round(patch[key]);
      // 描线部件拖节点：points 是归一化局部坐标，只对多边形开放
      if(Array.isArray(patch.points)&&next.shape==='polygon'){
        if(!rules.inspect(localOutline(patch.points)).ok) throw new Error('轮廓必须闭合且不自交。');
        next.points=clone(patch.points);
      }
      if(Object.hasOwn(patch,'color')) next.color=patch.color;
      if(Object.hasOwn(patch,'material')) next.material=patch.material;
      if(Object.hasOwn(patch,'surface'))next.surface=patch.surface;
      if(Object.hasOwn(patch,'wall'))next.wall=patch.wall;
      if(Object.hasOwn(patch,'name')){
        next.name=String(patch.name||'').trim().slice(0,60);
        if(!next.name) throw new Error('请填写部件名称。');
        if(next.name!==part.name) next.manualName=true;
      }
      if(next.confirmed===false) next.confirmed=true;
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
    // 观察系三点影棚布光（主光左上前 + 冷调侧轮廓光 + 地面漫反射 + Blinn-Phong 高光）：
    // 拖拽旋转体块时，高光与明暗随法线实时流动，呈现出真实工业油泥白模的立体体积感！
    const keyL=[-0.42,-0.68,-0.60];
    const fillL=[0.64,-0.22,-0.73];
    const bounceL=[0,0.85,-0.52];
    const halfV=[-0.23,-0.38,-0.89];
    const faceOf=(id,normal,points3,extra={})=>{
      const projected=points3.map(([x,y,z])=>project(x,y,z));
      const rotN=rotateNormal(normal[0],normal[1],normal[2]);
      const p0=projected[0];
      const planeC=rotN.x*p0.x+rotN.y*p0.y+rotN.z*p0.d;
      let minD=Infinity,maxD=-Infinity;
      for(const p of projected){ if(p.d<minD)minD=p.d; if(p.d>maxD)maxD=p.d; }
      return {id,normal:rotN,planeC,minD,maxD,
        depth:projected.reduce((sum,p)=>sum+p.d,0)/projected.length,points:projected,...extra};
    };
    const faces=[
      faceOf('front',[0,0,-1],ring.map(p=>[p.x,p.y,part.z-half])),
      faceOf('back',[0,0,1],ring.map(p=>[p.x,p.y,part.z+half]))
    ];
    const edgeNormals=ring.map((a,i)=>{
      const b=ring[(i+1)%ring.length];
      const dx=b.x-a.x,dy=b.y-a.y,len=Math.hypot(dx,dy)||1;
      return [dy/len,-dx/len];
    });
    const wallRotNormals=edgeNormals.map(n=>rotateNormal(n[0],n[1],0));
    for(let i=0;i<ring.length;i++){
      const a=ring[i],b=ring[(i+1)%ring.length];
      const nCur=edgeNormals[i];
      const iPrev=(i-1+ring.length)%ring.length;
      const iNext=(i+1)%ring.length;
      const nPrev=edgeNormals[iPrev];
      const nNext=edgeNormals[iNext];
      const dotPrev=nCur[0]*nPrev[0]+nCur[1]*nPrev[1];
      const dotNext=nCur[0]*nNext[0]+nCur[1]*nNext[1];
      // 平滑曲面侧壁（相邻边法线夹角 < 35°）隐藏竖向分片线；仅当两侧壁均可见且夹角 >= 35° 时绘制内部结构竖脊折线
      const smoothWall=dotPrev>0.82&&dotNext>0.82;
      const creasePrev=dotPrev<=0.82&&wallRotNormals[iPrev].z<0;
      faces.push(faceOf('wall-'+i,[nCur[0],nCur[1],0],
        [[a.x,a.y,part.z-half],[b.x,b.y,part.z-half],[b.x,b.y,part.z+half],[a.x,a.y,part.z+half]],
        {smoothWall,creasePrev}));
    }
    return faces
      .filter(face=>face.normal.z<0) // 法线朝向相机（观察系 z 分量为负）才可见
      .map(face=>{
        const nx=face.normal.x,ny=face.normal.y,nz=face.normal.z;
        const key=Math.max(0,nx*keyL[0]+ny*keyL[1]+nz*keyL[2]);
        const fill=Math.max(0,nx*fillL[0]+ny*fillL[1]+nz*fillL[2]);
        const bounce=Math.max(0,nx*bounceL[0]+ny*bounceL[1]+nz*bounceL[2]);
        const rim=Math.pow(Math.max(0,1-Math.abs(nz)),2.2)*0.07;
        const spec=Math.pow(Math.max(0,nx*halfV[0]+ny*halfV[1]+nz*halfV[2]),14)*0.20;
        const shade=Math.min(1,Math.max(0.30,0.30+0.52*key+0.13*fill+0.07*bounce+rim+spec));
        return {
          id:face.id,points:face.points,shade,spec,depth:face.depth,
          minD:face.minD,maxD:face.maxD,planeC:face.planeC,normal:face.normal,
          smoothWall:!!face.smoothWall,creasePrev:!!face.creasePrev
        };
      })
      .sort((a,b)=>b.depth-a.depth);
  }
  // 部件在观察系中的中心深度（兼容 2 参调用，传入 el 时精确计算三维俯仰深度，消除遮挡错乱）
  function blockDepth(part,az,el=0){
    const ca=Math.cos(az),sa=Math.sin(az),ce=Math.cos(el),se=Math.sin(el);
    const z1=part.x*sa+part.z*ca;
    return part.y*se+z1*ce;
  }

  // 精确平面深度 + 父子层级拓扑面片排序（远 → 近）：
  // 解决质心均值深度在斜视角下把偏心内嵌部件（按键、旋钮、侧窗）错误藏到宽大父盖面背后的问题，
  // 同时消除相邻接触/重叠部件旋转时的前后穿插与 Z-fighting。
  function sortProjectedFaces(items,orbit={}){
    const n=items.length;
    if(n<=1) return items.slice();
    const az=orbit.az||0,el=orbit.el||0;
    const frontFacing=Math.cos(az)*Math.cos(el);
    const meta=items.map((item,idx)=>{
      const pts=item.orthoPoints||item.face.points;
      let minX=Infinity,maxX=-Infinity,minY=Infinity,maxY=-Infinity;
      let minD=Infinity,maxD=-Infinity;
      for(const p of pts){
        if(p.x<minX)minX=p.x; if(p.x>maxX)maxX=p.x;
        if(p.y<minY)minY=p.y; if(p.y>maxY)maxY=p.y;
        if(p.d<minD)minD=p.d; if(p.d>maxD)maxD=p.d;
      }
      const f=item.face;
      const normal=f.normal||{x:0,y:0,z:-1};
      const planeC=Number.isFinite(f.planeC)
        ? f.planeC
        : (pts.length?normal.x*pts[0].x+normal.y*pts[0].y+normal.z*pts[0].d:0);
      return {
        idx,item,minX,maxX,minY,maxY,
        area:Math.max(1,(maxX-minX)*(maxY-minY)),
        minD:Number.isFinite(f.minD)?f.minD:minD,
        maxD:Number.isFinite(f.maxD)?f.maxD:maxD,
        depth:Number.isFinite(f.depth)?f.depth:(minD+maxD)*0.5,
        normal,planeC,
        layer:Number(item.layer)||0,
        partId:item.partId||item.part?.id||'',
        parentId:item.parentId||item.part?.parentId||'',
        faceId:f.id||''
      };
    });

    const evalPlaneD=(m,x,y)=>{
      if(Math.abs(m.normal.z)<0.06) return m.depth;
      const d=(m.planeC-m.normal.x*x-m.normal.y*y)/m.normal.z;
      return Math.max(m.minD,Math.min(m.maxD,d));
    };
    const ptInPoly2d=(x,y,pts)=>{
      if(!pts||pts.length<3) return false;
      let inside=false;
      for(let i=0,j=pts.length-1;i<pts.length;j=i++){
        const xi=pts[i].x,yi=pts[i].y,xj=pts[j].x,yj=pts[j].y;
        if(((yi>y)!==(yj>y))&&(x<(xj-xi)*(y-yi)/((yj-yi)||1e-9)+xi)) inside=!inside;
      }
      return inside;
    };
    // 寻找同时落在两面片 2D 投影多边形严格内部的真实交叠采样点（消除斜方体相邻面 AABB 重叠但面片不交叠时的误判）
    const findOverlapPoint=(a,b)=>{
      const pA=a.pts,pB=b.pts;
      if(ptInPoly2d(b.cx,b.cy,pA)) return {x:b.cx,y:b.cy};
      if(ptInPoly2d(a.cx,a.cy,pB)) return {x:a.cx,y:a.cy};
      const stepB=Math.max(1,Math.floor(pB.length/12));
      for(let k=0;k<pB.length;k+=stepB){
        const sx=pB[k].x*0.88+b.cx*0.12,sy=pB[k].y*0.88+b.cy*0.12;
        if(ptInPoly2d(sx,sy,pA)) return {x:sx,y:sy};
      }
      const stepA=Math.max(1,Math.floor(pA.length/12));
      for(let k=0;k<pA.length;k+=stepA){
        const sx=pA[k].x*0.88+a.cx*0.12,sy=pA[k].y*0.88+a.cy*0.12;
        if(ptInPoly2d(sx,sy,pB)) return {x:sx,y:sy};
      }
      return null;
    };
    for(const m of meta){
      const pts=m.item.orthoPoints||m.item.face.points;
      m.pts=pts;
      let sx=0,sy=0;
      for(const p of pts){ sx+=p.x; sy+=p.y; }
      m.cx=pts.length?sx/pts.length:(m.minX+m.maxX)*0.5;
      m.cy=pts.length?sy/pts.length:(m.minY+m.maxY)*0.5;
    }

    const after=Array.from({length:n},()=>[]);
    const inDeg=new Int32Array(n);
    const addEdge=(beforeIdx,afterIdx)=>{
      after[beforeIdx].push(afterIdx);
      inDeg[afterIdx]++;
    };

    for(let i=0;i<n;i++){
      const a=meta[i];
      for(let j=i+1;j<n;j++){
        const b=meta[j];
        // 2D 正交包围盒无交叠则不构成视觉遮挡约束
        const ox0=Math.max(a.minX,b.minX),ox1=Math.min(a.maxX,b.maxX);
        const oy0=Math.max(a.minY,b.minY),oy1=Math.min(a.maxY,b.maxY);
        if(ox1<=ox0+0.2||oy1<=oy0+0.2) continue;

        // 1) 父子内嵌层级优先：正面朝向相机时，父体前盖面永远在子件所有可见面之前绘制
        if(a.partId!==b.partId){
          const bChildOfA=(b.parentId&&b.parentId===a.partId)||(b.layer>a.layer&&((ox1-ox0)*(oy1-oy0))/b.area>=0.62);
          const aChildOfB=(a.parentId&&a.parentId===b.partId)||(a.layer>b.layer&&((ox1-ox0)*(oy1-oy0))/a.area>=0.62);
          if(bChildOfA){
            if(frontFacing>0.05&&a.faceId==='front'){ addEdge(i,j); continue; }
            if(frontFacing<-0.05&&a.faceId==='back'){ addEdge(j,i); continue; }
          }else if(aChildOfB){
            if(frontFacing>0.05&&b.faceId==='front'){ addEdge(j,i); continue; }
            if(frontFacing<-0.05&&b.faceId==='back'){ addEdge(i,j); continue; }
          }
        }

        // 2) 仅当两面片 2D 投影内部真实交叠时，在交叠点处求精确平面深度（d 越大离相机越远）
        const hit=findOverlapPoint(a,b);
        if(!hit) continue;
        const dA=evalPlaneD(a,hit.x,hit.y);
        const dB=evalPlaneD(b,hit.x,hit.y);
        const diff=dA-dB;
        if(diff>0.35){ addEdge(i,j); }
        else if(diff<-0.35){ addEdge(j,i); }
        else if(a.layer!==b.layer){
          if(frontFacing>=-0.05){
            if(a.layer<b.layer) addEdge(i,j); else addEdge(j,i);
          }else{
            if(a.layer>b.layer) addEdge(i,j); else addEdge(j,i);
          }
        }
      }
    }

    // Kahn 拓扑排序：无前置依赖的候选里始终先画最远（depth 最大、同深度 layer 较小）的面；遇极少数交叉环按最远深度破环
    const placed=new Uint8Array(n);
    const out=[];
    for(let step=0;step<n;step++){
      let best=-1;
      for(let i=0;i<n;i++){
        if(placed[i]||inDeg[i]>0) continue;
        if(best<0||meta[i].depth>meta[best].depth+1e-6||(Math.abs(meta[i].depth-meta[best].depth)<=1e-6&&meta[i].layer<meta[best].layer)){
          best=i;
        }
      }
      if(best<0){
        for(let i=0;i<n;i++){
          if(placed[i]) continue;
          if(best<0||meta[i].depth>meta[best].depth+1e-6||(Math.abs(meta[i].depth-meta[best].depth)<=1e-6&&meta[i].layer<meta[best].layer)){
            best=i;
          }
        }
      }
      placed[best]=1;
      out.push(meta[best].item);
      for(const nxt of after[best]) inDeg[nxt]--;
    }
    return out;
  }

  // 复杂造型 3D 体积比例与空间装配求解器：
  // 1) 按部件形态类别（body/plinth/canopy/stem/protrusion/inset）协调 3D 厚度，杜绝宽扁底座被压成纸片、细杆失衡；
  // 2) 内嵌子部件（depthLayer > 0）严格装配在父部件前表面（-z 方向），向父体咬合 embed 消除旋转悬空，向前自然凸起；
  // 3) 强制左右对称部件同厚度、同 Z 深度，确保 360° 多视角一致。
  function harmonizeStructure(parts,layouts=[],size,{fixedPartCount=0}={}){
    if(!Array.isArray(parts)||!parts.length) return [];
    const clamp=(v,lo,hi)=>Math.max(lo,Math.min(hi,v));
    const boxes=parts.map(p=>outlineBounds(p));
    const metaOf=i=>(layouts&&layouts[i])||{};

    // 1. 寻找主壳体参考深度（优先 proportionClass/role === 'body'，否则取面积最大的根部件）
    let bodyIdx=-1,bodyArea=-1;
    for(let i=0;i<parts.length;i++){
      const m=metaOf(i);
      if((m.depthLayer||0)>0) continue;
      const area=boxes[i].width*boxes[i].height;
      if(m.proportionClass==='body'||m.role==='body'){ bodyIdx=i; bodyArea=area; break; }
      if(area>bodyArea){ bodyArea=area; bodyIdx=i; }
    }
    const bodyBox=boxes[bodyIdx<0?0:bodyIdx];
    const bMin=Math.max(12,Math.min(bodyBox.width,bodyBox.height));
    const bMax=Math.max(bMin,Math.max(bodyBox.width,bodyBox.height));
    // Side elevations with multiple parallel slides share one envelope. Width
    // alone overestimates depth for long narrow mechanisms seen from the side.
    const slides=boxes.map((b,i)=>({b,i})).filter(({b,i})=>i!==bodyIdx&&
      b.width>bodyBox.width*.55&&b.width>5*b.height&&
      Math.abs(b.x+b.width/2-bodyBox.x-bodyBox.width/2)<bodyBox.width*.22&&
      b.y>=bodyBox.y+bodyBox.height*.6&&b.y<bodyBox.y+bodyBox.height*1.8);
    const stacked=bodyBox.width>bodyBox.height*2.5&&slides.length>=3&&
      slides.some(({b})=>b.width>bodyBox.width*.9&&b.y>=bodyBox.y+bodyBox.height);
    const estimatedDepth=stacked?clamp(round(bMin*.86),24,220):bMax/bMin>1.8
      ? clamp(round(Math.max(bMin*0.78,bMax*0.46)),32,240)
      : clamp(round(bMin*0.72),28,220);
    const bodyDepth=bodyIdx>=0&&bodyIdx<fixedPartCount?parts[bodyIdx].depth:estimatedDepth;

    // 2. 第一遍：为所有根部件（depthLayer === 0）计算协调厚度与对齐 Z 轴
    const result=parts.map((part,i)=>i<fixedPartCount?part:clone(part));
    for(let i=fixedPartCount;i<result.length;i++){
      const m=metaOf(i);
      const depthLayer=m.depthLayer||0;
      if(depthLayer>0) continue;
      const box=boxes[i];
      const w=Math.max(4,box.width),h=Math.max(4,box.height);
      const minDim=Math.min(w,h),maxDim=Math.max(w,h);
      const cls=m.proportionClass||(i===bodyIdx?'body':m.role==='support'?'plinth':m.role==='top'?'canopy':'part');
      let nextDepth=bodyDepth;
      const isUltraThinStrip=h<w*0.12&&(w*h)<bodyArea*0.08;
      if(i===bodyIdx||cls==='body'){
        nextDepth=bodyDepth;
      }else if(isUltraThinStrip&&(cls==='plinth'||cls==='canopy')){
        // 极薄装饰条/窄边禁止按宽底/顶盖拉出整机大深度，防止 3D 预览出现悬空薄片
        nextDepth=clamp(round(Math.min(h*2.2,bodyDepth*0.45)),12,Math.max(16,round(bodyDepth*0.55)));
      }else if(cls==='plinth'){
        // 宽扁底座/托盘：深度与水平宽度和主体深度协调，不按极小高度压扁
        nextDepth=clamp(round(Math.max(w*0.56,bodyDepth*0.82)),Math.max(24,round(bodyDepth*0.65)),Math.min(260,round(Math.max(w*0.80,bodyDepth*1.15))));
      }else if(cls==='canopy'){
        // 宽顶盖/灯罩：与水平宽度和主体深度协调
        nextDepth=clamp(round(Math.max(w*0.56,bodyDepth*0.85)),Math.max(24,round(bodyDepth*0.68)),Math.min(260,round(Math.max(w*0.82,bodyDepth*1.12))));
      }else if(cls==='stem'){
        // 细长支架/连接杆/手柄：截面接近方/圆柱，居中于主轴
        nextDepth=clamp(round(minDim*1.05),10,Math.max(16,round(bodyDepth*0.52)));
      }else if(cls==='protrusion'){
        // 顶部按键/旋钮/侧握把/同轴夹头与风嘴：若与主壳体水平同轴紧邻，按圆形截面收敛深度避免拉成扁板
        const coaxial=i!==bodyIdx&&Math.abs((box.y+h/2)-(bodyBox.y+bodyBox.height/2))<bodyBox.height*.22&&
          (Math.abs((box.x+w)-bodyBox.x)<bodyBox.width*.14||Math.abs(box.x-(bodyBox.x+bodyBox.width))<bodyBox.width*.14);
        nextDepth=coaxial
          ? clamp(round(Math.min(h*1.02,bodyDepth*.92)),10,Math.max(14,round(bodyDepth*.95)))
          : clamp(round(Math.min(maxDim*0.68,bodyDepth*0.72)),12,Math.max(16,round(bodyDepth*0.82)));
      }else{
        nextDepth=clamp(round(Math.max(minDim*0.68,bodyDepth*0.58)),18,Math.min(240,round(bodyDepth*1.05)));
      }
      if(stacked&&slides.some(s=>s.i===i)){
        nextDepth=bodyDepth*(w>bodyBox.width*.9?1.05:.66);
      }
      result[i].depth=round(nextDepth);
      result[i].z=0;
      result[i].depthLayer=0;
    }

    // 2.5 部分重叠部件（如叠压在车身下沿的车轮、突出机身上沿的镜头筒）做温和前移错层，彻底消除共面 Z-fighting
    for(let i=fixedPartCount;i<result.length;i++){
      const m=metaOf(i);
      if((m.depthLayer||0)>0) continue;
      const ovIdx=typeof m.overlapParentIndex==='number'?m.overlapParentIndex:-1;
      if(ovIdx>=0&&ovIdx<result.length&&ovIdx!==i){
        const parent=result[ovIdx];
        const stepOut=clamp(round(Math.min(result[i].depth*0.24,parent.depth*0.18)),4,16);
        // A shallow overlay must protrude beyond the front plane, even on a deep body.
        const relief=Math.min(stepOut,result[i].depth*.68);
        result[i].z=round(parent.z-Math.max(stepOut,(parent.depth-result[i].depth)*.5+relief));
        result[i].parentId=parent.id;
      }
    }

    // 3. 对称配对件强制同步厚度与 Z 深度
    for(let i=0;i<result.length;i++){
      const m=metaOf(i);
      const pair=typeof m.symmetricPair==='number'?m.symmetricPair:-1;
      if(pair>i&&pair>=fixedPartCount&&pair<result.length&&(m.depthLayer||0)===0&&((metaOf(pair).depthLayer)||0)===0){
        if(i<fixedPartCount){
          result[pair].depth=result[i].depth;
          result[pair].z=result[i].z;
          continue;
        }
        const avgD=round((result[i].depth+result[pair].depth)*0.5);
        const avgZ=round((result[i].z+result[pair].z)*0.5);
        result[i].depth=avgD; result[pair].depth=avgD;
        result[i].z=avgZ; result[pair].z=avgZ;
      }
    }

    // 4. 第二遍：按 depthLayer 由浅到深装配内嵌子部件到父部件前表面（-z 为正面）
    const insetOrder=[];
    for(let i=fixedPartCount;i<result.length;i++){
      const dl=metaOf(i).depthLayer||0;
      if(dl>0) insetOrder.push({i,dl});
    }
    insetOrder.sort((a,b)=>a.dl-b.dl);
    for(const {i,dl} of insetOrder){
      const m=metaOf(i);
      const explicitParent=Number.isInteger(m.parentIndex)&&m.parentIndex!==i?result[m.parentIndex]:null;
      const parent=explicitParent||result[bodyIdx];
      if(!parent||parent===result[i]) continue;
      const box=boxes[i];
      const minDim=Math.max(6,Math.min(box.width,box.height));
      // 大面积内嵌面板贴合前壳，避免网罩被拉伸成厚度接近机身一半的独立方块。
      const facePanel=box.width>parent.width*.5&&box.height>parent.height*.3&&box.width>box.height*1.4;
      const scaleCap=facePanel?0.08:dl>=2?0.24:0.36;
      const insetDepth=clamp(round(Math.min(minDim*0.42,parent.depth*scaleCap)),6,Math.max(10,round(parent.depth*0.42)));
      // 向父部件前表面内部咬合 embed（防旋转缝隙），向前（-z）自然凸起
      const embed=Math.min(5,Math.max(2,insetDepth*0.32));
      const parentFront=parent.z-parent.depth/2;
      const insetZ=round(parentFront+embed-insetDepth/2);
      result[i].depth=insetDepth;
      result[i].z=insetZ;
      result[i].depthLayer=dl;
      result[i].parentId=parent.id;
    }

    if(size){
      for(let i=fixedPartCount;i<result.length;i++) validate(result[i],size);
    }
    return result;
  }

  // ── 交互式部件纠偏：画线切分（splitPart）与多选合并（mergeParts）──
  function clipPolygonHalfPlane(pts,a,b,keepPositive){
    const dx=b.x-a.x,dy=b.y-a.y;
    const sign=keepPositive?1:-1;
    const dist=p=>sign*((p.x-a.x)*dy-(p.y-a.y)*dx);
    const out=[];
    for(let i=0;i<pts.length;i++){
      const cur=pts[i],prev=pts[(i-1+pts.length)%pts.length];
      const dCur=dist(cur),dPrev=dist(prev);
      const inCur=dCur>=-1e-6,inPrev=dPrev>=-1e-6;
      if(inCur!==inPrev){
        const t=dPrev/(dPrev-dCur);
        out.push({x:prev.x+(cur.x-prev.x)*t,y:prev.y+(cur.y-prev.y)*t});
      }
      if(inCur) out.push({x:cur.x,y:cur.y});
    }
    const dedup=[];
    for(const p of out){
      if(!dedup.length||Math.hypot(p.x-dedup.at(-1).x,p.y-dedup.at(-1).y)>0.35) dedup.push(p);
    }
    if(dedup.length>2&&Math.hypot(dedup[0].x-dedup.at(-1).x,dedup[0].y-dedup.at(-1).y)<=0.35) dedup.pop();
    return dedup;
  }

  function polyAreaAbs(pts){
    let s=0;
    for(let i=0;i<pts.length;i++){
      const a=pts[i],b=pts[(i+1)%pts.length];
      s+=a.x*b.y-b.x*a.y;
    }
    return Math.abs(s)/2;
  }

  function polyToPart(id,name,worldPts,template,size){
    let pts=worldPts;
    if(pts.length>88){
      const simp=rules.simplifyStroke(pts,1.2);
      if(simp.length>=3) pts=simp;
    }
    const check=rules.inspect({closed:true,nodes:pts.map(point=>({point,in:point,out:point}))});
    if(!check.ok) throw new Error('切分或合并后的轮廓退化或自交，请调整操作。');
    const {x,y,width,height}=check.bounds;
    if(width<3||height<3||polyAreaAbs(pts)<16) throw new Error('生成的部件面积过小，请调整切分线。');
    const values={
      x:x+width/2,y:y+height/2,width,height,angle:0,
      depth:template.depth,z:template.z,locked:false,
      points:pts.map(p=>({x:(p.x-x)/width-.5,y:(p.y-y)/height-.5}))
    };
    if(Number.isFinite(template.depthLayer)) values.depthLayer=template.depthLayer;
    if(typeof template.parentId==='string'&&template.parentId) values.parentId=template.parentId;
    const result=createPart(id,'polygon',name,values,size);
    if(template.color) result.color=template.color;
    if(template.material) result.material=template.material;
    return result;
  }

  function splitPart(part,lineA,lineB,ids,size){
    if(!part) throw new Error('请先选择一个部件。');
    if(part.locked) throw new Error('该部件已锁定，先解锁再切分。');
    const dx=lineB?.x-lineA?.x,dy=lineB?.y-lineA?.y,length=Math.hypot(dx,dy);
    if(!Number.isFinite(length)||length<4){
      throw new Error('切分线过短，请拖出穿过部件的线段。');
    }
    const pts=polygon(part);
    const pos=clipPolygonHalfPlane(pts,lineA,lineB,true);
    const neg=clipPolygonHalfPlane(pts,lineA,lineB,false);
    // 裁剪可使用直线方程，但拖出的线段必须覆盖实际切口两端。
    const cut=pos.filter(p=>Math.abs((p.x-lineA.x)*dy-(p.y-lineA.y)*dx)/length<1e-5)
      .map(p=>((p.x-lineA.x)*dx+(p.y-lineA.y)*dy)/length);
    if(pos.length<3||neg.length<3||polyAreaAbs(pos)<16||polyAreaAbs(neg)<16||
       cut.length<2||Math.min(...cut)<-1e-5||Math.max(...cut)>length+1e-5){
      throw new Error('切分线未穿过部件内部，请从部件一侧拖到另一侧。');
    }
    const baseName=String(part.name||'部件').slice(0,56);
    const idA=Array.isArray(ids)&&ids[0]?ids[0]:part.id+'-1';
    const idB=Array.isArray(ids)&&ids[1]?ids[1]:part.id+'-2';
    return [
      polyToPart(idA,baseName+'-1',pos,part,size),
      polyToPart(idB,baseName+'-2',neg,part,size)
    ];
  }

  function convexHull(points){
    const pts=points.map(p=>({x:p.x,y:p.y})).sort((a,b)=>a.x-b.x||a.y-b.y);
    if(pts.length<=3) return pts;
    const cross=(o,a,b)=>(a.x-o.x)*(b.y-o.y)-(a.y-o.y)*(b.x-o.x);
    const lower=[],upper=[];
    for(const p of pts){
      while(lower.length>=2&&cross(lower.at(-2),lower.at(-1),p)<=0) lower.pop();
      lower.push(p);
    }
    for(let i=pts.length-1;i>=0;i--){
      const p=pts[i];
      while(upper.length>=2&&cross(upper.at(-2),upper.at(-1),p)<=0) upper.pop();
      upper.push(p);
    }
    lower.pop();upper.pop();
    return lower.concat(upper);
  }

  function pointInPoly(px,py,pts){
    let inside=false;
    for(let i=0,j=pts.length-1;i<pts.length;j=i++){
      const xi=pts[i].x,yi=pts[i].y,xj=pts[j].x,yj=pts[j].y;
      if(((yi>py)!==(yj>py))&&(px<(xj-xi)*(py-yi)/((yj-yi)||1e-12)+xi)) inside=!inside;
    }
    return inside;
  }

  // 在联合包围盒内等分采样，避免小尺寸轮廓的面积比较受原图像素分辨率限制。
  function sampleOutlineIou(original,fitted,{minX,minY,maxX,maxY}){
    for(const p of fitted){
      minX=Math.min(minX,p.x); minY=Math.min(minY,p.y);
      maxX=Math.max(maxX,p.x); maxY=Math.max(maxY,p.y);
    }
    const samples=64,stepX=(maxX-minX)/samples,stepY=(maxY-minY)/samples;
    let intersection=0,union=0;
    for(let row=0;row<samples;row++){
      const y=minY+(row+.5)*stepY;
      for(let col=0;col<samples;col++){
        const x=minX+(col+.5)*stepX;
        const inOriginal=pointInPoly(x,y,original),inFitted=pointInPoly(x,y,fitted);
        if(inOriginal&&inFitted) intersection++;
        if(inOriginal||inFitted) union++;
      }
    }
    return union?intersection/union:0;
  }

  function rasterUnionOutline(polys){
    let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
    for(const poly of polys) for(const p of poly){
      if(p.x<minX) minX=p.x; if(p.y<minY) minY=p.y;
      if(p.x>maxX) maxX=p.x; if(p.y>maxY) maxY=p.y;
    }
    const spanW=Math.max(1,maxX-minX),spanH=Math.max(1,maxY-minY);
    const maxDim=144;
    const scale=Math.min(1,maxDim/Math.max(spanW,spanH));
    const pad=2;
    const gw=Math.max(8,Math.ceil(spanW*scale)+pad*2);
    const gh=Math.max(8,Math.ceil(spanH*scale)+pad*2);
    const grid=new Uint8Array(gw*gh);
    for(let gy=1;gy<gh-1;gy++){
      const wy=minY+(gy-pad+0.5)/scale;
      for(let gx=1;gx<gw-1;gx++){
        const wx=minX+(gx-pad+0.5)/scale;
        for(const poly of polys){
          if(pointInPoly(wx,wy,poly)){ grid[gy*gw+gx]=1; break; }
        }
      }
    }
    const dil=new Uint8Array(gw*gh);
    for(let y=1;y<gh-1;y++) for(let x=1;x<gw-1;x++){
      let hit=0;
      for(let dy=-1;dy<=1&&!hit;dy++) for(let dx=-1;dx<=1;dx++) if(grid[(y+dy)*gw+(x+dx)]){ hit=1; break; }
      dil[y*gw+x]=hit;
    }
    const closed=new Uint8Array(gw*gh);
    for(let y=1;y<gh-1;y++) for(let x=1;x<gw-1;x++){
      let all=1;
      for(let dy=-1;dy<=1&&all;dy++) for(let dx=-1;dx<=1;dx++) if(!dil[(y+dy)*gw+(x+dx)]){ all=0; break; }
      closed[y*gw+x]=all;
    }
    const seen=new Uint8Array(gw*gh);
    let compCount=0,startIdx=-1;
    for(let i=0;i<closed.length;i++){
      if(!closed[i]||seen[i]) continue;
      compCount++;
      if(compCount>1) return null;
      startIdx=i;
      const stack=[i];seen[i]=1;
      while(stack.length){
        const cur=stack.pop(),cx=cur%gw,cy=(cur-cx)/gw;
        for(const [dx,dy] of [[1,0],[-1,0],[0,1],[0,-1]]){
          const nx=cx+dx,ny=cy+dy,ni=ny*gw+nx;
          if(nx>=0&&nx<gw&&ny>=0&&ny<gh&&closed[ni]&&!seen[ni]){ seen[ni]=1; stack.push(ni); }
        }
      }
    }
    if(startIdx<0) return null;
    const dirs=[[1,0],[1,1],[0,1],[-1,1],[-1,0],[-1,-1],[0,-1],[1,-1]];
    const sx=startIdx%gw,sy=(startIdx-sx)/gw;
    let cx=sx,cy=sy,backDir=4;
    const raw=[];
    for(let step=0;step<gw*gh*2;step++){
      raw.push({x:minX+(cx-pad+0.5)/scale,y:minY+(cy-pad+0.5)/scale});
      let found=false;
      for(let k=1;k<=8;k++){
        const d=(backDir+k)%8;
        const nx=cx+dirs[d][0],ny=cy+dirs[d][1];
        if(nx>=0&&nx<gw&&ny>=0&&ny<gh&&closed[ny*gw+nx]){
          cx=nx;cy=ny;backDir=(d+4)%8;found=true;break;
        }
      }
      if(!found||(cx===sx&&cy===sy&&raw.length>2)) break;
    }
    if(raw.length<3) return null;
    const tol=Math.max(1.5,1.2/scale);
    const simp=rules.simplifyStroke(raw,tol*tol);
    if(simp.length<3||simp.length>88) return null;
    const check=rules.inspect({closed:true,nodes:simp.map(point=>({point,in:point,out:point}))});
    return check.ok?simp:null;
  }

  function isDecorativeLip(rail,lip){
    if(rail.locked||lip.locked||rail.depthLayer>0||lip.depthLayer>0||lip.manualName||lip.color||lip.material) return false;
    if(lip.parentId&&lip.parentId!==rail.id) return false;
    if(rail.width<rail.height*5||lip.width<lip.height*7||lip.y<=rail.y||
      lip.width<rail.width*.6||lip.width>rail.width*.9||lip.height>rail.height*.72||
      Math.abs(rail.x-lip.x)>(rail.width-lip.width)/2) return false;
    const longEdges=part=>{
      const points=polygon(part);
      return points.map((point,index)=>[point,points[(index+1)%points.length]])
        .filter(([start,end])=>Math.abs(end.x-start.x)>lip.width*.75)
        .map(([start,end])=>start.x<end.x?[start,end]:[end,start]);
    };
    const edgeY=([start,end],position)=>start.y+(end.y-start.y)*(position-start.x)/(end.x-start.x);
    const lower=longEdges(lip);
    return longEdges(rail).some(top=>lower.some(bottom=>{
      const left=Math.max(top[0].x,bottom[0].x),right=Math.min(top[1].x,bottom[1].x);
      if(right-left<lip.width*.75) return false;
      return [left,right].every(position=>Math.abs(edgeY(top,position)-edgeY(bottom,position))<=Math.max(2,rail.height*.06));
    }));
  }

  function mergeParts(items,targetIds,newId,size){
    const idSet=new Set(Array.isArray(targetIds)?targetIds:[]);
    const targets=(items||[]).filter(p=>idSet.has(p.id));
    if(targets.length<2) throw new Error('请至少选中 2 个部件再合并。');
    if(targets.some(p=>p.locked)) throw new Error('选中的部件包含已锁定项，请先解锁再合并。');
    const polys=targets.map(p=>polygon(p));
    let mergedPts=rasterUnionOutline(polys);
    if(!mergedPts) mergedPts=convexHull(polys.flat());
    const avgZ=round(targets.reduce((sum,p)=>sum+(p.z||0),0)/targets.length);
    const maxDepth=round(Math.max(...targets.map(p=>p.depth||defaultDepth(p))));
    const template={depth:maxDepth,z:avgZ};
    const merged=polyToPart(newId||targets[0].id,targets[0].name,mergedPts,template,size);
    const firstIdx=items.findIndex(p=>idSet.has(p.id));
    const remaining=items.filter(p=>!idSet.has(p.id));
    remaining.splice(firstIdx>=0?firstIdx:remaining.length,0,merged);
    return {parts:remaining,merged,removedIds:targets.map(p=>p.id)};
  }

  return {labels,shapeNames,caption,polygon,createPart,tracePart,updatePart,removePart,splitPart,mergeParts,isDecorativeLip,variants,diff,editRegion,snapshot,moveNode,editNode,nearestSegment,outline,world,
    needsNormalize,normalizeParts,outlineBounds,sideRect,topRect,depthSpan,blockFaces,blockDepth,sortProjectedFaces,defaultDepth,harmonizeStructure,
    regularize,describeOutline,measureOutline,suggestShape,standardPoints};
});

