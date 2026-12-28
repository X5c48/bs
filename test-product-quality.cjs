const test=require('node:test');
const assert=require('node:assert/strict');
const vector=require('./dist/vectorize.js');
const block=require('./dist/block-render.js');
const model=require('./dist/shape-model.js');

function frame(scale,granularity,braced=true){
  const w=1024,h=768,pixels=new Uint8ClampedArray(w*h*4).fill(255);
  function rect(x,y,b,d){
    for(let j=y;j<=y+d;j++)for(let i=x;i<=x+b;i++){
      if(Math.min(j-y,y+d-j,i-x,x+b-i)>5)continue;
      const offset=4*(Math.round(scale*j)*w+Math.round(scale*i));
      pixels.fill(0,offset,offset+3);
    }
  }
  rect(200,160,620,60);
  rect(300,220,60,400);
  rect(660,220,60,400);
  if(braced)rect(270,460,480,44);
  return vector.detectFromImage(pixels,w,h,{granularity,minPixels:87,minArea:511,maxParts:granularity==='coarse'?8:16}).parts;
}
test('相接框架保留两根完整支杆，横梁贯穿交点，空隙不被填实',()=>{
  for(const scale of [1,.7])for(const granularity of ['standard','coarse']){
    const items=frame(scale,granularity);
    assert.equal(items.length,4);
    assert.equal(items.filter(p=>p.frameRole==='支杆'&&p.bounds.height>scale*350).length,2);
    assert.ok(items.some(p=>p.frameRole==='横梁'&&p.bounds.width>scale*420));
    assert.ok(!items.some(p=>vector.pointInPolygon({x:500*scale,y:325*scale},p.points)));
  }
  assert.ok(frame(1,'fine').every(p=>!p.frameRole));
  assert.ok(frame(1,'standard',false).every(p=>!p.frameRole));
});
test('按显示名称精确分配同名部件和嵌件的颜色与材质，保留已有涂装',()=>{
  const parts=['部件 01','嵌件 02','嵌件 03','嵌件 04'].map((name,i)=>({id:String(i),name}));
  const asset={draft:{parts}};
  const finishes=block.partPalette(asset,'部件 01 银色拉丝铝合金、嵌件 02 深灰金属、嵌件 03 红色塑料，白色背景');
  assert.deepEqual(finishes.map(f=>f.color),['#a5adb8','#505865','#cf3030','']);
  assert.deepEqual(finishes.map(f=>f.material),['拉丝铝合金','金属','塑料','']);
  parts[1].color='#112233';
  assert.deepEqual(block.partPalette(asset,'嵌件黑色，嵌件03蓝色，嵌件02红色').map(f=>f.color),['','#112233','#1467d1','#222326']);
});
test('大面积面板贴近主体，内嵌旋钮沿用原深度，锁定主体保持原状',()=>{
  const size={width:860,height:645};
  const parts=[[430,325,650,435],[400,275,482,221],[480,438,51,52]].map(([x,y,width,height],i)=>
    model.createPart('p'+i,'rectangle','部件'+i,{x,y,width,height,angle:0},size));
  parts[0].depth=220;
  const layout=[{role:'body'},{depthLayer:1,parentIndex:0},{depthLayer:1,parentIndex:0}];
  const result=model.harmonizeStructure(parts,layout,size,{fixedPartCount:1});
  assert.deepEqual(result[0],parts[0]);
  assert.equal(result[1].depth,17.6);
  assert.equal(result[2].depth,21.42);
  assert.ok(result[1].z+result[1].depth/2>-110);
});
test('自动装配仅作用于未确认附件的白模，原轮廓、手工位置和锁定件保持不变',async()=>{
  const {seatParts}=await import('./dist/sculta-geometry.js');
  const rect=(x,y,width,height)=>({autoFit:true,x,y,width,height,z:0,depth:50,
    poly:[[-1,-1],[1,-1],[1,1],[-1,1]].map(([dx,dy])=>[x+dx*width/2,y+dy*height/2])});
  const parts=[rect(0,0,200,170),rect(0,-106,110,28),rect(174,0,100,130)];
  const before=structuredClone(parts);
  const result=seatParts(parts);
  assert.equal(result[1].y,-98);
  assert.equal(result[2].x,148);
  assert.deepEqual(parts,before);
  parts[1].autoFit=false;
  parts[2].locked=true;
  assert.deepEqual(seatParts(parts),parts);
});


test('网罩纹理仅落到指定嵌件，保持其他表面及轮廓透明度',async()=>{
  const {draw}=await import('./dist/sculta-geometry.js');
  const parts=[0,1].map(id=>({id,name:'嵌件 0'+(id+1)}));
  const palette=block.partPalette({draft:{parts}},'嵌件 01 深灰金属细孔扬声器网罩、嵌件 02 红色金属旋钮');
  assert.deepEqual(palette.map(f=>f.material),['金属细孔扬声器网罩','金属']);
  const meshes=[0,1].map(id=>{
    const x=id ? .05 : -.05;
    return {id,v:[x-.04,.05,0,x+.04,.05,0,x,-.05,0],n:[0,0,1,0,0,1,0,0,1],idx:[0,1,2]};
  });
  const opts={width:480,height:360,radius:100,azimuth:0,elevation:0,colors:[[80,88,101],[207,48,48]]};
  // 两组都保留金属反射，只改变左侧网罩，避免把金属与默认漆面的差异计作串色。
  const plain=draw(meshes,{...opts,materials:['金属','金属']});
  assert.notDeepEqual(plain,draw(meshes,opts));
  const grille=draw(meshes,{...opts,materials:palette.map(p=>p.material)});
  let holes=0;
  for(let i=0;i<plain.length;i++){
    if(plain[i]===grille[i])continue;
    assert.notEqual(i%4,3);
    assert.ok(Math.floor(i/4)%opts.width<opts.width/2);
    holes++;
  }
  assert.ok(holes>100);
});

test('整机、同类和编号换材质都保留锁定件，重排不改变绑定',()=>{
  const parts=[{id:'a',name:'嵌件 01',locked:true,sampledColor:'#123456'},
    {id:'b',name:'嵌件 02'},{id:'c',name:'嵌件 03',material:'木材'}];
  const asset={draft:{parts},design:{locks:{c:true}}};
  const read=()=>Object.fromEntries(block.partPalette(asset,'整机蓝色，嵌件红色金属，嵌件 01 绿色塑料，嵌件 02 银色钢').map(x=>[x.id,[x.color,x.material]]));
  const before=read();
  assert.deepEqual(before.a,['#123456','']);
  assert.deepEqual(before.c,['','木材']);
  assert.equal(before.b[0],'#a5adb8');
  parts.reverse();
  assert.deepEqual(read(),before);
});
