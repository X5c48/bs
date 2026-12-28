const test=require('node:test');
const assert=require('node:assert/strict');
const {surface}=require('./dist/clay-assembly.js');
const modules=Promise.all(['assembly-mesh','product-glb','sculta-geometry','studio-surfaces'].map(f=>import('./dist/'+f+'.js')));
const box=(width,height,depth,x=0,z=0,surface='case')=>({width,height,depth,x,y:0,z,surface,angle:0});
function owners(draw,objects,azimuth,elevation=0){
  const pickIds=new Int16Array(200*200);
  draw(objects,{width:200,height:200,radius:1,azimuth,elevation,fitView:true,pickIds});
  return pickIds;
}

test('Round trips retain individual controls, rear occlusion and gaps across dimensions',async()=>{
  const [{packAssembly,depthAdjustment},{parseGlb},{draw},{surfaceMesh}]=await modules;
  for(let count=2;count<=9;count++){
    const step=20+count,d=30+count*2,width=step*count+18;
    const shapes=[box(width,66,d),...Array.from({length:count},(_,k)=>box(15,16,9,(k-(count-1)/2)*step,-d/2-3,'disc'))];
    const objects=shapes.map((p,i)=>surfaceMesh(p,i,true)),ids=objects.map(o=>'x'+o.id);
    const fused=[surfaceMesh(box(width,66,d*1.55),0,true)];
    assert.equal(depthAdjustment(objects,fused),1.1);
    assert.equal(depthAdjustment(objects,[surfaceMesh(box(width,66,1),0,true)]),1);
    const parsed=parseGlb(packAssembly([...objects].reverse(),ids,fused)).objects;
    assert.deepEqual(parsed.map(o=>o.part),ids);
    for(const o of parsed){
      assert.deepEqual(Array.from(o.idx),objects[o.id].idx);
      assert.ok(o.n.every(Number.isFinite));
    }
    for(const angle of [-45,0,45]){
      const hits=owners(draw,parsed,angle);
      for(const o of objects)assert.ok(hits.includes(o.id),'lost control '+o.id+' at '+angle);
      if(!angle){
        const row=hits.slice(20000,20200);
        for(let k=1;k<count;k++)assert.ok(row.slice(row.lastIndexOf(k)+1,row.indexOf(k+1)).includes(0));
      }
    }
    for(const angle of [-135,180,135]){
      const hits=owners(draw,parsed,angle);
      assert.equal(Math.max(...hits),0);
    }
  }
});

test('Bore stays open from both sides and manual depth stays fixed',async()=>{
  const [{packAssembly},{parseGlb},{draw},{surfaceMesh}]=await modules;
  const ring=surfaceMesh(box(120,105,25,0,0,'ring'),0);
  const estimate=[surfaceMesh(box(120,105,40),0)];
  const buf=packAssembly([ring],['loop'],estimate,false);
  assert.equal(JSON.parse(new TextDecoder().decode(new Uint8Array(buf,20,new DataView(buf).getUint32(12,true)))).extras.factor,1);
  const {objects}=parseGlb(buf);
  for(const a of [0,45,135,180,-45]){
    const hits=owners(draw,objects,a);
    assert.ok(hits.includes(0));
    assert.equal(hits[20100],-1);
  }
});

test('Auto inserts seat on a sloped host and leave locked and edited ones alone',async()=>{
  const [,,{fitFrontDetails},{surfaceMesh}]=await modules;
  const base={...box(140,90,40),partId:'base'};
  const child={...box(10,10,8,30,-15),parentId:'base',layer:1,autoFit:true};
  const body=surfaceMesh(base,0);
  for(let i=2;i<body.v.length;i+=3)body.v[i]+=body.v[i-2]*.2;
  for(const flags of [{locked:true},{autoFit:false},{}]){
    const obj=surfaceMesh(child,1),before=obj.v.slice();
    fitFrontDetails([obj,body],[base,{...child,...flags}]);
    if(Object.keys(flags).length)assert.deepEqual(obj.v,before);
    else{
      const z=obj.v.filter((_,i)=>i%3===2);
      assert.ok(Math.max(...z)>.029&&Math.min(...z)<.026&&Math.min(...z)>.021);
    }
  }
});

test('Simplified automatic circles retain smooth curvature without rounding edited polygons',()=>{
  const points=Array.from({length:9},(_,i)=>({x:.51*Math.cos(i*2*Math.PI/9),y:.51*Math.sin(i*2*Math.PI/9)}));
  const p={shape:'polygon',points,parentId:'a',confirmed:false};
  assert.equal(surface(p),'disc');
  assert.equal(surface({...p,confirmed:true}),undefined);
  assert.equal(surface({...p,locked:true}),undefined);
});

test('Sculta repeated elements retain their own local geometry and translations',async()=>{
  const [,,{build,meshes,seatParts}]=await modules;
  const {loadSculta}=await import('./dist/vendor/sculta/edge.js');
  const engine=await loadSculta(await WebAssembly.compile(require('node:fs').readFileSync(require.resolve('./dist/vendor/sculta/sculta.wasm'))));
  const make=(x,y,width,height)=>({...box(width,height,8,x),y,shape:'rectangle',autoFit:true,surface:undefined,
    poly:[[-1,-1],[1,-1],[1,1],[-1,1]].map(([u,v])=>[x+u*width/2,y+v*height/2])});
  const rails=[make(0,0,30,160),make(30.5,0,30,110)];
  assert.deepEqual(seatParts(rails),rails);
  const row=Array.from({length:7},(_,i)=>make((i-3)*27,0,18,20));
  const objects=meshes(build(engine,row).bytes,row.length);
  for(const o of objects){
    const xs=o.v.filter((_,i)=>i%3===0);
    assert.ok(Math.abs((Math.min(...xs)+Math.max(...xs))*500-row[o.id].x)<.001);
  }
  assert.equal(new Set(objects.map(o=>o.v.buffer)).size,row.length);
});

test('Low resolution discs preserve curvature while flat edges and notches survive',()=>{
  const v=require('./dist/vectorize.js');
  const grid=Uint8Array.from({length:240*100},(_,i)=>{
    const x=i%240,y=Math.floor(i/240)-50;
    return Number(Math.hypot(x-30,y)<=10||Math.hypot(x-85,y)<=13||
      (Math.hypot(x-140,y)<=13&&(x<140||Math.abs(y)>3))||
      (Math.abs(x-200)<=12&&Math.abs(y)<=12));
  });
  const items=v.detectParts(grid,240,100).sort((a,b)=>a.bounds.x-b.bounds.x);
  assert.equal(items.length,4);
  for(const o of items.slice(0,2))assert.ok(o.points.length>=12);
  assert.ok(items[2].points.some(p=>Math.abs(p.x-140)<2&&Math.abs(p.y-50)<6));
  assert.equal(items[3].points.length,4);
});

test('Multi-view finishes bind by stable part ID and cannot recolor adjacent or hidden surfaces',async()=>{
  const [{packAssembly},{parseGlb},,{surfaceMesh}]=await modules;
  const {projectProduct}=await import('./dist/product-surface.js');
  const {studioReference}=await import('./dist/grip-product.js');
  const pieces=[box(140,85,50),box(16,16,10,20,-29,'disc'),box(16,16,10,-20,-29,'disc')];
  const mesh=pieces.map((p,i)=>surfaceMesh(p,i,true));
  const {objects}=parseGlb(packAssembly(mesh,['shell','control','other'],mesh));
  const items=[{part:'shell',color:'#567890'},{part:'control',color:'#ff0000',material:'金属'},{part:'other',color:'#444444'}];
  const view=(azimuth,items)=>projectProduct(objects,{product:{items},azimuth,elevation:0},180,150);
  for(const angle of [0,45,90,135,180,225,270,315]){
    const a=view(angle,items);
    const b=view(angle,[items[2],items[0],{part:'control',color:'#0000ff',material:'塑料'}]);
    assert.deepEqual(a.ids,b.ids);
    assert.deepEqual(a.normals,b.normals);
    const x=studioReference(a),y=studioReference(b);
    let changes=0;
    for(let i=0;i<a.ids.length;i++)if([0,1,2].some(c=>x[4*i+c]!==y[4*i+c])){
      assert.equal(a.ids[i],1);
      changes++;
    }
    if(angle===0)assert.ok(changes>0);
    if(angle===180)assert.equal(changes,0);
  }
  assert.throws(()=>view(0,items.slice(1)),/重新生成白模/);
});
test('Contact shadows fade monotonically from a joint without a second rim',async()=>{
  const {studioReference}=await import('./dist/grip-product.js');
  const width=600,height=500,ids=new Int16Array(width*height);
  for(let y=0;y<height;y++)ids.fill(1,y*width+300,(y+1)*width);
  const objects=[0,1].map(()=>({color:[180,180,180]}));
  const pixels=studioReference({width,height,ids,objects,normals:new Float32Array(ids.length*3)});
  const sample=x=>pixels[4*(250*width+x)];
  assert.ok(sample(300)<sample(305));
  for(let x=300;x<309;x++)assert.ok(sample(x)<=sample(x+1));
});
