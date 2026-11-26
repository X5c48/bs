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

  function contour(comp,width,height,tolerance,minArea){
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
      // 追踪会带回起点作为闭合点：去掉首尾重复与相邻重复，否则 inspect 会判退化
      const same=(a,b)=>Math.abs(a.x-b.x)<1e-6&&Math.abs(a.y-b.y)<1e-6;
      let tol=tolerance,points=[];
      for(let attempt=0;attempt<6;attempt++){
        points=rules.simplifyStroke(raw,tol*tol)
          .filter((point,index,list)=>index===0||!same(point,list[index-1]));
        if(points.length>1&&same(points[0],points.at(-1))) points.pop();
        if(points.length<=72) break;
        tol*=1.45;
      }
      if(points.length<3||points.length>90) return null;
      const measured=area(points);
      if(measured<minArea) return null;
      const box=bounds(points);
      if(box.width<6||box.height<6) return null;
      return {points,area:measured,bounds:box,pixels:comp.pixels.length};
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

  // 判断底图是「线稿图」还是「带明暗/色彩的三维渲染图」
  function detectImageMode(rgba,width,height){
    // 从四角采样背景基准色
    let bgR=0,bgG=0,bgB=0,bgN=0;
    const sampleCorner=(sx,sy)=>{
      for(let dy=0;dy<4;dy++) for(let dx=0;dx<4;dx++){
        const x=Math.min(width-1,Math.max(0,sx+dx)),y=Math.min(height-1,Math.max(0,sy+dy));
        const p=(y*width+x)*4;
        if(rgba[p+3]<90) continue;
        bgR+=rgba[p];bgG+=rgba[p+1];bgB+=rgba[p+2];bgN++;
      }
    };
    sampleCorner(0,0);sampleCorner(width-4,0);sampleCorner(0,height-4);sampleCorner(width-4,height-4);
    if(!bgN) return {shaded:false,bg:[255,255,255]};
    bgR/=bgN;bgG/=bgN;bgB/=bgN;

    let fgCount=0,shadedCount=0;
    const step=Math.max(1,Math.floor(Math.sqrt((width*height)/12000)));
    let sampled=0;
    for(let y=0;y<height;y+=step){
      for(let x=0;x<width;x+=step){
        sampled++;
        const p=(y*width+x)*4;
        if(rgba[p+3]<90) continue;
        const r=rgba[p],g=rgba[p+1],b=rgba[p+2];
        const diff=Math.max(Math.abs(r-bgR),Math.abs(g-bgG),Math.abs(b-bgB));
        if(diff<=24) continue;
        fgCount++;
        const lum=(0.299*r+0.587*g+0.114*b)/255;
        const chroma=Math.max(r,g,b)-Math.min(r,g,b);
        if(lum>=0.38||chroma>=26) shadedCount++;
      }
    }
    const fgRatio=sampled?fgCount/sampled:0;
    const shadedRatio=fgCount?shadedCount/fgCount:0;
    return {shaded:fgRatio>=0.04&&shadedRatio>=0.42,bg:[bgR,bgG,bgB]};
  }

  // 降采样到分析分辨率（长边 ≤ 400px）：既消除 AI 渲染的高频像素噪点，又让 3×3 Sobel 稳定抓到宏观分件轮廓线
  function downsampleRgba(rgba,width,height,maxDim=400){
    const longest=Math.max(width,height);
    if(longest<=maxDim) return {rgba,width,height,scale:1};
    const scale=maxDim/longest;
    const sw=Math.max(32,Math.round(width*scale)),sh=Math.max(32,Math.round(height*scale));
    const out=new Uint8ClampedArray(sw*sh*4);
    for(let y=0;y<sh;y++){
      const y0=Math.floor(y/scale),y1=Math.min(height,Math.max(y0+1,Math.ceil((y+1)/scale)));
      for(let x=0;x<sw;x++){
        const x0=Math.floor(x/scale),x1=Math.min(width,Math.max(x0+1,Math.ceil((x+1)/scale)));
        let r=0,g=0,b=0,a=0,cnt=0;
        for(let yy=y0;yy<y1;yy++) for(let xx=x0;xx<x1;xx++){
          const p=(yy*width+xx)*4;
          r+=rgba[p];g+=rgba[p+1];b+=rgba[p+2];a+=rgba[p+3];cnt++;
        }
        const dp=(y*sw+x)*4;
        out[dp]=r/cnt;out[dp+1]=g/cnt;out[dp+2]=b/cnt;out[dp+3]=a/cnt;
      }
    }
    return {rgba:out,width:sw,height:sh,scale:sw/width};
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
    coarse:{highPct:0.88,lowRatio:0.52,minPct:0.028,mergeAreaPct:0.045,mergeColor:34,mergeEdgeRatio:0.68},
    standard:{highPct:0.78,lowRatio:0.44,minPct:0.014,mergeAreaPct:0.024,mergeColor:24,mergeEdgeRatio:0.54},
    fine:{highPct:0.66,lowRatio:0.38,minPct:0.008,mergeAreaPct:0.012,mergeColor:16,mergeEdgeRatio:0.42}
  };

  // 在前景掩膜内部计算多通道+拮抗色 Sobel 边缘 + 多尺度暗线谷值 → 滞后追踪 + 断口闭合 + 外沿封口 →
  // 边缘加权优先队列分水岭（精确停在轮廓线脊峰上）→ 区域邻接图（RAG）智能合并碎块。
  function splitForegroundByContours(rgba,sw,sh,fg,{minArea=40,maxParts=10,tolerance=1.8,granularity='standard'}={}){
    const n=sw*sh;
    let fgCount=0;
    for(let i=0;i<n;i++) if(fg[i]) fgCount++;
    if(fgCount<minArea) return [];

    const profile=SPLIT_PROFILES[granularity]||SPLIT_PROFILES.standard;
    const smooth=gaussianSmoothRgba(rgba,sw,sh);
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

    // 1. 多通道 Sobel（RGB + 拮抗色差）+ 多尺度暗线谷值（3×3 细缝 + 5×5 宽缝/AO 折痕）
    const edge=new Float32Array(n);
    const samples=[];
    const sobelField=(arr,x,y)=>{
      const gx=(-arr[(y-1)*sw+x-1]+arr[(y-1)*sw+x+1]-2*arr[y*sw+x-1]+2*arr[y*sw+x+1]-arr[(y+1)*sw+x-1]+arr[(y+1)*sw+x+1])*.25;
      const gy=(-arr[(y-1)*sw+x-1]-2*arr[(y-1)*sw+x]-arr[(y-1)*sw+x+1]+arr[(y+1)*sw+x-1]+2*arr[(y+1)*sw+x]+arr[(y+1)*sw+x+1])*.25;
      return Math.hypot(gx,gy);
    };
    for(let y=1;y<sh-1;y++){
      for(let x=1;x<sw-1;x++){
        const idx=y*sw+x;
        if(!fg[idx]) continue;
        // 紧贴前景外边界 1px 处天然是背景跳变，不计入内部阈值统计
        if(!(fg[idx-1]&&fg[idx+1]&&fg[idx-sw]&&fg[idx+sw])) continue;
        let maxSobel=Math.max(sobelField(lum,x,y),sobelField(rg,x,y)*.85,sobelField(yb,x,y)*.85);
        for(let ch=0;ch<3;ch++){
          const at=(xx,yy)=>smooth[(yy*sw+xx)*4+ch];
          const gx=(-at(x-1,y-1)+at(x+1,y-1)-2*at(x-1,y)+2*at(x+1,y)-at(x-1,y+1)+at(x+1,y+1))/(4*255);
          const gy=(-at(x-1,y-1)-2*at(x,y-1)-at(x+1,y-1)+at(x-1,y+1)+2*at(x,y+1)+at(x+1,y+1))/(4*255);
          const mag=Math.hypot(gx,gy);
          if(mag>maxSobel) maxSobel=mag;
        }
        const avg3=(lum[idx-sw-1]+lum[idx-sw]+lum[idx-sw+1]+lum[idx-1]+lum[idx+1]+lum[idx+sw-1]+lum[idx+sw]+lum[idx+sw+1])/8;
        let valley=Math.max(0,avg3-lum[idx]);
        if(x>=2&&y>=2&&x<sw-2&&y<sh-2){
          const avg5=(lum[idx-2*sw]+lum[idx+2*sw]+lum[idx-2]+lum[idx+2]+lum[idx-2*sw-2]+lum[idx-2*sw+2]+lum[idx+2*sw-2]+lum[idx+2*sw+2])/8;
          valley=Math.max(valley,Math.max(0,avg5-lum[idx])*.88);
        }
        const score=Math.max(maxSobel,valley*2.6);
        edge[idx]=score;
        if(score>0.025) samples.push(score);
      }
    }
    if(samples.length<12) return [];
    samples.sort((a,b)=>a-b);

    const minPartPixels=Math.max(18,Math.round(Math.max(minArea*.5,fgCount*profile.minPct)));
    const buildSeeds=highPct=>{
      const high=Math.min(0.32,Math.max(0.085,samples[Math.floor(samples.length*highPct)]));
      const low=high*profile.lowRatio;
      const seam=new Uint8Array(n);
      const stack=[];
      for(let i=0;i<n;i++) if(edge[i]>=high){ seam[i]=1; stack.push(i); }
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

      let best=[];
      for(const radius of [1,2,3]){
        const wall=dilateMask(sealed,sw,sh,radius);
        const interior=new Uint8Array(n);
        for(let i=0;i<n;i++) if(fg[i]&&!wall[i]) interior[i]=1;
        const comps=components(interior,sw,sh,minPartPixels);
        if(comps.length>=2){ best=comps; break; }
        if(comps.length>best.length) best=comps;
      }
      return {seeds:best,high};
    };

    let {seeds,high}=buildSeeds(profile.highPct);
    // 标准模式下若主阈值未拆出 2+ 部件，自动降低一档阈值重试一次
    if(seeds.length<2&&granularity==='standard'){
      const retry=buildSeeds(0.68);
      if(retry.seeds.length>=2){ seeds=retry.seeds; high=retry.high; }
    }
    if(seeds.length<2) return [];

    // 2. 边缘加权 64 桶优先队列分水岭（Meyer's Watershed）：平坦区先扩张，精确停在轮廓脊峰上
    seeds.sort((a,b)=>b.pixels.length-a.pixels.length);
    const keepSeeds=seeds.slice(0,Math.max(maxParts*2,16));
    const labels=new Int32Array(n);
    const bucketsPQ=Array.from({length:64},()=>[]);
    const heads=new Int32Array(64);
    let minBucket=64,queued=0;
    const pushPQ=idx=>{
      const b=Math.min(63,Math.max(0,Math.floor(edge[idx]*180)));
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

    // 3. 区域邻接图（RAG）智能合并：消除曲面高光造成的碎块，超 maxParts 时优先合并最弱接缝对而非丢弃部件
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
      const addPair=(a,b,eVal)=>{
        const ra=find(a),rb=find(b);
        if(!ra||!rb||ra===rb) return;
        const key=ra<rb?ra*4096+rb:rb*4096+ra;
        let rec=edges.get(key);
        if(!rec){ rec={a:Math.min(ra,rb),b:Math.max(ra,rb),len:0,edgeSum:0}; edges.set(key,rec); }
        rec.len++;rec.edgeSum+=eVal;
      };
      for(let y=0;y<sh;y++){
        for(let x=0;x<sw;x++){
          const idx=y*sw+x,la=labels[idx];
          if(!la) continue;
          if(x+1<sw&&labels[idx+1]&&labels[idx+1]!==la) addPair(la,labels[idx+1],Math.max(edge[idx],edge[idx+1]));
          if(y+1<sh&&labels[idx+sw]&&labels[idx+sw]!==la) addPair(la,labels[idx+sw],Math.max(edge[idx],edge[idx+sw]));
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
    const colorDist=(a,b)=>{
      const ca=Math.max(1,statCount[a]),cb=Math.max(1,statCount[b]);
      return Math.hypot(statR[a]/ca-statR[b]/cb,statG[a]/ca-statG[b]/cb,statB[a]/ca-statB[b]/cb);
    };

    for(let round=0;round<numLabels;round++){
      const roots=activeRoots();
      if(roots.size<=2) break;
      const adj=buildAdjacency();
      let bestPair=null,bestCost=Infinity;
      const overCap=roots.size>maxParts;
      for(const rec of adj.values()){
        const meanEdge=rec.edgeSum/Math.max(1,rec.len);
        const cDist=colorDist(rec.a,rec.b);
        const minCount=Math.min(statCount[rec.a],statCount[rec.b]);
        const isSmallWeak=minCount<fgCount*profile.mergeAreaPct&&meanEdge<high*profile.mergeEdgeRatio&&cDist<profile.mergeColor;
        const isTiny=minCount<minPartPixels;
        if(!overCap&&!isSmallWeak&&!isTiny) continue;
        const cost=meanEdge*220+cDist*.6+(isTiny?0:40);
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
      const out=contour(b,sw,sh,tolerance,minArea*.5);
      if(out) parts.push(out);
    }
    return dedupeParts(parts);
  }

  // 从带明暗/材质的三维渲染图中提取产品轮廓线并拆分部件（优先按内部轮廓线分件，兜底外轮廓+深色部件）
  function detectRenderParts(rgba,width,height,bg,{minPixels=24,minArea=200,maxParts=10,tolerance=2.4,granularity='standard'}={}){
    const ds=downsampleRgba(rgba,width,height,420);
    const sw=ds.width,sh=ds.height,invScale=1/ds.scale;
    const sMinArea=Math.max(16,minArea*ds.scale*ds.scale);
    const sMinPixels=Math.max(12,Math.round(minPixels*ds.scale*ds.scale));
    const [bgR,bgG,bgB]=bg;
    const n=sw*sh;
    const isBg=new Uint8Array(n);
    const stack=[];
    const trySeed=idx=>{
      if(isBg[idx]) return;
      const p=idx*4;
      if(ds.rgba[p+3]<90){ isBg[idx]=1; stack.push(idx); return; }
      const diff=Math.max(Math.abs(ds.rgba[p]-bgR),Math.abs(ds.rgba[p+1]-bgG),Math.abs(ds.rgba[p+2]-bgB));
      if(diff<=28){ isBg[idx]=1; stack.push(idx); }
    };
    for(let x=0;x<sw;x++){ trySeed(x); trySeed((sh-1)*sw+x); }
    for(let y=1;y<sh-1;y++){ trySeed(y*sw); trySeed(y*sw+sw-1); }
    while(stack.length){
      const idx=stack.pop();
      const x=idx%sw,y=(idx-x)/sw;
      const p0=idx*4;
      const r0=ds.rgba[p0],g0=ds.rgba[p0+1],b0=ds.rgba[p0+2];
      const push=nb=>{
        if(isBg[nb]) return;
        const p=nb*4;
        if(ds.rgba[p+3]<90){ isBg[nb]=1; stack.push(nb); return; }
        const diffBg=Math.max(Math.abs(ds.rgba[p]-bgR),Math.abs(ds.rgba[p+1]-bgG),Math.abs(ds.rgba[p+2]-bgB));
        const diffStep=Math.max(Math.abs(ds.rgba[p]-r0),Math.abs(ds.rgba[p+1]-g0),Math.abs(ds.rgba[p+2]-b0));
        if(diffBg<=32||(diffBg<=52&&diffStep<=10)){ isBg[nb]=1; stack.push(nb); }
      };
      if(x>0) push(idx-1); if(x<sw-1) push(idx+1);
      if(y>0) push(idx-sw); if(y<sh-1) push(idx+sw);
    }

    const fg=new Uint8Array(n);
    for(let i=0;i<n;i++) fg[i]=isBg[i]?0:1;
    const rescale=list=>dedupeParts(list.map(item=>{
      const points=item.points.map(pt=>({
        x:Math.min(width-1,Math.max(0,Math.round(pt.x*invScale*10)/10)),
        y:Math.min(height-1,Math.max(0,Math.round(pt.y*invScale*10)/10))
      }));
      return {points,area:area(points),bounds:bounds(points),pixels:Math.round(item.pixels*invScale*invScale)};
    }).filter(item=>item.area>=minArea));

    // 优先：识别内部轮廓线与分件接缝，把产品拆成多个无缝独立部件
    const split=rescale(splitForegroundByContours(ds.rgba,sw,sh,fg,{
      minArea:sMinArea,maxParts,tolerance:Math.max(1.2,tolerance*ds.scale),granularity
    }));
    if(split.length>=2){
      return split.sort((a,b)=>b.area-a.area).slice(0,maxParts);
    }

    // 兜底：无明显内部接缝时，提取主体外轮廓 + 显著深色独立部件
    const found=[];
    const mainComps=components(fg,sw,sh,Math.max(sMinPixels,Math.floor(sMinArea*.6)));
    let fgLums=[];
    for(const comp of mainComps){
      const out=contour(comp,sw,sh,Math.max(1.2,tolerance*ds.scale),sMinArea);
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
      const sub=contour(comp,sw,sh,Math.max(1.2,tolerance*ds.scale),sMinArea);
      if(sub&&sub.area<mainArea*.65) found.push(sub);
    }
    return rescale(found).sort((a,b)=>b.area-a.area).slice(0,maxParts);
  }

  // 统一入口：自动识别线稿、白底灰模/马克笔渲染或三维渲染图，按轮廓线拆分为多个可编辑部件
  function detectFromImage(rgba,width,height,options={}){
    const granularity=options.granularity||'standard';
    const maxParts=options.maxParts||(granularity==='coarse'?6:granularity==='fine'?14:10);
    const mergedOpts={...options,granularity,maxParts};
    const mode=detectImageMode(rgba,width,height);
    if(mode.shaded){
      const renderParts=detectRenderParts(rgba,width,height,mode.bg,mergedOpts);
      if(renderParts.length>=2) return {mode:'render',parts:renderParts};
      // 白底马克笔/浅色渲染兜底：浅色车身若与白背景融合，改按深色轮廓线拆件
      const lineParts=detectParts(binarize(rgba,width,height,0.72),width,height,mergedOpts);
      if(lineParts.length>renderParts.length) return {mode:'lineart',parts:dedupeParts(lineParts).slice(0,maxParts)};
      if(renderParts.length) return {mode:'render',parts:renderParts};
    }
    let grid=binarize(rgba,width,height,granularity==='fine'?0.68:0.62);
    let parts=detectParts(grid,width,height,mergedOpts);
    // 铅笔/淡灰线稿兜底：若默认阈值拆出的部件太少，放宽到 0.78 再识别一次细淡轮廓线
    if(parts.length<2){
      const softGrid=binarize(rgba,width,height,0.78);
      const softParts=detectParts(softGrid,width,height,mergedOpts);
      if(softParts.length>parts.length) parts=softParts;
    }
    return {mode:'lineart',parts:dedupeParts(parts).slice(0,maxParts)};
  }

  return {binarize,components,traceBoundary,area,bounds,detectParts,detectFromImage,detectImageMode};
});
