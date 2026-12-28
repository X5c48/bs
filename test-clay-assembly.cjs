const test=require('node:test'),assert=require('node:assert/strict');
const {frame,surface,grip}=require('./dist/clay-assembly.js');
const {fitStructure}=require('./dist/structure-fit.js');
const library=require('./dist/product-structures.js');
const rail=[
  {x:500,y:160,width:600,height:52,depth:245},
  {x:315,y:372,width:60,height:372,depth:60},
  {x:685,y:372,width:60,height:372,depth:60},
  {x:500,y:450,width:475,height:38,depth:54}
];
test('A supported elevation yields a shelf and paired posts without editing the draft',()=>{
  const before=structuredClone(rail);
  const result=frame(rail);
  assert.deepEqual(rail,before);
  assert.deepEqual(new Set(result.map(p=>p.source)),new Set([0,1,2,3]));
  for(const i of [1,2]){
    const legs=result.filter(p=>p.source===i&&p.height>100);
    assert.equal(legs.length,2);
    assert.equal(legs[0].z,-legs[1].z);
  }
});
test('No frame inference for locked geometry, explicit surfaces or unrelated inserts',()=>{
  for(const patch of [{locked:true},{surface:'barrel'},{parentId:'panel'},{z:22}]){
    const input=structuredClone(rail);Object.assign(input[1],patch);assert.equal(frame(input),null);
  }
  assert.equal(frame([...rail,{x:500,y:320,width:250,height:200}]),null);
  for(const item of Object.values(library))assert.equal(frame(item.parts),null);
});
test('Primitive fitting excludes notches and locks',()=>{
  assert.equal(surface({shape:'ellipse'}),'disc');
  assert.equal(surface({shape:'rectangle'}),'case');
  assert.equal(surface({shape:'rectangle',locked:true}),undefined);
  assert.equal(surface({shape:'polygon',points:[[-.5,-.5],[.5,-.5],[.5,.5],[0,.49],[-.5,.5]].map(([x,y])=>({x,y}))}),undefined);
});
test('指环装配保留部件来源，正面及两侧可透视，锁定和确认不改变曲面',async()=>{
  const {surfaceMesh}=await import('./dist/studio-surfaces.js');
  const {draw}=await import('./dist/sculta-geometry.js');
  const parts=[
    [480,400,640,520],[600,160,210,110],[410,480,210,230],[600,64,136,80],
    [740,470,110,160],[720,450,110,150],[740,265,100,100],[720,260,92,100],
    [440,150,74,49],[355,135,70,48],[430,104,56,16],[493,116,53,16]
  ].map(([x,y,width,height],i)=>({x,y,width,height,depth:220,confirmed:false,
    name:(i>=8?'按键 ':'部件 ')+i,depthLayer:i===2?1:0}));
  // The rear silhouette bends inwards well before it reaches the bore.
  parts[0].points=[[-.5,-.5],[.5,-.5],[.5,.5],[-.2,.5],[-.30,.16],
    [-.32,.04],[-.36,-.08],[-.40,-.16],[-.47,-.21],[-.5,-.27]].map(([x,y])=>({x,y}));
  const before=structuredClone(parts),pieces=grip(parts);
  assert.deepEqual(parts,before);
  assert.deepEqual(new Set(pieces.map(p=>p.source)),new Set(parts.keys()));
  const objects=pieces.map((p,i)=>surfaceMesh({...p,x:p.x-480,y:p.y-480},i));
  assert.ok(pieces[0].gripProfile);
  assert.ok(!pieces.some(p=>p.surface==='shoulder'));
  const mirror=parts.map(p=>({...p,x:960-p.x,points:p.points?.map(q=>({...q,x:-q.x}))}));
  const mirrored=grip(mirror)[0].gripProfile;
  assert.equal(mirrored.sign,-pieces[0].gripProfile.sign);
  assert.deepEqual(mirrored.curve,pieces[0].gripProfile.curve);
  const reshaped=structuredClone(parts);
  reshaped[0].points[6].x=-.39;
  assert.notDeepEqual(grip(reshaped)[0].gripProfile.curve,mirrored.curve);
  const {projectGrip,studioReference}=await import('./dist/grip-product.js');
  const locked=parts.map((p,id)=>({...p,z:0,id,locked:true,confirmed:true}));
  const assembly=grip(locked);
  const render=(azimuth,elevation)=>projectGrip(assembly,locked,[{id:8,color:'#ff0000'}],{azimuth,elevation},384,320);
  const keys=assembly.map((p,i)=>p.source>=8?i:-1).filter(i=>i>=0);
  assert.equal(keys.length,4);
  const first=render(328,18);
  for(const projected of [first,render(32,18),render(0,0),render(0,85)]){
    for(const id of keys)assert.ok(projected.ids.includes(id),'missing key '+id);
    const painted=studioReference(projected);
    const red=4*projected.ids.indexOf(assembly.findIndex(p=>p.source===8));
    assert.ok(painted[red]>painted[red+1]);
  }
  for(const azimuth of [328,0,32]){
    const {ids,width,height}=render(azimuth,azimuth?18:0);
    // There must be daylight between the two sides of the bore.
    const y=Math.round(height*.66);
    assert.match(Array.from(ids.slice(y*width,(y+1)*width),id=>id<0?'_':'#').join(''),/#+_{5,}#+/);
  }
  for(const side of [270,90])assert.equal(render(side,0).objects.length,assembly.length);
  assert.deepEqual(render(328,18).ids,first.ids);
  assert.deepEqual(grip(locked),assembly);
  const {v,n,idx}=objects[0];
  for(let i=0;i<idx.length;i+=3){
    const a=3*idx[i],b=3*idx[i+1],c=3*idx[i+2];
    let dot=0;
    for(let k=0;k<3;k++){
      const r=(k+1)%3,s=(k+2)%3;
      const cross=(v[b+r]-v[a+r])*(v[c+s]-v[a+s])-(v[b+s]-v[a+s])*(v[c+r]-v[a+r]);
      dot+=cross*(n[a+k]+n[b+k]+n[c+k]);
    }
    assert.ok(dot>0,'曲面三角形翻转或退化 '+i/3);
  }
  for(const azimuth of [-29,0,29]){
    const rgba=draw(objects,{width:320,height:320,radius:520,azimuth,elevation:16});
    assert.equal(rgba[4*(160*320+160)+3],0);
    assert.ok(rgba.some((value,i)=>i%4===3&&value===255));
  }
  for(const change of [{locked:true},{confirmed:true},{confirmed:true,locked:true}]){
    assert.deepEqual(grip([{...parts[0],...change},...parts.slice(1)]),pieces);
    assert.deepEqual(grip(parts.map(p=>({...p,...change}))),pieces);
  }
  for(const change of [{surface:'case'},{angle:12}]){
    assert.equal(grip([{...parts[0],...change},...parts.slice(1)]),null);
  }
  assert.equal(grip(parts.slice(0,-1)),null);
  for(const item of Object.values(library))assert.equal(grip(item.parts),null);
});
test('Empty and plain rectangular images cannot select a product assembly',()=>{
  const data=new Uint8ClampedArray(200*200*4).fill(255);
  assert.equal(fitStructure(data,200,200,library),null);
  for(let y=30;y<170;y++)for(let x=20;x<180;x++)data.fill(70,(200*y+x)*4,(200*y+x)*4+3);
  assert.ok(!fitStructure(data,200,200,library)?.accepted);
});

test('曲线插值逐点经过实测轮廓，局部陡转不越界',async()=>{
  const {profileAt}=await import('./dist/studio-surfaces.js');
  const curve=[0,.08,.22,.25,.7,.68,.95,1];
  for(let i=0;i<curve.length;i++){
    assert.equal(profileAt(curve,i/(curve.length-1)),curve[i]);
    if(!i)continue;
    for(let j=1;j<10;j++){
      const v=profileAt(curve,(i-1+j/10)/(curve.length-1));
      assert.ok(v>=Math.min(curve[i-1],curve[i])&&v<=Math.max(curve[i-1],curve[i]));
    }
  }
});
test('锁定和确认沿用识别时的装配，手工改形不回退',()=>{
  const {previewParts}=require('./dist/clay-assembly.js');
  const a={id:'a',suggestedName:'部件',x:20,width:60,locked:false,confirmed:false};
  const locked={...a,locked:true,confirmed:true};
  assert.deepEqual(previewParts([locked],[a]),[a]);
  assert.ok(locked.locked);
  const changed={...locked,width:50};
  assert.equal(previewParts([changed],[a])[0],changed);
  const moved={...locked,depthLayer:1};
  assert.equal(previewParts([moved],[a])[0],moved);
});

test('草图锁定和重排复用重建，节点移动后重新计算',()=>{
  const {sketchSignature}=require('./dist/clay-assembly.js');
  const asset={draft:{reference:{sourceKind:'ortho-sketch',blobId:'a'},
    parts:[{id:'a',width:80},{id:'b',points:[{x:1,y:4}]}]}};
  const before=sketchSignature(asset);
  asset.draft.parts[0].locked=true;
  asset.draft.parts.reverse();
  assert.equal(sketchSignature(asset),before);
  asset.draft.parts[0].points[0].x++;
  assert.notEqual(sketchSignature(asset),before);
});
test('上下双支点同时贴合，弯柄厚度不包含中间开口，锁定件不变',async()=>{
  const {seatParts}=await import('./dist/sculta-geometry.js');
  const part=(x,y,width,height)=>({x,y,width,height,depth:40,z:0,autoFit:true,
    poly:[[-1,-1],[1,-1],[1,1],[-1,1]].map(([i,j])=>[x+i*width/2,y+j*height/2])});
  const post=part(0,0,12,90);
  const seated=seatParts([part(0,-65,100,32),post,part(0,65,100,32)]);
  assert.ok(seated[1].height>98);
  assert.equal(post.height,90);
  const handle={...part(60,0,50,80),poly:[[35,-40],[85,-40],[85,40],[35,40],[35,32],[77,32],[77,-32],[35,-32]]};
  assert.ok(seatParts([part(0,0,90,100),handle])[1].depth<15);
  handle.locked=true;
  assert.deepEqual(seatParts([part(0,0,90,100),handle])[1],handle);
});
