const test=require('node:test'),assert=require('node:assert/strict');

function fixture(change=()=>{}){
  const scene={asset:{version:'2.0'},scene:0,scenes:[{nodes:[0]}],
    nodes:[{translation:[1,0,0],children:[1,2]},{mesh:0},{mesh:0,translation:[3,0,0],scale:[.5,1,1]},{mesh:0,translation:[90,0,0]}],
    meshes:[{primitives:[{attributes:{POSITION:0},indices:1,material:0}]}],
    materials:[{pbrMetallicRoughness:{baseColorFactor:[.5,0,0,1]}}],
    buffers:[{byteLength:52}],bufferViews:[{buffer:0,byteStride:16,byteLength:48},{buffer:0,byteOffset:48,byteLength:4}],
    accessors:[{bufferView:0,type:'VEC3',componentType:5126,count:3},{bufferView:1,type:'SCALAR',componentType:5121,count:3}]};
  change(scene);
  const json=Buffer.from(JSON.stringify(scene)),n=(json.length+3)&~3;
  const b=Buffer.alloc(28+n+52);
  for(const [offset,value] of [[0,0x46546c67],[4,2],[8,b.length],[12,n],[16,0x4e4f534a],[20+n,52],[24+n,0x004e4942]])b.writeUInt32LE(value,offset);
  b.fill(32,20,20+n);json.copy(b,20);
  b.writeFloatLE(1,28+n+16);b.writeFloatLE(1,28+n+36);
  b.set([0,1,2],28+n+48);
  return b.buffer.slice(b.byteOffset,b.byteOffset+b.length);
}
test('GLB respects active scene, instancing, stride, nested transforms and color',async()=>{
  const {parseGlb}=await import('./dist/product-glb.js');
  const {objects,triangles}=parseGlb(fixture());
  assert.equal(triangles,2);
  assert.equal(objects.length,2);
  assert.equal(objects[0].color[0],186);
  assert.ok(objects[1].v[0]>objects[0].v[3]);
  const span=p=>p.v[3]-p.v[0];
  assert.ok(Math.abs(span(objects[1])/span(objects[0])-.5)<.0001);
  assert.throws(()=>parseGlb(fixture(s=>s.nodes[0].children=[0])));
  assert.throws(()=>parseGlb(fixture(s=>s.buffers[0].uri='external.bin')));
  assert.throws(()=>parseGlb(fixture(s=>s.accessors[0].count=4)));
});
test('camera rotation preserves part identity, returns to original pose and keeps material bindings',async()=>{
  const {parseGlb}=await import('./dist/product-glb.js');
  const {projectProduct}=await import('./dist/product-surface.js');
  const {objects}=parseGlb(fixture());
  const product={items:[{color:'#00aa22'},{color:'#223344'}],image:true};
  const render=azimuth=>projectProduct(objects,{product,parts:[{source:1},{source:0}],azimuth,elevation:20,radius:1},320,240);
  const first=render(32);
  assert.deepEqual(first.objects[1].color,[0,170,34]);
  assert.notDeepEqual(first.ids,render(328).ids);
  assert.deepEqual(first.ids,render(32).ids);
  assert.ok(first.ids.includes(0)&&first.ids.includes(1));
  assert.ok(first.sourceXY.every(Number.isFinite));
});

test('reconstruction retains a handle and controls while excluding a detached flat sheet from framing',async()=>{
  const {cleanReconstruction}=await import('./dist/product-glb.js');
  const v=Float32Array.from([0,0,0, 1,1,1, 0,1,0, 1,0,0,
    0,1,0, .2,1.2,0, .6,1,0,
    1.25,0,0, 1.9,0,0, 1.8,.9,.002,
    .4,1.1,.1, .42,1.1,.12, .4,1.11,.12]);
  const idx=Uint32Array.from(Array.from({length:250},()=>[0,1,2,0,2,3,4,5,6,7,8,9,10,11,12]).flat());
  const clean=cleanReconstruction(v,idx);
  assert.equal(clean.v.length,30);
  assert.equal(clean.idx.length,3000);
  assert.deepEqual([...clean.idx.slice(-3)],[7,8,9]);
  assert.ok(clean.v[21]<.5);
});

test('matching a source silhouette distinguishes view direction and leaves aligned views alone',async()=>{
  const {matchPose}=await import('./dist/product-glb.js');
  const v=[];
  for(let i=0;i<=80;i++)for(let j=0;j<=60;j++){
    v.push(i/80,j/60,0);
    if(i<36&&j<40)v.push(i/80,j/60,.6);
  }
  const objects=[{v:Float32Array.from(v)}];
  for(const angle of [0,30,-30]){
    const data=new Uint8ClampedArray(210*210*4),a=angle*Math.PI/180;
    for(let k=0;k<v.length;k+=3){
      const x=Math.round(60+100*(v[k]*Math.cos(a)-v[k+2]*Math.sin(a))),y=Math.round(160-100*v[k+1]);
      for(let i=0;i<=1;i++)for(let j=0;j<=1;j++)data[((y+j)*210+x+i)*4+3]=255;
    }
    const pose=matchPose(objects,{width:210,height:210,data});
    assert.equal(Math.sign(pose.yaw),Math.sign(angle));
  }
});
