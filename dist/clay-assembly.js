// Interpret an elevation only for the presentation mesh. The document and part IDs stay intact.
(function(root){
  const top=p=>p.y-p.height/2,bottom=p=>p.y+p.height/2;
  function frame(parts){
    if(!parts||parts.length<4||parts.length>16||parts.some(p=>p.locked||p.surface||p.parentId||p.angle||p.z))return null;
    const plate=parts.reduce((a,b)=>a.width>b.width?a:b);
    const W=plate.width,T=plate.height;
    if(W<6*T||parts.some(p=>top(p)<top(plate)-T*.1))return null;
    const feet=parts.filter(p=>p.height>T&&p.height>1.4*p.width&&p.width<W*.17&&bottom(p)>bottom(plate)+T*3)
      .sort((a,b)=>a.x-b.x);
    if(feet.length!==2)return null;
    const [left,right]=feet,span=right.x-left.x;
    if(span<W*.36||span>W*.94||Math.abs((left.x+right.x)/2-plate.x)>W*.06||
      Math.abs(bottom(left)-bottom(right))>T*.2||Math.abs(left.width-right.width)>left.width*.25)return null;
    const rail=parts.find(p=>p!==plate&&p.width>span*.66&&p.width>4*p.height&&
      Math.abs(p.x-plate.x)<W*.06&&top(p)>bottom(plate)+T&&bottom(p)<bottom(left)-T);
    if(!rail)return null;
    const split=feet.every(p=>Math.abs(top(p)-bottom(rail))<T*.24);
    const row=parts.filter(p=>Math.abs(p.y-rail.y)<rail.height*.25&&Math.abs(p.height-rail.height)<rail.height*.3);
    let shoulders;
    if(split){
      const upper=parts.filter(p=>Math.abs(top(p)-bottom(plate))<T*.24&&Math.abs(bottom(p)-top(rail))<T*.24);
      const gap=upper.find(p=>Math.abs(p.x-rail.x)<T*.25&&Math.abs(p.width-rail.width)<T*.4);
      shoulders=upper.find(p=>p.width>span&&p.width<span+left.width*1.6);
      if(!gap||!shoulders||!feet.every(f=>row.some(p=>Math.abs(f.x-p.x)<f.width*.3)))return null;
      // Unexplained, edited or named inserts must never be treated as air.
      for(const p of parts){
        if(p===plate||feet.includes(p)||p===rail)continue;
        if(p.manualName||p.material||p.color||p.confirmed===true)return null;
        if(row.includes(p)||p===gap||p===shoulders)continue;
        if(p.shape!=='rectangle'||Math.abs(p.x-gap.x)+p.width/2>gap.width*.51||
          top(p)<top(gap)||bottom(p)>bottom(rail))return null;
      }
    }else if(parts.length!==4||!feet.every(f=>Math.abs(top(f)-bottom(plate))<T*.25))return null;
    const pieces=[];
    function add(source,x,y,z,width,height,depth,angle=0,surface='case'){
      pieces.push({source:parts.indexOf(source),surface,x,y,z,width,height,depth,angle,shape:'rectangle'});
    }
    const D=plate.depth,leg=Math.min(left.width,right.width);
    if(D<leg*2.2)return null;
    add(plate,plate.x,plate.y,0,W,T,D);
    const shelfWidth=Math.max(...row.map(p=>p.x+p.width/2))-Math.min(...row.map(p=>p.x-p.width/2));
    const shelfDepth=D*.90;
    add(rail,rail.x,rail.y,0,shelfWidth,rail.height,shelfDepth);
    for(const foot of feet){
      const side=Math.sign(foot.x-plate.x),end=bottom(foot),start=bottom(plate);
      const rootX=split?shoulders.x+side*(shoulders.width/2-leg*.65):foot.x;
      const tipX=split?foot.x:foot.x+side*leg*.13;
      const slope=(tipX-rootX)/(end-start);
      const at=y=>rootX+slope*(y-start);
      const tilt=-Math.atan(slope)*180/Math.PI;
      for(const dir of [-1,1]){
        const z=dir*(shelfDepth/2-leg*.55);
        for(const [a,b] of [[start-T*.09,top(rail)+T*.09],[bottom(rail)-T*.09,end]]){
          const y=(a+b)/2;
          add(foot,at(y),y,z,leg*.9,(b-a)*Math.hypot(1,slope),leg*.9,tilt);
        }
        // Set the collars into both faces so that the rail cannot float between the posts.
        for(const y of [start,top(rail),bottom(rail)])
          add(foot,at(y),y,z,leg*.96,T*.092,leg*.96,tilt);
        add(foot,tipX,end,z,leg*.78,T*.10,leg*.78,tilt);
      }
    }
    return pieces;
  }
  // Fit only convex, near-canonical outlines. A notch, hole or locked edge stays on the mesh path.
  function surface(p){
    if(p.locked||p.surface||p.parentId&&p.shape==='rectangle')return;
    if(p.shape==='ellipse')return 'disc';
    if(p.shape==='rectangle')return 'case';
    if(p.shape!=='polygon'||p.points?.length<4||p.points.some(q=>q.in||q.out))return;
    let area=0,sign=0,error=0;
    const pts=p.points;
    for(let i=0;i<pts.length;i++){
      const a=pts[i],b=pts[(i+1)%pts.length],c=pts[(i+2)%pts.length];
      const cross=(b.x-a.x)*(c.y-b.y)-(b.y-a.y)*(c.x-b.x);
      if(Math.abs(cross)>.0001){
        if(sign&&sign!==Math.sign(cross))return;
        sign=Math.sign(cross);
      }
      area+=a.x*b.y-b.x*a.y;
      error=Math.max(error,Math.abs(Math.hypot(a.x,a.y)-.5));
    }
    const fill=Math.abs(area)*.5;
    if(fill>.965&&fill<=1.001)return 'case';
    // Small traced inserts often lose samples during contour simplification.
    if(p.parentId&&p.confirmed===false&&pts.length>=8&&pts.length<=10&&
      error<.021&&Math.abs(fill-Math.PI/4)<.05)return 'disc';
    if(pts.length>=10&&error<.018&&Math.abs(fill-Math.PI/4)<.055)return 'disc';
  }
  // Sample the outside edge opposite the trigger, from the bore centre up
  // to the lid. Normalise the span to remove the drawing's foreshortening.
  function rearCurve(body,cy,seam,sign){
    const pts=body.points||[];
    if(pts.length<4)return null;
    const samples=[];
    for(let i=0;i<=12;i++){
      const y=(cy+(seam-cy)*i/12-body.y)/body.height;
      let extent=-Infinity;
      for(let j=0;j<pts.length;j++){
        const a=pts[j],b=pts[(j+1)%pts.length];
        if((a.y>y)===(b.y>y))continue;
        extent=Math.max(extent,-sign*(a.x+(b.x-a.x)*(y-a.y)/(b.y-a.y)));
      }
      if(!Number.isFinite(extent))return null;
      samples.push(extent);
    }
    const span=samples.at(-1)-samples[0];
    if(span<.08)return null;
    return samples.map(v=>Math.max(0,Math.min(1,(v-samples[0])/span)));
  }
  // Oblique controller drawings show both the opening and its inner wall.
  // Approval and locks only affect editability. Geometry and source IDs are
  // derived from the same outlines before and after confirmation.
  function grip(parts){
    if(!parts||parts.length<10||parts.length>18||
      parts.some(p=>p.angle||p.surface||p.sampledColor))return null;
    const body=parts.reduce((a,b)=>a.width>b.width?a:b);
    const {width:w,height:h,x,y,depth:d}=body;
    if(w<h||w>h*1.6||!(d>0))return null;
    // Re-segmentation moves locked pieces to the front of the draft.
    // Keep mesh order stable while retaining the current source indices.
    const keys=parts.filter(p=>/^按键 /.test(p.suggestedName||p.name)&&p.y<top(body)+h*.08)
      .sort((a,b)=>a.y-b.y||a.x-b.x);
    const loop=parts.find(p=>p.depthLayer>0&&p.y>y&&p.y<y+.26*h&&
      p.width>w*.24&&p.width<w*.43&&p.height>h*.36&&p.height<h*.54&&Math.abs(p.x-x)<w*.22);
    const base=parts.find(p=>p.width>w*.26&&p.width<w*.43&&Math.abs(p.y-top(body))<h*.1);
    if(!loop||!base||keys.length!==4)return null;
    const stick=parts.find(p=>bottom(p)<base.y&&Math.abs(p.x-base.x)<base.width*.22&&
      p.width>base.width*.45&&p.width<base.width*.85);
    if(!stick)return null;
    const sign=Math.sign(base.x-x);
    const side=parts.filter(p=>(p.x-x)*sign>w*.33&&p.height>.15*h&&p.width<w*.24);
    const triggers=side.filter(p=>p.y>y),buttons=side.filter(p=>p.y<y);
    if(triggers.length!==2||buttons.length!==2)return null;
    const panels=parts.filter(p=>/^(面板框|滑键) /.test(p.suggestedName||p.name)&&
      p.width<w*.3&&p.y>top(body)&&p.y<y&&Math.abs(p.x-x)<w*.32);
    const edges=parts.filter(p=>![body,base,stick,loop,...keys,...side,...panels].includes(p)).sort((a,b)=>a.x-b.x);
    if(new Set(edges.map(p=>p.x>x)).size!==edges.length||
      edges.some(p=>p.width>w*.14||p.height>h*.14||Math.abs(p.y-top(body))>h*.1))return null;
    const pieces=[];
    function add(part,surface,x,y,z,width,height,depth,wall){
      pieces.push({source:parts.indexOf(part),shape:'rectangle',surface,x,y,z,width,height,depth,wall,angle:0});
    }
    // The sketched depth is already projected onto the page. Re-seat the
    // controls on the deck instead of extruding each visible face again.
    const cy=loop.y,diameter=Math.min(loop.width,loop.height),outer=2*(bottom(body)-cy);
    const deckTop=top(body)+h*.09,deckBottom=cy-outer*.39;
    if(outer<diameter*1.25||outer>diameter*2.25||deckBottom-deckTop<h*.14)return null;
    // Recess the bore behind the liner to avoid coincident inner walls.
    const wall=100*(1-diameter*1.07/outer);
    const boreDepth=Math.min(d,diameter*.94);
    const deckH=deckBottom-deckTop;
    const seam=deckTop+deckH*.40;
    add(body,'ring',x,cy,0,outer,outer,boreDepth,wall);
    const curve=rearCurve(body,cy,seam,sign);
    if(curve)pieces[0].gripProfile={curve,sign,rise:cy-seam,span:w*.445};
    add(loop,'ring',x,cy,0,diameter*1.13,diameter*1.13,boreDepth*1.035,100*(1-1/1.13));
    if(!curve)add(body,'shoulder',x,deckTop+deckH*.68,0,w*.90,deckH*.72,d*1.23);
    add(body,'deck',x,deckTop+deckH*.20,0,w*.91,deckH*.40,d*1.13);
    const sx=x+(base.x-x)*1.12,sz=d*.05;
    const foot=base.height*.48,cap=stick.height*.46,shaft=stick.height*.53;
    add(base,'vessel',sx,deckTop-foot*.45,sz,base.width*.94,foot,base.width*.94);
    add(stick,'vessel',sx,deckTop-foot*.86-shaft*.45,sz,stick.width*.4,shaft,stick.width*.4);
    add(stick,'vessel',sx,deckTop-foot*.86-shaft*.86-cap*.45,sz,stick.width,cap,stick.width);
    const row=keys.reduce((sum,p)=>sum+p.y,0)/keys.length;
    for(const key of keys){
      // The rear row often has only its top ellipse traced. Estimate the hidden
      // skirt from the complete keys instead of treating the ellipse as its height.
      const size=key.width,kh=Math.max(key.height*.58,size*.34,
        key.y<row&&key.height<size*.4?Math.max(...keys.map(p=>p.height))*.76:0);
      add(key,'vessel',key.x-sign*w*.055,deckTop-kh*.38,(row-key.y)*d/h*5.6,size,kh,size);
    }
    for(const pair of [buttons,triggers]){
      pair.sort((a,b)=>sign*(a.x-b.x));
      const upper=pair===buttons,py=upper?deckTop+deckH*.53:cy;
      const edge=upper?w*(curve?.44:.413):outer*.5;
      for(const [i,p] of pair.entries()){
        const thick=p.width*.21;
        add(p,'paddle',x+sign*(edge+thick*(i*.82-.22)),py,-d*.08,thick,p.height*(i?.74:.84),d*(i?.52:.58));
      }
    }
    for(const p of panels){
      const key=/^滑键 /.test(p.suggestedName||p.name);
      const thick=d*(key?.055:.073);
      const level=deckTop+deckH*.205;
      add(p,'case',x+(p.x-x)*.96,level,-d*(key?.637:.593),
        p.width,key?Math.min(p.height,deckH*.27):Math.min(p.height,deckH*.34),thick);
    }
    // The remaining short arcs lie on the top plate, not on the front wall.
    for(const p of edges){
      const underStick=sign*(p.x-x)>0;
      add(p,'deck',underStick?sx:x-sign*w*.15,deckTop,underStick?sz:0,
        underStick?base.width:w*.37,deckH*.046,d*.91);
    }
    return pieces;
  }
  // Confirmation changes editability. Unchanged recognized profiles retain
  // their original seating rules; an actual move or reshape takes priority.
  function previewParts(parts,base){
    if(!base?.length)return parts;
    const byId=new Map(base.map(p=>[p.id,p]));
    return parts.map(p=>{
      const initial=byId.get(p.id);
      if(!initial||initial.confirmed!==false||initial.locked||!p.suggestedName||
        ['x','y','z','width','height','depth','shape','angle','parentId','depthLayer','surface','wall'].some(k=>initial[k]!==p[k])||
        JSON.stringify(p.points)!==JSON.stringify(initial.points))return p;
      return {...p,locked:false,confirmed:false};
    });
  }
  function sketchSignature(asset){
    const draft=asset?.draft;
    if(draft?.reference?.sourceKind!=='ortho-sketch'||!draft.parts?.length)return '';
    // Confirmation and locking change revision but do not move geometry.
    const key=JSON.stringify(draft.parts.map(p=>[p.id,p.x,p.y,p.z,p.width,p.height,p.depth,p.angle,
      p.shape,p.points,p.surface,p.wall,p.parentId,p.depthLayer]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
    let a=2166136261,b=5381;
    for(let i=0;i<key.length;i++){
      a=Math.imul(a^key.charCodeAt(i),16777619);
      b=Math.imul(b,33)^key.charCodeAt(i);
    }
    return draft.reference.blobId+'|sketch3|'+(a>>>0).toString(36)+'-'+(b>>>0).toString(36);
  }
  const api={frame,surface,grip,previewParts,sketchSignature};
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.WuyingAssembly=api;
})(globalThis);
