// One indexed primitive per editable part. The inferred mesh only supplies a
// bounded depth estimate. A common invertible transform preserves contacts,
// apertures and disjoint pieces even when the estimate is a fused shell.
function extent(objects){
  const min=[Infinity,Infinity,Infinity],max=min.map(()=>-Infinity);
  for(const {v} of objects)for(let i=0;i<v.length;i++){
    const k=i%3;
    min[k]=Math.min(min[k],v[i]);max[k]=Math.max(max[k],v[i]);
  }
  return max.map((v,k)=>v-min[k]);
}

export function depthAdjustment(parts,estimate){
  const [w,h,d]=extent(parts),[x,y,z]=extent(estimate);
  if(![w,h,d,x,y,z].every(t=>t>0&&Number.isFinite(t)))return 1;
  const scale=Math.hypot(w,h)/Math.hypot(x,y);
  const ratio=z*scale/d;
  if(Math.abs(Math.log(x*h/(y*w)))>.24||ratio<.55||ratio>1.75)return 1;
  return Math.max(.9,Math.min(1.1,1+.4*(ratio-1)));
}

export function packAssembly(objects,ids,estimate,allowDepth=true){
  const factor=allowDepth?depthAdjustment(objects,estimate):1;
  const doc={asset:{version:'2.0',generator:'WuyingAssembly1'},scene:0,scenes:[{nodes:[]}],
    nodes:[],meshes:[],buffers:[],bufferViews:[],accessors:[],extras:{factor}};
  const chunks=[];
  let size=0;
  function append(array,type,range={}){
    const bytes=new Uint8Array(array.buffer,array.byteOffset,array.byteLength);
    const view=doc.bufferViews.length;
    doc.bufferViews.push({buffer:0,byteOffset:size,byteLength:bytes.length});
    doc.accessors.push({bufferView:view,type,count:array.length/(type==='VEC3'?3:1),
      componentType:type==='VEC3'?5126:5125,...range});
    chunks.push(bytes);size+=bytes.length;
    return view;
  }
  if(!objects.length||objects.length!==ids.length||new Set(ids).size!==ids.length)throw Error('分件数量不一致');
  for(const {v,n,idx,id} of [...objects].sort((a,b)=>a.id-b.id)){
    if(id!==doc.nodes.length||!ids[id])throw Error('分件顺序不一致');
    const vertices=Float32Array.from(v),normals=Float32Array.from(n);
    const min=[Infinity,Infinity,Infinity],max=min.map(()=>-Infinity);
    for(let i=0;i<v.length;i+=3){
      vertices[i+2]*=factor;
      normals[i+2]/=factor;
      const len=Math.hypot(normals[i],normals[i+1],normals[i+2])||1;
      for(let k=0;k<3;k++){
        normals[i+k]/=len;
        min[k]=Math.min(min[k],vertices[i+k]);max[k]=Math.max(max[k],vertices[i+k]);
      }
    }
    const attributes={POSITION:append(vertices,'VEC3',{min,max}),NORMAL:append(normals,'VEC3')};
    doc.meshes.push({primitives:[{attributes,indices:append(Uint32Array.from(idx),'SCALAR')}]});
    doc.nodes.push({mesh:id,extras:{part:ids[id]}});
    doc.scenes[0].nodes.push(id);
  }
  doc.buffers.push({byteLength:size});
  const json=new TextEncoder().encode(JSON.stringify(doc)),pad=Math.ceil(json.length/4)*4;
  const buffer=new ArrayBuffer(28+pad+size),bytes=new Uint8Array(buffer),view=new DataView(buffer);
  [0x46546c67,2,buffer.byteLength,pad,0x4e4f534a].forEach((x,i)=>view.setUint32(4*i,x,true));
  bytes.fill(32,20,20+pad);bytes.set(json,20);
  view.setUint32(20+pad,size,true);view.setUint32(24+pad,0x004e4942,true);
  let offset=28+pad;
  for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length}
  return buffer;
}
