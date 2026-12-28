// 位图矢量化（整体规划 P2）：线稿位图 → 二值网格 → 连通域 → 外轮廓追踪 → 简化多边形。
// 纯逻辑、可在 Node 单测；浏览器侧只负责把底图画到离屏画布取 ImageData。
// 产出直接喂给 shape-model.tracePart（描线部件），节点结构沿用 sketch-rules。
(function(root,factory){
  if(typeof module==='object'&&module.exports) module.exports=factory(require('./sketch-rules.js'));
  else root.WuyingVectorize=factory(root.WuyingSketchRules);
})(globalThis,function(rules){
  'use strict';
  // 顺时针八邻域（屏幕坐标 y 向下）
  const DIRS=[[1,0],[1,1],[0,1],[-1,1],[-1,0],[-1,-1],[0,-1],[1,-1]];

  // RGBA → 0/1 网格：越暗越算线条；全透明当背景忽略
  function binarize(rgba,width,height,threshold=0.62){
    const grid=new Uint8Array(width*height);
    for(let i=0,p=0;i<grid.length;i++,p+=4){
      if(rgba[p+3]<90) continue;
      const lum=(0.299*rgba[p]+0.587*rgba[p+1]+0.114*rgba[p+2])/255;
      if(lum<threshold) grid[i]=1;
    }
    return grid;
  }

  // 4 连通域标记：返回每个连通域的像素下标集合与外接框（小噪点先滤掉）
  function components(grid,width,height,minPixels=24){
    const seen=new Uint8Array(grid.length), list=[];
    for(let start=0;start<grid.length;start++){
      if(!grid[start]||seen[start]) continue;
      const pixels=[],stack=[start];
      seen[start]=1;
      let minX=width,maxX=-1,minY=height,maxY=-1;
      while(stack.length){
        const index=stack.pop();
        pixels.push(index);
        const x=index%width,y=(index-x)/width;
        if(x<minX)minX=x; if(x>maxX)maxX=x; if(y<minY)minY=y; if(y>maxY)maxY=y;
        if(x>0){const n=index-1;if(grid[n]&&!seen[n]){seen[n]=1;stack.push(n);}}
        if(x<width-1){const n=index+1;if(grid[n]&&!seen[n]){seen[n]=1;stack.push(n);}}
        if(y>0){const n=index-width;if(grid[n]&&!seen[n]){seen[n]=1;stack.push(n);}}
        if(y<height-1){const n=index+width;if(grid[n]&&!seen[n]){seen[n]=1;stack.push(n);}}
      }
      if(pixels.length>=minPixels) list.push({pixels,minX,maxX,minY,maxY});
    }
    return list;
  }

  // 单个连通域的外轮廓（Moore 邻域追踪，从最上一行最左的像素出发）
  function traceBoundary(member,width,height,start){
    const inside=index=>member.has(index);
    let cx=start%width,cy=(start-cx)/width;
    const points=[{x:cx,y:cy}];
    let backDir=4; // 起点从「西侧背景」进入
    const limit=member.size*8+64;
    for(let step=0;step<limit;step++){
      let moved=false;
      for(let k=1;k<=8;k++){
        const dir=(backDir+k)%8,[dx,dy]=DIRS[dir];
        const nx=cx+dx,ny=cy+dy;
        if(nx<0||ny<0||nx>=width||ny>=height) continue;
        const index=ny*width+nx;
        if(!inside(index)) continue;
        points.push({x:nx,y:ny});
        cx=nx;cy=ny;
        backDir=(dir+4)%8; // 下一步从刚离开的背景像素一侧开始扫
        moved=true;
        break;
      }
      if(!moved) break;
      if(cx===start%width&&cy===(start-(start%width))/width&&points.length>3) break;
    }
    return points;
  }

  // 多边形面积（鞋带公式，取绝对值）
  function area(points){
    let sum=0;
    for(let i=0;i<points.length;i++){
      const a=points[i],b=points[(i+1)%points.length];
      sum+=a.x*b.y-b.x*a.y;
    }
    return Math.abs(sum)/2;
  }

  function bounds(points){
    const xs=points.map(p=>p.x),ys=points.map(p=>p.y);
    const minX=Math.min(...xs),minY=Math.min(...ys);
    return {x:minX,y:minY,width:Math.max(...xs)-minX,height:Math.max(...ys)-minY};
  }

  function centroidOf(points){
    let area2=0,cx=0,cy=0;
    for(let i=0;i<points.length;i++){
      const a=points[i],b=points[(i+1)%points.length];
      const cross=a.x*b.y-b.x*a.y;
      area2+=cross;
      cx+=(a.x+b.x)*cross;
      cy+=(a.y+b.y)*cross;
    }
    if(Math.abs(area2)<1e-6){
      const box=bounds(points);
      return {x:box.x+box.width/2,y:box.y+box.height/2};
    }
    return {x:cx/(3*area2),y:cy/(3*area2)};
  }

  // 对称闭合折线 RDP 简化：以轮廓上最远的一对对跖点切分两段分别简化，
  // 消除开放折线从最上最左起点截断带来的假拐点与位置偏移。
  function simplifyClosedRing(raw,tolSq){
    const same=(a,b)=>Math.abs(a.x-b.x)<1e-6&&Math.abs(a.y-b.y)<1e-6;
    const ring=raw.slice();
    if(ring.length>1&&same(ring[0],ring.at(-1))) ring.pop();
    if(ring.length<=4) return ring;
    let far1=0,bestD=-1;
    for(let i=1;i<ring.length;i++){
      const d=(ring[i].x-ring[0].x)**2+(ring[i].y-ring[0].y)**2;
      if(d>bestD){ bestD=d; far1=i; }
    }
    let far2=0; bestD=-1;
    for(let i=0;i<ring.length;i++){
      const d=(ring[i].x-ring[far1].x)**2+(ring[i].y-ring[far1].y)**2;
      if(d>bestD){ bestD=d; far2=i; }
    }
    const iA=Math.min(far1,far2),iB=Math.max(far1,far2);
    if(iB-iA<2||ring.length-(iB-iA)<2){
      return rules.simplifyStroke(raw,tolSq)
        .filter((point,index,list)=>index===0||!same(point,list[index-1]));
    }
    const seg1=ring.slice(iA,iB+1);
    const seg2=ring.slice(iB).concat(ring.slice(0,iA+1));
    const s1=rules.simplifyStroke(seg1,tolSq);
    const s2=rules.simplifyStroke(seg2,tolSq);
    const merged=s1.concat(s2.slice(1,-1))
      .filter((point,index,list)=>index===0||!same(point,list[index-1]));
    if(merged.length>1&&same(merged[0],merged.at(-1))) merged.pop();
    return merged;
  }

  // 线段规范相交检测（用于 2-opt 解除多边形自交）
  function segmentsIntersect(a,b,c,d){
    const ccw=(p,q,r)=>(q.x-p.x)*(r.y-p.y)-(q.y-p.y)*(r.x-p.x);
    const d1=ccw(a,b,c),d2=ccw(a,b,d),d3=ccw(c,d,a),d4=ccw(c,d,b);
    if(((d1>1e-7&&d2<-1e-7)||(d1<-1e-7&&d2>1e-7))&&((d3>1e-7&&d4<-1e-7)||(d3<-1e-7&&d4>1e-7))) return true;
    return false;
  }

  // 2-opt 解除简化闭合多边形偶发自交，并剔除零长/尖刺重复点，确保 100% 通过 sketch-rules.inspect
  function untangleRing(points){
    const pts=points.map(p=>({x:p.x,y:p.y}));
    const n=pts.length;
    if(n<4) return pts;
    for(let pass=0;pass<24;pass++){
      let swapped=false;
      for(let i=0;i<n;i++){
        const i2=(i+1)%n;
        for(let j=i+2;j<n;j++){
          if(i===0&&j===n-1) continue;
          const j2=(j+1)%n;
          if(segmentsIntersect(pts[i],pts[i2],pts[j],pts[j2])){
            let l=i2,r=j;
            while(l<r){ const tmp=pts[l]; pts[l]=pts[r]; pts[r]=tmp; l++; r--; }
            swapped=true;
            break;
          }
        }
        if(swapped) break;
      }
      if(!swapped) break;
    }
    const cleaned=[];
    for(const p of pts){
      const prev=cleaned[cleaned.length-1];
      if(!prev||Math.hypot(p.x-prev.x,p.y-prev.y)>0.5) cleaned.push(p);
    }
    if(cleaned.length>1&&Math.hypot(cleaned[0].x-cleaned.at(-1).x,cleaned[0].y-cleaned.at(-1).y)<=0.5) cleaned.pop();
    return cleaned;
  }

  function isValidRing(points){
    if(!points||points.length<3||points.length>90) return false;
    if(!rules||typeof rules.inspect!=='function') return true;
    return rules.inspect({closed:true,nodes:points.map(p=>({point:p,in:p,out:p}))}).ok;
  }

  function contour(comp,width,height,tolerance,minArea,minDim=6){
      const member=new Set(comp.pixels);
      // 起点：外接框内最上一行、最左的像素
      let start=-1;
      for(let y=comp.minY;y<=comp.maxY&&start<0;y++){
        for(let x=comp.minX;x<=comp.maxX;x++){
          if(member.has(y*width+x)){ start=y*width+x; break; }
        }
      }
      if(start<0) return null;
      const raw=traceBoundary(member,width,height,start);
      if(raw.length<6) return null;
      // 圆形轮廓密集取点会放大像素阶梯，保留原来的简化容差。
      const w=comp.maxX-comp.minX+1,h=comp.maxY-comp.minY+1;
      const round=Math.min(w,h)>.9*Math.max(w,h) && Math.abs(comp.pixels.length/(w*h)-Math.PI/4)<.05;
      let tol=round?tolerance:tolerance*.8,points=[];
      for(let attempt=0;attempt<6;attempt++){
        points=simplifyClosedRing(raw,tol*tol);
        if(points.length>=3&&points.length<=72) break;
        tol=points.length<3?tol*0.55:tol*1.45;
      }
      // Fit small round contours before simplification discards curvature.
      // Require the full pixel boundary to agree within raster uncertainty.
      if(Math.min(w,h)>=12&&Math.max(w,h)<=64&&points.length<11&&
        Math.min(w,h)>.9*Math.max(w,h)&&Math.abs(comp.pixels.length/(w*h)-Math.PI/4)<.085){
        const rx=(w-1)/2,ry=(h-1)/2,cx=comp.minX+rx,cy=comp.minY+ry;
        const errors=raw.map(p=>Math.abs(Math.hypot((p.x-cx)/rx,(p.y-cy)/ry)-1)*Math.min(rx,ry));
        if(errors.every(e=>e<1.25)&&errors.reduce((s,e)=>s+e*e,0)<.42*raw.length){
          points=Array.from({length:20},(_,i)=>{
            const a=i*Math.PI/10;
            return {x:cx+rx*Math.cos(a),y:cy+ry*Math.sin(a)};
          });
        }
      }
      if(points.length<3||points.length>90) return null;
      if(!isValidRing(points)){
        let fixed=untangleRing(points);
        if(!isValidRing(fixed)){
          for(const mult of [1.35,1.8,2.4]){
            const cand=untangleRing(simplifyClosedRing(raw,(tol*mult)*(tol*mult)));
            if(isValidRing(cand)){ fixed=cand; break; }
          }
        }
        if(!isValidRing(fixed)) return null;
        points=fixed;
      }
      const measured=area(points);
      if(measured<minArea) return null;
      const box=bounds(points);
      if(box.width<minDim||box.height<minDim) return null;
      return {points,area:measured,bounds:box,centroid:centroidOf(points),pixels:comp.pixels.length};
  }

  // 分离式矩形形态学膨胀（O(W*H)）：把线条向四周扩展 radius 像素，用来桥接手绘未闭合的小缺口
  function dilateMask(src,width,height,radius){
    if(radius<=0) return src.slice();
    const tmp=new Uint8Array(width*height),out=new Uint8Array(width*height);
    for(let y=0;y<height;y++){
      const row=y*width;
      let count=0;
      for(let x=0;x<Math.min(width,radius+1);x++) count+=src[row+x];
      for(let x=0;x<width;x++){
        if(count>0) tmp[row+x]=1;
        const drop=x-radius,add=x+radius+1;
        if(drop>=0) count-=src[row+drop];
        if(add<width) count+=src[row+add];
      }
    }
    for(let x=0;x<width;x++){
      let count=0;
      for(let y=0;y<Math.min(height,radius+1);y++) count+=tmp[y*width+x];
      for(let y=0;y<height;y++){
        if(count>0) out[y*width+x]=1;
        const drop=y-radius,add=y+radius+1;
        if(drop>=0) count-=tmp[drop*width+x];
        if(add<height) count+=tmp[add*width+x];
      }
    }
    return out;
  }

  // 分离式矩形形态学腐蚀（O(W*H)）：与 dilateMask 配套构成闭运算，桥接细小断口且不加粗轮廓线
  function erodeMask(src,width,height,radius){
    if(radius<=0) return src.slice();
    const tmp=new Uint8Array(width*height),out=new Uint8Array(width*height);
    for(let y=0;y<height;y++){
      const row=y*width;
      let zeros=0;
      for(let x=0;x<Math.min(width,radius+1);x++) if(!src[row+x]) zeros++;
      for(let x=0;x<width;x++){
        if(zeros===0&&x>=radius&&x<width-radius) tmp[row+x]=1;
        const drop=x-radius,add=x+radius+1;
        if(drop>=0&&!src[row+drop]) zeros--;
        if(add<width&&!src[row+add]) zeros++;
      }
    }
    for(let x=0;x<width;x++){
      let zeros=0;
      for(let y=0;y<Math.min(height,radius+1);y++) if(!tmp[y*width+x]) zeros++;
      for(let y=0;y<height;y++){
        if(zeros===0&&y>=radius&&y<height-radius) out[y*width+x]=1;
        const drop=y-radius,add=y+radius+1;
        if(drop>=0&&!tmp[drop*width+x]) zeros--;
        if(add<height&&!tmp[add*width+x]) zeros++;
      }
    }
    return out;
  }

  function closeMask(src,width,height,radius){
    return erodeMask(dilateMask(src,width,height,radius),width,height,radius);
  }

  function openMask(src,width,height,radius){
    return dilateMask(erodeMask(src,width,height,radius),width,height,radius);
  }

  // 排线抑制：手绘明暗排线是一组等距平行短线，会把单个部件切成许多细条。
  // 沿每个线像素的法向两侧走一段距离，若连续碰到 2 条以上同向平行线，就认定为排线并从分件墙中移除。
  // 产品外轮廓（贴外部背景的笔迹）始终保留；连成大环的同心圈（镜头环）保留。
  function suppressHatching(lineMask,dark,sw,sh){
    const n=sw*sh;
    const ext=new Uint8Array(n),q=[];
    const push=i=>{ if(!ext[i]&&!lineMask[i]){ ext[i]=1; q.push(i); } };
    for(let x=0;x<sw;x++){ push(x); push((sh-1)*sw+x); }
    for(let y=0;y<sh;y++){ push(y*sw); push(y*sw+sw-1); }
    while(q.length){
      const i=q.pop(),x=i%sw,y=(i-x)/sw;
      if(x>0)push(i-1); if(x<sw-1)push(i+1); if(y>0)push(i-sw); if(y<sh-1)push(i+sw);
    }
    const protect=dilateMask(ext,sw,sh,3);
    const jxx=new Float32Array(n),jyy=new Float32Array(n),jxy=new Float32Array(n);
    for(let y=1;y<sh-1;y++) for(let x=1;x<sw-1;x++){
      const i=y*sw+x;
      const gx=(dark[i-sw+1]+2*dark[i+1]+dark[i+sw+1])-(dark[i-sw-1]+2*dark[i-1]+dark[i+sw-1]);
      const gy=(dark[i+sw-1]+2*dark[i+sw]+dark[i+sw+1])-(dark[i-sw-1]+2*dark[i-sw]+dark[i-sw+1]);
      jxx[i]=gx*gx; jyy[i]=gy*gy; jxy[i]=gx*gy;
    }
    const boxBlur=(src,r)=>{
      const tmp=new Float32Array(n),out=new Float32Array(n);
      for(let y=0;y<sh;y++){
        const row=y*sw; let s=0;
        for(let x=0;x<Math.min(sw,r+1);x++) s+=src[row+x];
        for(let x=0;x<sw;x++){ tmp[row+x]=s; if(x-r>=0) s-=src[row+x-r]; if(x+r+1<sw) s+=src[row+x+r+1]; }
      }
      for(let x=0;x<sw;x++){
        let s=0;
        for(let y=0;y<Math.min(sh,r+1);y++) s+=tmp[y*sw+x];
        for(let y=0;y<sh;y++){ out[y*sw+x]=s; if(y-r>=0) s-=tmp[(y-r)*sw+x]; if(y+r+1<sh) s+=tmp[(y+r+1)*sw+x]; }
      }
      return out;
    };
    const sxx=boxBlur(jxx,2),syy=boxBlur(jyy,2),sxy=boxBlur(jxy,2);
    const ang=new Float32Array(n),coh=new Float32Array(n);
    for(let i=0;i<n;i++){
      if(!lineMask[i]) continue;
      const a=sxx[i],b=syy[i],c=sxy[i],tr=a+b;
      if(tr<1e-6) continue;
      ang[i]=0.5*Math.atan2(2*c,a-b);
      coh[i]=Math.sqrt((a-b)*(a-b)+4*c*c)/tr;
    }
    const reach=Math.max(12,Math.round(Math.min(sw,sh)*0.055));
    const cand=new Uint8Array(n);
    const gapSamples=[];
    const walk=(i,requireCand)=>{
      const x0=i%sw,y0=(i-x0)/sw;
      let count=0,candHit=false;
      const gaps=[];
      for(const dir of [1,-1]){
        const nx=Math.cos(ang[i])*dir,ny=Math.sin(ang[i])*dir;
        let state=0,gap=0;
        for(let t=1;t<=reach;t++){
          const x=Math.round(x0+nx*t),y=Math.round(y0+ny*t);
          if(x<0||y<0||x>=sw||y>=sh) break;
          const j=y*sw+x,ink=lineMask[j];
          if(state===0){ if(!ink){ state=1; gap=1; } continue; }
          if(!ink){ gap++; continue; }
          if(coh[j]<0.40||Math.cos(2*(ang[j]-ang[i]))<0.80){
            // 交叉排线允许法向射线穿过另一组不同方向的排线，不立即中断
            gap++;
            continue;
          }
          if(gap<1){ state=0; continue; }
          count++; gaps.push(gap); if(cand[j]) candHit=true;
          state=0;
        }
      }
      if(requireCand) return count>=1&&candHit;
      if(count<2) return false;
      const gMin=Math.min(...gaps),gMax=Math.max(...gaps);
      // 结构平行杆件通常只有 2 条间距较大的轮廓边，排线则需 >= 3 条平行邻线或紧密等距（<= 10px）
      if(count===2&&gMax>10) return false;
      if(gMax>gMin*2.1+2.5) return false;
      gapSamples.push(...gaps);
      return true;
    };
    const pool=[];
    for(let i=0;i<n;i++) if(lineMask[i]&&!protect[i]&&coh[i]>=0.42) pool.push(i);
    for(const i of pool) if(coh[i]>=0.48&&walk(i,false)) cand[i]=1;
    let marked=0;
    for(const i of pool) if(cand[i]) marked++;
    if(marked<12) return 0;
    // 多轮邻接传播（无新增即提前结束）：补齐排线组角落较短的线与交叉排线交点附近的低相干段
    for(let pass=0;pass<5;pass++){
      let added=0;
      for(const i of pool) if(!cand[i]&&walk(i,true)){ cand[i]=2; added++; }
      if(!added) break;
    }
    // 清理交叉排线交点处的残点（四周被已判定的排线包围且不在外轮廓保护区）
    for(let pass=0;pass<2;pass++){
      for(let y=1;y<sh-1;y++) for(let x=1;x<sw-1;x++){
        const i=y*sw+x;
        if(!lineMask[i]||protect[i]||cand[i]) continue;
        let cNb=0;
        for(let dy=-1;dy<=1;dy++) for(let dx=-1;dx<=1;dx++) if((dx||dy)&&cand[i+dy*sw+dx]) cNb++;
        if(cNb>=2) cand[i]=2;
      }
    }
    gapSamples.sort((a,b)=>a-b);
    const medGap=gapSamples[Math.floor(gapSamples.length/2)]||4;
    const minHole=Math.max(40,medGap*medGap*6);
    // 同心圈 / 闭合环保护：候选连通域若围出大于排线网格的空洞，则保留
    const seen=new Uint8Array(n);
    let removed=0;
    for(let s=0;s<n;s++){
      if(!cand[s]||seen[s]) continue;
      const pixels=[],st=[s]; seen[s]=1;
      let minX=sw,maxX=-1,minY=sh,maxY=-1;
      while(st.length){
        const i=st.pop(); pixels.push(i);
        const x=i%sw,y=(i-x)/sw;
        if(x<minX)minX=x; if(x>maxX)maxX=x; if(y<minY)minY=y; if(y>maxY)maxY=y;
        for(let dy=-1;dy<=1;dy++) for(let dx=-1;dx<=1;dx++){
          const nx=x+dx,ny=y+dy;
          if(nx<0||ny<0||nx>=sw||ny>=sh) continue;
          const j=ny*sw+nx;
          if(cand[j]&&!seen[j]){ seen[j]=1; st.push(j); }
        }
      }
      let keep=false;
      const bw=maxX-minX+3,bh=maxY-minY+3;
      if(bw*bh>=minHole&&pixels.length>=8){
        const local=new Uint8Array(bw*bh);
        for(const i of pixels){ const x=i%sw,y=(i-x)/sw; local[(y-minY+1)*bw+(x-minX+1)]=1; }
        const out=new Uint8Array(bw*bh),lq=[0]; out[0]=1;
        while(lq.length){
          const i=lq.pop(),x=i%bw,y=(i-x)/bw;
          if(x>0&&!out[i-1]&&!local[i-1]){ out[i-1]=1; lq.push(i-1); }
          if(x<bw-1&&!out[i+1]&&!local[i+1]){ out[i+1]=1; lq.push(i+1); }
          if(y>0&&!out[i-bw]&&!local[i-bw]){ out[i-bw]=1; lq.push(i-bw); }
          if(y<bh-1&&!out[i+bw]&&!local[i+bw]){ out[i+bw]=1; lq.push(i+bw); }
        }
        const holeSeen=new Uint8Array(bw*bh);
        const minHoleSpan=Math.max(10,medGap*2.5);
        let bigHoles=0,totalHoles=0;
        for(let h=0;h<bw*bh;h++){
          if(out[h]||local[h]||holeSeen[h]) continue;
          let size=0,hx0=bw,hx1=-1,hy0=bh,hy1=-1;
          const hq=[h]; holeSeen[h]=1;
          while(hq.length){
            const i=hq.pop(); size++;
            const x=i%bw,y=(i-x)/bw;
            if(x<hx0)hx0=x; if(x>hx1)hx1=x; if(y<hy0)hy0=y; if(y>hy1)hy1=y;
            for(const j of [x>0?i-1:-1,x<bw-1?i+1:-1,y>0?i-bw:-1,y<bh-1?i+bw:-1]){
              if(j>=0&&!out[j]&&!local[j]&&!holeSeen[j]){ holeSeen[j]=1; hq.push(j); }
            }
          }
          if(size>=12) totalHoles++;
          const hW=hx1-hx0+1,hH=hy1-hy0+1;
          // 真实同心圆/内嵌孔具有较高实心度；斜向密排线粘连形成的细长斜缝实心度极低，不触发保护
          if(size>=minHole&&Math.min(hW,hH)>=minHoleSpan&&size/(hW*hH)>=0.40) bigHoles++;
        }
        // 同心镜头环只有 1~2 个宽阔圆孔；排线粘连狭缝（窄条）或交叉排线网格（多格）不触发保护
        if(bigHoles>=1&&totalHoles<=2) keep=true;
      }
      if(keep) continue;
      for(const i of pixels){ lineMask[i]=0; dark[i]=0; removed++; }
    }
    // 清理被排线移除后残留在内部的小断段（避免后续断口桥接重新把残段连成斜墙）
    if(removed>0){
      const innerOnly=new Uint8Array(n);
      for(let i=0;i<n;i++) if(lineMask[i]&&!protect[i]) innerOnly[i]=1;
      for(const comp of components(innerOnly,sw,sh,1)){
        if(comp.pixels.length<18){
          for(const i of comp.pixels){ lineMask[i]=0; dark[i]=0; removed++; }
        }
      }
    }
    return removed;
  }

  // 线稿部件有效性：部件必须围出纸面、是实心粗块，或是连接两个部件的连杆笔画。
  // 单条直线、U/L/C 形开放线、地平线等杂线只是“线的外壳”，不当成部件。
  function hullArea(points){return area(convexOutline(points))}
  function convexOutline(points){
    const pts=points.map(p=>[p.x,p.y]).sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
    if(pts.length<3) return [];
    const cross=(o,a,b)=>(a[0]-o[0])*(b[1]-o[1])-(a[1]-o[1])*(b[0]-o[0]);
    const lower=[],upper=[];
    for(const p of pts){ while(lower.length>=2&&cross(lower.at(-2),lower.at(-1),p)<=0) lower.pop(); lower.push(p); }
    for(let i=pts.length-1;i>=0;i--){ const p=pts[i]; while(upper.length>=2&&cross(upper.at(-2),upper.at(-1),p)<=0) upper.pop(); upper.push(p); }
    const hull=lower.slice(0,-1).concat(upper.slice(0,-1));
    return hull.map(([x,y])=>({x,y}));
  }
  function partInkProfile(part,ink,width,height){
    const pts=part.points,b=part.bounds||bounds(pts);
    const step=Math.max(1,Math.round(Math.sqrt(Math.max(1,b.width*b.height)/6000)));
    let inside=0,inkCount=0,sx=0,sy=0,sxx=0,syy=0,sxy=0;
    const samples=[];
    const y0=Math.max(0,Math.floor(b.y)),y1=Math.min(height-1,Math.ceil(b.y+b.height));
    for(let y=y0;y<=y1;y+=step){
      const xs=[],cy=y+0.5;
      for(let i=0,j=pts.length-1;i<pts.length;j=i++){
        const a=pts[j],c=pts[i];
        if((a.y<=cy&&c.y>cy)||(c.y<=cy&&a.y>cy)) xs.push(a.x+(cy-a.y)/(c.y-a.y)*(c.x-a.x));
      }
      xs.sort((p,r)=>p-r);
      for(let k=0;k+1<xs.length;k+=2){
        for(let x=Math.max(0,Math.ceil(xs[k]));x<=Math.min(width-1,Math.floor(xs[k+1]));x+=step){
          inside++;
          if(ink[y*width+x]) inkCount++;
          sx+=x; sy+=y; sxx+=x*x; syy+=y*y; sxy+=x*y;
          samples.push(x,y);
        }
      }
    }
    if(!inside) return {inkFrac:1,length:0,thickness:0,samples,axis:[1,0],mean:[0,0]};
    const mx=sx/inside,my=sy/inside;
    const cxx=sxx/inside-mx*mx,cyy=syy/inside-my*my,cxy=sxy/inside-mx*my;
    const tr=cxx+cyy,det=cxx*cyy-cxy*cxy,disc=Math.sqrt(Math.max(0,tr*tr/4-det));
    const l1=tr/2+disc,l2=Math.max(0,tr/2-disc);
    const theta=0.5*Math.atan2(2*cxy,cxx-cyy);
    return {inkFrac:inkCount/inside,length:Math.sqrt(12*l1),thickness:Math.sqrt(12*l2),samples,axis:[Math.cos(theta),Math.sin(theta)],mean:[mx,my]};
  }
  function distToPolygon(pt,points){
    if(pointInPolygon(pt,points)) return 0;
    let best=Infinity;
    for(let i=0,j=points.length-1;i<points.length;j=i++){
      const a=points[j],b=points[i],vx=b.x-a.x,vy=b.y-a.y,l2=vx*vx+vy*vy;
      const t=l2?Math.max(0,Math.min(1,((pt.x-a.x)*vx+(pt.y-a.y)*vy)/l2)):0;
      best=Math.min(best,Math.hypot(pt.x-a.x-vx*t,pt.y-a.y-vy*t));
    }
    return best;
  }
  function validateLineartParts(parts,rgba,width,height){
    if(!parts.length) return {kept:parts,rejected:0};
    const ink=binarize(rgba,width,height,0.78);
    const minDim=Math.min(width,height);
    const barThick=Math.max(16,minDim*0.026);
    const solid=[],strokes=[];
    for(const part of parts){
      const prof=partInkProfile(part,ink,width,height);
      if(prof.inkFrac<0.6){ solid.push(part); continue; }
      const hullSol=part.area/Math.max(1,hullArea(part.points));
      const aspect=prof.length/Math.max(1,prof.thickness);
      const isBlock=hullSol>=0.7&&(prof.thickness>=barThick||(aspect<=3&&prof.thickness>=5));
      if(isBlock) solid.push(part);
      else strokes.push({part,prof});
    }
    // 连杆：笔画两端分别靠近两个不同的有效部件（如灯罩与底座之间的单线灯臂）
    const reach=Math.max(10,minDim*0.05);
    const kept=solid.slice();
    for(const {part,prof} of strokes){
      if(solid.length<2) continue;
      const [ax,ay]=prof.axis,[mx,my]=prof.mean;
      let lo=Infinity,hi=-Infinity,pLo=null,pHi=null;
      for(let k=0;k<prof.samples.length;k+=2){
        const t=(prof.samples[k]-mx)*ax+(prof.samples[k+1]-my)*ay;
        if(t<lo){ lo=t; pLo={x:prof.samples[k],y:prof.samples[k+1]}; }
        if(t>hi){ hi=t; pHi={x:prof.samples[k],y:prof.samples[k+1]}; }
      }
      if(!pLo||!pHi) continue;
      const near=pt=>solid.map((s,i)=>distToPolygon(pt,s.points)<=reach?i:-1).filter(i=>i>=0);
      const a=near(pLo),b=near(pHi);
      if(a.some(i=>b.some(j=>j!==i))) kept.push(part);
    }
    return {kept,rejected:parts.length-kept.length};
  }

  // 对相接的手绘轮廓：
  // 1) 先用 1px 墙提取严格闭合区；若单个闭合区在 2~3px 轻度桥接下能拆出 2+ 独立子区域（内部隔墙存在 2~5px 细小断口），
  //    在原闭合区内做多源回扩把它们拆回无缝独立部件；
  // 2) 再做自适应桥接补全未收口大缺口（如手绘未闭合的阶梯矩形/车身），沿原始笔迹测地回扩。
  function enclosedParts(comp,imageWidth,tolerance,minArea){
    const compW=comp.maxX-comp.minX+1,compH=comp.maxY-comp.minY+1;
    const bridge=Math.min(20,Math.max(6,Math.round(Math.min(compW,compH)*.055)));
    const pad=bridge+3;
    const width=compW+pad*2,height=compH+pad*2;
    const stroke=new Uint8Array(width*height);
    for(const index of comp.pixels){
      const x=index%imageWidth-comp.minX+pad,y=Math.floor(index/imageWidth)-comp.minY+pad;
      stroke[y*width+x]=1;
    }
    const wall1=dilateMask(stroke,width,height,1);
    const open=new Uint8Array(width*height);
    for(let i=0;i<open.length;i++) open[i]=wall1[i]?0:1;

    // 预备轻度墙（r=2,3），用于检测隔墙 2~5px 细小断口导致的误合并
    const wall2=Math.min(compW,compH)>=28?dilateMask(stroke,width,height,2):null;
    const wall3=Math.min(compW,compH)>=44?dilateMask(stroke,width,height,3):null;

    const result=[];
    const covered=new Uint8Array(width*height);
    const pushRegion=region=>{
      const outline=contour(region,width,height,tolerance,minArea);
      if(!outline) return false;
      for(const p of outline.points){p.x+=comp.minX-pad;p.y+=comp.minY-pad;}
      outline.bounds=bounds(outline.points);
      result.push(outline);
      return true;
    };

    for(const region of components(open,width,height,Math.max(1,Math.floor(minArea)))){
      if(region.minX===0||region.minY===0||region.maxX===width-1||region.maxY===height-1) continue;
      for(const idx of region.pixels) covered[idx]=1;
      // 检测隔墙细断口：只在当前闭合区域内部测试 r=2/3 是否拆成 2+ 个有效子区域
      let subSeeds=null;
      const rW=region.maxX-region.minX+1,rH=region.maxY-region.minY+1;
      if(region.pixels.length>=minArea*2.2&&Math.min(rW,rH)>=24){
        const regionMask=new Uint8Array(width*height);
        for(const idx of region.pixels) regionMask[idx]=1;
        for(const wall of [wall2,wall3]){
          if(!wall) continue;
          const inner=new Uint8Array(width*height);
          for(const idx of region.pixels) if(!wall[idx]) inner[idx]=1;
          const subs=components(inner,width,height,Math.max(16,Math.floor(minArea*.55)));
          if(subs.length>=2){
            const totalSub=subs.reduce((s,c)=>s+c.pixels.length,0);
            if(totalSub>=region.pixels.length*.35){ subSeeds={subs,regionMask}; break; }
          }
        }
      }
      if(subSeeds){
        // 多源 BFS 在 regionMask 内部回扩，把被细断口黏住的部件精准沿断口拆开
        const labels=new Int32Array(width*height);
        const queue=new Int32Array(region.pixels.length+8);
        let qHead=0,qTail=0;
        subSeeds.subs.forEach((sub,i)=>{
          const lb=i+1;
          for(const pix of sub.pixels){ labels[pix]=lb; queue[qTail++]=pix; }
        });
        while(qHead<qTail){
          const idx=queue[qHead++];
          const lb=labels[idx];
          const x=idx%width,y=(idx-x)/width;
          if(x>0&&subSeeds.regionMask[idx-1]&&!labels[idx-1]){ labels[idx-1]=lb; queue[qTail++]=idx-1; }
          if(x<width-1&&subSeeds.regionMask[idx+1]&&!labels[idx+1]){ labels[idx+1]=lb; queue[qTail++]=idx+1; }
          if(y>0&&subSeeds.regionMask[idx-width]&&!labels[idx-width]){ labels[idx-width]=lb; queue[qTail++]=idx-width; }
          if(y<height-1&&subSeeds.regionMask[idx+width]&&!labels[idx+width]){ labels[idx+width]=lb; queue[qTail++]=idx+width; }
        }
        const buckets=Array.from({length:subSeeds.subs.length},()=>({pixels:[],minX:width,maxX:-1,minY:height,maxY:-1}));
        for(const idx of region.pixels){
          const lb=labels[idx];
          if(!lb) continue;
          const b=buckets[lb-1];
          b.pixels.push(idx);
          const x=idx%width,y=(idx-x)/width;
          if(x<b.minX)b.minX=x; if(x>b.maxX)b.maxX=x; if(y<b.minY)b.minY=y; if(y>b.maxY)b.maxY=y;
        }
        let emitted=0;
        for(const b of buckets) if(b.pixels.length>=minArea&&pushRegion(b)) emitted++;
        if(emitted>=2) continue;
      }
      pushRegion(region);
    }

    // 第二轮：桥接手绘留出的较大缺口（最多闭合约 2*bridge 像素的开口），找回原本漏掉的主体轮廓
    if(bridge>=3&&Math.min(compW,compH)>=36){
      const bridgedWall=dilateMask(stroke,width,height,bridge);
      const bridgedOpen=new Uint8Array(width*height);
      for(let i=0;i<bridgedOpen.length;i++) bridgedOpen[i]=bridgedWall[i]?0:1;
      for(const pocket of components(bridgedOpen,width,height,Math.max(1,Math.floor(minArea*.45)))){
        if(pocket.minX===0||pocket.minY===0||pocket.maxX===width-1||pocket.maxY===height-1) continue;
        let overlap=0;
        for(const idx of pocket.pixels) if(covered[idx]) overlap++;
        if(overlap>pocket.pixels.length*.35) continue;
        // 测地回扩：沿 open（原始 1px 墙内空白）向外回扩 bridge-1 步，还原贴合手绘边缘的真实形状
        const grown=new Uint8Array(width*height);
        let frontier=[];
        const pixels=[];
        let minX=width,maxX=-1,minY=height,maxY=-1;
        const addPix=idx=>{
          grown[idx]=1;pixels.push(idx);
          const x=idx%width,y=(idx-x)/width;
          if(x<minX)minX=x; if(x>maxX)maxX=x; if(y<minY)minY=y; if(y>maxY)maxY=y;
        };
        for(const idx of pocket.pixels){ addPix(idx); frontier.push(idx); }
        for(let step=0;step<bridge-1&&frontier.length;step++){
          const next=[];
          for(const idx of frontier){
            const x=idx%width,y=(idx-x)/width;
            const nbrs=[];
            if(x>0)nbrs.push(idx-1); if(x<width-1)nbrs.push(idx+1);
            if(y>0)nbrs.push(idx-width); if(y<height-1)nbrs.push(idx+width);
            for(const n of nbrs){
              if(grown[n]||!open[n]||covered[n]) continue;
              addPix(n); next.push(n);
            }
          }
          frontier=next;
        }
        if(pixels.length<minArea) continue;
        for(const idx of pixels) covered[idx]=1;
        const outline=contour({pixels,minX,maxX,minY,maxY},width,height,tolerance,minArea);
        if(!outline) continue;
        for(const p of outline.points){p.x+=comp.minX-pad;p.y+=comp.minY-pad;}
        outline.bounds=bounds(outline.points);
        result.push(outline);
      }
    }
    return result;
  }

  // 网格 → 部件候选：连通域 → 轮廓 → 简化 → 面积过滤，按面积从大到小
  function detectParts(grid,width,height,{minPixels=24,minArea=200,maxParts=8,tolerance=2}={}){
    const found=[];
    for(const comp of components(grid,width,height,minPixels)){
      const outer=contour(comp,width,height,tolerance,minArea);
      const boxArea=(comp.maxX-comp.minX+1)*(comp.maxY-comp.minY+1);
      const inner=comp.pixels.length<boxArea*.5?enclosedParts(comp,width,tolerance,minArea):[];
      const innerMax=inner.reduce((m,item)=>Math.max(m,item.area),0);
      if(inner.length>1||(inner.length===1&&innerMax>comp.pixels.length*1.2)||!outer) found.push(...inner);
      else found.push(outer);
    }
    return found.sort((a,b)=>b.area-a.area).slice(0,maxParts);
  }

  // 判断底图是「线稿图」还是「带明暗/色彩/实心体块的三维渲染或实拍图」
  // 综合四边中位数背景、自适应前景容差与实心内部填充率，准确识别浅白产品与哑光黑/深灰产品，避免误判为线稿。
  function detectImageMode(rgba,width,height,{useAlphaBackground=false}={}){
    const rs=[],gs=[],bs=[];
    const samplePixel=(x,y)=>{
      const p=(y*width+x)*4;
      if(rgba[p+3]<90) return;
      rs.push(rgba[p]); gs.push(rgba[p+1]); bs.push(rgba[p+2]);
    };
    const stepX=Math.max(1,Math.floor(width/64));
    const stepY=Math.max(1,Math.floor(height/64));
    for(let x=0;x<width;x+=stepX){ samplePixel(x,0); samplePixel(x,height-1); }
    for(let y=1;y<height-1;y+=stepY){ samplePixel(0,y); samplePixel(width-1,y); }
    const alphaBackground=rs.length===0;
    if(alphaBackground&&!useAlphaBackground) return {shaded:false,bg:[255,255,255],bgSpread:0,fgRatio:0,interiorRatio:0};
    rs.sort((a,b)=>a-b); gs.sort((a,b)=>a-b); bs.sort((a,b)=>a-b);
    const mid=rs.length>>1;
    const bgR=rs[mid]??255,bgG=gs[mid]??255,bgB=bs[mid]??255;
    const q1=Math.floor(rs.length*.15),q3=Math.min(rs.length-1,Math.floor(rs.length*.85));
    const bgSpread=alphaBackground?0:Math.max(rs[q3]-rs[q1],gs[q3]-gs[q1],bs[q3]-bs[q1]);
    const fgThresh=Math.max(12,Math.min(26,Math.round(14+bgSpread*0.45)));

    const isFgAt=(x,y)=>{
      if(x<0||y<0||x>=width||y>=height) return false;
      const p=(y*width+x)*4;
      if(rgba[p+3]<90) return false;
      if(alphaBackground) return true;
      const diff=Math.max(Math.abs(rgba[p]-bgR),Math.abs(rgba[p+1]-bgG),Math.abs(rgba[p+2]-bgB));
      return diff>fgThresh;
    };

    let fgCount=0,shadedCount=0,interiorCount=0,chromaCount=0;
    let nonBlackFg=0,nonBlackInterior=0;
    let fgMinX=width,fgMaxX=-1,fgMinY=height,fgMaxY=-1;
    const bgLum=(0.299*bgR+0.587*bgG+0.114*bgB)/255;
    const step=Math.max(1,Math.floor(Math.sqrt((width*height)/12000)));
    const rad=Math.max(2,Math.min(8,Math.round(Math.min(width,height)/85)));
    let sampled=0;
    for(let y=0;y<height;y+=step){
      for(let x=0;x<width;x+=step){
        sampled++;
        const p=(y*width+x)*4;
        if(rgba[p+3]<90) continue;
        const r=rgba[p],g=rgba[p+1],b=rgba[p+2];
        const diff=Math.max(Math.abs(r-bgR),Math.abs(g-bgG),Math.abs(b-bgB));
        if(!alphaBackground&&diff<=fgThresh) continue;
        fgCount++;
        if(x<fgMinX)fgMinX=x; if(x>fgMaxX)fgMaxX=x;
        if(y<fgMinY)fgMinY=y; if(y>fgMaxY)fgMaxY=y;
        const lum=(0.299*r+0.587*g+0.114*b)/255;
        const chroma=Math.max(r,g,b)-Math.min(r,g,b);
        if(chroma>=26) chromaCount++;
        if(lum>=0.38||chroma>=26) shadedCount++;
        const isInt=isFgAt(x-rad,y)&&isFgAt(x+rad,y)&&isFgAt(x,y-rad)&&isFgAt(x,y+rad);
        if(isInt) interiorCount++;
        if(lum>=0.15){
          nonBlackFg++;
          if(isInt) nonBlackInterior++;
        }
      }
    }
    const fgRatio=sampled?fgCount/sampled:0;
    const shadedRatio=fgCount?shadedCount/fgCount:0;
    const interiorRatio=fgCount?interiorCount/fgCount:0;
    const chromaRatio=fgCount?chromaCount/fgCount:0;
    const nonBlackInteriorRatio=nonBlackFg?nonBlackInterior/nonBlackFg:interiorRatio;
    const bboxCells=fgMaxX>=fgMinX
      ? Math.max(1,(Math.floor((fgMaxX-fgMinX)/step)+1)*(Math.floor((fgMaxY-fgMinY)/step)+1))
      : 1;
    const bboxFill=fgCount/bboxCells;
    // 实拍/渲染图必须具备真实的实心体块内部占比（interiorRatio）与前景包围盒实心填充率（bboxFill）；
    // 若为纯灰度浅底且去除纯黑阴影底板后几乎全为细线框（nonBlackInteriorRatio < 0.24 且 bboxFill < 0.46），则判定为工业线框草图而非渲染图；
    // 细长型实心产品（如极简台灯、细支架渲染图）包围盒留白大（bboxFill 约 0.12~0.27），但非黑实心内部占比高（>= 0.45），也应识别为渲染图。
    const isWireframeWithBlackBase=chromaRatio<0.06&&bgLum>0.76&&nonBlackFg>20&&nonBlackInteriorRatio<0.24&&bboxFill<0.46;
    const isSlenderSolid=!isWireframeWithBlackBase&&interiorRatio>=0.45&&nonBlackInteriorRatio>=0.45&&bboxFill>=0.12;
    const hasSolidMass=!isWireframeWithBlackBase&&(bboxFill>=0.28||(chromaRatio>=0.25&&bboxFill>=0.18)||isSlenderSolid);
    const isSolidRender=hasSolidMass&&(interiorRatio>=0.42||(interiorRatio>=0.30&&(chromaRatio>=0.25||(shadedRatio>=0.55&&fgRatio>=0.15))));
    return {
      shaded:fgRatio>=0.035&&isSolidRender,
      bg:[bgR,bgG,bgB],
      bgSpread,
      alphaBackground,
      fgRatio,
      interiorRatio,
      chromaRatio,
      bboxFill,
      nonBlackInteriorRatio
    };
  }

  // 降采样到分析分辨率（长边 ≤ maxDim）：记录独立的 scaleX / scaleY，消除非方形画幅的纵向坐标漂移
  function downsampleRgba(rgba,width,height,maxDim=400){
    const longest=Math.max(width,height);
    if(longest<=maxDim) return {rgba,width,height,scale:1,scaleX:1,scaleY:1};
    const scale=maxDim/longest;
    const sw=Math.max(32,Math.round(width*scale)),sh=Math.max(32,Math.round(height*scale));
    const out=new Uint8ClampedArray(sw*sh*4);

    const invX=width/sw,invY=height/sh;
    // 每个像素仅按实际落入目标像素的面积计权，避免分数缩放把边列重复当成整像素。
    const axisWeights=(index,inverseScale,sourceLength)=>{
      const start=index*inverseScale,end=Math.min(sourceLength,(index+1)*inverseScale);
      const weights=[];
      for(let i=Math.floor(start);i<Math.ceil(end);i++){
        weights.push([i,Math.min(end,i+1)-Math.max(start,i)]);
      }
      return weights;
    };
    const columns=Array.from({length:sw},(_,x)=>axisWeights(x,invX,width));
    const rows=Array.from({length:sh},(_,y)=>axisWeights(y,invY,height));
    for(let y=0;y<sh;y++){
      for(let x=0;x<sw;x++){
        let r=0,g=0,b=0,a=0,total=0;
        for(const [yy,wy] of rows[y]){
          for(const [xx,wx] of columns[x]){
            const p=(yy*width+xx)*4,weight=wx*wy,alpha=rgba[p+3]*weight;
            r+=rgba[p]*alpha;g+=rgba[p+1]*alpha;b+=rgba[p+2]*alpha;a+=alpha;total+=weight;
          }
        }
        const p=(y*sw+x)*4;
        if(a){ out[p]=r/a;out[p+1]=g/a;out[p+2]=b/a; }
        out[p+3]=a/total;
      }
    }
    return {rgba:out,width:sw,height:sh,scale:sw/width,scaleX:sw/width,scaleY:sh/height};
  }

  // 3×3 可分离高斯轻度平滑（[1,2,1]/4）：压制扩散模型高频噪点，保留结构分件轮廓线
  function gaussianSmoothRgba(rgba,sw,sh){
    const n=sw*sh;
    const tmp=new Float32Array(n*3);
    const out=new Uint8ClampedArray(n*4);
    for(let y=0;y<sh;y++){
      const row=y*sw;
      for(let x=0;x<sw;x++){
        const xl=x>0?x-1:0,xr=x<sw-1?x+1:sw-1;
        const p0=(row+xl)*4,p1=(row+x)*4,p2=(row+xr)*4,d=(row+x)*3;
        tmp[d]=(rgba[p0]+2*rgba[p1]+rgba[p2])*.25;
        tmp[d+1]=(rgba[p0+1]+2*rgba[p1+1]+rgba[p2+1])*.25;
        tmp[d+2]=(rgba[p0+2]+2*rgba[p1+2]+rgba[p2+2])*.25;
      }
    }
    for(let y=0;y<sh;y++){
      const yt=y>0?y-1:0,yb=y<sh-1?y+1:sh-1;
      for(let x=0;x<sw;x++){
        const p0=(yt*sw+x)*3,p1=(y*sw+x)*3,p2=(yb*sw+x)*3,d=(y*sw+x)*4;
        out[d]=(tmp[p0]+2*tmp[p1]+tmp[p2])*.25;
        out[d+1]=(tmp[p0+1]+2*tmp[p1+1]+tmp[p2+1])*.25;
        out[d+2]=(tmp[p0+2]+2*tmp[p1+2]+tmp[p2+2])*.25;
        out[d+3]=rgba[d+3];
      }
    }
    return out;
  }

  // 前景掩膜内 3×3 高斯平滑：仅对 fg=1 的邻域加权平均，彻底杜绝背景色渗入前景外沿 1~2px 形成假梯度墙、吞掉细支架。
  function gaussianSmoothMaskedRgba(rgba,fg,sw,sh){
    const n=sw*sh;
    const tmp=new Float32Array(n*3);
    const out=new Uint8ClampedArray(n*4);
    for(let y=0;y<sh;y++){
      const row=y*sw;
      for(let x=0;x<sw;x++){
        const idx=row+x,p1=idx*4,d=idx*3;
        if(!fg[idx]){
          tmp[d]=rgba[p1]; tmp[d+1]=rgba[p1+1]; tmp[d+2]=rgba[p1+2];
          continue;
        }
        let r=rgba[p1]*2,g=rgba[p1+1]*2,b=rgba[p1+2]*2,w=2;
        if(x>0&&fg[idx-1]){ const p0=(idx-1)*4; r+=rgba[p0]; g+=rgba[p0+1]; b+=rgba[p0+2]; w+=1; }
        if(x<sw-1&&fg[idx+1]){ const p2=(idx+1)*4; r+=rgba[p2]; g+=rgba[p2+1]; b+=rgba[p2+2]; w+=1; }
        tmp[d]=r/w; tmp[d+1]=g/w; tmp[d+2]=b/w;
      }
    }
    for(let y=0;y<sh;y++){
      const row=y*sw;
      for(let x=0;x<sw;x++){
        const idx=row+x,d=idx*4,c=idx*3;
        if(!fg[idx]){
          out[d]=rgba[d]; out[d+1]=rgba[d+1]; out[d+2]=rgba[d+2]; out[d+3]=rgba[d+3];
          continue;
        }
        let r=tmp[c]*2,g=tmp[c+1]*2,b=tmp[c+2]*2,w=2;
        if(y>0&&fg[idx-sw]){ const p0=(idx-sw)*3; r+=tmp[p0]; g+=tmp[p0+1]; b+=tmp[p0+2]; w+=1; }
        if(y<sh-1&&fg[idx+sw]){ const p2=(idx+sw)*3; r+=tmp[p2]; g+=tmp[p2+1]; b+=tmp[p2+2]; w+=1; }
        out[d]=r/w; out[d+1]=g/w; out[d+2]=b/w; out[d+3]=rgba[d+3];
      }
    }
    return out;
  }

  // 仅把距离前景外边界 ≤ reach 像素的「真实轮廓线端点」（且切线朝向外边界）向最近边界封口，
  // 彻底杜绝把平行于外轮廓的 3D 倒角线/高光带整段焊死成贴边薄条！
  function sealContoursToBorder(seam,fg,sw,sh,reach=4){
    const out=seam.slice();
    const skel=thinMaskInRegion(seam,fg,sw,sh,4);
    const dirs8=[[1,0],[1,1],[0,1],[-1,1],[-1,0],[-1,-1],[0,-1],[1,-1]];
    const borderDirs=[[1,0],[-1,0],[0,1],[0,-1],[1,1],[-1,-1],[1,-1],[-1,1]];
    for(let y=1;y<sh-1;y++){
      for(let x=1;x<sw-1;x++){
        const idx=y*sw+x;
        if(!skel[idx]||!fg[idx]) continue;
        let deg=0,trans=0;
        let prev=skel[(y+dirs8[7][1])*sw+(x+dirs8[7][0])];
        for(let d=0;d<8;d++){
          const cur=skel[(y+dirs8[d][1])*sw+(x+dirs8[d][0])];
          if(cur) deg++;
          if(!prev&&cur) trans++;
          prev=cur;
        }
        if(!(deg===1||(deg===2&&trans===1))) continue;
        let bestDist=reach+1,bestDir=null;
        for(const [dx,dy] of borderDirs){
          for(let step=1;step<=reach;step++){
            const nx=x+dx*step,ny=y+dy*step;
            if(nx<0||ny<0||nx>=sw||ny>=sh||!fg[ny*sw+nx]){
              if(step<bestDist){ bestDist=step; bestDir=[dx,dy]; }
              break;
            }
          }
        }
        if(!bestDir||bestDist<=1) continue;
        // 沿骨架回溯 3~6 步计算端点外指切线，仅在切线朝向边界（夹角 <= ~65°）时封口，拒绝平行倒角线
        let cur=idx;
        const chain=[idx];
        for(let s=0;s<6;s++){
          const cx=cur%sw,cy=(cur-cx)/sw;
          let next=-1;
          for(const [dx,dy] of dirs8){
            const nx=cx+dx,ny=cy+dy;
            if(nx<0||ny<0||nx>=sw||ny>=sh) continue;
            const ni=ny*sw+nx;
            if(skel[ni]&&!chain.includes(ni)){ next=ni; break; }
          }
          if(next<0) break;
          chain.push(next); cur=next;
        }
        if(chain.length<3) continue;
        const tail=chain[chain.length-1];
        const bx=tail%sw,by=(tail-bx)/sw;
        const vx=x-bx,vy=y-by,vLen=Math.hypot(vx,vy);
        if(vLen<1.5) continue;
        const [dx,dy]=bestDir;
        const dLen=Math.hypot(dx,dy);
        const align=(vx*dx+vy*dy)/(vLen*dLen);
        if(align<0.42) continue;
        for(let step=1;step<bestDist;step++){
          const nx=x+dx*step,ny=y+dy*step;
          if(fg[ny*sw+nx]) out[ny*sw+nx]=1;
        }
      }
    }
    return out;
  }

  // 边界框交并比，用于过滤兜底流程产生的高度重叠重复轮廓
  function decorativeSeam(granularity,aligned,solidity,exterior,aspect){
    return granularity==='coarse'&&aligned&&solidity>=0.84&&exterior<0.12&&aspect>=3;
  }

  function suggestPartName(candidate,seq){
    if(candidate.strap)return '弧形提把 '+seq;
    if(candidate.radial)return candidate.radial.role+' '+seq;
    if(candidate.panelRole)return candidate.panelRole+' '+seq;
    if(candidate.raisedKey)return '按键 '+seq;
    if(candidate.frameRole)return candidate.frameRole+' '+seq;
    const kind=candidate.layout?.proportionClass;
    const names={canopy:'上盖',plinth:'底座',stem:'支杆',inset:'嵌件'};
    return (names[kind]||'部件')+' '+seq;
  }

  function matchNamedPart(candidate,previous){
    if(!candidate.bounds) return;
    let best=-1,score=.65;
    previous.forEach(({bounds},index)=>{
      const overlap=boxIou(candidate.bounds,bounds);
      if(overlap>score){best=index;score=overlap;}
    });
    if(best>=0) return previous.splice(best,1)[0].part;
  }

  function boxIou(a,b){
    const x0=Math.max(a.x,b.x),y0=Math.max(a.y,b.y);
    const x1=Math.min(a.x+a.width,b.x+b.width),y1=Math.min(a.y+a.height,b.y+b.height);
    if(x1<=x0||y1<=y0) return 0;
    const inter=(x1-x0)*(y1-y0);
    const union=a.width*a.height+b.width*b.height-inter;
    return union>0?inter/union:0;
  }

  function dedupeParts(parts,iouLimit=0.86){
    const sorted=[...parts].sort((a,b)=>b.area-a.area);
    const kept=[];
    for(const item of sorted){
      const cA=item.centroid||centroidOf(item.points);
      const dup=kept.some(prev=>{
        const iou=boxIou(prev.bounds,item.bounds);
        const ratio=Math.min(prev.area,item.area)/Math.max(1,Math.max(prev.area,item.area));
        if(iou>=iouLimit&&ratio>=0.82) return true;
        // 同一轮廓的内外双壳重影（如粗描边内外沿）：IoU 与面积比均高且质心几乎重合，区别于同心内嵌部件
        if(iou>=0.74&&ratio>=0.72){
          const cB=prev.centroid||centroidOf(prev.points);
          const minSpan=Math.max(1,Math.min(prev.bounds.width,prev.bounds.height,item.bounds.width,item.bounds.height));
          if(Math.hypot(cA.x-cB.x,cA.y-cB.y)<=Math.max(4,minSpan*0.06)) return true;
        }
        return false;
      });
      if(!dup) kept.push(item);
    }
    return kept;
  }

  // 1px 拓扑骨架细化（限定在 regionMask 内部）：用于准确找回粗线（2~6px）的内部悬空断点与切线方向
  function thinMaskInRegion(wallMask,regionMask,sw,sh,maxPasses=5){
    const n=sw*sh;
    const img=new Uint8Array(n);
    const active=[];
    for(let y=1;y<sh-1;y++){
      for(let x=1;x<sw-1;x++){
        const i=y*sw+x;
        if(wallMask[i]&&(!regionMask||regionMask[i])){ img[i]=1; active.push(i); }
      }
    }
    if(active.length<6) return img;
    const toRemove=[];
    for(let pass=0;pass<maxPasses;pass++){
      let changed=false;
      for(let sub=0;sub<2;sub++){
        toRemove.length=0;
        for(let k=0;k<active.length;k++){
          const i=active[k];
          if(!img[i]) continue;
          const p2=img[i-sw],p3=img[i-sw+1],p4=img[i+1],p5=img[i+sw+1];
          const p6=img[i+sw],p7=img[i+sw-1],p8=img[i-1],p9=img[i-sw-1];
          const nb=p2+p3+p4+p5+p6+p7+p8+p9;
          if(nb<2||nb>6) continue;
          const trans=(!p2&&p3)+(!p3&&p4)+(!p4&&p5)+(!p5&&p6)+(!p6&&p7)+(!p7&&p8)+(!p8&&p9)+(!p9&&p2);
          if(trans!==1) continue;
          if(sub===0){
            if((p2*p4*p6)!==0||(p4*p6*p8)!==0) continue;
          }else{
            if((p2*p4*p8)!==0||(p2*p6*p8)!==0) continue;
          }
          toRemove.push(i);
        }
        if(toRemove.length){
          changed=true;
          for(let k=0;k<toRemove.length;k++) img[toRemove[k]]=0;
        }
      }
      if(!changed) break;
    }
    return img;
  }

  // 内部断口方向性桥接：在 regionMask 内部沿真实分件线断点切线方向向前延伸，
  // 闭合手绘/高光穿透导致的 4~18px 内部隔墙缺口与 T 型未收口接缝，且不加粗线条、不破坏细长部件。
  function bridgeInternalSeams(wallMask,regionMask,sw,sh,maxGap=14){
    const out=wallMask.slice();
    if(maxGap<3) return out;
    const skel=thinMaskInRegion(wallMask,regionMask,sw,sh,5);
    const n=sw*sh;
    const dirs8=[[1,0],[1,1],[0,1],[-1,1],[-1,0],[-1,-1],[0,-1],[1,-1]];
    const drawLine=(x0,y0,x1,y1)=>{
      let dx=Math.abs(x1-x0),dy=Math.abs(y1-y0);
      let sx=x0<x1?1:-1,sy=y0<y1?1:-1,err=dx-dy,x=x0,y=y0;
      const limit=dx+dy+4;
      for(let s=0;s<limit;s++){
        if(x>=0&&y>=0&&x<sw&&y<sh){
          const idx=y*sw+x;
          if(!regionMask||regionMask[idx]) out[idx]=1;
        }
        if(x===x1&&y===y1) break;
        const e2=err*2;
        if(e2>-dy){ err-=dy; x+=sx; }
        if(e2<dx){ err+=dx; y+=sy; }
      }
    };
    const endpoints=[];
    for(let y=2;y<sh-2;y++){
      for(let x=2;x<sw-2;x++){
        const i=y*sw+x;
        if(!skel[i]) continue;
        let deg=0,trans=0;
        let prev=skel[(y+dirs8[7][1])*sw+(x+dirs8[7][0])];
        for(let d=0;d<8;d++){
          const cur=skel[(y+dirs8[d][1])*sw+(x+dirs8[d][0])];
          if(cur) deg++;
          if(!prev&&cur) trans++;
          prev=cur;
        }
        if(deg===1||(deg===2&&trans===1)) endpoints.push(i);
      }
    }
    if(!endpoints.length) return out;

    const tReach=Math.min(11,Math.max(4,Math.round(maxGap*0.65)));
    const epData=[];
    for(const tip of endpoints){
      // 沿骨架回溯最多 8 步计算稳定切线方向（短链直接线性查重，零 Set 分配开销）
      let cur=tip;
      const chain=[tip];
      for(let step=0;step<8;step++){
        const cx=cur%sw,cy=(cur-cx)/sw;
        let next=-1;
        for(const [dx,dy] of dirs8){
          const nx=cx+dx,ny=cy+dy;
          if(nx<0||ny<0||nx>=sw||ny>=sh) continue;
          const ni=ny*sw+nx;
          if(skel[ni]&&!chain.includes(ni)){ next=ni; break; }
        }
        if(next<0) break;
        chain.push(next);
        cur=next;
      }
      if(chain.length<5) continue;
      const tail=chain[chain.length-1];
      const tx=tip%sw,ty=(tip-tx)/sw;
      const bx=tail%sw,by=(tail-bx)/sw;
      const vx=tx-bx,vy=ty-by,len=Math.hypot(vx,vy);
      if(len<2.5) continue;
      epData.push({tip,x:tx,y:ty,ux:vx/len,uy:vy/len});
    }

    // 1) 优先配对「相向对指」的内部断点（同一条隔墙被高光/断笔打断的两端）
    const paired=new Uint8Array(epData.length);
    for(let i=0;i<epData.length;i++){
      if(paired[i]) continue;
      const a=epData[i];
      let bestJ=-1,bestDist=maxGap+1;
      for(let j=i+1;j<epData.length;j++){
        if(paired[j]) continue;
        const b=epData[j];
        const dx=b.x-a.x,dy=b.y-a.y,dist=Math.hypot(dx,dy);
        if(dist<3||dist>maxGap||dist>=bestDist) continue;
        const nx=dx/dist,ny=dy/dist;
        // 两端切线相向（a 指向 b，b 指向 a）
        if(a.ux*nx+a.uy*ny<0.68||(-b.ux*nx-b.uy*ny)<0.68) continue;
        // 中间必须跨越空白内部区（而非已连通的同一条墙）
        let emptyCnt=0,outRegion=false;
        const steps=Math.max(4,Math.ceil(dist));
        for(let s=1;s<steps;s++){
          const px=Math.round(a.x+dx*s/steps),py=Math.round(a.y+dy*s/steps);
          const pi=py*sw+px;
          if(regionMask&&!regionMask[pi]){ outRegion=true; break; }
          if(!wallMask[pi]) emptyCnt++;
        }
        if(outRegion||emptyCnt<2) continue;
        bestDist=dist; bestJ=j;
      }
      if(bestJ>=0){
        paired[i]=1; paired[bestJ]=1;
        drawLine(a.x,a.y,epData[bestJ].x,epData[bestJ].y);
      }
    }

    // 2) 未配对的内部断点：沿切线小角度扇形向前延伸，闭合差几像素未顶到垂直接缝/外墙的 T 型断口
    const fanAngles=[0,0.18,-0.18];
    for(let i=0;i<epData.length;i++){
      if(paired[i]) continue;
      const a=epData[i];
      let bestHit=null,bestSteps=tReach+1;
      for(const ang of fanAngles){
        const ca=Math.cos(ang),sa=Math.sin(ang);
        const rx=a.ux*ca-a.uy*sa,ry=a.ux*sa+a.uy*ca;
        let leftWall=false,emptySteps=0,exitX=a.x,exitY=a.y;
        for(let step=1;step<=tReach+3;step++){
          const px=Math.round(a.x+rx*step),py=Math.round(a.y+ry*step);
          if(px<0||py<0||px>=sw||py>=sh) break;
          const pi=py*sw+px;
          if(regionMask&&!regionMask[pi]){
            if(leftWall&&emptySteps>=1&&emptySteps<bestSteps){
              bestSteps=emptySteps; bestHit={x:px,y:py,ex:exitX,ey:exitY};
            }
            break;
          }
          if(!wallMask[pi]){
            if(!leftWall){ leftWall=true; exitX=Math.round(a.x+rx*(step-1)); exitY=Math.round(a.y+ry*(step-1)); }
            emptySteps++;
            if(emptySteps>tReach) break;
          }else if(leftWall&&emptySteps>=2){
            if(emptySteps<bestSteps){
              bestSteps=emptySteps; bestHit={x:px,y:py,ex:exitX,ey:exitY};
            }
            break;
          }
        }
      }
      if(bestHit) drawLine(bestHit.ex,bestHit.ey,bestHit.x,bestHit.y);
    }
    return out;
  }

  // 几何凹颈与反凹缺口对（Hoffman-Richards Minima Rule）拆分：
  // 专治同材质/无明显内部接缝的相邻、接触或重叠部件（如叠合圆、哑光黑机身+突出镜头、纯白油泥台灯灯罩+灯臂+底座），
  // 严格保护 L 形单件、斜向平行四边形与 C 形镂空把手不被误切。
  function splitByConcaveNeck(region,sw,sh,minSubPixels,allowNotchCut=true,allowSingleReflex=false){
    const rW=region.maxX-region.minX+1,rH=region.maxY-region.minY+1;
    const regArea=region.pixels.length;
    if(Math.min(rW,rH)<16||regArea<minSubPixels*2.2) return null;
    const pad=2,lw=rW+pad*2,lh=rH+pad*2;
    const local=new Uint8Array(lw*lh);
    const member=new Set();
    let start=-1;
    for(const idx of region.pixels){
      const lx=(idx%sw)-region.minX+pad,ly=Math.floor(idx/sw)-region.minY+pad;
      const li=ly*lw+lx;
      local[li]=1;
      member.add(li);
    }
    // 填充内部封闭孔洞用于外包络实心度与瓶颈评估，防止带内嵌圆孔的主机身（如相机镜头孔）被误从中间劈成两半！
    const extL=new Uint8Array(lw*lh);
    const eq=[0]; extL[0]=1;
    while(eq.length){
      const ci=eq.pop(),cx=ci%lw,cy=(ci-cx)/lw;
      if(cx>0&&!extL[ci-1]&&!local[ci-1]){ extL[ci-1]=1; eq.push(ci-1); }
      if(cx<lw-1&&!extL[ci+1]&&!local[ci+1]){ extL[ci+1]=1; eq.push(ci+1); }
      if(cy>0&&!extL[ci-lw]&&!local[ci-lw]){ extL[ci-lw]=1; eq.push(ci-lw); }
      if(cy<lh-1&&!extL[ci+lw]&&!local[ci+lw]){ extL[ci+lw]=1; eq.push(ci+lw); }
    }
    const solidLocal=new Uint8Array(lw*lh);
    let solidArea=0;
    for(let i=0;i<lw*lh;i++) if(!extL[i]){ solidLocal[i]=1; solidArea++; }
    const solBefore=solidArea/Math.max(1,rW*rH);
    for(let y=pad;y<lh-pad&&start<0;y++){
      for(let x=pad;x<lw-pad;x++){
        const li=y*lw+x;
        if(local[li]){ start=li; break; }
      }
    }
    const mapBack=comps=>comps.map(c=>{
      const pixels=[];
      let minX=sw,maxX=-1,minY=sh,maxY=-1;
      for(const li of c.pixels){
        const gx=(li%lw)-pad+region.minX,gy=Math.floor(li/lw)-pad+region.minY;
        const gi=gy*sw+gx;
        pixels.push(gi);
        if(gx<minX)minX=gx; if(gx>maxX)maxX=gx; if(gy<minY)minY=gy; if(gy>maxY)maxY=gy;
      }
      return {pixels,minX,maxX,minY,maxY};
    });

    // Pass 1：双反凹缺口配对切割（精确切开重叠/接触双部件的 V 型凹角）
    if(allowNotchCut&&start>=0){
      const raw=traceBoundary(member,lw,lh,start);
      if(raw.length>=16){
        const tol=Math.max(1.4,Math.min(rW,rH)*0.022);
        let ring=simplifyClosedRing(raw,tol*tol);
        if(ring.length>=6){
          let signed=0;
          for(let i=0;i<ring.length;i++){
            const a=ring[i],b=ring[(i+1)%ring.length];
            signed+=a.x*b.y-b.x*a.y;
          }
          if(signed<0) ring=ring.slice().reverse();
          const m=ring.length;
          const cum=[0];
          for(let i=0;i<m;i++){
            const a=ring[i],b=ring[(i+1)%m];
            cum.push(cum[i]+Math.hypot(b.x-a.x,b.y-a.y));
          }
          const perim=cum[m]||1;
          const armStep=Math.max(4,Math.min(12,Math.min(rW,rH)*0.055));
          const pointAlong=(idx,deltaDist)=>{
            let cur=idx,rem=Math.abs(deltaDist),dir=deltaDist>=0?1:-1;
            for(let g=0;g<m;g++){
              const nxt=(cur+dir+m)%m;
              const seg=Math.hypot(ring[nxt].x-ring[cur].x,ring[nxt].y-ring[cur].y);
              if(seg>=rem&&seg>1e-5){
                const t=rem/seg;
                return {x:ring[cur].x+(ring[nxt].x-ring[cur].x)*t,y:ring[cur].y+(ring[nxt].y-ring[cur].y)*t};
              }
              rem-=seg; cur=nxt;
            }
            return ring[cur];
          };
          const rawReflex=[];
          const wideStep=Math.max(7,Math.min(12,Math.min(perim*0.08,armStep*1.45)));
          for(let i=0;i<m;i++){
            const p0=pointAlong(i,-armStep),p1=ring[i],p2=pointAlong(i,armStep);
            const v1x=p1.x-p0.x,v1y=p1.y-p0.y,v2x=p2.x-p1.x,v2y=p2.y-p1.y;
            const l1=Math.hypot(v1x,v1y),l2=Math.hypot(v2x,v2y);
            if(l1<2||l2<2) continue;
            const cross=v1x*v2y-v1y*v2x;
            if(cross>=-1e-3) continue; // 屏幕坐标 CW：cross < 0 才为内凹（reflex）
            const dot=v1x*v2x+v1y*v2y;
            const angle=Math.atan2(-cross,dot);
            if(angle<0.38) continue;
            // 宏观凹角校验：拒绝平直/外凸底边上的 4~6px 微小缺口触发跨体斜切，同时保留真实 15px+ 部件悬挑转角
            const wp0=pointAlong(i,-wideStep),wp2=pointAlong(i,wideStep);
            const wv1x=p1.x-wp0.x,wv1y=p1.y-wp0.y,wv2x=wp2.x-p1.x,wv2y=wp2.y-p1.y;
            const wCross=wv1x*wv2y-wv1y*wv2x;
            if(wCross>=-1e-3) continue;
            const wAngle=Math.atan2(-wCross,wv1x*wv2x+wv1y*wv2y);
            if(wAngle>=0.18) rawReflex.push({idx:i,pt:p1,arc:cum[i],angle});
          }
          // 合并相邻过近的反凹点，每处凹口只保留最深顶点
          const reflex=[];
          for(const r of rawReflex){
            const prev=reflex[reflex.length-1];
            if(prev&&Math.hypot(r.pt.x-prev.pt.x,r.pt.y-prev.pt.y)<=Math.max(4,armStep*0.75)){
              if(r.angle>prev.angle) reflex[reflex.length-1]=r;
            }else reflex.push(r);
          }
          if(reflex.length>1&&Math.hypot(reflex[0].pt.x-reflex.at(-1).pt.x,reflex[0].pt.y-reflex.at(-1).pt.y)<=Math.max(4,armStep*0.75)){
            if(reflex.at(-1).angle>reflex[0].angle) reflex[0]=reflex.at(-1);
            reflex.pop();
          }
          if(reflex.length>=2){
            let bestCut=null,bestScore=Infinity;
            for(let i=0;i<reflex.length;i++){
              for(let j=i+1;j<reflex.length;j++){
                const a=reflex[i],b=reflex[j];
                const arc1=Math.abs(b.arc-a.arc),arc2=perim-arc1;
                const minArc=Math.min(arc1,arc2);
                if(minArc<Math.max(18,perim*0.13)) continue;
                const L=Math.hypot(b.pt.x-a.pt.x,b.pt.y-a.pt.y);
                if(L<3||L>minArc*0.66||L>Math.max(rW,rH)*0.82) continue;
                // 严格校验切线穿过实体内部（拒绝跨空腔/C形把手外侧切线）
                const steps=Math.max(8,Math.ceil(L));
                let inCnt=0,sampleCnt=0;
                for(let s=1;s<steps;s++){
                  const t=s/steps;
                  if(t<0.14||t>0.86) continue;
                  const sx=Math.round(a.pt.x+(b.pt.x-a.pt.x)*t);
                  const sy=Math.round(a.pt.y+(b.pt.y-a.pt.y)*t);
                  sampleCnt++;
                  if(sx>=0&&sy>=0&&sx<lw&&sy<lh&&local[sy*lw+sx]) inCnt++;
                }
                if(!sampleCnt||inCnt/sampleCnt<0.88) continue;
                // 在副本上切开 1~2px 缝并测试两半实心度提升
                const cutMask=local.slice();
                const cutSteps=Math.max(4,Math.ceil(L*1.6));
                for(let s=0;s<=cutSteps;s++){
                  const t=s/cutSteps;
                  const cx=Math.round(a.pt.x+(b.pt.x-a.pt.x)*t);
                  const cy=Math.round(a.pt.y+(b.pt.y-a.pt.y)*t);
                  if(cx>=0&&cy>=0&&cx<lw&&cy<lh) cutMask[cy*lw+cx]=0;
                  if(cx+1<lw&&cy>=0&&cy<lh) cutMask[cy*lw+cx+1]=0;
                  if(cx>=0&&cy+1<lh&&cx<lw) cutMask[(cy+1)*lw+cx]=0;
                }
                const subs=components(cutMask,lw,lh,minSubPixels);
                if(subs.length<2) continue;
                const keptArea=subs.reduce((s,c)=>s+c.pixels.length,0);
                if(keptArea<regArea*0.80) continue;
                const validDims=subs.every(c=>{
                  const w=c.maxX-c.minX+1,h=c.maxY-c.minY+1;
                  const short=Math.min(w,h),long=Math.max(w,h);
                  // 低分辨率下立柱侧面可能只有五像素宽，仍需横跨长边且内部连续。
                  return short>=6||(allowSingleReflex&&short===5&&long>=short*4&&c.pixels.length>=w*h*.80);
                });
                if(!validDims) continue;
                let solSum=0;
                for(const c of subs){
                  const cs=c.pixels.length/Math.max(1,(c.maxX-c.minX+1)*(c.maxY-c.minY+1));
                  solSum+=cs*c.pixels.length;
                }
                const avgSol=solSum/Math.max(1,keptArea);
                const rawSolBefore=regArea/Math.max(1,rW*rH);
                const solGain=avgSol-rawSolBefore;
                const sharpPinch=L<=minArc*0.38&&(a.angle+b.angle)>=1.25&&solGain>=0.008;
                // 极窄双强凹颈（如等宽灯头+底座之间的 160° 颈部收口）：两半总包围盒面积与合并前相近且头壳含内嵌孔时，
                // 算术加权 solGain 可能接近 0 或微负，直接以显著颈宽比 + 双角和放行，绝不漏切！
                const extremePinch=L<=minArc*0.28&&L<=Math.max(rW,rH)*0.42&&(a.angle+b.angle)>=1.80&&solGain>=-0.03;
                const strongGain=solGain>=0.05&&(avgSol>=0.50||L<=minArc*0.45);
                if(!sharpPinch&&!extremePinch&&!strongGain&&(avgSol<0.66||solGain<0.045)) continue;
                const score=(L/Math.max(1,minArc))-solGain*1.35-(a.angle+b.angle)*0.08;
                if(score<bestScore){ bestScore=score; bestCut=subs; }
              }
            }
            if(bestCut){
              // 把切缝占掉的 1px 像素按多源 BFS 归还两半，保持无缝紧贴
              const labelsL=new Int32Array(lw*lh);
              const q=new Int32Array(regArea+16);
              let qh=0,qt=0;
              bestCut.forEach((c,ci)=>{
                const lb=ci+1;
                for(const li of c.pixels){ labelsL[li]=lb; q[qt++]=li; }
              });
              while(qh<qt){
                const i=q[qh++],lb=labelsL[i],x=i%lw;
                if(x>0&&local[i-1]&&!labelsL[i-1]){ labelsL[i-1]=lb; q[qt++]=i-1; }
                if(x<lw-1&&local[i+1]&&!labelsL[i+1]){ labelsL[i+1]=lb; q[qt++]=i+1; }
                if(i>=lw&&local[i-lw]&&!labelsL[i-lw]){ labelsL[i-lw]=lb; q[qt++]=i-lw; }
                if(i<lw*lh-lw&&local[i+lw]&&!labelsL[i+lw]){ labelsL[i+lw]=lb; q[qt++]=i+lw; }
              }
              const buckets=Array.from({length:bestCut.length},()=>({pixels:[],minX:lw,maxX:-1,minY:lh,maxY:-1}));
              for(const li of member){
                const lb=labelsL[li];
                if(!lb) continue;
                const b=buckets[lb-1];
                b.pixels.push(li);
                const x=li%lw,y=(li-x)/lw;
                if(x<b.minX)b.minX=x; if(x>b.maxX)b.maxX=x; if(y<b.minY)b.minY=y; if(y>b.maxY)b.maxY=y;
              }
              return mapBack(buckets.filter(b=>b.pixels.length>=minSubPixels));
            }
          }
          // Pass 1b（仅三维渲染 L 型一体立柱+底座等单反凹转角）：从强内凹角沿水平/竖直最短有效颈宽切开，
          // 必须带来极高实心度跃升（solGain >= 0.14 且两半均紧凑 >= 0.66），避免斜切歪斜或误切普通圆角单体！
          const rawSolL=regArea/Math.max(1,rW*rH);
          if(allowSingleReflex&&reflex.length>=1&&rawSolL<0.66){
            let bestLSubs=null,bestLScore=Infinity;
            const strongRefs=reflex.filter(r=>r.angle>=0.62);
            const rayDirs=[[-1,0],[1,0],[0,-1],[0,1]];
            for(const rf of strongRefs){
              for(const [dx,dy] of rayDirs){
                // 沿方向跳过 2px 进入实体内部，直到穿出对侧外边界
                let entered=false,inSteps=0,endX=rf.pt.x,endY=rf.pt.y;
                const maxRay=Math.round(Math.min(rW,rH)*0.56);
                for(let step=2;step<=maxRay;step++){
                  const sx=Math.round(rf.pt.x+dx*step),sy=Math.round(rf.pt.y+dy*step);
                  if(sx<0||sy<0||sx>=lw||sy>=lh) break;
                  if(local[sy*lw+sx]){ entered=true; inSteps++; endX=sx; endY=sy; }
                  else if(entered){ break; }
                  else if(step>5){ break; }
                }
                if(!entered||inSteps<6||inSteps>=maxRay-1) continue;
                const cutMask=local.slice();
                const cutSteps=Math.max(4,inSteps*2);
                for(let s=0;s<=cutSteps;s++){
                  const t=s/cutSteps;
                  const cx=Math.round(rf.pt.x+(endX-rf.pt.x)*t);
                  const cy=Math.round(rf.pt.y+(endY-rf.pt.y)*t);
                  if(cx>=0&&cy>=0&&cx<lw&&cy<lh) cutMask[cy*lw+cx]=0;
                  if(cx+1<lw&&cy>=0&&cy<lh) cutMask[cy*lw+cx+1]=0;
                  if(cx>=0&&cy+1<lh&&cx<lw) cutMask[(cy+1)*lw+cx]=0;
                }
                const subs=components(cutMask,lw,lh,minSubPixels);
                if(subs.length<2) continue;
                const keptArea=subs.reduce((s,c)=>s+c.pixels.length,0);
                if(keptArea<regArea*0.86) continue;
                if(!subs.every(c=>(c.maxX-c.minX+1)>=10&&(c.maxY-c.minY+1)>=10)) continue;
                let solSum=0,minSubSol=1;
                for(const c of subs){
                  const cs=c.pixels.length/Math.max(1,(c.maxX-c.minX+1)*(c.maxY-c.minY+1));
                  solSum+=cs*c.pixels.length;
                  if(cs<minSubSol) minSubSol=cs;
                }
                const avgSol=solSum/Math.max(1,keptArea);
                const solGain=avgSol-rawSolL;
                if(solGain<0.13||minSubSol<0.62||avgSol<0.70) continue;
                // 优先更短颈宽与水平切分（立柱与底座通常沿水平面衔接）
                const score=(inSteps/Math.max(1,Math.min(rW,rH)))-solGain*1.5+(dy!==0?0.06:0);
                if(score<bestLScore){ bestLScore=score; bestLSubs=subs; }
              }
            }
            if(bestLSubs){
              const labelsL=new Int32Array(lw*lh);
              const q=new Int32Array(regArea+16);
              let qh=0,qt=0;
              bestLSubs.forEach((c,ci)=>{
                const lb=ci+1;
                for(const li of c.pixels){ labelsL[li]=lb; q[qt++]=li; }
              });
              while(qh<qt){
                const i=q[qh++],lb=labelsL[i],x=i%lw;
                if(x>0&&local[i-1]&&!labelsL[i-1]){ labelsL[i-1]=lb; q[qt++]=i-1; }
                if(x<lw-1&&local[i+1]&&!labelsL[i+1]){ labelsL[i+1]=lb; q[qt++]=i+1; }
                if(i>=lw&&local[i-lw]&&!labelsL[i-lw]){ labelsL[i-lw]=lb; q[qt++]=i-lw; }
                if(i<lw*lh-lw&&local[i+lw]&&!labelsL[i+lw]){ labelsL[i+lw]=lb; q[qt++]=i+lw; }
              }
              const buckets=Array.from({length:bestLSubs.length},()=>({pixels:[],minX:lw,maxX:-1,minY:lh,maxY:-1}));
              for(const li of member){
                const lb=labelsL[li];
                if(!lb) continue;
                const b=buckets[lb-1];
                b.pixels.push(li);
                const x=li%lw,y=(li-x)/lw;
                if(x<b.minX)b.minX=x; if(x>b.maxX)b.maxX=x; if(y<b.minY)b.minY=y; if(y>b.maxY)b.maxY=y;
              }
              return mapBack(buckets.filter(b=>b.pixels.length>=minSubPixels));
            }
          }
        }
      }
    }

    // Pass 2：垂直截面宽比腐蚀瓶颈拆分（基于去孔后的 solidLocal，防止带内嵌孔的主机身被误劈，同时绝不误切平行四边形）
    if(solBefore>=0.74||regArea<minSubPixels*2.8) return null;
    const measurePerpWidth=(cx,cy,vx,vy)=>{
      let span=0;
      const sx0=Math.round(cx),sy0=Math.round(cy);
      if(sx0<0||sy0<0||sx0>=lw||sy0>=lh||!solidLocal[sy0*lw+sx0]) return 0;
      span=1;
      for(const dir of [1,-1]){
        for(let step=1;step<=Math.max(lw,lh);step++){
          const px=Math.round(cx+vx*dir*step),py=Math.round(cy+vy*dir*step);
          if(px<0||py<0||px>=lw||py>=lh||!solidLocal[py*lw+px]) break;
          span++;
        }
      }
      return span;
    };
    const maxR=Math.min(8,Math.max(2,Math.round(Math.min(rW,rH)*0.11)));
    for(let r=2;r<=maxR;r++){
      const eroded=erodeMask(solidLocal,lw,lh,r);
      const cores=components(eroded,lw,lh,Math.max(10,Math.floor(minSubPixels*0.6)));
      if(cores.length>=2){
        const coreTotal=cores.reduce((s,c)=>s+c.pixels.length,0);
        if(coreTotal>=solidArea*0.24){
          const bySize=[...cores].sort((a,b)=>b.pixels.length-a.pixels.length);
          const c0=bySize[0],c1=bySize[1];
          const x0=(c0.minX+c0.maxX)/2,y0=(c0.minY+c0.maxY)/2;
          const x1=(c1.minX+c1.maxX)/2,y1=(c1.minY+c1.maxY)/2;
          const dx=x1-x0,dy=y1-y0,dist=Math.hypot(dx,dy);
          if(dist<4) continue;
          const vx=-dy/dist,vy=dx/dist;
          const w0=measurePerpWidth(x0,y0,vx,vy);
          const w1=measurePerpWidth(x1,y1,vx,vy);
          // 防止等宽细管/C 形把手被大半径腐蚀直接捏断：真双体块两端截面必须明显宽于当前腐蚀直径
          if(Math.min(w0,w1)<r*2+5) continue;
          let minNeck=Infinity;
          for(const t of [0.28,0.38,0.5,0.62,0.72]){
            const w=measurePerpWidth(x0+dx*t,y0+dy*t,vx,vy);
            if(w<minNeck) minNeck=w;
          }
          const isTrueNeck=minNeck===0||(w0>0&&w1>0&&minNeck<=Math.min(w0,w1)*0.66);
          if(!isTrueNeck) continue;
          return mapBack(cores);
        }
      }
    }
    return null;
  }

  const SPLIT_PROFILES={
    coarse:{highPct:0.84,highCap:0.22,highFloor:0.088,lowRatio:0.52,minPct:0.025,mergeAreaPct:0.055,mergeColor:38,mergeEdgeRatio:0.70},
    standard:{highPct:0.68,highCap:0.145,highFloor:0.072,lowRatio:0.46,minPct:0.014,mergeAreaPct:0.026,mergeColor:25,mergeEdgeRatio:0.55},
    fine:{highPct:0.62,highCap:0.13,highFloor:0.068,lowRatio:0.44,minPct:0.008,mergeAreaPct:0.018,mergeColor:20,mergeEdgeRatio:0.48}
  };

  // 4 方向非极大值抑制（NMS）：把宽晕梯度细化为精确的 1px 轮廓脊峰，
  // 既压制曲面高光/柔影造成的假分件，又防止粗墙吞掉细支架、窄边框等细长部件。
  function nonMaxSuppress(mag,gxArr,gyArr,sw,sh){
    const out=new Float32Array(sw*sh);
    for(let y=1;y<sh-1;y++){
      const row=y*sw;
      for(let x=1;x<sw-1;x++){
        const idx=row+x;
        const m=mag[idx];
        if(m<=0) continue;
        const gx=gxArr[idx],gy=gyArr[idx];
        const ax=Math.abs(gx),ay=Math.abs(gy);
        let n1,n2;
        if(ax>ay*2.414){ n1=mag[idx-1]; n2=mag[idx+1]; }
        else if(ay>ax*2.414){ n1=mag[idx-sw]; n2=mag[idx+sw]; }
        else if((gx>=0&&gy>=0)||(gx<0&&gy<0)){ n1=mag[idx-sw-1]; n2=mag[idx+sw+1]; }
        else{ n1=mag[idx-sw+1]; n2=mag[idx+sw-1]; }
        if(m>=n1&&m>=n2) out[idx]=m;
      }
    }
    return out;
  }

  // 标签细须回收（3×3 按标签开运算 → 每个标签只保留最大主体核 → 多源测地 BFS 把细须归还给最近的主体核）：
  // 修复分水岭/区域生长沿 1~2px 描边线或外沿皮肤爬过相邻部件外轮廓造成的错误合并与包围盒拉长。
  // 细长部件（主体核过小）整体保留，不会被误删。
  function reclaimLabelFilaments(labels,sw,sh,numLabels,minCore){
    const n=sw*sh;
    const eroded=new Uint8Array(n);
    for(let y=1;y<sh-1;y++){
      for(let x=1;x<sw-1;x++){
        const i=y*sw+x,lb=labels[i];
        if(!lb) continue;
        if(labels[i-1]===lb&&labels[i+1]===lb&&labels[i-sw]===lb&&labels[i+sw]===lb
          &&labels[i-sw-1]===lb&&labels[i-sw+1]===lb&&labels[i+sw-1]===lb&&labels[i+sw+1]===lb) eroded[i]=1;
      }
    }
    const opened=new Uint8Array(n);
    for(let y=0;y<sh;y++){
      for(let x=0;x<sw;x++){
        const i=y*sw+x,lb=labels[i];
        if(!lb) continue;
        let hit=false;
        for(let dy=-1;dy<=1&&!hit;dy++){
          const yy=y+dy;
          if(yy<0||yy>=sh) continue;
          for(let dx=-1;dx<=1;dx++){
            const xx=x+dx;
            if(xx<0||xx>=sw) continue;
            const j=yy*sw+xx;
            if(eroded[j]&&labels[j]===lb){ hit=true; break; }
          }
        }
        if(hit) opened[i]=1;
      }
    }
    // 每个标签只保留开运算后的最大连通主体
    const compId=new Int32Array(n);
    const bestComp=new Int32Array(numLabels+1),bestSize=new Int32Array(numLabels+1),total=new Int32Array(numLabels+1);
    for(let i=0;i<n;i++) if(labels[i]) total[labels[i]]++;
    let nextId=0;
    const stack=[];
    for(let s=0;s<n;s++){
      if(!opened[s]||compId[s]) continue;
      const lb=labels[s];
      const id=++nextId;
      let size=0;
      compId[s]=id; stack.push(s);
      while(stack.length){
        const i=stack.pop();
        size++;
        const x=i%sw;
        if(x>0&&opened[i-1]&&!compId[i-1]&&labels[i-1]===lb){ compId[i-1]=id; stack.push(i-1); }
        if(x<sw-1&&opened[i+1]&&!compId[i+1]&&labels[i+1]===lb){ compId[i+1]=id; stack.push(i+1); }
        if(i>=sw&&opened[i-sw]&&!compId[i-sw]&&labels[i-sw]===lb){ compId[i-sw]=id; stack.push(i-sw); }
        if(i<n-sw&&opened[i+sw]&&!compId[i+sw]&&labels[i+sw]===lb){ compId[i+sw]=id; stack.push(i+sw); }
      }
      if(size>bestSize[lb]){ bestSize[lb]=size; bestComp[lb]=id; }
    }
    const keepWhole=new Uint8Array(numLabels+1);
    for(let lb=1;lb<=numLabels;lb++){
      if(total[lb]&&(bestSize[lb]<minCore||bestSize[lb]<total[lb]*0.3)) keepWhole[lb]=1;
    }
    const out=new Int32Array(n);
    const queue=new Int32Array(n);
    let head=0,tail=0,moved=0;
    for(let i=0;i<n;i++){
      const lb=labels[i];
      if(!lb) continue;
      if(keepWhole[lb]||(opened[i]&&compId[i]===bestComp[lb])){ out[i]=lb; queue[tail++]=i; }
      else moved++;
    }
    if(!moved) return 0;
    while(head<tail){
      const i=queue[head++],lb=out[i],x=i%sw;
      if(x>0&&labels[i-1]&&!out[i-1]){ out[i-1]=lb; queue[tail++]=i-1; }
      if(x<sw-1&&labels[i+1]&&!out[i+1]){ out[i+1]=lb; queue[tail++]=i+1; }
      if(i>=sw&&labels[i-sw]&&!out[i-sw]){ out[i-sw]=lb; queue[tail++]=i-sw; }
      if(i<n-sw&&labels[i+sw]&&!out[i+sw]){ out[i+sw]=lb; queue[tail++]=i+sw; }
    }
    for(let i=0;i<n;i++) if(labels[i]&&out[i]) labels[i]=out[i];
    return moved;
  }

  // 支架遮挡宽底座时，几何凹口可能只标出底座后缘。沿可见侧边追踪到支架自身的横向接缝。
  function refineSupportOverlap(stem,base,labels,fg,gradGx,gradGy,sw,sh,minPixels){
    const width=stem.maxX-stem.minX+1,height=stem.maxY-stem.minY+1;
    const baseWidth=base.maxX-base.minX+1,baseHeight=base.maxY-base.minY+1;
    const start=base.minY,label=labels[stem.pixels[0]];
    if(width<12||height<width||baseWidth<width*1.8||baseHeight>baseWidth*.75
      ||start<stem.maxY-width*.25||start>stem.maxY+1||stem.minX<base.minX||stem.maxX>base.maxX) return;

    // 在相邻行最多移动三个像素。外侧有背景时跟随外轮廓，进入底座后跟随横向梯度峰。
    const track=(row,x,dir)=>{
      let best=x,score=0;
      for(let xx=Math.max(0,x-3);xx<=Math.min(sw-1,x+3);xx++){
        if(labels[row+xx]!==label) continue;
        const outer=xx+dir<0||xx+dir>=sw||!fg[row+xx+dir];
        const strength=outer?1:Math.abs(gradGx[row+xx])-.004*Math.abs(xx-x);
        if(strength>score){ best=xx; score=strength; }
      }
      return {x:best,internal:score>=.03&&score<1};
    };
    const rows=[];
    const limit=Math.min(base.maxY-3,start+Math.floor(Math.min(width,baseHeight*.68)));
    let left=stem.minX,right=stem.maxX,edgeRows=0,misses=0,bestY=-1,bestScore=.025;
    for(let y=start;y<=limit;y++){
      const row=y*sw;
      const a=track(row,left,-1),b=track(row,right,1);
      left=a.x; right=b.x;
      if(right-left<width*.7||right-left>width*2) break;
      rows.push([left,right]);
      if(a.internal||b.internal){ edgeRows++; misses=0; }
      else if(++misses>4) break;
      if(y<=stem.maxY+4||edgeRows<rows.length*.65) continue;
      // 横缝的亮度变化要方向一致，且明显强于两侧底座，排除贯穿整个底座的明暗分界。
      let along=0,outside=0,outerCount=0;
      for(let x=left;x<=right;x++) along+=gradGy[row+x];
      for(const [x,dir] of [[left,-1],[right,1]]){
        for(let d=4;d<=width*.35;d++){
          const xx=x+dir*d;
          if(xx<0||xx>=sw||labels[row+xx]!==label) continue;
          outside+=Math.abs(gradGy[row+xx]); outerCount++;
        }
      }
      if(outerCount<4) continue;
      const score=Math.abs(along)/(right-left+1)-outside/outerCount;
      if(score>bestScore){ bestScore=score; bestY=y; }
    }
    // 侧边必须在横缝附近终止，且重新分配后两个部件仍各自连通。
    if(bestY<0||misses<=4||start+rows.length-1-bestY>8) return;
    const mask=new Uint8Array(sw*sh);
    const moved=[];
    for(const idx of base.pixels){
      const x=idx%sw,y=(idx-x)/sw;
      if(y<=bestY&&x>=rows[y-start][0]&&x<=rows[y-start][1]) moved.push(idx);
      else mask[idx]=1;
    }
    const lower=components(mask,sw,sh,1);
    if(lower.length!==1||lower[0].pixels.length<minPixels) return;
    mask.fill(0);
    for(const idx of stem.pixels) mask[idx]=1;
    for(const idx of moved) mask[idx]=1;
    const upper=components(mask,sw,sh,1);
    if(upper.length!==1) return;
    Object.assign(stem,upper[0],{supportJoint:label});
    Object.assign(base,lower[0],{supportJoint:label});
  }

  // 在前景掩膜内部计算多通道+拮抗色 Sobel 边缘 + NMS 脊峰 + 多尺度暗线谷值 → 滞后追踪 + 断口闭合 + 外沿封口 →
  // 边缘加权优先队列分水岭（精确停在轮廓线脊峰上）→ 区域邻接图（RAG）智能合并碎块。
  function splitForegroundByContours(rgba,sw,sh,fg,{minArea=40,maxParts=10,tolerance=1.8,granularity='standard',minDim=6}={}){
    const n=sw*sh;
    let fgCount=0;
    for(let i=0;i<n;i++) if(fg[i]) fgCount++;
    if(fgCount<minArea) return [];

    const profile=SPLIT_PROFILES[granularity]||SPLIT_PROFILES.standard;
    // 先标记前景内部核心（排除 1px 抗锯齿外沿皮肤），防止降采样混合进背景色的外沿像素在细支架两侧产生假梯度墙
    const isInner=new Uint8Array(n);
    for(let y=1;y<sh-1;y++){
      for(let x=1;x<sw-1;x++){
        const idx=y*sw+x;
        if(fg[idx]&&fg[idx-1]&&fg[idx+1]&&fg[idx-sw]&&fg[idx+sw]) isInner[idx]=1;
      }
    }
    const smooth=gaussianSmoothMaskedRgba(rgba,isInner,sw,sh);
    const lum=new Float32Array(n);
    const rg=new Float32Array(n);
    const yb=new Float32Array(n);
    for(let i=0;i<n;i++){
      const p=i*4;
      const r=smooth[p]/255,g=smooth[p+1]/255,b=smooth[p+2]/255;
      lum[i]=0.299*r+0.587*g+0.114*b;
      rg[i]=r-g;
      yb[i]=(r+g)*.5-b;
    }

    // 1. 前景内部核心 Neumann 零通量 Sobel（RGB + 拮抗色差）+ 方向记录 → NMS 细化 + 多尺度暗线谷值：
    // 仅在 isInner 内部采样，完全隔绝 1px 抗锯齿外沿皮肤的背景混色，保住 14~20px 细支架同时完整保留 T 型接缝。
    const gradMag=new Float32Array(n);
    const gradGx=new Float32Array(n);
    const gradGy=new Float32Array(n);
    const valleyMap=new Float32Array(n);
    const maskedSobel=(arr,x,y,idx)=>{
      const c=arr[idx];
      const get=(xx,yy)=>{
        if(xx<0||yy<0||xx>=sw||yy>=sh) return c;
        const ni=yy*sw+xx;
        return isInner[ni]?arr[ni]:c;
      };
      const tl=get(x-1,y-1),tc=get(x,y-1),tr=get(x+1,y-1);
      const ml=get(x-1,y),mr=get(x+1,y);
      const bl=get(x-1,y+1),bc=get(x,y+1),br=get(x+1,y+1);
      const gx=(-tl+tr-2*ml+2*mr-bl+br)*.25;
      const gy=(-tl-2*tc-tr+bl+2*bc+br)*.25;
      return [gx,gy,Math.hypot(gx,gy)];
    };
    for(let y=1;y<sh-1;y++){
      for(let x=1;x<sw-1;x++){
        const idx=y*sw+x;
        if(!isInner[idx]) continue;
        const [lgx,lgy,lm]=maskedSobel(lum,x,y,idx);
        let bestMag=lm,bestGx=lgx,bestGy=lgy;
        for(const [arr,weight] of [[rg,.9],[yb,.9]]){
          const [cgx,cgy,cm]=maskedSobel(arr,x,y,idx);
          if(cm*weight>bestMag){ bestMag=cm*weight; bestGx=cgx; bestGy=cgy; }
        }
        for(let ch=0;ch<3;ch++){
          const cVal=smooth[idx*4+ch];
          const at=(xx,yy)=>{
            if(xx<0||yy<0||xx>=sw||yy>=sh) return cVal;
            const ni=yy*sw+xx;
            return isInner[ni]?smooth[ni*4+ch]:cVal;
          };
          const gx=(-at(x-1,y-1)+at(x+1,y-1)-2*at(x-1,y)+2*at(x+1,y)-at(x-1,y+1)+at(x+1,y+1))/(4*255);
          const gy=(-at(x-1,y-1)-2*at(x,y-1)-at(x+1,y-1)+at(x-1,y+1)+2*at(x,y+1)+at(x+1,y+1))/(4*255);
          const mag=Math.hypot(gx,gy);
          if(mag>bestMag){ bestMag=mag; bestGx=gx; bestGy=gy; }
        }
        gradMag[idx]=bestMag;
        gradGx[idx]=bestGx;
        gradGy[idx]=bestGy;
        if(isInner[idx-1]&&isInner[idx+1]&&isInner[idx-sw]&&isInner[idx+sw]){
          const cL=lum[idx];
          // 双侧暗缝谷值：要求像素同时暗于某条轴线的两侧（min(A,B)-C > 0），彻底剔除金属/曲面单调明暗渐变造成的假分件缝
          let valley=Math.max(
            0,
            Math.min(lum[idx-1],lum[idx+1])-cL,
            Math.min(lum[idx-sw],lum[idx+sw])-cL,
            Math.min(lum[idx-sw-1],lum[idx+sw+1])-cL,
            Math.min(lum[idx-sw+1],lum[idx+sw-1])-cL
          );
          if(x>=2&&y>=2&&x<sw-2&&y<sh-2&&isInner[idx-2*sw]&&isInner[idx+2*sw]&&isInner[idx-2]&&isInner[idx+2]){
            const v2=Math.max(
              0,
              Math.min(lum[idx-2],lum[idx+2])-cL,
              Math.min(lum[idx-2*sw],lum[idx+2*sw])-cL,
              Math.min(lum[idx-2*sw-2],lum[idx+2*sw+2])-cL,
              Math.min(lum[idx-2*sw+2],lum[idx+2*sw-2])-cL
            );
            valley=Math.max(valley,v2*0.95);
          }
          if(x>=3&&y>=3&&x<sw-3&&y<sh-3&&isInner[idx-3*sw]&&isInner[idx+3*sw]&&isInner[idx-3]&&isInner[idx+3]){
            const v3=Math.max(
              0,
              Math.min(lum[idx-3],lum[idx+3])-cL,
              Math.min(lum[idx-3*sw],lum[idx+3*sw])-cL
            );
            valley=Math.max(valley,v3*0.58);
          }
          valleyMap[idx]=valley*1.95;
        }
      }
    }
    const nms=nonMaxSuppress(gradMag,gradGx,gradGy,sw,sh);
    const edge=new Float32Array(n);
    const ridge=new Float32Array(n);
    const samples=[];
    for(let i=0;i<n;i++){
      if(!fg[i]) continue;
      const rScore=Math.max(nms[i],valleyMap[i]);
      const eScore=Math.max(rScore,gradMag[i]*.75);
      ridge[i]=rScore;
      edge[i]=eScore;
      if(rScore>0.028) samples.push(rScore);
    }
    if(samples.length<10) return [];
    samples.sort((a,b)=>a-b);

    const minPartPixels=Math.max(12,Math.round(Math.min(Math.max(minArea*.45,20),fgCount*profile.minPct)));
    const buildSeeds=highPct=>{
      const high=Math.min(profile.highCap||0.16,Math.max(profile.highFloor||0.068,samples[Math.floor(samples.length*highPct)]));
      const low=high*profile.lowRatio;
      const seam=new Uint8Array(n);
      const stack=[];
      for(let i=0;i<n;i++) if(ridge[i]>=high){ seam[i]=1; stack.push(i); }
      while(stack.length){
        const idx=stack.pop();
        const x=idx%sw,y=(idx-x)/sw;
        for(let dy=-1;dy<=1;dy++) for(let dx=-1;dx<=1;dx++){
          if(!dx&&!dy) continue;
          const nx=x+dx,ny=y+dy;
          if(nx<=0||ny<=0||nx>=sw-1||ny>=sh-1) continue;
          const nb=ny*sw+nx;
          if(!seam[nb]&&fg[nb]&&(ridge[nb]>=low||valleyMap[nb]>=low||gradMag[nb]>=high*0.65)){ seam[nb]=1; stack.push(nb); }
        }
      }
      // 闭运算桥接高光穿透产生的 2px 断口，外沿封口 + 方向性内部断点桥接（闭合 4~12px 高光穿透断口）
      const closed=closeMask(seam,sw,sh,1);
      for(let i=0;i<n;i++) if(seam[i]) closed[i]=1;
      const sealedBase=sealContoursToBorder(closed,fg,sw,sh,4);
      const seamGap=Math.min(12,Math.max(5,Math.round(Math.min(sw,sh)*0.032)));
      const sealed=bridgeInternalSeams(sealedBase,fg,sw,sh,seamGap);

      // 种子严格限定在内部像素，避免 1px 外沿皮肤连通导致两个部件在种子阶段粘连；
      // 按单区域递归检查局部膨胀（不再于 radius=0 拆出 2 件后全局 break，彻底解决多件中其余带 2~4px 断口接缝仍粘连的问题！）
      const buildInterior=wall=>{
        const interior=new Uint8Array(n);
        for(let y=1;y<sh-1;y++){
          for(let x=1;x<sw-1;x++){
            const i=y*sw+x;
            if(fg[i]&&fg[i-1]&&fg[i+1]&&fg[i-sw]&&fg[i+sw]&&!wall[i]) interior[i]=1;
          }
        }
        return interior;
      };
      let initial=components(buildInterior(sealed),sw,sh,minPartPixels);
      const wall1=dilateMask(sealed,sw,sh,1);
      const wall2=dilateMask(sealed,sw,sh,2);
      if(initial.length<2){
        for(const wall of [wall1,wall2,dilateMask(sealed,sw,sh,3)]){
          const comps=components(buildInterior(wall),sw,sh,minPartPixels);
          if(comps.length>initial.length) initial=comps;
          if(comps.length>=2) break;
        }
      }
      // 逐区域递归细拆：对仍含内部接缝像素的大区域局部尝试 wall1 / wall2，既拆开断口粘连又不腐蚀已干净分离的细件
      const refined=[];
      const pending=initial.map(c=>({c,depth:0}));
      while(pending.length){
        const {c:region,depth}=pending.shift();
        let splitDone=false;
        if(depth<2&&region.pixels.length>=minPartPixels*2.2){
          const rW=region.maxX-region.minX+1,rH=region.maxY-region.minY+1;
          if(Math.min(rW,rH)>=12){
            for(const wall of [wall1,wall2]){
              const subMask=new Uint8Array(n);
              for(const idx of region.pixels) if(!wall[idx]) subMask[idx]=1;
              const subs=components(subMask,sw,sh,Math.max(10,Math.floor(minPartPixels*0.75)));
              if(subs.length>=2){
                const subTotal=subs.reduce((s,u)=>s+u.pixels.length,0);
                if(subTotal>=region.pixels.length*0.32){
                  for(const u of subs) pending.push({c:u,depth:depth+1});
                  splitDone=true;
                  break;
                }
              }
            }
          }
        }
        if(!splitDone) refined.push(region);
      }
      return {seeds:refined,high};
    };

    let {seeds,high}=buildSeeds(profile.highPct);
    // 标准模式下若主阈值未拆出 2+ 部件，自动明显降低阈值重试一次（旧版 0.68→0.66 几乎无变化）
    if(seeds.length<2&&granularity==='standard'){
      const retry=buildSeeds(0.50);
      if(retry.seeds.length>=2){ seeds=retry.seeds; high=retry.high; }
    }
    // 局部对比度二次补拆：若某个较大区域内部仍存在清晰的次级对比度闭合轮廓（如深色镜头筒内的更深镜片、浅灰机身上的同色系按键），
    // 全局高阈值被强外边界拉高时会漏拆，这里按该区域自身局部梯度再拆一次。
    const localSplitSeeds=[];
    for(const reg of seeds){
      let didLocal=false;
      const rW=reg.maxX-reg.minX+1,rH=reg.maxY-reg.minY+1;
      if(reg.pixels.length>=minPartPixels*3.2&&Math.min(rW,rH)>=18){
        const regMask=new Uint8Array(n);
        const localSamples=[];
        for(const idx of reg.pixels){
          regMask[idx]=1;
          if(ridge[idx]>0.025) localSamples.push(ridge[idx]);
        }
        if(localSamples.length>=12){
          localSamples.sort((a,b)=>a-b);
          const lHigh=Math.min(high*0.88,Math.max(0.052,localSamples[Math.floor(localSamples.length*0.76)]));
          if(lHigh<high*0.92){
            const lLow=lHigh*0.46;
            const lSeam=new Uint8Array(n);
            const st=[];
            for(const idx of reg.pixels){
              if(ridge[idx]>=lHigh){ lSeam[idx]=1; st.push(idx); }
            }
            while(st.length){
              const ci=st.pop(),cx=ci%sw,cy=(ci-cx)/sw;
              for(let dy=-1;dy<=1;dy++) for(let dx=-1;dx<=1;dx++){
                if(!dx&&!dy) continue;
                const nx=cx+dx,ny=cy+dy;
                if(nx<=0||ny<=0||nx>=sw-1||ny>=sh-1) continue;
                const nb=ny*sw+nx;
                if(!lSeam[nb]&&regMask[nb]&&edge[nb]>=lLow){ lSeam[nb]=1; st.push(nb); }
              }
            }
            const lClosed=sealContoursToBorder(closeMask(lSeam,sw,sh,1),regMask,sw,sh,3);
            const lInterior=new Uint8Array(n);
            for(const idx of reg.pixels) if(!lClosed[idx]) lInterior[idx]=1;
            const lSubs=components(lInterior,sw,sh,Math.max(12,Math.floor(minPartPixels*0.85)));
            if(lSubs.length>=2){
              const meanRgb=c=>{
                let r=0,g=0,b=0;
                for(const idx of c.pixels){ const p=idx*4; r+=smooth[p]; g+=smooth[p+1]; b+=smooth[p+2]; }
                const k=Math.max(1,c.pixels.length);
                return [r/k,g/k,b/k];
              };
              const meanLumStd=c=>{
                let s=0,s2=0;
                for(const idx of c.pixels){ const lv=lum[idx]; s+=lv; s2+=lv*lv; }
                const k=Math.max(1,c.pixels.length),m=s/k;
                return Math.sqrt(Math.max(0,s2/k-m*m));
              };
              const sortedSubs=[...lSubs].sort((a,b)=>b.pixels.length-a.pixels.length);
              const c0=meanRgb(sortedSubs[0]),c1=meanRgb(sortedSubs[1]);
              const dColor=Math.hypot(c0[0]-c1[0],c0[1]-c1[1],c0[2]-c1[2]);
              const dChroma=Math.hypot((c0[0]-c0[1])-(c1[0]-c1[1]),((c0[0]+c0[1])*.5-c0[2])-((c1[0]+c1[1])*.5-c1[2]));
              const subMaxStd=Math.max(meanLumStd(sortedSubs[0]),meanLumStd(sortedSubs[1]));
              const b0={x:sortedSubs[0].minX,y:sortedSubs[0].minY,width:sortedSubs[0].maxX-sortedSubs[0].minX+1,height:sortedSubs[0].maxY-sortedSubs[0].minY+1};
              const b1={x:sortedSubs[1].minX,y:sortedSubs[1].minY,width:sortedSubs[1].maxX-sortedSubs[1].minX+1,height:sortedSubs[1].maxY-sortedSubs[1].minY+1};
              const isEnclosedSub=boxContainment(b1,b0)>=0.72;
              let vHits=0,vTot=0;
              for(const idx of reg.pixels){ if(lClosed[idx]){ vTot++; if(valleyMap[idx]>=0.14) vHits++; } }
              const hasLocalGroove=vTot>0&&vHits/vTot>=0.25;
              const isCleanUniformStep=subMaxStd<0.042&&dColor>=28;
              const strongLocalSplit=isEnclosedSub?(dColor>=30||dChroma>=14):(isCleanUniformStep||dChroma>=18||(hasLocalGroove&&dColor>=28));
              if(strongLocalSplit&&sortedSubs.reduce((s,c)=>s+c.pixels.length,0)>=reg.pixels.length*0.55){
                for(const s of sortedSubs) localSplitSeeds.push(s);
                didLocal=true;
              }
            }
          }
        }
      }
      if(!didLocal) localSplitSeeds.push(reg);
    }
    seeds=localSplitSeeds;
    if(seeds.length<2){
      // 无明显内部梯度分件时，直接对前景连通块尝试几何凹颈/反凹缺口拆分（同色叠合双圆、哑光黑机身+镜头、单色油泥台灯）
      const geoSeeds=[];
      const geoQueue=(seeds.length?seeds:components(fg,sw,sh,minPartPixels)).map(r=>({r,depth:0}));
      while(geoQueue.length){
        const {r,depth}=geoQueue.shift();
        if(depth<3&&r.pixels.length>=minPartPixels*2.5){
          const cut=splitByConcaveNeck(r,sw,sh,Math.max(14,Math.floor(minPartPixels*0.9)),true);
          if(cut&&cut.length>=2){
            for(const piece of cut) geoQueue.push({r:piece,depth:depth+1});
            continue;
          }
        }
        geoSeeds.push(r);
      }
      if(geoSeeds.length>seeds.length) seeds=geoSeeds;
    }
    if(seeds.length<2) return [];

    // 2. 边缘加权 64 桶优先队列分水岭（Meyer's Watershed）：
    // 前景内部平坦区先扩张、精确停在轮廓脊峰上；1px 外沿皮肤像素排在末桶(63)，
    // 彻底杜绝相邻部件沿 0 梯度外轮廓皮肤长出 1px 细须导致包围盒拉长与位置偏差！
    seeds.sort((a,b)=>b.pixels.length-a.pixels.length);
    const keepSeeds=seeds.slice(0,Math.max(maxParts*2,16));
    const labels=new Int32Array(n);
    const bucketsPQ=Array.from({length:64},()=>[]);
    const heads=new Int32Array(64);
    let minBucket=64,queued=0;
    const pushPQ=idx=>{
      const b=isInner[idx]?Math.min(62,Math.max(0,Math.floor(edge[idx]*180))):63;
      bucketsPQ[b].push(idx);
      if(b<minBucket) minBucket=b;
      queued++;
    };
    keepSeeds.forEach((comp,idx)=>{
      const label=idx+1;
      for(const pix of comp.pixels){
        labels[pix]=label;
        pushPQ(pix);
      }
    });
    while(queued>0){
      while(minBucket<64&&heads[minBucket]>=bucketsPQ[minBucket].length) minBucket++;
      if(minBucket>=64) break;
      const idx=bucketsPQ[minBucket][heads[minBucket]++];
      queued--;
      const label=labels[idx];
      const x=idx%sw,y=(idx-x)/sw;
      if(x>0&&fg[idx-1]&&!labels[idx-1]){ labels[idx-1]=label; pushPQ(idx-1); }
      if(x<sw-1&&fg[idx+1]&&!labels[idx+1]){ labels[idx+1]=label; pushPQ(idx+1); }
      if(y>0&&fg[idx-sw]&&!labels[idx-sw]){ labels[idx-sw]=label; pushPQ(idx-sw); }
      if(y<sh-1&&fg[idx+sw]&&!labels[idx+sw]){ labels[idx+sw]=label; pushPQ(idx+sw); }
    }
    // 2.5 细须回收：分水岭在同一桶内按先到先得扩张，大部件会沿深色描边线/外沿皮肤一路爬过相邻部件的外轮廓，
    // 导致包围盒被拉长、甚至吞掉相邻部件边界（马克笔描边渲染的灯罩 → 整盏灯）。回收这些细须并按测地距离归还最近部件。
    reclaimLabelFilaments(labels,sw,sh,keepSeeds.length,minPartPixels);

    // 3. 区域邻接图（RAG）智能合并：区分「真实材质/锐利接缝」与「曲面明暗柔过渡」，减少高光误拆并保护小材质件
    let numLabels=keepSeeds.length;
    const parent=Int32Array.from({length:numLabels+1},(_,i)=>i);
    const find=a=>{ while(parent[a]!==a){ parent[a]=parent[parent[a]]; a=parent[a]; } return a; };
    const statCount=new Int32Array(numLabels+1);
    const statPerim=new Int32Array(numLabels+1);
    const statBoundaryEdges=new Int32Array(numLabels+1),statExteriorEdges=new Int32Array(numLabels+1);
    const statR=new Float64Array(numLabels+1),statG=new Float64Array(numLabels+1),statB=new Float64Array(numLabels+1);
    const statLum=new Float64Array(numLabels+1),statLumSq=new Float64Array(numLabels+1);
    const statMinX=new Int32Array(numLabels+1).fill(sw),statMaxX=new Int32Array(numLabels+1).fill(-1);
    const statMinY=new Int32Array(numLabels+1).fill(sh),statMaxY=new Int32Array(numLabels+1).fill(-1);
    for(let i=0;i<n;i++){
      const lb=labels[i];
      if(!lb) continue;
      const p=i*4,x=i%sw,y=(i-x)/sw,l=lum[i];
      statCount[lb]++;
      statR[lb]+=smooth[p];statG[lb]+=smooth[p+1];statB[lb]+=smooth[p+2];
      statLum[lb]+=l;statLumSq[lb]+=l*l;
      if(x<statMinX[lb])statMinX[lb]=x; if(x>statMaxX[lb])statMaxX[lb]=x;
      if(y<statMinY[lb])statMinY[lb]=y; if(y>statMaxY[lb])statMaxY[lb]=y;
      const left=x>0?labels[i-1]:0,right=x<sw-1?labels[i+1]:0;
      const above=y>0?labels[i-sw]:0,below=y<sh-1?labels[i+sw]:0;
      const boundaryEdges=(left!==lb)+(right!==lb)+(above!==lb)+(below!==lb);
      if(boundaryEdges){
        statPerim[lb]++;
        statBoundaryEdges[lb]+=boundaryEdges;
        statExteriorEdges[lb]+=(x===0||!fg[i-1])+(x===sw-1||!fg[i+1])+(y===0||!fg[i-sw])+(y===sh-1||!fg[i+sw]);
      }
    }
    const horizontalProfiles=new Uint8Array(n),verticalProfiles=new Uint8Array(n);
    const rawLuminanceAt=p=>{
      const k=p*4;
      return .299*rgba[k]+.587*rgba[k+1]+.114*rgba[k+2];
    };
    const seamProfile=(idx,next,step)=>{
      const profile=step===1?horizontalProfiles:verticalProfiles;
      if(profile[idx]) return profile[idx];
      const lo=idx-2*step,hi=next+2*step,x=idx%sw;
      if((step===1&&(x<2||x>=sw-3))||!isInner[idx]||!isInner[next]||!isInner[lo]||!isInner[hi]){
        profile[idx]=1;
        return 1;
      }
      const left=rawLuminanceAt(idx),right=rawLuminanceAt(next);
      const maxStep=Math.max(
        Math.abs(right-left),
        Math.abs(left-rawLuminanceAt(idx-step)),
        Math.abs(rawLuminanceAt(next+step)-right)
      );
      const span=Math.abs(rawLuminanceAt(hi)-rawLuminanceAt(lo));
      profile[idx]=maxStep<=Math.max(6,span*.38)?3:2;
      return profile[idx];
    };
    const buildAdjacency=()=>{
      const edges=new Map();
      const addPair=(a,b,eVal,rVal,vVal,idx,next,step)=>{
        const ra=find(a),rb=find(b);
        if(!ra||!rb||ra===rb) return;
        const key=ra<rb?ra*4096+rb:rb*4096+ra;
        let rec=edges.get(key);
        if(!rec){ rec={a:Math.min(ra,rb),b:Math.max(ra,rb),len:0,edgeSum:0,sharpCnt:0,valleySum:0,valleyCnt:0,profileSamples:0,smoothProfiles:0}; edges.set(key,rec); }
        rec.len++;rec.edgeSum+=eVal;rec.valleySum+=vVal;
        const profile=seamProfile(idx,next,step);
        if(profile>1) rec.profileSamples++;
        if(profile===3) rec.smoothProfiles++;
        if(rVal>=high*.55) rec.sharpCnt++;
        if(vVal>=0.14) rec.valleyCnt++;
      };
      for(let y=0;y<sh;y++){
        for(let x=0;x<sw;x++){
          const idx=y*sw+x,la=labels[idx];
          if(!la) continue;
          if(x+1<sw&&labels[idx+1]&&labels[idx+1]!==la){
            addPair(la,labels[idx+1],Math.max(edge[idx],edge[idx+1]),Math.max(ridge[idx],ridge[idx+1]),Math.max(valleyMap[idx],valleyMap[idx+1]),idx,idx+1,1);
          }
          if(y+1<sh&&labels[idx+sw]&&labels[idx+sw]!==la){
            addPair(la,labels[idx+sw],Math.max(edge[idx],edge[idx+sw]),Math.max(ridge[idx],ridge[idx+sw]),Math.max(valleyMap[idx],valleyMap[idx+sw]),idx,idx+sw,sw);
          }
        }
      }
      return edges;
    };
    const mergeLabels=(keep,drop,sharedLen=0)=>{
      const rk=find(keep),rd=find(drop);
      if(rk===rd) return;
      parent[rd]=rk;
      statBoundaryEdges[rk]+=statBoundaryEdges[rd]-sharedLen*2;
      statExteriorEdges[rk]+=statExteriorEdges[rd];
      statCount[rk]+=statCount[rd];
      statPerim[rk]=Math.max(1,statPerim[rk]+statPerim[rd]-sharedLen*2);
      statR[rk]+=statR[rd];statG[rk]+=statG[rd];statB[rk]+=statB[rd];
      statLum[rk]+=statLum[rd];statLumSq[rk]+=statLumSq[rd];
      statMinX[rk]=Math.min(statMinX[rk],statMinX[rd]); statMaxX[rk]=Math.max(statMaxX[rk],statMaxX[rd]);
      statMinY[rk]=Math.min(statMinY[rk],statMinY[rd]); statMaxY[rk]=Math.max(statMaxY[rk],statMaxY[rd]);
      statCount[rd]=0;
    };
    const activeRoots=()=>{
      const s=new Set();
      for(let i=1;i<=numLabels;i++) if(statCount[find(i)]>0) s.add(find(i));
      return s;
    };
    const colorMetrics=(a,b)=>{
      const ca=Math.max(1,statCount[a]),cb=Math.max(1,statCount[b]);
      const ra=statR[a]/ca,ga=statG[a]/ca,ba=statB[a]/ca;
      const rb=statR[b]/cb,gb=statG[b]/cb,bb=statB[b]/cb;
      const dist=Math.hypot(ra-rb,ga-gb,ba-bb);
      // 原始拮抗色差 + 光照无关归一化色度差：消除真实 3D 全局光照（暖桌反光 vs 冷阴影）因亮度倍率放大的假色差
      const rawChromaDist=Math.hypot((ra-ga)-(rb-gb),((ra+ga)*.5-ba)-((rb+gb)*.5-bb));
      const sa=ra+ga+ba+18,sb=rb+gb+bb+18;
      const normChromaDist=255*Math.hypot((ra-ga)/sa-(rb-gb)/sb,((ra+ga)*.5-ba)/sa-((rb+gb)*.5-bb)/sb);
      const chromaDist=Math.min(rawChromaDist,normChromaDist*1.35);
      return {dist,chromaDist,rawChromaDist,normChromaDist};
    };

    for(let round=0;round<numLabels;round++){
      const roots=activeRoots();
      if(roots.size<=1) break;
      const adj=buildAdjacency();
      let bestPair=null,bestCost=Infinity;
      const overCap=roots.size>maxParts;
      for(const rec of adj.values()){
        const meanEdge=rec.edgeSum/Math.max(1,rec.len);
        const sharpRatio=rec.sharpCnt/Math.max(1,rec.len);
        const meanValley=rec.valleySum/Math.max(1,rec.len);
        const valleyRatio=rec.valleyCnt/Math.max(1,rec.len);
        const {dist:cDist,chromaDist,normChromaDist}=colorMetrics(rec.a,rec.b);
        const minCount=Math.min(statCount[rec.a],statCount[rec.b]);
        const smallRoot=statCount[rec.a]<=statCount[rec.b]?rec.a:rec.b;
        const bigRoot=smallRoot===rec.a?rec.b:rec.a;
        const sW=Math.max(1,statMaxX[smallRoot]-statMinX[smallRoot]+1),sH=Math.max(1,statMaxY[smallRoot]-statMinY[smallRoot]+1);
        const bW=Math.max(1,statMaxX[bigRoot]-statMinX[bigRoot]+1),bH=Math.max(1,statMaxY[bigRoot]-statMinY[bigRoot]+1);
        const sAspect=Math.max(sW,sH)/Math.max(1,Math.min(sW,sH));
        const sSol=statCount[smallRoot]/Math.max(1,sW*sH);
        const bSol=statCount[bigRoot]/Math.max(1,bW*bH);
        const bwU=Math.max(1,Math.max(statMaxX[rec.a],statMaxX[rec.b])-Math.min(statMinX[rec.a],statMinX[rec.b])+1);
        const bhU=Math.max(1,Math.max(statMaxY[rec.a],statMaxY[rec.b])-Math.min(statMinY[rec.a],statMinY[rec.b])+1);
        const uSol=(statCount[rec.a]+statCount[rec.b])/(bwU*bhU);
        const avgPieceSol=(sSol*statCount[smallRoot]+bSol*statCount[bigRoot])/(statCount[rec.a]+statCount[rec.b]);
        const contactRatio=rec.len/Math.max(1,statPerim[smallRoot]);
        const lumOf=r=>(0.299*statR[r]+0.587*statG[r]+0.114*statB[r])/Math.max(1,statCount[r]*255);
        const lumStats=r=>{
          const c=Math.max(1,statCount[r]),m=statLum[r]/c;
          return {mean:m,std:Math.sqrt(Math.max(0,statLumSq[r]/c-m*m))};
        };
        const lA=lumStats(rec.a),lB=lumStats(rec.b);
        const lumDiff=Math.abs(lA.mean-lB.mean);
        const maxStd=Math.max(lA.std,lB.std);
        const fisher=lumDiff/(lA.std+lB.std+0.025);
        const isShaded3D=maxStd>=0.024;

        // 真实暗缝/手绘分件线守卫 & 独立内嵌功能件守卫（如发光透镜、深色镜头筒、按键；极薄月牙反光条不得误判为内嵌件！）
        const sEffThick=(2*statCount[smallRoot])/Math.max(1,statPerim[smallRoot]);
        const sliverThickCap=Math.max(3.6,Math.min(6.4,Math.min(sw,sh)*0.0155));
        const hasDarkGroove=valleyRatio>=0.26||meanValley>=0.15;
        const hasDeepGroove=valleyRatio>=0.52&&meanValley>=0.30;
        // 紧贴外轮廓且无暗缝的同材质反光容易被较高的邻接率误判为封闭内嵌件。
        const isExteriorReflection=normChromaDist<3&&!hasDarkGroove&&statExteriorEdges[smallRoot]>statBoundaryEdges[smallRoot]*0.12;
        const isEnclosedInset=!isExteriorReflection&&contactRatio>=0.60&&sSol>=0.42&&sEffThick>=3.2&&(cDist>=34||chromaDist>=14||hasDarkGroove)&&!(granularity==='coarse'&&minCount<fgCount*0.04&&cDist<55&&chromaDist<10);
        const isDistinctMaterialStep=cDist>=92&&sharpRatio>=0.58&&meanEdge>=0.18&&sSol>=0.72&&sAspect<2.6&&!isShaded3D;

        const isSmallWeak=minCount<fgCount*profile.mergeAreaPct&&meanEdge<high*profile.mergeEdgeRatio&&cDist<profile.mergeColor&&chromaDist<18&&sharpRatio<0.45&&!hasDarkGroove;
        // 曲面明暗误拆抑制：接缝缺乏锐利脊峰且色度几乎一致时合并（同色系凹颈切开的独立件若外廓有真实几何收颈则保留）
        const isSoftShading=!hasDarkGroove&&sharpRatio<0.28&&meanEdge<high*.52&&chromaDist<12&&cDist<profile.mergeColor*2.5;
        // 旋转无关的几何薄片/弧形倒角碎条抑制（覆盖顶/底倒角带、圆盘底座外沿月牙影条；细长支架因 contactRatio 极低不被误伤）：
        // 在所有粒度（含 fine）均生效，仅深黑分模缝、独立内嵌件或高 Fisher 异材质明暗跳变（如亮银金属轨 vs 深灰底座）可豁免！
        const isDistinctLumMaterial=lumDiff>=0.15&&sharpRatio>=0.78&&cDist>=62&&meanEdge>=0.10&&!hasDarkGroove&&!isExteriorReflection&&statExteriorEdges[smallRoot]<=statBoundaryEdges[smallRoot]*0.08;
        const isGeometricSliver=isShaded3D&&!isEnclosedInset&&!isDistinctMaterialStep&&!isDistinctLumMaterial&&!hasDeepGroove
          &&(chromaDist<14||normChromaDist<7)&&lumDiff<0.42
          &&(sEffThick<=sliverThickCap||sSol<0.40)
          &&minCount<fgCount*0.065
          &&contactRatio>=0.28
          &&uSol>=avgPieceSol-0.045;
        // 高光细条/同材质受光切片抑制：合并细长反光条或明显更亮且缺乏暗缝的高光切片，绝不吞并紧凑小按键/旋钮或异明度金属件
        const isBrighterHighlight=lumOf(smallRoot)>lumOf(bigRoot)+0.05;
        const isSpecularSliver=!hasDarkGroove&&!isEnclosedInset&&!isDistinctLumMaterial&&minCount<fgCount*(isShaded3D?0.028:0.015)&&(chromaDist<14||normChromaDist<7)&&cDist<profile.mergeColor*(isShaded3D?3.4:2.6)&&meanEdge<high*1.45
          &&((sAspect>=2.8||sSol<0.58||sEffThick<=sliverThickCap)||(sharpRatio<0.48&&isBrighterHighlight));
        // 同材质 3D 连续明暗面/金属倒角面合并（仅在真实 3D 明暗方差 isShaded3D 时生效，零误伤平涂/色块分件！）：
        // 1) Fisher 判别比低（块内明暗渐变幅度 >= 块间亮度差，说明同属一块受光立体表面）且合并后相对紧凑度保持/提升（兼容带内嵌孔的主壳体）；
        // 2) 金属地平线反光带/倒角棱线导致的月牙/碎瓣：即使局部触发暗谷，只要合并后实心度提升且色度一致、非极深凹腔，在精细模式下同样合并回完整本体！
        const preservesCompactVolume=(uSol>=avgPieceSol-0.035&&uSol>=0.36)||(uSol>=Math.min(sSol,bSol)+0.05&&uSol>=0.38);
        const fisherCap=granularity==='coarse'?2.4:granularity==='fine'?1.65:1.85;
        const isSameMaterialFacet=isShaded3D&&!isEnclosedInset&&!isDistinctMaterialStep&&!isDistinctLumMaterial
          &&(chromaDist<(granularity==='fine'?12:13)||normChromaDist<6.5)
          &&lumDiff<(granularity==='coarse'?0.44:granularity==='fine'?0.36:0.36)
          &&fisher<=fisherCap
          &&(contactRatio>=0.14||rec.len>=Math.min(sW,sH)*0.45)
          &&((!hasDarkGroove&&preservesCompactVolume)
            ||(maxStd>=0.048&&uSol>=avgPieceSol+0.005&&(sSol<0.78||bSol<0.78||sEffThick<=sliverThickCap*1.4)));
        // 细长侧倒角/3/4 透视窄侧面合并（如立柱左侧暗面、头部左侧 29×208 窄透视侧面）：
        // 紧贴主件长边且同材质归一化色度一致（normChromaDist < 7）、合并后保持高实心度，即使存在微弱 3D 倒角棱线仍归回主体！
        const isPerspectiveSideFace=isShaded3D&&!isEnclosedInset&&!isDistinctMaterialStep&&!isDistinctLumMaterial&&!hasDeepGroove
          &&normChromaDist<7&&lumDiff<0.28
          &&sAspect>=3.2&&minCount<statCount[bigRoot]*0.16
          &&contactRatio>=0.30&&uSol>=avgPieceSol-0.025&&uSol>=0.68;
        const isSideBevel=isShaded3D&&!hasDarkGroove&&!isEnclosedInset&&!isDistinctLumMaterial
          &&(chromaDist<12||normChromaDist<8)&&lumDiff<0.42
          &&(sAspect>=2.2||sEffThick<=sliverThickCap*1.2||(sSol<0.56&&minCount<fgCount*0.06))
          &&contactRatio>=0.22&&uSol>=avgPieceSol-0.035;
        // 3D 渲染极细弧形边缘碎条/暗环过渡毛边（如镜头筒外沿 1% 面积月牙碎条，实心度极低 < 0.44）：全粒度并回主邻居
        const isRimHaloSliver=isShaded3D&&!isEnclosedInset&&chromaDist<12
          &&minCount<fgCount*0.022&&sSol<0.46&&contactRatio>=0.30&&uSol>=avgPieceSol-0.025;
        // 邻区若沿轮廓长轴对齐，细长附属结构导致的包围盒空白不妨碍合并缓变反光带。
        const overlapX=Math.min(statMaxX[rec.a],statMaxX[rec.b])-Math.max(statMinX[rec.a],statMinX[rec.b])+1;
        const overlapY=Math.min(statMaxY[rec.a],statMaxY[rec.b])-Math.max(statMinY[rec.a],statMinY[rec.b])+1;
        const sharesLongAxis=coverage=>(overlapX>=Math.max(sW,bW)*coverage&&overlapX>=Math.min(sH,bH)*1.3)
          ||(overlapY>=Math.max(sH,bH)*coverage&&overlapY>=Math.min(sW,bW)*1.3);
        // 缩放后的渐变可能有强 Sobel 响应；沿法线检查亮度变化是否分散，而不是只看梯度峰值。
        const hasSmoothCrossings=rec.profileSamples>=rec.len*.72&&rec.smoothProfiles>=rec.profileSamples*.68;
        // 外缘小块靠近壳体边界，能完整采样的法线较少。要求同色、无暗槽，合并后仍保持紧凑。
        const rimReflection=isExteriorReflection&&fisher<1&&sSol<.65&&maxStd>.06
          &&rec.profileSamples>=8&&rec.smoothProfiles>=rec.profileSamples*.60
          &&contactRatio>.35&&uSol>=avgPieceSol-.03;
        const isSoftReflectionBoundary=isShaded3D&&!hasDarkGroove&&!isEnclosedInset&&chromaDist<8
          &&maxStd>=0.06&&fisher<=fisherCap&&lumDiff<0.36
          &&((contactRatio>=0.27&&sharpRatio<0.42&&meanEdge<high*1.10&&sharesLongAxis(.78))
            ||(contactRatio>=0.24&&hasSmoothCrossings&&sharesLongAxis(.75)));
        const isTiny=minCount<minPartPixels;
        // 弧形暗面横跨壳体边缘时，面积分布稀疏，但沿接触面仍是连续渐变。
        const curvedShading=hasSmoothCrossings&&!isEnclosedInset&&!hasDarkGroove&&chromaDist<5
          &&maxStd>.06&&fisher<fisherCap&&sSol<.4&&contactRatio>=.35&&uSol>=.68&&uSol>=avgPieceSol;
        // 几何凹颈/低对比但紧凑的独立部件（如单色油泥台灯、哑光黑镜头）：合并后整体实心度显著暴跌时严禁粘回！
        // 但无锐利边界且总色差极小（cDist < 28, sharpRatio < 0.08）的非紧凑斜向倒角带（如高饱和红盖斜倒角）允许直接并回本体。
        const isZeroEdgeBevel=!hasDarkGroove&&sSol<0.45&&sharpRatio<0.08&&meanEdge<0.075&&cDist<28&&lumDiff<0.08;
        const allowMerge=roots.size===2
          ?(curvedShading||isTiny||isZeroEdgeBevel||isGeometricSliver||isPerspectiveSideFace||isRimHaloSliver||((isSoftShading||isSideBevel||(isSameMaterialFacet&&uSol>=0.70))&&!hasDarkGroove&&cDist<42))
          :(overCap||rimReflection||isSoftReflectionBoundary||isSmallWeak||isSoftShading||isZeroEdgeBevel||isGeometricSliver||isPerspectiveSideFace||isSpecularSliver||isSameMaterialFacet||isSideBevel||isRimHaloSliver||isTiny);
        if(!allowMerge) continue;
        if(!isTiny&&!overCap&&!isGeometricSliver&&!isPerspectiveSideFace&&!isZeroEdgeBevel&&(isSoftShading||isSameMaterialFacet||isSideBevel)&&avgPieceSol-uSol>=0.055&&minCount>=minPartPixels*1.4) continue;
        const cost=meanEdge*180+sharpRatio*75+meanValley*220+fisher*45+chromaDist*1.4
          +(isTiny?0:isGeometricSliver?3:isRimHaloSliver?4:isPerspectiveSideFace?5:isSideBevel?6:isSpecularSliver?12:isSameMaterialFacet?16:40)
          -(uSol-avgPieceSol)*160;
        if(cost<bestCost){ bestCost=cost; bestPair=rec; }
      }
      if(!bestPair) break;
      const keep=statCount[bestPair.a]>=statCount[bestPair.b]?bestPair.a:bestPair.b;
      const drop=keep===bestPair.a?bestPair.b:bestPair.a;
      mergeLabels(keep,drop,bestPair.len);
    }

    // 3.5 标签边界两轮轻度多数平滑（3×3）：消去分水岭 1~2px 毛刺与阶梯锯齿，保留细部件主干
    const mergedLabels=new Int32Array(n);
    for(let i=0;i<n;i++) if(labels[i]) mergedLabels[i]=find(labels[i]);
    const labelSizes=new Map();
    for(let i=0;i<n;i++) if(mergedLabels[i]) labelSizes.set(mergedLabels[i],(labelSizes.get(mergedLabels[i])||0)+1);
    let smoothedLabels=mergedLabels;
    for(const minVotes of [5,6]){
      const nextLabels=smoothedLabels.slice();
      for(let y=1;y<sh-1;y++){
        for(let x=1;x<sw-1;x++){
          const i=y*sw+x,cur=smoothedLabels[i];
          if(!cur) continue;
          if((labelSizes.get(cur)||0)<minPartPixels*1.8) continue;
          const nbs=[smoothedLabels[i-sw-1],smoothedLabels[i-sw],smoothedLabels[i-sw+1],smoothedLabels[i-1],smoothedLabels[i+1],smoothedLabels[i+sw-1],smoothedLabels[i+sw],smoothedLabels[i+sw+1]];
          let bestLb=0,bestCnt=0;
          for(let a=0;a<8;a++){
            const cand=nbs[a];
            if(!cand||cand===cur) continue;
            let cnt=1;
            for(let b=a+1;b<8;b++) if(nbs[b]===cand) cnt++;
            if(cnt>bestCnt){ bestCnt=cnt; bestLb=cand; }
          }
          if(bestLb&&bestCnt>=minVotes) nextLabels[i]=bestLb;
        }
      }
      smoothedLabels=nextLabels;
    }

    // 4. 按合并并平滑后的标签汇桶；在完整合并体块上执行后置几何凹颈拆分（解决同色/大圆角连体件，杜绝在残缺种子上误切）
    // 合并后的标签可能沿倒角重新连出细须，影响几何切分时测得的支架宽度。
    reclaimLabelFilaments(smoothedLabels,sw,sh,numLabels,minPartPixels);
    const bucketMap=new Map();
    for(let i=0;i<n;i++){
      const lb=smoothedLabels[i];
      if(!lb) continue;
      let b=bucketMap.get(lb);
      if(!b){ b={pixels:[],minX:sw,maxX:-1,minY:sh,maxY:-1}; bucketMap.set(lb,b); }
      b.pixels.push(i);
      const x=i%sw,y=(i-x)/sw;
      if(x<b.minX)b.minX=x; if(x>b.maxX)b.maxX=x; if(y<b.minY)b.minY=y; if(y>b.maxY)b.maxY=y;
    }
    const finalBuckets=[];
    const rawBuckets=[...bucketMap.values()].filter(b=>b.pixels.length>=minPartPixels);
    const postQueue=rawBuckets.map(b=>({b,depth:0}));
    const splitPairs=[];
    let bucketBudget=Math.max(maxParts,rawBuckets.length);
    while(postQueue.length){
      const {b,depth}=postQueue.shift();
      if(depth<2&&(finalBuckets.length+postQueue.length+1)<bucketBudget&&b.pixels.length>=minPartPixels*2.8){
        const cut=splitByConcaveNeck(b,sw,sh,Math.max(14,Math.floor(minPartPixels*0.95)),true,true);
        if(cut&&cut.length>=2){
          if(depth===0&&cut.length===2) splitPairs.push(cut);
          for(const piece of cut) postQueue.push({b:piece,depth:depth+1});
          continue;
        }
      }
      finalBuckets.push(b);
    }
    for(const [a,b] of splitPairs){
      if(!finalBuckets.includes(a)||!finalBuckets.includes(b)) continue;
      const [stem,base]=a.minY<b.minY?[a,b]:[b,a];
      refineSupportOverlap(stem,base,smoothedLabels,fg,gradGx,gradGy,sw,sh,minPartPixels);
    }
    // 凹颈切回的细长侧面有时还带着上方壳体的标签。只有与相邻主面全长贴合时才归回。
    const mergedFaces=new Set();
    const unsplitBuckets=new Set(finalBuckets.filter(b=>bucketMap.get(smoothedLabels[b.pixels[0]])===b));
    const meanSurfaceColor=b=>{
      let r=0,g=0,bSum=0;
      for(const idx of b.pixels){ r+=smooth[idx*4]; g+=smooth[idx*4+1]; bSum+=smooth[idx*4+2]; }
      const colorSum=r+g+bSum+18*b.pixels.length;
      return {
        lum:(0.299*r+0.587*g+0.114*bSum)/b.pixels.length,
        rg:255*(r-g)/colorSum,
        yb:255*((r+g)*.5-bSum)/colorSum
      };
    };
    // 平滑会抹掉一像素的暗缝，在接缝法向补查原始亮度的局部谷值。
    const hasNarrowGroove=(i,vertical)=>{
      const position=vertical?i%sw:Math.floor(i/sw);
      const limit=vertical?sw:sh,step=vertical?1:sw;
      if(position<3||position>=limit-3) return false;
      const before=i-step*3,after=i+step*3;
      return isInner[before]&&isInner[after]
        &&Math.min(rawLuminanceAt(before),rawLuminanceAt(after))-rawLuminanceAt(i)>=24;
    };
    for(const piece of finalBuckets){
      const original=smoothedLabels[piece.pixels[0]];
      if(unsplitBuckets.has(piece)) continue;
      const pieceW=piece.maxX-piece.minX+1,pieceH=piece.maxY-piece.minY+1;
      const vertical=pieceH>=pieceW;
      const longSide=vertical?pieceH:pieceW;
      let shortSide=vertical?pieceW:pieceH;
      // 与底座相接的一两行混色可能把侧面包围盒拉长。只忽略极少量、没有纵向延续的外伸像素。
      let sidePixels=piece.pixels;
      if(longSide>=shortSide*3&&piece.pixels.length<pieceW*pieceH*.70){
        const start=vertical?piece.minX:piece.minY;
        const cross=i=>(vertical?i%sw:Math.floor(i/sw))-start;
        const lengths=new Uint16Array(shortSide);
        for(const i of piece.pixels) lengths[cross(i)]++;
        const sustained=n=>n>=longSide*.25;
        const first=lengths.findIndex(sustained);
        const last=lengths.findLastIndex(sustained);
        if(first<0) continue;
        sidePixels=piece.pixels.filter(i=>cross(i)>=first&&cross(i)<=last);
        if(sidePixels.length<piece.pixels.length*.96) continue;
        shortSide=last-first+1;
      }
      if(longSide<shortSide*4||sidePixels.length<longSide*shortSide*.70) continue;
      const contacts=new Map();
      for(const idx of sidePixels){
        const x=idx%sw,y=(idx-x)/sw;
        const before=vertical?(x>0?idx-1:-1):(y>0?idx-sw:-1);
        const after=vertical?(x<sw-1?idx+1:-1):(y<sh-1?idx+sw:-1);
        for(const adjacent of [before,after]){
          const label=smoothedLabels[adjacent];
          if(!label||label===original) continue;
          let contact=contacts.get(label);
          if(!contact){ contact={length:0,groove:0}; contacts.set(label,contact); }
          contact.length++;
          const groove=Math.max(valleyMap[idx],valleyMap[adjacent])>=0.14
            ||hasNarrowGroove(idx,vertical)||hasNarrowGroove(adjacent,vertical);
          if(groove) contact.groove++;
        }
      }
      let host=null;
      for(const [label,{length,groove}] of contacts){
        const target=bucketMap.get(label);
        if(!unsplitBuckets.has(target)||length<longSide*.76||groove>=length*.24) continue;
        const targetW=target.maxX-target.minX+1,targetH=target.maxY-target.minY+1;
        const targetLong=vertical?targetH:targetW,targetShort=vertical?targetW:targetH;
        const endTolerance=Math.max(3,longSide*.10);
        const sameSpan=vertical
          ?Math.abs(piece.minY-target.minY)<=endTolerance&&Math.abs(piece.maxY-target.maxY)<=endTolerance
          :Math.abs(piece.minX-target.minX)<=endTolerance&&Math.abs(piece.maxX-target.maxX)<=endTolerance;
        if(!sameSpan||shortSide>targetShort*.35||targetLong<targetShort*2.2||target.pixels.length<targetW*targetH*.70) continue;
        const a=meanSurfaceColor(piece),b=meanSurfaceColor(target);
        if(Math.abs(a.lum-b.lum)>71||Math.hypot(a.rg-b.rg,a.yb-b.yb)>7) continue;
        if(host){ host=null; break; }
        host=target;
      }
      if(!host) continue;
      for(const idx of sidePixels){
        host.pixels.push(idx);
        const x=idx%sw,y=(idx-x)/sw;
        host.minX=Math.min(host.minX,x); host.maxX=Math.max(host.maxX,x);
        host.minY=Math.min(host.minY,y); host.maxY=Math.max(host.maxY,y);
      }
      mergedFaces.add(piece);
    }
    const parts=[];
    const cleanTol=Math.max(1.5,tolerance*1.18);
    for(const b of finalBuckets){
      if(mergedFaces.has(b)||b.pixels.length<minPartPixels) continue;
      const boxWidth=b.maxX-b.minX+1,boxHeight=b.maxY-b.minY+1;
      const shortSide=Math.min(boxWidth,boxHeight);
      // 小型紧凑部件的轮廓容差随尺寸收紧，最低保留约一像素的栅格误差容限。
      const wellSampledCompact=shortSide>=minDim*3&&Math.max(boxWidth,boxHeight)<=shortSide*2;
      const partTolerance=wellSampledCompact
        ? Math.min(cleanTol,Math.max(0.9,shortSide*0.025))
        : cleanTol;
      const out=contour(b,sw,sh,partTolerance,minArea*.5,minDim);
      if(out&&b.supportJoint) out.supportJoint=b.supportJoint;
      if(out) parts.push(out);
    }
    return dedupeParts(parts);
  }

  // 射线法点在多边形内判定：用于精确区分「真正内嵌子部件」与「落在 L/C 形凹槽外侧的独立部件」
  function pointInPolygon(pt,ring){
    if(!pt||!Array.isArray(ring)||ring.length<3) return false;
    let inside=false;
    for(let i=0,j=ring.length-1;i<ring.length;j=i++){
      const xi=ring[i].x,yi=ring[i].y,xj=ring[j].x,yj=ring[j].y;
      if(((yi>pt.y)!==(yj>pt.y))&&(pt.x<(xj-xi)*(pt.y-yi)/((yj-yi)||1e-9)+xi)){
        inside=!inside;
      }
    }
    return inside;
  }

  // 计算包围盒嵌套占比：a 有多少面积落在 b 内部（用于识别车窗、表盘、按钮等内嵌部件，避免误去重）
  function boxContainment(inner,outer){
    const x0=Math.max(inner.x,outer.x),y0=Math.max(inner.y,outer.y);
    const x1=Math.min(inner.x+inner.width,outer.x+outer.width),y1=Math.min(inner.y+inner.height,outer.y+outer.height);
    if(x1<=x0||y1<=y0) return 0;
    const innerArea=inner.width*inner.height;
    return innerArea>0?((x1-x0)*(y1-y0))/innerArea:0;
  }

  // 精细微调布局解析：
  // 1) 过滤贴边细条伪影与重复轮廓（严格保护真实内嵌子部件）；
  // 2) 解析容器-内嵌层级关系（depthLayer / parentIndex / role）；
  // 3) 识别全局纵向对称轴与底部接地基线，修正微小坐标漂移并生成空间方位标签。
  function parseLayout(rawParts,width,height,{maxParts=12,alignSymmetry=true}={}){
    if(!Array.isArray(rawParts)||!rawParts.length){
      return {parts:[],subjectBounds:null,symmetryX:null,baselineY:null,hierarchy:[]};
    }
    // 1. 过滤贴图边框的极窄伪影条
    const filtered=rawParts.filter(item=>{
      if(!item?.bounds||!item.points?.length) return false;
      const b=item.bounds;
      const touchesEdge=b.x<=2||b.y<=2||b.x+b.width>=width-2||b.y+b.height>=height-2;
      const minDim=Math.min(b.width,b.height),maxDim=Math.max(b.width,b.height);
      if(touchesEdge&&minDim<=5&&maxDim/Math.max(1,minDim)>12) return false;
      return true;
    });
    // 2. 保护内嵌部件的去重（同时过滤粗描边双壳重影）
    const sorted=[...filtered].sort((a,b)=>b.area-a.area);
    const kept=[];
    for(const item of sorted){
      const cA=item.centroid||centroidOf(item.points);
      const dup=kept.some(prev=>{
        const iou=boxIou(prev.bounds,item.bounds);
        const ratio=Math.min(prev.area,item.area)/Math.max(1,Math.max(prev.area,item.area));
        if(iou>=0.84&&ratio>=0.80) return true;
        if(iou>=0.74&&ratio>=0.72){
          const cB=prev.centroid||centroidOf(prev.points);
          const minSpan=Math.max(1,Math.min(prev.bounds.width,prev.bounds.height,item.bounds.width,item.bounds.height));
          if(Math.hypot(cA.x-cB.x,cA.y-cB.y)<=Math.max(4,minSpan*0.06)) return true;
        }
        return false;
      });
      if(!dup) kept.push(item);
    }
    const capped=kept.slice(0,maxParts);
    if(!capped.length) return {parts:[],subjectBounds:null,symmetryX:null,baselineY:null,hierarchy:[]};

    // 3. 全局主体包围盒
    let sMinX=Infinity,sMinY=Infinity,sMaxX=-Infinity,sMaxY=-Infinity;
    for(const item of capped){
      const b=item.bounds;
      if(b.x<sMinX)sMinX=b.x; if(b.y<sMinY)sMinY=b.y;
      if(b.x+b.width>sMaxX)sMaxX=b.x+b.width; if(b.y+b.height>sMaxY)sMaxY=b.y+b.height;
    }
    const subjectBounds={x:sMinX,y:sMinY,width:Math.max(1,sMaxX-sMinX),height:Math.max(1,sMaxY-sMinY)};
    const subjectCx=subjectBounds.x+subjectBounds.width/2;

    // 4. 容器-内嵌层级关系解析（小部件 >= 82% 包围盒落在大部件内、质心真实落在多边形内部且面积 <= 65% 才判为内嵌；
    //    若部分重叠 >= 42% 且面积较小，标记 overlapParentIndex 供 3D 装配做自然阶梯错层，避免共面 Z-fighting）
    const meta=capped.map(({supportJoint,...item},index)=>{
      const c=item.centroid||centroidOf(item.points);
      return {item,index,supportJoint,centroid:c,parentIndex:-1,overlapParentIndex:-1,depthLayer:0,role:'part',zone:'center'};
    });
    for(let i=0;i<meta.length;i++){
      let bestParent=-1,bestParentArea=Infinity;
      let bestOverlap=-1,bestOverlapArea=Infinity;
      for(let j=0;j<meta.length;j++){
        if(i===j) continue;
        const outer=meta[j].item,inner=meta[i].item;
        if(inner.area>outer.area*0.68) continue;
        const cont=boxContainment(inner.bounds,outer.bounds);
        if(inner.area<=outer.area*0.65
          &&cont>=0.82
          &&pointInPolygon(meta[i].centroid,outer.points)
          &&outer.area<bestParentArea){
          bestParent=j;
          bestParentArea=outer.area;
        }else if(cont>=0.42&&outer.area<bestOverlapArea){
          bestOverlap=j;
          bestOverlapArea=outer.area;
        }
      }
      meta[i].parentIndex=bestParent;
      if(bestParent<0) meta[i].overlapParentIndex=bestOverlap;
    }
    for(const node of meta){
      let depth=0,cur=node.parentIndex,guard=0;
      while(cur>=0&&guard<8){ depth++; cur=meta[cur].parentIndex; guard++; }
      node.depthLayer=depth;
    }

    // 5. 对称轴与底边基线检测（支持多居中主件 + 左右镜像对称对）
    const rootNodes=meta.filter(m=>m.depthLayer===0);
    const centeredRoots=rootNodes.filter(m=>Math.abs(m.centroid.x-subjectCx)<=subjectBounds.width*0.045);
    let symmetryX=null;
    if(centeredRoots.length>=2){
      symmetryX=centeredRoots.reduce((s,m)=>s+m.centroid.x*m.item.area,0)/Math.max(1,centeredRoots.reduce((s,m)=>s+m.item.area,0));
    }else if(centeredRoots.length===1){
      const sideNodes=rootNodes.filter(m=>m!==centeredRoots[0]);
      let pairMidSum=0,pairWeight=0;
      for(let i=0;i<sideNodes.length;i++){
        for(let j=i+1;j<sideNodes.length;j++){
          const a=sideNodes[i],b=sideNodes[j];
          const areaRatio=Math.min(a.item.area,b.item.area)/Math.max(1,Math.max(a.item.area,b.item.area));
          const sameRow=Math.abs(a.centroid.y-b.centroid.y)<=subjectBounds.height*0.12;
          const midX=(a.centroid.x+b.centroid.x)*0.5;
          if(areaRatio>=0.65&&sameRow&&Math.abs(midX-subjectCx)<=subjectBounds.width*0.05){
            const w=a.item.area+b.item.area;
            pairMidSum+=midX*w;
            pairWeight+=w;
          }
        }
      }
      if(pairWeight>0){
        const cw=centeredRoots[0].item.area;
        symmetryX=(centeredRoots[0].centroid.x*cw+pairMidSum)/(cw+pairWeight);
      }
    }

    const bottomCandidates=rootNodes.filter(m=>(m.item.bounds.y+m.item.bounds.height)>=subjectBounds.y+subjectBounds.height*0.86);
    const baselineY=bottomCandidates.length>=1
      ? Math.max(...bottomCandidates.map(m=>m.item.bounds.y+m.item.bounds.height))
      : null;

    // 6. 轻微对称中心吸附（仅修正 <= 2.5px 的亚像素漂移，不改变主体特征，确保不越界）
    const snapLimit=Math.min(2.5,subjectBounds.width*0.015);
    const enriched=meta.map(node=>{
      let pts=node.item.points;
      let snappedX=false;
      if(alignSymmetry&&symmetryX!==null&&node.depthLayer===0){
        const dx=symmetryX-node.centroid.x;
        if(Math.abs(dx)>0.2&&Math.abs(dx)<=snapLimit){
          const shifted=pts.map(p=>({x:Math.round((p.x+dx)*10)/10,y:p.y}));
          if(shifted.every(p=>p.x>=0&&p.x<=width-1)){
            pts=shifted;
            snappedX=true;
          }
        }
      }
      const box=bounds(pts);
      const c=centroidOf(pts);
      const relY=(c.y-subjectBounds.y)/subjectBounds.height;
      const relX=(c.x-subjectBounds.x)/subjectBounds.width;
      const vZone=relY<0.34?'top':relY>0.68?'bottom':'middle';
      const hZone=relX<0.35?'left':relX>0.65?'right':'center';
      let role='part';
      if(node.depthLayer>0) role='inset';
      else if(vZone==='top'&&box.y<=subjectBounds.y+subjectBounds.height*0.18) role='top';
      else if(vZone==='bottom'&&(box.y+box.height)>=subjectBounds.y+subjectBounds.height*0.88) role='support';
      else if(node.index===0) role='body';
      return {
        ...node.item,
        points:pts,
        bounds:box,
        centroid:c,
        layout:{
          role,
          parentIndex:node.parentIndex,
          overlapParentIndex:node.overlapParentIndex,
          depthLayer:node.depthLayer,
          vZone,
          hZone,
          snappedX,
          connections:[],
          attachTo:node.parentIndex,
          symmetricPair:-1,
          proportionClass:node.depthLayer>0?'inset':role==='body'?'body':'part',
          seamSeated:false
        }
      };
    });

    // 7. 空间结构连接关系、微缝咬合与形态体积分类（消除 3D 旋转时的孤立悬空与比例塌陷）
    const subjectSpan=Math.max(subjectBounds.width,subjectBounds.height);
    const seamGapLimit=Math.max(20,Math.min(48,Math.round(subjectSpan*0.065)));
    const bodyRefArea=enriched[0]?.area||1;
    const rootIndices=[];
    for(let i=0;i<enriched.length;i++){
      if(enriched[i].layout.depthLayer===0) rootIndices.push(i);
    }

    // 7a. 识别左右镜像对称对（确保旋转多视角下左右部件同厚度、同深度）
    const symCenter=symmetryX!==null?symmetryX:subjectCx;
    for(let ri=0;ri<rootIndices.length;ri++){
      const i=rootIndices[ri];
      if(enriched[i].layout.symmetricPair>=0) continue;
      const a=enriched[i];
      if(Math.abs(a.centroid.x-symCenter)<=subjectBounds.width*0.06) continue;
      for(let rj=ri+1;rj<rootIndices.length;rj++){
        const j=rootIndices[rj];
        if(enriched[j].layout.symmetricPair>=0) continue;
        const b=enriched[j];
        const areaRatio=Math.min(a.area,b.area)/Math.max(1,Math.max(a.area,b.area));
        const sameRow=Math.abs(a.centroid.y-b.centroid.y)<=subjectBounds.height*0.10;
        const midX=(a.centroid.x+b.centroid.x)*0.5;
        if(areaRatio>=0.65&&sameRow&&Math.abs(midX-symCenter)<=subjectBounds.width*0.055){
          a.layout.symmetricPair=j;
          b.layout.symmetricPair=i;
          break;
        }
      }
    }

    // 7b. 结构邻接检测 + 接缝微缝温和咬合（仅对 <= 5px 描边级微缝做轻微端边贴合，严禁大跨度拉扯变形或跨件重叠）
    const extendFacingEdge=(item,axis,side,delta)=>{
      if(!Number.isFinite(delta)||Math.abs(delta)<0.5) return false;
      const b=item.bounds;
      const span=axis==='y'?b.height:b.width;
      if(span<18||Math.abs(delta)>Math.min(6,span*0.12)) return false;
      const band=Math.max(1.5,Math.min(span*0.12,4));
      const edge=axis==='y'?(side==='min'?b.y:b.y+b.height):(side==='min'?b.x:b.x+b.width);
      let moved=0;
      const nextPts=item.points.map(p=>{
        const coord=axis==='y'?p.y:p.x;
        if(Math.abs(coord-edge)<=band){
          moved++;
          if(axis==='y') return {x:p.x,y:Math.max(0,Math.min(height-1,Math.round((p.y+delta)*10)/10))};
          return {x:Math.max(0,Math.min(width-1,Math.round((p.x+delta)*10)/10)),y:p.y};
        }
        return p;
      });
      if(!moved) return false;
      item.points=nextPts;
      item.bounds=bounds(nextPts);
      item.centroid=centroidOf(nextPts);
      let s=0;
      for(let k=0;k<nextPts.length;k++){
        const p1=nextPts[k],p2=nextPts[(k+1)%nextPts.length];
        s+=p1.x*p2.y-p2.x*p1.y;
      }
      item.area=Math.max(1,Math.abs(s)*0.5);
      item.layout.seamSeated=true;
      return true;
    };

    const connections=[];
    for(let ri=0;ri<rootIndices.length;ri++){
      for(let rj=ri+1;rj<rootIndices.length;rj++){
        const i=rootIndices[ri],j=rootIndices[rj];
        const a=enriched[i],b=enriched[j];
        const ba=a.bounds,bb=b.bounds;
        const hOv=Math.min(ba.x+ba.width,bb.x+bb.width)-Math.max(ba.x,bb.x);
        const vOv=Math.min(ba.y+ba.height,bb.y+bb.height)-Math.max(ba.y,bb.y);
        const vGap=Math.max(bb.y-(ba.y+ba.height),ba.y-(bb.y+bb.height));
        const hGap=Math.max(bb.x-(ba.x+ba.width),ba.x-(bb.x+bb.width));
        const minW=Math.max(1,Math.min(ba.width,bb.width));
        const minH=Math.max(1,Math.min(ba.height,bb.height));
        // 遮挡使包围盒深度交叠，像素上已确认相接的支架与底座仍保留连接。
        const sharedJoint=meta[i].supportJoint&&meta[i].supportJoint===meta[j].supportJoint;
        const vertLinked=sharedJoint||(hOv>=minW*0.16&&vGap>=-14&&vGap<=seamGapLimit);
        const horizLinked=vOv>=minH*0.16&&hGap>=-14&&hGap<=seamGapLimit;
        if(!vertLinked&&!horizLinked) continue;
        a.layout.connections.push(j);
        b.layout.connections.push(i);
        connections.push({from:i,to:j,axis:vertLinked?'y':'x',gap:Math.round((vertLinked?vGap:hGap)*10)/10});
        // 仅在存在 <= 5px 描边厚度微缝时轻微闭合，避免拉长独立部件导致错位与重叠
        const gap=vertLinked?vGap:hGap;
        if(gap>0.5&&gap<=5){
          const seatOverlap=Math.min(1.5,gap*0.25);
          const moverIdx=a.area<=b.area?i:j;
          const targetIdx=moverIdx===i?j:i;
          const mover=enriched[moverIdx],target=enriched[targetIdx];
          if(vertLinked){
            const moverAbove=mover.centroid.y<target.centroid.y;
            const side=moverAbove?'max':'min';
            const delta=moverAbove?(gap+seatOverlap):-(gap+seatOverlap);
            extendFacingEdge(mover,'y',side,delta);
          }else{
            const moverLeft=mover.centroid.x<target.centroid.x;
            const side=moverLeft?'max':'min';
            const delta=moverLeft?(gap+seatOverlap):-(gap+seatOverlap);
            extendFacingEdge(mover,'x',side,delta);
          }
        }
      }
    }

    // 7c. 形态体积分类与主附着父件推导（优先判定横向宽扁底座 plinth 与宽顶盖 canopy，防止宽扁底座因小长宽比被误判为细杆 stem！）
    for(let i=0;i<enriched.length;i++){
      const item=enriched[i],lay=item.layout,b=item.bounds;
      const minDim=Math.min(b.width,b.height),maxDim=Math.max(1,Math.max(b.width,b.height));
      const aspect=minDim/maxDim;
      if(lay.depthLayer>0){
        lay.proportionClass='inset';
        lay.attachTo=lay.parentIndex;
      }else{
        const isWidePlinth=(lay.role==='support'||lay.vZone==='bottom')
          &&b.width>=b.height*1.45&&(b.y+b.height)>=subjectBounds.y+subjectBounds.height*0.82;
        const isWideCanopy=lay.role==='top'&&b.width>=b.height*1.22&&b.width>=subjectBounds.width*0.30;
        const isSlenderStem=aspect<=0.30&&item.area<bodyRefArea*0.55&&(b.height>=b.width*1.4||b.width<=subjectBounds.width*0.42);
        if(isWidePlinth){
          lay.proportionClass='plinth';
        }else if(isWideCanopy){
          lay.proportionClass='canopy';
        }else if(isSlenderStem){
          lay.proportionClass='stem';
        }else if(lay.role==='body'||(i===0&&item.area>=subjectBounds.width*subjectBounds.height*0.10)){
          lay.proportionClass='body';
        }else if(item.area<bodyRefArea*0.26){
          lay.proportionClass='protrusion';
        }else{
          lay.proportionClass='part';
        }
        // 为非主体根部件指定面积最大的已连接邻居作为主附着对象
        if(i>0&&lay.connections.length){
          let bestNb=-1,bestArea=-1;
          for(const nb of lay.connections){
            if(enriched[nb].area>bestArea){ bestArea=enriched[nb].area; bestNb=nb; }
          }
          lay.attachTo=bestNb;
        }
      }
    }

    return {
      parts:enriched,
      subjectBounds,
      symmetryX:symmetryX!==null?Math.round(symmetryX*10)/10:null,
      baselineY:baselineY!==null?Math.round(baselineY*10)/10:null,
      connections,
      hierarchy:enriched.map((p,i)=>({
        index:i,
        parentIndex:p.layout.parentIndex,
        overlapParentIndex:p.layout.overlapParentIndex,
        attachTo:p.layout.attachTo,
        depthLayer:p.layout.depthLayer,
        role:p.layout.role,
        proportionClass:p.layout.proportionClass,
        symmetricPair:p.layout.symmetricPair
      }))
    };
  }

  // 从带明暗/材质的三维渲染图中提取产品轮廓线并拆分部件（二维背景+Sobel护栏防漏白+NMS精准分件+双极性内嵌补全）
  function detectRenderParts(rgba,width,height,bg,{minPixels=24,minArea=200,maxParts=10,tolerance=2.4,granularity='standard',bgSpread=0,alphaBackground=false,analysisSize=460}={}){
    const ds=downsampleRgba(rgba,width,height,Math.max(240,Math.min(1080,Number(analysisSize)||460)));
    const sw=ds.width,sh=ds.height;
    const invX=width/sw,invY=height/sh;
    const sAreaScale=ds.scaleX*ds.scaleY;
    const sMinArea=Math.max(16,minArea*sAreaScale);
    const sMinPixels=Math.max(10,Math.round(minPixels*sAreaScale));
    const sMinDim=Math.max(2.5,6*Math.min(ds.scaleX,ds.scaleY));
    const [bgR,bgG,bgB]=bg;
    const n=sw*sh;

    // 预计算二维背景参考场（支持径向/斜向柔和渐变）与 3×3 Sobel 梯度护栏，防止泛洪穿透浅色产品边缘
    const smoothForBg=gaussianSmoothRgba(ds.rgba,sw,sh);
    const bgGrad=new Float32Array(n);
    for(let y=1;y<sh-1;y++){
      for(let x=1;x<sw-1;x++){
        const idx=y*sw+x;
        let maxG=0;
        for(let ch=0;ch<3;ch++){
          const tl=smoothForBg[(idx-sw-1)*4+ch],tc=smoothForBg[(idx-sw)*4+ch],tr=smoothForBg[(idx-sw+1)*4+ch];
          const ml=smoothForBg[(idx-1)*4+ch],mr=smoothForBg[(idx+1)*4+ch];
          const bl=smoothForBg[(idx+sw-1)*4+ch],bc=smoothForBg[(idx+sw)*4+ch],br=smoothForBg[(idx+sw+1)*4+ch];
          const gx=(-tl+tr-2*ml+2*mr-bl+br)/(4*255);
          const gy=(-tl-2*tc-tr+bl+2*bc+br)/(4*255);
          const g=Math.hypot(gx,gy);
          if(g>maxG) maxG=g;
        }
        bgGrad[idx]=maxG;
      }
    }
    const cornerRgb=(cx,cy)=>{
      const p=(cy*sw+cx)*4;
      return ds.rgba[p+3]>=90?[smoothForBg[p],smoothForBg[p+1],smoothForBg[p+2]]:[bgR,bgG,bgB];
    };
    const cTL=cornerRgb(0,0),cTR=cornerRgb(sw-1,0),cBL=cornerRgb(0,sh-1),cBR=cornerRgb(sw-1,sh-1);
    const rowBgModel=Array.from({length:sh},(_,y)=>{
      const lp=(y*sw)*4,rp=(y*sw+sw-1)*4;
      const lAlpha=ds.rgba[lp+3]>=90,rAlpha=ds.rgba[rp+3]>=90;
      const lr=lAlpha?smoothForBg[lp]:bgR,lg=lAlpha?smoothForBg[lp+1]:bgG,lb=lAlpha?smoothForBg[lp+2]:bgB;
      const rr=rAlpha?smoothForBg[rp]:bgR,rg0=rAlpha?smoothForBg[rp+1]:bgG,rb=rAlpha?smoothForBg[rp+2]:bgB;
      const diffLR=Math.max(Math.abs(lr-rr),Math.abs(lg-rg0),Math.abs(lb-rb));
      const diffLSeed=Math.max(Math.abs(lr-bgR),Math.abs(lg-bgG),Math.abs(lb-bgB));
      const diffRSeed=Math.max(Math.abs(rr-bgR),Math.abs(rg0-bgG),Math.abs(rb-bgB));
      const lerpCap=Math.max(68,Math.min(135,52+bgSpread*1.1));
      if(diffLR<=24&&diffLSeed<=42) return {mode:'flat',r:(lr+rr)*.5,g:(lg+rg0)*.5,b:(lb+rb)*.5};
      if(diffLSeed<=lerpCap&&diffRSeed<=lerpCap&&diffLR<=lerpCap+12) return {mode:'lerp',lr,lg,lb,rr,rg:rg0,rb};
      const ty=sh>1?y/(sh-1):0;
      return {
        mode:'lerp',
        lr:cTL[0]+(cBL[0]-cTL[0])*ty,lg:cTL[1]+(cBL[1]-cTL[1])*ty,lb:cTL[2]+(cBL[2]-cTL[2])*ty,
        rr:cTR[0]+(cBR[0]-cTR[0])*ty,rg:cTR[1]+(cBR[1]-cTR[1])*ty,rb:cTR[2]+(cBR[2]-cTR[2])*ty
      };
    });
    const bgAt=(x,y)=>{
      const m=rowBgModel[y];
      if(m.mode==='flat') return [m.r,m.g,m.b];
      const t=sw>1?x/(sw-1):0;
      return [m.lr+(m.rr-m.lr)*t,m.lg+(m.rg-m.lg)*t,m.lb+(m.rb-m.lb)*t];
    };
    // 洁净影棚背景收紧严格背景容差并加梯度护栏，彻底防止浅白/亮银金属产品的高光面与底座亮面被泛洪吃穿
    const strictBg=bgSpread<=4?8:bgSpread<=8?11:Math.min(18,Math.round(11+bgSpread*0.22));

    const isBg=new Uint8Array(n);
    const stack=[];
    const trySeed=idx=>{
      if(isBg[idx]) return;
      const p=idx*4;
      if(ds.rgba[p+3]<90){ isBg[idx]=1; stack.push(idx); return; }
      if(alphaBackground) return;
      const x=idx%sw,y=(idx-x)/sw;
      const [rr,rg0,rb]=bgAt(x,y);
      const r=ds.rgba[p],g=ds.rgba[p+1],b=ds.rgba[p+2];
      const diff=Math.max(Math.abs(r-rr),Math.abs(g-rg0),Math.abs(b-rb));
      const chroma=Math.max(r,g,b)-Math.min(r,g,b);
      // 支持影棚聚光灯/暗角渐变四边起种：四边无色平滑像素（低梯度、无色度）同样作为背景种子
      const innerIdx=Math.min(sh-2,Math.max(1,y))*sw+Math.min(sw-2,Math.max(1,x));
      const isSmoothVignetteBorder=bgSpread>=24&&chroma<=14&&bgGrad[innerIdx]<0.018&&diff<=Math.max(48,bgSpread*1.35);
      if(diff<=Math.max(strictBg,24)||isSmoothVignetteBorder){ isBg[idx]=1; stack.push(idx); }
    };
    for(let x=0;x<sw;x++){ trySeed(x); trySeed((sh-1)*sw+x); }
    for(let y=1;y<sh-1;y++){ trySeed(y*sw); trySeed(y*sw+sw-1); }
    while(stack.length){
      const idx=stack.pop();
      const x=idx%sw,y=(idx-x)/sw;
      const p0=idx*4;
      const a0=ds.rgba[p0+3];
      const r0=ds.rgba[p0],g0=ds.rgba[p0+1],b0=ds.rgba[p0+2];
      const push=nb=>{
        if(isBg[nb]) return;
        const p=nb*4;
        if(ds.rgba[p+3]<90){ isBg[nb]=1; stack.push(nb); return; }
        if(alphaBackground) return;
        const nx=nb%sw,ny=(nb-nx)/sw;
        const [rr,rg0,rb]=bgAt(nx,ny);
        const r=ds.rgba[p],g=ds.rgba[p+1],b=ds.rgba[p+2];
        const diffBg=Math.max(Math.abs(r-rr),Math.abs(g-rg0),Math.abs(b-rb));
        const diffStep=a0<90?diffBg:Math.max(Math.abs(r-r0),Math.abs(g-g0),Math.abs(b-b0));
        const chroma=Math.max(r,g,b)-Math.min(r,g,b);
        const bgChroma=Math.max(rr,rg0,rb)-Math.min(rr,rg0,rb);
        const chromaDiffBg=Math.hypot((r-g)-(rr-rg0),((r+g)*.5-b)-((rr+rg0)*.5-rb));
        const grad=bgGrad[nb];
        // 紧邻硬轮廓的背景会受到 Sobel 邻域影响。仅当色度吻合且原始像素连续时越过这圈光晕。
        const isStrictBg=(diffBg<=4&&diffStep<=5)
          ||(diffBg<=strictBg&&diffStep<=2&&chromaDiffBg<=4)
          ||(diffBg<=strictBg&&diffStep<=6&&chromaDiffBg<=9&&grad<0.014);
        const softBgCap=bgSpread>=24?Math.min(135,48+bgSpread*1.25):(bgSpread<=4?18:48);
        const brighterThanBg=(r+g+b)>(rr+rg0+rb)+10;
        const softGradCap=brighterThanBg?0.006:(bgSpread>=24?0.015:0.014);
        const softStepCap=brighterThanBg?3:(bgSpread>=24&&chroma<=14?7:7);
        // 纯色影棚背景（bgSpread <= 4）下，明显亮于背景的纯白顶面/浅色材质不得被当作柔光背景吃穿
        const isSoftBg=!(bgSpread<=4&&brighterThanBg)&&diffBg<=softBgCap&&diffStep<=softStepCap&&chromaDiffBg<=9&&grad<softGradCap&&(!brighterThanBg||chroma<=bgChroma+6);
        const neutral=chroma<=Math.max(bgSpread<=4?9:14,bgChroma+5);
        const darkening=rr+rg0+rb-r-g-b;
        const isSoftShadow=neutral&&diffBg<=82&&diffStep<=9&&chromaDiffBg<=(bgSpread<=4?5:8)&&grad<(bgSpread<=4?0.018:0.028)&&darkening>2;
        // 下半幅的浓投影沿渐变延伸。只从已经变暗的背景继续，遇到材质变化或硬边停止。
        const isGroundShadow=ny>=sh*.5&&neutral&&darkening>24&&rr+rg0+rb-r0-g0-b0>15
          &&diffBg<=135&&diffStep<=10&&chromaDiffBg<=11&&grad<0.08;
        if(isStrictBg||isSoftBg||isSoftShadow||isGroundShadow){ isBg[nb]=1; stack.push(nb); }
      };
      if(x>0) push(idx-1); if(x<sw-1) push(idx+1);
      if(y>0) push(idx-sw); if(y<sh-1) push(idx+sw);
    }

    const fg=new Uint8Array(n);
    // 透明底按不透明度保留前景，即使产品颜色接近白色。
    for(let i=0;i<n;i++) fg[i]=(alphaBackground?ds.rgba[i*4+3]<90:isBg[i])?0:1;
    // 清理前景微小噪点、远离主体的游离细条伪影（如画布边缘遗留的散落笔触），并填补主体内部孔洞
    const minSpeckle=Math.max(8,Math.floor(sMinPixels*.45));
    const fgComps=components(fg,sw,sh,1);
    const validFgComps=[];
    for(const comp of fgComps){
      if(comp.pixels.length<minSpeckle){ for(const idx of comp.pixels) fg[idx]=0; }
      else validFgComps.push(comp);
    }
    if(validFgComps.length>=2){
      validFgComps.sort((a,b)=>b.pixels.length-a.pixels.length);
      const mainComp=validFgComps[0];
      const cluster=[mainComp];
      const inCluster=new Set([0]);
      let cMinX=mainComp.minX,cMaxX=mainComp.maxX,cMinY=mainComp.minY,cMaxY=mainComp.maxY;
      const clusterGap=Math.max(18,Math.round(Math.max(sw,sh)*0.085));
      let grew=true;
      while(grew){
        grew=false;
        for(let i=1;i<validFgComps.length;i++){
          if(inCluster.has(i)) continue;
          const c=validFgComps[i];
          const dx=Math.max(0,c.minX-cMaxX,cMinX-c.maxX);
          const dy=Math.max(0,c.minY-cMaxY,cMinY-c.maxY);
          if(Math.hypot(dx,dy)<=clusterGap){
            inCluster.add(i); cluster.push(c);
            cMinX=Math.min(cMinX,c.minX); cMaxX=Math.max(cMaxX,c.maxX);
            cMinY=Math.min(cMinY,c.minY); cMaxY=Math.max(cMaxY,c.maxY);
            grew=true;
          }
        }
      }
      const clusterPixels=cluster.reduce((s,c)=>s+c.pixels.length,0);
      for(let i=1;i<validFgComps.length;i++){
        if(inCluster.has(i)) continue;
        const c=validFgComps[i];
        const cw=c.maxX-c.minX+1,ch=c.maxY-c.minY+1;
        const aspect=Math.max(cw,ch)/Math.max(1,Math.min(cw,ch));
        const isTinyStray=c.pixels.length<clusterPixels*0.015||(c.pixels.length<clusterPixels*0.04&&(aspect>=4.0||Math.min(cw,ch)<=10));
        if(isTinyStray) for(const idx of c.pixels) fg[idx]=0;
      }
    }
    const bgInv=new Uint8Array(n);
    for(let i=0;i<n;i++) bgInv[i]=fg[i]?0:1;
    const maxHole=Math.max(12,Math.floor(sMinArea*.35));
    for(const hole of components(bgInv,sw,sh,1)){
      if(hole.minX===0||hole.minY===0||hole.maxX===sw-1||hole.maxY===sh-1) continue;
      if(hole.pixels.length<=maxHole) for(const idx of hole.pixels) fg[idx]=1;
    }
    // 裁剪底部接触阴影细须（仅针对底部 12px 范围内、上方为空背景且无色贴近背景的薄影条，不伤及任何实心底座或支架）
    let rawMaxY=-1;
    for(let y=sh-1;y>=0&&rawMaxY<0;y--){
      for(let x=0;x<sw;x++) if(fg[y*sw+x]){ rawMaxY=y; break; }
    }
    // 从已判为背景的地面往上收回末端投影；遇到坚实平面、硬边、近黑实体或不同色度即停止。
    if(!alphaBackground&&rawMaxY>=12&&rawMaxY<sh-1){
      const trimTop=Math.max(1,rawMaxY-Math.round(sh*.045));
      for(let x=1;x<sw-1;x++){
        let y=rawMaxY;
        while(y>=trimTop&&!fg[y*sw+x]) y--;
        for(;y>=trimTop&&fg[y*sw+x];y--){
          const idx=y*sw+x,p=idx*4,below=p+sw*4;
          const [br,bg0,bb]=bgAt(x,y);
          const r=ds.rgba[p],g=ds.rgba[p+1],b=ds.rgba[p+2];
          const nextR=ds.rgba[below],nextG=ds.rgba[below+1],nextB=ds.rgba[below+2];
          const step=Math.max(Math.abs(r-nextR),Math.abs(g-nextG),Math.abs(b-nextB));
          const chroma=Math.max(r,g,b)-Math.min(r,g,b);
          const groundChroma=Math.max(br,bg0,bb)-Math.min(br,bg0,bb);
          const chromaGap=Math.hypot((r-g)-(br-bg0),((r+g)*.5-b)-((br+bg0)*.5-bb));
          const light=r+g+b,groundLight=br+bg0+bb;
          if(groundChroma<12||chroma<6||chromaGap>12||light>groundLight-16||light<120) break;
          if(step===0||step>30) break;
          fg[idx]=0;
        }
      }
    }
    if(!alphaBackground&&rawMaxY>=12){
      const bandTop=Math.max(1,rawMaxY-11);
      for(let x=0;x<sw;x++){
        if(fg[(bandTop-1)*sw+x]) continue;
        let run=0;
        for(let y=bandTop;y<=rawMaxY;y++) if(fg[y*sw+x]) run++;
        // 裁剪底部接触阴影细须与底沿黑影细边（既清上方全空的垂直影须，也清最底沿 5px 内极暗无色接触缝）
        if(run>0&&run<=9){
          let neutralShadow=true;
          for(let y=bandTop;y<=rawMaxY;y++){
            const idx=y*sw+x;
            if(!fg[idx]) continue;
            const p=idx*4;
            const r=ds.rgba[p],g=ds.rgba[p+1],b=ds.rgba[p+2];
            const chroma=Math.max(r,g,b)-Math.min(r,g,b);
            const [rr,rg0,rb]=bgAt(x,y);
            const diffBg=Math.max(Math.abs(r-rr),Math.abs(g-rg0),Math.abs(b-rb));
            if(chroma>14||diffBg>95){ neutralShadow=false; break; }
          }
          if(neutralShadow){
            for(let y=bandTop;y<=rawMaxY;y++) fg[y*sw+x]=0;
          }
        }
      }
    }
    // 仅在暗缝下方仍有渐变投影时剥离接地阴影。透明底和直接接触背景的薄黑脚垫保留原轮廓。
    const peelTop=new Int32Array(sw).fill(-1);
    const botBandLimit=rawMaxY-Math.max(24,Math.round(sh*0.13));
    const maxScanH=Math.max(18,Math.round(sh*0.06));
    for(let x=0;!alphaBackground&&x<sw;x++){
      let botY=-1;
      for(let y=sh-1;y>=0;y--) if(fg[y*sw+x]){ botY=y; break; }
      if(botY<8||botY<botBandLimit) continue;
      const [bgRx,bgGx,bgBx]=bgAt(x,botY);
      const bgLx=(0.299*bgRx+0.587*bgGx+0.114*bgBx)/255;
      let y=botY,skirtRun=0,darkRun=0;
      const yLimit=Math.max(0,botY-maxScanH);
      while(y>=yLimit&&fg[y*sw+x]){
        const p=(y*sw+x)*4;
        const r=ds.rgba[p],g=ds.rgba[p+1],b=ds.rgba[p+2];
        const lv=(0.299*r+0.587*g+0.114*b)/255;
        const ch=Math.max(r,g,b)-Math.min(r,g,b);
        if(ch>14) break;
        if(darkRun===0&&lv>=0.24&&lv<=bgLx+0.03&&skirtRun<16){ skirtRun++; y--; continue; }
        if(lv<0.30&&darkRun<7){ darkRun++; y--; continue; }
        break;
      }
      if(skirtRun>=2&&darkRun>=1&&darkRun<=7&&y>=0&&fg[y*sw+x]){
        const ap=(y*sw+x)*4;
        const aLum=(0.299*ds.rgba[ap]+0.587*ds.rgba[ap+1]+0.114*ds.rgba[ap+2])/255;
        if(aLum>=0.40) peelTop[x]=y;
      }
    }
    // 水平填充 1~6px 间隙并做 9px 窗口中值滤波，保证底边如刀切般圆滑无锯齿
    let peelCols=0;
    for(let x=0;x<sw;x++) if(peelTop[x]>=0) peelCols++;
    if(peelCols>=8){
      const smoothPeel=new Int32Array(sw).fill(-1);
      for(let x=0;x<sw;x++){
        const vals=[];
        for(let dx=-6;dx<=6;dx++){
          const xx=x+dx;
          if(xx>=0&&xx<sw&&peelTop[xx]>=0) vals.push(peelTop[xx]);
        }
        if(vals.length>=3){
          vals.sort((a,b)=>a-b);
          smoothPeel[x]=vals[vals.length>>1];
        }
      }
      // 线性插值填补 firstX..lastX 之间的所有内部断档，彻底消除底边锯齿方牙！
      let firstX=-1,lastX=-1;
      for(let x=0;x<sw;x++) if(smoothPeel[x]>=0){ if(firstX<0) firstX=x; lastX=x; }
      let prevX=-1;
      for(let x=firstX;x<=lastX;x++){
        if(smoothPeel[x]>=0){
          if(prevX>=0&&x-prevX>1){
            const y0=smoothPeel[prevX],y1=smoothPeel[x],span=x-prevX;
            for(let k=1;k<span;k++) smoothPeel[prevX+k]=Math.round(y0+(y1-y0)*k/span);
          }
          prevX=x;
        }
      }
      // 7 点滑动均值进一步抚平底弧
      const avgPeel=smoothPeel.slice();
      for(let x=firstX;x<=lastX;x++){
        let sum=0,cnt=0;
        for(let dx=-3;dx<=3;dx++){
          const xx=x+dx;
          if(xx>=firstX&&xx<=lastX&&smoothPeel[xx]>=0){ sum+=smoothPeel[xx]; cnt++; }
        }
        if(cnt) avgPeel[x]=Math.round(sum/cnt);
      }
      for(let x=firstX;x<=lastX;x++) smoothPeel[x]=avgPeel[x];

      const feather=Math.max(10,Math.round(sw*0.032));
      for(const [startX,dir] of [[firstX,-1],[lastX,1]]){
        if(startX<0) continue;
        const baseCut=smoothPeel[startX];
        for(let s=1;s<=feather;s++){
          const xx=startX+dir*s;
          if(xx<0||xx>=sw) break;
          let bY=-1;
          for(let y=sh-1;y>=0;y--) if(fg[y*sw+xx]){ bY=y; break; }
          if(bY<=baseCut) break;
          smoothPeel[xx]=Math.min(bY,baseCut+Math.floor(s*0.5));
        }
      }
      for(let x=0;x<sw;x++){
        const cutY=smoothPeel[x];
        if(cutY<0) continue;
        for(let y=sh-1;y>cutY;y--) fg[y*sw+x]=0;
      }
      // 清除底沿阴影剥离后遗留的微小孤立投影残片（如底座外侧 1.2% 以下的游离灰影块）
      const postPeelComps=components(fg,sw,sh,1);
      if(postPeelComps.length>=2){
        postPeelComps.sort((a,b)=>b.pixels.length-a.pixels.length);
        const mainPx=postPeelComps[0].pixels.length;
        for(let ci=1;ci<postPeelComps.length;ci++){
          const c=postPeelComps[ci];
          if(c.pixels.length<mainPx*0.012&&c.maxY>=botBandLimit){
            for(const idx of c.pixels) fg[idx]=0;
          }
        }
      }
    }
    // 剔除外轮廓上伸出的极细中性灰柔影毛须（宽 <= 4px 且接近背景色，绝不伤及细长实心支架或深色线条）
    const fgOpened2=openMask(fg,sw,sh,2);
    const whiskerMask=new Uint8Array(n);
    let whiskerCnt=0;
    for(let i=0;i<n;i++) if(fg[i]&&!fgOpened2[i]){ whiskerMask[i]=1; whiskerCnt++; }
    if(whiskerCnt>0){
      const maxWhiskerPx=Math.max(40,Math.round(sMinArea*1.4));
      for(const wComp of components(whiskerMask,sw,sh,1)){
        if(wComp.pixels.length>maxWhiskerPx) continue;
        const ww=wComp.maxX-wComp.minX+1,wh=wComp.maxY-wComp.minY+1;
        // 仅清理细尖突刺（细长或极小碎片），保留大段细长支架
        if(Math.min(ww,wh)>8&&wComp.pixels.length>maxWhiskerPx*0.5) continue;
        let diffSum=0,chSum=0;
        for(const idx of wComp.pixels){
          const x=idx%sw,y=(idx-x)/sw,p=idx*4;
          const r=ds.rgba[p],g=ds.rgba[p+1],b=ds.rgba[p+2];
          const [rr,rg0,rb]=bgAt(x,y);
          diffSum+=Math.max(Math.abs(r-rr),Math.abs(g-rg0),Math.abs(b-rb));
          chSum+=Math.max(r,g,b)-Math.min(r,g,b);
        }
        const mDiff=diffSum/wComp.pixels.length,mCh=chSum/wComp.pixels.length;
        if(mDiff<=44&&mCh<=14){
          for(const idx of wComp.pixels) fg[idx]=0;
        }
      }
    }

    // 轮廓追踪返回像素下标，画布坐标落在对应像素的中心。原图和降采样图使用同一坐标系。
    const mapCoord=(v,inv,maxVal)=>Math.min(maxVal,Math.max(0,Math.round((v+0.5)*inv*10)/10));
    const rescale=list=>list.map(item=>{
      const points=item.points.map(pt=>({
        x:mapCoord(pt.x,invX,width-1),
        y:mapCoord(pt.y,invY,height-1)
      }));
      return {points,area:area(points),bounds:bounds(points),centroid:centroidOf(points),pixels:Math.round(item.pixels*invX*invY),supportJoint:item.supportJoint};
    }).filter(item=>item.area>=minArea);

    // 仅当深色/亮色区域与周围前景之间存在真实锐利边界（而非球面/柱面平滑明暗过渡）时才作为独立部件补检
    const hasSharpInternalEdge=(comp,darkMask,minGrad=0.055)=>{
      let sum=0,cnt=0;
      for(const idx of comp.pixels){
        const x=idx%sw,y=(idx-x)/sw;
        const touchesLightFg=(x>0&&fg[idx-1]&&!darkMask[idx-1])
          ||(x<sw-1&&fg[idx+1]&&!darkMask[idx+1])
          ||(y>0&&fg[idx-sw]&&!darkMask[idx-sw])
          ||(y<sh-1&&fg[idx+sw]&&!darkMask[idx+sw]);
        if(touchesLightFg){ sum+=bgGrad[idx]; cnt++; }
      }
      return cnt===0||sum/cnt>=minGrad;
    };

    // 过滤被产品围住的背景透孔（如穿孔内露出的纯白影棚背景）与底部封闭软阴影（如车底双轮间接地阴影）
    // 严格保护被深色/高对比边框完整包裹的亮色实体内嵌件（如暗凹槽/镜头筒内的亮白圆形镜片或发光透镜）！
    let fgMinY=sh,fgMaxY=-1,fgTotalCnt=0;
    for(let y=0;y<sh;y++){
      for(let x=0;x<sw;x++){
        if(fg[y*sw+x]){ fgTotalCnt++; if(y<fgMinY)fgMinY=y; if(y>fgMaxY)fgMaxY=y; }
      }
    }
    const fgSpanH=Math.max(1,fgMaxY-fgMinY+1);
    const bgLumRef=(0.299*bgR+0.587*bgG+0.114*bgB)/255;
    const isBrightInsetInDarkRing=(part,mLum,mDiffBg,mLumStd)=>{
      const b=part.bounds;
      if(part.area>fgTotalCnt*0.12) return false;
      const aspect=Math.max(b.width,b.height)/Math.max(1,Math.min(b.width,b.height));
      const sol=part.area/Math.max(1,b.width*b.height);
      if(aspect>2.2||sol<0.58) return false;
      if(mDiffBg<3&&mLumStd<0.008) return false;
      const pad=3;
      const rx0=Math.max(0,Math.floor(b.x)-pad),rx1=Math.min(sw-1,Math.ceil(b.x+b.width)+pad);
      const ry0=Math.max(0,Math.floor(b.y)-pad),ry1=Math.min(sh-1,Math.ceil(b.y+b.height)+pad);
      let ringTot=0,ringFg=0,ringLumSum=0;
      const step=Math.max(1,Math.floor(Math.sqrt(Math.max(1,(rx1-rx0+1)*(ry1-ry0+1))/220)));
      for(let y=ry0;y<=ry1;y+=step){
        for(let x=rx0;x<=rx1;x+=step){
          if(pointInPolygon({x,y},part.points)) continue;
          const nearBox=x>=b.x-pad&&x<=b.x+b.width+pad&&y>=b.y-pad&&y<=b.y+b.height+pad;
          if(!nearBox) continue;
          ringTot++;
          const idx=y*sw+x;
          if(fg[idx]){
            ringFg++;
            const p=idx*4;
            ringLumSum+=(0.299*ds.rgba[p]+0.587*ds.rgba[p+1]+0.114*ds.rgba[p+2])/255;
          }
        }
      }
      if(ringTot<6||ringFg/ringTot<0.85) return false;
      const ringMeanLum=ringLumSum/Math.max(1,ringFg);
      return ringMeanLum<=mLum-0.14&&ringMeanLum<=bgLumRef-0.12;
    };
    const isShadowOrBgPocket=part=>{
      // 已沿结构边缘确认接缝的支架与底座，即使缩小后接近背景亮度也应保留。
      if(alphaBackground||part.supportJoint) return false;
      const b=part.bounds;
      const inset=(b.width>=10&&b.height>=10)?2:0;
      const x0=Math.max(0,Math.floor(b.x)+inset),x1=Math.min(sw-1,Math.ceil(b.x+b.width)-inset);
      const y0=Math.max(0,Math.floor(b.y)+inset),y1=Math.min(sh-1,Math.ceil(b.y+b.height)-inset);
      let cnt=0,rSum=0,gSum=0,bSum=0,gradSum=0,bgLike=0,lumSum=0,lumSq=0;
      const step=Math.max(1,Math.floor(Math.sqrt(Math.max(1,(x1-x0+1)*(y1-y0+1))/160)));
      for(let y=y0;y<=y1;y+=step){
        for(let x=x0;x<=x1;x+=step){
          if(!pointInPolygon({x,y},part.points)) continue;
          const idx=y*sw+x,p=idx*4;
          const r=ds.rgba[p],g=ds.rgba[p+1],bl=ds.rgba[p+2];
          const lv=(0.299*r+0.587*g+0.114*bl)/255;
          rSum+=r; gSum+=g; bSum+=bl; gradSum+=bgGrad[idx]; lumSum+=lv; lumSq+=lv*lv; cnt++;
          const [rr,rg0,rb]=bgAt(x,y);
          if(Math.max(Math.abs(r-rr),Math.abs(g-rg0),Math.abs(bl-rb))<=20) bgLike++;
        }
      }
      if(cnt<4) return false;
      const mr=rSum/cnt,mg=gSum/cnt,mb=bSum/cnt,mGrad=gradSum/cnt;
      const mLum=lumSum/cnt,mLumStd=Math.sqrt(Math.max(0,lumSq/cnt-mLum*mLum));
      const mChroma=Math.max(mr,mg,mb)-Math.min(mr,mg,mb);
      const mDiffBg=Math.max(Math.abs(mr-bgR),Math.abs(mg-bgG),Math.abs(mb-bgB));
      // 1) 封闭背景透孔：几乎与影棚背景同色且内部平滑无纹理（但被深色边框完整包裹的紧凑亮色内嵌件例外！）
      if(bgLike/cnt>=0.72&&mDiffBg<=18&&mChroma<=10&&mGrad<0.032){
        if(isBrightInsetInDarkRing(part,mLum,mDiffBg,mLumStd)) return false;
        return true;
      }
      // 1b) 紧贴画幅四边的无色平滑影棚光晕残块（如聚光灯核心亮斑贴边未被泛洪时，无色度且内部零纹理）
      const hugsBorder=b.x<=2||b.y<=2||b.x+b.width>=sw-2||b.y+b.height>=sh-2;
      if(hugsBorder&&mChroma<=14&&mGrad<0.018&&(b.width>=sw*0.18||b.height>=sh*0.18)) return true;
      // 2) 底部封闭柔和接地阴影（如车底双轮间无色平滑浅灰影）或底部扁平接触投影细条；
      //    具有真实 3D 明暗折面方差（mLumStd >= 0.045）的亮银/浅灰实体底座绝不误判为接地阴影！
      const atBottom=(b.y+b.height)>=fgMaxY-Math.max(5,Math.round(fgSpanH*0.055))&&b.y>=fgMinY+fgSpanH*0.48;
      const isFlatBottomStrip=atBottom&&b.height<=fgSpanH*0.14&&(b.width>=b.height*2.2||part.area<=fgTotalCnt*0.015);
      const maxShadowDiff=isFlatBottomStrip?76:58;
      if(atBottom&&mLumStd<0.045&&mChroma<=10&&mGrad<(isFlatBottomStrip?0.065:0.024)&&mDiffBg<=maxShadowDiff&&(mr+mg+mb)<(bgR+bgG+bgB)){
        if(mr>bgR-maxShadowDiff&&mg>bgG-maxShadowDiff&&mb>bgB-maxShadowDiff) return true;
      }
      // 3) 底座最底沿外侧极小低实心度中性灰阴影月牙碎块（如右底弧外侧 < 1% 面积的接触影残条，不影响实心深色车轮/脚垫）
      const pSol=part.area/Math.max(1,b.width*b.height);
      if(b.y>=fgMinY+fgSpanH*0.78&&part.area<=fgTotalCnt*0.010&&pSol<0.50&&mChroma<=12&&mDiffBg<=95&&(mr+mg+mb)<(bgR+bgG+bgB)) return true;
      return false;
    };

    // 优先：识别内部轮廓线与分件接缝，把产品拆成多个无缝独立部件
    const splitRaw=splitForegroundByContours(ds.rgba,sw,sh,fg,{
      minArea:sMinArea,maxParts,tolerance:Math.max(1.2,tolerance*ds.scale),granularity,minDim:sMinDim
    }).filter(p=>!isShadowOrBgPocket(p));
    const split=rescale(splitRaw);
    if(split.length>=2){
      // 补检显著深色/高对比内嵌部件（如大车身内未触边的小表盘/车窗/轮胎），避免遗漏且不产生重复碎块
      const extras=[];
      let fgLums=[];
      for(let i=0;i<n;i+=2) if(fg[i]){
        const p=i*4;
        fgLums.push((0.299*ds.rgba[p]+0.587*ds.rgba[p+1]+0.114*ds.rgba[p+2])/255);
      }
      if(fgLums.length>40){
        fgLums.sort((a,b)=>a-b);
        const medianLum=fgLums[Math.floor(fgLums.length*.55)]??0.65;
        const darkThresh=Math.min(0.32,Math.max(0.14,medianLum-0.28));
        const darkMask=new Uint8Array(n);
        for(let i=0;i<n;i++){
          if(!fg[i]) continue;
          const p=i*4;
          const lum=(0.299*ds.rgba[p]+0.587*ds.rgba[p+1]+0.114*ds.rgba[p+2])/255;
          if(lum<darkThresh) darkMask[i]=1;
        }
        const totalFgArea=split.reduce((s,item)=>s+item.area,0);
        const overlapSmall=(a,b)=>{
          const x0=Math.max(a.x,b.x),y0=Math.max(a.y,b.y);
          const x1=Math.min(a.x+a.width,b.x+b.width),y1=Math.min(a.y+a.height,b.y+b.height);
          if(x1<=x0||y1<=y0) return 0;
          return ((x1-x0)*(y1-y0))/Math.max(1,Math.min(a.width*a.height,b.width*b.height));
        };
        for(const comp of components(darkMask,sw,sh,Math.max(sMinPixels,Math.floor(sMinArea*.55)))){
          if(!hasSharpInternalEdge(comp,darkMask)) continue;
          const sub=contour(comp,sw,sh,Math.max(1.2,tolerance*ds.scale),sMinArea,sMinDim);
          if(!sub) continue;
          // 深色描边线网络（马克笔/线稿勾边）与极薄阴影缝隙/底座接地暗带过滤：实心率或包围盒紧凑度过低、有效厚度极薄时直接跳过！
          if(comp.pixels.length<sub.area*0.5) continue;
          const sb=sub.bounds;
          const sBoxSol=sub.area/Math.max(1,sb.width*sb.height);
          let subPerim=0;
          for(let pi=0;pi<sub.points.length;pi++){
            const a=sub.points[pi],b=sub.points[(pi+1)%sub.points.length];
            subPerim+=Math.hypot(b.x-a.x,b.y-a.y);
          }
          const subEffThick=(2*sub.area)/Math.max(1,subPerim);
          if(sBoxSol<0.32||subEffThick<4.2) continue;
          if((sb.y+sb.height)>=fgMaxY-6&&sb.width>=sb.height*3.2&&subEffThick<7.5) continue;
          const scaledSub=rescale([sub])[0];
          if(!scaledSub||scaledSub.area>totalFgArea*.45) continue;
          const existingAll=[...split,...extras];
          const maxIou=existingAll.reduce((m,existing)=>Math.max(m,boxIou(existing.bounds,scaledSub.bounds)),0);
          if(maxIou>=0.52) continue;
          const wrapsExisting=existingAll.some(existing=>boxContainment(existing.bounds,scaledSub.bounds)>=0.72);
          if(wrapsExisting) continue;
          // 仅允许嵌入「大型主容器部件」内部，且不得与其余已拆出小部件产生跨件/内部阴影重影交叠
          const host=split.find(existing=>existing.area>=totalFgArea*0.20&&scaledSub.area<=existing.area*0.42
            &&boxContainment(scaledSub.bounds,existing.bounds)>=0.84&&pointInPolygon(scaledSub.centroid,existing.points));
          const hitsOther=existingAll.some(existing=>existing!==host&&(overlapSmall(existing.bounds,scaledSub.bounds)>=0.22||boxIou(existing.bounds,scaledSub.bounds)>=0.18));
          if(hitsOther) continue;
          if(host||maxIou<0.15) extras.push(scaledSub);
        }
        // 双极性补检：找回被深色凹槽/暗色镜头筒（或已内嵌于主机体内的独立凹腔宿主）四面包裹的高亮紧凑圆形镜片/发光孔
        for(const hostRaw of splitRaw){
          const hb=hostRaw.bounds;
          if(hostRaw.area<sMinArea*2.2||hb.width<14||hb.height<14) continue;
          const hx0=Math.max(1,Math.floor(hb.x)),hx1=Math.min(sw-2,Math.ceil(hb.x+hb.width));
          const hy0=Math.max(1,Math.floor(hb.y)),hy1=Math.min(sh-2,Math.ceil(hb.y+hb.height));
          const isInsetHost=splitRaw.some(other=>other!==hostRaw&&other.area>hostRaw.area*1.8&&boxContainment(hb,other.bounds)>=0.80&&pointInPolygon(hostRaw.centroid,other.points));
          const hLums=[];
          for(let y=hy0;y<=hy1;y+=2) for(let x=hx0;x<=hx1;x+=2){
            if(!pointInPolygon({x,y},hostRaw.points)) continue;
            const p=(y*sw+x)*4;
            hLums.push((0.299*ds.rgba[p]+0.587*ds.rgba[p+1]+0.114*ds.rgba[p+2])/255);
          }
          if(hLums.length<12) continue;
          hLums.sort((a,b)=>a-b);
          const hostMedLum=hLums[Math.floor(hLums.length*0.45)];
          const maxHostLum=isInsetHost?0.74:0.48;
          if(hostMedLum>maxHostLum) continue;
          const p70=hLums[Math.floor(hLums.length*0.70)]||hostMedLum;
          const p94=hLums[Math.floor(hLums.length*0.94)]||hostMedLum;
          const cuts=isInsetHost
            ? [Math.min(0.88,(p70+p94)*0.51),Math.min(0.88,Math.max(hostMedLum+0.10,hLums[Math.floor(hLums.length*0.76)]||0.76)),Math.min(0.88,hostMedLum+0.10)]
            : [Math.min(0.88,hostMedLum+0.24)];
          let foundBrightInHost=false;
          for(const brightCut of cuts){
            if(foundBrightInHost) break;
            const bMask=new Uint8Array(n);
            let bCnt=0;
            for(let y=hy0+2;y<hy1-1;y++) for(let x=hx0+2;x<hx1-1;x++){
              const idx=y*sw+x;
              if(!fg[idx]||!pointInPolygon({x,y},hostRaw.points)) continue;
              const p=idx*4;
              const lv=(0.299*ds.rgba[p]+0.587*ds.rgba[p+1]+0.114*ds.rgba[p+2])/255;
              if(lv>=brightCut){ bMask[idx]=1; bCnt++; }
            }
            if(bCnt<Math.max(sMinPixels,Math.floor(sMinArea*0.45))) continue;
            for(const comp of components(bMask,sw,sh,Math.max(sMinPixels,Math.floor(sMinArea*0.45)))){
              // 圆角外壳的高光也可能落在包围盒内，贴着真实外轮廓的亮斑不属于内嵌件。
              if(comp.pixels.some(i=>!fg[i-1]||!fg[i+1]||!fg[i-sw]||!fg[i+sw])) continue;
              if(!hasSharpInternalEdge(comp,bMask,isInsetHost?0.026:0.050)) continue;
              const margin=isInsetHost?Math.max(3,Math.round(Math.min(hb.width,hb.height)*0.08)):2;
              if(comp.minX<=hx0+margin||comp.maxX>=hx1-margin||comp.minY<=hy0+margin||comp.maxY>=hy1-margin) continue;
              const cw=comp.maxX-comp.minX+1,ch=comp.maxY-comp.minY+1;
              const cAspect=Math.max(cw,ch)/Math.max(1,Math.min(cw,ch));
              const cSol=comp.pixels.length/Math.max(1,cw*ch);
              if(cAspect>(isInsetHost?1.8:2.4)||cSol<(isInsetHost?0.64:0.55)) continue;
              const sub=contour(comp,sw,sh,Math.max(1.2,tolerance*ds.scale),sMinArea*0.5,sMinDim);
              if(!sub||comp.pixels.length<sub.area*0.58) continue;
              const scaledSub=rescale([sub])[0];
              if(!scaledSub) continue;
              const existingAll=[...split,...extras];
              if(existingAll.some(ex=>boxIou(ex.bounds,scaledSub.bounds)>=0.48)) continue;
              const hostScaled=split.find(ex=>boxContainment(scaledSub.bounds,ex.bounds)>=0.80&&scaledSub.area<=ex.area*0.48&&pointInPolygon(scaledSub.centroid,ex.points));
              if(hostScaled){ extras.push(scaledSub); foundBrightInHost=true; }
            }
          }
        }
      }
      const combined=[...split,...extras];
      return combined.sort((a,b)=>b.area-a.area).slice(0,maxParts);
    }

    // 兜底：无明显内部接缝时，提取主体外轮廓 + 几何凹颈拆解（解决单色/同材质接触重叠部件如纯白油泥台灯、叠合双件）+ 深色独立部件
    const found=[];
    const mainComps=components(fg,sw,sh,Math.max(sMinPixels,Math.floor(sMinArea*.6)));
    let fgLums=[];
    for(const comp of mainComps){
      for(let i=0;i<comp.pixels.length;i+=2){
        const p=comp.pixels[i]*4;
        fgLums.push((0.299*ds.rgba[p]+0.587*ds.rgba[p+1]+0.114*ds.rgba[p+2])/255);
      }
      // 递归尝试凹颈/反凹缺口拆分，把无色差粘连的多部件拆回独立轮廓
      const queue=[{c:comp,depth:0}];
      const splitPieces=[];
      while(queue.length){
        const {c,depth}=queue.shift();
        if(depth<3&&c.pixels.length>=sMinArea*2.0){
          const cut=splitByConcaveNeck(c,sw,sh,Math.max(sMinPixels,Math.floor(sMinArea*0.55)),true);
          if(cut&&cut.length>=2){
            for(const p of cut) queue.push({c:p,depth:depth+1});
            continue;
          }
        }
        splitPieces.push(c);
      }
      for(const piece of splitPieces){
        // 单体曲线在高容差下会被近似成内接多边形，限制弦到原始边缘的距离。
        const edgeTolerance=Math.max(.9,Math.min(1.2,tolerance*ds.scale));
        const out=contour(piece,sw,sh,edgeTolerance,sMinArea,sMinDim);
        if(out&&!isShadowOrBgPocket(out)) found.push(out);
      }
    }
    if(!found.length) return [];
    fgLums.sort((a,b)=>a-b);
    const medianLum=fgLums[Math.floor(fgLums.length*.55)]??0.65;
    const darkThresh=Math.min(0.38,Math.max(0.18,medianLum-0.22));
    const darkMask=new Uint8Array(n);
    for(let i=0;i<n;i++){
      if(!fg[i]) continue;
      const p=i*4;
      const lum=(0.299*ds.rgba[p]+0.587*ds.rgba[p+1]+0.114*ds.rgba[p+2])/255;
      if(lum<darkThresh) darkMask[i]=1;
    }
    const mainArea=found[0].area;
    // 深色补检应有产品内部的真实分界。排除外沿抗锯齿像素，防止球体背光面借用外轮廓的强梯度。
    const hasDarkBoundary=comp=>{
      let samples=0,sharp=0;
      const light=i=>.299*ds.rgba[i*4]+.587*ds.rgba[i*4+1]+.114*ds.rgba[i*4+2];
      for(const i of comp.pixels){
        const x=i%sw;
        if(x<3||x>=sw-3||!fg[i-3]||!fg[i+3]||!fg[i-3*sw]||!fg[i+3*sw]) continue;
        for(const step of [-1,1,-sw,sw]){
          if(!fg[i+step]||darkMask[i+step]) continue;
          samples++;
          const jump=light(i+step)-light(i);
          const span=Math.abs(light(i+3*step)-light(i-2*step));
          if(jump>Math.max(7,span*.38)) sharp++;
        }
      }
      return samples<6||sharp>=samples*.18;
    };
    for(const comp of components(darkMask,sw,sh,Math.max(sMinPixels,Math.floor(sMinArea*.5)))){
      if(comp.pixels.length>mainArea*.65) continue;
      if(!hasSharpInternalEdge(comp,darkMask)||!hasDarkBoundary(comp)) continue;
      const sub=contour(comp,sw,sh,Math.max(1.2,tolerance*ds.scale),sMinArea,sMinDim);
      if(sub&&sub.area<mainArea*.65&&comp.pixels.length>=sub.area*0.5) found.push(sub);
    }
    return dedupeParts(rescale(found)).sort((a,b)=>b.area-a.area).slice(0,maxParts);
  }

  // 草图造型实时辅助 · 上传图片稳定轮廓与造型线条提取器（纯像素确定性管线，零帧间抖动）：
  // 1) 自动区分已有线稿与实拍/渲染图（含浅白/哑光黑产品）；
  // 2) 实拍/渲染图走「高斯去噪 → 多通道+拮抗色 Sobel + 折痕谷值 → 4方向 NMS → 自适应双阈值滞后追踪 → 散点剔除」；
  // 3) 支持 both:true 单遍同时产出白底控形线稿（rgba）与自适应明暗对比透明叠层（overlayRgba），减半计算延迟；
  // 4) 透明叠层在浅色区域绘制深靛蓝线条、在暗色区域绘制浅冰青线条，确保深色/浅色上传图轮廓均清晰可见。
  function extractStructureLines(rgba,width,height,options={}){
    const detail=options.detail||'balanced';
    const transparent=options.transparent===true;
    const both=options.both===true;
    const reinforce=options.reinforce!==false;
    const n=width*height;
    const mode=detectImageMode(rgba,width,height);
    const out=new Uint8ClampedArray(n*4);
    const overlayOut=both?new Uint8ClampedArray(n*4):null;
    const mask=new Uint8Array(n);

    const paintOverlayPixel=(buf,p,s,srcLum)=>{
      if(s<=0){ buf[p]=0; buf[p+1]=0; buf[p+2]=0; buf[p+3]=0; return; }
      if(srcLum<0.44){
        // 深色产品表面使用高对比冰青结构线，避免暗底不可见
        buf[p]=124; buf[p+1]=224; buf[p+2]=255; buf[p+3]=Math.round(240*s);
      }else{
        buf[p]=24; buf[p+1]=34; buf[p+2]=78; buf[p+3]=Math.round(235*s);
      }
    };

    if(!mode.shaded){
      // 线稿图：采用背景自适应 + 局部对比度双阈值滞后提线，完整保留淡灰主线条、过滤纸面柔影与离散噪点，不产生双边缘
      const [bgR,bgG,bgB]=mode.bg||[255,255,255];
      const bgLum=(0.299*bgR+0.587*bgG+0.114*bgB)/255;
      const lum=new Float32Array(n);
      const dark=new Float32Array(n);
      const darkSamples=[];
      for(let i=0;i<n;i++){
        const p=i*4;
        const a=rgba[p+3]/255;
        const r=(rgba[p]*a+bgR*(1-a))/255;
        const g=(rgba[p+1]*a+bgG*(1-a))/255;
        const b=(rgba[p+2]*a+bgB*(1-a))/255;
        const l=0.299*r+0.587*g+0.114*b;
        lum[i]=l;
        const d=Math.max(0,bgLum-l);
        dark[i]=d;
        if(d>0.06) darkSamples.push(d);
      }
      if(darkSamples.length>=16){
        darkSamples.sort((a,b)=>a-b);
        const p80=darkSamples[Math.floor(darkSamples.length*0.80)]||0.35;
        const strongTh=detail==='clean'
          ? Math.max(0.22,Math.min(0.46,p80*0.72))
          : detail==='detailed'
            ? Math.max(0.12,Math.min(0.32,p80*0.42))
            : Math.max(0.16,Math.min(0.38,p80*0.56));
        const weakTh=Math.max(0.07,strongTh*0.46);
        const rawMask=new Uint8Array(n);
        const stack=[];
        for(let i=0;i<n;i++){
          if(dark[i]>=strongTh){ rawMask[i]=1; stack.push(i); }
        }
        while(stack.length){
          const idx=stack.pop();
          const x=idx%width,y=(idx-x)/width;
          for(let dy=-1;dy<=1;dy++) for(let dx=-1;dx<=1;dx++){
            if(!dx&&!dy) continue;
            const nx=x+dx,ny=y+dy;
            if(nx<0||ny<0||nx>=width||ny>=height) continue;
            const nb=ny*width+nx;
            if(!rawMask[nb]&&dark[nb]>=weakTh){ rawMask[nb]=1; stack.push(nb); }
          }
        }
        const minSpeckle=Math.max(3,Math.round(Math.min(width,height)*0.006));
        const keptComps=components(rawMask,width,height,minSpeckle);
        let linePixels=0;
        for(const comp of keptComps){
          for(const idx of comp.pixels){ mask[idx]=1; linePixels++; }
        }
        if(linePixels>=16){
          for(let i=0;i<n;i++){
            const p=i*4;
            const srcLum=lum[i];
            if(mask[i]){
              const s=Math.min(1,Math.max(0.55,dark[i]/Math.max(0.18,strongTh)));
              const ink=Math.max(12,Math.min(92,Math.round((1-s)*105+srcLum*36)));
              if(transparent&&!both){
                paintOverlayPixel(out,p,s,srcLum);
              }else{
                out[p]=ink; out[p+1]=ink; out[p+2]=ink+6; out[p+3]=255;
                if(overlayOut) paintOverlayPixel(overlayOut,p,s,srcLum);
              }
            }else if(transparent&&!both){
              out[p]=0; out[p+1]=0; out[p+2]=0; out[p+3]=0;
            }else{
              out[p]=255; out[p+1]=255; out[p+2]=255; out[p+3]=255;
              if(overlayOut){ overlayOut[p]=0; overlayOut[p+1]=0; overlayOut[p+2]=0; overlayOut[p+3]=0; }
            }
          }
          return {rgba:out,overlayRgba:overlayOut,mask,isLineArt:true,linePixels,edgeCoverage:n?linePixels/n:0,componentCount:keptComps.length,width,height};
        }
      }
      // 低对比度图若二值化几乎无像素，自动回落到梯度轮廓提取管线，防止产出空白图
      mask.fill(0);
    }

    // 实拍/渲染图：轻度高斯平滑抑制照片纹理/JPEG 抖动（大图双轮、中小图单轮以保浅色低对比轮廓锐度）
    let smooth=gaussianSmoothRgba(rgba,width,height);
    if(Math.max(width,height)>=512) smooth=gaussianSmoothRgba(smooth,width,height);

    const lum=new Float32Array(n),rg=new Float32Array(n),yb=new Float32Array(n);
    for(let i=0;i<n;i++){
      const p=i*4;
      const a=smooth[p+3]/255;
      // 透明区按白底混合，保证 PNG 透明主体外轮廓可被准确抓出
      const r=(smooth[p]*a+255*(1-a))/255;
      const g=(smooth[p+1]*a+255*(1-a))/255;
      const b=(smooth[p+2]*a+255*(1-a))/255;
      lum[i]=0.299*r+0.587*g+0.114*b;
      rg[i]=r-g;
      yb[i]=(r+g)*.5-b;
    }

    const gradMag=new Float32Array(n),gradGx=new Float32Array(n),gradGy=new Float32Array(n);
    const valleyMap=new Float32Array(n);
    const sobelAt=(arr,x,y)=>{
      const gx=(-arr[(y-1)*width+x-1]+arr[(y-1)*width+x+1]-2*arr[y*width+x-1]+2*arr[y*width+x+1]-arr[(y+1)*width+x-1]+arr[(y+1)*width+x+1])*.25;
      const gy=(-arr[(y-1)*width+x-1]-2*arr[(y-1)*width+x]-arr[(y-1)*width+x+1]+arr[(y+1)*width+x-1]+2*arr[(y+1)*width+x]+arr[(y+1)*width+x+1])*.25;
      return [gx,gy,Math.hypot(gx,gy)];
    };
    for(let y=1;y<height-1;y++){
      for(let x=1;x<width-1;x++){
        const idx=y*width+x;
        const [lgx,lgy,lm]=sobelAt(lum,x,y);
        let bestMag=lm,bestGx=lgx,bestGy=lgy;
        for(const [arr,w] of [[rg,.92],[yb,.92]]){
          const [cgx,cgy,cm]=sobelAt(arr,x,y);
          if(cm*w>bestMag){ bestMag=cm*w; bestGx=cgx; bestGy=cgy; }
        }
        gradMag[idx]=bestMag;
        gradGx[idx]=bestGx;
        gradGy[idx]=bestGy;
        const avg3=(lum[idx-width-1]+lum[idx-width]+lum[idx-width+1]+lum[idx-1]+lum[idx+1]+lum[idx+width-1]+lum[idx+width]+lum[idx+width+1])/8;
        valleyMap[idx]=Math.max(0,avg3-lum[idx])*2.4;
      }
    }
    const nms=nonMaxSuppress(gradMag,gradGx,gradGy,width,height);
    const ridge=new Float32Array(n);
    const samples=[];
    for(let i=0;i<n;i++){
      const v=Math.max(nms[i],valleyMap[i]);
      ridge[i]=v;
      if(v>0.018) samples.push(v);
    }
    samples.sort((a,b)=>a-b);
    const pct=detail==='clean'?0.72:detail==='detailed'?0.50:0.62;
    const rawHigh=samples.length?samples[Math.floor(samples.length*pct)]:0.08;
    const highCap=detail==='clean'?0.15:detail==='detailed'?0.10:0.125;
    const highFloor=detail==='clean'?0.042:detail==='detailed'?0.026:0.032;
    const high=Math.min(highCap,Math.max(highFloor,rawHigh));
    const low=high*(detail==='detailed'?0.36:0.42);

    const rawEdge=new Uint8Array(n);
    const stack=[];
    for(let i=0;i<n;i++) if(ridge[i]>=high){ rawEdge[i]=1; stack.push(i); }
    while(stack.length){
      const idx=stack.pop();
      const x=idx%width,y=(idx-x)/width;
      for(let dy=-1;dy<=1;dy++) for(let dx=-1;dx<=1;dx++){
        if(!dx&&!dy) continue;
        const nx=x+dx,ny=y+dy;
        if(nx<=0||ny<=0||nx>=width-1||ny>=height-1) continue;
        const nb=ny*width+nx;
        if(!rawEdge[nb]&&ridge[nb]>=low){ rawEdge[nb]=1; stack.push(nb); }
      }
    }

    // 剔除离散细碎噪点（8连通小斑点），避免生成随机黑点与闪烁
    const seen=new Uint8Array(n);
    const minSpeckle=Math.max(5,Math.round(Math.min(width,height)*(detail==='clean'?0.022:detail==='detailed'?0.01:0.014)));
    let componentCount=0;
    for(let start=0;start<n;start++){
      if(!rawEdge[start]||seen[start]) continue;
      const pixels=[],q=[start];
      seen[start]=1;
      while(q.length){
        const cur=q.pop();
        pixels.push(cur);
        const cx=cur%width,cy=(cur-cx)/width;
        for(let dy=-1;dy<=1;dy++) for(let dx=-1;dx<=1;dx++){
          if(!dx&&!dy) continue;
          const nx=cx+dx,ny=cy+dy;
          if(nx<0||ny<0||nx>=width||ny>=height) continue;
          const nb=ny*width+nx;
          if(rawEdge[nb]&&!seen[nb]){ seen[nb]=1; q.push(nb); }
        }
      }
      if(pixels.length>=minSpeckle){
        componentCount++;
        for(const idx of pixels) mask[idx]=1;
      }
    }

    // 对称抗锯齿强化：强主脊实心深黑，四邻域对称柔化避免单向右下偏移，让 ControlNet 稳定读线且视觉顺滑
    let linePixels=0;
    const strength=new Float32Array(n);
    for(let y=0;y<height;y++){
      for(let x=0;x<width;x++){
        const idx=y*width+x;
        if(mask[idx]){
          strength[idx]=1;
          linePixels++;
          if(reinforce){
            if(x>0&&strength[idx-1]<0.38) strength[idx-1]=0.38;
            if(x+1<width&&strength[idx+1]<0.38) strength[idx+1]=0.38;
            if(y>0&&strength[idx-width]<0.38) strength[idx-width]=0.38;
            if(y+1<height&&strength[idx+width]<0.38) strength[idx+width]=0.38;
          }
        }
      }
    }
    for(let i=0;i<n;i++){
      const p=i*4,s=strength[i];
      if(transparent&&!both){
        paintOverlayPixel(out,p,s,lum[i]);
      }else{
        const v=Math.round(255*(1-s*0.92));
        out[p]=v; out[p+1]=v; out[p+2]=Math.min(255,v+4); out[p+3]=255;
        if(overlayOut) paintOverlayPixel(overlayOut,p,s,lum[i]);
      }
    }
    return {rgba:out,overlayRgba:overlayOut,mask,isLineArt:false,linePixels,edgeCoverage:n?linePixels/n:0,componentCount,width,height};
  }

  // 线稿最小亮度降采样：保留 1px 细轮廓线暗度不被平均冲淡，同时记录平均亮度用于区分实心灰底与线条
  function downsampleMinLum(rgba,width,height,bg,maxDim=480){
    const [bgR,bgG,bgB]=bg||[255,255,255];
    const bgLum=(0.299*bgR+0.587*bgG+0.114*bgB)/255;
    const longest=Math.max(width,height);
    const scale=longest>maxDim?maxDim/longest:1;
    const sw=scale<1?Math.max(32,Math.round(width*scale)):width;
    const sh=scale<1?Math.max(32,Math.round(height*scale)):height;
    const minLum=new Float32Array(sw*sh);
    const avgLum=new Float32Array(sw*sh);
    for(let y=0;y<sh;y++){
      const y0=Math.floor(y*height/sh),y1=Math.min(height,Math.max(y0+1,Math.ceil((y+1)*height/sh)));
      for(let x=0;x<sw;x++){
        const x0=Math.floor(x*width/sw),x1=Math.min(width,Math.max(x0+1,Math.ceil((x+1)*width/sw)));
        let mL=1,sL=0,cnt=0;
        for(let yy=y0;yy<y1;yy++) for(let xx=x0;xx<x1;xx++){
          const p=(yy*width+xx)*4;
          const a=rgba[p+3]/255;
          const r=(rgba[p]*a+bgR*(1-a))/255;
          const g=(rgba[p+1]*a+bgG*(1-a))/255;
          const b=(rgba[p+2]*a+bgB*(1-a))/255;
          const l=0.299*r+0.587*g+0.114*b;
          if(l<mL) mL=l;
          sL+=l; cnt++;
        }
        const di=y*sw+x;
        minLum[di]=mL;
        avgLum[di]=cnt?sL/cnt:bgLum;
      }
    }
    return {minLum,avgLum,bgLum,width:sw,height:sh,scaleX:sw/width,scaleY:sh/height,scale:Math.min(sw/width,sh/height)};
  }

  // 工业设计线稿专用轮廓识别与部件拆分管线：
  // 1) 最小亮度降采样保细线 + 局部对比度双阈值滞后提线（分离主轮廓线与淡灰辅助透视线、保护平面灰底不被误当黑墙）；
  // 2) 全图统一断口桥接 + 边缘泛洪提取完整产品外包络（彻底解决手绘/细线缺口导致左侧或主体漏识别）；
  // 3) 外包络内按主轮廓墙拆出独立部件，并沿暗度优先队列回扩至线条中心线（消除 2~4px 内缩位置偏差）；
  // 4) 区域邻接图（RAG）合并透视线切出的过碎小三角/窄条，按粒度输出干净可编辑的独立部件。
  function detectLineArtParts(rgba,width,height,bg,{minPixels=24,minArea=200,maxParts=10,tolerance=2.0,granularity='standard',analysisSize=480,inkStats}={}){
    const ds=downsampleMinLum(rgba,width,height,bg,Math.max(240,Math.min(1080,Number(analysisSize)||480)));
    const sw=ds.width,sh=ds.height,n=sw*sh;
    const invX=width/sw,invY=height/sh;
    const sAreaScale=ds.scaleX*ds.scaleY;
    const sMinArea=Math.max(16,minArea*sAreaScale);
    const sMinPixels=Math.max(10,Math.round(minPixels*sAreaScale));
    const sMinDim=Math.max(3,6*Math.min(ds.scaleX,ds.scaleY));
    const {minLum,avgLum,bgLum}=ds;

    // 1. 计算暗度、局部5×5亮度极差（区分细线条与大块浅灰底板）与均值亮度梯度（捕获灰底板外沿）
    const dark=new Float32Array(n);
    const localContrast=new Float32Array(n);
    const edgeGrad=new Float32Array(n);
    const darkSamples=[];
    for(let i=0;i<n;i++){
      const d=Math.max(0,bgLum-minLum[i]);
      dark[i]=d;
      if(d>0.06) darkSamples.push(d);
    }
    if(darkSamples.length<20) return [];
    darkSamples.sort((a,b)=>a-b);
    const p85=darkSamples[Math.floor(darkSamples.length*0.85)]||0.38;

    for(let y=1;y<sh-1;y++){
      for(let x=1;x<sw-1;x++){
        const idx=y*sw+x;
        const gx=(-avgLum[idx-sw-1]+avgLum[idx-sw+1]-2*avgLum[idx-1]+2*avgLum[idx+1]-avgLum[idx+sw-1]+avgLum[idx+sw+1])*.25;
        const gy=(-avgLum[idx-sw-1]-2*avgLum[idx-sw]-avgLum[idx-sw+1]+avgLum[idx+sw-1]+2*avgLum[idx+sw]+avgLum[idx+sw+1])*.25;
        edgeGrad[idx]=Math.hypot(gx,gy);
        let maxNb=avgLum[idx];
        const y0=Math.max(0,y-2),y1=Math.min(sh-1,y+2),x0=Math.max(0,x-2),x1=Math.min(sw-1,x+2);
        for(let yy=y0;yy<=y1;yy++){
          const r=yy*sw;
          for(let xx=x0;xx<=x1;xx++){
            const v=avgLum[r+xx];
            if(v>maxNb) maxNb=v;
          }
        }
        localContrast[idx]=Math.max(0,maxNb-minLum[idx]);
      }
    }

    let strongDark=granularity==='coarse'
      ? Math.max(0.24,Math.min(0.62,p85*0.74))
      : granularity==='fine'
        ? Math.max(0.14,Math.min(0.46,p85*0.50))
        : Math.max(0.19,Math.min(0.56,p85*0.64));
    let weakDark=Math.max(0.11,strongDark*0.58);

    // 1.5 双峰深墨检测：若手绘草图同时存在大量深黑主轮廓线与大片浅灰底影/透视辅助框线，
    //     浅灰像素会拉低 p85 导致构造线与地影混入线网。用均值亮度统计深墨与浅灰占比，抬高双阈值剥离浅灰投影与辅助框。
    let boldInkCount=0,lightWashCount=0;
    for(let i=0;i<n;i++){
      const dAvg=Math.max(0,bgLum-avgLum[i]);
      if(dAvg>=0.42) boldInkCount++;
      else if(dAvg>=0.07&&dAvg<0.36) lightWashCount++;
    }
    const bimodalConstructionSketch=granularity!=='fine'&&boldInkCount>=Math.max(80,n*0.003)&&lightWashCount>boldInkCount*1.3;
    if(inkStats)inkStats.mixed=bimodalConstructionSketch;
    if(bimodalConstructionSketch){
      // Dense wash can seed through the gradient branch even when strongDark rejects it.
      const denseWash=lightWashCount>3*boldInkCount&&p85>.74;
      strongDark=Math.max(strongDark,(granularity==='coarse' ? .52 : .48)+(denseWash ? .10 : 0));
      weakDark=Math.max(weakDark,denseWash?Math.min(.54,p85*.68):.34);
    }

    // 2. 双阈值滞后提线：强轮廓线作种子，沿 8 邻域连回抗锯齿淡段，自动剥离孤立或搭边的淡灰透视辅助框线；
    //    对于 >= 6px 粗黑描边中心（5×5 局部对比度趋零），直接凭绝对深墨度纳入线网，彻底杜绝粗描边内部掏空形成套壳重影！
    const thickInkDark=Math.max(0.55,strongDark*1.25);
    const rawLine=new Uint8Array(n);
    const stack=[];
    for(let i=0;i<n;i++){
      if((dark[i]>=strongDark&&localContrast[i]>=0.09)||(edgeGrad[i]>=0.105&&dark[i]>=weakDark)||(dark[i]>=thickInkDark&&avgLum[i]<0.28)){
        rawLine[i]=1; stack.push(i);
      }
    }
    while(stack.length){
      const idx=stack.pop();
      const x=idx%sw,y=(idx-x)/sw;
      for(let dy=-1;dy<=1;dy++) for(let dx=-1;dx<=1;dx++){
        if(!dx&&!dy) continue;
        const nx=x+dx,ny=y+dy;
        if(nx<0||ny<0||nx>=sw||ny>=sh) continue;
        const nb=ny*sw+nx;
        if(!rawLine[nb]&&((dark[nb]>=weakDark&&localContrast[nb]>=0.075)||(edgeGrad[nb]>=0.085&&dark[nb]>=weakDark*0.85))){
          rawLine[nb]=1; stack.push(nb);
        }
      }
    }
    const lineMask=new Uint8Array(n);
    let lineCount=0;
    for(const comp of components(rawLine,sw,sh,5)){
      for(const idx of comp.pixels){ lineMask[idx]=1; lineCount++; }
    }
    if(lineCount<16) return [];
    // 2.2 移除明暗排线，避免把单个部件切成许多平行细条
    suppressHatching(lineMask,dark,sw,sh);

    // 2.5 先行分离独立实心暗色部件（如实心车轮、纯黑底板）及纯线稿上的高密机械子件（如辐条车轮/格栅）：
    const solidDarkRaw=new Uint8Array(n);
    const solidDarkTh=Math.max(0.42,strongDark*1.35);
    for(let i=0;i<n;i++){
      if(bgLum-avgLum[i]>=solidDarkTh&&avgLum[i]<0.42) solidDarkRaw[i]=1;
    }
    const openR=Math.max(2,Math.min(3,Math.round(Math.min(sw,sh)*0.0055)));
    const solidOpened=openMask(solidDarkRaw,sw,sh,openR);
    const solidClosed=closeMask(solidOpened,sw,sh,2);
    const solidClaimed=new Uint8Array(n);
    const solidPartsRaw=[];
    const fillCompHoles=comp=>{
      const rW=comp.maxX-comp.minX+1,rH=comp.maxY-comp.minY+1;
      const pad=5,lw=rW+pad*2,lh=rH+pad*2;
      const maskL=new Uint8Array(lw*lh);
      for(const idx of comp.pixels){
        const lx=(idx%sw)-comp.minX+pad,ly=Math.floor(idx/sw)-comp.minY+pad;
        maskL[ly*lw+lx]=1;
      }
      const aspect=Math.max(rW,rH)/Math.max(1,Math.min(rW,rH));
      const workMask=(aspect<=2.4&&Math.max(rW,rH)<=Math.min(sw,sh)*0.32)
        ? closeMask(maskL,lw,lh,4)
        : maskL;
      const extL=new Uint8Array(lw*lh);
      const q=[0]; extL[0]=1;
      while(q.length){
        const ci=q.pop(),cx=ci%lw,cy=(ci-cx)/lw;
        if(cx>0&&!extL[ci-1]&&!workMask[ci-1]){ extL[ci-1]=1; q.push(ci-1); }
        if(cx<lw-1&&!extL[ci+1]&&!workMask[ci+1]){ extL[ci+1]=1; q.push(ci+1); }
        if(cy>0&&!extL[ci-lw]&&!workMask[ci-lw]){ extL[ci-lw]=1; q.push(ci-lw); }
        if(cy<lh-1&&!extL[ci+lw]&&!workMask[ci+lw]){ extL[ci+lw]=1; q.push(ci+lw); }
      }
      const filled=[];
      let minX=sw,maxX=-1,minY=sh,maxY=-1;
      for(let ly=pad;ly<lh-pad;ly++) for(let lx=pad;lx<lw-pad;lx++){
        if(!extL[ly*lw+lx]){
          const gx=lx-pad+comp.minX,gy=ly-pad+comp.minY;
          filled.push(gy*sw+gx);
          if(gx<minX)minX=gx; if(gx>maxX)maxX=gx; if(gy<minY)minY=gy; if(gy>maxY)maxY=gy;
        }
      }
      if(!filled.length||filled.length>comp.pixels.length*3.2) return comp;
      return {pixels:filled,minX,maxX,minY,maxY};
    };
    const solidTol=Math.max(1.5,tolerance*ds.scale*1.15);
    for(const comp of components(solidClosed,sw,sh,Math.max(sMinPixels*2,Math.floor(sMinArea*0.75)))){
      const rW=comp.maxX-comp.minX+1,rH=comp.maxY-comp.minY+1;
      const minSide=Math.min(rW,rH),maxSide=Math.max(rW,rH);
      // 跳过粗描边外框留下的极窄条段（宽/高 <= 8px 且长宽比 >= 7），避免误把粗黑边框段拆成独立部件
      if(minSide<=8&&maxSide/Math.max(1,minSide)>=7) continue;
      const filled=fillCompHoles(comp);
      const out=contour(filled,sw,sh,solidTol,sMinArea*0.65,sMinDim);
      if(!out) continue;
      // 严禁把 6~10px 粗黑外框空心线稿误判为实心黑块产生巨型重复套壳！
      if(comp.pixels.length<out.area*0.45) continue;
      let darkSum=0;
      for(let k=0;k<filled.pixels.length;k+=2) darkSum+=Math.max(0,bgLum-avgLum[filled.pixels[k]]);
      const meanFilledDark=darkSum/Math.max(1,Math.ceil(filled.pixels.length/2));
      if(meanFilledDark<strongDark*0.58) continue;
      solidPartsRaw.push(out);
      for(const idx of filled.pixels) solidClaimed[idx]=1;
    }
    // 纯黑白线稿上（如「一键转线稿」产出），辐条车轮/精密机械部件会变成高密度闭合线团而非实心黑块：
    // 用 O(W*H) 可分离 15×15 局部线密度图（基于 avgLum 暗像素防降采样加粗粘连）自动切断细线框连接，
    // 精准独立抽出车轮、格栅与高密机械子件，防止被背景大区吞并！
    if(solidPartsRaw.length===0){
      const avgLine=new Uint8Array(n);
      const avgCut=Math.max(0.22,strongDark*0.95);
      for(let i=0;i<n;i++) if(lineMask[i]&&bgLum-avgLum[i]>=avgCut) avgLine[i]=1;
      const rDens=7,winSide=rDens*2+1,winArea=winSide*winSide;
      const tmpSum=new Int32Array(n),densSum=new Int32Array(n);
      for(let y=0;y<sh;y++){
        const row=y*sw;
        let s=0;
        for(let x=0;x<Math.min(sw,rDens+1);x++) s+=avgLine[row+x];
        for(let x=0;x<sw;x++){
          tmpSum[row+x]=s;
          if(x-rDens>=0) s-=avgLine[row+x-rDens];
          if(x+rDens+1<sw) s+=avgLine[row+x+rDens+1];
        }
      }
      for(let x=0;x<sw;x++){
        let s=0;
        for(let y=0;y<Math.min(sh,rDens+1);y++) s+=tmpSum[y*sw+x];
        for(let y=0;y<sh;y++){
          densSum[y*sw+x]=s;
          if(y-rDens>=0) s-=tmpSum[(y-rDens)*sw+x];
          if(y+rDens+1<sh) s+=tmpSum[(y+rDens+1)*sw+x];
        }
      }
      const highDens=new Uint8Array(n);
      const densThresh=Math.round(winArea*0.58);
      for(let i=0;i<n;i++) if(densSum[i]>=densThresh) highDens[i]=1;
      const denseOpened=closeMask(openMask(highDens,sw,sh,2),sw,sh,2);
      const maxBlobArea=Math.floor(n*0.045);
      for(const comp of components(denseOpened,sw,sh,Math.max(sMinPixels*2,Math.floor(sMinArea*0.80)))){
        if(comp.pixels.length>maxBlobArea) continue;
        const rW=comp.maxX-comp.minX+1,rH=comp.maxY-comp.minY+1;
        const aspect=Math.max(rW,rH)/Math.max(1,Math.min(rW,rH));
        const sol=comp.pixels.length/Math.max(1,rW*rH);
        if(aspect>2.3||sol<0.50) continue;
        const filled=fillCompHoles(comp);
        const out=contour(filled,sw,sh,solidTol,sMinArea*0.65,sMinDim);
        if(out){
          solidPartsRaw.push(out);
          for(const idx of filled.pixels) solidClaimed[idx]=1;
        }
      }
    }
    const solidExclusion=solidPartsRaw.length?dilateMask(solidClaimed,sw,sh,2):solidClaimed;

    // 3. 全图统一断口桥接 + 四边泛洪求取产品主体外包络（productMask）
    // 直接对 lineMask 做闭运算桥接（不向外膨胀 1px 白边），彻底杜绝部件沿外沿 1px 空白环绕粘连
    const wall1=dilateMask(lineMask,sw,sh,1);
    const findProductMask=bridgeR=>{
      const bridged=bridgeR>0?closeMask(lineMask,sw,sh,bridgeR):lineMask;
      const ext=new Uint8Array(n);
      const q=[];
      const tryPush=idx=>{ if(!ext[idx]&&!bridged[idx]){ ext[idx]=1; q.push(idx); } };
      for(let x=0;x<sw;x++){ tryPush(x); tryPush((sh-1)*sw+x); }
      for(let y=1;y<sh-1;y++){ tryPush(y*sw); tryPush(y*sw+sw-1); }
      while(q.length){
        const idx=q.pop();
        const x=idx%sw,y=(idx-x)/sw;
        if(x>0&&!ext[idx-1]&&!bridged[idx-1]){ ext[idx-1]=1; q.push(idx-1); }
        if(x<sw-1&&!ext[idx+1]&&!bridged[idx+1]){ ext[idx+1]=1; q.push(idx+1); }
        if(y>0&&!ext[idx-sw]&&!bridged[idx-sw]){ ext[idx-sw]=1; q.push(idx-sw); }
        if(y<sh-1&&!ext[idx+sw]&&!bridged[idx+sw]){ ext[idx+sw]=1; q.push(idx+sw); }
      }
      const pm=new Uint8Array(n);
      let cnt=0;
      for(let i=0;i<n;i++){ if(!ext[i]&&!solidExclusion[i]){ pm[i]=1; cnt++; } }
      return {pm,cnt,ext,bridged};
    };

    const unbridgedRes=findProductMask(1);
    const unbridgedExt=unbridgedRes.ext;
    const baseBridge=Math.min(6,Math.max(2,Math.round(Math.min(sw,sh)*0.014)));
    let pmRes=findProductMask(baseBridge);
    // 若外轮廓存在较大手绘未收口缺口导致主体过小，增大桥接半径重试一次
    if(pmRes.cnt<Math.max(sMinArea*2,n*0.025)){
      const wideBridge=Math.min(14,Math.max(baseBridge+3,Math.round(Math.min(sw,sh)*0.032)));
      const wider=findProductMask(wideBridge);
      if(wider.cnt>pmRes.cnt*1.4) pmRes=wider;
    }
    const productMask=pmRes.pm,activeBridged=pmRes.bridged;
    // 剔除仅由闭运算在分离部件空隙中填出的「合成桥接块」（bridged && !lineMask && unbridgedExt），
    // 防止分离部件（如三段台灯）之间产生虚假空隙部件，同时完整保留窄封闭管腔与手绘未收口大缺口的真实内腔。
    let productCount=0;
    for(let i=0;i<n;i++){
      if(productMask[i]&&activeBridged[i]&&!lineMask[i]&&unbridgedExt[i]) productMask[i]=0;
      if(productMask[i]) productCount++;
    }
    if(productCount<sMinArea) return [];

    // 4. 在产品外包络内提取独立闭合子区种子：
    //    a) 按产品实际面积动态约束最小种子阈值，避免小尺寸产品在粗分模式下把细支架/底座种子滤光而整块合并；
    //    b) 过滤闭运算在分离部件之间围出的低墨线占比虚假空隙囊；
    //    c) 补捞被 wall1 1px 膨胀捏断但实际由 lineMask 独立围合的细长腔体（如杯把手、细支架）；
    //    d) 递归使用 wall2 / wall3 拆开 2~5px 内部隔墙细断口，并用局部腐蚀拆解低实心度凹颈粘连。
    const productRelSeed=Math.max(10,Math.floor(productCount*(granularity==='coarse'?0.012:granularity==='fine'?0.004:0.006)));
    const minSeedPixels=Math.max(10,Math.min(Math.floor(sMinArea*(granularity==='fine'?0.24:0.32)),productRelSeed));
    const interior=new Uint8Array(n);
    for(let i=0;i<n;i++) if(productMask[i]&&!wall1[i]) interior[i]=1;
    const isGenuineSeed=comp=>{
      let extHits=0;
      for(const idx of comp.pixels) if(unbridgedExt[idx]) extHits++;
      if(extHits<=comp.pixels.length*0.8) return true;
      // 仅靠大半径桥接才闭合的区域：
      // 1) 检查外边界贴靠真实墨线（wall1）的比例；
      // 2) 检查非墨线开口段数：两件之间的平行间隙/杯把镂空有 >= 2 处独立通向外部的开口，而手绘未收口单件只有 1 处开口！
      const inComp=new Uint8Array(n);
      for(const idx of comp.pixels) inComp[idx]=1;
      let bTotal=0,bInk=0;
      const openBorder=[];
      const openMask=new Uint8Array(n);
      for(const idx of comp.pixels){
        const x=idx%sw,y=(idx-x)/sw;
        const isBorder=(x===0||!inComp[idx-1])||(x===sw-1||!inComp[idx+1])||(y===0||!inComp[idx-sw])||(y===sh-1||!inComp[idx+sw]);
        if(!isBorder) continue;
        bTotal++;
        const touchesInk=(x>0&&wall1[idx-1])||(x<sw-1&&wall1[idx+1])||(y>0&&wall1[idx-sw])||(y<sh-1&&wall1[idx+sw]);
        if(touchesInk) bInk++;
        else{ openBorder.push(idx); openMask[idx]=1; }
      }
      if(!bTotal||(bInk/bTotal)<0.65) return false;
      if(openBorder.length>=4){
        const openDilated=dilateMask(openMask,sw,sh,1);
        const seenO=new Uint8Array(n);
        let openings=0;
        for(const s of openBorder){
          if(seenO[s]) continue;
          openings++;
          const q=[s]; seenO[s]=1;
          while(q.length){
            const ci=q.pop(),cx=ci%sw,cy=(ci-cx)/sw;
            for(let dy=-1;dy<=1;dy++) for(let dx=-1;dx<=1;dx++){
              const nx=cx+dx,ny=cy+dy;
              if(nx<0||ny<0||nx>=sw||ny>=sh) continue;
              const ni=ny*sw+nx;
              if(openDilated[ni]&&!seenO[ni]){ seenO[ni]=1; q.push(ni); }
            }
          }
        }
        if(openings>=2) return false;
      }
      return true;
    };
    const rawSeeds=components(interior,sw,sh,minSeedPixels).filter(isGenuineSeed);
    // 补捞被 wall1 膨胀压扁到 minSeedPixels 以下或完全捏断的独立细长闭合腔（如细支架、杯把手）：
    const seededMask=new Uint8Array(n);
    for(const s of rawSeeds) for(const idx of s.pixels) seededMask[idx]=1;
    const thinInterior=new Uint8Array(n);
    for(let i=0;i<n;i++) if(productMask[i]&&!lineMask[i]) thinInterior[i]=1;
    const thinMinPixels=Math.max(8,Math.min(minSeedPixels,Math.floor(productCount*0.004)));
    for(const comp of components(thinInterior,sw,sh,thinMinPixels)){
      let hasSeed=false,inkSum=0;
      for(const idx of comp.pixels){
        if(seededMask[idx]){ hasSeed=true; break; }
        inkSum+=Math.max(0,bgLum-avgLum[idx]);
      }
      // 拒绝误落在粗黑描边内部的暗墨腔体
      if(!hasSeed&&(inkSum/Math.max(1,comp.pixels.length))<strongDark*0.72&&isGenuineSeed(comp)){
        rawSeeds.push(comp);
        for(const idx of comp.pixels) seededMask[idx]=1;
      }
    }
    const wall2=dilateMask(lineMask,sw,sh,2);
    const wall3=Math.min(sw,sh)>=120?dilateMask(lineMask,sw,sh,3):null;
    // 方向性内部隔墙断口桥接（闭合 6~18px 手绘隔墙断口与 T 型未收口接缝）
    const lineGapReach=Math.min(18,Math.max(8,Math.round(Math.min(sw,sh)*0.045)));
    const bridgedInternalLine=bridgeInternalSeams(lineMask,productMask,sw,sh,lineGapReach);
    const wallBridged=dilateMask(bridgedInternalLine,sw,sh,1);

    const seeds=[];
    const queueRegions=[...rawSeeds.map(r=>({r,depth:0}))];
    while(queueRegions.length){
      const {r:region,depth}=queueRegions.shift();
      const rW=region.maxX-region.minX+1,rH=region.maxY-region.minY+1;
      const sol=region.pixels.length/Math.max(1,rW*rH);
      let didSplit=false;
      if(depth<2&&region.pixels.length>=minSeedPixels*2.2&&Math.min(rW,rH)>=14){
        // 先试方向性内部断口桥接墙（不加粗线条，可拆开 8~18px 隔墙断口且保护细件），再试 wall2 / wall3；
        // wall2 / wall3 对剩余面积占比要求更高，防止膨胀捏断细管状 C 形把手或细支架
        for(const [wall,minKeep] of [[wallBridged,0.34],[wall2,0.50],[wall3,0.56]]){
          if(!wall) continue;
          const subMask=new Uint8Array(n);
          for(const idx of region.pixels) if(!wall[idx]) subMask[idx]=1;
          const subs=components(subMask,sw,sh,Math.max(10,Math.floor(minSeedPixels*0.80)));
          if(subs.length>=2){
            const subTotal=subs.reduce((s,c)=>s+c.pixels.length,0);
            if(subTotal>=region.pixels.length*minKeep){
              for(const s of subs) queueRegions.push({r:s,depth:depth+1});
              didSplit=true;
              break;
            }
          }
        }
      }
      if(!didSplit&&depth<2){
        // 使用升级后的几何凹颈拆分（不启用无墙时的过度切角，仅在显著凹颈/瓶颈处拆解）
        const bottle=splitByConcaveNeck(region,sw,sh,Math.max(12,Math.floor(minSeedPixels*0.85)),sol<0.74);
        if(bottle&&bottle.length>=2){
          for(const b of bottle) queueRegions.push({r:b,depth:depth+1});
          didSplit=true;
        }
      }
      if(!didSplit) seeds.push(region);
    }

    const mapCoord=(v,inv,maxVal)=>inv===1?v:Math.min(maxVal,Math.max(0,Math.round(((v+0.5)*inv-0.5)*10)/10));
    const rescale=list=>list.map(item=>{
      const points=item.points.map(pt=>({
        x:mapCoord(pt.x,invX,width-1),
        y:mapCoord(pt.y,invY,height-1)
      }));
      return {points,area:area(points),bounds:bounds(points),centroid:centroidOf(points),pixels:Math.round(item.pixels*invX*invY)};
    }).filter(item=>item.area>=minArea);

    // 若内部无任何分件墙，直接返回完整产品外轮廓
    if(seeds.length<=1){
      const whole=[];
      for(const comp of components(productMask,sw,sh,sMinPixels)){
        const out=contour(comp,sw,sh,Math.max(1.2,tolerance*ds.scale),sMinArea,sMinDim);
        if(out) whole.push(out);
      }
      return dedupeParts(rescale(whole)).sort((a,b)=>b.area-a.area).slice(0,maxParts);
    }

    // 5. 暗度加权 16 桶优先队列回扩：在 productMask 内把种子精准回扩到轮廓线中心线，零内缩漂移；
    // 外沿 1px 皮肤像素排入末桶(15)，彻底杜绝相邻部件沿外轮廓爬行串连！
    const isPmInner=new Uint8Array(n);
    for(let y=1;y<sh-1;y++){
      for(let x=1;x<sw-1;x++){
        const idx=y*sw+x;
        if(productMask[idx]&&productMask[idx-1]&&productMask[idx+1]&&productMask[idx-sw]&&productMask[idx+sw]) isPmInner[idx]=1;
      }
    }
    seeds.sort((a,b)=>b.pixels.length-a.pixels.length);
    const keepSeeds=seeds.slice(0,Math.max(maxParts*4,96));
    const labels=new Int32Array(n);
    const wallDist=new Uint16Array(n);
    const maxWallSteps=Math.max(4,Math.min(7,baseBridge+1));
    const bucketsPQ=Array.from({length:16},()=>[]);
    const heads=new Int32Array(16);
    let minBucket=16,queued=0;
    const pushPQ=idx=>{
      const b=!isPmInner[idx]?15:(!lineMask[idx]?0:Math.min(14,Math.max(1,Math.floor(dark[idx]*22))));
      bucketsPQ[b].push(idx);
      if(b<minBucket) minBucket=b;
      queued++;
    };
    keepSeeds.forEach((comp,i)=>{
      const lb=i+1;
      for(const pix of comp.pixels){ labels[pix]=lb; wallDist[pix]=0; pushPQ(pix); }
    });
    const tryGrow=(nb,lb,curDist)=>{
      if(!productMask[nb]||labels[nb]) return;
      const nextDist=lineMask[nb]?curDist+1:(curDist>0?curDist+1:0);
      if(nextDist>maxWallSteps) return;
      labels[nb]=lb;
      wallDist[nb]=nextDist;
      pushPQ(nb);
    };
    while(queued>0){
      while(minBucket<16&&heads[minBucket]>=bucketsPQ[minBucket].length) minBucket++;
      if(minBucket>=16) break;
      const idx=bucketsPQ[minBucket][heads[minBucket]++];
      queued--;
      const lb=labels[idx],curDist=wallDist[idx];
      const x=idx%sw,y=(idx-x)/sw;
      if(x>0) tryGrow(idx-1,lb,curDist);
      if(x<sw-1) tryGrow(idx+1,lb,curDist);
      if(y>0) tryGrow(idx-sw,lb,curDist);
      if(y<sh-1) tryGrow(idx+sw,lb,curDist);
    }
    // 回收沿粗描边/外沿爬行的 1px 细须，杜绝相邻部件包围盒串连拉长
    reclaimLabelFilaments(labels,sw,sh,keepSeeds.length,minSeedPixels);

    // 6. 结构几何感知的区域邻接图（RAG）合并：
    //    - 仅合并过碎透视小块、被双件交叠夹住的极窄交叠碎条与弱辅助线切分；
    //    - 严格保护由连续清晰墨线分隔的独立部件（含粗黑外框+浅灰内缝草图），禁止跨清晰轮廓粘连合并！
    const numLabels=keepSeeds.length;
    const parent=Int32Array.from({length:numLabels+1},(_,i)=>i);
    const find=a=>{ while(parent[a]!==a){ parent[a]=parent[parent[a]]; a=parent[a]; } return a; };
    const statCount=new Int32Array(numLabels+1);
    const statMinX=new Int32Array(numLabels+1).fill(sw),statMaxX=new Int32Array(numLabels+1).fill(-1);
    const statMinY=new Int32Array(numLabels+1).fill(sh),statMaxY=new Int32Array(numLabels+1).fill(-1);
    const statPerim=new Int32Array(numLabels+1);
    const statExtPerim=new Int32Array(numLabels+1);
    // 用真实外背景邻域（!productMask 2px 外扩）判定真正贴靠产品外轮廓的边界，避免把粗内部墨线中心未标号像素误算为外轮廓！
    const trueExtZone=dilateMask((()=>{ const m=new Uint8Array(n); for(let i=0;i<n;i++) if(!productMask[i]) m[i]=1; return m; })(),sw,sh,2);
    for(let y=0;y<sh;y++){
      for(let x=0;x<sw;x++){
        const idx=y*sw+x,lb=labels[idx];
        if(!lb) continue;
        statCount[lb]++;
        if(x<statMinX[lb])statMinX[lb]=x; if(x>statMaxX[lb])statMaxX[lb]=x;
        if(y<statMinY[lb])statMinY[lb]=y; if(y>statMaxY[lb])statMaxY[lb]=y;
        const nL=x>0?labels[idx-1]:0,nR=x<sw-1?labels[idx+1]:0,nU=y>0?labels[idx-sw]:0,nD=y<sh-1?labels[idx+sw]:0;
        if(nL!==lb||nR!==lb||nU!==lb||nD!==lb){
          statPerim[lb]++;
          if(trueExtZone[idx]) statExtPerim[lb]++;
        }
      }
    }
    const regionSolidity=r=>{
      const bw=Math.max(1,statMaxX[r]-statMinX[r]+1),bh=Math.max(1,statMaxY[r]-statMinY[r]+1);
      return statCount[r]/(bw*bh);
    };
    const unionSolidity=(a,b)=>{
      const bw=Math.max(1,Math.max(statMaxX[a],statMaxX[b])-Math.min(statMinX[a],statMinX[b])+1);
      const bh=Math.max(1,Math.max(statMaxY[a],statMaxY[b])-Math.min(statMinY[a],statMinY[b])+1);
      return (statCount[a]+statCount[b])/(bw*bh);
    };
    const tinyLimit=granularity==='coarse'
      ? Math.max(sMinPixels*1.5,Math.min(sMinArea*1.2,productCount*0.025))
      : granularity==='fine'
        ? Math.max(sMinPixels*1.1,Math.min(sMinArea*0.45,productCount*0.005))
        : Math.max(sMinPixels*1.4,Math.min(sMinArea*0.85,productCount*0.008));

    const buildAdj=()=>{
      const edges=new Map();
      const nbrCounts=new Map();
      const addPair=(a,b,dVal,onLine)=>{
        const ra=find(a),rb=find(b);
        if(!ra||!rb||ra===rb) return;
        const key=ra<rb?ra*4096+rb:rb*4096+ra;
        let rec=edges.get(key);
        if(!rec){
          rec={a:Math.min(ra,rb),b:Math.max(ra,rb),len:0,darkSum:0,strongCnt:0,lineCnt:0};
          edges.set(key,rec);
          nbrCounts.set(ra,(nbrCounts.get(ra)||0)+1);
          nbrCounts.set(rb,(nbrCounts.get(rb)||0)+1);
        }
        rec.len++; rec.darkSum+=dVal;
        if(dVal>=strongDark*0.92) rec.strongCnt++;
        if(onLine) rec.lineCnt++;
      };
      for(let y=0;y<sh;y++){
        for(let x=0;x<sw;x++){
          const idx=y*sw+x,la=labels[idx];
          if(!la) continue;
          if(x+1<sw&&labels[idx+1]&&labels[idx+1]!==la){
            addPair(la,labels[idx+1],Math.max(dark[idx],dark[idx+1]),lineMask[idx]||lineMask[idx+1]||bridgedInternalLine[idx]||bridgedInternalLine[idx+1]);
          }
          if(y+1<sh&&labels[idx+sw]&&labels[idx+sw]!==la){
            addPair(la,labels[idx+sw],Math.max(dark[idx],dark[idx+sw]),lineMask[idx]||lineMask[idx+sw]||bridgedInternalLine[idx]||bridgedInternalLine[idx+sw]);
          }
        }
      }
      return {edges,nbrCounts};
    };
    const activeRoots=()=>{
      const s=new Set();
      for(let i=1;i<=numLabels;i++) if(statCount[find(i)]>0) s.add(find(i));
      return s;
    };

    const regionBudget=Math.max(2,maxParts-solidPartsRaw.length);
    for(let round=0;round<numLabels;round++){
      const roots=activeRoots();
      if(roots.size<=1) break;
      const {edges:adj,nbrCounts}=buildAdj();
      let bestPair=null,bestCost=Infinity;
      const overCap=roots.size>regionBudget;
      for(const rec of adj.values()){
        const ra=rec.a,rb=rec.b;
        const meanDark=rec.darkSum/Math.max(1,rec.len);
        const strongRatio=rec.strongCnt/Math.max(1,rec.len);
        const lineRatio=rec.lineCnt/Math.max(1,rec.len);
        const minCount=Math.min(statCount[ra],statCount[rb]);
        const smallRoot=statCount[ra]<=statCount[rb]?ra:rb;
        const bigRoot=smallRoot===ra?rb:ra;
        const wrapRatio=rec.len/Math.max(1,statPerim[smallRoot]);
        const extRatio=statExtPerim[smallRoot]/Math.max(1,statPerim[smallRoot]);
        const solA=regionSolidity(ra),solB=regionSolidity(rb);
        const uSol=unionSolidity(ra,rb);
        const solGain=uSol-Math.max(solA,solB);
        const improvesShape=uSol>=Math.max(solA,solB)-0.04&&uSol>=0.64;
        const bwA=statMaxX[ra]-statMinX[ra]+1,bhA=statMaxY[ra]-statMinY[ra]+1;
        const bwB=statMaxX[rb]-statMinX[rb]+1,bhB=statMaxY[rb]-statMinY[rb]+1;
        const sW=statMaxX[smallRoot]-statMinX[smallRoot]+1,sH=statMaxY[smallRoot]-statMinY[smallRoot]+1;
        const sMinDimCur=Math.min(sW,sH),sAspect=Math.max(sW,sH)/Math.max(1,sMinDimCur);
        const sameCols=Math.abs(statMinX[ra]-statMinX[rb])<=Math.max(6,Math.min(bwA,bwB)*0.16)&&Math.abs(statMaxX[ra]-statMaxX[rb])<=Math.max(6,Math.min(bwA,bwB)*0.16);
        const sameRows=Math.abs(statMinY[ra]-statMinY[rb])<=Math.max(6,Math.min(bhA,bhB)*0.16)&&Math.abs(statMaxY[ra]-statMaxY[rb])<=Math.max(6,Math.min(bhA,bhB)*0.16);
        const coAligned=(sameCols||sameRows)&&uSol>=0.74;
        // 连续清晰分件墨线（含粗黑外框+中灰内缝草图）：只要边界 >= 72% 落在清晰墨线上且非极淡草稿辅助线，一律视为真实分件墙；
        // 但若细长面片与大主体共边对齐、合并后紧致度极高且内缝明显弱于主轮廓线（圆柱体高光线/曲面切线），则视为表面装饰线并回主体。
        const weakTangentSeam=granularity!=='fine'&&coAligned&&uSol>=0.86&&sAspect>=3.8&&minCount<productCount*0.14
          &&(strongRatio<0.62||meanDark<strongDark*0.92||lineRatio<0.86);
        const hasCrispLineWall=!weakTangentSeam&&lineRatio>=0.72&&meanDark>=Math.max(0.18,weakDark*1.12);
        const decorative=(decorativeSeam(granularity,coAligned,uSol,extRatio,sAspect)&&minCount<productCount*.08)||weakTangentSeam;
        const hasStrongWall=!decorative&&((strongRatio>=0.48&&meanDark>=strongDark*0.82)||hasCrispLineWall);
        const bothMajor=minCount>=productCount*0.12&&(strongRatio>=0.42||hasCrispLineWall);
        const ruinsShape=uSol<Math.max(solA,solB)-0.11||uSol<0.50;
        // 关节交叠极窄碎条（如耳机支臂伸入耳罩形成的 37×9 交叠狭条）：几乎无外轮廓、被 2+ 较大邻居夹死且面积极小
        const isJointOverlapSliver=(nbrCounts.get(smallRoot)||0)>=2&&extRatio<0.14
          &&minCount<Math.max(tinyLimit*2.6,statCount[bigRoot]*0.16)
          &&(sMinDimCur<=10||(sAspect>=2.8&&minCount<productCount*0.014))
          &&uSol>=Math.max(solA,solB)-0.08;
        const isNestedFeature=!isJointOverlapSliver&&((wrapRatio>=0.64&&minCount>=tinyLimit*0.8)
          ||(hasStrongWall&&minCount>=Math.max(tinyLimit*1.1,Math.min(sMinArea*0.6,productCount*0.008))&&!coAligned));
        const isTiny=minCount<tinyLimit;
        const isDiagonalBraceSplit=solA<0.62&&solB<0.62&&uSol>=0.76&&solGain>=0.14&&rec.len>=Math.sqrt(minCount)*0.7;
        const formsCleanVolume=!bothMajor&&!isNestedFeature&&(
          isDiagonalBraceSplit
          ||(!hasStrongWall&&uSol>=0.74&&solGain>=0.07&&rec.len>=Math.sqrt(minCount)*0.65)
          ||(!hasStrongWall&&coAligned&&minCount<productCount*0.045&&strongRatio<0.48)
        );
        const isWeakConstructionSeam=!hasStrongWall&&!isNestedFeature&&!ruinsShape&&lineRatio<0.68&&strongRatio<0.22&&meanDark<strongDark*0.76&&minCount<productCount*0.18;
        const isWireframeSplit=!hasStrongWall&&!isNestedFeature&&minCount<productCount*0.032&&improvesShape&&rec.len>=Math.sqrt(minCount)*0.75&&strongRatio<0.38&&meanDark<strongDark*0.88;
        const isCoarseMerge=decorative||granularity==='coarse'&&!hasStrongWall&&!isNestedFeature&&!bothMajor&&!ruinsShape&&minCount<productCount*0.045&&strongRatio<0.40;
        if(!(isTiny||isJointOverlapSliver||formsCleanVolume||isWeakConstructionSeam||isWireframeSplit||isCoarseMerge||(overCap&&!hasStrongWall&&!ruinsShape&&!isNestedFeature&&!bothMajor&&minCount<productCount*0.07))) continue;
        if(!decorative&&!isTiny&&!isJointOverlapSliver&&!isDiagonalBraceSplit&&(isNestedFeature||bothMajor||hasStrongWall)) continue;
        if(!isTiny&&!isJointOverlapSliver&&!formsCleanVolume&&ruinsShape) continue;
        const cost=meanDark*160+strongRatio*120+(isTiny?0:isJointOverlapSliver?8:45)+(formsCleanVolume?-105:0)+(isWeakConstructionSeam?-85:0)+(coAligned?-55:0)+(isWireframeSplit?-40:0)
          +(bothMajor?320:0)+(ruinsShape?300:0)+(isNestedFeature?260:0)+(hasStrongWall&&!isJointOverlapSliver?240:0)-(uSol-Math.min(solA,solB))*125-Math.min(30,rec.len*0.2);
        if(cost<bestCost){ bestCost=cost; bestPair=rec; }
      }
      if(!bestPair) break;
      const keep=statCount[bestPair.a]>=statCount[bestPair.b]?bestPair.a:bestPair.b;
      const drop=keep===bestPair.a?bestPair.b:bestPair.a;
      parent[drop]=keep;
      statCount[keep]+=statCount[drop];
      statMinX[keep]=Math.min(statMinX[keep],statMinX[drop]);
      statMaxX[keep]=Math.max(statMaxX[keep],statMaxX[drop]);
      statMinY[keep]=Math.min(statMinY[keep],statMinY[drop]);
      statMaxY[keep]=Math.max(statMaxY[keep],statMaxY[drop]);
      statPerim[keep]=Math.max(1,statPerim[keep]+statPerim[drop]-bestPair.len*2);
      statExtPerim[keep]+=statExtPerim[drop];
      statCount[drop]=0;
    }

    // 7. 剔除侧边环状把手/镂空提手围合出的背景透孔（如杯把内侧空白区：同时贴靠杯身与C形外环且落在C形外包络内），再逐个追踪轮廓
    const finalAdj=buildAdj().edges;
    const nbrMap=new Map();
    for(const rec of finalAdj.values()){
      if(!nbrMap.has(rec.a)) nbrMap.set(rec.a,[]);
      if(!nbrMap.has(rec.b)) nbrMap.set(rec.b,[]);
      nbrMap.get(rec.a).push({other:rec.b,len:rec.len});
      nbrMap.get(rec.b).push({other:rec.a,len:rec.len});
    }
    const bucketMap=new Map();
    const darkSumByLb=new Float64Array(numLabels+1);
    for(let i=0;i<n;i++){
      const rawLb=labels[i];
      if(!rawLb) continue;
      const lb=find(rawLb);
      darkSumByLb[lb]+=Math.max(0,bgLum-avgLum[i]);
      let b=bucketMap.get(lb);
      if(!b){ b={pixels:[],minX:sw,maxX:-1,minY:sh,maxY:-1}; bucketMap.set(lb,b); }
      b.pixels.push(i);
      const x=i%sw,y=(i-x)/sw;
      if(x<b.minX)b.minX=x; if(x>b.maxX)b.maxX=x; if(y<b.minY)b.minY=y; if(y>b.maxY)b.maxY=y;
    }
    const isLoopThroughHole=(lb,b)=>{
      const meanDk=darkSumByLb[lb]/Math.max(1,b.pixels.length);
      if(meanDk>=0.12) return false; // 孔内必须是浅色背景而非着色实心块
      if(statExtPerim[lb]>statPerim[lb]*0.12) return false;
      const nbrs=nbrMap.get(lb)||[];
      if(nbrs.length<2) return false;
      const boxH={x:b.minX,y:b.minY,width:b.maxX-b.minX+1,height:b.maxY-b.minY+1};
      let loopNb=null,bodyNb=null;
      for(const nb of nbrs){
        const cand=bucketMap.get(nb.other);
        if(!cand) continue;
        const boxC={x:cand.minX,y:cand.minY,width:cand.maxX-cand.minX+1,height:cand.maxY-cand.minY+1};
        const solC=cand.pixels.length/Math.max(1,boxC.width*boxC.height);
        const extC=statExtPerim[nb.other]/Math.max(1,statPerim[nb.other]);
        if(solC<0.72&&extC>=0.16&&boxContainment(boxH,boxC)>=0.70){
          loopNb=nb;
        }else if(cand.pixels.length>b.pixels.length*1.5){
          bodyNb=nb;
        }
      }
      return !!(loopNb&&bodyNb&&(loopNb.len+bodyNb.len)>=statPerim[lb]*0.65);
    };
    const parts=[...solidPartsRaw];
    const cleanTol=Math.max(1.4,tolerance*ds.scale*1.12);
    for(const [lb,b] of bucketMap.entries()){
      if(b.pixels.length<sMinPixels) continue;
      if(isLoopThroughHole(lb,b)) continue;
      const out=contour(b,sw,sh,cleanTol,sMinArea*0.5,sMinDim);
      if(out) parts.push(out);
    }
    // 8. 补捞未被闭合种子吸收的独立开放细笔迹（如台灯灯臂、支架、手柄等），避免被相邻闭合体块吞并或丢失；
    // 先排除已分配标签外沿 3px 皮肤区，防止粗描边（如 7px 线宽）的外侧像素被误当成独立悬空笔迹产生重复壳层。
    const labeledMask=new Uint8Array(n);
    for(let i=0;i<n;i++) if(labels[i]) labeledMask[i]=1;
    const labeledZone=dilateMask(labeledMask,sw,sh,3);
    const orphanInk=new Uint8Array(n);
    let orphanCount=0;
    for(let i=0;i<n;i++){
      if(lineMask[i]&&!labeledZone[i]&&!solidExclusion[i]){ orphanInk[i]=1; orphanCount++; }
    }
    if(orphanCount>=Math.max(12,Math.floor(sMinPixels*0.35))){
      const orphanThick=dilateMask(orphanInk,sw,sh,2);
      const minSpan=Math.min(sw,sh)*0.08;
      for(const comp of components(orphanThick,sw,sh,Math.max(16,Math.floor(sMinPixels*0.5)))){
        const cw=comp.maxX-comp.minX+1,ch=comp.maxY-comp.minY+1;
        if(Math.max(cw,ch)<minSpan) continue;
        const out=contour(comp,sw,sh,cleanTol,Math.max(24,sMinArea*0.25),Math.max(3,sMinDim*0.5));
        if(!out) continue;
        // 过滤粗描边外沿残环产生的巨型空心套壳：真实开放细笔迹实心率较高，且不会包住已拆出的多个内部部件
        if(comp.pixels.length<out.area*0.42) continue;
        const wrapsExisting=parts.some(existing=>boxContainment(existing.bounds,out.bounds)>=0.72);
        if(wrapsExisting) continue;
        parts.push(out);
      }
    }
    return dedupeParts(rescale(parts)).sort((a,b)=>b.area-a.area).slice(0,maxParts);
  }

  // 浅色实心图形的补检。只有常规线稿与渲染流程都没找到部件时，才按背景相对色差提取。
  function detectLowContrastRenderParts(rgba,width,height,bg,bgSpread,{minPixels=24,minArea=200,tolerance=2}={}){
    if(bgSpread>4) return [];
    const pixelCount=width*height;
    const corners=[0,width-1,pixelCount-width,pixelCount-1];
    if(corners.some(index=>rgba[index*4+3]<243)) return [];

    const [r,g,b]=bg;
    const minimumContrast=Math.max(5,bgSpread+2);
    const contrastAt=index=>{
      const p=index*4;
      return Math.max(Math.abs(rgba[p]-r),Math.abs(rgba[p+1]-g),Math.abs(rgba[p+2]-b));
    };
    let mask=null;
    for(let i=0;i<pixelCount;i++){
      if(rgba[i*4+3]<243||contrastAt(i)<=minimumContrast) continue;
      if(!mask) mask=new Uint8Array(pixelCount);
      mask[i]=1;
    }
    if(!mask) return [];

    const parts=[];
    const directions=[-1,1,-width,width];
    for(const region of components(mask,width,height,minPixels)){
      const {pixels,minX,minY,maxX,maxY}=region;
      if(minX<2||minY<2||maxX>width-3||maxY>height-3) continue;
      const boxArea=(maxX-minX+1)*(maxY-minY+1);
      if(pixels.length<boxArea*0.45) continue;

      // 柔和投影和渐变的等色线面积也可能很大，因此还要验证轮廓两侧的局部色差。
      let boundaryEdges=0, sharpEdges=0;
      for(const index of pixels){
        for(const step of directions){
          if(mask[index+step]) continue;
          boundaryEdges++;
          if(contrastAt(index-step)-contrastAt(index+2*step)>=3) sharpEdges++;
        }
      }
      if(sharpEdges<boundaryEdges*0.45) continue;
      const part=contour(region,width,height,tolerance,minArea);
      if(part) parts.push(part);
    }
    return parts;
  }

  // 在原分辨率下复查小型亮色内嵌件。仅在亮芯能独立闭合且形状吻合时更新轮廓。
  function refineBrightInset(part,host,rgba,width,height){
    const b=part.bounds,short=Math.min(b.width,b.height),long=Math.max(b.width,b.height);
    if(short<10||long>short*1.9||long>Math.min(512,Math.min(width,height)*.35)||part.area>host.area*.5) return part;
    const px=(x,y)=>{
      if(x<0||y<0||x>=width||y>=height) return NaN;
      const i=(Math.floor(y)*width+Math.floor(x))*4;
      if(rgba[i+3]<90) return NaN;
      return .299*rgba[i]+.587*rgba[i+1]+.114*rgba[i+2];
    };
    const {x:mx,y:my}=part.centroid;
    const rx=b.width/2,ry=b.height/2;
    const x0=Math.floor(mx-1.45*rx),y0=Math.floor(my-1.45*ry);
    const w=Math.ceil(2.9*rx)+2,h=Math.ceil(2.9*ry)+2;
    if(x0<0||y0<0||x0+w>width||y0+h>height) return part;
    const median=values=>values.sort((x,y)=>x-y)[values.length>>1];
    // 从亮芯与外围的明暗差确定局部阈值，忽略局部高光和透明区域。
    const inner=[],outer=[];
    for(let k=0;k<32;k++){
      const t=Math.PI*k/16,dx=rx*Math.cos(t),dy=ry*Math.sin(t);
      inner.push(px(mx+dx*.55,my+dy*.55));
      let low=255;
      for(let r=.82;r<=1.4;r+=1/long) low=Math.min(low,px(mx+dx*r,my+dy*r));
      outer.push(low);
    }
    if(!inner.every(Number.isFinite)||!outer.every(Number.isFinite)) return part;
    const light=median(inner),dark=median(outer);
    if(!(light>155&&light-dark>34&&inner[28]-inner[3]<42)) return part;
    const threshold=(light+dark)/2;
    const local=new Uint8Array(w*h);
    for(let y=0;y<h;y++) for(let x=0;x<w;x++) if(px(x0+x,y0+y)>threshold) local[y*w+x]=1;
    const mid=(Math.floor(my)-y0)*w+Math.floor(mx)-x0;
    const core=components(local,w,h,20).find(c=>c.pixels.includes(mid));
    if(!core||core.minX===0||core.minY===0||core.maxX===w-1||core.maxY===h-1) return part;
    const count=core.pixels.length;
    if(count<part.area*.62||count>part.area*2) return part;

    // 实心椭圆主轴方差为半轴长平方的 1/4，二阶中心矩同时给出旋转方向。
    let sx=0,sy=0,sxx=0,syy=0,sxy=0;
    for(const idx of core.pixels){
      const x=idx%w,y=(idx-x)/w;
      sx+=x; sy+=y; sxx+=x*x; syy+=y*y; sxy+=x*y;
    }
    const u=sx/count,v=sy/count,cx=x0+u+.5,cy=y0+v+.5;
    const xx=sxx/count-u*u,yy=syy/count-v*v,xy=sxy/count-u*v;
    const theta=.5*Math.atan2(2*xy,xx-yy),cos=Math.cos(theta),sin=Math.sin(theta);
    const d=Math.hypot(xx-yy,2*xy);
    const major=Math.sqrt(2*(xx+yy+d)),minor=Math.sqrt(2*(xx+yy-d));
    if(!(minor>=5&&major<=minor*1.9)||Math.hypot(cx-mx,cy-my)>Math.max(1.5,short*.07)) return part;
    let outliers=0;
    for(const i of core.pixels){
      const x=i%w-u,y=Math.floor(i/w)-v;
      if(((x*cos+y*sin)/major)**2+((y*cos-x*sin)/minor)**2>1) outliers++;
    }
    if(outliers>count*.025||Math.PI*major*minor>count*1.015) return part;

    // 沿椭圆向外寻找暗环结束时的亮度回升。只有多个方向的峰值位置和环带亮度均一致才取外径。
    const peaks=[],colors=[],directions=[];
    const rays=64;
    for(let k=0;k<rays;k++){
      const t=Math.PI*2*k/rays,dx=major*Math.cos(t),dy=minor*Math.sin(t);
      const vx=dx*cos-dy*sin,vy=dx*sin+dy*cos;
      directions.push({vx,vy});
      const radius=Math.hypot(vx,vy),delta=.25/radius;
      // 高分辨率下过渡可能横跨多像素，用对称窗口测梯度，使采样点位于边缘中心。
      const step=Math.max(.125,Math.min(1.8,(minor-15)*.075))/radius;
      let peak=0,best=0;
      let tone=255;
      for(let r=1+delta;r<=1.36;r+=delta){
        if(r<=1.16) tone=Math.min(tone,px(cx+vx*r,cy+vy*r));
        const prev=px(cx+vx*(r-step),cy+vy*(r-step));
        const next=px(cx+vx*(r+step),cy+vy*(r+step));
        if(next-prev>peak&&r>1+.65/minor&&prev<threshold){
          peak=next-prev; best=r;
        }
      }
      if(!Number.isFinite(tone)) return part;
      colors.push(tone);
      if(peak>=4) peaks.push(best);
    }
    const ratio=median(peaks)||1;
    const agree=peaks.filter(p=>Math.abs(p-ratio)*minor<=Math.max(.85,minor*.055)).length;
    const band=median(colors);
    const uniform=colors.filter(p=>Math.abs(p-band)<12).length;
    let scale=1;
    if(agree>=Math.max(rays/3,peaks.length*.8)&&uniform>=rays*.82&&ratio>=1+1.05/minor&&ratio<=1.30){
      // 再检查同一半径两侧的整体对比度，防止将无环表面上的随机噪声当作第二条边。
      const r1=ratio+Math.max(.08,1.5/minor);
      const outside=directions.map(({vx,vy})=>px(cx+vx*r1,cy+vy*r1));
      if(outside.every(Number.isFinite)&&median(outside)-band>=3.5) scale=ratio;
    }
    if(count*scale*scale<part.area*.9) return part;
    const points=Array.from({length:32},(_,k)=>{
      const t=Math.PI*k/16,dx=scale*major*Math.cos(t),dy=scale*minor*Math.sin(t);
      return {x:cx+dx*cos-dy*sin,y:cy+dx*sin+dy*cos};
    });
    if(!points.every(pt=>pointInPolygon(pt,host.points))||!isValidRing(points)) return part;
    return {...part,points,area:area(points),bounds:bounds(points),centroid:centroidOf(points),pixels:Math.round(count*scale*scale)};
  }

  // 统一入口：自动识别线稿、白底灰模/马克笔渲染或三维渲染图，按轮廓线拆分为多个可编辑部件并输出结构化布局解析
  // 双支腿与贯穿横梁相交时，封闭面会额外包含中间的空气和两个交叉格。
  // 仅在上下支腿、同宽交叉格、横梁和顶板能相互印证时重新组装。
  function recoverBracedFrame(layout,width,height,maxParts){
    const parts=layout.parts;
    if(parts.length<8||parts.length>11)return layout;
    const right=b=>b.x+b.width,bottom=b=>b.y+b.height,mid=b=>b.x+b.width/2;
    const plate=parts.find(p=>p.bounds.width>5*p.bounds.height&&p.bounds.y===layout.subjectBounds.y);
    if(!plate)return layout;
    const top=plate.bounds;
    const uprights=parts.filter(({bounds:b})=>b.height>2.5*b.width&&Math.abs(b.y-bottom(top))<top.height*.2)
      .map(p=>p.bounds).sort((a,b)=>a.x-b.x);
    if(uprights.length!==2)return layout;
    const [left,other]=uprights;
    if(Math.abs(left.width-other.width)>left.width*.25||Math.abs(bottom(left)-bottom(other))>top.height*.2||
      left.x<top.x||right(other)>right(top)||other.x-right(left)<left.width)return layout;
    const gap=parts.find(({bounds:b})=>Math.abs(b.y-left.y)<top.height*.2&&
      Math.abs(b.height-left.height)<top.height*.25&&Math.abs(b.x-right(left))<left.width*.3&&Math.abs(right(b)-other.x)<other.width*.3);
    if(!gap)return layout;
    const beam=parts.find(({bounds:b})=>Math.abs(b.y-bottom(left))<top.height*.2&&b.width>4*b.height&&
      Math.abs(b.x-gap.bounds.x)<left.width*.3&&Math.abs(right(b)-right(gap.bounds))<other.width*.3)?.bounds;
    if(!beam)return layout;
    const row=parts.filter(({bounds:b})=>Math.abs(b.y-beam.y)<beam.height*.22&&Math.abs(b.height-beam.height)<beam.height*.25)
      .map(p=>p.bounds).sort((a,b)=>a.x-b.x);
    const feet=uprights.map(post=>parts.find(({bounds:b})=>Math.abs(b.y-bottom(beam))<beam.height*.2&&
      Math.abs(mid(b)-mid(post))<post.width*.4&&b.height>beam.height&&Math.abs(b.width-post.width)<post.width*.35)?.bounds);
    if(feet.some(b=>!b)||Math.abs(bottom(feet[0])-bottom(feet[1]))>beam.height*.3||row.length+6!==parts.length)return layout;
    if(!uprights.every(post=>row.some(b=>Math.abs(mid(b)-mid(post))<post.width*.32&&b.width>post.width*.55)))return layout;
    if(row.some((b,i)=>i&&Math.abs(b.x-right(row[i-1]))>beam.height*.25))return layout;
    const polygon=points=>({points,bounds:bounds(points),area:area(points),centroid:centroidOf(points)});
    const posts=uprights.map((post,i)=>{
      const foot=feet[i],w=Math.min(post.width,foot.width);
      const x=mid(post)+(mid(post)-mid(foot))*post.height/(post.height+foot.height+2*beam.height);
      return polygon([{x:x-w/2,y:bottom(top)},{x:x+w/2,y:bottom(top)},
        {x:right(foot),y:bottom(foot)},{x:foot.x,y:bottom(foot)}]);
    });
    const x=row[0].x,end=right(row.at(-1));
    const rail=polygon([{x,y:beam.y},{x:end,y:beam.y},{x:end,y:bottom(beam)},{x,y:bottom(beam)}]);
    const recovered=parseLayout([plate,...posts,rail],width,height,{maxParts,alignSymmetry:false});
    if(recovered.parts.length!==4)return layout;
    for(const item of recovered.parts){
      const b=item.bounds;
      item.frameRole=b.height>b.width?'支杆':b.y<beam.y?'上盖':'横梁';
      if(item.frameRole!=='上盖')item.layout.proportionClass='stem';
    }
    return recovered;
  }

  function samplePartColor(part,rgba,width,height){
    const pts=part.points,b=part.bounds||bounds(pts);
    const step=Math.max(1,Math.round(Math.sqrt(Math.max(1,b.width*b.height)/400)));
    let r=0,g=0,bl=0,cnt=0;
    const y0=Math.max(0,Math.floor(b.y)),y1=Math.min(height-1,Math.ceil(b.y+b.height));
    const x0=Math.max(0,Math.floor(b.x)),x1=Math.min(width-1,Math.ceil(b.x+b.width));
    for(let y=y0;y<=y1;y+=step) for(let x=x0;x<=x1;x+=step){
      if(!pointInPolygon({x,y},pts)) continue;
      const o=(y*width+x)*4;
      if(rgba[o+3]<128) continue;
      r+=rgba[o]; g+=rgba[o+1]; bl+=rgba[o+2]; cnt++;
    }
    if(!cnt) return '';
    const hex=v=>Math.max(0,Math.min(255,Math.round(v))).toString(16).padStart(2,'0');
    return '#'+hex(r/cnt)+hex(g/cnt)+hex(bl/cnt);
  }

  function joinCylinderFaces(parts){
    if(parts.length!==2)return parts;
    const [cap,body]=parts.slice().sort((a,b)=>a.bounds.y-b.bounds.y);
    const c=cap.bounds,b=body.bounds;
    if(c.height<c.width*.12||c.height>c.width*.45||b.height<c.height*2.5||
      Math.abs(c.width-b.width)>b.width*.04||Math.abs(c.x-b.x)>b.width*.035||
      Math.abs(b.y-c.y-c.height*.6)>c.height*.2)return parts;
    const u=p=>2*(p.x-c.x)/c.width-1,v=p=>2*(p.y-c.y)/c.height-1;
    // One ellipse and matching concave/convex arcs at both ends of a straight wall.
    if(cap.points.length<10||cap.points.some(p=>Math.abs(Math.hypot(u(p),v(p))-1)>.19))return parts;
    const bottom=b.y+b.height;
    for(const x of [-.65,0,.65]){
      const ys=[];
      body.points.forEach((p,i)=>{
        const q=body.points[(i+1)%body.points.length];
        if((u(p)>x)!==(u(q)>x))ys.push(p.y+(q.y-p.y)*(x-u(p))/(u(q)-u(p)));
      });
      const sag=(1-Math.sqrt(1-x*x))*c.height/2;
      if(ys.length!==2||Math.abs(Math.min(...ys)+sag-c.y-c.height)>c.height*.12||
        Math.abs(Math.max(...ys)+sag-bottom)>c.height*.12)return parts;
    }
    const points=convexOutline([...cap.points,...body.points]);
    if(Math.abs(area(points)/(body.area+cap.area)-1)>.045)return parts;
    return [{points,area:area(points),bounds:bounds(points),centroid:centroidOf(points),pixels:body.pixels+cap.pixels}];
  }

  // Revisit a possible collapsed stack at native resolution. A second pass must explain
  // the same ink with long parallel regions and retain every other substantial part.
  function resolveThinLayers(parts,rgba,w,h,bg,opts){
    const span=Math.max(w,h);
    if(span<720||parts.length<2||opts.granularity==='coarse')return parts;
    const horizontal=b=>b.width>=b.height;
    const length=b=>Math.max(b.width,b.height),breadth=b=>Math.min(b.width,b.height);
    const hosts=parts.filter(({bounds:b})=>length(b)>span*.28&&length(b)>breadth(b)*1.8&&
      breadth(b)>span*.06&&parts.some(({bounds:q})=>q!==b&&horizontal(q)===horizontal(b)&&
        length(q)>length(b)*.6&&length(q)>breadth(q)*4));
    if(!hosts.length)return parts;
    const detail=detectLineArtParts(rgba,w,h,bg,{...opts,analysisSize:Math.min(1080,span)});
    if(detail.length<=parts.length||detail.length>parts.length+6)return parts;
    const total=list=>list.reduce((sum,p)=>sum+p.area,0);
    if(Math.abs(total(detail)/total(parts)-1)>.13)return parts;
    for(const host of hosts){
      const b=host.bounds;
      const layers=detail.filter(({bounds:q})=>horizontal(q)===horizontal(b)&&length(q)>length(b)*.42&&
        boxContainment(q,b)>.80);
      if(layers.length<2||!layers.some(({bounds:q})=>length(q)>breadth(q)*5))continue;
      const main=layers.reduce((a,b)=>a.area>b.area?a:b);
      if(main.area>=host.area*.94||Math.abs(total(layers)/host.area-1)>.16)continue;
      if(parts.some(p=>p!==host&&p.area>host.area*.04&&!detail.some(q=>boxIou(p.bounds,q.bounds)>.56)))continue;
      return opts.granularity==='fine'?detail:detail.filter(p=>p.area>host.area*.015||
        parts.some(q=>boxIou(p.bounds,q.bounds)>.48));
    }
    return parts;
  }

  // Shading can isolate a sliver on a curved or metallic surface. Require either
  // chromaticity agreement with higher-resolution union confirmation, or tightly
  // co-located achromatic/metallic specular-vs-shadow bands along the same strip.
  function resolveShading(parts,rgba,w,h,bg,opts){
    if(Math.max(w,h)<680||parts.length<3||opts.granularity==='fine')return parts;
    const sampleMeta=list=>list.map(p=>{
      const hex=samplePartColor(p,rgba,w,h);
      if(!hex)return null;
      const rgb=hex.slice(1).match(/../g).map(s=>parseInt(s,16));
      const peak=Math.max(...rgb),lo=Math.min(...rgb),chroma=peak-lo;
      const lum=.299*rgb[0]+.587*rgb[1]+.114*rgb[2];
      let hue=-1;
      if(chroma>16){
        const [r,g,b]=rgb;
        if(peak===r) hue=((g-b)/chroma+6)%6*60;
        else if(peak===g) hue=((b-r)/chroma+2)*60;
        else hue=((r-g)/chroma+4)*60;
      }
      return {rgb,peak,chroma,lum,hue,norm:peak>55&&chroma>42?rgb.map(v=>v/peak):null};
    });
    const hueDiff=(a,b)=>{const d=Math.abs(a-b);return Math.min(d,360-d);};
    let current=parts.slice(),detail;
    for(let pass=0;pass<3&&current.length>=3;pass++){
      const meta=sampleMeta(current);
      let changed=false;
      for(let i=0;i<current.length&&!changed;i++)for(let j=i+1;j<current.length&&!changed;j++){
        const mi=meta[i],mj=meta[j];
        if(!mi||!mj)continue;
        const a=current[i].area>=current[j].area?current[i]:current[j];
        const b=a===current[i]?current[j]:current[i];
        const bb=b.bounds,ab=a.bounds;
        const sameHue=mi.hue>=0&&mj.hue>=0&&hueDiff(mi.hue,mj.hue)<=14;
        // Same-plastic nested molded emboss or specular highlight strip of identical hue (handles white specular desaturation)
        if(sameHue&&boxContainment(bb,ab)>=.85&&b.area<a.area*.85&&b.area>a.area*.015&&
          Math.abs(mi.lum-mj.lum)<=45&&(b.area>a.area*.08||Math.max(bb.width,bb.height)>=Math.min(bb.width,bb.height)*3)){
          current=current.filter(p=>p!==b);
          changed=true;
          continue;
        }
        const chromatic=mi.norm&&mj.norm&&!mi.norm.some((v,k)=>Math.abs(v-mj.norm[k])>.085);
        if(chromatic){
          if(b.area>a.area*.38||Math.max(bb.width,bb.height)<Math.min(bb.width,bb.height)*2.3||
            boxContainment(bb,ab)>.92)continue;
          const union=bounds([...a.points,...b.points]);
          if(union.width>1.3*ab.width||union.height>1.3*ab.height)continue;
          detail??=detectRenderParts(rgba,w,h,bg,{...opts,analysisSize:720});
          if(detail.length!==current.length-1)continue;
          const merged=detail.find(p=>boxIou(p.bounds,union)>.90&&Math.abs(p.area/(a.area+b.area)-1)<.09);
          if(!merged||current.some((p,k)=>k!==i&&k!==j&&!detail.some(q=>q!==merged&&boxIou(p.bounds,q.bounds)>.78)))continue;
          current=current.filter(p=>p!==b).map(p=>p===a?merged:p);
          changed=true;
          continue;
        }
        // Achromatic/metallic specular highlight vs shadow band along the same elongated part,
        // or tiny elongated rim/edge shading sliver clinging to a much larger neighbor of compatible tone.
        const achromatic=mi.chroma<=28&&mj.chroma<=28&&mi.lum>=50&&mj.lum>=50&&
          Math.abs(mi.lum-mj.lum)>=8&&Math.abs(mi.lum-mj.lum)<=90;
        const aspectA=Math.max(ab.width,ab.height)/Math.max(1,Math.min(ab.width,ab.height));
        const aspectB=Math.max(bb.width,bb.height)/Math.max(1,Math.min(bb.width,bb.height));
        const sameAxis=(ab.width>=ab.height)===(bb.width>=bb.height);
        const contain=boxContainment(bb,ab),iou=boxIou(ab,bb);
        const metallicBand=achromatic&&sameAxis&&aspectA>=2.2&&aspectB>=2.2&&contain>=.72&&iou>=.55;
        const gapX=Math.max(0,Math.max(bb.x-(ab.x+ab.width),ab.x-(bb.x+bb.width)));
        const gapY=Math.max(0,Math.max(bb.y-(ab.y+ab.height),ab.y-(bb.y+bb.height)));
        const rimTone=achromatic||(mi.norm&&mj.norm&&!mi.norm.some((v,k)=>Math.abs(v-mj.norm[k])>.13));
        const rimSliver=rimTone&&b.area<a.area*.14&&b.area<w*h*.012&&aspectB>=2.3&&
          Math.hypot(gapX,gapY)<=4&&(contain>=.35||iou>=.12);
        if(!metallicBand&&!rimSliver)continue;
        const union=bounds([...a.points,...b.points]);
        if(union.width>(rimSliver?1.16:1.18)*ab.width||union.height>(rimSliver?1.16:1.18)*ab.height)continue;
        const hull=convexOutline([...a.points,...b.points]);
        const hullArea=area(hull);
        if(hullArea>(a.area+b.area)*(rimSliver?1.24:1.45))continue;
        const swallowsOther=current.some((p,k)=>k!==i&&k!==j&&p.centroid&&pointInPolygon(p.centroid,hull));
        if(swallowsOther)continue;
        const merged={points:hull,area:hullArea,bounds:bounds(hull),centroid:centroidOf(hull),pixels:(a.pixels||0)+(b.pixels||0)};
        current=current.filter(p=>p!==b).map(p=>p===a?merged:p);
        changed=true;
      }
      if(!changed)break;
    }
    // Strip flat low-chroma studio ground contact-shadow strip sitting directly under the product base
    // (preserves dark rubber feet and warm/colored feet).
    if(bg&&current.length>=3){
      const br=bg.r??bg[0],bgG=bg.g??bg[1],bb=bg.b??bg[2];
      const bgLum=.299*br+.587*bgG+.114*bb;
      const bgChroma=Math.max(br,bgG,bb)-Math.min(br,bgG,bb);
      if(bgLum>=195&&bgChroma<=18){
        const meta=sampleMeta(current);
        const totalArea=current.reduce((s,p)=>s+p.area,0);
        const maxBottom=Math.max(...current.map(p=>p.bounds.y+p.bounds.height));
        current=current.filter((p,idx)=>{
          const m=meta[idx],b=p.bounds;
          if(!m)return true;
          const isBottomShadow=b.y+b.height>=maxBottom-8&&b.width>=b.height*3.5&&
            m.chroma<=14&&Math.abs(bgLum-m.lum)<=52&&p.area<totalArea*.10;
          if(!isBottomShadow)return true;
          const hasAbove=current.some((q,k)=>k!==idx&&q.bounds.y+q.bounds.height<=b.y+b.height*.55&&
            Math.min(q.bounds.x+q.bounds.width,b.x+b.width)-Math.max(q.bounds.x,b.x)>b.width*.55);
          return !hasAbove;
        });
      }
    }
    return current;
  }

  // Small closed controls can disappear when the working grid is downsampled.
  // Inspect native ink only inside a large housing. A hatch or open stroke lacks
  // the enclosed white centre and the surrounding stroke in all four directions.
  function recoverControls(parts,ink,w,h,opts){
    const hosts=parts.filter(p=>p.area>w*h*.045);
    if(!hosts.length||opts.granularity==='coarse'||w*h>4200000)return parts;
    const min=Math.max(9,Math.min(w,h)*.012),found=[];
    for(const comp of components(dilateMask(ink,w,h,1),w,h,Math.round(min*3))){
      const {minX:l,minY:t,maxX:r,maxY:b}=comp;
      const width=r-l,height=b-t,short=Math.min(width,height),long=Math.max(width,height);
      if(short<min||short>Math.min(w,h)*.075||long>short*14||long>w*.3)continue;
      const box={x:l,y:t,width,height},cx=(l+r)>>1,cy=(t+b)>>1;
      if(ink[cy*w+cx]||parts.some(p=>boxIou(p.bounds,box)>.36))continue;
      const host=hosts.find(p=>p.area>width*height*18&&boxContainment(box,p.bounds)>.995&&
        [[cx,t],[cx,b],[l,cy],[r,cy]].every(([x,y])=>pointInPolygon({x,y},p.points)));
      if(!host)continue;
      const ring=contour(comp,w,h,1.1,Math.max(60,(opts.minArea||200)*.55));
      if(!ring||ring.area<width*height*.67||comp.pixels.length>ring.area*.89)continue;
      // Reject lettering, open strokes and cross-hatching. Sample the original ink,
      // so dilation cannot invent a missing wall.
      const across=(x,y,dx,dy,n)=>{
        for(let i=0;i<=n;i++,x+=dx,y+=dy)if(ink[y*w+x])return true;
        return false;
      };
      if(![-.2,0,.2].every(f=>{
        const x=cx+Math.round(width*f),y=cy+Math.round(height*f);
        return across(x,t,0,1,height*.32)&&across(x,b,0,-1,height*.32)&&
          across(l,y,1,0,width*.32)&&across(r,y,-1,0,width*.32);
      }))continue;
      const fill=ring.area/(width*height);
      const circular=long<short*1.22&&Math.abs(fill-Math.PI/4)<.1;
      if(!circular&&fill<.8)continue;
      if(hullArea(ring.points)>ring.area*1.18)continue;
      ring.points=ring.points.map(p=>({x:cx+(p.x-cx)*(1-3/width),y:cy+(p.y-cy)*(1-3/height)}));
      ring.area=area(ring.points);ring.bounds=bounds(ring.points);ring.centroid=centroidOf(ring.points);
      found.push({ring,host,circular,short,long});
      if(found.length>opts.maxParts*3)return parts;
    }
    // Repeated narrow slots require a matching neighbour. Isolated round controls
    // require a second inset in the same enclosure to avoid treating dots as parts.
    const extra=found.filter(a=>found.some(b=>a!==b&&a.host===b.host&&
      Math.abs(a.short-b.short)<a.short*.25&&Math.abs(a.long-b.long)<a.long*.25)||
      a.circular&&parts.some(p=>p!==a.host&&boxContainment(p.bounds,a.host.bounds)>.98&&p.area<a.host.area*.2));
    return parts.concat(extra.map(a=>a.ring)).slice(0,opts.maxParts);
  }

  // A thin panel can connect several raised keys at analysis resolution.
  // Look for repeated closed caps in the original ink, including staggered rows.
  function splitRaisedKeys(parts,rgba,w,h,opts,repair=false){
    if(parts.length<3||opts.maxParts<6||w*h>4200000)return parts;
    const soft=repair==='soft';
    const seal=repair===true||repair==='seal';
    const min=Math.max(12,Math.min(w,h)*.038);
    const minFaceArea=Math.max(16,Math.round(w*h*.000075));
    // Broken strokes can connect a cap to its surroundings; low-res bilinear images
    // soften ink into mid-grey. Retry with either a wider seal or a softer ink threshold.
    const th=soft?.72:seal?.50:.59;
    const rawInk=binarize(rgba,w,h,th);
    const white=(soft?rawInk:dilateMask(rawInk,w,h,seal?2:1)).map(v=>1-v);
    const faces=[];
    for(const region of components(white,w,h,Math.max(10,Math.round(min*min*.15)))){
      if(!region.minX||!region.minY||region.maxX===w-1||region.maxY===h-1)continue;
      const width=region.maxX-region.minX+1,height=region.maxY-region.minY+1;
      if(width<min||width>min*4||height>width*.75)continue;
      const face=contour(region,w,h,1,minFaceArea);
      if(face)faces.push({points:face.points,width,height,fill:face.pixels/(width*height),...face.centroid});
    }
    const caps=faces.filter(f=>f.width>=f.height*(seal?2.7:2.6)&&f.width<=f.height*(soft?6.0:5.5)&&
      f.fill>(repair?.40:.58)&&f.fill<(soft?.92:.88)&&hullArea(f.points)<area(f.points)*(repair?2.2:1.45));
    if(caps.length<3||caps.length>opts.maxParts*2)return parts;
    // Require two neighbouring raised faces with distinct side walls. A row
    // of flat slots or isolated elliptical seams is not enough.
    const sides=new Map();
    for(const cap of caps){
      const side=faces.find(f=>!caps.includes(f)&&Math.abs(f.x-cap.x)<cap.width*.18&&
        f.y>cap.y&&f.y-cap.y<cap.width*.56&&Math.abs(f.width-cap.width)<cap.width*.24&&
        f.height>cap.height*(soft?.85:1)&&f.fill>(repair?.48:.55));
      if(side)sides.set(cap,side);
    }
    const near=(a,b)=>Math.abs(a.width-b.width)<a.width*.4&&
      Math.abs(a.y-b.y)<a.width*.8&&Math.abs(a.x-b.x)<a.width*1.5;
    const raised=[...sides.keys()];
    const anchors=raised.filter(a=>raised.some(b=>sides.get(a)!==sides.get(b)&&near(a,b)));
    if(anchors.length<2)return parts;
    const group=caps.filter(c=>anchors.some(a=>near(a,c)));
    if(group.length<3||group.length>opts.maxParts/2)return parts;
    const keys=group.map(cap=>{
      const points=convexOutline(cap.points.concat(sides.get(cap)?.points||[]));
      const size=area(points);
      return {raisedKey:true,points,bounds:bounds(points),area:size,centroid:centroidOf(points),pixels:Math.round(size)};
    });
    if(keys.some(k=>k.area<(opts.minArea??200)*(repair?.55:1)))return parts;
    // Replace overlapping detections and thin merged outlines, preserving
    // the main housing even when its projection includes the key centres.
    const keep=parts.filter(p=>{
      const b=p.bounds;
      if(keys.some((k,i)=>boxIou(k.bounds,b)>.42||
        (b.width<k.bounds.width*1.4&&b.height<k.bounds.height*3&&pointInPolygon(group[i],p.points))))return false;
      return b.width<1.7*b.height||p.area>b.width*b.height*.52||
        !parts.some(other=>other.area>p.area*3)||group.filter(c=>pointInPolygon(c,p.points)).length<2;
    });
    if(keep.length===parts.length&&!repair)return parts;
    return keep.sort((a,b)=>b.area-a.area).slice(0,opts.maxParts-keys.length).concat(keys);
  }

  // Recover small recessed controls with a closed outer bezel and two
  // neighbouring cavities. A seam, text stroke or single spot is insufficient.
  function recoverPanelControls(parts,rgba,w,h,limit){
    if(!parts.length||limit<14||w*h>4200000)return parts;
    const short=Math.min(w,h);
    const passes=short<720?[{th:.59,dilate:0},{th:.68,dilate:0},{th:.59,dilate:1}]:[{th:.59,dilate:0}];
    for(const pass of passes){
      const rawInk=binarize(rgba,w,h,pass.th);
      const ink=pass.dilate?dilateMask(rawInk,w,h,pass.dilate):rawInk;
      const controls=components(ink,w,h,Math.max(18,short*.14)).filter(r=>{
        const a=r.maxX-r.minX,b=r.maxY-r.minY;
        return a>short*.055&&a<short*.32&&b>short*.035&&a>b*1.25&&a<b*3.8&&r.pixels.length<a*b*(pass.dilate?.72:.52);
      });
      if(!controls.length||controls.length>24)continue;
      const faces=components(ink.map(x=>1-x),w,h,Math.max(14,w*h*.00022));
      const result=parts.slice();
      let added=0;
      for(const r of controls){
        const width=r.maxX-r.minX,height=r.maxY-r.minY;
        const outer={x:r.minX,y:r.minY,width,height};
        const center={x:r.minX+width/2,y:r.minY+height/2};
        if(!parts.some(p=>p.area>width*height*6&&pointInPolygon(center,p.points)))continue;
        if(result.some(p=>boxIou(outer,p.bounds)>.32))continue;
        const inside=faces.filter(f=>f.minX>r.minX&&f.maxX<r.maxX&&f.minY>r.minY&&f.maxY<r.maxY&&
          f.pixels.length>width*height*(pass.dilate?.07:.10));
        if(inside.length!==2)continue;
        const button=inside.find(f=>{
          const dx=f.maxX-f.minX,dy=f.maxY-f.minY;
          return dx>width*.20&&dx<width*.62&&dy>height*.42&&dy<height*.95&&f.pixels.length>dx*dy*(pass.dilate?.58:.65);
        });
        if(!button)continue;
        // Reserve room for a verified pair before layout truncation.
        if(result.length+2>limit){
          const spare=result.filter(p=>!p.raisedKey&&!p.panelRole&&p.area<width*height*.55)
            .sort((a,b)=>a.area-b.area).slice(0,result.length+2-limit);
          if(result.length+2-spare.length>limit)continue;
          for(const p of spare)result.splice(result.indexOf(p),1);
        }
        for(const [region,panelRole] of [[r,'面板框'],[button,'滑键']]){
          const points=convexOutline(region.pixels.map(i=>({x:i%w,y:Math.floor(i/w)})));
          const size=area(points);
          result.push({panelRole,points,bounds:bounds(points),area:size,centroid:centroidOf(points),pixels:Math.round(size)});
        }
        added++;
      }
      if(added)return result;
    }
    return parts;
  }

  // Two open strokes following the same arch describe a single strap.
  // Sample their actual upper envelopes instead of closing the entire void.
  function recoverArch(parts,rgba,w,h,limit){
    if(parts.length<2||w*h>4200000)return parts;
    const candidates=components(binarize(rgba,w,h,.68),w,h,Math.max(30,Math.min(w,h)*.16))
      .filter(c=>{
        const width=c.maxX-c.minX,height=c.maxY-c.minY;
        return width>w*.1&&width>height*1.4&&width<height*4&&c.minY<h*.28&&
          c.pixels.length<width*height*.2;
      }).sort((a,b)=>a.minY-b.minY);
    for(const a of candidates){
      const d=a.maxX-a.minX,cx=(a.maxX+a.minX)/2;
      const b=candidates.find(c=>c.minY>a.minY+d*.018&&c.minY<a.minY+d*.13&&
        c.minX>a.minX&&c.maxX<a.maxX&&c.maxX-c.minX>d*.72&&
        Math.abs((c.maxX+c.minX)/2-cx)<d*.05&&Math.abs(c.maxY-a.maxY)<d*.09);
      if(!b)continue;
      const host=parts.find(p=>p.bounds.width>d*.95&&Math.abs(p.centroid.x-cx)<d*.12&&
        p.bounds.y>=a.maxY-d*.04&&p.bounds.y<a.maxY+d*.18);
      if(!host)continue;
      function arc(c){
        const top=new Map();
        for(const i of c.pixels)top.set(i%w,Math.min(top.get(i%w)??h,Math.floor(i/w)));
        return Array.from({length:25},(_,j)=>{
          const x=Math.round(c.minX+(c.maxX-c.minX)*j/24);
          return {x,y:top.get(x)};
        });
      }
      const outer=arc(a),inner=arc(b);
      if([outer,inner].some(pts=>pts.some(p=>p.y==null)||Math.min(pts[0].y,pts[24].y)-pts[12].y<d*.2))continue;
      const points=outer.concat(inner.reverse()),size=area(points);
      if(size<d*d*.013||size>d*d*.21)continue;
      const keep=parts.filter(p=>p.bounds.y>a.maxY||p.bounds.y+p.bounds.height>a.maxY+d*.06||
        p.bounds.x<a.minX-d*.04||p.bounds.x+p.bounds.width>a.maxX+d*.04);
      if(keep.length>=limit)continue;
      // Small circles sitting inside a larger panel can be missed after
      // downsampling. Require a closed, nearly round edge with a clear host.
      for(const dot of components(binarize(rgba,w,h,.68),w,h,18)){
        if(keep.length+1>=limit)break;
        const width=dot.maxX-dot.minX,height=dot.maxY-dot.minY;
        const center={x:(dot.minX+dot.maxX)/2,y:(dot.minY+dot.maxY)/2};
        if(width<d*.055||width>d*.34||Math.abs(width-height)>width*.12||center.y<a.maxY||
          !keep.some(p=>p.area>width*height*4&&pointInPolygon(center,p.points))||
          keep.some(p=>p.bounds.width<width*2&&pointInPolygon(center,p.points)))continue;
        const outline=convexOutline(dot.pixels.map(i=>({x:i%w,y:Math.floor(i/w)})));
        const areaPx=area(outline);
        if(areaPx>width*height*.68&&areaPx<width*height*.87)keep.push({points:outline,centroid:center,
          bounds:bounds(outline),area:areaPx,pixels:Math.round(areaPx)});
      }
      return keep.concat({points,bounds:bounds(points),area:size,centroid:centroidOf(points),
        pixels:Math.round(size),strap:true});
    }
    return parts;
  }
  // A narrow annulus with repeated profiles and a hub encloses air between blades.
  function radialAssembly(parts,rgba,w,h,limit){
    if(parts.length<3||w*h>4200000||limit<6)return null;
    const ink=binarize(rgba,w,h,.68);
    const faces=components(ink.map(v=>1-v),w,h,Math.max(18,w*h*.00016))
      .filter(c=>c.minX&&c.minY&&c.maxX<w-1&&c.maxY<h-1)
      .map(c=>({c,x:(c.minX+c.maxX)/2,y:(c.minY+c.maxY)/2,w:c.maxX-c.minX,h:c.maxY-c.minY}));
    if(faces.length>120)return null;
    for(const rim of faces){
      const d=rim.w,fill=rim.c.pixels.length/(d*rim.h);
      if(d<Math.min(w,h)*.23||Math.abs(d-rim.h)>d*.05||fill<.06||fill>.28)continue;
      const distance=p=>Math.hypot(p.x-rim.x,p.y-rim.y);
      const hub=faces.find(p=>distance(p)<d*.035&&p.w>d*.12&&p.w<d*.39&&
        Math.abs(p.w-p.h)<p.w*.15&&p.c.pixels.length>p.w*p.h*.65);
      if(!hub)continue;
      const petals=faces.filter(p=>distance(p)>hub.w*.55&&distance(p)<d*.41&&
        Math.max(p.w,p.h)>d*.13&&Math.max(p.w,p.h)<d*.4&&p.c.pixels.length>d*d*.006)
        .sort((a,b)=>Math.atan2(a.y-rim.y,a.x-rim.x)-Math.atan2(b.y-rim.y,b.x-rim.x));
      const n=petals.length;
      if(n<3||n>12||petals.some((p,i)=>{
        const q=petals[(i+1)%n],a=t=>Math.atan2(t.y-rim.y,t.x-rim.x);
        return Math.abs((a(q)-a(p)+2*Math.PI)%(2*Math.PI)-2*Math.PI/n)>.38||
          Math.abs(distance(p)-distance(q))>.07*d||p.c.pixels.length>q.c.pixels.length*1.7;
      }))continue;
      const rest=parts.filter(p=>distance(p.centroid||centroidOf(p.points))>d*.5);
      if(rest.length+n+2>limit)return null;
      const pieces=[];
      for(const p of [rim,hub,...petals]){
        const item=contour(p.c,w,h,.9,8,3);
        if(!item)return null;
        const center={x:rim.x,y:rim.y};
        const role=p===rim?'外环':p===hub?'轮毂':'叶片';
        if(p===rim||p===hub){
          const r=p.w*.5+(p===hub?2:1);
          item.points=Array.from({length:48},(_,i)=>({x:center.x+r*Math.cos(i*Math.PI/24),y:center.y+r*Math.sin(i*Math.PI/24)}));
        }else{
          const radius=a=>Math.hypot(a.x-center.x,a.y-center.y);
          const minR=Math.min(...item.points.map(radius));
          // Expand only the blade root into the hub; preserve the tip clearance.
          item.points=item.points.map(a=>{
            const r=radius(a),scale=r>0&&r-minR<d*.06?Math.min(1,(hub.w*.4+r-minR)/r):1;
            return {x:center.x+(a.x-center.x)*scale,y:center.y+(a.y-center.y)*scale};
          });
        }
        Object.assign(item,{points:item.points,bounds:bounds(item.points),area:area(item.points),
          centroid:centroidOf(item.points),radial:{role,diameter:d,wall:Math.round(100*(1-Math.sqrt(1-fill*4/Math.PI)))}});
        pieces.push(item);
      }
      for(const dot of components(ink,w,h,16)){
        if(pieces.length+rest.length>=limit)break;
        const width=dot.maxX-dot.minX,height=dot.maxY-dot.minY;
        const x=(dot.maxX+dot.minX)/2,y=(dot.maxY+dot.minY)/2;
        if(width<d*.07||width>d*.23||Math.abs(width-height)>.1*width||distance({x,y})<d*.55||
          !rest.some(t=>pointInPolygon({x,y},t.points)&&t.area>width*height*4)||
          rest.some(t=>t.bounds.width<width*2&&pointInPolygon({x,y},t.points)))continue;
        const pts=convexOutline(dot.pixels.map(i=>({x:i%w,y:Math.floor(i/w)})));
        const size=area(pts);
        if(size>width*height*.65&&size<width*height*.89)rest.push({points:pts,area:size,
          pixels:Math.round(size),centroid:{x,y},bounds:bounds(pts)});
      }
      const layout=parseLayout([...pieces,...rest],w,h,{maxParts:limit,alignSymmetry:false});
      if(layout.parts.filter(p=>p.radial).length!==pieces.length)return null;
      for(const p of layout.parts)if(p.radial)Object.assign(p.layout,{parentIndex:-1,depthLayer:0,overlapParentIndex:-1});
      return layout;
    }
    return null;
  }

  function detectFromImage(rgba,width,height,options={}){
    const granularity=options.granularity||'standard';
    const maxParts=options.maxParts||(granularity==='coarse'?6:granularity==='fine'?14:10);
    const mergedOpts={...options,granularity,maxParts};
    const mode=detectImageMode(rgba,width,height,{useAlphaBackground:true});
    if(mode.shaded){
      const renderOpts={...mergedOpts,bgSpread:mode.bgSpread,alphaBackground:mode.alphaBackground};
      let renderParts=detectRenderParts(rgba,width,height,mode.bg,renderOpts);
      if(options.multiScale!==false)renderParts=resolveShading(renderParts,rgba,width,height,mode.bg,renderOpts);
      if(renderParts.length>=2){
        // 按面积从小到大寻找直接容器，避免把镜片外圈扩到上一级外壳。
        const refined=renderParts.map((part,i)=>{
          for(let j=i-1;j>=0;j--){
            const host=renderParts[j];
            if(boxContainment(part.bounds,host.bounds)<.96||!pointInPolygon(part.centroid,host.points)) continue;
            const candidate=refineBrightInset(part,host,rgba,width,height);
            return candidate.area>=(options.minArea??200)?candidate:part;
          }
          return part;
        });
        const layout=parseLayout(refined,width,height,{maxParts,alignSymmetry:false});
        for(const p of layout.parts){ const c=samplePartColor(p,rgba,width,height); if(c) p.sampledColor=c; }
        return {mode:'render',parts:layout.parts,layout};
      }
      // 白底马克笔/浅色渲染兜底：仅当线稿通道确实切分出主体大块（总面积覆盖 >= 55% 且至少 2 件占比 >= 12%）时才切回线稿，
      // 彻底防止光滑单色 3D 球体或倒角单盒被线稿阴影碎条劫持误拆！
      const lineParts=detectLineArtParts(rgba,width,height,mode.bg,mergedOpts);
      const lineBeatsRender=lineParts.length>renderParts.length&&(
        renderParts.length===0
        ||(lineParts.length>=2&&(()=>{
          const rArea=Math.max(1,renderParts[0].area);
          const lSum=lineParts.reduce((s,p)=>s+p.area,0);
          const majorCnt=lineParts.filter(p=>p.area>=rArea*0.12).length;
          return lSum>=rArea*0.55&&majorCnt>=2;
        })())
      );
      if(lineBeatsRender){
        const layout=parseLayout(lineParts,width,height,{maxParts});
        return {mode:'lineart',parts:layout.parts,layout};
      }
      if(renderParts.length){
        const layout=parseLayout(renderParts,width,height,{maxParts,alignSymmetry:false});
        for(const p of layout.parts){ const c=samplePartColor(p,rgba,width,height); if(c) p.sampledColor=c; }
        return {mode:'render',parts:layout.parts,layout};
      }
    }
    // 先保留横梁交点，再按界面指定的数量截断，避免粗分先丢掉一侧交点。
    const scanLimit=granularity!=='fine'&&maxParts>=4?Math.max(12,maxParts):maxParts;
    const inkStats={};
    let parts=detectLineArtParts(rgba,width,height,mode.bg,{...mergedOpts,maxParts:scanLimit,inkStats});
    if(options.multiScale!==false)parts=resolveThinLayers(parts,rgba,width,height,mode.bg,{...mergedOpts,maxParts:scanLimit});
    // 极简二值图、开放手绘笔迹或低对比线稿兜底
    if(!parts.length){
      let grid=binarize(rgba,width,height,granularity==='fine'?0.68:0.62);
      parts=detectParts(grid,width,height,mergedOpts);
      if(parts.length<2){
        const softGrid=binarize(rgba,width,height,0.78);
        const softParts=detectParts(softGrid,width,height,mergedOpts);
        if(softParts.length>parts.length) parts=softParts;
      }
      // 开放细笔迹兜底：手绘分离线段（如台灯灯罩/灯臂/底座三段分离草图）经适度膨胀后按连通域拆分为独立部件
      if(!parts.length){
        const inkGrid=binarize(rgba,width,height,0.82);
        const radius=Math.max(2,Math.min(5,Math.round(Math.min(width,height)/180)));
        const thickened=dilateMask(inkGrid,width,height,radius);
        const relaxedMinArea=Math.min(mergedOpts.minArea||200,Math.max(48,width*height*0.00018));
        const relaxedMinPixels=Math.min(mergedOpts.minPixels||24,18);
        parts=detectParts(thickened,width,height,{...mergedOpts,minArea:relaxedMinArea,minPixels:relaxedMinPixels});
        // 整张图只剩一条膨胀后的开放笔迹：它是“线的外壳”而非闭合轮廓，硬塞成 1 个「主体」部件会误导用户。
        // 返回空结果并附原因，由调用方按识别失败提示；多段分离笔迹（台灯三段式）仍照常拆分。
        if(parts.length===1){
          const layout=parseLayout([],width,height,{maxParts});
          return {mode:'lineart',parts:[],layout,reason:'open-stroke'};
        }
      }
    }else if(parts.length<maxParts){
      // Reuse the same native raster for small controls and detached strokes.
      // Keep the recovery pass from reintroducing pale construction lines.
      const inkGrid=binarize(rgba,width,height,inkStats.mixed?0.62:0.78);
      if(options.multiScale!==false)parts=recoverControls(parts,inkGrid,width,height,mergedOpts);
      const radius=Math.max(2,Math.min(5,Math.round(Math.min(width,height)/180)));
      const thickened=dilateMask(inkGrid,width,height,radius);
      const relaxedMinArea=Math.min(mergedOpts.minArea||200,Math.max(48,width*height*0.00018));
      const relaxedMinPixels=Math.min(mergedOpts.minPixels||24,18);
      const candidates=detectParts(thickened,width,height,{...mergedOpts,minArea:relaxedMinArea,minPixels:relaxedMinPixels});
      const minSpan=Math.min(width,height)*0.06;
      const boxOverlapRatio=(a,b)=>{
        const x0=Math.max(a.x,b.x),y0=Math.max(a.y,b.y);
        const x1=Math.min(a.x+a.width,b.x+b.width),y1=Math.min(a.y+a.height,b.y+b.height);
        if(x1<=x0||y1<=y0) return 0;
        const inter=(x1-x0)*(y1-y0),areaA=Math.max(1,a.width*a.height);
        return inter/areaA;
      };
      const existingBoxes=parts.map(p=>({box:p.bounds||bounds(p.points),points:p.points}));
      for(const cand of candidates){
        if(parts.length>=maxParts) break;
        const cBox=cand.bounds||bounds(cand.points);
        if(!cBox||Math.max(cBox.width,cBox.height)<minSpan) continue;
        const cCenter=cand.centroid||centroidOf(cand.points);
        const overlapsExisting=existingBoxes.some(({box,points})=>box&&(
          boxIou(cBox,box)>0.08
          || boxOverlapRatio(cBox,box)>=0.15
          || boxContainment(box,cBox)>=0.65
          || (cCenter&&points&&pointInPolygon(cCenter,points))
        ));
        if(!overlapsExisting){
          parts.push(cand);
          existingBoxes.push({box:cBox,points:cand.points});
        }
      }
    }
    // 单个稀疏候选可能只是粗笔迹的外壳。检查原图是否围出了内部区域，
    // 避免粗 U 形被当成实体，也保留真正围合的细框。
    if(parts.length===1){
      const only=parts[0],b=only.bounds||bounds(only.points);
      const boxArea=Math.max(1,b.width*b.height);
      if(Math.min(b.width,b.height)>Math.min(width,height)*0.08&&only.area<boxArea*0.18){
        const ink=binarize(rgba,width,height,.78);
        // 只检查原始笔迹，不使用自动补缝，否则缺口矩形也会通过。
        const paper=ink.map(pixel=>pixel?0:1);
        const closed=components(paper,width,height,Math.ceil(mergedOpts.minArea||200))
          .some(c=>c.minX>0&&c.minY>0&&c.maxX<width-1&&c.maxY<height-1);
        if(!closed) return {mode:'lineart',parts:[],layout:parseLayout([],width,height,{maxParts}),reason:'open-stroke'};
      }
    }
    // 开放线、地平线等杂线不是部件；连接两个部件的单线连杆保留
    if(parts.length){
      const checked=validateLineartParts(parts,rgba,width,height);
      if(checked.rejected&&!checked.kept.length){
        return {mode:'lineart',parts:[],layout:parseLayout([],width,height,{maxParts}),reason:'open-stroke'};
      }
      parts=checked.kept;
    }
    if(granularity!=='fine'&&options.multiScale!==false)parts=joinCylinderFaces(parts);
    if(inkStats.mixed&&granularity==='standard'&&options.multiScale!==false){
      const initial=splitRaisedKeys(parts,rgba,width,height,mergedOpts);
      if(initial!==parts) parts=initial;
      else if(Math.min(width,height)<720){
        const sealed=splitRaisedKeys(parts,rgba,width,height,mergedOpts,'seal');
        parts=sealed!==parts?sealed:splitRaisedKeys(parts,rgba,width,height,mergedOpts,'soft');
      }
    }
    if(granularity==='standard'&&options.multiScale!==false)parts=recoverPanelControls(parts,rgba,width,height,maxParts);
    let resultMode='lineart';
    if(!parts.length&&!mode.alphaBackground){
      parts=detectLowContrastRenderParts(rgba,width,height,mode.bg,mode.bgSpread,mergedOpts);
      if(parts.length) resultMode='render';
    }
    if(resultMode==='lineart'&&granularity==='standard'&&options.multiScale!==false){
      const radial=radialAssembly(parts,rgba,width,height,maxParts);
      if(!radial)parts=recoverArch(parts,rgba,width,height,maxParts);
      if(radial)return {mode:'lineart',parts:radial.parts,layout:radial};
    }
    let layout=parseLayout(parts,width,height,{maxParts:scanLimit});
    if(resultMode==='lineart'&&granularity!=='fine'&&maxParts>=4)layout=recoverBracedFrame(layout,width,height,maxParts);
    if(layout.parts.length>maxParts)layout=parseLayout(parts,width,height,{maxParts});
    return {mode:resultMode,parts:layout.parts,layout};
  }

  return {binarize,components,traceBoundary,area,bounds,centroidOf,detectParts,detectFromImage,detectImageMode,parseLayout,extractStructureLines,boxIou,pointInPolygon,decorativeSeam,suggestPartName,matchNamedPart};
});
