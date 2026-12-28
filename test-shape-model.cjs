const {test}=require('node:test');
const assert=require('node:assert/strict');
const parts=require('./dist/shape-model.js');
const size={width:640,height:480};

function fixture(){
  return [
    parts.createPart('shade','ellipse','灯罩',{x:300,y:135,width:210,height:115,angle:0},size),
    parts.createPart('base','rectangle','底座',{x:320,y:370,width:235,height:48,angle:0,locked:true},size),
    parts.createPart('stem','rectangle','支架',{x:320,y:238,width:29,height:165,angle:0},size)
  ];
}

test('locked parts cannot change or be deleted, and candidates only change the selected part',()=>{
  const source=fixture();
  assert.throws(()=>parts.updatePart(source,'base',{width:210},size),/锁定/);
  assert.throws(()=>parts.removePart(source,'base'),/锁定/);
  assert.throws(()=>parts.variants(source,'base','width',18,size),/锁定/);
  const list=parts.variants(source,'shade','width',20,size);
  assert.equal(list.length,3);
  for(const item of list){
    assert.deepEqual(item.parts.slice(1),source.slice(1));
    assert.deepEqual(parts.diff(source,item.parts).map(c=>[c.id,c.fields.map(f=>f.key)]),[['shade',['width']]]);
  }
  assert.equal(source[0].width,210);
});

test('a traced polygon can be moved and rotated, and rejects crossing or out of bounds',()=>{
  const stroke=[{x:80,y:80},{x:180,y:80},{x:180,y:180},{x:80,y:180}];
  const part=parts.tracePart('panel','外壳',stroke,size);
  assert.equal(part.shape,'polygon');
  assert.deepEqual(parts.polygon(part),stroke);
  const moved=parts.updatePart([part],'panel',{x:240,angle:90},size)[0];
  assert.deepEqual(parts.diff([part],[moved])[0].fields.map(f=>f.key),['x','angle']);
  assert.throws(()=>parts.updatePart([part],'panel',{x:4},size),/画布/);
  assert.throws(()=>parts.tracePart('cross','相交', [stroke[0],stroke[2],stroke[1],stroke[3]],size),/轮廓/);
});

test('the AI edit mask uses the active part and excludes every neighboring or locked part',()=>{
  const source=fixture();
  const mask=parts.editRegion(source,'shade',size);
  assert.equal(mask.points.length,40);
  assert.equal(mask.protectedAreas.length,2);
  assert.deepEqual(mask.protectedAreas[0][0],{x:202.5/size.width,y:346/size.height});
  assert.throws(()=>parts.editRegion(source,'base',size),/锁定/);
});

test('version lineage freezes the compared geometry independently of later parent edits',()=>{
  const parent={id:'root',name:'台灯',draft:{revision:'r1',parts:fixture()}};
  const lineage=parts.snapshot(parent);
  parent.draft.parts[0].width=260;
  assert.equal(lineage.parts[0].width,210);
  assert.deepEqual([lineage.parentId,lineage.revision],['root','r1']);
});

/* ── 深度维度：三视图推导 + 体块投影（融合自结构空间原型） ── */

test('legacy drafts gain thickness and depth position through normalization',()=>{
  const legacy=[{id:'p1',shape:'rectangle',name:'主体',locked:false,x:320,y:240,width:100,height:150,angle:0}];
  assert.equal(parts.needsNormalize(legacy),true);
  const fixed=parts.normalizeParts(legacy);
  assert.equal(parts.needsNormalize(fixed),false);
  assert.equal(fixed[0].depth,60);           // 默认厚度 = min(w,h)*0.6
  assert.equal(fixed[0].z,0);
  assert.equal(parts.needsNormalize(fixture()),false); // createPart 已带深度
  // depth/z 参与校验、更新与差异
  assert.throws(()=>parts.updatePart(fixed,'p1',{depth:2},size),/厚度/);
  const deeper=parts.updatePart(fixed,'p1',{depth:90,z:-20},size)[0];
  assert.deepEqual(parts.diff(fixed,[deeper])[0].fields.map(f=>f.key),['depth','z']);
  assert.throws(()=>parts.updatePart(fixed,'p1',{depth:'x'},size),/有效/);
});

test('side and top projections derive from outline plus depth without AI generation',()=>{
  const source=fixture(); // 灯罩椭圆、底座(锁定)、支架
  const shade=source[0]; // 灯罩 210×115 → 默认厚度 = min*0.6 = 69
  assert.equal(shade.depth,69);
  assert.deepEqual(parts.sideRect(shade),{x:shade.z-34.5,y:135-57.5,width:69,height:115});
  assert.deepEqual(parts.topRect(shade),{x:300-105,y:shade.z-34.5,width:210,height:69});
  const span=parts.depthSpan(source);
  assert.ok(span.min<=Math.min(...source.map(p=>p.z))&&span.max>=Math.max(...source.map(p=>p.z)));
  // 厚度也进入规则推敲候选
  const list=parts.variants(source,'stem','depth',20,size);
  assert.equal(list.length,3);
  assert.ok(list.every(item=>parts.diff(source,item.parts)[0].fields[0].key==='depth'));
});

test('体块是轮廓挤出的棱柱：随轮廓形状、随角度保持同一物体、含旋转的三视图一致',()=>{
  const part=parts.createPart('body','rectangle','主体',{x:320,y:240,width:120,height:160,depth:80,angle:0},size);
  // 正视平视(az=0,el=0)：只看到前盖面（侧壁法线 z=0，被剔除）
  const level=parts.blockFaces(part,0,0);
  assert.deepEqual(level.map(f=>f.id),['front']);
  assert.equal(level[0].points.length,4,'矩形前盖应为 4 点轮廓');
  // 略俯视：顶边侧壁 + 前盖，远→近
  const level2=parts.blockFaces(part,0,0.35);
  assert.ok(level2.some(f=>f.id==='front')&&level2.some(f=>f.id.startsWith('wall-')),
    level2.map(f=>f.id).join(','));
  assert.ok(level2.every(f=>f.shade>=0.3&&f.shade<=1));
  // 俯仰翻转：俯视看到顶边侧壁，仰视看到底边侧壁；后盖在两个方向上都不可见
  const down=parts.blockFaces(part,0,0.6), up=parts.blockFaces(part,0,-0.6);
  assert.ok(down.some(f=>f.id.startsWith('wall-')));
  assert.ok(up.some(f=>f.id.startsWith('wall-')));
  assert.ok(!up.some(f=>f.id==='back')&&!down.some(f=>f.id==='back'),'后盖朝向相机背面，始终不可见');
  // 轮廓形状进入体块：三角描线部件 → 前盖 3 点、侧壁 3 面
  const tri=parts.createPart('tri','polygon','三角',{x:320,y:240,width:100,height:100,depth:40,angle:0,
    points:[{x:0,y:-.5},{x:.5,y:.5},{x:-.5,y:.5}]},size);
  const triFaces=parts.blockFaces(tri,0,0);
  assert.equal(triFaces[0].points.length,3,'三角部件的前盖必须是 3 点，而不是包围盒 4 点');
  assert.ok(triFaces.length===1,'平视只看到前盖');
  // 角度改变后三视图仍与体块同源：侧视高度=轮廓旋转后高度、俯视宽度=轮廓旋转后宽度
  const rotated=parts.createPart('rot','rectangle','旋转主体',{x:320,y:240,width:120,height:60,depth:50,angle:90},size);
  const box=parts.outlineBounds(rotated);
  assert.equal(Math.round(box.width),60);
  assert.equal(Math.round(box.height),120);
  assert.deepEqual(parts.sideRect(rotated),{x:rotated.z-25,y:box.y,width:50,height:box.height});
  assert.deepEqual(parts.topRect(rotated),{x:box.x,y:rotated.z-25,width:box.width,height:50});
  // 投影点为有限数值，且中心深度随方位角变化（画家算法排序用）
  for(const face of down) for(const p of face.points){
    assert.ok(Number.isFinite(p.x)&&Number.isFinite(p.y));
  }
  assert.notEqual(parts.blockDepth(part,0),parts.blockDepth(part,1.2));
});



test('moveNode：合法移动只改目标节点，入参不被修改',()=>{
  const hex=[{x:0,y:-.5},{x:.5,y:-.25},{x:.5,y:.25},{x:0,y:.5},{x:-.5,y:.25},{x:-.5,y:-.25}];
  const part=parts.createPart('p','polygon','六边形',{x:300,y:300,width:200,height:200,angle:0,points:hex},size);
  const moved=parts.moveNode(part,0,{x:0,y:-.3});
  assert.equal(moved.ok,true);
  assert.deepEqual(moved.part.points[0],{x:0,y:-.3});
  moved.part.points.slice(1).forEach((point,index)=>assert.deepEqual(point,part.points[index+1]));
  assert.deepEqual(part.points[0],hex[0]);
  // 拖出包围盒的坐标被钳回边界（用「房子」五边形拖一个角到边界，形状仍合法）
  const house=[{x:0,y:-.5},{x:.5,y:0},{x:.35,y:.5},{x:-.35,y:.5},{x:-.5,y:0}];
  const tent=parts.createPart('t','polygon','房子',{x:300,y:300,width:200,height:200,angle:0,points:house},size);
  const clamped=parts.moveNode(tent,3,{x:-9,y:9});
  assert.equal(clamped.ok,true,'钳回边界后应保持合法');
  assert.deepEqual(clamped.part.points[3],{x:-.5,y:.5});
});

test('moveNode：自交时拒绝（自动回退），锁定与非描线部件报错',()=>{
  // U 形凹多边形：把内凹角拖到另一条腿上必然自交
  const u=[{x:-.5,y:-.5},{x:.5,y:-.5},{x:.5,y:.5},{x:.1,y:.5},
    {x:.1,y:0},{x:-.1,y:0},{x:-.1,y:.5},{x:-.5,y:.5}];
  const part=parts.createPart('u','polygon','U 形',{x:300,y:300,width:200,height:200,angle:0,points:u},size);
  let crossed=0,okCount=0;
  const reasons=new Set();
  for(let y=-.5;y<=.5;y+=.1){
    for(let x=-.5;x<=.5;x+=.1){
      const result=parts.moveNode(part,4,{x,y});
      if(!result.ok){ reasons.add(result.reason); if(result.reason==='crossing') crossed++; }
      else okCount++;
    }
  }
  assert.ok(crossed>0,'凹多边形拖节点必须触发自交防护：crossing '+crossed+'，失败原因 '+[...reasons].join('/'));
  assert.ok(okCount>0,'也要保留一批合法位置');
  // 锁定部件不许拖节点
  const locked={...part,locked:true};
  assert.throws(()=>parts.moveNode(locked,0,{x:0,y:0}),/已锁定/);
  // 矩形部件没有节点
  const box=parts.createPart('b','rectangle','矩形',{x:300,y:300,width:80,height:80,depth:20,angle:0},size);
  assert.throws(()=>parts.moveNode(box,0,{x:0,y:0}),/只有描线部件/);
});

test('updatePart 支持描线部件更新 points 并做合法性校验',()=>{
  const square=[{x:-.5,y:-.5},{x:.5,y:-.5},{x:.5,y:.5},{x:-.5,y:.5}];
  const part=parts.createPart('s','polygon','方块',{x:300,y:300,width:160,height:160,angle:0,points:square},size);
  const next=parts.updatePart([part],'s',{points:[{x:-.4,y:-.5},{x:.5,y:-.5},{x:.5,y:.5},{x:-.5,y:.5}]},size)[0];
  assert.deepEqual(next.points[0],{x:-.4,y:-.5});
  // 越界坐标会被 validate 拒绝（轮廓超出画布）
  assert.throws(()=>parts.updatePart([part],'s',{points:[{x:-9,y:-.5},{x:.5,y:-.5},{x:.5,y:.5},{x:-.5,y:.5}]},size),/超出画布/);
});

test('splitting a curved segment preserves its shape and independent handles survive later edits',()=>{
  const part=parts.tracePart('panel','面板',[{x:80,y:80},{x:180,y:80},{x:180,y:180},{x:80,y:180}],size);
  const smooth=parts.editNode(part,0,'out',{x:-.25,y:-.45}).part;
  assert.deepEqual(smooth.points[0].in,{x:-.75,y:-.55});
  const asymmetric=parts.editNode(smooth,0,'in',{x:-.52,y:-.35},true).part;
  assert.deepEqual(asymmetric.points[0].out,smooth.points[0].out);
  const before=parts.polygon(asymmetric);
  const split=parts.editNode(asymmetric,0,'insert',.5).part;
  const after=parts.polygon(split);
  assert.equal(split.points.length,5);
  for(const p of before) assert.ok(after.some(q=>Math.hypot(q.x-p.x,q.y-p.y)<.001));
  assert.equal(parts.editNode(split,1,'delete').part.points.length,4);
  const locked={...part,id:'locked',locked:true};
  assert.throws(()=>parts.updatePart([part,locked],part.id,{width:110},size),/共用/);
  const triangle=parts.editNode(part,0,'delete').part;
  assert.equal(parts.editNode(triangle,0,'delete').ok,false);
});

test('局部帧族谱记录节点参数差，父稿保持原值',()=>{
  const lamp=parts.tracePart('shade','灯罩',[{x:80,y:80},{x:200,y:80},{x:180,y:140},{x:80,y:140}],size);
  const next=parts.moveNode(lamp,1,{x:.45,y:-.35}).part;
  const change=parts.diff([lamp],[next]);
  assert.equal(change.length,1);
  assert.match(change[0].fields[0].label,/节点 2/);
  assert.notEqual(change[0].fields[0].before,change[0].fields[0].after);
  assert.deepEqual(lamp.points[1],{x:.5,y:-.5});
});

/* ── 细长部件（秒针/指针）：描线、校验与显示保障 ── */

test('细长描线部件（4×80 秒针）可以创建、更新并保持轮廓可见',()=>{
  const big={width:800,height:600};
  // 去程 + 回程两条近似平行边（用户沿表针两侧描画的真实笔迹）
  const stroke=[];
  const x0=400,y0=100,x1=404,y1=180;
  for(let i=0;i<=40;i++) stroke.push({x:x0+(x1-x0)*i/40,y:y0+(y1-y0)*i/40});
  for(let i=40;i>=0;i--) stroke.push({x:x0+3.5+(x1-x0-3.5)*i/40,y:y0+(y1-y0)*i/40});
  stroke.push({x:x0,y:y0});
  const part=parts.tracePart('second-hand','秒针',stroke,big);
  assert.equal(part.shape,'polygon');
  assert.ok(part.width>=3&&part.height>=80,'细针宽度 ≥3、长度保留：'+part.width+'×'+part.height);
  const outline=parts.polygon(part);
  assert.ok(outline.length>=3,'轮廓至少 3 点，SVG polygon 才会渲染');
  assert.ok(outline.every(({x,y})=>Number.isFinite(x)&&Number.isFinite(y)));
  // 旋转后轮廓仍闭合可见，且深度投影可用
  const rotated=parts.updatePart([part],'second-hand',{angle:60},big)[0];
  assert.equal(parts.polygon(rotated).length,outline.length);
  assert.ok(parts.blockFaces(rotated,0,0).length>=1,'细针也有可投影的体块面');
  // 低于 3px 仍然拒绝
  assert.throws(()=>parts.updatePart([part],'second-hand',{width:2,height:60},big),/至少为 3/);
});

/* ── 规整化：手绘轮廓吸附标准几何，节点仍可编辑 ── */

const canvas={width:800,height:600};
function polygonPart(points,name='部件'){
  return parts.createPart('reg','polygon',name,{x:400,y:300,width:200,height:200,angle:0,depth:24,z:0,points},canvas);
}

test('规整化·接近圆：识别为圆并吸附，产物仍是可拖节点',()=>{
  const jitter=Array.from({length:20},(_,i)=>{const t=i/20*Math.PI*2,r=.5+(i%3?0:.035);return{x:r*Math.cos(t),y:r*Math.sin(t)};});
  const part=polygonPart(jitter,'表盘');
  const info=parts.describeOutline(part);
  assert.equal(info.suggestion.target,'circle');
  assert.ok(info.suggestion.score>.5,'匹配度 '+info.suggestion.score);
  const result=parts.regularize(part,canvas);
  assert.equal(result.ok,true);
  assert.equal(result.target,'circle');
  assert.equal(result.part.shape,'polygon','规整后必须是 polygon，节点才可拖');
  assert.equal(result.part.points.length,16);
  assert.equal(result.part.name,'表盘','名称保留');
  // 圆：宽高应几乎相等
  assert.ok(Math.abs(result.part.width-result.part.height)<1);
});

test('规整化·椭圆与矩形：各按特征吸附',()=>{
  const ellipse=Array.from({length:24},(_,i)=>{const t=i/24*Math.PI*2;return{x:.5*Math.cos(t),y:.25*Math.sin(t)};});
  const oval=polygonPart(ellipse);
  assert.equal(parts.describeOutline(oval).suggestion.target,'ellipse');
  assert.equal(parts.regularize(oval,canvas).target,'ellipse');

  const box=[{x:-.5,y:-.5},{x:.5,y:-.5},{x:.5,y:.5},{x:-.5,y:.5}];
  const rect=polygonPart(box);
  assert.equal(parts.describeOutline(rect).suggestion.target,'rectangle');
  const result=parts.regularize(rect,canvas);
  assert.equal(result.part.points.length,4);
});

test('规整化·自由形不强掰，可手动指定标准形',()=>{
  const star=Array.from({length:10},(_,i)=>{const t=i/10*Math.PI*2,r=i%2?.22:.5;return{x:r*Math.cos(t),y:r*Math.sin(t)};});
  const part=polygonPart(star,'星形挂件');
  const auto=parts.regularize(part,canvas);
  assert.equal(auto.ok,false);
  assert.equal(auto.reason,'freeform');
  assert.match(auto.message,/自由造型/);
  // 用户仍可显式要求圆角矩形
  const forced=parts.regularize(part,canvas,{target:'rounded'});
  assert.equal(forced.ok,true);
  assert.equal(forced.part.points.length,12,'圆角矩形 12 个可拖节点');
});

test('规整化·锁定拒绝、越界自动收进画布、角度归零',()=>{
  const jitter=Array.from({length:20},(_,i)=>{const t=i/20*Math.PI*2;return{x:.5*Math.cos(t),y:.5*Math.sin(t)};});
  const part=polygonPart(jitter);
  assert.throws(()=>parts.regularize({...part,locked:true},canvas),/已锁定/);
  // 旋转 30° 的大部件：规整后角度烘焙进点集
  const rotated={...part,angle:30,width:700,height:700};
  const result=parts.regularize(rotated,canvas);
  assert.equal(result.part.angle,0);
  const outline=parts.polygon(result.part);
  assert.ok(outline.every(({x,y})=>x>=-.01&&y>=-.01&&x<=canvas.width+.01&&y<=canvas.height+.01),'轮廓必须回到画布内');
});

test('规整化·保持可编辑：规整后拖节点仍生效',()=>{
  const jitter=Array.from({length:20},(_,i)=>{const t=i/20*Math.PI*2,r=.5+(i%2?.02:-.02);return{x:r*Math.cos(t),y:r*Math.sin(t)};});
  const part=polygonPart(jitter);
  const tidy=parts.regularize(part,canvas).part;
  const edited=parts.editNode(tidy,0,'point',{x:tidy.points[0].x*.88,y:tidy.points[0].y*.88});
  assert.equal(edited.ok,true,'规整后的节点必须能被拖动');
  assert.notEqual(edited.part.points[0].x,tidy.points[0].x);
});

test('规整化·复合矩形：手绘阶梯/L形轮廓自动拉直正交边，保留拐角特征而非压成单一矩形',()=>{
  // 模拟手绘歪斜的 L 形车身（带中间抖动点与轻微倾斜）
  const lShape=[
    {x:-.49,y:-.48},{x:-.12,y:-.50},{x:-.10,y:-.04},{x:.18,y:-.02},
    {x:.50,y:-.05},{x:.48,y:.49},{x:.02,y:.50},{x:-.50,y:.47}
  ];
  const part=polygonPart(lShape,'车身');
  const info=parts.describeOutline(part);
  assert.equal(info.suggestion.target,'compound','应识别为复合矩形');
  assert.ok(info.suggestion.score>=.75,'复合矩形匹配度 '+info.suggestion.score);
  const result=parts.regularize(part,canvas);
  assert.equal(result.ok,true);
  assert.equal(result.target,'compound');
  assert.equal(result.part.points.length,6,'L 形复合矩形应精简为 6 个精准正交顶点');
  const world=parts.polygon(result.part);
  // 每条边都应是严格水平或竖直
  for(let i=0;i<world.length;i++){
    const a=world[i],b=world[(i+1)%world.length];
    const horizontal=Math.abs(a.y-b.y)<1.5, vertical=Math.abs(a.x-b.x)<1.5;
    assert.ok(horizontal||vertical,'边 '+i+' 应正交：'+JSON.stringify([a,b]));
  }
});

test('规整化·平滑曲线：将手绘锯齿轮廓拟合为带可调贝塞尔手柄的完整平滑曲线',()=>{
  const organic=Array.from({length:24},(_,i)=>{
    const t=i/24*Math.PI*2;
    const r=.42+.08*Math.cos(2*t)+(i%2?.015:-.015);
    return {x:r*Math.cos(t),y:r*Math.sin(t)*.8};
  });
  const part=polygonPart(organic,'流线车身');
  const res=parts.regularize(part,canvas,{target:'curve'});
  assert.equal(res.ok,true);
  assert.equal(res.target,'curve');
  assert.ok(res.part.points.length>=6&&res.part.points.length<=20,'节点数应精简且完整：'+res.part.points.length);
  const withHandles=res.part.points.filter(p=>p.in&&p.out&&(p.in.x!==p.x||p.in.y!==p.y||p.out.x!==p.x||p.out.y!==p.y));
  assert.ok(withHandles.length>=4,'平滑节点必须生成可拖动的贝塞尔曲线手柄');
});

test('复杂造型 3D 装配（harmonizeStructure）：多层级前表面内嵌、宽底座比例协调与左右对称同深',()=>{
  const sz={width:1024,height:768};
  // 1) 相机：机身 + 顶部快门 + 一级前凸镜头筒 + 二级内嵌镜片
  const body=parts.createPart('body','rectangle','主体',{x:512,y:400,width:380,height:210,angle:0},sz);
  const shutter=parts.createPart('shutter','rectangle','上部',{x:620,y:276,width:56,height:34,angle:0},sz);
  const lens=parts.createPart('lens','ellipse','镜头',{x:512,y:405,width:140,height:140,angle:0},sz);
  const glass=parts.createPart('glass','ellipse','镜片',{x:512,y:405,width:76,height:76,angle:0},sz);
  const cam=parts.harmonizeStructure([body,shutter,lens,glass],[
    {role:'body',proportionClass:'body',depthLayer:0,parentIndex:-1},
    {role:'top',proportionClass:'protrusion',depthLayer:0,parentIndex:-1,attachTo:0},
    {role:'inset',proportionClass:'inset',depthLayer:1,parentIndex:0},
    {role:'inset',proportionClass:'inset',depthLayer:2,parentIndex:2}
  ],sz);
  const [cBody,cShutter,cLens,cGlass]=cam;
  assert.ok(cBody.depth>=120,'机身应具备充沛立体厚度：'+cBody.depth);
  assert.ok(cLens.z<cBody.z,'一级内嵌镜头必须位于机身前表面（-z 方向），而非背面');
  assert.ok(cLens.z+cLens.depth/2>cBody.z-cBody.depth/2,'镜头后端须咬合入机身前表面，杜绝旋转悬空');
  assert.ok(cGlass.z<cLens.z,'二级内嵌镜片必须位于镜头前端（-z 方向）');
  assert.ok(cGlass.z+cGlass.depth/2>cLens.z-cLens.depth/2,'镜片后端须咬合入镜头前表面');
  assert.ok(cShutter.z===0&&cShutter.depth>=16,'顶部快门居中于主壳体 Z 轴且厚度协调');

  // 2) 台灯：宽灯罩 + 细长灯臂 + 宽扁底座（底座不得被压成纸片）
  const shade=parts.createPart('shade','rectangle','灯罩',{x:512,y:235,width:416,height:170,angle:0},sz);
  const arm=parts.createPart('arm','rectangle','灯臂',{x:512,y:438,width:22,height:210,angle:0},sz);
  const base=parts.createPart('base','rectangle','底座',{x:512,y:589,width:304,height:62,angle:0},sz);
  const lamp=parts.harmonizeStructure([shade,arm,base],[
    {role:'top',proportionClass:'canopy',depthLayer:0,parentIndex:-1},
    {role:'part',proportionClass:'stem',depthLayer:0,parentIndex:-1,attachTo:0},
    {role:'support',proportionClass:'plinth',depthLayer:0,parentIndex:-1,attachTo:1}
  ],sz);
  assert.ok(lamp[2].depth>=lamp[0].depth*0.65,'宽底座深度应与整体宽度/灯罩协调，而非按极小高度压成纸片：'+lamp[2].depth);
  assert.ok(lamp[1].depth>=18&&lamp[1].depth<=lamp[0].depth*0.55,'细灯臂深度接近自身截面宽度：'+lamp[1].depth);

  // 3) 左右对称耳罩强制同步厚度与 Z 深度
  const leftCup=parts.createPart('L','ellipse','左耳罩',{x:340,y:440,width:96,height:140,angle:0},sz);
  const rightCup=parts.createPart('R','ellipse','右耳罩',{x:684,y:440,width:92,height:132,angle:0},sz);
  const head=parts.harmonizeStructure([leftCup,rightCup],[
    {role:'body',proportionClass:'body',depthLayer:0,parentIndex:-1,symmetricPair:1},
    {role:'part',proportionClass:'part',depthLayer:0,parentIndex:-1,symmetricPair:0}
  ],sz);
  assert.equal(head[0].depth,head[1].depth,'左右对称件厚度必须一致');
  assert.equal(head[0].z,head[1].z,'左右对称件 Z 深度必须一致');

  // 4) 多视角面片排序一致性（shape-peek 与 block-render）：正视与斜视下，内嵌层永远位于机身前表面之上
  const peek=require('./dist/shape-peek.js');
  const blockRender=require('./dist/block-render.js');
  for(const [az,el] of [[0,0],[0.45,0.3],[-0.45,0.25]]){
    const geo=peek.layout(cam,parts,{az,el});
    assert.ok(geo&&geo.faces.length>0);
    const bodyFrontIdx=geo.faces.findIndex(f=>f.part.id==='body'&&f.face.id==='front');
    const lensFrontIdx=geo.faces.findIndex(f=>f.part.id==='lens'&&f.face.id==='front');
    const glassFrontIdx=geo.faces.findIndex(f=>f.part.id==='glass'&&f.face.id==='front');
    assert.ok(bodyFrontIdx>=0&&lensFrontIdx>bodyFrontIdx&&glassFrontIdx>lensFrontIdx,
      `az=${az} el=${el} 面片绘制顺序应为 body(${bodyFrontIdx}) < lens(${lensFrontIdx}) < glass(${glassFrontIdx})`);
  }
  const br=blockRender.projectParts(cam,30,18,512,512);
  const bBody=br.faces.findIndex(f=>f.partId==='body'&&f.id==='front');
  const bLens=br.faces.findIndex(f=>f.partId==='lens'&&f.id==='front');
  const bGlass=br.faces.findIndex(f=>f.partId==='glass'&&f.id==='front');
  assert.ok(bBody>=0&&bLens>bBody&&bGlass>bLens,'block-render 多视角面片顺序应与 shape-peek 一致');

  // 5) 部分重叠部件（overlapParentIndex）自动前移错层，消除共面 Z-fighting
  const car=parts.createPart('car','rectangle','车身',{x:500,y:400,width:420,height:160,angle:0},sz);
  const wheel=parts.createPart('wheel','ellipse','前轮',{x:360,y:470,width:96,height:96,angle:0},sz);
  const carAsm=parts.harmonizeStructure([car,wheel],[
    {role:'body',proportionClass:'body',depthLayer:0,parentIndex:-1,overlapParentIndex:-1},
    {role:'part',proportionClass:'part',depthLayer:0,parentIndex:-1,overlapParentIndex:0}
  ],sz);
  assert.ok(carAsm[1].z<carAsm[0].z,'部分重叠部件应相对父体前移错层（-z），避免共面闪烁');
  assert.equal(carAsm[1].parentId,'car');
});

/* ── 交互式部件纠偏：画线切分（splitPart）与多选合并（mergeParts）── */

test('splitPart：垂直/斜向切分部件并保留厚度与 Z 深度，锁定或未穿过时拒绝',()=>{
  const sz={width:800,height:600};
  const body=parts.createPart('body','rectangle','机身',{x:400,y:300,width:200,height:120,depth:60,z:-10,angle:0},sz);
  // 垂直平分
  const [p1,p2]=parts.splitPart(body,{x:400,y:200},{x:400,y:400},['b-1','b-2'],sz);
  assert.equal(p1.id,'b-1');
  assert.equal(p2.id,'b-2');
  assert.equal(p1.name,'机身-1');
  assert.equal(p2.name,'机身-2');
  assert.equal(p1.depth,60);
  assert.equal(p2.z,-10);
  assert.ok(Math.abs(p1.width-100)<1&&Math.abs(p2.width-100)<1,'平分后两半宽度应各为 100px');
  assert.ok(Math.abs(p1.x-p2.x-100)<1||Math.abs(p2.x-p1.x-100)<1);
  // 斜向切分
  const [d1,d2]=parts.splitPart(body,{x:280,y:220},{x:520,y:380},['d-1','d-2'],sz);
  assert.equal(d1.shape,'polygon');
  assert.equal(d2.shape,'polygon');
  assert.ok(parts.polygon(d1).length>=3&&parts.polygon(d2).length>=3);
  // 锁定拒绝
  assert.throws(()=>parts.splitPart({...body,locked:true},{x:400,y:200},{x:400,y:400},['x','y'],sz),/已锁定/);
  // 未穿过部件拒绝
  assert.throws(()=>parts.splitPart(body,{x:50,y:50},{x:50,y:500},['x','y'],sz),/未穿过部件内部/);
  assert.throws(()=>parts.splitPart(body,{x:150,y:300},{x:250,y:300},['x','y'],sz),/未穿过部件内部/);
  assert.throws(()=>parts.splitPart(body,{x:180,y:300},{x:400,y:300},['x','y'],sz),/未穿过部件内部/);
});

test('mergeParts：重叠/相邻部件合并为单轮廓，分离部件走凸包兜底，锁定项拒绝',()=>{
  const sz={width:800,height:600};
  const a=parts.createPart('a','rectangle','底座',{x:300,y:300,width:120,height:80,depth:40,z:0,angle:0},sz);
  const b=parts.createPart('b','rectangle','侧翼',{x:380,y:300,width:100,height:80,depth:50,z:-10,angle:0},sz);
  const c=parts.createPart('c','ellipse','远端装饰',{x:620,y:300,width:60,height:60,depth:20,z:0,angle:0},sz);
  // 重叠合并
  const res=parts.mergeParts([a,b,c],['a','b'],'merged-ab',sz);
  assert.equal(res.parts.length,2,'合并 2 个部件后列表总数应减少 1');
  assert.equal(res.merged.id,'merged-ab');
  assert.equal(res.merged.name,'底座');
  assert.equal(res.merged.depth,50,'合并后厚度取最大值');
  assert.equal(res.merged.z,-5,'合并后 Z 取均值');
  assert.ok(res.merged.width>=160&&res.merged.width<=205,'合并宽度应覆盖两矩形并集');
  // 远距离分离部件：自动回落凸包不报错
  const sep=parts.mergeParts([a,c],['a','c'],'merged-ac',sz);
  assert.equal(sep.parts.length,1);
  assert.ok(sep.merged.width>350,'凸包合并应覆盖两分离部件跨度');
  // 锁定拒绝 & 少于 2 个拒绝
  assert.throws(()=>parts.mergeParts([{...a,locked:true},b],['a','b'],'m',sz),/已锁定/);
  assert.throws(()=>parts.mergeParts([a],['a'],'m',sz),/至少选中 2 个/);
});

test('tracePart(preSimplified) 保留大画布上小型闭环的最后一个独立节点',()=>{
  const size={width:4096,height:4096};
  const ring=Array.from({length:16},(_,i)=>{
    const t=i*Math.PI/8;
    return {x:120+10*Math.cos(t),y:100+10*Math.sin(t)};
  });
  for(const stroke of [ring,[...ring,ring[0]]]){
    const traced=parts.tracePart('lens','镜片',stroke,size,{preSimplified:true});
    const outline=parts.polygon(traced);
    assert.equal(outline.length,ring.length);
    assert.ok(outline.every((p,i)=>Math.hypot(p.x-ring[i].x,p.y-ring[i].y)<.01));
  }
});

test('自动规整保护整个轮廓，手动圆化仍可应用',()=>{
  const size={width:512,height:512};
  const diamond=parts.tracePart('diamond','菱形饰件',[
    {x:108,y:96},{x:96,y:108},{x:84,y:96},{x:96,y:84}
  ],size,{preSimplified:true});
  assert.equal(parts.regularize(diamond,size,{preserveOutline:true}).ok,false);
  const manual=parts.regularize(diamond,size,{target:'circle'});
  assert.ok(manual.ok&&manual.target==='circle');

  const ring=Array.from({length:32},(_,i)=>{
    const t=i*Math.PI/16;
    return {x:120+24*Math.cos(t),y:100+24*Math.sin(t)};
  });
  const circle=parts.tracePart('circle','圆形镜片',ring,size,{preSimplified:true});
  const automatic=parts.regularize(circle,size,{preserveOutline:true});
  assert.ok(automatic.ok&&automatic.target==='circle');
});

test('自动规整保留圆角盒已有的较小倒角',()=>{
  const size={width:360,height:280};
  const corners=[[91,81,Math.PI],[269,81,-Math.PI/2],[269,199,0],[91,199,Math.PI/2]];
  const ring=corners.flatMap(([x,y,angle])=>Array.from({length:4},(_,i)=>{
    const t=angle+i*Math.PI/6;
    return {x:x+16*Math.cos(t),y:y+16*Math.sin(t)};
  }));
  const box=parts.tracePart('box','小倒角盒',ring,size,{preSimplified:true});
  assert.equal(parts.regularize(box,size).target,'rounded');
  assert.equal(parts.regularize(box,size,{preserveOutline:true}).ok,false);
});

test('tracePart(preSimplified) 跳过二次简化保留共边精度，harmonizeStructure 限制极薄装饰条 3D 深度',()=>{
  const sz={width:1024,height:768};
  // 8 顶点圆角轮廓：preSimplified=true 应完整保留全部 8 个预简化节点，避免二次开放折线简化破坏共边
  const ring=[
    {x:220,y:100},{x:580,y:100},{x:600,y:112},{x:600,y:210},
    {x:580,y:222},{x:220,y:222},{x:200,y:210},{x:200,y:112}
  ];
  const traced=parts.tracePart('p-pre','预简化壳体',ring,sz,{preSimplified:true});
  assert.equal(traced.points.length,ring.length,'preSimplified=true 应原样采纳合法闭合轮廓节点');

  // 极薄装饰条（width=240, height=16, 面积 < body 8% 且 h < w*0.12）即使位于顶部，也不应被按 canopy 拉出整机大深度
  const body=parts.createPart('body','rectangle','主体',{x:512,y:360,width:420,height:240,angle:0},sz);
  const thinStrip=parts.createPart('strip','rectangle','顶边薄条',{x:512,y:232,width:240,height:16,angle:0},sz);
  const asm=parts.harmonizeStructure([body,thinStrip],[
    {role:'body',proportionClass:'body',depthLayer:0,parentIndex:-1},
    {role:'top',proportionClass:'canopy',depthLayer:0,parentIndex:-1}
  ],sz);
  assert.ok(asm[1].depth<=asm[0].depth*0.55,'极薄装饰条深度应受控，不应拉出整机大深度：'+asm[1].depth+' vs body '+asm[0].depth);
});

test('建议态部件：锁定或主动编辑自动转为 confirmed=true，拆合产出直接确认',()=>{
  const sz={width:800,height:600};
  const s1=parts.createPart('s1','rectangle','建议件1',{x:280,y:300,width:140,height:90,angle:0,confirmed:false},sz);
  const s2=parts.createPart('s2','rectangle','建议件2',{x:420,y:300,width:140,height:90,angle:0,confirmed:false},sz);
  assert.equal(s1.confirmed,false,'显式建议态保留 confirmed=false');
  // 解锁不误确认；锁定立即确认
  const stillSuggested=parts.updatePart([s1],s1.id,{locked:false},sz)[0];
  assert.equal(stillSuggested.confirmed,false);
  const lockedConfirmed=parts.updatePart([s1],s1.id,{locked:true},sz)[0];
  assert.equal(lockedConfirmed.confirmed,true,'锁定即确认');
  // 主动编辑位置/改名即确认
  const movedConfirmed=parts.updatePart([s1],s1.id,{x:290},sz)[0];
  assert.equal(movedConfirmed.confirmed,true,'拖动位置即确认');
  const renamedConfirmed=parts.updatePart([s1],s1.id,{name:'主壳体'},sz)[0];
  assert.equal(renamedConfirmed.confirmed,true,'改名即确认');
  // 切分与合并产出默认已确认（无 confirmed:false）
  const [pA,pB]=parts.splitPart(s1,{x:280,y:200},{x:280,y:400},['sa','sb'],sz);
  assert.notEqual(pA.confirmed,false);
  assert.notEqual(pB.confirmed,false);
  const merged=parts.mergeParts([s1,s2],['s1','s2'],'sm',sz).merged;
  assert.notEqual(merged.confirmed,false);
});
