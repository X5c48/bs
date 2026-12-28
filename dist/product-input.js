// Final rendering starts with the product artwork. Registration is entirely in the sketch plane.
(function(root){
  function baseline(asset){
    if(root.WuyingDesignModel?.resolveBase)return root.WuyingDesignModel.resolveBase(asset);
    const d=asset.draft,ref=d?.reference?.blobId;
    const saved=[d?.productBase,asset.design?.views?.front?.renderBase].find(b=>b?.parts?.length&&b.blobId===ref);
    return saved?.parts||d?.lineage?.parts||[];
  }
  function correspondences(asset,model,include){
    const before=new Map(baseline(asset).map(p=>[p.id,p]));
    const fixed=[],moved=[],changes=[],regions=[];
    for(const part of asset.draft?.parts||[]){
      const old=before.get(part.id);
      if(!old)continue;
      if(include&&!include(part)){
        const src=old.photoBox?{...old,...old.photoBox,angle:0}:old;
        const pts=model.polygon(src);
        fixed.push({x:src.x,y:src.y,dx:0,dy:0});
        for(let i=0;i<pts.length;i+=Math.ceil(pts.length/24))fixed.push({x:pts[i].x,y:pts[i].y,dx:0,dy:0});
        continue;
      }
      const diff=['x','y','width','height','angle','depth','z','surface','wall'].filter(k=>old[k]!==part[k]);
      const nodes=JSON.stringify(old.points)!==JSON.stringify(part.points);
      if(diff.length||nodes)changes.push({name:part.name,fields:diff.map(k=>k+' '+old[k]+' to '+part[k]),nodes});
      // A fitted front elevation may be offset from the visible part in an oblique photograph.
      const aligned=old.photoBox;
      const reshaped=nodes||diff.some(k=>['width','height','x','y','angle'].includes(k));
      if(reshaped&&!aligned)regions.push({old,part,nodes});
      const a=model.polygon(old),b=model.polygon(part);
      const add=(from,to)=>{
        const dx=from.x-to.x,dy=from.y-to.y;
        if(![dx,dy].every(Number.isFinite))return;
        (Math.hypot(dx,dy)>.1?moved:fixed).push({x:to.x,y:to.y,dx,dy});
      };
      if(aligned){
        const source={...old,...aligned,angle:0};
        const target={...source,x:source.x+part.x-old.x,y:source.y+part.y-old.y,
          width:source.width*part.width/old.width,height:source.height*part.height/old.height,angle:part.angle-old.angle};
        if(reshaped)regions.push({old:source,part:target,nodes});
        add(source,target);
        const from=model.polygon(source),to=model.polygon(target);
        for(let i=0;i<from.length;i+=Math.ceil(from.length/24))add(from[i],to[i]);
        continue;
      }
      add(old,part);
      // For different node counts, associate points by their local bounding coordinates.
      for(let i=0;i<b.length;i+=Math.ceil(b.length/24)){
        const q=b[i];
        if(a.length===b.length)add(a[i],q);
        else{
          const t=-part.angle*Math.PI/180,x=q.x-part.x,y=q.y-part.y;
          add(model.world(old,{x:(x*Math.cos(t)-y*Math.sin(t))/part.width,y:(x*Math.sin(t)+y*Math.cos(t))/part.height}),q);
        }
      }
    }
    return {moved,fixed,changes,regions};
  }

  // Interpolate inverse displacements on a bounded grid, then sample the source with bilinear filtering.
  function warp(data,w,h,{moved,fixed}){
    if(!moved.length||w<2||h<2)return data;
    const points=moved.concat(fixed),pn=points.length;
    const px=new Float64Array(pn),py=new Float64Array(pn),pdx=new Float64Array(pn),pdy=new Float64Array(pn);
    for(let k=0;k<pn;k++){const p=points[k];px[k]=p.x;py[k]=p.y;pdx[k]=p.dx;pdy[k]=p.dy;}
    const step=Math.max(3,Math.ceil(Math.max(w,h)/150)),cols=Math.ceil(w/step)+1,rows=Math.ceil(h/step)+1;
    const mx=new Float32Array(cols*rows),my=new Float32Array(cols*rows);
    const reach=Math.max(step*4,Math.min(w,h)*.16),baseW=1/(reach*reach*reach*reach);
    for(let j=0;j<rows;j++){
      const gy=j*step,rowOff=j*cols;
      for(let i=0;i<cols;i++){
        const gx=i*step;
        let dx=0,dy=0,sum=baseW;
        for(let k=0;k<pn;k++){
          const ux=px[k]-gx,uy=py[k]-gy,d2=ux*ux+uy*uy+1,weight=1/(d2*d2);
          dx+=pdx[k]*weight;dy+=pdy[k]*weight;sum+=weight;
        }
        mx[rowOff+i]=dx/sum;my[rowOff+i]=dy/sum;
      }
    }
    const out=new Uint8ClampedArray(data.length);
    const invStep=1/step,w1=w-1,h1=h-1,w2=w-2,h2=h-2,stride=w<<2;
    const gxIdx=new Int32Array(w),sxFrac=new Float32Array(w);
    for(let x=0;x<w;x++){const gi=(x*invStep)|0;gxIdx[x]=gi;sxFrac[x]=(x-gi*step)*invStep;}
    for(let y=0;y<h;y++){
      const gj=(y*invStep)|0,t=(y-gj*step)*invStep,omt=1-t;
      const gRow0=gj*cols,gRow1=gRow0+cols,outRow=y*stride;
      for(let x=0;x<w;x++){
        const gi=gxIdx[x],s=sxFrac[x],oms=1-s;
        const idx0=gRow0+gi,idx1=gRow1+gi;
        const mDx=(oms*mx[idx0]+s*mx[idx0+1])*omt+(oms*mx[idx1]+s*mx[idx1+1])*t;
        const mDy=(oms*my[idx0]+s*my[idx0+1])*omt+(oms*my[idx1]+s*my[idx1+1])*t;
        let u=x+mDx;if(u<0)u=0;else if(u>w1)u=w1;
        let v=y+mDy;if(v<0)v=0;else if(v>h1)v=h1;
        const l=u<w2?(u|0):w2,r=v<h2?(v|0):h2;
        const fu=u-l,omfu=1-fu,fv=v-r,omfv=1-fv;
        const w00=omfu*omfv,w10=fu*omfv,w01=omfu*fv,w11=fu*fv;
        const p00=r*stride+(l<<2),p10=p00+4,p01=p00+stride,p11=p01+4;
        const o=outRow+(x<<2);
        out[o  ]=data[p00  ]*w00+data[p10  ]*w10+data[p01  ]*w01+data[p11  ]*w11;
        out[o+1]=data[p00+1]*w00+data[p10+1]*w10+data[p01+1]*w01+data[p11+1]*w11;
        out[o+2]=data[p00+2]*w00+data[p10+2]*w10+data[p01+2]*w01+data[p11+2]*w11;
        out[o+3]=data[p00+3]*w00+data[p10+3]*w10+data[p01+3]*w01+data[p11+3]*w11;
      }
    }
    return out;
  }
  function isInk(data){
    let dark=0,paper=0;
    const total=data.length/4;
    for(let i=0;i<data.length;i+=4){
      const lo=Math.min(data[i],data[i+1],data[i+2]),hi=Math.max(data[i],data[i+1],data[i+2]);
      if(lo>242||data[i+3]<12)paper++;
      else if(hi<120&&hi-lo<30)dark++;
    }
    return paper>.78*total&&dark>0&&dark>.68*(total-paper);
  }
  function estimateBackground(data,w,h){
    if(isInk(data))return '#ffffff';
    const samples=[[],[],[]];
    const stepX=Math.max(1,Math.floor(w/32)),stepY=Math.max(1,Math.floor(h/32));
    const push=(x,y)=>{
      const i=(y*w+x)*4;
      if(data[i+3]<12)return;
      samples[0].push(data[i]);samples[1].push(data[i+1]);samples[2].push(data[i+2]);
    };
    for(let x=0;x<w;x+=stepX){push(x,0);push(x,h-1)}
    for(let y=0;y<h;y+=stepY){push(0,y);push(w-1,y)}
    if(!samples[0].length)return '#f4f4f6';
    const med=a=>{a.sort((x,y)=>x-y);return a[a.length>>1]};
    return '#'+samples.map(a=>med(a).toString(16).padStart(2,'0')).join('');
  }
  function clipParts(ctx,model,parts){
    for(const p of parts){
      ctx.beginPath();
      model.polygon(p).forEach((q,i)=>i?ctx.lineTo(q.x,q.y):ctx.moveTo(q.x,q.y));
      ctx.closePath();ctx.fill();ctx.stroke();
    }
  }
  // The shell extends behind an inset in 3D. Its lock protects the visible
  // shell, not the inset face (including multi-level nested insets). Keep unrelated overlapping locks intact.
  function clipLocks(ctx,model,locks,targets,allParts){
    const byId=new Map();
    for(const p of (allParts||[]))if(p?.id)byId.set(p.id,p);
    for(const p of locks)if(p?.id&&!byId.has(p.id))byId.set(p.id,p);
    for(const p of targets)if(p?.id&&!byId.has(p.id))byId.set(p.id,p);
    const isNestedIn=(part,lockId)=>{
      if(!part||!lockId)return false;
      if(!(part.depthLayer>0||part.parentId))return false;
      let cur=part,guard=0;
      while(cur&&guard<8){
        if(cur.parentId===lockId)return true;
        cur=cur.parentId?byId.get(cur.parentId):null;
        guard++;
      }
      return false;
    };
    for(const lock of locks){
      const insets=targets.filter(p=>isNestedIn(p,lock.id));
      if(insets.length){
        ctx.save();
        for(const child of insets){
          ctx.beginPath();
          ctx.rect(0,0,ctx.canvas.width,ctx.canvas.height);
          model.polygon(child).forEach((q,i)=>i?ctx.lineTo(q.x,q.y):ctx.moveTo(q.x,q.y));
          ctx.closePath();
          ctx.clip('evenodd');
        }
      }
      clipParts(ctx,model,[lock]);
      if(insets.length)ctx.restore();
    }
  }
  function applyEdits(canvas,model,edits,locked,allParts=[]){
    const {width:w,height:h}=canvas,ctx=canvas.getContext('2d');
    const original=ctx.getImageData(0,0,w,h);
    const editedIds=new Set(edits.regions.map(r=>r.part.id));
    const lockedIds=new Set(locked.map(p=>p.id));
    const unchanged=allParts.filter(p=>!editedIds.has(p.id));
    // Locking an edited part freezes its current shape. Only unchanged locks
    // can be restored from the original artwork without undoing an edit.
    const protectedParts=locked.filter(p=>!editedIds.has(p.id))
      .map(p=>p.photoBox?{...p,...p.photoBox,angle:0}:p);
    const unchangedShapes=unchanged.map(p=>p.photoBox?{...p,...p.photoBox,angle:0}:p);
    const isChildInset=p=>edits.regions.some(({old})=>{
      if(p.width*p.height>=old.width*old.height*.25)return false;
      if(p.parentId===old.id)return true;
      const ix=Math.max(0,Math.min(p.x+p.width/2,old.x+old.width/2)-Math.max(p.x-p.width/2,old.x-old.width/2));
      const iy=Math.max(0,Math.min(p.y+p.height/2,old.y+old.height/2)-Math.max(p.y-p.height/2,old.y-old.height/2));
      return (ix*iy)/Math.max(1,p.width*p.height)>=.72;
    });
    // Unlocked child insets (pivot pins, side buttons, badges) travel with their edited host
    // so shrinking the host never detaches the inset into mid-air (which causes diffusion models
    // to re-expand the shell back over the floating pin). Locked insets remain strictly stationary.
    const carriedInsetIds=new Set(unchangedShapes.filter(p=>!lockedIds.has(p.id)&&isChildInset(p)).map(p=>p.id));
    const siblingUnchanged=unchangedShapes.filter(p=>!carriedInsetIds.has(p.id));
    const stationary=unchangedShapes.filter(p=>lockedIds.has(p.id)&&isChildInset(p));
    const bg=estimateBackground(original.data,w,h);
    const layer=document.createElement('canvas');layer.width=w;layer.height=h;
    const paint=layer.getContext('2d');
    const sourceSnap=document.createElement('canvas');sourceSnap.width=w;sourceSnap.height=h;
    sourceSnap.getContext('2d').drawImage(canvas,0,0);
    // On clean line art, resample each edited cutout in its own local frame (including rotated/thin parts).
    // Neighbouring strokes and unchanged/locked parts stay crisp and straight.
    if(isInk(original.data)&&edits.regions.every(r=>!r.nodes&&!r.old.photoBox)){
      paint.drawImage(sourceSnap,0,0);
      paint.fillStyle='#ffffff';paint.strokeStyle='#ffffff';paint.lineWidth=3;
      const cutouts=edits.regions.map(({old,part})=>{
        const pts=model.polygon(old);
        const area=Math.abs(pts.reduce((a,p,i)=>{
          const q=pts[(i+1)%pts.length];return a+p.x*q.y-p.y*q.x;
        },0))/2;
        const axisAligned=!old.angle&&!part.angle;
        const rectangular=axisAligned&&area>old.width*old.height*.88;
        const pad=2;
        const box={x:Math.floor(old.x-old.width/2)-pad,y:Math.floor(old.y-old.height/2)-pad,
          width:Math.ceil(old.width)+2*pad+1,height:Math.ceil(old.height)+2*pad+1};
        if(rectangular&&old.width>old.height*2&&old.y===part.y&&old.height===part.height){
          // A neighbouring support can enter the traced panel by a few pixels.
          // Limit a horizontal resize to the two continuous ink runs along the panel.
          const rows=[];
          for(let y=Math.max(0,box.y);y<Math.min(h,box.y+box.height);y++){
            let ink=0;
            for(let x=Math.max(0,box.x);x<Math.min(w,box.x+box.width);x++)
              if(original.data[(y*w+x)*4]<155)ink++;
            if(ink>box.width*.55)rows.push(y);
          }
          if(rows.length&&rows.at(-1)-rows[0]>old.height*.72){
            box.y=rows[0]-1;box.height=rows.at(-1)-rows[0]+3;
          }
        }
        if(rectangular)paint.fillRect(box.x,box.y,box.width,box.height);
        else clipParts(paint,model,[old]);
        return {old,part,box:rectangular?box:null};
      });
      // Restore unchanged sibling parts that may overlap an erased bounding box (prevents nicked legs/rails),
      // excluding unlocked child insets that travel inside their edited host.
      if(siblingUnchanged.length){
        paint.save();
        paint.beginPath();
        for(const u of siblingUnchanged){
          model.polygon(u).forEach((q,i)=>i?paint.lineTo(q.x,q.y):paint.moveTo(q.x,q.y));
          paint.closePath();
        }
        paint.clip();paint.drawImage(sourceSnap,0,0);paint.restore();
      }
      // Locked insets (button, screw, lens) must not travel with their housing.
      // Remove their ink from the copy that will be transformed, then protect the
      // original placement when compositing the edited layer.
      if(stationary.length){
        const source=sourceSnap.getContext('2d');
        source.fillStyle=source.strokeStyle='#fff';source.lineWidth=10;
        clipParts(source,model,stationary);
      }
      for(const {old,part,box} of cutouts){
        paint.save();
        paint.translate(part.x,part.y);
        if(part.angle)paint.rotate(part.angle*Math.PI/180);
        paint.scale(part.width/old.width,part.height/old.height);
        if(old.angle)paint.rotate(-old.angle*Math.PI/180);
        paint.translate(-old.x,-old.y);
        paint.beginPath();
        if(box)paint.rect(box.x,box.y,box.width,box.height);
        else model.polygon(old).forEach((q,i)=>i?paint.lineTo(q.x,q.y):paint.moveTo(q.x,q.y));
        paint.closePath();paint.clip();paint.drawImage(sourceSnap,0,0);paint.restore();
      }
      paint.globalCompositeOperation='destination-out';
      paint.lineWidth=5;
      clipLocks(paint,model,protectedParts,edits.regions.map(r=>r.part),allParts);
      if(stationary.length)clipParts(paint,model,stationary);
      ctx.drawImage(layer,0,0);
    }else{
      // Non-ink / oblique photo / vertex-edited path:
      // 1) Cleanly erase vacated region (old \ part \ unchanged) to background to prevent ghosting (残影).
      const clearLayer=document.createElement('canvas');clearLayer.width=w;clearLayer.height=h;
      const cl=clearLayer.getContext('2d');
      cl.fillStyle=bg;cl.strokeStyle=bg;cl.lineJoin='round';cl.lineCap='round';cl.lineWidth=8;
      clipParts(cl,model,edits.regions.map(r=>r.old));
      cl.globalCompositeOperation='destination-out';
      cl.lineWidth=2;
      clipParts(cl,model,[...edits.regions.map(r=>r.part),...siblingUnchanged,...protectedParts]);
      ctx.drawImage(clearLayer,0,0);
      // 2) Warp source and clip strictly to the NEW target part polygons (not old), avoiding smear & bleed.
      paint.putImageData(new ImageData(warp(original.data,w,h,edits),w,h),0,0);
      const mask=document.createElement('canvas');mask.width=w;mask.height=h;
      const m=mask.getContext('2d');m.lineWidth=2;
      clipParts(m,model,edits.regions.map(r=>r.part));
      paint.globalCompositeOperation='destination-in';paint.drawImage(mask,0,0);
      paint.globalCompositeOperation='destination-out';
      clipLocks(paint,model,protectedParts,edits.regions.map(r=>r.part),allParts);
      ctx.drawImage(layer,0,0);
    }
  }
  // Project only the edited 2D elevation. No mesh, rendered surface or depth pass is read.
  function plane(camera,w,h){
    const yaw=((camera.azimuth%360+540)%360)-180,pitch=camera.elevation;
    if(!Number.isFinite(yaw+pitch)||Math.abs(yaw)>65||Math.abs(pitch)>60||Math.abs(yaw)<8)return null;
    const az=yaw*Math.PI/180,el=pitch*Math.PI/180;
    const a=Math.cos(az),b=Math.sin(az)*Math.sin(el),d=Math.cos(el);
    const fit=Math.min(1,h/(Math.abs(b)*w+d*h));
    return {a:a*fit,b:b*fit,d:d*fit};
  }
  function guideElevation(canvas,camera,parts){
    const {width:w,height:h}=canvas;
    if(!camera||!parts.length)return canvas;
    const rgba=canvas.getContext('2d').getImageData(0,0,w,h).data;
    const inkCanvas=isInk(rgba);
    if(!inkCanvas||parts.some(p=>p.photoBox))return canvas;
    const t=plane(camera,w,h);
    if(!t)return canvas;
    // Reject perspective sketches: require a clean orthographic horizontal or vertical ink run.
    const ink=i=>rgba[i+3]>128&&rgba[i]<130;
    let level=false;
    for(let y=0;y<h&&!level;y++){
      let run=0;
      for(let x=0;x<w;x++){
        run=ink((y*w+x)*4)?run+1:0;
        if(run>w*.18){level=true;break}
      }
    }
    if(!level){
      for(let x=0;x<w&&!level;x++){
        let run=0;
        for(let y=0;y<h;y++){
          run=ink((y*w+x)*4)?run+1:0;
          if(run>h*.18){level=true;break}
        }
      }
    }
    if(!level)return canvas;
    const result=document.createElement('canvas');result.width=w;result.height=h;
    const ctx=result.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,w,h);
    ctx.imageSmoothingQuality='high';
    ctx.translate(w/2,h/2);ctx.transform(t.a,t.b,0,t.d,0,0);
    ctx.drawImage(canvas,-w/2,-h/2);
    // Anchor the depth axis on exposed boxy/extruded parts so both azimuth and elevation are uniquely locked
    // (works for both symmetric slabs and asymmetric multi-part products).
    const az=camera.azimuth*Math.PI/180,elRad=camera.elevation*Math.PI/180;
    const scale=t.d/Math.max(.2,Math.cos(elRad));
    const point=(x,v)=>[w/2+t.a*(x-w/2),h/2+t.b*(x-w/2)+t.d*(v-h/2)];
    const candidates=parts.filter(p=>!p.angle&&!p.parentId&&Number.isFinite(p.depth)&&p.depth>=12&&
      p.width>=w*.12&&p.height>=10&&p.shape!=='ellipse'&&(!p.surface||p.surface==='case'||p.surface==='block'))
      .sort((a,b)=>b.width*b.height-a.width*a.height).slice(0,3);
    ctx.resetTransform();
    for(const panel of candidates){
      const l=panel.x-panel.width/2,r=panel.x+panel.width/2;
      const topY=panel.y-panel.height/2,botY=panel.y+panel.height/2;
      const dx=scale*Math.sin(az)*panel.depth,dy=-scale*Math.cos(az)*Math.sin(elRad)*panel.depth;
      const back=([x,y])=>[x+dx,y+dy];
      const majorOther=p=>p!==panel&&p.parentId!==panel.id&&p.width*p.height>=panel.width*panel.height*.12;
      const showTop=camera.elevation>4&&!parts.some(p=>majorOther(p)&&p.x+p.width/2>l+4&&p.x-p.width/2<r-4&&p.y+p.height/2<=topY+6&&p.y-p.height/2<topY);
      const showBot=camera.elevation<-4&&!parts.some(p=>majorOther(p)&&p.x+p.width/2>l+4&&p.x-p.width/2<r-4&&p.y-p.height/2>=botY-6&&p.y+p.height/2>botY);

      const showSide=Math.abs(dx)>=3&&!parts.some(p=>majorOther(p)&&p.y+p.height/2>topY+4&&p.y-p.height/2<botY-4&&(dx>0?(p.x-p.width/2>=r-6&&p.x>panel.x):(p.x+p.width/2<=l+6&&p.x<panel.x)));
      if(!showTop&&!showBot&&!showSide)continue;
      // Follow a traced silhouette instead of adding the corners of its bounding box.
      // Keep only the exposed outer arc, with no new inner edges over the sketch.
      if(panel.shape==='polygon'&&root.WuyingShapeModel?.polygon){
        const path=root.WuyingShapeModel.polygon(panel).map(p=>point(p.x,p.y));
        const cross=([x,y])=>x*dy-y*dx;
        const start=path.reduce((a,p,i)=>cross(p)<cross(path[a])?i:a,0);
        const end=path.reduce((a,p,i)=>cross(p)>cross(path[a])?i:a,0);
        if(start===end)continue;
        const arc=step=>{
          const pts=[];
          for(let i=start;i!==end;i=(i+step+path.length)%path.length)pts.push(path[i]);
          return [...pts,path[end]];
        };
        const facing=a=>a.reduce((sum,[x,y])=>sum+x*dx+y*dy,0)/a.length;
        const a=arc(1),b=arc(-1),front=facing(a)>facing(b)?a:b;
        const projected=front.map(back);
        if(projected.some(([x,y])=>x<5||y<5||x>w-5||y>h-5))continue;
        ctx.beginPath();
        // Draw only the sections that can be seen. A shelf under a cover should
        // not acquire an outline through the parts immediately above it.
        let drawing=false;
        for(let i=1;i<front.length;i++){
          const [x,y]=front[i-1],[u,v]=front[i];
          const side=Math.abs(u-x)<Math.abs(v-y);
          if(!(side?showSide:dy<0?showTop:showBot)){
            if(drawing)ctx.lineTo(x,y);
            drawing=false;continue;
          }
          if(!drawing){ctx.moveTo(x,y);ctx.lineTo(...projected[i-1])}
          ctx.lineTo(...projected[i]);drawing=true;
        }
        if(drawing)ctx.lineTo(...front.at(-1));
        ctx.lineWidth=Math.max(1.5,scale*2.8);ctx.lineJoin='round';ctx.strokeStyle='#26262a';ctx.stroke();
        continue;
      }
      const tl=point(l,topY),tr=point(r,topY),bl=point(l,botY),br=point(r,botY);
      const sideTop=dx>0?tr:tl,sideBot=dx>0?br:bl;
      const corners=[];
      if(showTop)corners.push(tl,back(tl),back(tr),tr);
      if(showBot)corners.push(bl,back(bl),back(br),br);
      if(showSide)corners.push(sideTop,back(sideTop),back(sideBot),sideBot);
      if(corners.some(([x,y])=>x<5||x>w-5||y<5||y>h-5))continue;
      ctx.beginPath();
      if(showTop){
        ctx.moveTo(...tl);ctx.lineTo(...back(tl));ctx.lineTo(...back(tr));ctx.lineTo(...tr);
      }
      if(showBot){
        ctx.moveTo(...bl);ctx.lineTo(...back(bl));ctx.lineTo(...back(br));ctx.lineTo(...br);
      }
      if(showSide){
        ctx.moveTo(...sideTop);ctx.lineTo(...back(sideTop));ctx.lineTo(...back(sideBot));ctx.lineTo(...sideBot);
      }
      ctx.lineWidth=Math.max(1.5,Math.min(3,scale*1.8));
      ctx.strokeStyle='#26262a';ctx.lineJoin='round';ctx.stroke();
    }
    return result;
  }
  // Build strict camera & asymmetric landmark orientation directive for all viewing angles.
  function visualName(p){
    if(p.manualName)return p.name;
    const name=String(p.name||'').replace(/\s+\d+$/,'');
    if(name!=='部件')return name;
    const ratio=p.width/p.height;
    return ratio>.85&&ratio<1.15?'round detail':ratio>4?'thin horizontal rail':'side support';
  }
  function isFrontCamera(camera){
    if(!camera||!Number.isFinite(camera.azimuth)||!Number.isFinite(camera.elevation))return false;
    const yaw=((camera.azimuth%360+540)%360)-180;
    return Math.abs(yaw)<1&&Math.abs(camera.elevation)<1;
  }
  function parseHexRgb(hex){
    if(!/^#[0-9a-f]{6}$/i.test(String(hex||'')))return null;
    return [parseInt(hex.slice(1,3),16),parseInt(hex.slice(3,5),16),parseInt(hex.slice(5,7),16)];
  }
  // 保留原图立体明暗与高光梯度的单部件着色引导，严格扣除其他锁定部件与透明背景防止串色，且高光段按等色相向白点过渡避免通道截断偏色。
  function applyPartTint(canvas,model,tintedParts,lockedParts,allParts){
    if(!tintedParts.length)return;
    const {width:w,height:h}=canvas,ctx=canvas.getContext('2d');
    const img=ctx.getImageData(0,0,w,h),data=img.data;
    const lockCanvas=document.createElement('canvas');lockCanvas.width=w;lockCanvas.height=h;
    const lctx=lockCanvas.getContext('2d');
    for(const {part,rgb} of tintedParts){
      const otherLocked=lockedParts.filter(l=>l.id!==part.id);
      let lockAlpha=null;
      if(otherLocked.length){
        lctx.clearRect(0,0,w,h);
        lctx.fillStyle='#fff';lctx.strokeStyle='#fff';lctx.lineWidth=1;
        clipLocks(lctx,model,otherLocked,[part],allParts);
        lockAlpha=lctx.getImageData(0,0,w,h).data;
      }
      const pCanvas=document.createElement('canvas');pCanvas.width=w;pCanvas.height=h;
      const pctx=pCanvas.getContext('2d');
      pctx.fillStyle='#fff';pctx.strokeStyle='#fff';pctx.lineWidth=4;
      clipParts(pctx,model,[part]);
      const pAlpha=pctx.getImageData(0,0,w,h).data;
      let lumSum=0,lumCnt=0;
      for(let i=0;i<w*h;i++){
        const o=i*4;
        if(data[o+3]>=12&&pAlpha[o+3]>128&&(!lockAlpha||lockAlpha[o+3]<128)){
          lumSum+=0.299*data[o]+0.587*data[o+1]+0.114*data[o+2];
          lumCnt++;
        }
      }
      const meanLum=lumCnt?Math.max(18,lumSum/lumCnt):128;
      const maxC=Math.max(rgb[0],rgb[1],rgb[2],1);
      const maxScale=255/maxC;
      for(let i=0;i<w*h;i++){
        const o=i*4;
        if(data[o+3]<12||pAlpha[o+3]<=64||(lockAlpha&&lockAlpha[o+3]>128))continue;
        const srcLum=0.299*data[o]+0.587*data[o+1]+0.114*data[o+2];
        const rel=Math.max(0.45,Math.min(1.65,srcLum/meanLum));
        let nr,ng,nb;
        if(rel<=maxScale){
          nr=Math.round(rgb[0]*rel);
          ng=Math.round(rgb[1]*rel);
          nb=Math.round(rgb[2]*rel);
        }else{
          const lift=Math.min(0.65,(rel-maxScale)/1.5);
          const br=rgb[0]*maxScale,bgc=rgb[1]*maxScale,bb=rgb[2]*maxScale;
          nr=Math.round(br+(255-br)*lift);
          ng=Math.round(bgc+(255-bgc)*lift);
          nb=Math.round(bb+(255-bb)*lift);
        }
        const blend=Math.min(1,pAlpha[i*4+3]/255)*0.92;
        data[o]=Math.round(data[o]*(1-blend)+nr*blend);
        data[o+1]=Math.round(data[o+1]*(1-blend)+ng*blend);
        data[o+2]=Math.round(data[o+2]*(1-blend)+nb*blend);
      }
    }
    ctx.putImageData(img,0,0);
  }
  function buildLocalEditMask(w,h,model,editedRegions,tintedParts,lockedParts,unlockedParts,materialParts=[]){
    const allParts=[...lockedParts,...unlockedParts];
    const targets=editedRegions.flatMap(r=>[r.old,r.part])
      .concat(tintedParts.map(t=>t.part))
      .concat(materialParts.map(m=>m.part));
    if(!targets.length)targets.push(...unlockedParts);
    const mask=document.createElement('canvas');mask.width=w;mask.height=h;
    const ctx=mask.getContext('2d');
    ctx.fillStyle='#000';ctx.fillRect(0,0,w,h);
    const active=document.createElement('canvas');active.width=w;active.height=h;
    const actx=active.getContext('2d');
    actx.fillStyle='#fff';actx.strokeStyle='#fff';actx.lineJoin='round';actx.lineCap='round';
    if(editedRegions.length){
      actx.lineWidth=16;
      clipParts(actx,model,editedRegions.flatMap(r=>[r.old,r.part]));
    }
    if(tintedParts.length){
      actx.lineWidth=8;
      clipParts(actx,model,tintedParts.map(t=>t.part));
    }
    if(materialParts.length){
      actx.lineWidth=8;
      clipParts(actx,model,materialParts.map(m=>m.part));
    }
    if(!editedRegions.length&&!tintedParts.length&&!materialParts.length&&unlockedParts.length){
      actx.lineWidth=10;
      clipParts(actx,model,unlockedParts);
    }
    if(lockedParts.length){
      actx.globalCompositeOperation='destination-out';
      actx.lineWidth=2;
      clipLocks(actx,model,lockedParts,targets,allParts);
      actx.globalCompositeOperation='source-over';
    }
    ctx.save();
    ctx.filter='blur(4px)';
    ctx.drawImage(active,0,0);
    ctx.restore();
    if(lockedParts.length){
      ctx.fillStyle='#000';ctx.strokeStyle='#000';ctx.lineWidth=1;
      clipLocks(ctx,model,lockedParts,targets,allParts);
    }
    return new Promise((ok,fail)=>mask.toBlob(b=>b?ok(b):fail(Error('局部编辑蒙版导出失败。')),'image/png'));
  }
  function usesProductGeometry(asset){
    const mold=asset?.render?.mold;
    return !!asset?.draft?.parts?.length&&!!mold?.projected&&
      ['sculta','hunyuan3d'].includes(mold.clay?.engine);
  }
  function cameraDirective(asset,camera){
    if(!camera||!Number.isFinite(camera.azimuth)||!Number.isFinite(camera.elevation))return '';
    const yaw=((camera.azimuth%360+540)%360)-180;
    const el=camera.elevation;
    const ay=Math.abs(yaw),ae=Math.abs(el);
    if(asset?.render?.mold?.clay?.assembly==='grip'){
      const features=ay<45&&ae<30?'the curved shoulder, the open finger ring':'all occlusions, the solid side walls';
      return 'The supplied product is already in the target view. Keep its outline, '+features+' and the exact number and location of visible buttons. Only refine the surface finishes and studio lighting.';
    }
    if(usesProductGeometry(asset))return 'The supplied product is already photographed from the selected camera. Preserve its exact silhouette, visible openings, overlaps, component count and relative positions. Refine the surface finishes and studio lighting only.';
    const clauses=[];
    if(ae>=65){
      const face=el>0?'top':'bottom';
      return (ae>=80?'Move the camera directly '+(el>0?'above':'below')+' the object. The closest surface occludes the layers behind it. Hide vertical walls and side details. ':'')+(el>0?'Steep high-angle top-down':'Steep low-angle bottom-up')+' view (azimuth '+Math.round(yaw)+' deg, elevation '+Math.round(el)+' deg). Show the '+face+' surface predominantly. Preserve the silhouette and part layout without mirroring. Only a narrow rim of the vertical faces is visible.';
    }
    if(ay>=65&&ay<=115){
      const side=yaw>0?'RIGHT':'LEFT';
      if(Math.abs(ay-90)<=3&&ae<=6)clauses.push('Rotate the object by a quarter turn relative to the supplied drawing. Look straight along its horizontal axis from the '+side+' edge of the drawing. Show only the end face, with the long horizontal dimension receding into the image. Hide the broad face visible in the reference.');
      clauses.push(`Strict ${side} side profile (azimuth ${Math.round(yaw)} deg, elevation ${Math.round(el)} deg). Show the ${side} profile strictly without turning back toward front 3/4 view.`);
    }else if(ay>115&&ay<165){
      const side=yaw>0?'RIGHT':'LEFT';
      clauses.push(`Rear-${side.toLowerCase()} oblique view (azimuth ${Math.round(yaw)} deg, elevation ${Math.round(el)} deg). Show the back face and the ${side} side face clearly.`);
    }else if(ay>=165){
      clauses.push(`Strict rear elevation view (azimuth 180 deg, elevation ${Math.round(el)} deg). Show the back face directly.`);
    }else if(ay>=8){
      const side=yaw>0?'RIGHT':'LEFT';
      const slope=ae<=4?'remain horizontal':(yaw*el>0?'descend from left to right':'rise from left to right');
      clauses.push(`Strict oblique view (azimuth ${Math.round(yaw)} deg, elevation ${Math.round(el)} deg). Show the ${side} side face on the ${side.toLowerCase()} of the image. Front horizontal edges ${slope}. Vertical edges remain upright. The ${side.toLowerCase()} end of the wide face is nearest to the lens and the opposite end recedes.`);
    }else if(el>=48){
      clauses.push(`Steep high-angle top-down view (azimuth ${Math.round(yaw)} deg, elevation ${Math.round(el)} deg). Show the top surface predominantly.`);
    }
    // Anchor asymmetric landmarks from draft parts so left/right orientation cannot flip or become ambiguous.
    const parts=(asset?.draft?.parts||[]).filter(p=>Number.isFinite(p.x)&&Number.isFinite(p.width)&&p.name);
    if(parts.length>=2){
      const minX=Math.min(...parts.map(p=>p.x-p.width/2));
      const maxX=Math.max(...parts.map(p=>p.x+p.width/2));
      const span=maxX-minX,mid=(minX+maxX)/2;
      if(span>20){
        const baseName=s=>String(s||'').replace(/^[左右前后上下]|[\s\d_-]+$/g,'');
        const asym=parts.filter(p=>{
          const offset=p.x-mid;
          if(Math.abs(offset)<span*.16)return false;
          const mirrorX=mid-offset,bn=baseName(p.name);
          return !parts.some(q=>q!==p&&Math.abs(q.x-mirrorX)<span*.12&&
            Math.abs(q.width-p.width)<Math.max(p.width,q.width)*.28&&
            Math.abs((q.height||0)-(p.height||0))<Math.max(p.height||1,q.height||1)*.22&&
            Math.abs((q.y||0)-(p.y||0))<Math.max(p.height||1,q.height||1)*.25&&
            (!bn||baseName(q.name)===bn));
        }).sort((a,b)=>Math.abs(b.x-mid)-Math.abs(a.x-mid)).slice(0,2);
        if(asym.length){
          const flipRear=ay>115;
          const notes=asym.map(p=>{
            const leftSide=(p.x<mid)!==flipRear;
            if(ay>=65&&ay<=115){
              const nearCamera=(yaw>0)?(p.x>mid):(p.x<mid);
              return `${visualName(p)} on the ${nearCamera?'near/foreground':'far/background'} side`;
            }
            if(ay>=8&&ay<65){
              const near=(yaw>0)===(p.x>mid);
              return visualName(p)+' on the '+(leftSide?'LEFT':'RIGHT')+' side, '+(near?'closest to the viewer':'at the far end');
            }
            return `${visualName(p)} on the ${leftSide?'LEFT':'RIGHT'} side`;
          });
          clauses.push(`Preserve asymmetric orientation (never mirror left/right): keep ${notes.join(' and ')}.`);
        }
      }
    }
    if(ay>=8&&ay<65&&el>4){
      const near=yaw>0?'right':'left',far=yaw>0?'left':'right';
      clauses.unshift('Match the reference drawing exactly. View from the '+near+' end. The '+near+' end is down in the foreground, the '+far+' end is farther away and higher. Preserve the exact slope of the base and its visible end face.');
    }
    return clauses.join(' ');
  }
  async function prepare(asset,store,camera,meta={}){
    const model=root.WuyingShapeModel,composite=root.WuyingWorkspaceComposite;
    const draft=asset.draft,ref=draft?.reference,parts=draft?.parts||[];
    if(asset.render?.mold?.clay?.assembly==='grip'&&meta.size){
      const list=model.normalizeParts(parts);
      const pieces=root.WuyingAssembly.grip(list);
      if(!pieces?.length)throw Error('指环轮廓已变化，请重新检查机位。');
      const {prepareGrip}=await import('./grip-product.js');
      meta.grip=true;
      meta.anchorSketch=true;
      return prepareGrip(pieces,list,meta.finishes||[],camera,meta.size);
    }
    const visible=(asset.layers||[]).filter(l=>l.visible!==false&&(l.opacity??1)>0&&!l.lineart&&!l.underlay&&(l.blobId||l.strokes?.length));
    const product=visible.map(l=>({...l,opacity:l.beforeLineartOpacity??(ref?.fromLineart&&l.opacity===.35?1:l.opacity)}));
    const canvas=document.createElement('canvas');
    if(product.length&&!ref?.fromLive){
      await composite.draw({...asset,draft:undefined,layers:product},store,canvas,{includeDraft:false});
    }else if(ref?.blobId){
      await composite.draw({...asset,draft:undefined,layers:[{kind:'image',blobId:ref.blobId}]},store,canvas,{includeDraft:false});
    }else if(parts.length){
      await composite.draw({...asset,layers:[]},store,canvas,{includeDraft:true});
    }else throw Error('没有可用的产品原图或造型，请先导入产品图或画出轮廓。');
    const {width:w,height:h}=canvas;
    const edits=correspondences(asset,model);
    const locks=root.WuyingDesignModel?.locksOf(asset)||{};
    const lockedParts=parts.filter(p=>p.locked||locks[p.id]);
    const unlockedParts=parts.filter(p=>!(p.locked||locks[p.id]));
    const artwork=(product.length||ref?.blobId)&&!isInk(canvas.getContext('2d').getImageData(0,0,w,h).data);
    const paletteMap=new Map((meta.finishes||[]).map(item=>[item.id,item]));
    const designParts=asset.design?.parts||{};
    const isLockedPart=p=>!!(p.locked||locks[p.id]);
    const tintedParts=parts.map(p=>{
      const binding=paletteMap.get(p.id);
      const isLocked=isLockedPart(p);
      const explicitColor=p.color||designParts[p.id]?.color;
      // 锁定已改色的部件时，保留其显式选定颜色（不退回原始采样色）；未显式改色的锁定件不接受新改色。
      const color=isLocked
        ? (explicitColor||(p.sampledColor&&binding?.color&&binding.color!==p.sampledColor?binding.color:null))
        : (binding?.color||explicitColor);
      if(!color||color===p.sampledColor)return null;
      const rgb=parseHexRgb(color);
      return rgb?{part:p,color,rgb,locked:isLocked}:null;
    }).filter(Boolean);
    const materialParts=parts.map(p=>{
      const binding=paletteMap.get(p.id);
      if(isLockedPart(p))return null;
      const savedMat=String(p.material||designParts[p.id]?.material||'').trim();
      const targetMat=String(binding?.material||'').trim();
      if(!targetMat||targetMat===savedMat)return null;
      return {part:p,material:targetMat};
    }).filter(Boolean);
    const lockedTinted=tintedParts.filter(t=>t.locked);
    const unlockedTinted=tintedParts.filter(t=>!t.locked);
    const lockedEditedRegions=edits.regions.filter(r=>isLockedPart(r.part));
    const unlockedEditedRegions=edits.regions.filter(r=>!isLockedPart(r.part));
    const frontLocal=isFrontCamera(camera)&&artwork&&parts.length>0&&(edits.moved.length>0||tintedParts.length>0||materialParts.length>0||lockedParts.length>0);
    let originalBlob=null;
    if(frontLocal){
      // 已改形或已改色并锁定的部件先落到合成底图（并清除其旧位置），再由保护蒙版锁住，改另一件时不重绘也不退回原状。
      if(lockedEditedRegions.length||lockedTinted.length){
        const baseCanvas=document.createElement('canvas');
        baseCanvas.width=w;baseCanvas.height=h;
        baseCanvas.getContext('2d').drawImage(canvas,0,0);
        if(lockedEditedRegions.length&&w>1&&h>1&&(product.length||ref?.blobId)){
          const lockedEdits=correspondences(asset,model,isLockedPart);
          if(lockedEdits.moved.length) applyEdits(baseCanvas,model,lockedEdits,lockedParts,parts);
        }
        if(lockedTinted.length) applyPartTint(baseCanvas,model,lockedTinted,lockedParts,parts);
        originalBlob=await new Promise((ok,fail)=>baseCanvas.toBlob(b=>b?ok(b):fail(Error('无法读取原始产品图。')),'image/png'));
      }else{
        originalBlob=await new Promise((ok,fail)=>canvas.toBlob(b=>b?ok(b):fail(Error('无法读取原始产品图。')),'image/png'));
      }
    }
    if(edits.moved.length&&w>1&&h>1&&(product.length||ref?.blobId)){
      applyEdits(canvas,model,edits,lockedParts,parts);
    }
    if(frontLocal){
      if(tintedParts.length) applyPartTint(canvas,model,tintedParts,lockedParts,parts);
      meta.frontLocalEdit=true;
      meta.originalImage=originalBlob;
      meta.editMask=await buildLocalEditMask(w,h,model,unlockedEditedRegions,unlockedTinted,lockedParts,unlockedParts,materialParts);
      meta.fittedView=false;
      meta.anchorSketch=false;
      return new Promise((ok,fail)=>canvas.toBlob(blob=>blob?ok(blob):fail(Error('同视角局部编辑引导图导出失败。')),'image/png'));
    }
    if(meta.size&&usesProductGeometry(asset)){
      const clay=asset.render.mold.clay;
      const list=model.normalizeParts(parts),boxes=list.map(p=>model.outlineBounds(p));
      const x=Math.min(...boxes.map(b=>b.x)),y=Math.min(...boxes.map(b=>b.y));
      const bounds={x,y,width:Math.max(...boxes.map(b=>b.x+b.width))-x,height:Math.max(...boxes.map(b=>b.y+b.height))-y};
      const palette=new Map((meta.finishes||[]).map(item=>[item.id,item]));
      const items=list.map(p=>{
        const binding=palette.get(p.id);
        const color=binding?.color||p.color||p.sampledColor;
        return {part:p.id,color,material:binding?.material||p.material,tinted:!!color&&color!==p.sampledColor};
      });
      const primary=list.reduce((best,p,i)=>p.width*p.height>list[best].width*list[best].height?i:best,0);
      // Linework defines profiles. Reprojecting the ink would double the outlines.
      const artwork=(product.length||ref?.blobId)&&!isInk(canvas.getContext('2d').getImageData(0,0,w,h).data);
      const image=artwork?await new Promise((ok,fail)=>canvas.toBlob(b=>b?ok(b):fail(Error('无法读取产品图。')),'image/png')):null;
      const data={image,items,primary,bounds};
      let result;
      if(clay.engine==='hunyuan3d'){
        const id=clay.meshBlobId||draft.mesh3d?.blobId;
        const blob=id&&await store.getBlob(id);
        if(!blob)throw Error('机位对应的模型不可用，请重新生成白模。');
        result=await root.WuyingClay.renderGlb(await blob.arrayBuffer(),id,meta.size.width,meta.size.height,camera.azimuth,camera.elevation,data);
      }else{
        const profiles=root.WuyingAssembly.previewParts(list,draft.productBase?.parts);
        result=await root.WuyingClay.product(profiles,meta.size,camera,clay.assembly,data);
      }
      meta.fittedView=true;
      meta.anchorSketch=true;
      return result.blob;
    }
    const guide=guideElevation(canvas,camera,parts);
    meta.anchorSketch=guide!==canvas;
    return new Promise((ok,fail)=>guide.toBlob(blob=>blob?ok(blob):fail(Error('产品输入导出失败。')),'image/png'));
  }
  function describe(asset,camera){
    const {changes}=correspondences(asset,root.WuyingShapeModel);
    const parts=asset.draft?.parts||[];
    const details=changes.map(c=>[visualName(parts.find(p=>p.name===c.name)||c),...c.fields,c.nodes?'edited contour':''].filter(Boolean).join(' '));
    const base=baseline(asset),old=new Set(base.map(p=>p.id)),ids=new Set(parts.map(p=>p.id));
    if(base.length){
      for(const p of parts)if(!old.has(p.id))details.push('add '+p.name+' at '+[p.x,p.y]+' size '+[p.width,p.height]);
      for(const p of base)if(!ids.has(p.id))details.push('remove '+p.name);
    }
    for(const part of parts){
      const prior=base.find(p=>p.id===part.id);
      if(!prior)continue;
      for(const field of ['width','height','depth'])if(prior[field]>0&&Number.isFinite(part[field])&&part[field]>0&&part[field]!==prior[field]){
        const peer=parts.filter(p=>p.id!==part.id&&base.some(b=>b.id===p.id&&b[field]===p[field])&&p[field]>0)
          .sort((a,b)=>b[field]-a[field])[0];
        if(peer)details.unshift(visualName(part)+' '+field+' is '+(part[field]/peer[field]).toFixed(3)+' times '+visualName(peer)+' '+field+' in the finished design');
      }
    }
    if(details.length&&camera&&Number.isFinite(camera.azimuth)){
      const locks=root.WuyingDesignModel?.locksOf(asset)||{};
      const lockedNames=parts.filter(p=>(p.locked||locks[p.id])&&p.name).map(p=>p.name);
      if(lockedNames.length)details.unshift('keep unchanged locked parts strictly rigid: '+lockedNames.join(', '));
    }
    return details.length?'Design changes already applied to the drawing, keep these proportions without applying twice (pixels, degrees): '+details.join('; ').slice(0,1300):'';
  }
  const api={usesProductGeometry,isFrontCamera,applyPartTint,buildLocalEditMask,prepare,describe,cameraDirective,warp,correspondences,isInk,plane,applyEdits,guideElevation,estimateBackground};
  if(typeof module==='object'&&module.exports)module.exports=api;else root.WuyingProductInput=api;
})(globalThis);
