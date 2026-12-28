// Static, self-contained glTF 2.0 triangle scenes. No network or external buffers.
function matrix(node){
  if(node.matrix)return node.matrix;
  const [x,y,z,w]=node.rotation||[0,0,0,1], [a,b,c]=node.scale||[1,1,1];
  return [(1-2*y*y-2*z*z)*a,2*(x*y+z*w)*a,2*(x*z-y*w)*a,0,
    2*(x*y-z*w)*b,(1-2*x*x-2*z*z)*b,2*(y*z+x*w)*b,0,
    2*(x*z+y*w)*c,2*(y*z-x*w)*c,(1-2*x*x-2*y*y)*c,0,...(node.translation||[0,0,0]),1];
}
function multiply(a,b){
  return Array.from({length:16},(_,i)=>{
    const row=i%4,col=i-row;
    return a[row]*b[col]+a[row+4]*b[col+1]+a[row+8]*b[col+2]+a[row+12]*b[col+3];
  });
}
// Hunyuan sometimes reconstructs background labels as detached, paper-thin
// sheets. Never discard small solid controls or a strap touching the body.
export function cleanReconstruction(v,idx){
  if(idx.length<3000)return {v,idx};
  const parent=Int32Array.from({length:v.length/3},(_,i)=>i);
  function root(i){
    while(parent[i]!==i)i=parent[i]=parent[parent[i]];
    return i;
  }
  for(let i=0;i<idx.length;i+=3){
    const anchor=root(idx[i]);
    parent[root(idx[i+1])]=anchor;
    parent[root(idx[i+2])]=anchor;
  }
  const components=new Map();
  let main;
  for(let i=0;i<parent.length;i++){
    const key=root(i);
    let c=components.get(key);
    if(!c){
      c={count:0,lo:[Infinity,Infinity,Infinity],hi:[-Infinity,-Infinity,-Infinity]};
      components.set(key,c);
    }
    for(let k=0;k<3;k++){
      c.lo[k]=Math.min(c.lo[k],v[3*i+k]);
      c.hi[k]=Math.max(c.hi[k],v[3*i+k]);
    }
    c.count++;
    if(!main||c.count>main.count)main=c;
  }
  const span=Math.max(...main.hi.map((a,k)=>a-main.lo[k]));
  const discard=new Set();
  for(const [key,c] of components){
    if(c===main)continue;
    const gap=Math.max(...c.lo.map((a,k)=>Math.max(a-main.hi[k],main.lo[k]-c.hi[k])));
    const [thin,width]=c.hi.map((a,k)=>a-c.lo[k]).sort((a,b)=>a-b);
    if(gap>span*.045&&width>span*.14&&thin<width*.025)discard.add(key);
  }
  if(!discard.size)return {v,idx};
  const map=new Int32Array(parent.length).fill(-1);
  let count=0;
  for(let i=0;i<map.length;i++){
    if(discard.has(root(i)))continue;
    map[i]=count;
    for(let k=0;k<3;k++)v[3*count+k]=v[3*i+k];
    count++;
  }
  return {v:v.slice(0,count*3),idx:idx.filter(i=>map[i]>=0).map(i=>map[i])};
}

export function parseGlb(buffer){
  const data=new DataView(buffer);
  if(data.byteLength<28||data.getUint32(0,true)!==0x46546c67||data.getUint32(4,true)!==2||
    data.getUint32(8,true)!==data.byteLength)throw Error('请选择完整的 GLB 2.0 文件。');
  let scene,bin;
  for(let offset=12;offset+8<=data.byteLength;){
    const size=data.getUint32(offset,true),type=data.getUint32(offset+4,true);
    offset+=8;
    if(type===0x4e4f534a)scene=JSON.parse(new TextDecoder().decode(new Uint8Array(buffer,offset,size)));
    if(type===0x004e4942)bin=new DataView(buffer,offset,size);
    offset+=size;
  }
  if(!scene?.meshes?.length||!bin||scene.buffers?.[0]?.uri||scene.extensionsRequired?.some(e=>e!=='KHR_materials_unlit'))
    throw Error('仅支持内嵌、未压缩的静态三角网格。');
  function read(index,position){
    const acc=scene.accessors[index],view=scene.bufferViews[acc.bufferView];
    const n=position?3:1,size=({5121:1,5123:2,5125:4,5126:4})[acc.componentType];
    if(!size||acc.sparse||view.buffer!==0||!Number.isInteger(acc.count)||acc.count<1||acc.count>3000000||
      (position?(acc.type!=='VEC3'||acc.componentType!==5126):(acc.type!=='SCALAR'||acc.componentType===5126)))
      throw Error('模型顶点或索引格式不受支持。');
    const base=acc.byteOffset||0,stride=view.byteStride||size*n;
    if(base<0||stride<n*size||base+(acc.count-1)*stride+n*size>view.byteLength)throw Error('模型数据越界。');
    const out=position?new Float32Array(acc.count*n):new Uint32Array(acc.count);
    for(let i=0;i<acc.count;i++)for(let k=0;k<n;k++){
      const at=(view.byteOffset||0)+base+i*stride+k*size;
      out[i*n+k]=position?bin.getFloat32(at,true):size===4?bin.getUint32(at,true):size===2?bin.getUint16(at,true):bin.getUint8(at);
    }
    return out;
  }
  const segmented=scene.asset?.generator==='WuyingAssembly1';
  const objects=[],lo=[Infinity,Infinity,Infinity],hi=lo.map(x=>-x);
  let triangles=0,vertices=0,visits=0;
  function visit(index,parent,depth){
    if(depth>128||++visits>10000)throw Error('模型节点过多或存在循环。');
    const node=scene.nodes[index];
    if(node.skin!=null)throw Error('请先将骨骼模型导出为静态网格。');
    const m=multiply(parent,matrix(node));
    if(node.mesh!=null)for(const prim of scene.meshes[node.mesh].primitives){
      if((prim.mode??4)!==4||prim.targets)throw Error('请先将模型转换为静态三角网格。');
      let v=read(prim.attributes.POSITION,true);
      let idx=prim.indices==null?Uint32Array.from({length:v.length/3},(_,i)=>i):read(prim.indices,false);
      vertices+=v.length/3;triangles+=idx.length/3;
      if(vertices>1000000||triangles>1000000||objects.length>=2048)throw Error('请简化模型至 100 万顶点、100 万三角面以内。');
      if(idx.length%3||idx.some(i=>i>=v.length/3))throw Error('模型面片索引无效。');
      if(!segmented&&scene.meshes.length===1&&scene.meshes[0].primitives.length===1){
        const original=idx.length;
        ({v,idx}=cleanReconstruction(v,idx));
        triangles-=(original-idx.length)/3;
      }
      for(let i=0;i<v.length;i+=3){
        const x=v[i],y=v[i+1],z=v[i+2];
        for(let k=0;k<3;k++){
          const value=m[k]*x+m[k+4]*y+m[k+8]*z+m[k+12];
          if(!Number.isFinite(value))throw Error('顶点坐标无效。');
          v[i+k]=value;lo[k]=Math.min(lo[k],value);hi[k]=Math.max(hi[k],value);
        }
      }
      const pbr=scene.materials?.[prim.material]?.pbrMetallicRoughness;
      const color=pbr?.baseColorFactor?.slice(0,3).map(x=>Math.round(Math.min(1,Math.max(0,x))**(1/2.2)*255));
      const obj={v,idx,id:objects.length,color,metal:pbr?.metallicFactor>.5};
      if(segmented){
        obj.part=node.extras?.part;
        obj.n=read(prim.attributes.NORMAL,true);
        if(obj.n.length!==v.length||!obj.part)throw Error('分件网格缺少法线或编号');
      }
      objects.push(obj);
    }
    for(const child of node.children||[])visit(child,m,depth+1);
  }
  const children=new Set(scene.nodes.flatMap(n=>n.children||[]));
  const roots=scene.scenes?.[scene.scene??0]?.nodes||scene.nodes.map((_,i)=>i).filter(i=>!children.has(i));
  for(const index of roots)visit(index,matrix({}),0);
  const radius=Math.hypot(...hi.map((x,i)=>x-lo[i]))/2;
  if(!triangles||!Number.isFinite(radius)||radius<=0)throw Error('没有有效的三角面。');
  for(const obj of objects){
    const {v,idx}=obj;
    for(let i=0;i<v.length;i++)v[i]=(v[i]-(lo[i%3]+hi[i%3])/2)*.001/radius;
    if(segmented)continue;
    const n=obj.n=new Float32Array(v.length);
    // 对体素提取的高面数网格做 2 轮轻度拉普拉斯平滑，消除 Surface Net 阶梯纹同时保留主体轮廓与弧度
    const vc=v.length/3;
    if(vc>1500&&vc<600000){
      const sum=new Float32Array(v.length),deg=new Uint16Array(vc);
      for(let pass=0;pass<2;pass++){
        sum.fill(0);deg.fill(0);
        for(let i=0;i<idx.length;i+=3){
          const a=idx[i],b=idx[i+1],c=idx[i+2];
          const a3=a*3,b3=b*3,c3=c*3;
          for(let k=0;k<3;k++){
            sum[a3+k]+=v[b3+k]+v[c3+k];
            sum[b3+k]+=v[a3+k]+v[c3+k];
            sum[c3+k]+=v[a3+k]+v[b3+k];
          }
          deg[a]+=2;deg[b]+=2;deg[c]+=2;
        }
        const lambda=pass===0?0.45:-0.25; // Taubin 平滑：去阶梯不缩水
        for(let i=0;i<vc;i++){
          const d=deg[i];if(!d)continue;
          const i3=i*3;
          for(let k=0;k<3;k++)v[i3+k]+=lambda*(sum[i3+k]/d-v[i3+k]);
        }
      }
    }
    for(let i=0;i<idx.length;i+=3){
      const a=idx[i]*3,b=idx[i+1]*3,c=idx[i+2]*3;
      for(let k=0;k<3;k++){
        const u=(k+1)%3,w=(k+2)%3;
        const cross=(v[b+u]-v[a+u])*(v[c+w]-v[a+w])-(v[b+w]-v[a+w])*(v[c+u]-v[a+u]);
        n[a+k]+=cross;n[b+k]+=cross;n[c+k]+=cross;
      }
    }
    for(let i=0;i<n.length;i+=3){
      const length=Math.hypot(n[i],n[i+1],n[i+2])||1;
      n[i]/=length;n[i+1]/=length;n[i+2]/=length;
    }
  }
  return {objects,triangles};
}

// Match the canonical pose returned by the reconstructor to the source.
// All candidates share one scale per view, preserving projected aspect ratio.
export function matchPose(objects,mask){
  const size=96,span=84,points=[];
  for(const {v} of objects){
    const step=3*Math.max(1,Math.floor(v.length/180000));
    for(let i=0;i<v.length;i+=step)points.push(v[i],v[i+1],v[i+2]);
  }
  const xy=new Float32Array(points.length/3*2),grid=new Uint8Array(size*size);
  const {data,width,height}=mask;
  const target=new Uint8Array(grid.length);
  let left=width,right=-1,top=height,bottom=-1;
  for(let i=3;i<data.length;i+=4)if(data[i]>=128){
    const j=(i-3)/4,x=j%width,y=Math.floor(j/width);
    left=Math.min(left,x);right=Math.max(right,x);top=Math.min(top,y);bottom=Math.max(bottom,y);
  }
  if(right<=left||bottom<=top||points.length<3000)return null;
  const scale=Math.max(right-left,bottom-top)/span;
  for(let i=0;i<target.length;i++){
    const x=Math.round((i%size-size/2)*scale+(left+right)/2);
    const y=Math.round((Math.floor(i/size)-size/2)*scale+(top+bottom)/2);
    if(x>=0&&x<width&&y>=0&&y<height&&data[(y*width+x)*4+3]>=128)target[i]=1;
  }
  function evaluate(yaw,pitch){
    const a=-yaw*Math.PI/180,e=pitch*Math.PI/180;
    const ca=Math.cos(a),sa=Math.sin(a),ce=Math.cos(e),se=Math.sin(e);
    let l=Infinity,r=-Infinity,t=Infinity,b=-Infinity;
    for(let i=0,j=0;i<points.length;i+=3){
      const x=points[i]*ca+points[i+2]*sa;
      const y=-points[i+1]*ce-(points[i]*sa-points[i+2]*ca)*se;
      xy[j++]=x;xy[j++]=y;
      l=Math.min(l,x);r=Math.max(r,x);t=Math.min(t,y);b=Math.max(b,y);
    }
    const s=span/Math.max(r-l,b-t);
    grid.fill(0);
    for(let j=0;j<xy.length;j+=2){
      const x=Math.round((xy[j]-(r+l)/2)*s+size/2);
      const y=Math.round((xy[j+1]-(t+b)/2)*s+size/2);
      grid[y*size+x]=1;
    }
    let union=0,hit=0;
    for(let i=0;i<grid.length;i++){
      const occupied=grid[i]||(grid[i-1]&&grid[i+1])||(grid[i-size]&&grid[i+size])||0;
      union+=occupied|target[i];
      hit+=occupied&target[i];
    }
    return {score:hit/Math.max(1,union),yaw,pitch,
      matrix:[ca,sa*se,-sa*ce,0, 0,ce,se,0, sa,-ca*se,ca*ce,0, 0,0,0,1]};
  }
  const base=evaluate(0,0);
  let best=base;
  function tryView(a,e){
    const view=evaluate(a,e);
    // A nearly symmetric profile fits both the top and the underside.
    // Prefer the upright view on a near tie, allow strong evidence from below.
    if(view.score-(e<0?.012:0)>best.score-(best.pitch<0?.012:0))best=view;
  }
  for(const a of [0,-15,15,-30,30,-45,45,-60,60])
    for(const e of [0,15,30,-15])tryView(a,e);
  const {yaw,pitch}=best;
  for(const da of [-8,0,8])for(const de of [-8,0,8])tryView(yaw+da,pitch+de);
  return best.score>.72&&best.score>base.score+.025?best:base;
}

// Store the pose as a scene transform so preview and white model share exactly
// the same frame. Binary geometry and any existing child transforms stay intact.
export function orientReconstruction(buffer,mask){
  const pose=matchPose(parseGlb(buffer).objects,mask);
  if(!pose||(!pose.yaw&&!pose.pitch))return buffer;
  const view=new DataView(buffer),length=view.getUint32(12,true);
  if(view.getUint32(16,true)!==0x4e4f534a)return buffer;
  const doc=JSON.parse(new TextDecoder().decode(new Uint8Array(buffer,20,length)));
  const scene=doc.scenes?.[doc.scene??0];
  if(!scene?.nodes?.length)return buffer;
  const root=doc.nodes.length;
  doc.nodes.push({children:scene.nodes,matrix:pose.matrix});
  scene.nodes=[root];
  const bytes=new TextEncoder().encode(JSON.stringify(doc)),padded=Math.ceil(bytes.length/4)*4;
  const result=new Uint8Array(buffer.byteLength+padded-length);
  result.set(new Uint8Array(buffer,0,20));
  result.fill(32,20,20+padded);
  result.set(bytes,20);
  result.set(new Uint8Array(buffer,20+length),20+padded);
  const header=new DataView(result.buffer);
  header.setUint32(8,result.length,true);
  header.setUint32(12,padded,true);
  return result.buffer;
}
