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
      let tol=tolerance,points=[];
      for(let attempt=0;attempt<6;attempt++){
        points=simplifyClosedRing(raw,tol*tol);
        if(points.length>=3&&points.length<=72) break;
        tol=points.length<3?tol*0.55:tol*1.45;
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
  function detectImageMode(rgba,width,height){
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
    if(!rs.length) return {shaded:false,bg:[255,255,255],bgSpread:0,fgRatio:0,interiorRatio:0};
    rs.sort((a,b)=>a-b); gs.sort((a,b)=>a-b); bs.sort((a,b)=>a-b);
    const mid=rs.length>>1;
    const bgR=rs[mid],bgG=gs[mid],bgB=bs[mid];
    const q1=Math.floor(rs.length*.15),q3=Math.min(rs.length-1,Math.floor(rs.length*.85));
    const bgSpread=Math.max(rs[q3]-rs[q1],gs[q3]-gs[q1],bs[q3]-bs[q1]);
    const fgThresh=Math.max(12,Math.min(26,Math.round(14+bgSpread*0.45)));

    const isFgAt=(x,y)=>{
      if(x<0||y<0||x>=width||y>=height) return false;
      const p=(y*width+x)*4;
      if(rgba[p+3]<90) return false;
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
        if(diff<=fgThresh) continue;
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
    // 若为纯灰度浅底且去除纯黑阴影底板后几乎全为细线框（nonBlackInteriorRatio < 0.24 且 bboxFill < 0.46），则判定为工业线框草图而非渲染图
    const isWireframeWithBlackBase=chromaRatio<0.06&&bgLum>0.76&&nonBlackFg>20&&nonBlackInteriorRatio<0.24&&bboxFill<0.46;
    const hasSolidMass=!isWireframeWithBlackBase&&(bboxFill>=0.28||(chromaRatio>=0.25&&bboxFill>=0.18));
    const isSolidRender=hasSolidMass&&(interiorRatio>=0.42||(interiorRatio>=0.30&&(chromaRatio>=0.25||(shadedRatio>=0.55&&fgRatio>=0.15))));
    return {
      shaded:fgRatio>=0.035&&isSolidRender,
      bg:[bgR,bgG,bgB],
      bgSpread,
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
    for(let y=0;y<sh;y++){
      const y0=Math.floor(y*height/sh),y1=Math.min(height,Math.max(y0+1,Math.ceil((y+1)*height/sh)));
      for(let x=0;x<sw;x++){
        const x0=Math.floor(x*width/sw),x1=Math.min(width,Math.max(x0+1,Math.ceil((x+1)*width/sw)));
        let r=0,g=0,b=0,a=0,cnt=0;
        for(let yy=y0;yy<y1;yy++) for(let xx=x0;xx<x1;xx++){
          const p=(yy*width+xx)*4;
          r+=rgba[p];g+=rgba[p+1];b+=rgba[p+2];a+=rgba[p+3];cnt++;
        }
        const dp=(y*sw+x)*4;
        out[dp]=r/cnt;out[dp+1]=g/cnt;out[dp+2]=b/cnt;out[dp+3]=a/cnt;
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

  // 把距离前景外边界 ≤ reach 像素的轮廓线端点向最近边界封口，防止边缘高光/抗锯齿截断分件线
  function sealContoursToBorder(seam,fg,sw,sh,reach=4){
    const out=seam.slice();
    const dirs=[[1,0],[-1,0],[0,1],[0,-1],[1,1],[-1,-1],[1,-1],[-1,1]];
    for(let y=1;y<sh-1;y++){
      for(let x=1;x<sw-1;x++){
        const idx=y*sw+x;
        if(!seam[idx]||!fg[idx]) continue;
        let bestDist=reach+1,bestDir=null;
        for(const [dx,dy] of dirs){
          for(let step=1;step<=reach;step++){
            const nx=x+dx*step,ny=y+dy*step;
            if(nx<0||ny<0||nx>=sw||ny>=sh||!fg[ny*sw+nx]){
              if(step<bestDist){ bestDist=step; bestDir=[dx,dy]; }
              break;
            }
          }
        }
        if(bestDir&&bestDist>1){
          const [dx,dy]=bestDir;
          for(let step=1;step<bestDist;step++){
            const nx=x+dx*step,ny=y+dy*step;
            if(fg[ny*sw+nx]) out[ny*sw+nx]=1;
          }
        }
      }
    }
    return out;
  }

  // 边界框交并比，用于过滤兜底流程产生的高度重叠重复轮廓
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
      const dup=kept.some(prev=>{
        const iou=boxIou(prev.bounds,item.bounds);
        if(iou<iouLimit) return false;
        const ratio=Math.min(prev.area,item.area)/Math.max(prev.area,item.area);
        return ratio>=0.82;
      });
      if(!dup) kept.push(item);
    }
    return kept;
  }

  const SPLIT_PROFILES={
    coarse:{highPct:0.84,highCap:0.22,lowRatio:0.52,minPct:0.028,mergeAreaPct:0.045,mergeColor:34,mergeEdgeRatio:0.68},
    standard:{highPct:0.68,highCap:0.145,lowRatio:0.44,minPct:0.014,mergeAreaPct:0.024,mergeColor:24,mergeEdgeRatio:0.54},
    fine:{highPct:0.54,highCap:0.105,lowRatio:0.38,minPct:0.008,mergeAreaPct:0.012,mergeColor:16,mergeEdgeRatio:0.42}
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
          const avg3=(lum[idx-sw-1]+lum[idx-sw]+lum[idx-sw+1]+lum[idx-1]+lum[idx+1]+lum[idx+sw-1]+lum[idx+sw]+lum[idx+sw+1])/8;
          let valley=Math.max(0,avg3-lum[idx]);
          if(x>=2&&y>=2&&x<sw-2&&y<sh-2&&isInner[idx-2*sw]&&isInner[idx+2*sw]&&isInner[idx-2]&&isInner[idx+2]){
            const avg5=(lum[idx-2*sw]+lum[idx+2*sw]+lum[idx-2]+lum[idx+2]+lum[idx-2*sw-2]+lum[idx-2*sw+2]+lum[idx+2*sw-2]+lum[idx+2*sw+2])/8;
            valley=Math.max(valley,Math.max(0,avg5-lum[idx])*.88);
          }
          valleyMap[idx]=valley*2.6;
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
      const high=Math.min(profile.highCap||0.16,Math.max(0.068,samples[Math.floor(samples.length*highPct)]));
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
          if(!seam[nb]&&fg[nb]&&edge[nb]>=low){ seam[nb]=1; stack.push(nb); }
        }
      }
      // 闭运算桥接高光穿透产生的 2px 断口，并把靠近外边界的轮廓线端点封口
      const closed=closeMask(seam,sw,sh,1);
      for(let i=0;i<n;i++) if(seam[i]) closed[i]=1;
      const sealed=sealContoursToBorder(closed,fg,sw,sh,4);

      // 种子严格限定在内部像素，避免 1px 外沿皮肤连通导致两个部件在种子阶段粘连
      let best=[];
      for(const radius of [0,1,2,3]){
        const wall=radius===0?sealed:dilateMask(sealed,sw,sh,radius);
        const interior=new Uint8Array(n);
        for(let y=1;y<sh-1;y++){
          for(let x=1;x<sw-1;x++){
            const i=y*sw+x;
            if(fg[i]&&fg[i-1]&&fg[i+1]&&fg[i-sw]&&fg[i+sw]&&!wall[i]) interior[i]=1;
          }
        }
        const comps=components(interior,sw,sh,minPartPixels);
        if(comps.length>=2){ best=comps; break; }
        if(comps.length>best.length) best=comps;
      }
      return {seeds:best,high};
    };

    let {seeds,high}=buildSeeds(profile.highPct);
    // 标准模式下若主阈值未拆出 2+ 部件，自动降低一档阈值重试一次
    if(seeds.length<2&&granularity==='standard'){
      const retry=buildSeeds(0.66);
      if(retry.seeds.length>=2){ seeds=retry.seeds; high=retry.high; }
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
    const statR=new Float64Array(numLabels+1),statG=new Float64Array(numLabels+1),statB=new Float64Array(numLabels+1);
    for(let i=0;i<n;i++){
      const lb=labels[i];
      if(!lb) continue;
      const p=i*4;
      statCount[lb]++;
      statR[lb]+=smooth[p];statG[lb]+=smooth[p+1];statB[lb]+=smooth[p+2];
    }
    const buildAdjacency=()=>{
      const edges=new Map();
      const addPair=(a,b,eVal,rVal)=>{
        const ra=find(a),rb=find(b);
        if(!ra||!rb||ra===rb) return;
        const key=ra<rb?ra*4096+rb:rb*4096+ra;
        let rec=edges.get(key);
        if(!rec){ rec={a:Math.min(ra,rb),b:Math.max(ra,rb),len:0,edgeSum:0,sharpCnt:0}; edges.set(key,rec); }
        rec.len++;rec.edgeSum+=eVal;
        if(rVal>=high*.55) rec.sharpCnt++;
      };
      for(let y=0;y<sh;y++){
        for(let x=0;x<sw;x++){
          const idx=y*sw+x,la=labels[idx];
          if(!la) continue;
          if(x+1<sw&&labels[idx+1]&&labels[idx+1]!==la){
            addPair(la,labels[idx+1],Math.max(edge[idx],edge[idx+1]),Math.max(ridge[idx],ridge[idx+1]));
          }
          if(y+1<sh&&labels[idx+sw]&&labels[idx+sw]!==la){
            addPair(la,labels[idx+sw],Math.max(edge[idx],edge[idx+sw]),Math.max(ridge[idx],ridge[idx+sw]));
          }
        }
      }
      return edges;
    };
    const mergeLabels=(keep,drop)=>{
      const rk=find(keep),rd=find(drop);
      if(rk===rd) return;
      parent[rd]=rk;
      statCount[rk]+=statCount[rd];
      statR[rk]+=statR[rd];statG[rk]+=statG[rd];statB[rk]+=statB[rd];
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
      // 色相/拮抗色差：曲面明暗变化主要在亮度，真实分件往往伴随色度或材质跳变
      const chromaDist=Math.hypot((ra-ga)-(rb-gb),((ra+ga)*.5-ba)-((rb+gb)*.5-bb));
      return {dist,chromaDist};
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
        const {dist:cDist,chromaDist}=colorMetrics(rec.a,rec.b);
        const minCount=Math.min(statCount[rec.a],statCount[rec.b]);
        const isSmallWeak=minCount<fgCount*profile.mergeAreaPct&&meanEdge<high*profile.mergeEdgeRatio&&cDist<profile.mergeColor&&chromaDist<18;
        // 曲面明暗误拆抑制：接缝缺乏锐利脊峰且色度几乎一致时合并（允许将误拆的单一平滑曲面合回 1 件）
        const isSoftShading=sharpRatio<0.28&&meanEdge<high*.55&&chromaDist<12&&cDist<profile.mergeColor*2.4;
        const isTiny=minCount<minPartPixels;
        const allowMerge=roots.size===2?(isSoftShading||isTiny):(overCap||isSmallWeak||isSoftShading||isTiny);
        if(!allowMerge) continue;
        const cost=meanEdge*220+sharpRatio*90+cDist*.55+chromaDist*1.1+(isTiny?0:40);
        if(cost<bestCost){ bestCost=cost; bestPair=rec; }
      }
      if(!bestPair) break;
      const keep=statCount[bestPair.a]>=statCount[bestPair.b]?bestPair.a:bestPair.b;
      const drop=keep===bestPair.a?bestPair.b:bestPair.a;
      mergeLabels(keep,drop);
    }

    // 4. 按合并后标签逐一追踪闭合轮廓
    const bucketMap=new Map();
    for(let i=0;i<n;i++){
      const rawLb=labels[i];
      if(!rawLb) continue;
      const lb=find(rawLb);
      let b=bucketMap.get(lb);
      if(!b){ b={pixels:[],minX:sw,maxX:-1,minY:sh,maxY:-1}; bucketMap.set(lb,b); }
      b.pixels.push(i);
      const x=i%sw,y=(i-x)/sw;
      if(x<b.minX)b.minX=x; if(x>b.maxX)b.maxX=x; if(y<b.minY)b.minY=y; if(y>b.maxY)b.maxY=y;
    }
    const parts=[];
    for(const b of bucketMap.values()){
      if(b.pixels.length<minPartPixels) continue;
      const out=contour(b,sw,sh,tolerance,minArea*.5,minDim);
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
    // 2. 保护内嵌部件的去重
    const sorted=[...filtered].sort((a,b)=>b.area-a.area);
    const kept=[];
    for(const item of sorted){
      const dup=kept.some(prev=>{
        const iou=boxIou(prev.bounds,item.bounds);
        if(iou>=0.84){
          const ratio=Math.min(prev.area,item.area)/Math.max(prev.area,item.area);
          if(ratio>=0.80) return true;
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

    // 4. 容器-内嵌层级关系解析（小部件 >= 82% 包围盒落在大部件内、质心真实落在多边形内部且面积 <= 65% 才判为内嵌）
    const meta=capped.map((item,index)=>{
      const c=item.centroid||centroidOf(item.points);
      return {item,index,centroid:c,parentIndex:-1,depthLayer:0,role:'part',zone:'center'};
    });
    for(let i=0;i<meta.length;i++){
      let bestParent=-1,bestParentArea=Infinity;
      for(let j=0;j<meta.length;j++){
        if(i===j) continue;
        const outer=meta[j].item,inner=meta[i].item;
        if(inner.area>outer.area*0.65) continue;
        if(boxContainment(inner.bounds,outer.bounds)>=0.82
          &&pointInPolygon(meta[i].centroid,outer.points)
          &&outer.area<bestParentArea){
          bestParent=j;
          bestParentArea=outer.area;
        }
      }
      meta[i].parentIndex=bestParent;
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

    // 7b. 结构邻接检测 + 接缝微缝温和咬合（仅延展朝向接缝的端边，不破坏外轮廓）
    const extendFacingEdge=(item,axis,side,delta)=>{
      if(!Number.isFinite(delta)||Math.abs(delta)<0.5) return false;
      const b=item.bounds;
      const span=axis==='y'?b.height:b.width;
      const band=Math.max(3,Math.min(span*0.26,18));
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
        const vertLinked=hOv>=minW*0.16&&vGap>=-14&&vGap<=seamGapLimit;
        const horizLinked=vOv>=minH*0.16&&hGap>=-14&&hGap<=seamGapLimit;
        if(!vertLinked&&!horizLinked) continue;
        a.layout.connections.push(j);
        b.layout.connections.push(i);
        connections.push({from:i,to:j,axis:vertLinked?'y':'x',gap:Math.round((vertLinked?vGap:hGap)*10)/10});
        // 当存在正间隙（由描边厚度或断开笔触引起）时，让较窄/较小件端边延展并咬合入配对件 2~4px
        const gap=vertLinked?vGap:hGap;
        if(gap>0.5&&gap<=seamGapLimit){
          const seatOverlap=Math.min(4,Math.max(2,gap*0.18));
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

    // 7c. 形态体积分类与主附着父件推导
    for(let i=0;i<enriched.length;i++){
      const item=enriched[i],lay=item.layout,b=item.bounds;
      const minDim=Math.min(b.width,b.height),maxDim=Math.max(1,Math.max(b.width,b.height));
      const aspect=minDim/maxDim;
      if(lay.depthLayer>0){
        lay.proportionClass='inset';
        lay.attachTo=lay.parentIndex;
      }else{
        if(aspect<=0.30&&item.area<bodyRefArea*0.55){
          lay.proportionClass='stem';
        }else if(lay.role==='support'||(lay.vZone==='bottom'&&b.width>b.height*1.45&&(b.y+b.height)>=subjectBounds.y+subjectBounds.height*0.84)){
          lay.proportionClass='plinth';
        }else if(lay.role==='top'&&b.width>b.height*1.22&&b.width>=subjectBounds.width*0.32){
          lay.proportionClass='canopy';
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
        attachTo:p.layout.attachTo,
        depthLayer:p.layout.depthLayer,
        role:p.layout.role,
        proportionClass:p.layout.proportionClass,
        symmetricPair:p.layout.symmetricPair
      }))
    };
  }

  // 从带明暗/材质的三维渲染图中提取产品轮廓线并拆分部件（行自适应背景+梯度护栏防漏白+NMS精准分件+内嵌补全）
  function detectRenderParts(rgba,width,height,bg,{minPixels=24,minArea=200,maxParts=10,tolerance=2.4,granularity='standard',bgSpread=0}={}){
    const ds=downsampleRgba(rgba,width,height,420);
    const sw=ds.width,sh=ds.height;
    const invX=width/sw,invY=height/sh;
    const sAreaScale=ds.scaleX*ds.scaleY;
    const sMinArea=Math.max(16,minArea*sAreaScale);
    const sMinPixels=Math.max(10,Math.round(minPixels*sAreaScale));
    const sMinDim=Math.max(2.5,6*Math.min(ds.scaleX,ds.scaleY));
    const [bgR,bgG,bgB]=bg;
    const n=sw*sh;

    // 预计算行级背景参考色（支持竖向与横向柔和渐变）与梯度强度，防止泛洪穿透浅色产品边缘
    const smoothForBg=gaussianSmoothRgba(ds.rgba,sw,sh);
    const bgGrad=new Float32Array(n);
    for(let y=1;y<sh-1;y++){
      for(let x=1;x<sw-1;x++){
        const idx=y*sw+x;
        let maxG=0;
        for(let ch=0;ch<3;ch++){
          const gx=(smoothForBg[(idx+1)*4+ch]-smoothForBg[(idx-1)*4+ch])/(2*255);
          const gy=(smoothForBg[(idx+sw)*4+ch]-smoothForBg[(idx-sw)*4+ch])/(2*255);
          const g=Math.hypot(gx,gy);
          if(g>maxG) maxG=g;
        }
        bgGrad[idx]=maxG;
      }
    }
    const rowBgModel=Array.from({length:sh},(_,y)=>{
      const lp=(y*sw)*4,rp=(y*sw+sw-1)*4;
      const lAlpha=ds.rgba[lp+3]>=90,rAlpha=ds.rgba[rp+3]>=90;
      const lr=lAlpha?smoothForBg[lp]:bgR,lg=lAlpha?smoothForBg[lp+1]:bgG,lb=lAlpha?smoothForBg[lp+2]:bgB;
      const rr=rAlpha?smoothForBg[rp]:bgR,rg0=rAlpha?smoothForBg[rp+1]:bgG,rb=rAlpha?smoothForBg[rp+2]:bgB;
      const diffLR=Math.max(Math.abs(lr-rr),Math.abs(lg-rg0),Math.abs(lb-rb));
      const diffLSeed=Math.max(Math.abs(lr-bgR),Math.abs(lg-bgG),Math.abs(lb-bgB));
      const diffRSeed=Math.max(Math.abs(rr-bgR),Math.abs(rg0-bgG),Math.abs(rb-bgB));
      if(diffLR<=24&&diffLSeed<=42) return {mode:'flat',r:(lr+rr)*.5,g:(lg+rg0)*.5,b:(lb+rb)*.5};
      if(diffLSeed<=60&&diffRSeed<=60&&diffLR<=68) return {mode:'lerp',lr,lg,lb,rr,rg:rg0,rb};
      return {mode:'flat',r:bgR,g:bgG,b:bgB};
    });
    const bgAt=(x,y)=>{
      const m=rowBgModel[y];
      if(m.mode==='flat') return [m.r,m.g,m.b];
      const t=sw>1?x/(sw-1):0;
      return [m.lr+(m.rr-m.lr)*t,m.lg+(m.rg-m.lg)*t,m.lb+(m.rb-m.lb)*t];
    };
    // 洁净影棚背景收紧严格背景容差（最低 15），避免把低对比浅白陶瓷产品直接当背景吃掉
    const strictBg=bgSpread<=8?15:Math.min(28,Math.round(16+bgSpread*0.4));

    const isBg=new Uint8Array(n);
    const stack=[];
    const trySeed=idx=>{
      if(isBg[idx]) return;
      const p=idx*4;
      if(ds.rgba[p+3]<90){ isBg[idx]=1; stack.push(idx); return; }
      const x=idx%sw,y=(idx-x)/sw;
      const [rr,rg0,rb]=bgAt(x,y);
      const diff=Math.max(Math.abs(ds.rgba[p]-rr),Math.abs(ds.rgba[p+1]-rg0),Math.abs(ds.rgba[p+2]-rb));
      if(diff<=Math.max(strictBg,24)){ isBg[idx]=1; stack.push(idx); }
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
        const nx=nb%sw,ny=(nb-nx)/sw;
        const [rr,rg0,rb]=bgAt(nx,ny);
        const r=ds.rgba[p],g=ds.rgba[p+1],b=ds.rgba[p+2];
        const diffBg=Math.max(Math.abs(r-rr),Math.abs(g-rg0),Math.abs(b-rb));
        const diffStep=a0<90?diffBg:Math.max(Math.abs(r-r0),Math.abs(g-g0),Math.abs(b-b0));
        const chroma=Math.max(r,g,b)-Math.min(r,g,b);
        const grad=bgGrad[nb];
        // 严格背景容差 OR 梯度极低的柔和背景渐变/无色柔阴影（遇到产品锐利边缘立刻止步，防止吃掉浅色主体）
        const isSoftBg=diffBg<=48&&diffStep<=8&&grad<0.034;
        const isSoftShadow=diffBg<=70&&diffStep<=8&&chroma<=15&&grad<0.032&&(r+g+b)<(rr+rg0+rb);
        if(diffBg<=strictBg||isSoftBg||isSoftShadow){ isBg[nb]=1; stack.push(nb); }
      };
      if(x>0) push(idx-1); if(x<sw-1) push(idx+1);
      if(y>0) push(idx-sw); if(y<sh-1) push(idx+sw);
    }

    const fg=new Uint8Array(n);
    for(let i=0;i<n;i++) fg[i]=isBg[i]?0:1;
    // 清理前景微小噪点并填补主体内部微小孔洞
    const minSpeckle=Math.max(8,Math.floor(sMinPixels*.45));
    for(const comp of components(fg,sw,sh,1)){
      if(comp.pixels.length<minSpeckle) for(const idx of comp.pixels) fg[idx]=0;
    }
    const bgInv=new Uint8Array(n);
    for(let i=0;i<n;i++) bgInv[i]=fg[i]?0:1;
    const maxHole=Math.max(12,Math.floor(sMinArea*.18));
    for(const hole of components(bgInv,sw,sh,1)){
      if(hole.minX===0||hole.minY===0||hole.maxX===sw-1||hole.maxY===sh-1) continue;
      if(hole.pixels.length<=maxHole) for(const idx of hole.pixels) fg[idx]=1;
    }

    const mapCoord=(v,inv,maxVal)=>inv===1?v:Math.min(maxVal,Math.max(0,Math.round(((v+0.5)*inv-0.5)*10)/10));
    const rescale=list=>list.map(item=>{
      const points=item.points.map(pt=>({
        x:mapCoord(pt.x,invX,width-1),
        y:mapCoord(pt.y,invY,height-1)
      }));
      return {points,area:area(points),bounds:bounds(points),centroid:centroidOf(points),pixels:Math.round(item.pixels*invX*invY)};
    }).filter(item=>item.area>=minArea);

    // 仅当深色区域与周围前景之间存在真实锐利边界（而非球面/柱面平滑明暗过渡）时才作为独立部件补检
    const hasSharpInternalEdge=(comp,darkMask)=>{
      let sum=0,cnt=0;
      for(const idx of comp.pixels){
        const x=idx%sw,y=(idx-x)/sw;
        const touchesLightFg=(x>0&&fg[idx-1]&&!darkMask[idx-1])
          ||(x<sw-1&&fg[idx+1]&&!darkMask[idx+1])
          ||(y>0&&fg[idx-sw]&&!darkMask[idx-sw])
          ||(y<sh-1&&fg[idx+sw]&&!darkMask[idx+sw]);
        if(touchesLightFg){ sum+=bgGrad[idx]; cnt++; }
      }
      return cnt===0||sum/cnt>=0.055;
    };

    // 优先：识别内部轮廓线与分件接缝，把产品拆成多个无缝独立部件
    const splitRaw=splitForegroundByContours(ds.rgba,sw,sh,fg,{
      minArea:sMinArea,maxParts,tolerance:Math.max(1.2,tolerance*ds.scale),granularity,minDim:sMinDim
    });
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
        for(const comp of components(darkMask,sw,sh,Math.max(sMinPixels,Math.floor(sMinArea*.55)))){
          if(!hasSharpInternalEdge(comp,darkMask)) continue;
          const sub=contour(comp,sw,sh,Math.max(1.2,tolerance*ds.scale),sMinArea,sMinDim);
          if(!sub) continue;
          // 深色描边线网络（马克笔/线稿勾边）外轮廓围出的是空心区域，不是实心深色部件：实心率过低直接跳过，避免多出一个跨部件的假轮廓
          if(comp.pixels.length<sub.area*0.5) continue;
          const scaledSub=rescale([sub])[0];
          if(!scaledSub||scaledSub.area>totalFgArea*.45) continue;
          const maxIou=split.reduce((m,existing)=>Math.max(m,boxIou(existing.bounds,scaledSub.bounds)),0);
          if(maxIou>=0.58) continue;
          const cleanlyNested=split.some(existing=>scaledSub.area<=existing.area*0.55&&boxContainment(scaledSub.bounds,existing.bounds)>=0.80&&pointInPolygon(scaledSub.centroid,existing.points));
          if(cleanlyNested||maxIou<0.25) extras.push(scaledSub);
        }
      }
      const combined=[...split,...extras];
      return combined.sort((a,b)=>b.area-a.area).slice(0,maxParts);
    }

    // 兜底：无明显内部接缝时，提取主体外轮廓 + 显著深色独立部件（过滤平滑曲面阴影）
    const found=[];
    const mainComps=components(fg,sw,sh,Math.max(sMinPixels,Math.floor(sMinArea*.6)));
    let fgLums=[];
    for(const comp of mainComps){
      const out=contour(comp,sw,sh,Math.max(1.2,tolerance*ds.scale),sMinArea,sMinDim);
      if(out) found.push(out);
      for(let i=0;i<comp.pixels.length;i+=2){
        const p=comp.pixels[i]*4;
        fgLums.push((0.299*ds.rgba[p]+0.587*ds.rgba[p+1]+0.114*ds.rgba[p+2])/255);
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
    for(const comp of components(darkMask,sw,sh,Math.max(sMinPixels,Math.floor(sMinArea*.5)))){
      if(comp.pixels.length>mainArea*.65) continue;
      if(!hasSharpInternalEdge(comp,darkMask)) continue;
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
  function detectLineArtParts(rgba,width,height,bg,{minPixels=24,minArea=200,maxParts=10,tolerance=2.0,granularity='standard'}={}){
    const ds=downsampleMinLum(rgba,width,height,bg,480);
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

    const strongDark=granularity==='coarse'
      ? Math.max(0.24,Math.min(0.48,p85*0.72))
      : granularity==='fine'
        ? Math.max(0.14,Math.min(0.36,p85*0.46))
        : Math.max(0.19,Math.min(0.42,p85*0.60));
    const weakDark=Math.max(0.08,strongDark*0.48);

    // 2. 双阈值滞后提线：强轮廓线作种子，沿 8 邻域连回抗锯齿淡段，自动剥离孤立的淡灰透视框线
    const rawLine=new Uint8Array(n);
    const stack=[];
    for(let i=0;i<n;i++){
      if((dark[i]>=strongDark&&localContrast[i]>=0.09)||edgeGrad[i]>=0.105){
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
        if(!rawLine[nb]&&((dark[nb]>=weakDark&&localContrast[nb]>=0.055)||edgeGrad[nb]>=0.065)){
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
      const filled=fillCompHoles(comp);
      const out=contour(filled,sw,sh,solidTol,sMinArea*0.65,sMinDim);
      if(out){
        solidPartsRaw.push(out);
        for(const idx of filled.pixels) solidClaimed[idx]=1;
      }
    }
    // 纯黑白线稿上（如「一键转线稿」产出），辐条车轮/精密机械部件会变成高密度闭合线团而非实心黑块：
    // 用 O(W*H) 可分离 15×15 局部线密度图（基于 avgLum 暗像素防降采样加粗粘连）自动切断细线框连接，
    // 精准独立抽出车轮、格栅与高密机械子件，防止被背景大区吞并！
    if(solidPartsRaw.length===0){
      const avgLine=new Uint8Array(n);
      const avgCut=Math.max(0.22,strongDark*0.95);
      for(let i=0;i<n;i++) if(bgLum-avgLum[i]>=avgCut) avgLine[i]=1;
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
      // 仅靠大半径桥接才闭合的区域：检查外边界中真正贴靠真实墨线（wall1）的比例，排除两分离件间的走廊空隙
      const inComp=new Uint8Array(n);
      for(const idx of comp.pixels) inComp[idx]=1;
      let bTotal=0,bInk=0;
      for(const idx of comp.pixels){
        const x=idx%sw,y=(idx-x)/sw;
        const isBorder=(x===0||!inComp[idx-1])||(x===sw-1||!inComp[idx+1])||(y===0||!inComp[idx-sw])||(y===sh-1||!inComp[idx+sw]);
        if(!isBorder) continue;
        bTotal++;
        const touchesInk=(x>0&&wall1[idx-1])||(x<sw-1&&wall1[idx+1])||(y>0&&wall1[idx-sw])||(y<sh-1&&wall1[idx+sw]);
        if(touchesInk) bInk++;
      }
      return bTotal>0&&(bInk/bTotal)>=0.65;
    };
    const rawSeeds=components(interior,sw,sh,minSeedPixels).filter(isGenuineSeed);
    // 补捞被 wall1 膨胀压扁到 minSeedPixels 以下或完全捏断的独立细长闭合腔（如细支架、杯把手）：
    const seededMask=new Uint8Array(n);
    for(const s of rawSeeds) for(const idx of s.pixels) seededMask[idx]=1;
    const thinInterior=new Uint8Array(n);
    for(let i=0;i<n;i++) if(productMask[i]&&!lineMask[i]) thinInterior[i]=1;
    const thinMinPixels=Math.max(8,Math.min(minSeedPixels,Math.floor(productCount*0.004)));
    for(const comp of components(thinInterior,sw,sh,thinMinPixels)){
      let hasSeed=false;
      for(const idx of comp.pixels){ if(seededMask[idx]){ hasSeed=true; break; } }
      if(!hasSeed&&isGenuineSeed(comp)){
        rawSeeds.push(comp);
        for(const idx of comp.pixels) seededMask[idx]=1;
      }
    }
    const wall2=dilateMask(lineMask,sw,sh,2);
    const wall3=Math.min(sw,sh)>=120?dilateMask(lineMask,sw,sh,3):null;

    const splitBottleneck=region=>{
      const rW=region.maxX-region.minX+1,rH=region.maxY-region.minY+1;
      const sol=region.pixels.length/Math.max(1,rW*rH);
      if(sol>=0.66||Math.min(rW,rH)<18||region.pixels.length<minSeedPixels*2.8) return null;
      const pad=2,lw=rW+pad*2,lh=rH+pad*2;
      const local=new Uint8Array(lw*lh);
      for(const idx of region.pixels){
        const lx=(idx%sw)-region.minX+pad,ly=Math.floor(idx/sw)-region.minY+pad;
        local[ly*lw+lx]=1;
      }
      const maxR=Math.min(6,Math.max(2,Math.round(Math.min(rW,rH)*0.085)));
      for(let r=2;r<=maxR;r++){
        const eroded=erodeMask(local,lw,lh,r);
        const cores=components(eroded,lw,lh,Math.max(10,Math.floor(minSeedPixels*0.65)));
        if(cores.length>=2){
          const coreTotal=cores.reduce((s,c)=>s+c.pixels.length,0);
          if(coreTotal>=region.pixels.length*0.26){
            // 凸性守卫：仅当两个最大核的连线中点落在区域外部（真正的凹颈粘连）时才拆开，避免误把斜向平行四边形底板劈成两半！
            const bySize=[...cores].sort((a,b)=>b.pixels.length-a.pixels.length);
            const c0=bySize[0],c1=bySize[1];
            const mx=Math.round(((c0.minX+c0.maxX)/2+(c1.minX+c1.maxX)/2)/2);
            const my=Math.round(((c0.minY+c0.maxY)/2+(c1.minY+c1.maxY)/2)/2);
            if(mx>=0&&mx<lw&&my>=0&&my<lh&&local[my*lw+mx]) continue;
            return cores.map(c=>{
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
          }
        }
      }
      return null;
    };

    const seeds=[];
    const queueRegions=[...rawSeeds.map(r=>({r,depth:0}))];
    while(queueRegions.length){
      const {r:region,depth}=queueRegions.shift();
      const rW=region.maxX-region.minX+1,rH=region.maxY-region.minY+1;
      const sol=region.pixels.length/Math.max(1,rW*rH);
      let didSplit=false;
      if(depth<2&&region.pixels.length>=minSeedPixels*2.4&&Math.min(rW,rH)>=14&&(sol<0.74||region.pixels.length>=sMinArea*2.2)){
        for(const wall of [wall2,wall3]){
          if(!wall) continue;
          const subMask=new Uint8Array(n);
          for(const idx of region.pixels) if(!wall[idx]) subMask[idx]=1;
          const subs=components(subMask,sw,sh,Math.max(10,Math.floor(minSeedPixels*0.85)));
          if(subs.length>=2){
            const subTotal=subs.reduce((s,c)=>s+c.pixels.length,0);
            if(subTotal>=region.pixels.length*0.34){
              for(const s of subs) queueRegions.push({r:s,depth:depth+1});
              didSplit=true;
              break;
            }
          }
        }
      }
      if(!didSplit&&depth<2){
        const bottle=splitBottleneck(region);
        if(bottle){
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

    // 6. 结构几何感知的区域邻接图（RAG）合并：
    //    - 仅合并过碎透视小块与「合并后几何紧致度/实心度提升」的同体块弱线切分（如被辅助线劈成两半的按键）；
    //    - 严格保护独立突出结构（旋钮、按键、握把、底板）与内嵌结构（圆孔、表盘），禁止跨强轮廓粘连合并！
    const numLabels=keepSeeds.length;
    const parent=Int32Array.from({length:numLabels+1},(_,i)=>i);
    const find=a=>{ while(parent[a]!==a){ parent[a]=parent[parent[a]]; a=parent[a]; } return a; };
    const statCount=new Int32Array(numLabels+1);
    const statMinX=new Int32Array(numLabels+1).fill(sw),statMaxX=new Int32Array(numLabels+1).fill(-1);
    const statMinY=new Int32Array(numLabels+1).fill(sh),statMaxY=new Int32Array(numLabels+1).fill(-1);
    const statPerim=new Int32Array(numLabels+1);
    for(let y=0;y<sh;y++){
      for(let x=0;x<sw;x++){
        const idx=y*sw+x,lb=labels[idx];
        if(!lb) continue;
        statCount[lb]++;
        if(x<statMinX[lb])statMinX[lb]=x; if(x>statMaxX[lb])statMaxX[lb]=x;
        if(y<statMinY[lb])statMinY[lb]=y; if(y>statMaxY[lb])statMaxY[lb]=y;
        if(x===0||labels[idx-1]!==lb||x===sw-1||labels[idx+1]!==lb||y===0||labels[idx-sw]!==lb||y===sh-1||labels[idx+sw]!==lb){
          statPerim[lb]++;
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
      const addPair=(a,b,dVal)=>{
        const ra=find(a),rb=find(b);
        if(!ra||!rb||ra===rb) return;
        const key=ra<rb?ra*4096+rb:rb*4096+ra;
        let rec=edges.get(key);
        if(!rec){ rec={a:Math.min(ra,rb),b:Math.max(ra,rb),len:0,darkSum:0,strongCnt:0}; edges.set(key,rec); }
        rec.len++; rec.darkSum+=dVal;
        if(dVal>=strongDark*0.92) rec.strongCnt++;
      };
      for(let y=0;y<sh;y++){
        for(let x=0;x<sw;x++){
          const idx=y*sw+x,la=labels[idx];
          if(!la) continue;
          if(x+1<sw&&labels[idx+1]&&labels[idx+1]!==la) addPair(la,labels[idx+1],Math.max(dark[idx],dark[idx+1]));
          if(y+1<sh&&labels[idx+sw]&&labels[idx+sw]!==la) addPair(la,labels[idx+sw],Math.max(dark[idx],dark[idx+sw]));
        }
      }
      return edges;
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
      const adj=buildAdj();
      let bestPair=null,bestCost=Infinity;
      const overCap=roots.size>regionBudget;
      for(const rec of adj.values()){
        const ra=rec.a,rb=rec.b;
        const meanDark=rec.darkSum/Math.max(1,rec.len);
        const strongRatio=rec.strongCnt/Math.max(1,rec.len);
        const minCount=Math.min(statCount[ra],statCount[rb]);
        const smallRoot=statCount[ra]<=statCount[rb]?ra:rb;
        const wrapRatio=rec.len/Math.max(1,statPerim[smallRoot]);
        const solA=regionSolidity(ra),solB=regionSolidity(rb);
        const uSol=unionSolidity(ra,rb);
        const solGain=uSol-Math.max(solA,solB);
        const improvesShape=uSol>=Math.max(solA,solB)-0.04&&uSol>=0.64;
        // 同轴对齐的子面板判定（如竖直框架被横梁切成上下两段、或左右两段共边对齐）
        const bwA=statMaxX[ra]-statMinX[ra]+1,bhA=statMaxY[ra]-statMinY[ra]+1;
        const bwB=statMaxX[rb]-statMinX[rb]+1,bhB=statMaxY[rb]-statMinY[rb]+1;
        const sameCols=Math.abs(statMinX[ra]-statMinX[rb])<=Math.max(6,Math.min(bwA,bwB)*0.16)&&Math.abs(statMaxX[ra]-statMaxX[rb])<=Math.max(6,Math.min(bwA,bwB)*0.16);
        const sameRows=Math.abs(statMinY[ra]-statMinY[rb])<=Math.max(6,Math.min(bhA,bhB)*0.16)&&Math.abs(statMaxY[ra]-statMaxY[rb])<=Math.max(6,Math.min(bhA,bhB)*0.16);
        const coAligned=(sameCols||sameRows)&&uSol>=0.74;
        // 强结构聚拢（如 X 交叉斜撑或内部网格把同一矩形框/壳体切成的三角/方格，合并后实心度显著跃升至 >= 0.72）；
        // 禁止把由强分模线隔开的独立上下壳/底座/主结构，或被主体包裹的内嵌部件（圆孔/按钮/表盘）合并回主体！
        const bothMajor=minCount>=productCount*0.14&&strongRatio>=0.42;
        const ruinsShape=uSol<Math.max(solA,solB)-0.11||uSol<0.50;
        const isNestedFeature=(wrapRatio>=0.66&&minCount>=tinyLimit*0.8)||(strongRatio>=0.52&&minCount>=productCount*0.04&&!coAligned);
        const isTiny=minCount<tinyLimit;
        const formsCleanVolume=!bothMajor&&!isNestedFeature&&(
          (uSol>=0.74&&solGain>=0.07&&rec.len>=Math.sqrt(minCount)*0.65)
          ||(coAligned&&minCount<productCount*0.045&&strongRatio<0.55)
        );
        // 同一小部件被淡辅助线劈开的两半（如小按键/小饰板）：仅限较小区域且分界线明显弱于主轮廓时合并
        const isWireframeSplit=!isNestedFeature&&minCount<productCount*0.032&&improvesShape&&rec.len>=Math.sqrt(minCount)*0.75&&strongRatio<0.38&&meanDark<strongDark*0.92;
        const isCoarseMerge=granularity==='coarse'&&!isNestedFeature&&!bothMajor&&!ruinsShape&&minCount<productCount*0.045&&strongRatio<0.45;
        // 仅允许结构合理的合并（碎块清理 / 同体块共轴或实心度显著跃升 / 弱辅助线切分 / 粗分模式）；
        // 即使当前部件数超过预算，也严禁为了凑数量强行把两个不相关的独立主结构或内嵌部件粘连成「大片概括」！
        if(!(isTiny||formsCleanVolume||isWireframeSplit||isCoarseMerge||(overCap&&!ruinsShape&&!isNestedFeature&&!bothMajor&&minCount<productCount*0.09))) continue;
        if(!isTiny&&(isNestedFeature||bothMajor)) continue;
        if(!isTiny&&!formsCleanVolume&&ruinsShape) continue;
        // 代价函数：优先合并极小碎块、共轴对齐同框与显著提升几何紧致度的网格切分，重罚跨主结构 L 形粘连与吞并内嵌部件
        const cost=meanDark*160+strongRatio*120+(isTiny?0:45)+(formsCleanVolume?-105:0)+(coAligned?-55:0)+(isWireframeSplit?-40:0)
          +(bothMajor?320:0)+(ruinsShape?300:0)+(isNestedFeature?260:0)-(uSol-Math.min(solA,solB))*125-Math.min(30,rec.len*0.2);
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
      statCount[drop]=0;
    }

    // 7. 逐个区域追踪简化轮廓并合并先期提取的实心暗色结构件（车轮/底板等），映射回原图坐标
    const bucketMap=new Map();
    for(let i=0;i<n;i++){
      const rawLb=labels[i];
      if(!rawLb) continue;
      const lb=find(rawLb);
      let b=bucketMap.get(lb);
      if(!b){ b={pixels:[],minX:sw,maxX:-1,minY:sh,maxY:-1}; bucketMap.set(lb,b); }
      b.pixels.push(i);
      const x=i%sw,y=(i-x)/sw;
      if(x<b.minX)b.minX=x; if(x>b.maxX)b.maxX=x; if(y<b.minY)b.minY=y; if(y>b.maxY)b.maxY=y;
    }
    const parts=[...solidPartsRaw];
    const cleanTol=Math.max(1.4,tolerance*ds.scale*1.12);
    for(const b of bucketMap.values()){
      if(b.pixels.length<sMinPixels) continue;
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
        if(out) parts.push(out);
      }
    }
    return dedupeParts(rescale(parts)).sort((a,b)=>b.area-a.area).slice(0,maxParts);
  }

  // 统一入口：自动识别线稿、白底灰模/马克笔渲染或三维渲染图，按轮廓线拆分为多个可编辑部件并输出结构化布局解析
  function detectFromImage(rgba,width,height,options={}){
    const granularity=options.granularity||'standard';
    const maxParts=options.maxParts||(granularity==='coarse'?6:granularity==='fine'?14:10);
    const mergedOpts={...options,granularity,maxParts};
    const mode=detectImageMode(rgba,width,height);
    if(mode.shaded){
      const renderParts=detectRenderParts(rgba,width,height,mode.bg,{...mergedOpts,bgSpread:mode.bgSpread});
      if(renderParts.length>=2){
        const layout=parseLayout(renderParts,width,height,{maxParts});
        return {mode:'render',parts:layout.parts,layout};
      }
      // 白底马克笔/浅色渲染兜底：浅色车身若与白背景融合，改按线稿结构轮廓拆件
      const lineParts=detectLineArtParts(rgba,width,height,mode.bg,mergedOpts);
      if(lineParts.length>renderParts.length){
        const layout=parseLayout(lineParts,width,height,{maxParts});
        return {mode:'lineart',parts:layout.parts,layout};
      }
      if(renderParts.length){
        const layout=parseLayout(renderParts,width,height,{maxParts});
        return {mode:'render',parts:layout.parts,layout};
      }
    }
    let parts=detectLineArtParts(rgba,width,height,mode.bg,mergedOpts);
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
      }
    }else if(parts.length<maxParts){
      // 混合草图补捞：已有闭合部件（如灯罩、底座）时，补回独立开放笔迹（如分离的灯臂竖线），避免漏拆
      const inkGrid=binarize(rgba,width,height,0.78);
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
          || (cCenter&&points&&pointInPolygon(cCenter,points))
        ));
        if(!overlapsExisting){
          parts.push(cand);
          existingBoxes.push({box:cBox,points:cand.points});
        }
      }
    }
    const layout=parseLayout(parts,width,height,{maxParts});
    return {mode:'lineart',parts:layout.parts,layout};
  }

  return {binarize,components,traceBoundary,area,bounds,centroidOf,detectParts,detectFromImage,detectImageMode,parseLayout,extractStructureLines,boxIou,pointInPolygon};
});
