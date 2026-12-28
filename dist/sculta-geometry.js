// Local modelling only. Input is normalized by shape-model; never interpolate user labels.
const num=x=>{
  if(!Number.isFinite(x)||Math.abs(x)>1e6) throw Error('invalid dimension');
  return +x.toFixed(5);
};
const pair=(x,y)=>'('+num(x)+','+num(y)+')';
function hasLid(body,lid){
  return body!==lid&&!body.parentId&&!lid.parentId&&body.width>=body.height&&body.width<1.65*body.height&&
    lid.width>body.width*.32&&lid.width<body.width*.85&&lid.height<body.height*.25&&
    Math.abs(lid.x-body.x)<body.width*.15&&Math.abs(lid.y+lid.height/2-body.y+body.height/2)<body.height*.12;
}

// 仅调整临时装配。盖子、侧附件与存在微小描边缝隙的相邻装配体沿相邻方向贴合主体，原稿与锁定轮廓保持不动。
export function seatParts(parts){
  const edge=(part,at,sign)=>{
    const hits=[];
    part.poly.forEach(([x,y],i)=>{
      const [a,b]=part.poly[(i+1)%part.poly.length];
      if((y<=at)!==(b<=at))hits.push(sign*(x+(a-x)*(at-y)/(b-y)));
    });
    return hits.length?Math.max(...hits):-Infinity;
  };
  const seated=new Set();
  const bodies=parts.filter(p=>parts.some(q=>hasLid(p,q)));
  if(bodies.length===1){
    const body=bodies[0];
    parts=parts.map(p=>{
      if(p===body||!p.autoFit||p.locked||p.parentId||p.layer||Math.abs(p.z-body.z)>body.depth*.1)return p;
      let dx=0,dy=0;
      if(hasLid(body,p)){
        dy=Math.max(0,body.y-body.height/2-p.y-p.height/2+1);
      }else if(p.height>body.height*.55&&p.height<body.height*.95&&p.width<body.width*.65&&
        Math.abs(p.y-body.y)<body.height*.15&&Math.abs(p.x-body.x)>body.width*.56){
        const sign=Math.sign(p.x-body.x);
        let gap=Infinity;
        for(let k=-4;k<=4;k++){
          const y=p.y+k*p.height*.10;
          gap=Math.min(gap,-edge(p,y,-sign)-edge(body,y,sign));
        }
        if(gap>0&&gap<body.width*.16)dx=-sign*(gap+2);
      }
      if(dx||dy){
        const next={...p,x:p.x+dx,y:p.y+dy,poly:p.poly.map(([x,y])=>[x+dx,y+dy])};
        seated.add(next);
        return next;
      }
      return p;
    });
  }
  // The bounding box of a bent tube includes the empty space inside the
  // bend. Estimate section diameter from twice the area / perimeter instead.
  parts=parts.map(p=>{
    if(!p.autoFit||p.locked||p.layer||p.parentId||p.surface||p.poly.length<6)return p;
    const host=parts.find(q=>q!==p&&!q.layer&&!q.parentId&&q.width>p.width&&
      q.height>p.height*.85&&Math.abs(q.y-p.y)<q.height*.35&&
      Math.abs(Math.abs(q.x-p.x)-q.width/2)<p.width*.64);
    if(!host)return p;
    let twiceArea=0,perimeter=0;
    p.poly.forEach(([x,y],i)=>{
      const [a,b]=p.poly[(i+1)%p.poly.length];
      twiceArea+=x*b-y*a;perimeter+=Math.hypot(x-a,y-b);
    });
    const area=Math.abs(twiceArea);
    if(!perimeter||!area||area>p.width*p.height*.98)return p;
    const depth=Math.max(5,1.22*area/perimeter);
    return depth<p.depth?{...p,depth}:p;
  });
  // Paired side posts bracket a vertical core. The top and bottom rims
  // share its vertical axis; revolving each along its widest span produces
  // sideways drums and disconnected end caps in profile.
  const posts=parts.filter(p=>!p.parentId&&p.height>p.width*4);
  const core=parts.find(p=>!p.parentId&&p.width>p.height*.66&&p.width<p.height*1.65&&
    [-1,1].every(sign=>posts.some(q=>Math.abs(q.y-p.y)<p.height*.09&&
      Math.abs(q.height-p.height)<p.height*.18&&Math.abs(q.x-p.x-sign*p.width*.54)<p.width*.09)));
  if(core){
    parts=parts.map(p=>{
      if(!p.autoFit||p.locked||p.angle||p.surface||Math.abs(p.x-core.x)>core.width*.09)return p;
      const dy=p.y-core.y;
      if(p.width<core.width*.55)return p;
      if(p.depth<p.width*.12&&dy<0&&p.poly.length>12){
        const bridge=parts.filter(q=>q.width>p.width&&q.y>p.y&&q.y<core.y).sort((a,b)=>a.y-b.y)[0];
        if(!bridge)return p;
        const end=p.y+p.height/2,gap=bridge.y-end;
        if(gap<=0||gap>p.width*.26)return p;
        const strap={...p,y:p.y+gap/2,height:p.height+gap,
          poly:p.poly.map(([x,y])=>[x,y+gap*Math.pow(Math.max(0,1-(end-y)/p.height),3)])};
        seated.add(strap);
        return strap;
      }
      if(Math.abs(dy)<core.height*.35&&p!==core)return p;
      const layer={...p,z:core.z,depth:p===core?p.depth:Math.max(core.depth*.94,Math.min(core.depth*1.32,p.width*.65)),
        surface:'vessel'};
      seated.add(layer);
      return layer;
    });
  }
  // On centred vessels a low, broad plinth belongs under the body, not
  // across it as a horizontal cylinder. Use a rounded vertical section.
  parts=parts.map(p=>{
    if(!p.autoFit||p.locked||p.parentId||p.layer||p.surface||p.angle)return p;
    const upright=parts.find(q=>q!==p&&q.height>q.width&&q.width<p.width*.32&&
      Math.abs(q.x-p.x)<p.width*.14&&Math.abs(q.y+q.height/2-p.y+p.height/2)<p.height*.35);
    if(upright&&p.width>p.height*1.65){
      const foot={...p,surface:'vessel'};
      seated.add(foot);
      return foot;
    }
    if(p.width<3*p.height)return p;
    const body=parts.find(q=>q!==p&&!q.parentId&&q.height>p.height*2.4&&
      q.width>p.width*.6&&q.width<p.width*1.38&&Math.abs(q.x-p.x)<p.width*.09&&
      Math.abs(q.y+q.height/2-p.y+p.height/2)<p.height*.38);
    if(!body)return p;
    const plate={...p,surface:'vessel',depth:Math.min(p.width,Math.max(p.depth,body.depth*1.06))};
    seated.add(plate);
    return plate;
  });
  // Seat a narrow lid and its knob along the vertical centreline together.
  // A transverse loft otherwise tapers the underside away from the vessel.
  for(const lid of parts){
    if(!lid.autoFit||lid.locked||lid.parentId||lid.surface||lid.angle||lid.width<lid.height*2.6)continue;
    const body=parts.find(q=>q!==lid&&!q.layer&&q.height>lid.height*3&&q.width>lid.width*1.15&&
      q.width<lid.width*2&&Math.abs(q.x-lid.x)<lid.width*.09&&
      Math.abs(q.y-q.height/2-lid.y-lid.height/2)<lid.height*.38);
    const knob=parts.find(q=>q!==lid&&!q.layer&&q.width<lid.width*.48&&q.width>lid.width*.13&&
      q.height<lid.height*1.4&&Math.abs(q.x-lid.x)<lid.width*.1&&
      Math.abs(q.y+q.height/2-lid.y+lid.height/2)<lid.height*.35);
    if(!body||!knob||knob.locked||!knob.autoFit||knob.surface||knob.angle)continue;
    const capY=body.y-body.height/2-lid.height*.27;
    parts=parts.map(p=>{
      if(p!==knob&&p!==lid)return p;
      const y=p===lid?capY:capY-lid.height/2-knob.height*.33;
      const cap={...p,y,z:body.z,surface:'vessel',poly:p.poly.map(([u,v])=>[u,v+y-p.y])};
      seated.add(cap);
      return cap;
    });
  }
  // A narrow upright between two centred supports must reach both seats.
  // Moving its centre to solve one contact alone opens the opposite joint.
  parts=parts.map(p=>{
    if(!p.autoFit||p.locked||p.parentId||p.layer||p.height<p.width*1.12||p.angle)return p;
    const near=parts.filter(q=>q!==p&&!q.parentId&&q.width>p.width*2.5&&
      Math.abs(q.x-p.x)<q.width*.14&&Math.abs(q.z-p.z)<q.depth*.5&&
      Math.abs(Math.abs(q.y-p.y)-(p.height+q.height)/2)<Math.max(5,Math.min(p.width*.75,p.height*.2)));
    const up=near.find(q=>q.y<p.y),down=near.find(q=>q.y>p.y);
    if(!up||!down)return p;
    const a=up.y+up.height/2-Math.min(up.height*.24,p.width*.4);
    const b=down.y-down.height/2+Math.min(down.height*.24,p.width*.4);
    if(b<=a)return p;
    const post={...p,y:(a+b)/2,height:b-a,poly:p.poly.map(([x,y])=>[x,a+(y-p.y+p.height/2)*(b-a)/p.height])};
    seated.add(post);
    return post;
  });
  // 通用陌生多件装配贴合：消除描边内缩与曲面交接导致的悬空缝隙，绝不封闭真实大功能开口。
  return parts.map(p=>{
    if(parts.some(q=>q.surface==='ring'&&Math.hypot(p.x-q.x,p.y-q.y)<q.width*.48))return p;
    if(seated.has(p)||!p.autoFit||p.locked||p.parentId||p.layer)return p;
    const pArea=p.width*p.height;
    const maxGap=Math.min(3,Math.min(p.width,p.height)*.06);
    let bestDx=0,bestDy=0,bestGap=maxGap;
    for(const q of parts){
      if(q===p||q.parentId||q.layer)continue;
      if(q.width*q.height<pArea*1.15)continue;
      if(Math.abs(p.z-q.z)>Math.min(p.depth,q.depth)*.45)continue;
      const ovY=Math.min(p.y+p.height/2,q.y+q.height/2)-Math.max(p.y-p.height/2,q.y-q.height/2);
      const ovX=Math.min(p.x+p.width/2,q.x+q.width/2)-Math.max(p.x-p.width/2,q.x-q.width/2);
      // Preserve clear slots and stop parallel rails growing into each other.
      const parallel=(p.width>p.height*2&&q.width>q.height*2)||(p.height>p.width*2&&q.height>q.width*2);
      if(parallel&&(ovX<=0||ovY<=0))continue;
      const embed=Math.min(3,Math.min(p.width,p.height)*.08);
      if(ovY>=Math.min(p.height,q.height)*.35){
        const gapX=p.x>q.x?(p.x-p.width/2)-(q.x+q.width/2):(q.x-q.width/2)-(p.x+p.width/2);
        if(gapX>-embed&&gapX<bestGap){bestGap=gapX;bestDx=(p.x>q.x?-1:1)*(gapX+embed);bestDy=0;}
      }
      if(ovX>=Math.min(p.width,q.width)*.35){
        const gapY=p.y>q.y?(p.y-p.height/2)-(q.y+q.height/2):(q.y-q.height/2)-(p.y+p.height/2);
        if(gapY>-embed&&gapY<bestGap){bestGap=gapY;bestDx=0;bestDy=(p.y>q.y?-1:1)*(gapY+embed);}
      }
    }
    return bestDx||bestDy?{...p,x:p.x+bestDx,y:p.y+bestDy,poly:p.poly.map(([x,y])=>[x+bestDx,y+bestDy])}:p;
  });
}
function cleanPoly(poly){
  const minEdge=poly.length>12?2.2:0.5;
  const out=[];
  for(const pt of poly){
    const prev=out[out.length-1];
    if(!prev||Math.hypot(pt[0]-prev[0],pt[1]-prev[1])>=minEdge)out.push(pt);
  }
  while(out.length>3&&Math.hypot(out[0][0]-out[out.length-1][0],out[0][1]-out[out.length-1][1])<minEdge)out.pop();
  // Remove near-collinear vertices that cause Sculta horizontal bevel self-intersections on render-traced contours.
  if(out.length>8){
    const pruned=[];
    for(let i=0;i<out.length;i++){
      const a=out[(i-1+out.length)%out.length],b=out[i],c=out[(i+1)%out.length];
      const abx=b[0]-a[0],aby=b[1]-a[1],bcx=c[0]-b[0],bcy=c[1]-b[1];
      const la=Math.hypot(abx,aby),lb=Math.hypot(bcx,bcy);
      const cross=Math.abs(abx*bcy-aby*bcx)/Math.max(1e-6,la*lb);
      const offset=Math.abs(abx*bcy-aby*bcx)/Math.max(.001,Math.hypot(c[0]-a[0],c[1]-a[1]));
      if(cross>=.045||offset>.35||abx*bcx+aby*bcy<=0||pruned.length<4)pruned.push(b);
    }
    if(pruned.length>=4)return pruned;
  }
  return out.length>=3?out:poly;
}
function smoothPoly(poly){
  if(poly.length<5||poly.length>240)return poly;
  const out=[];
  for(let i=0;i<poly.length;i++){
    const a=poly[i],b=poly[(i+1)%poly.length];
    out.push([a[0]*.75+b[0]*.25,a[1]*.75+b[1]*.25]);
    out.push([a[0]*.25+b[0]*.75,a[1]*.25+b[1]*.75]);
  }
  return cleanPoly(out);
}
function profile(p,i,parts){
  const {z}=p;
  const maxPartArea=parts.reduce((m,q)=>Math.max(m,q.width*q.height),1);
  const tinySliver=p.autoFit&&!p.parentId&&!(p.layer>0)&&(p.width*p.height)<maxPartArea*.055&&
    Math.max(p.width,p.height)/Math.max(1,Math.min(p.width,p.height))>=2.2;
  const depth=tinySliver?Math.min(p.depth,Math.max(8,Math.min(p.width,p.height)*.9)):p.depth;
  const poly=cleanPoly(p.poly);
  if(poly.length<3||poly.length>512||depth<=0)throw Error('unsupported outline');
  const base='extrude2d(['+poly.map(([x,y])=>pair(x,-y)).join(',')+'], z0='+num(-z-depth/2)+', z1='+num(-z+depth/2)+')';
  const flat='p'+i+' = '+base+' | rot(90,0,0)';
  const span=Math.min(p.width||Infinity,p.height||Infinity);
  const organic=p.shape!=='rectangle'&&!p.parentId&&!(p.layer>0)&&poly.length>=8;
  const maxBr=p.layer>0||p.parentId?8:organic?28:22;
  const br=depth>=4?Math.min(depth*(p.layer>0||p.parentId?.24:organic?.40:.28),span*(organic?.24:.14),maxBr):0;
  const segs=organic&&br>=4?4:br>=6?3:2;
  const beveled=br>=0.8?'p'+i+' = '+base+' | bevel("horizontal", '+num(br)+', segs='+segs+') | rot(90,0,0)':null;
  const smoothBase=organic&&beveled?'extrude2d(['+smoothPoly(poly).map(([x,y])=>pair(x,-y)).join(',')+'], z0='+num(-z-depth/2)+', z1='+num(-z+depth/2)+')':base;
  const softBr=br>=1.8?br*.55:0;
  const softBeveled=softBr>=0.6?'p'+i+' = '+smoothBase+' | bevel("horizontal", '+num(softBr)+', segs=3) | rot(90,0,0)':null;
  const microBr=br>=2.4?br*.22:0;
  const microBeveled=microBr>=0.5?'p'+i+' = '+smoothBase+' | bevel("horizontal", '+num(microBr)+', segs=2) | rot(90,0,0)':null;
  const fixed={code:()=>beveled||flat,fallbackCode:()=>softBeveled||microBeveled||flat,flatCode:()=>microBeveled||flat,plainCode:()=>flat,beveled:!!beveled};
  if(p.shape==='rectangle'||poly.length<6||p.parentId||p.layer>0)return fixed;
  // A broad foot or shade aligned to the end of a slender post revolves about the post.
  const meets=(foot,post)=>foot!==post&&!post.parentId&&!foot.parentId&&post.height>post.width*1.8&&
    post.width<foot.width*.45&&foot.width>foot.height&&Math.abs(post.x-foot.x)<.09*foot.width&&
    Math.abs(Math.abs(post.y-foot.y)-(post.height+foot.height)*.5)<Math.max(6,Math.min(24,post.height*.11))&&
    Math.abs(post.z-foot.z)<.35*Math.min(foot.depth,post.depth);
  const stacked=parts.some(q=>meets(p,q));
  const supports=parts.filter(q=>meets(q,p));
  const post=supports.some(q=>q.y>p.y)&&supports.some(q=>q.y<p.y);
  // 扁宽主体有居中的短盖时沿竖轴放样，避免壶身变成横放的圆筒。
  const capped=parts.some(q=>hasLid(p,q)||hasLid(q,p));
  const vertical=stacked||capped||p.height>p.width;
  // 多层板件保留平面与圆角，避免两侧变成圆管，导致贴在侧面的嵌件悬空；
  // 但若细条紧贴在更厚主筒体的上下沿（如圆柱高光面片），保持圆润截面而非拉成方板屋檐。
  const broadInset=parts.some(q=>q.layer>0&&q.width>p.width*.5&&q.width<p.width&&
    Math.abs(q.x-p.x)+q.width/2<=p.width/2&&Math.abs(q.y-p.y)+q.height/2<=p.height/2);
  const cylinderSkin=!stacked&&!broadInset&&p.width>p.height*3.5&&parts.some(q=>q!==p&&!q.parentId&&
    q.height>p.height*2.2&&Math.abs(q.x-p.x)<Math.max(p.width,q.width)*.15&&
    Math.min(p.x+p.width/2,q.x+q.width/2)-Math.max(p.x-p.width/2,q.x-q.width/2)>p.width*.75&&
    Math.abs(Math.abs(q.y-p.y)-(q.height+p.height)*.5)<Math.max(12,p.height*.45));
  const panel=!stacked&&!cylinderSkin&&(broadInset||p.width>p.height*3&&parts.some(q=>q!==p&&q.width>q.height*3&&q.width>p.width*.5));
  const effDepth=cylinderSkin?Math.min(depth,Math.max(p.height*1.35,depth*.48)):depth;
  // In Sculta coordinates the vertical axis points up. Try axis-aligned loft first,
  // then fall back to PCA principal-axis loft for tilted cylindrical/ergonomic parts (e.g. angled handles).
  const tryLoft=(pts2d,tol)=>{
    const lo=Math.min(...pts2d.map(q=>q[0])),hi=Math.max(...pts2d.map(q=>q[0]));
    if(hi-lo<8)return null;
    const slices=[],count=Math.max(32,Math.min(72,Math.ceil((hi-lo)/7)));
    for(let j=0;j<=count;j++){
      const pos=lo+.1+(hi-lo-.2)*j/count;
      const u=stacked?Math.min(hi-(hi-lo)*.05,Math.max(lo+(hi-lo)*.08,pos)):pos,h=[];
      pts2d.forEach(([x,y],k)=>{
        const [a,b]=pts2d[(k+1)%pts2d.length];
        if((x<=u)!==(a<=u))h.push(y+(u-x)*(b-y)/(a-x));
      });
      if(h.length<2)return null;
      if(h.length>2){
        // A single section can cross both edges of a real notch. A loft
        // between extrema would bridge it. Preserve the traced profile instead.
        h.sort((a,b)=>a-b);
        if(h.some((v,i)=>i%2===0&&i>0&&v-h[i-1]>.75))return null;
      }
      const loY=Math.min(...h),hiY=Math.max(...h);
      const r=(hiY-loY)/2;
      if(r<.015)return null;
      slices.push({u:pos,r,m:(loY+hiY)/2});
    }
    const area=Math.abs(pts2d.reduce((sum,[x,y],j)=>{const [a,b]=pts2d[(j+1)%pts2d.length];return sum+x*b-y*a},0))/2;
    const sampled=slices.slice(1).reduce((s,v,j)=>s+(v.r+slices[j].r)*(v.u-slices[j].u),0);
    if(!area||Math.abs(sampled/area-1)>tol)return null;
    return {lo,hi,slices,maxR:Math.max(...slices.map(s=>s.r))};
  };
  if(Math.min(p.width,p.height)<5)return fixed;
  const pts=poly.map(([x,y])=>vertical?[-y,x]:[x,-y]);
  const tol=stacked?.07:organic?.055:.025;
  let fit=tryLoft(pts,tol);
  let pcaTransform=null;
  if(!fit&&!stacked&&!capped&&poly.length>=6){
    // Compute 2D PCA principal axis in Sculta (X=x, Z=-y) plane for tilted handles/grips.
    const cx=poly.reduce((s,q)=>s+q[0],0)/poly.length;
    const cz=poly.reduce((s,q)=>s-q[1],0)/poly.length;
    let sxx=0,szz=0,sxz=0;
    for(const [x,y] of poly){
      const dx=x-cx,dz=-y-cz;
      sxx+=dx*dx;szz+=dz*dz;sxz+=dx*dz;
    }
    const angle=.5*Math.atan2(2*sxz,szz-sxx); // angle from Z-axis toward X-axis
    const deg=angle*180/Math.PI;
    if(Math.abs(deg)>6&&Math.abs(deg)<84){
      const co=Math.cos(angle),si=Math.sin(angle);
      const local=poly.map(([x,y])=>{
        const dx=x-cx,dz=-y-cz;
        // Rotate by -angle around Y so principal axis aligns with Z (u = dz*co + dx*si, v = dx*co - dz*si)
        return [dz*co+dx*si,dx*co-dz*si];
      });
      const pcaFit=tryLoft(local,.06);
      if(pcaFit){
        // If a tilted handle/arm meets a larger host above or below, keep full shaft radius at the mating end
        // and embed slightly into the host so skewed-end tapering never leaves a floating air gap.
        const midR=pcaFit.slices[Math.floor(pcaFit.slices.length/2)].r;
        const meetsAbove=parts.some(q=>q!==p&&!q.parentId&&q.width*q.height>p.width*p.height*1.1&&
          Math.abs((p.y-p.height/2)-(q.y+q.height/2))<22&&
          Math.min(p.x+p.width/2,q.x+q.width/2)-Math.max(p.x-p.width/2,q.x-q.width/2)>p.width*.2);
        const meetsBelow=parts.some(q=>q!==p&&!q.parentId&&q.width*q.height>p.width*p.height*1.1&&
          Math.abs((q.y-q.height/2)-(p.y+p.height/2))<22&&
          Math.min(p.x+p.width/2,q.x+q.width/2)-Math.max(p.x-p.width/2,q.x-q.width/2)>p.width*.2);
        if(meetsAbove){
          const end=pcaFit.slices.length-1;
          for(let k=end-4;k<=end;k++){
            if(pcaFit.slices[k].r<midR*.85)pcaFit.slices[k].r=midR*.92;
          }
          const last=pcaFit.slices[end];
          pcaFit.slices.push({u:last.u+14,r:midR*.92,m:last.m});
        }
        if(meetsBelow){
          for(let k=0;k<=4;k++){
            if(pcaFit.slices[k].r<midR*.85)pcaFit.slices[k].r=midR*.92;
          }
          const first=pcaFit.slices[0];
          pcaFit.slices.unshift({u:first.u-14,r:midR*.92,m:first.m});
        }
        fit=pcaFit;
        pcaTransform={cx,cz,deg};
      }
    }
  }
  if(!fit)return fixed;
  const {lo,hi,slices,maxR}=fit;
  const count=slices.length-1;
  // Limit smoothing to shallow bends; preserve sharp transitions and endpoints.
  for(const field of ['r','m']){
    const samples=slices.map(p=>p[field]);
    for(let j=1;j<count;j++){
      const delta=(samples[j-1]+samples[j+1])/2-samples[j];
      if(Math.abs(delta)<Math.min(2,(hi-lo)/count*.28))slices[j][field]+=delta*.45;
    }
  }
  const shifts=[0,0];
  return {vertical:pcaTransform?true:vertical,lo,hi,shifts,supports:post?supports:[],fallbackCode:()=>beveled||flat,flatCode:()=>flat,code(){
    const rings=slices.map(({u,m,r},j)=>{
      const s=effDepth*.5*(panel?1:Math.min(1,r/(maxR*((vertical||pcaTransform)&&!stacked ? .85 : 1))));
      const ring=Array.from({length:48},(_,k)=>{
        const a=Math.PI*k/24;
        const curve=t=>panel?Math.sign(t)*Math.pow(Math.abs(t),.30):t;
        const xCoord=pcaTransform?m:(vertical?m:-m);
        return pair(xCoord+r*curve(Math.cos(a)),(pcaTransform?0:z)+s*curve(Math.sin(a)));
      });
      const adjusted=u-shifts[0]*(1-j/count)**64+shifts[1]*(j/count)**64;
      return '('+num(adjusted)+',['+ring.join(',')+'])';
    });
    if(pcaTransform){
      return 'p'+i+' = loft(['+rings.join(',')+'], segs=48) | rot(0,'+num(pcaTransform.deg)+',0) | move('+num(pcaTransform.cx)+','+num(z)+','+num(pcaTransform.cz)+')';
    }
    return 'p'+i+' = loft(['+rings.join(',')+'], segs=48)'+(vertical?'':' | rot(0,90,0)');
  }};
}
function distance(session,i,j){
  const msg=session.eval('clearance(p'+i+',p'+j+')',{strict:true}).text;
  const match=msg.match(/CLEAR min_dist=([\d.]+) closest_a=\[([^\]]+)\] closest_b=\[([^\]]+)\]/);
  if(match)return {d:+match[1],a:match[2].split(',').map(Number),b:match[3].split(',').map(Number)};
  return {d:/(CONTACT|INTERSECTING)/.test(msg)?0:Infinity};
}
export function build(engine,parts,alreadySeated=false){
  if(!alreadySeated)parts=seatParts(parts);
  const profiles=parts.map(profile);
  const validPart=v=>v&&v.watertight&&v.consistent_winding&&!v.degenerate_faces&&!v.nan_verts;
  const evalCodes=(codes)=>{
    const session=engine.createSession();
    try{
      const o=session.eval(['units("mm")',...codes].join('\n'),{strict:true});
      if(!o.ok||Object.keys(o.parts).length!==parts.length||Object.values(o.parts).some(v=>!validPart(v)))throw Error('invalid mesh');
      return session;
    }catch(e){session.free();throw e}
  };
  const open=()=>{
    try{
      return evalCodes(profiles.map(t=>t.code()));
    }catch{
      // Per-part fallback: keep valid loft/bevel parts and downgrade only failing polygons to plain extrude2d.
      const resolved=profiles.map((t,idx)=>{
        const primary=t.code();
        const fallback=t.fallbackCode?t.fallbackCode():primary;
        const flat=t.flatCode?t.flatCode():fallback;
        for(const candidate of new Set([primary,fallback,flat,t.plainCode?.()])){
          if(!candidate)continue;
          const probe=engine.createSession();
          try{
            const r=probe.eval('units("mm")\n'+candidate,{strict:true});
            if(r.ok&&validPart(r.parts['p'+idx])){
              t.code=()=>candidate;
              if(candidate!==primary)t.shifts=null;
              return candidate;
            }
          }catch{}finally{probe.free()}
        }
        t.code=()=>flat;
        t.shifts=null;
        return flat;
      });
      return evalCodes(resolved);
    }
  };
  let session=open();
  try{
    const joins=[];
    // Only bridge tiny axial gaps between adjacent outlines, never edit locked parts.
    for(let i=0;i<profiles.length&&parts.length<=10;i++){
      const t=profiles[i];if(!t.shifts||parts[i].locked||!parts[i].autoFit)continue;
      const axis=t.vertical?2:0;
      for(let j=0;j<profiles.length;j++){
        if(i===j||parts[j].parentId||parts[j].layer>0)continue;
        const p=parts[i],q=parts[j];
        const endpoint=t.vertical?p.y>q.y:p.x<q.x,side=+endpoint;
        if(t.shifts[side]||Math.abs(p.z-q.z)>.2*Math.min(p.depth,q.depth))continue;
        if((p.width>p.height*2&&q.width>q.height*2)||(p.height>p.width*2&&q.height>q.width*2))continue;
        const gap=distance(session,i,j);
        if(!(gap.d>0&&gap.d<(t.supports.includes(q)?Math.min(25,.11*p.height):Math.min(4,.03*(t.hi-t.lo)))))continue;
        const delta=(gap.b[axis]-gap.a[axis])*(endpoint?1:-1);
        if(delta<.92*gap.d||Math.abs(gap.a[axis]-(endpoint?t.hi:t.lo))>.5)continue;
        t.shifts[side]=gap.d*gap.d/delta+.035;
        joins.push({i,j,side,gap:gap.d});
      }
    }
    if(joins.length){
      const candidate=open();
      if(joins.every(({i,j})=>distance(candidate,i,j).d===0)){
        session.free();session=candidate;
      }else{candidate.free();joins.length=0}
    }
    return {bytes:session.exportSceneBytes('glb').slice(),joins,rounded:profiles.filter(p=>p.shifts).length};
  }finally{session.free()}
}

// Sculta shares indexed geometry between translated instances. Each node is a part.
export function meshes(bytes,count){
  const buf=bytes.buffer,offset=bytes.byteOffset;
  const end=20+new DataView(buf,offset).getUint32(12,true);
  const g=JSON.parse(new TextDecoder().decode(bytes.subarray(20,end)));
  function data(i){
    const a=g.accessors[i],v=g.bufferViews[a.bufferView],C=({5126:Float32Array,5123:Uint16Array,5125:Uint32Array})[a.componentType];
    if(v.byteStride)throw Error('unsupported geometry');
    return new C(buf,offset+end+8+(v.byteOffset||0)+(a.byteOffset||0),a.count*(a.type==='VEC3'?3:1));
  }
  const nodes=g.nodes?.filter(node=>node.mesh!=null)??g.meshes.map((m,mesh)=>({mesh,name:m.name}));
  if(nodes.length!==count)throw Error('incomplete scene');
  const ids=new Set();
  return nodes.map(node=>{
    const m=g.meshes[node.mesh],t=m.primitives[0],id=Number((node.name||m.name).slice(1));
    if(!Number.isInteger(id)||id<0||id>=count||ids.has(id))throw Error('invalid part index');
    ids.add(id);
    // Placement and seating mutate vertices, so even the origin needs its own copy.
    const v=data(t.attributes.POSITION).slice();
    if(node.translation)for(let i=0;i<v.length;i++)v[i]+=node.translation[i%3];
    return {id,v,n:data(t.attributes.NORMAL),idx:data(t.indices)};
  });
}

// Match the original screen axes, perspective and framing, with per-pixel depth tests.
export function draw(objects,{width:w,height:h,azimuth,elevation,radius,colors,finishMask,materials,partIds,pickIds,fitView=false,surfaceNormals,sourceXY}){
  const az=-azimuth*Math.PI/180,el=Math.max(-85,Math.min(85,elevation))*Math.PI/180;
  const ca=Math.cos(az),sa=Math.sin(az),ce=Math.cos(el),se=Math.sin(el);
  // Ease into perspective away from an exact front/back elevation.
  const tilt=Math.min(1,Math.hypot(sa,se*ce)*6);
  const strength=tilt*tilt*(3-2*tilt);
  const f=radius*5.8/Math.max(strength,.0001);
  let scale=Math.min(w,h)*.40/radius,originX=w/2,originY=h/2;
  const perspective=strength>.0001;
  // Frame the actual projected mesh, including depth. Picking uses the same transform.
  if(fitView){
    let left=Infinity,right=-Infinity,top=Infinity,bottom=-Infinity;
    for(const {v} of objects)for(let k=0;k<v.length;k+=3){
      const X=1000*v[k],Y=-1000*v[k+1],Z=-1000*v[k+2],z=X*sa+Z*ca;
      const factor=perspective?f/(f+Y*se+z*ce):1;
      const x=(X*ca-Z*sa)*factor,y=(Y*ce-z*se)*factor;
      left=Math.min(left,x);right=Math.max(right,x);
      top=Math.min(top,y);bottom=Math.max(bottom,y);
    }
    if(right>left&&bottom>top){
      scale=.8*Math.min(w/(right-left),h/(bottom-top));
      originX-=scale*(left+right)/2;
      originY-=scale*(top+bottom)/2;
    }
  }
  const depth=new Float32Array(w*h).fill(Infinity),owner=(partIds||pickIds||new Int16Array(w*h)).fill(-1);
  const pixels=partIds?null:new Uint8ClampedArray(w*h*4);
  let covered=0;
  for(const {v,n,idx,id} of objects){
    const tint=colors?.[id];
    const finish=materials?.[id]||'';
    const grille=tint&&/网罩/.test(finish);
    const metal=/金属|钢|银|铝|铜|metal|steel|alumin/i.test(finish);
    const polished=/玻璃|镜面|镜头|glass|lens/i.test(finish);
    const matte=/哑光|橡胶|磨砂|rubber|matte/i.test(finish);
    const pts=[];
    for(let k=0;k<v.length;k+=3){
      const X=1000*v[k],Y=-1000*v[k+1],Z=-1000*v[k+2];
      const x=X*ca-Z*sa,z=X*sa+Z*ca,y=Y*ce-z*se,d=Y*se+z*ce;
      const s=scale*(perspective?f/(f+d):1);
      const nx=n[k]*ca+n[k+2]*sa,nz1=n[k]*sa-n[k+2]*ca;
      const ny=-n[k+1]*ce-nz1*se,nz=-n[k+1]*se+nz1*ce;
      const key=Math.max(0,-.43*nx-.68*ny-.59*nz);
      const fill=Math.max(0,.72*nx-.12*ny-.68*nz);
      const bounce=Math.max(0,ny)*.18;
      const light=tint?(128+101*key+36*fill-15*ny):(88+110*key+28*fill+16*bounce-14*ny);
      pts.push({x,y,d,u:x*s+originX,t:y*s+originY,light,X,Y,nx,ny,nz});
    }
    for(let k=0;k<idx.length;k+=3){
      const a=pts[idx[k]],b=pts[idx[k+1]],c=pts[idx[k+2]];
      const uz=b.d-a.d,vz=c.d-a.d;
      const A=b.u-a.u,B=c.u-a.u,C=b.t-a.t,D=c.t-a.t,det=A*D-B*C;
      if(Math.abs(det)<1e-8)continue;
      const right=Math.min(w-1,Math.max(a.u,b.u,c.u)),bottom=Math.min(h-1,Math.max(a.t,b.t,c.t));
      for(let y=Math.max(0,Math.ceil(Math.min(a.t,b.t,c.t)));y<=bottom;y++)
        for(let x=Math.max(0,Math.ceil(Math.min(a.u,b.u,c.u)));x<=right;x++){
          const s=((x-a.u)*D-(y-a.t)*B)/det,t=((y-a.t)*A-(x-a.u)*C)/det;
          if(s< -1e-6||t< -1e-6||s+t>1.000001)continue;
          const d=perspective?1/((1-s-t)/(f+a.d)+s/(f+b.d)+t/(f+c.d))-f:a.d+s*uz+t*vz;
          const j=y*w+x;
          if(d>=depth[j])continue;
          if(owner[j]<0)covered++;
          owner[j]=id;depth[j]=d;
          if(partIds){
            if(sourceXY){
              // Undo the camera transform at the visible surface only.
              const invScale=(perspective?(f+d)/f:1)/scale;
              const px=(x-originX)*invScale,py=(y-originY)*invScale;
              sourceXY[j*2]=px*ca+(d*ce-py*se)*sa;
              sourceXY[j*2+1]=py*ce+d*se;
            }
            if(surfaceNormals){
              surfaceNormals[j*3]=a.nx+s*(b.nx-a.nx)+t*(c.nx-a.nx);
              surfaceNormals[j*3+1]=a.ny+s*(b.ny-a.ny)+t*(c.ny-a.ny);
              surfaceNormals[j*3+2]=a.nz+s*(b.nz-a.nz)+t*(c.nz-a.nz);
            }
            continue;
          }
          if(finishMask)finishMask[j]=tint?1:0;
          let l=a.light+s*(b.light-a.light)+t*(c.light-a.light);
          let spec=0;
          const nx=a.nx+s*(b.nx-a.nx)+t*(c.nx-a.nx);
          const ny=a.ny+s*(b.ny-a.ny)+t*(c.ny-a.ny);
          const nz=a.nz+s*(b.nz-a.nz)+t*(c.nz-a.nz);
          const len=Math.max(.001,Math.hypot(nx,ny,nz));
          const u=nx/len+(x/w-.5)*.28,v=ny/len+(y/h-.5)*.23;
          const edge=(1-Math.min(1,Math.abs(nz)/len))**3;
          if(tint){
            // Two rectangular softboxes and a narrow rim reflected by the interpolated normal.
            const rough=matte?.21:polished?.045:metal?.095:.14;
            const broad=Math.exp(-(((u+.31)/.44)**6+((v+.32)/rough)**2));
            const strip=Math.exp(-(((u-.46)/rough)**2+((v+.08)/.55)**6));
            spec=(broad+.72*strip)*(matte?19:polished?165:metal?88:44)+edge*(matte?18:60);
            if(metal)l*=.87+.2*Math.cos(9*v+3*u);
          }else{
            // Studio sculpting-clay satin highlight + crisp Fresnel rim separation on curved/beveled normals.
            const broad=Math.exp(-(((u+.31)/.44)**4+((v+.32)/.19)**2));
            const strip=Math.exp(-(((u-.46)/.17)**2+((v+.08)/.54)**4));
            spec=(broad+.62*strip)*30+edge*22;
          }
          if(grille){
            const step=radius/56;
            const v=(a.Y+s*(b.Y-a.Y)+t*(c.Y-a.Y))/step;
            const u=(a.X+s*(b.X-a.X)+t*(c.X-a.X))/step+Math.round(v)*.5;
            if((u-Math.round(u))**2+(v-Math.round(v))**2<.096)l*=.32;
          }
          if(tint){
            pixels[j*4]=tint[0]*l/219+spec;
            pixels[j*4+1]=tint[1]*l/219+spec;
            pixels[j*4+2]=tint[2]*l/219+spec;
          }else{
            // Warm studio key + subtle cool shadow fill + soft Reinhard highlight roll-off (no chalky clipping).
            const tone=val=>val>216?216+(val-216)*39/(val-177):val;
            const warm=Math.max(0,l-135)*.035, cool=Math.max(0,135-l)*.04;
            pixels[j*4]=tone(l+spec+warm-cool*.6);
            pixels[j*4+1]=tone(l+spec+1.5);
            pixels[j*4+2]=tone(l+spec+4.5+cool-warm*.7);
          }
          pixels[j*4+3]=255;
        }
    }
  }
  if(partIds)return owner;
  if(covered<12)throw Error('empty model');
  // Screen-space ambient occlusion & contact shading in model units. Leave material and mask passes unchanged.
  if(!colors&&!finishMask){
    const singleSculpt=objects.length===1&&objects[0].idx.length>4000;
    const step=Math.max(1,Math.min(w,h)/260),shade=new Float32Array(w*h);
    const samples=singleSculpt?16:32;
    const kernel=Array.from({length:samples},(_,i)=>{
      const r=step*(.38+(singleSculpt?7:8)*((i+.5)/samples)**2),a=i*2.39996323;
      return [r*Math.cos(a),r*Math.sin(a),r];
    });
    const tile=Math.ceil(step*8.4)+3,cols=Math.ceil(w/tile),rows=Math.ceil(h/tile);
    const labels=new Int16Array(cols*rows).fill(-1);
    if(!singleSculpt){
      for(let y=0;y<h;y++){
        const base=Math.floor(y/tile)*cols;
        for(let x=0,j=y*w;x<w;x++,j++)if(owner[j]>=0){
          const k=base+Math.floor(x/tile);
          labels[k]=labels[k]===-1||labels[k]===owner[j]?owner[j]:-2;
        }
      }
    }
    const contacts=singleSculpt?null:labels.map((id,k)=>{
      if(id<0)return id===-2?1:0;
      const x=k%cols,y=Math.floor(k/cols);
      for(let v=Math.max(0,y-1);v<=Math.min(rows-1,y+1);v++){
        for(let u=Math.max(0,x-1);u<=Math.min(cols-1,x+1);u++){
          const other=labels[v*cols+u];
          if(other!==-1&&other!==id)return 1;
        }
      }
      return 0;
    });
    const nearContact=singleSculpt?()=>1:j=>contacts[Math.floor(j/w/tile)*cols+Math.floor((j%w)/tile)];
    for(let j=0;j<owner.length;j++)if(owner[j]>=0&&nearContact(j)){
      const x=j%w,y=Math.floor(j/w);
      const angle=(j*1.61803399)%6.2831853,co=Math.cos(angle),si=Math.sin(angle);
      let sum=0;
      for(let i=0;i<kernel.length;i++){
        const u=kernel[i][0],v=kernel[i][1],r=kernel[i][2];
        const xx=x+Math.round(u*co-v*si),yy=y+Math.round(u*si+v*co);
        if(xx<0||xx>=w||yy<0||yy>=h)continue;
        const q=yy*w+xx;
        if(owner[q]<0||(!singleSculpt&&owner[q]===owner[j]))continue;
        const gap=(depth[j]-depth[q])*scale;
        if(singleSculpt){
          if(gap>step*1.4)sum+=Math.min(1,(gap-step*1.4)/(r*1.5))/(1+gap/(42*step));
        }else if(gap>0){
          sum+=Math.min(1,gap/r)/(1+gap/(38*step));
        }
      }
      shade[j]=sum/samples;
    }
    for(let j=0;j<owner.length;j++)if(owner[j]>=0){
      let sum=0,count=0;
      if(nearContact(j))for(let dy=-2;dy<=2;dy++)for(let dx=-2;dx<=2;dx++){
        if(j%w+dx<0||j%w+dx>=w)continue;
        const q=j+dy*w+dx;
        if(owner[q]===owner[j]&&Math.abs(depth[q]-depth[j])*scale<8){sum+=shade[q];count++}
      }
      const ao=count?1-(singleSculpt?.62:.86)*sum/count:1;
      const lift=singleSculpt?(5-6*(j/owner.length-.5)):(9-8*(j/owner.length-.5));
      for(let k=0;k<3;k++)pixels[4*j+k]=Math.max(0,Math.min(255,pixels[4*j+k]*ao+lift));
    }
  }
  for(let j=w;j<owner.length;j++)if(owner[j]>=0){
    if((owner[j-w]>=0&&owner[j-w]!==owner[j])||(j%w&&owner[j-1]>=0&&owner[j-1]!==owner[j])){
      for(let k=0;k<3;k++)pixels[4*j+k]*=.72;
    }
  }
  return pixels;
}

// Intersect the actual triangulated front surface, including rounded and
// sloping hosts. A bounding box alone cannot tell where a small control sits.
function surfaceInterval({v,idx},x,y){
  let front=-Infinity,back=Infinity;
  for(let k=0;k<idx.length;k+=3){
    const a=3*idx[k],b=3*idx[k+1],c=3*idx[k+2];
    const dx=x-v[a],dy=y-v[a+1];
    const u=v[b]-v[a],w=v[c]-v[a],r=v[b+1]-v[a+1],s=v[c+1]-v[a+1];
    const determinant=u*s-w*r;
    if(Math.abs(determinant)<1e-14)continue;
    const m=(dx*s-dy*w)/determinant,n=(dy*u-dx*r)/determinant;
    if(m< -1e-6||n< -1e-6||m+n>1.000001)continue;
    const z=v[a+2]+m*(v[b+2]-v[a+2])+n*(v[c+2]-v[a+2]);
    front=Math.max(front,z);back=Math.min(back,z);
  }
  return front>back?{front,back}:null;
}

export function fitFrontDetails(objects,parts){
  const byId=new Map(objects.map(o=>[parts[o.id].partId,o]));
  const ordered=objects.filter(o=>parts[o.id].layer>0).sort((a,b)=>parts[a.id].layer-parts[b.id].layer);
  for(const obj of ordered){
    const part=parts[obj.id],host=byId.get(part.parentId);
    if(!part.autoFit||part.locked||!part.parentId||!host||host===obj)continue;
    const base=parts[host.id];
    if(part.width*part.height>base.width*base.height*.6)continue;
    const samples=[];
    for(const dx of [-.28,0,.28])for(const dy of [-.28,0,.28]){
      const x=(part.x+dx*part.width)/1000,y=-(part.y+dy*part.height)/1000;
      const parent=surfaceInterval(host,x,y),child=surfaceInterval(obj,x,y);
      if(parent&&child)samples.push({parent,child});
    }
    if(samples.length<4)continue;
    // Preserve a visible step at the front and leave the host's back intact.
    const offsets=samples.map(({parent,child})=>{
      const embed=Math.min((child.front-child.back)*.28,(parent.front-parent.back)*.22);
      return parent.front-embed-child.back;
    }).sort((a,b)=>a-b);
    const move=offsets[Math.floor(offsets.length*.7)];
    if(!Number.isFinite(move)||Math.abs(move)>base.depth*.00055)continue;
    for(let j=2;j<obj.v.length;j+=3)obj.v[j]+=move;
  }
}
