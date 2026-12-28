const test=require('node:test'),assert=require('node:assert/strict');
const fixtures=require('./tools/studio-fixtures.cjs');
const base={x:0,y:0,z:0,width:100,height:100,depth:14,angle:0,wall:19};
test('通孔在正面和斜面透出背景，遮挡按深度处理',async()=>{
  const {surfaceMesh}=await import('./dist/studio-surfaces.js');
  const {draw}=await import('./dist/sculta-geometry.js');
  for(const surface of ['ring','frame']){
    const ring=surfaceMesh({...base,surface},0);
    const rear=surfaceMesh({...base,surface:'disc',z:21},1);
    for(const azimuth of [0,-29,33]){
      const opts={width:160,height:160,radius:65,azimuth,elevation:16,colors:[[215,20,20],[20,20,215]]};
      const center=4*(80*160+80);
      const alone=draw([ring],opts);
      assert.equal(alone[center+3],0);
      const both=draw([rear,ring],opts);
      assert.ok(both[center+2]>both[center]);
      assert.deepEqual(both,draw([ring,rear],opts));
      assert.ok(alone.some((v,i)=>i%4===3&&v===255));
    }
  }
});
test('五款样件曲面坐标、法线与三角形索引有效',async()=>{
  const {surfaceMesh}=await import('./dist/studio-surfaces.js');
  for(const {parts} of Object.values(fixtures)){
    assert.ok(parts.length<=24);
    for(const part of parts){
      const {v,n,idx}=surfaceMesh(part,0);
      assert.equal(v.length,n.length);
      assert.ok(v.every(Number.isFinite));
      assert.ok(idx.length&&idx.length%3===0&&idx.every(i=>i>=0&&i<v.length/3));
      for(let i=0;i<n.length;i+=3)assert.ok(Math.abs(Math.hypot(n[i],n[i+1],n[i+2])-1)<1e-5);
    }
  }
});

test('侧视与俯视按投影范围取景，拾取与画面一致',async()=>{
  const {surfaceMesh}=await import('./dist/studio-surfaces.js');
  const {draw}=await import('./dist/sculta-geometry.js');
  const mesh=surfaceMesh({...base,surface:'case',width:400,x:24},0);
  for(const [azimuth,elevation] of [[90,0],[270,0],[0,85],[32,18]]){
    const pickIds=new Int16Array(320*240);
    const data=draw([mesh],{width:320,height:240,radius:260,azimuth,elevation,fitView:true,pickIds});
    let x0=320,x1=0,y0=240,y1=0;
    for(let i=0;i<pickIds.length;i++){
      assert.equal(data[i*4+3]>0,pickIds[i]===0);
      if(pickIds[i]<0)continue;
      const x=i%320,y=Math.floor(i/320);
      x0=Math.min(x0,x);x1=Math.max(x1,x);y0=Math.min(y0,y);y1=Math.max(y1,y);
    }
    assert.ok(Math.abs(x0+x1-319)<=2&&Math.abs(y0+y1-239)<=2);
    assert.ok(Math.abs(Math.max((x1-x0+1)/320,(y1-y0+1)/240)-.8)<.02);
  }
});
