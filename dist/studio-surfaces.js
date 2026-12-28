// Interpolate measured silhouette sections locally. Monotone Hermite slopes
// avoid overshooting a notch or averaging a shoulder across the entire part.
export function profileAt(samples,t){
  const last=samples.length-1,x=Math.max(0,Math.min(1,t))*last;
  const i=Math.min(last-1,Math.floor(x)),u=x-i;
  const slope=k=>{
    if(k<=0||k>=last)return 0;
    const a=samples[k]-samples[k-1],b=samples[k+1]-samples[k];
    return a*b>0?2*a*b/(a+b):0;
  };
  return samples[i]+(samples[i+1]-samples[i])*u*u*(3-2*u)+
    u*(1-u)*((1-u)*slope(i)-u*slope(i+1));
}

// Keep the bore circular, but sweep its exterior continuously into the lid.
// The top edge is buried just inside the lid. The lower half stays round.
function gripRim({curve,sign,rise,span},radius,count){
  const points=[];
  for(let j=0;j<count;j++){
    const t=j*2*Math.PI/count;
    if(j<=count/2){points.push([radius*Math.cos(t),radius*Math.sin(t)]);continue}
    const side=Math.cos(t)<0?-1:1;
    const s=1-Math.abs(j*4/count-3);
    // Round the turn onto the hidden top edge before offsetting the bevel.
    const turn=s-.75;
    const over=turn<-.10?0:turn>.10?turn:(turn+.10)**2/.40;
    const f=Math.min(1,(s-over)/.75);
    const rear=profileAt(curve,f);
    const width=radius+(span-radius)*(side===-sign?rear:f*f*(3-2*f));
    const cap=over*4;
    points.push([side*width*(1-cap),-rise*f*(1.115+.015*cap)]);
  }
  // Bridge the two silhouettes with matching slopes. Joining the circular
  // bottom at its widest point directly leaves a short upright flat spot.
  const at=i=>points[(i+count)%count];
  for(const center of [0,count/2]){
    const steps=Math.round(count/10),lo=center-steps,hi=center+steps;
    const [x0,y0]=at(lo),[x1,y1]=at(hi);
    const slope=i=>(at(i+1)[0]-at(i-1)[0])/(at(i+1)[1]-at(i-1)[1]);
    const a=slope(lo)*(y1-y0),b=slope(hi)*(y1-y0);
    for(let i=lo+1;i<hi;i++){
      const p=at(i),u=(p[1]-y0)/(y1-y0);
      p[0]=x0+(x1-x0)*u*u*(3-2*u)+u*(1-u)*((1-u)*a-u*b);
    }
  }
  // Smooth by distance, not vertex count: the hidden top has much longer
  // segments than the visible side. Keep the original lower arc.
  for(let pass=0;pass<9;pass++){
    const prev=points.slice();
    for(let j=count/2-1;j<count;j++){
      const a=prev[(j+count-1)%count],b=prev[j%count],c=prev[(j+1)%count];
      const l=Math.hypot(a[0]-b[0],a[1]-b[1]),r=Math.hypot(c[0]-b[0],c[1]-b[1]);
      points[j%count]=b.map((v,i)=>.4*v+.6*(r*a[i]+l*c[i])/(l+r));
    }
  }
  return points.map(([x,y],j)=>{
    const a=points[(j+count-1)%count],b=points[(j+1)%count];
    const dx=b[0]-a[0],dy=b[1]-a[1],len=Math.hypot(dx,dy);
    return [x,y,dy/len,-dx/len];
  });
}

// Reusable closed surfaces in model coordinates. A ring carries an actual inner wall.
export function surfaceMesh(p,id,preview=false){
  const type=p.surface;
  const deck=type==='deck'||type==='shoulder';
  const axis=type==='barrel'||type==='nozzle'||type==='paddle'?'x':type==='vessel'||deck?'y':'z';
  const [rx,ry,h]=axis==='x'?[p.depth/2,p.height/2,p.width/2]:
    axis==='y'?[p.width/2,p.depth/2,p.height/2]:[p.width/2,p.height/2,p.depth/2];
  const hole=type==='ring'||type==='frame';
  const square=type==='frame'||type==='case';
  const wall=(p.wall||18)/100;
  let bevel=Math.min(h*(deck?.82:.46),Math.min(rx,ry)*(hole?wall*.35:deck?.28:square?.085:.075));
  const rows=[],v=[],n=[],idx=[],N=p.gripProfile?192:preview?24:96;
  const rim=p.gripProfile&&gripRim(p.gripProfile,rx,N);
  // Offset edges must keep their direction at tight turns. Limit the
  // bevel by the local radius estimated from each pair of rim normals.
  if(rim)for(let j=0;j<N;j++){
    const a=rim[j],b=rim[(j+1)%N],dx=b[0]-a[0],dy=b[1]-a[1];
    const shrink=dx*(b[2]-a[2])+dy*(b[3]-a[3]);
    if(shrink>0)bevel=Math.min(bevel,.72*(dx*dx+dy*dy)/shrink);
  }
  const rad=p.angle*Math.PI/180,co=Math.cos(rad),si=Math.sin(rad);
  const transform=(u,v,z)=>{
    const [a,b,d]=axis==='x'?[z,v,-u]:axis==='y'?[u,z,-v]:[u,v,z];
    return [a*co-b*si,a*si+b*co,d];
  };
  const power=(x,e)=>Math.sign(x)*Math.pow(Math.abs(x)<1e-12?0:Math.abs(x),e);
  // Rounded lip between side wall and end face, with a separate normal at each sample.
  for(const inner of hole?[false,true]:[false]){
    const sign=inner?-1:1;
    const extent=inner?1-wall:1;
    const path=[];
    for(const end of [-1,1]){
      for(let j=0;j<=6;j+=preview?6:1){
        const a=(end<0?6-j:j)*Math.PI/12;
        path.push({z:end*(h-bevel+bevel*Math.sin(a)),inset:sign*bevel*(1-Math.cos(a)),
          normal:sign*Math.cos(a),nz:end*Math.sin(a)});
      }
      if(end<0&&!preview)for(let k=1;k<12;k++)path.push({z:(h-bevel)*(k/6-1),inset:0,normal:sign,nz:0});
    }
    if(inner)path.reverse();
    for(const {z,inset,normal,nz} of path){
      const row=v.length/3;
      const slope=(type==='nozzle'?.30:type==='vessel'?.05:type==='shoulder'?-.12:0)/h;
      const taper=1-Math.abs(slope*h)+slope*z;
      const a=rx*extent*taper-inset,b=ry*extent*taper-inset;
      const e=square?.21:deck?.46:type==='paddle'?.54:type==='vessel'?.82:1;
      for(let j=0;j<N;j++){
        const t=j*2*Math.PI/N,x=Math.cos(t),y=Math.sin(t);
        let u=a*power(x,e),q=b*power(y,e);
        let nx=power(x,2-e)/a,ny=power(y,2-e)/b;
        if(rim&&!inner){
          [u,q,nx,ny]=rim[j];
          u-=inset*nx;q-=inset*ny;
        }
        const r=Math.hypot(nx,ny);
        nx=nx/r*normal;ny=ny/r*normal;
        let normalZ=nz-(u*nx+q*ny)*slope/taper;
        if(rim&&!inner){
          // Round the entire grip across its depth. A bounded shoulder
          // taper avoids pinching the rear corner as it meets the lid.
          const rise=p.gripProfile.rise,t=Math.max(0,Math.min(1,-q/rise));
          const taper=.080+.080*t*t*(3-2*t),fraction=z/h;
          const scale=1-taper*fraction*fraction;
          nx/=scale;
          ny-=nx*u*.48*t*(1-t)*fraction*fraction/rise;
          normalZ+=nx*u*2*taper*fraction/h;
          u*=scale;
        }
        const pt=transform(u,q,z),norm=transform(nx,ny,normalZ);
        const len=Math.hypot(...norm);
        v.push((pt[0]+p.x)/1000,-(pt[1]+p.y)/1000,-(pt[2]+p.z)/1000);
        n.push(norm[0]/len,-norm[1]/len,-norm[2]/len);
      }
      rows.push(row);
    }
  }
  for(let k=0;k<rows.length;k++){
    const a=rows[k],b=rows[(k+1)%rows.length];
    if(k===rows.length-1&&!hole){
      for(let j=1;j<N-1;j++)idx.push(a,a+j,a+j+1,b,b+j+1,b+j);
    }else for(let j=0;j<N;j++){
      const l=(j+1)%N;
      idx.push(a+j,a+l,b+l,a+j,b+l,b+j);
    }
  }
  return {id,v,n,idx};
}
