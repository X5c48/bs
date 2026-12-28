'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vectorize=require('./dist/vectorize.js');
const rules=require('./dist/sketch-rules.js');

const W=240,H=200;
const blank=()=>({grid:new Uint8Array(W*H),w:W,h:H});
function ellipse(ctx,cx,cy,rx,ry){
  for(let y=0;y<H;y++)for(let x=0;x<W;x++){
    const dx=(x-cx)/rx,dy=(y-cy)/ry;
    if(dx*dx+dy*dy<=1) ctx.grid[y*W+x]=1;
  }
}
function rect(ctx,x0,y0,x1,y1){
  for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++) ctx.grid[y*W+x]=1;
}

test('binarize：暗像素成线、白底与透明都算背景',()=>{
  const rgba=new Uint8ClampedArray([
    255,255,255,255,   // 白
    10,10,10,255,      // 近黑
    150,150,150,255,   // 中灰：阈值 0.62 算线，阈值 0.5 算背景
    0,0,0,0            // 全透明
  ]);
  assert.deepEqual([...vectorize.binarize(rgba,4,1,0.62)],[0,1,1,0]);
  assert.deepEqual([...vectorize.binarize(rgba,4,1,0.5)],[0,1,0,0]);
});

test('components：4 连通域分组，噪点被最小像素数滤掉',()=>{
  const {grid}=blank();
  rect({grid},10,10,19,19);      // 100 像素块
  rect({grid},50,50,51,51);      // 4 像素块
  grid[100*W+100]=1;             // 单像素噪点
  const list=vectorize.components(grid,W,H,20);
  assert.equal(list.length,1);
  assert.equal(list[0].pixels.length,100);
  assert.deepEqual([list[0].minX,list[0].maxX,list[0].minY,list[0].maxY],[10,19,10,19]);
});

test('detectParts：程序生成的台灯线稿拆出 3 个部件（灯罩/支架/底座）',()=>{
  const ctx=blank();
  ellipse(ctx,120,60,60,30);   // 灯罩
  rect(ctx,113,92,127,152);    // 支架
  rect(ctx,40,162,200,180);    // 底座
  const parts=vectorize.detectParts(ctx.grid,W,H);
  assert.equal(parts.length,3,'应拆出 3 个部件');
  // 按面积从大到小：灯罩 > 底座 > 支架
  const [shade,base,stem]=parts;
  for(const part of parts){
    const check=rules.inspect({closed:true,nodes:part.points.map(p=>({point:p,in:p,out:p}))});
    assert.equal(check.ok,true,'输出轮廓必须自身合法：'+check.reason);
    assert.ok(part.points.length<=90,'节点数不超过 90');
  }
  // 外接框与绘制形状吻合（追踪沿像素外沿，允许 ±3 px）
  const near=(value,target,tolerance=3)=>Math.abs(value-target)<=tolerance;
  assert.ok(near(shade.bounds.x,60)&&near(shade.bounds.width,120)&&near(shade.bounds.height,60),
    JSON.stringify(shade.bounds));
  assert.ok(near(base.bounds.y,162)&&near(base.bounds.height,18),JSON.stringify(base.bounds));
  assert.ok(near(stem.bounds.width,14)&&near(stem.bounds.height,60),JSON.stringify(stem.bounds));
  // 面积量级合理（椭圆 π·60·30≈5655、底座 160×18≈2880、支架 14×60≈840）
  assert.ok(shade.area>5000&&shade.area<6300,'灯罩面积 '+shade.area);
  assert.ok(base.area>2500&&base.area<3300,'底座面积 '+base.area);
  assert.ok(stem.area>600&&stem.area<1100,'支架面积 '+stem.area);
});

test('detectParts：maxParts 截断与 minArea 过滤生效',()=>{
  const ctx=blank();
  ellipse(ctx,50,50,20,20);
  ellipse(ctx,120,50,18,18);
  rect(ctx,10,120,200,140);
  assert.equal(vectorize.detectParts(ctx.grid,W,H,{maxParts:2}).length,2);
  const big=vectorize.detectParts(ctx.grid,W,H,{minArea:2000});
  assert.equal(big.length,1,'只剩面积最大的底座');
});

test('接触线与一像素断口仍生成两个独立的可编辑区域',()=>{
  const ctx=blank();
  for(const [left,right] of [[20,70],[70,120]]){
    rect(ctx,left,40,right,40);rect(ctx,left,90,right,90);
    rect(ctx,left,40,left,90);rect(ctx,right,40,right,90);
  }
  ctx.grid[40*W+45]=0;
  const parts=vectorize.detectParts(ctx.grid,W,H);
  assert.equal(parts.length,2);
  assert.ok(parts.every(p=>p.bounds.width<50&&p.bounds.height<50));
});

test('未完全闭合的手绘阶梯矩形（带 10px 开口）自动桥接找回完整主体轮廓',()=>{
  const ctx=blank();
  // 画一个带顶部 10px 缺口的 L 形车身（模拟手绘未收口）
  rect(ctx,30,20,75,20); // 顶部右侧
  // 故意留出 x=20..30 的 10px 开口！
  rect(ctx,20,30,20,120); // 左侧竖墙
  rect(ctx,20,120,145,120); // 底部底盘
  rect(ctx,145,70,145,120); // 前机舱右墙
  rect(ctx,75,70,145,70); // 机舱顶盖
  rect(ctx,75,20,75,70); // 驾驶室前墙
  const parts=vectorize.detectParts(ctx.grid,W,H);
  assert.equal(parts.length,1,'桥接缺口后应找回完整主体部件');
  assert.ok(parts[0].bounds.width>=115&&parts[0].bounds.height>=90,
    '轮廓应还原完整阶梯主体尺寸：'+JSON.stringify(parts[0].bounds));
  // 面积应明显小于外接矩形（说明保留了 L 形阶梯，而不是变成实心大矩形）
  const fill=parts[0].area/(parts[0].bounds.width*parts[0].bounds.height);
  assert.ok(fill>.5&&fill<.82,'应保留 L 形阶梯特征而非压平为整块矩形，fill='+fill.toFixed(2));
});

test('detectFromImage：带明暗的三维渲染图自动提取产品主体外轮廓与深色轮胎部件',()=>{
  const w=160,h=120,rgba=new Uint8ClampedArray(w*h*4);
  // 浅灰影棚背景 (236,238,240)
  for(let i=0;i<w*h;i++){ rgba[i*4]=236; rgba[i*4+1]=238; rgba[i*4+2]=240; rgba[i*4+3]=255; }
  const paintRect=(x1,y1,x2,y2,r,g,b)=>{
    for(let y=y1;y<=y2;y++) for(let x=x1;x<=x2;x++){
      const p=(y*w+x)*4; rgba[p]=r; rgba[p+1]=g; rgba[p+2]=b; rgba[p+3]=255;
    }
  };
  const paintCircle=(cx,cy,rad,r,g,b)=>{
    for(let y=Math.floor(cy-rad);y<=Math.ceil(cy+rad);y++) for(let x=Math.floor(cx-rad);x<=Math.ceil(cx+rad);x++){
      if((x-cx)**2+(y-cy)**2<=rad*rad){
        const p=(y*w+x)*4; rgba[p]=r; rgba[p+1]=g; rgba[p+2]=b; rgba[p+3]=255;
      }
    }
  };
  // 哑光蓝灰机身（带色度/明暗的 3D 渲染主体）
  paintRect(32,28,128,88,125,148,176);
  // 深色橡胶轮胎
  paintCircle(54,88,16,38,40,44);
  paintCircle(108,88,13,38,40,44);

  const detected=vectorize.detectFromImage(rgba,w,h,{minPixels:24,minArea:160,maxParts:8});
  assert.equal(detected.mode,'render','应自动识别为带明暗的三维渲染图');
  assert.ok(detected.parts.length>=2,'应同时提取主体外轮廓与深色轮胎部件，实际 '+detected.parts.length);
  assert.ok(detected.parts[0].bounds.width>=85,'主轮廓宽度应覆盖整个车身');
});

test('detectFromImage：透明底保留深色与近白渲染部件',()=>{
  const width=240,height=200;
  const rgba=new Uint8ClampedArray(width*height*4);
  for(let y=50;y<=154;y++){
    for(let x=36;x<=203;x++){
      const shade=Math.round((x<120?47:245)+(y-50)*(x<120?.3:.07));
      rgba.set([shade,Math.min(255,shade+3),Math.min(255,shade+8),255],(y*width+x)*4);
    }
  }
  const result=vectorize.detectFromImage(rgba,width,height,{minArea:48,minPixels:12,maxParts:10});
  assert.equal(result.mode,'render');
  const parts=[...result.parts].sort((a,b)=>a.bounds.x-b.bounds.x);
  assert.equal(parts.length,2);
  for(const [i,part] of parts.entries()){
    assert.ok(Math.abs(part.bounds.x-(36+i*84))<=3,JSON.stringify(part.bounds));
    assert.ok(part.bounds.width>=80&&part.bounds.height>=100,JSON.stringify(part.bounds));
  }
});

test('detectFromImage：无黑线勾边的多材质三维渲染台灯（灯罩+支架+底座紧贴），按轮廓线精准拆分为 3 个独立部件',()=>{
  const w=200,h=160,rgba=new Uint8ClampedArray(w*h*4);
  // 浅灰影棚背景
  for(let i=0;i<w*h;i++){ rgba[i*4]=240; rgba[i*4+1]=241; rgba[i*4+2]=243; rgba[i*4+3]=255; }
  const paint=(x1,y1,x2,y2,r,g,b)=>{
    for(let y=y1;y<=y2;y++) for(let x=x1;x<=x2;x++){
      const p=(y*w+x)*4; rgba[p]=r; rgba[p+1]=g; rgba[p+2]=b; rgba[p+3]=255;
    }
  };
  // 三个紧贴、不同颜色/明暗材质的部件（彼此之间没有任何黑色描边线！）
  paint(52,20,148,66, 205,152,102);  // 暖陶土灯罩
  paint(88,67,112,118, 120,132,146); // 拉丝铝支架（直接紧贴灯罩底边与底座顶边）
  paint(46,119,154,142, 72,56,46);   // 胡桃木底座

  const detected=vectorize.detectFromImage(rgba,w,h,{minPixels:24,minArea:150,maxParts:8});
  assert.equal(detected.mode,'render');
  assert.equal(detected.parts.length,3,'应按材质分界轮廓线精准拆出 3 个独立部件，实际 '+detected.parts.length);
  // 按纵向中心排序应依次为灯罩、支架、底座，且互不吞并
  const ordered=[...detected.parts].sort((a,b)=>(a.bounds.y+a.bounds.height/2)-(b.bounds.y+b.bounds.height/2));
  assert.ok(ordered[0].bounds.width>=80,'部件 1 应为灯罩');
  assert.ok(ordered[1].bounds.width<=36,'部件 2 应为细支架');
  assert.ok(ordered[2].bounds.width>=90,'部件 3 应为宽底座');
});

test('内部隔墙存在 4px 细断口的手绘线稿仍拆分为两个独立部件',()=>{
  const ctx=blank();
  // 外框闭合，中间竖向隔墙故意在 y=68..71 留出 4px 细断口（手绘常见未接严）
  rect(ctx,20,30,150,31);
  rect(ctx,20,110,150,111);
  rect(ctx,20,30,21,111);
  rect(ctx,149,30,150,111);
  rect(ctx,84,30,85,67);
  rect(ctx,84,72,85,111);
  const parts=vectorize.detectParts(ctx.grid,W,H);
  assert.equal(parts.length,2,'4px 内部隔墙断口应被识别并拆成左右两个部件，实际 '+parts.length);
  const sorted=[...parts].sort((a,b)=>a.bounds.x-b.bounds.x);
  assert.ok(sorted[0].bounds.x+sorted[0].bounds.width<=90,'左部件边界应停在隔墙附近');
  assert.ok(sorted[1].bounds.x>=80,'右部件应从隔墙右侧开始');
});

test('三维渲染接缝遇高光穿透断口及边缘淡出时，闭运算+封口+边缘分水岭仍精准分件',()=>{
  const w=180,h=130,rgba=new Uint8ClampedArray(w*h*4);
  for(let i=0;i<w*h;i++){ rgba[i*4]=242; rgba[i*4+1]=242; rgba[i*4+2]=244; rgba[i*4+3]=255; }
  const paint=(x1,y1,x2,y2,r,g,b)=>{
    for(let y=y1;y<=y2;y++) for(let x=x1;x<=x2;x++){
      const p=(y*w+x)*4; rgba[p]=r; rgba[p+1]=g; rgba[p+2]=b; rgba[p+3]=255;
    }
  };
  // 同色系哑光灰机身，中间一条分模暗缝：但在顶部留 3px 边缘淡出、在中部留 2px 高光断口
  paint(26,24,154,104, 152,158,166);
  paint(88,27,90,60, 62,66,72);   // 上段分模缝（距顶边 3px 淡出）
  paint(88,63,90,101, 62,66,72);  // 下段分模缝（中部 2px 高光断口 + 距底边 3px 淡出）

  const detected=vectorize.detectFromImage(rgba,w,h,{minPixels:24,minArea:160,granularity:'standard'});
  assert.equal(detected.mode,'render');
  assert.equal(detected.parts.length,2,'带边缘淡出与高光断口的分模缝应仍拆出左右 2 个部件，实际 '+detected.parts.length);
});

test('白底带灰调阴影与黑线的马克笔/油泥概念图自动拆分为多个独立部件',()=>{
  const w=200,h=150,rgba=new Uint8ClampedArray(w*h*4);
  for(let i=0;i<w*h;i++){ rgba[i*4]=252; rgba[i*4+1]=252; rgba[i*4+2]=252; rgba[i*4+3]=255; }
  const paint=(x1,y1,x2,y2,r,g,b)=>{
    for(let y=y1;y<=y2;y++) for(let x=x1;x<=x2;x++){
      const p=(y*w+x)*4; rgba[p]=r; rgba[p+1]=g; rgba[p+2]=b; rgba[p+3]=255;
    }
  };
  const outlineRect=(x1,y1,x2,y2,r=45,g=45,b=48)=>{
    paint(x1,y1,x2,y1+1,r,g,b); paint(x1,y2-1,x2,y2,r,g,b);
    paint(x1,y1,x1+1,y2,r,g,b); paint(x2-1,y1,x2,y2,r,g,b);
  };
  // 白色主体 + 浅灰底部阴影（类似 Qwen 实时概念草图）+ 黑色轮廓线分隔机身与前舱
  paint(26,34,104,106, 245,245,247);
  paint(28,88,102,104, 198,200,206); // 浅灰体积阴影
  paint(105,62,168,106, 242,243,245);
  paint(107,90,166,104, 192,194,200);
  outlineRect(26,34,104,106);
  outlineRect(105,62,168,106);

  const detected=vectorize.detectFromImage(rgba,w,h,{minPixels:24,minArea:180});
  assert.ok(detected.parts.length>=2,'白底马克笔渲染应拆出主机身与前舱 2 个以上部件，实际 '+detected.parts.length);
});

function makeDrawCanvas(w,h,bg=[255,255,255]){
  const rgba=new Uint8ClampedArray(w*h*4);
  for(let i=0;i<w*h;i++){ rgba[i*4]=bg[0]; rgba[i*4+1]=bg[1]; rgba[i*4+2]=bg[2]; rgba[i*4+3]=255; }
  const dot=(x,y,r,c)=>{
    for(let yy=Math.floor(y-r);yy<=Math.ceil(y+r);yy++) for(let xx=Math.floor(x-r);xx<=Math.ceil(x+r);xx++){
      if(xx<0||yy<0||xx>=w||yy>=h||(xx-x)**2+(yy-y)**2>r*r) continue;
      const p=(yy*w+xx)*4; rgba[p]=c[0]; rgba[p+1]=c[1]; rgba[p+2]=c[2];
    }
  };
  const line=(x0,y0,x1,y1,t=4,c=[32,32,32])=>{
    const steps=Math.ceil(Math.hypot(x1-x0,y1-y0));
    for(let i=0;i<=steps;i++){ const k=steps?i/steps:0; dot(x0+(x1-x0)*k,y0+(y1-y0)*k,t/2,c); }
  };
  const poly=(pts,t=4,c=[32,32,32])=>{
    for(let i=0;i<pts.length;i++) line(...pts[i],...pts[(i+1)%pts.length],t,c);
  };
  const fill=(pts,c)=>{
    let minY=Infinity,maxY=-Infinity;
    for(const p of pts){ minY=Math.min(minY,p[1]); maxY=Math.max(maxY,p[1]); }
    for(let y=Math.ceil(minY);y<=maxY;y++){
      const xs=[];
      for(let i=0;i<pts.length;i++){
        const a=pts[i],b=pts[(i+1)%pts.length];
        if((a[1]<=y&&b[1]>y)||(b[1]<=y&&a[1]>y)) xs.push(a[0]+(y-a[1])/(b[1]-a[1])*(b[0]-a[0]));
      }
      xs.sort((a,b)=>a-b);
      for(let i=0;i+1<xs.length;i+=2) for(let x=Math.ceil(xs[i]);x<=xs[i+1];x++){
        const p=(y*w+x)*4; rgba[p]=c[0]; rgba[p+1]=c[1]; rgba[p+2]=c[2];
      }
    }
  };
  const ellipseRing=(cx,cy,rx,ry,t=4,c=[32,32,32])=>{
    const pts=[];
    for(let i=0;i<64;i++){ const a=i/64*Math.PI*2; pts.push([cx+rx*Math.cos(a),cy+ry*Math.sin(a)]); }
    poly(pts,t,c);
  };
  return {rgba,w,h,line,poly,fill,ellipseRing};
}

test('detectFromImage：粗描边三段分离台灯不产生桥接假空隙部件或外沿重影壳层',()=>{
  const c=makeDrawCanvas(1024,768);
  c.ellipseRing(512,220,240,110,7,[26,26,26]);
  c.poly([[492,340],[532,340],[532,560],[492,560]],7,[26,26,26]);
  c.poly([[380,600],[645,600],[645,660],[380,660]],7,[26,26,26]);
  for(const granularity of ['coarse','standard','fine']){
    const maxParts=granularity==='coarse'?10:granularity==='fine'?30:22;
    const f=granularity==='coarse'?0.0018:granularity==='fine'?0.00035:0.00065;
    const d=vectorize.detectFromImage(c.rgba,c.w,c.h,{minPixels:Math.round(c.w*c.h/9000),minArea:c.w*c.h*f,maxParts,granularity});
    assert.equal(d.parts.length,3,`granularity=${granularity} 应精准拆出 3 个部件，实际 ${d.parts.length}`);
  }
});

test('detectFromImage：相邻接触与同心内嵌部件（机身+取景器+快门+镜头双环）全部独立拆分且不被吞回主体',()=>{
  const c=makeDrawCanvas(1024,768);
  c.poly([[220,260],[780,260],[780,580],[220,580]],4);
  c.poly([[380,190],[600,190],[600,260],[380,260]],4);
  c.poly([[650,220],[730,220],[730,260],[650,260]],4);
  c.ellipseRing(500,420,115,115,4);
  c.ellipseRing(500,420,65,65,4);
  for(const granularity of ['coarse','standard','fine']){
    const maxParts=granularity==='coarse'?10:granularity==='fine'?30:22;
    const f=granularity==='coarse'?0.0018:granularity==='fine'?0.00035:0.00065;
    const d=vectorize.detectFromImage(c.rgba,c.w,c.h,{minPixels:Math.round(c.w*c.h/9000),minArea:c.w*c.h*f,maxParts,granularity});
    assert.equal(d.parts.length,5,`granularity=${granularity} 应完整拆出 5 个独立部件，实际 ${d.parts.length}`);
  }
});

test('detectFromImage：同色实心+深色勾边马克笔渲染台灯精准拆出 3 部件且外接框不跨件拉长',()=>{
  const c=makeDrawCanvas(1024,768,[252,252,252]);
  const shade=[[400,120],[624,120],[700,330],[324,330]];
  const stem=[[494,330],[530,330],[530,580],[494,580]];
  const base=[[360,580],[664,580],[664,640],[360,640]];
  for(const p of [shade,stem,base]) c.fill(p,[200,202,206]);
  for(const p of [shade,stem,base]) c.poly(p,4,[45,45,48]);
  for(const granularity of ['coarse','standard','fine']){
    const maxParts=granularity==='coarse'?10:granularity==='fine'?30:22;
    const f=granularity==='coarse'?0.0018:granularity==='fine'?0.00035:0.00065;
    const d=vectorize.detectFromImage(c.rgba,c.w,c.h,{minPixels:Math.round(c.w*c.h/9000),minArea:c.w*c.h*f,maxParts,granularity});
    assert.equal(d.mode,'render');
    assert.equal(d.parts.length,3,`granularity=${granularity} 应精准拆出 3 个部件，实际 ${d.parts.length}`);
    const ordered=[...d.parts].sort((a,b)=>(a.bounds.y+a.bounds.height/2)-(b.bounds.y+b.bounds.height/2));
    assert.ok(ordered[0].bounds.height<=240,'灯罩不应沿描边线向下拉长吞并灯臂与底座，实际 height='+ordered[0].bounds.height);
    assert.ok(ordered[1].bounds.width<=60,'灯臂应保持细长独立边界，实际 width='+ordered[1].bounds.width);
    assert.ok(ordered[2].bounds.height<=80,'底座应保持扁平独立边界，实际 height='+ordered[2].bounds.height);
  }
});

test('detectFromImage：小尺寸三段接触台灯在标准与粗分下均不把灯罩与灯臂错误合并',()=>{
  const c=makeDrawCanvas(1024,768);
  const s=0.3, T=(x,y)=>[512+(x-512)*s,384+(y-384)*s];
  c.poly([[400,120],[624,120],[700,330],[324,330]].map(p=>T(...p)),2,[90,90,90]);
  c.poly([[494,330],[530,330],[530,580],[494,580]].map(p=>T(...p)),2,[90,90,90]);
  c.poly([[360,580],[664,580],[664,640],[360,640]].map(p=>T(...p)),2,[90,90,90]);
  const std=vectorize.detectFromImage(c.rgba,c.w,c.h,{minPixels:Math.round(c.w*c.h/9000),minArea:c.w*c.h*0.00065,maxParts:22,granularity:'standard'});
  assert.equal(std.parts.length,3,'标准模式应完整拆出小尺寸台灯 3 部件，实际 '+std.parts.length);
  const coarse=vectorize.detectFromImage(c.rgba,c.w,c.h,{minPixels:Math.round(c.w*c.h/9000),minArea:c.w*c.h*0.0018,maxParts:10,granularity:'coarse'});
  assert.ok(coarse.parts.every(p=>p.bounds.height<100),'粗分模式也不应将灯罩与灯臂/底座合并成整块，实际 '+JSON.stringify(coarse.parts.map(p=>p.bounds)));
});

test('parseLayout：相邻独立部件存在 12~30px 间距时不强行拉扯轮廓造成跨件重叠',()=>{
  const makePart=(x,y,w,h)=>{
    const pts=[{x,y},{x:x+w,y},{x:x+w,y:y+h},{x,y:y+h}];
    return {points:pts,area:w*h,bounds:{x,y,width:w,height:h},centroid:{x:x+w/2,y:y+h/2}};
  };
  const raw=[
    makePart(100,100,400,120), // 上壳
    makePart(100,260,400,140), // 下壳（距上壳 40px，不应拉扯）
    makePart(240,224,48,22)    // 中间独立小按键（距下壳 14px，不应拉长变形）
  ];
  const parsed=vectorize.parseLayout(raw,640,480,{maxParts:8});
  const btn=parsed.parts.find(p=>p.bounds.width<80);
  assert.ok(btn,'应保留中间独立小按键');
  assert.ok(btn.bounds.height<=26,'小按键高度不应被拉扯变形，实际 '+btn.bounds.height);
});

test('detectFromImage：强轮廓线分隔的机身与顶部小按键/侧键均保持独立拆分，不被 RAG 几何紧致度合并粘连',()=>{
  const c=makeDrawCanvas(640,480);
  // 主机身上下壳 + 两个顶部小按钮 + 侧边独立扳机，均由清晰深色轮廓线分隔
  c.poly([[120,160],[460,160],[460,250],[120,250]],3,[24,24,24]); // 上壳
  c.poly([[120,250],[460,250],[460,370],[120,370]],3,[24,24,24]); // 下壳
  c.poly([[170,118],[225,118],[225,160],[170,160]],3,[24,24,24]); // 左顶按键
  c.poly([[250,118],[305,118],[305,160],[250,160]],3,[24,24,24]); // 右顶按键
  c.poly([[460,265],[515,265],[515,345],[460,345]],3,[24,24,24]); // 侧边扳机
  const det=vectorize.detectFromImage(c.rgba,c.w,c.h,{minPixels:24,minArea:300,maxParts:12,granularity:'standard'});
  assert.equal(det.mode,'lineart');
  assert.equal(det.parts.length,5,'5 个强轮廓独立部件应完整拆出不粘连，实际 '+det.parts.length);
  const topButtons=det.parts.filter(p=>p.bounds.y<140&&p.bounds.width<80);
  assert.equal(topButtons.length,2,'顶部 2 个小按键应各自独立，不应与上壳粘连');
});

test('detectFromImage：三维渲染双轮间车底封闭阴影与穿孔露白不误拆为产品部件',()=>{
  const w=320,h=200,rgba=new Uint8ClampedArray(w*h*4);
  for(let i=0;i<w*h;i++){ rgba[i*4]=250; rgba[i*4+1]=250; rgba[i*4+2]=250; rgba[i*4+3]=255; }
  const paint=(x0,y0,x1,y1,r,g,b)=>{
    for(let y=y0;y<=y1;y++) for(let x=x0;x<=x1;x++){
      const p=(y*w+x)*4; rgba[p]=r; rgba[p+1]=g; rgba[p+2]=b; rgba[p+3]=255;
    }
  };
  // 车身主体（哑光蓝灰）
  paint(40,50,280,125, 130,152,174);
  // 前后深色实心车轮
  paint(58,118,108,172, 42,44,48);
  paint(212,118,262,172, 42,44,48);
  // 双轮之间封闭的柔和中性灰接地阴影（不应被误拆为车身底盘部件）
  paint(109,126,211,170, 212,213,214);
  const det=vectorize.detectFromImage(rgba,w,h,{minPixels:24,minArea:200,maxParts:10,granularity:'standard'});
  assert.equal(det.mode,'render');
  assert.equal(det.parts.length,3,'应只拆出车身与 2 个车轮共 3 件，不能把车底封闭阴影误拆为部件，实际 '+det.parts.length);
});

test('detectFromImage：三维多接触部件含多处高光断口接缝时全部独立拆分，不遗漏也不误删灰底部件',()=>{
  const c=makeDrawCanvas(400,300,[242,243,245]);
  const fillRect=(x0,y0,x1,y1,col)=>{
    for(let y=y0;y<=y1;y++) for(let x=x0;x<=x1;x++){
      const p=(y*c.w+x)*4; c.rgba[p]=col[0]; c.rgba[p+1]=col[1]; c.rgba[p+2]=col[2];
    }
  };
  fillRect(60,60,340,220,[160,165,172]);
  fillRect(60,60,150,220,[120,140,168]);
  // 右侧 4 个相邻模块，接缝中间各有 4px 高光穿透断口
  fillRect(220,60,222,130,[55,58,64]);
  fillRect(220,135,222,220,[55,58,64]);
  fillRect(152,140,275,142,[55,58,64]);
  fillRect(280,140,340,142,[55,58,64]);
  const det=vectorize.detectFromImage(c.rgba,c.w,c.h,{minPixels:14,minArea:80,maxParts:12,granularity:'standard'});
  assert.equal(det.mode,'render');
  assert.equal(det.parts.length,5,'应完整拆出全部 5 个相邻模块，实际 '+det.parts.length);
});

test('detectFromImage：粗黑外框+浅灰内缝及 8px 粗描边接触件精准分件且不产生重复套壳或边框细条',()=>{
  const c1=makeDrawCanvas(640,480);
  c1.poly([[100,140],[540,140],[540,360],[100,360]],6,[15,15,15]);
  c1.line(240,140,240,360,3,[120,120,120]);
  c1.line(410,140,410,360,3,[120,120,120]);
  c1.line(240,250,410,250,3,[120,120,120]);
  const d1=vectorize.detectFromImage(c1.rgba,c1.w,c1.h,{minPixels:34,minArea:200,maxParts:12,granularity:'standard'});
  assert.equal(d1.parts.length,4,'粗黑外框+中灰内缝应拆出 4 个部件，不产生重复套壳或细条，实际 '+d1.parts.length);

  const c2=makeDrawCanvas(640,480);
  c2.poly([[120,120],[520,120],[520,240],[120,240]],8,[18,18,18]);
  c2.poly([[120,240],[520,240],[520,360],[120,360]],8,[18,18,18]);
  c2.poly([[260,76],[380,76],[380,120],[260,120]],8,[18,18,18]);
  const d2=vectorize.detectFromImage(c2.rgba,c2.w,c2.h,{minPixels:34,minArea:200,maxParts:12,granularity:'standard'});
  assert.equal(d2.parts.length,3,'8px 粗描边三接触部件应精确拆出 3 件且无巨型套壳，实际 '+d2.parts.length);
  assert.ok(d2.parts.every(p=>p.layout.depthLayer===0),'3 个独立并列部件均应为顶层 L0');
});

test('detectFromImage：内部隔墙存在 16px 缺口时方向性断口桥接仍能完整拆分相邻部件',()=>{
  const c=makeDrawCanvas(640,480);
  c.poly([[100,120],[540,120],[540,360],[100,360]],4,[25,25,25]);
  c.line(320,120,320,232,4,[25,25,25]);
  c.line(320,248,320,360,4,[25,25,25]);
  const det=vectorize.detectFromImage(c.rgba,c.w,c.h,{minPixels:34,minArea:200,maxParts:12,granularity:'standard'});
  assert.equal(det.parts.length,2,'16px 内部隔墙断口应被桥接拆出左右 2 个独立部件，实际 '+det.parts.length);
});

test('detectFromImage：同色/单材质接触与重叠体块（叠合双圆、哑光黑机身+镜头、单色油泥台灯）按凹颈拆分为独立部件',()=>{
  const paintEllipse=(c,cx,cy,rx,ry,col)=>{
    for(let y=Math.max(0,Math.floor(cy-ry));y<=Math.min(c.h-1,Math.ceil(cy+ry));y++)
      for(let x=Math.max(0,Math.floor(cx-rx));x<=Math.min(c.w-1,Math.ceil(cx+rx));x++)
        if(((x-cx)/rx)**2+((y-cy)/ry)**2<=1){ const p=(y*c.w+x)*4; c.rgba[p]=col[0]; c.rgba[p+1]=col[1]; c.rgba[p+2]=col[2]; }
  };
  const paintRect=(c,x0,y0,x1,y1,col)=>{
    for(let y=y0;y<=y1;y++) for(let x=x0;x<=x1;x++){ const p=(y*c.w+x)*4; c.rgba[p]=col[0]; c.rgba[p+1]=col[1]; c.rgba[p+2]=col[2]; }
  };

  // 1) 同色叠合双圆
  const c1=makeDrawCanvas(400,300,[245,245,245]);
  paintEllipse(c1,140,150,62,62,[145,150,158]);
  paintEllipse(c1,245,150,56,56,[145,150,158]);
  const d1=vectorize.detectFromImage(c1.rgba,c1.w,c1.h,{minPixels:14,minArea:80,maxParts:10});
  assert.equal(d1.parts.length,2,'同色叠合双圆应拆为 2 个独立部件，实际 '+d1.parts.length);

  // 2) 哑光黑机身 + 侧面重叠突出镜头
  const c2=makeDrawCanvas(400,300,[245,246,248]);
  paintRect(c2,80,70,250,210,[48,50,55]);
  paintEllipse(c2,280,140,52,52,[42,44,48]);
  const d2=vectorize.detectFromImage(c2.rgba,c2.w,c2.h,{minPixels:14,minArea:80,maxParts:10});
  assert.equal(d2.parts.length,2,'哑光黑机身与重叠突出镜头应拆为 2 件，实际 '+d2.parts.length);

  // 3) 单色白油泥台灯（灯罩 + 细灯臂 + 底座紧贴）
  const c3=makeDrawCanvas(400,300,[242,244,248]);
  paintEllipse(c3,200,82,95,42,[210,208,204]);
  paintRect(c3,189,120,211,225,[202,200,196]);
  paintEllipse(c3,200,236,78,22,[196,194,190]);
  const d3=vectorize.detectFromImage(c3.rgba,c3.w,c3.h,{minPixels:14,minArea:80,maxParts:10});
  assert.equal(d3.parts.length,3,'单色油泥台灯应按凹颈拆出灯罩/灯臂/底座 3 件，实际 '+d3.parts.length);
});

test('detectFromImage：三维渲染多材质与多级内嵌相机（6 件）全部拆出且保持 L0/L1/L2 层级',()=>{
  const c=makeDrawCanvas(400,300,[244,245,247]);
  const paintRect=(x0,y0,x1,y1,col)=>{
    for(let y=y0;y<=y1;y++) for(let x=x0;x<=x1;x++){ const p=(y*c.w+x)*4; c.rgba[p]=col[0]; c.rgba[p+1]=col[1]; c.rgba[p+2]=col[2]; }
  };
  const paintCircle=(cx,cy,rad,col)=>{
    for(let y=Math.floor(cy-rad);y<=Math.ceil(cy+rad);y++) for(let x=Math.floor(cx-rad);x<=Math.ceil(cx+rad);x++)
      if((x-cx)**2+(y-cy)**2<=rad*rad){ const p=(y*c.w+x)*4; c.rgba[p]=col[0]; c.rgba[p+1]=col[1]; c.rgba[p+2]=col[2]; }
  };
  paintRect(70,95,330,240,[168,172,178]);
  paintRect(70,95,130,240,[68,72,78]);
  paintRect(150,62,245,95,[152,156,162]);
  paintRect(150,94,245,96,[80,82,86]);
  paintRect(270,74,310,95,[120,124,130]);
  paintCircle(225,168,52,[60,64,70]);
  paintCircle(225,168,28,[26,32,42]);
  const det=vectorize.detectFromImage(c.rgba,c.w,c.h,{minPixels:14,minArea:80,maxParts:16,granularity:'standard'});
  assert.equal(det.mode,'render');
  assert.equal(det.parts.length,6,'6 件相机应全部拆出（含小快门与内嵌双层镜头），实际 '+det.parts.length);
  const layers=new Set(det.parts.map(p=>p.layout.depthLayer));
  assert.ok(layers.has(0)&&layers.has(1)&&layers.has(2),'应完整解析 L0/L1/L2 三级内嵌层级');
});

test('detectFromImage：关节微叠（耳机支臂与耳罩）不产生交叠碎条，平行近距部件不产生假空隙部件',()=>{
  const c1=makeDrawCanvas(640,480);
  c1.poly([[180,80],[460,80],[460,125],[180,125]],4,[24,24,24]);
  c1.poly([[180,125],[215,125],[215,240],[180,240]],4,[24,24,24]);
  c1.poly([[425,125],[460,125],[460,240],[425,240]],4,[24,24,24]);
  c1.ellipseRing(198,300,56,72,4,[24,24,24]);
  c1.ellipseRing(442,300,56,72,4,[24,24,24]);
  const d1=vectorize.detectFromImage(c1.rgba,c1.w,c1.h,{minPixels:34,minArea:200,maxParts:16});
  assert.equal(d1.parts.length,5,'耳机 5 部件不应在支臂/耳罩微叠处产生多余碎条，实际 '+d1.parts.length);

  const c2=makeDrawCanvas(640,480);
  c2.poly([[120,140],[520,140],[520,220],[120,220]],4,[24,24,24]);
  c2.poly([[120,230],[520,230],[520,320],[120,320]],4,[24,24,24]);
  const d2=vectorize.detectFromImage(c2.rgba,c2.w,c2.h,{minPixels:34,minArea:200,maxParts:10});
  assert.equal(d2.parts.length,2,'10px 平行间隙双条不应产生假空隙部件，实际 '+d2.parts.length);
});

test('detectFromImage & parseLayout：C形杯把镂空透孔不误拆为部件，宽扁底座精准识别为 plinth 而非细杆 stem',()=>{
  const c=makeDrawCanvas(640,480);
  c.poly([[180,140],[420,140],[420,380],[180,380]],4,[24,24,24]); // 杯身
  c.poly([[170,105],[430,105],[430,140],[170,140]],4,[24,24,24]); // 顶盖
  // 右侧带微缺口的 C 形中空把手（内侧空白透孔紧贴杯身，不应变成第 5 个假部件）
  c.line(425,175,505,175,4,[24,24,24]);
  c.line(505,175,505,330,4,[24,24,24]);
  c.line(505,330,425,330,4,[24,24,24]);
  c.line(425,205,478,205,4,[24,24,24]);
  c.line(478,205,478,300,4,[24,24,24]);
  c.line(478,300,425,300,4,[24,24,24]);
  c.ellipseRing(300,260,48,48,4,[24,24,24]); // 内嵌标牌
  const det=vectorize.detectFromImage(c.rgba,c.w,c.h,{minPixels:34,minArea:200,maxParts:12});
  assert.equal(det.parts.length,4,'应精确拆出杯身+顶盖+C形把手+标牌共 4 件，剔除把手内侧透孔，实际 '+det.parts.length);

  // 宽扁底座（390×40）在 parseLayout 中必须归为 plinth 而非 stem，保证 3D 预览底座厚重稳固
  const mk=(x,y,w,h)=>({points:[{x,y},{x:x+w,y},{x:x+w,y:y+h},{x,y:y+h}],area:w*h,bounds:{x,y,width:w,height:h},centroid:{x:x+w/2,y:y+h/2}});
  const parsed=vectorize.parseLayout([mk(160,80,320,140),mk(305,220,30,180),mk(130,400,380,36)],640,480);
  const plinth=parsed.parts.find(p=>p.bounds.y>=395);
  const stem=parsed.parts.find(p=>p.bounds.width<=40);
  assert.equal(plinth.layout.proportionClass,'plinth','底部宽扁底座必须分类为 plinth');
  assert.equal(stem.layout.proportionClass,'stem','中间细竖杆必须分类为 stem');
});

test('detectFromImage：e2e-vectorize 同款 1024×768 台灯空心线稿稳定拆出 3 个部件',()=>{
  const c=makeDrawCanvas(1024,768);
  c.ellipseRing(512,220,240,110,7,[26,26,26]);
  c.poly([[492,340],[532,340],[532,560],[492,560]],7,[26,26,26]);
  c.poly([[380,600],[645,600],[645,660],[380,660]],7,[26,26,26]);
  const det=vectorize.detectFromImage(c.rgba,c.w,c.h,{
    minPixels:Math.round(1024*768/9000),
    minArea:1024*768*0.00065,
    maxParts:22,
    granularity:'standard'
  });
  assert.equal(det.mode,'lineart');
  assert.equal(det.parts.length,3,'应稳定拆出灯罩+支架+底座共 3 件，实际 '+det.parts.length);
  assert.ok(det.parts.some(p=>p.bounds.width>400&&p.bounds.height>180&&p.bounds.height<320),'应包含灯罩');
  assert.ok(det.parts.some(p=>p.bounds.width<80&&p.bounds.height>180),'应包含支架');
  assert.ok(det.parts.some(p=>p.bounds.width>200&&p.bounds.height<90),'应包含底座');
});

const scalePartFixture=require('./tools/scale-part-fixture.cjs');
function detectScaledRender(rgba,w,h,factor,granularity='fine'){
  const scaled=scalePartFixture({rgba,w,h},factor);
  const area=scaled.w*scaled.h;
  return vectorize.detectFromImage(scaled.rgba,scaled.w,scaled.h,{
    minPixels:Math.round(area/9000),minArea:area*(granularity==='fine'?.00055:.00065),
    maxParts:granularity==='fine'?22:16,granularity
  });
}

test('detectFromImage：影棚渐变背景下的亮银金属3D明暗台灯不被吃穿或碎切，且剔除背景孤立游离细条',()=>{
  const w=420,h=320,rgba=new Uint8ClampedArray(w*h*4);
  // 模拟真实影棚渐变背景（左上 [224,223,219] -> 右下 [242,242,240]）
  for(let y=0;y<h;y++){
    for(let x=0;x<w;x++){
      const t=(x/w)*0.6+(y/h)*0.4;
      const p=(y*w+x)*4;
      rgba[p]=Math.round(224+18*t);
      rgba[p+1]=Math.round(223+19*t);
      rgba[p+2]=Math.round(219+21*t);
      rgba[p+3]=255;
    }
  }
  const setPx=(x,y,r,g,b)=>{
    if(x<0||y<0||x>=w||y>=h) return;
    const p=(y*w+x)*4; rgba[p]=r; rgba[p+1]=g; rgba[p+2]=b; rgba[p+3]=255;
  };
  // 1) 金属胶囊灯头（带高光顶 245 -> 地平线反光暗带 120 -> 底部阴影 145 的连续 3D 明暗 + 清晰外沿）
  const hcx=190,hcy=86,hrx=96,hry=44;
  for(let y=Math.floor(hcy-hry);y<=Math.ceil(hcy+hry);y++){
    for(let x=Math.floor(hcx-hrx);x<=Math.ceil(hcx+hrx);x++){
      const d=((x-hcx)/hrx)**2+((y-hcy)/hry)**2;
      if(d>1) continue;
      const ny=(y-hcy)/hry;
      let v=Math.round(188-58*ny+56*Math.exp(-(((ny+0.55)/0.38)**2))-42*Math.exp(-(((ny-0.08)/0.16)**2)));
      if(d>0.90) v=Math.min(v,150); // 真实抗锯齿外沿
      v=Math.max(40,Math.min(248,v));
      setPx(x,y,v,v,v+1);
    }
  }
  // 暖白发光前透镜（内嵌色度/材质件）
  for(let y=58;y<=114;y++){
    for(let x=122;x<=162;x++){
      const d=((x-142)/18)**2+((y-86)/25)**2;
      if(d<=1.18&&d>0.88) setPx(x,y,88,89,92);
      else if(d<=0.88) setPx(x,y,246,236,218);
    }
  }
  // 右侧深色镜头筒
  for(let y=64;y<=108;y++){
    for(let x=230;x<=268;x++){
      const d=((x-249)/17)**2+((y-86)/20)**2;
      if(d<=1) setPx(x,y,56,58,62);
    }
  }
  // 2) 竖向金属立柱（左侧暗倒角 132 + 正面亮银 198..182 渐变）
  for(let y=130;y<=252;y++){
    for(let x=172;x<=214;x++){
      const v=x<182?132:Math.round(202-(y-130)*0.16-(x-182)*0.4);
      setPx(x,y,v,v,v+1);
    }
  }
  // 3) 六边形多折面亮银底座（左亮面 198、中顶面 232 接近背景、前暗斜面 135、右亮斜面 218）
  for(let y=253;y<=288;y++){
    const inset=y<265?Math.round((265-y)*1.5):Math.round((y-276)*0.8);
    const x0=118+Math.max(0,inset),x1=268-Math.max(0,inset);
    for(let x=x0;x<=x1;x++){
      let v=y<267?(x<168?196:x<220?232:216):(x<168?152:x<220?134:198);
      if(y===253||y===288||x===x0||x===x1) v=Math.min(v,148);
      setPx(x,y,v,v,v);
    }
  }
  // 4) 画布右侧远处游离的孤立细横线伪影（应被过滤，绝不能拆成产品部件）
  for(let y=160;y<=164;y++) for(let x=345;x<=405;x++) setPx(x,y,36,36,38);

  const detectLamp=granularity=>vectorize.detectFromImage(rgba,w,h,{
    minPixels:Math.round(w*h/9000),
    minArea:w*h*(granularity==='fine'?0.00055:0.00065),
    maxParts:granularity==='fine'?22:16,
    granularity
  });
  for(const granularity of ['standard','fine']){
    const det=detectLamp(granularity);
    assert.equal(det.mode,'render');
    assert.ok(det.parts.every(p=>p.bounds.x<320),'远离主体的背景游离细条应被过滤，实际 '+JSON.stringify(det.parts.map(p=>p.bounds)));
    assert.equal(det.parts.length,5,'应拆出灯头、立柱、底座、透镜和镜筒各一件');
    const head=det.parts.find(p=>p.bounds.y<=48&&p.bounds.width>=175&&p.bounds.height>=75);
    const stem=det.parts.find(p=>p.bounds.y>=118&&p.bounds.y<=145&&p.bounds.height>=115&&p.bounds.x>=171&&p.bounds.x<=173&&p.bounds.width>=41&&p.bounds.width<=44);
    const base=det.parts.find(p=>p.bounds.y>=240&&p.bounds.width>=125);
    assert.ok(head,'应完整还原金属灯头主壳体，实际 '+JSON.stringify(det.parts.map(p=>p.bounds)));
    assert.ok(stem,'立柱正侧面应合并为 1 整块竖向立柱，实际 '+JSON.stringify(det.parts.map(p=>p.bounds)));
    assert.ok(base,'亮银六边形底座不应被背景吃穿或碎切，实际 '+JSON.stringify(det.parts.map(p=>p.bounds)));
    const lens=det.parts.find(p=>vectorize.pointInPolygon({x:142,y:86},p.points)&&p.layout.depthLayer===1);
    assert.ok(lens&&Math.abs(lens.bounds.width-39)<2&&Math.abs(lens.bounds.height-54)<2,'暖白椭圆透镜应包括周围的暗色薄边');
  }

  const standardSmall=detectScaledRender(rgba,w,h,.75,'standard');
  assert.equal(standardSmall.parts.length,5,'标准粒度下底座交界的混色像素不应拆散立柱');
  const hasWholeHead=(parts,factor)=>parts.some(p=>p.bounds.y<=48*factor
    &&p.bounds.width>=175*factor&&p.bounds.height>=75*factor);
  for(const factor of [.5,.75,1.5,2,3]){
    const det=detectScaledRender(rgba,w,h,factor);
    assert.equal(det.mode,'render');
    assert.ok(hasWholeHead(det.parts,factor),factor+' 倍缩放后反光带不得切碎完整灯头');
    const stem=det.parts.find(part=>vectorize.pointInPolygon({x:196*factor,y:195*factor},part.points));
    assert.ok(stem&&Math.abs(stem.bounds.width/factor-43)<4,factor+' 倍缩放后立柱侧倒角应归入正面');
    if(factor<1) assert.equal(det.parts.length,5);
  }

  // 单像素暗接缝也要保留两侧部件，避免去噪后被当成普通倒角。
  for(let y=130;y<=252;y++) setPx(181,y,80,80,80);
  for(const granularity of ['standard','fine']){
    const det=detectLamp(granularity);
    assert.equal(det.parts.length,6,granularity+' 应保留单像素暗接缝隔开的侧件');
  }

  // 同材质侧件与立柱之间有连续暗槽，必须保留两件。
  for(let y=130;y<=252;y++) for(let x=179;x<=181;x++) setPx(x,y,40,40,41);
  for(const granularity of ['standard','fine']){
    const det=detectLamp(granularity);
    assert.equal(det.mode,'render');
    assert.equal(det.parts.length,6,'具有独立暗槽的同色侧件应单独拆分');
    assert.ok(det.parts.some(p=>p.bounds.x>=171&&p.bounds.x<=173&&p.bounds.width>=7&&p.bounds.width<=12&&p.bounds.height>=115));
    assert.ok(det.parts.some(p=>p.bounds.x>=180&&p.bounds.x<=183&&p.bounds.width>=30&&p.bounds.width<=35&&p.bounds.height>=115));
  }

  // 在同一明暗壳体上添加横贯外壳的深色机械接缝，缩放后也不应并回。
  for(let y=84;y<=86;y++) for(let x=95;x<=285;x++) setPx(x,y,40,40,41);
  assert.equal(hasWholeHead(detectScaledRender(rgba,w,h,.75).parts,.75),false,'缩放后必须保留横贯灯头的暗接缝');
});

test('detectFromImage：单色哑光米白3D产品（顶/底倒角+暗槽亮白镜头+渐变影棚底）在标准与精细档均无倒角碎条且保住亮色圆镜',()=>{
  const w=512,h=384,rgba=new Uint8ClampedArray(w*h*4);
  for(let y=0;y<h;y++) for(let x=0;x<w;x++){
    const t=(x/w)*0.55+(y/h)*0.45;
    const dx=(x-w*0.52)/(w*0.55),dy=(y-h*0.45)/(h*0.55);
    const vig=14*Math.min(1,dx*dx+dy*dy);
    const p=(y*w+x)*4;
    rgba[p]=Math.round(228+10*t-vig); rgba[p+1]=Math.round(226+10*t-vig); rgba[p+2]=Math.round(222+8*t-vig); rgba[p+3]=255;
  }
  const setPx=(x,y,r,g,b)=>{
    if(x<0||y<0||x>=w||y>=h) return;
    const p=(y*w+x)*4; rgba[p]=Math.max(0,Math.min(255,Math.round(r))); rgba[p+1]=Math.max(0,Math.min(255,Math.round(g))); rgba[p+2]=Math.max(0,Math.min(255,Math.round(b))); rgba[p+3]=255;
  };
  const sdBox=(px,py,cx,cy,hx,hy,rad)=>{
    const qx=Math.abs(px-cx)-(hx-rad),qy=Math.abs(py-cy)-(hy-rad);
    return Math.hypot(Math.max(qx,0),Math.max(qy,0))+Math.min(Math.max(qx,qy),0)-rad;
  };
  for(let y=228;y<=332;y++) for(let x=116;x<=376;x++){
    const nx=(x-246)/124,ny=(y-282)/48,ell=nx*nx+ny*ny;
    if(ell>1) continue;
    let v=ny<0.25?(236+nx*10-ny*12-Math.max(0,-nx)*26):(205-(ny-0.25)*48+nx*16);
    if(ell>0.84&&ell<=0.94&&ny>-0.1) v-=24;
    if(ell>0.94) v=Math.min(v,146);
    setPx(x,y,v,v-2,v-6);
  }
  for(let y=148;y<=278;y++){
    const t=(y-148)/130,flare=t>0.65?((t-0.65)/0.35)**2*36:0;
    const xL=Math.round(156-flare),xR=Math.round(218+flare*0.45);
    for(let x=xL;x<=xR;x++){
      const u=(x-xL)/Math.max(1,xR-xL);
      let v=u<0.28?166+u*110:226-(u-0.28)*14-t*10;
      if(x===xL||x===xL+1) v-=24;
      setPx(x,y,v,v-2,v-6);
    }
  }
  for(let y=44;y<=156;y++) for(let x=138;x<=378;x++){
    const d=sdBox(x,y,258,100,118,52,14);
    if(d>0) continue;
    const nx=(x-258)/118,ny=(y-100)/52;
    let v=224+nx*10-ny*16;
    if(d>-5&&ny<-0.5) v=d>-2.5?246:196;
    if(d>-5.5&&ny>0.55) v=d>-2.5?168:188;
    if(d>-1.3) v=Math.min(v,142);
    setPx(x,y,v,v-2,v-5);
  }
  for(let y=62;y<=138;y++) for(let x=156;x<=224;x++){
    const d=sdBox(x,y,190,100,32,34,10);
    if(d>0) continue;
    const rLens=Math.hypot(x-190,y-100);
    if(rLens<=15.5){
      const v=rLens>13.5?172:244-(rLens/15.5)*8;
      setPx(x,y,v,v-1,v-2);
    }else{
      const v=d>-3.5?118:178+((x-190)/32)*16-((y-100)/34)*14;
      setPx(x,y,v,v-2,v-4);
    }
  }
  for(const granularity of ['standard','fine']){
    const minAreaFactor=granularity==='fine'?0.00055:0.00065;
    const det=vectorize.detectFromImage(rgba,w,h,{
      minPixels:Math.round(w*h/9000),minArea:w*h*minAreaFactor,maxParts:granularity==='fine'?22:16,granularity
    });
    assert.equal(det.mode,'render',`granularity=${granularity} 应走三维轮廓通道`);
    assert.equal(det.parts.length,5,granularity);
    const neckIndex=det.parts.findIndex(part=>vectorize.pointInPolygon({x:186,y:192},part.points));
    const base=det.parts.find(part=>vectorize.pointInPolygon({x:270,y:300},part.points));
    assert.ok(neckIndex>=0&&base,granularity);
    const neck=det.parts[neckIndex];
    assert.ok(Math.abs(neck.bounds.y+neck.bounds.height-279)<=3,'灯臂应延续至可见的横向接缝');
    assert.ok(neck.bounds.x+neck.bounds.width<=238,'灯头底沿不能延伸到灯臂轮廓内');
    assert.ok(base.layout.connections.includes(neckIndex),'支架与底座应保持装配连接');
    for(const pt of [{x:155,y:266},{x:206,y:275}]){
      assert.ok(vectorize.pointInPolygon(pt,neck.points),granularity);
      assert.ok(!vectorize.pointInPolygon(pt,base.points),'遮挡处的像素只归入支架');
    }
    assert.ok(vectorize.pointInPolygon({x:205,y:283},base.points),'横缝下方仍属于底座');
    const lens=det.parts.find(p=>p.bounds.x>=165&&p.bounds.x<=195&&p.bounds.y>=75&&p.bounds.y<=110&&p.bounds.width<=42);
    assert.ok(lens,`granularity=${granularity} 应完整检出暗凹槽内亮白圆形镜头而不当背景透孔误删`);
    assert.ok(Math.abs(lens.bounds.width-31)<1.5&&Math.abs(lens.bounds.height-31)<1.5,'镜片外径应包含亮芯外的暗环');
    assert.equal(lens.layout.depthLayer,2,'镜片保持在凹槽内');
  }
  for(const factor of [.5,.75,1.5,2]){
    const scaled=detectScaledRender(rgba,w,h,factor);
    assert.equal(scaled.parts.length,5,factor+' 倍的台灯应保留 5 件');
    const stem=scaled.parts.find(p=>vectorize.pointInPolygon({x:186*factor,y:192*factor},p.points));
    assert.ok(stem&&Math.abs((stem.bounds.y+stem.bounds.height)/factor-279)<=4,'缩放后支架应落在底座接缝上 '+factor);
    const lens=scaled.parts.find(p=>p.layout.depthLayer===2);
    assert.ok(lens&&Math.abs(lens.bounds.width/factor-31)<=2,'缩放后应保留完整镜片 '+factor);
  }
});

test('detectFromImage：暗镜头筒内的亮白反光镜片双向内嵌补检不漏拆，且单一圆角倒角盒/受光球体不被误拆或劫持回线稿',()=>{
  // 1) 暗筒亮镜片相机
  const cw=400,ch=300,cRgba=new Uint8ClampedArray(cw*ch*4);
  for(let i=0;i<cw*ch;i++){ cRgba[i*4]=244; cRgba[i*4+1]=245; cRgba[i*4+2]=248; cRgba[i*4+3]=255; }
  const fillR=(buf,w,x0,y0,x1,y1,col)=>{ for(let y=y0;y<=y1;y++) for(let x=x0;x<=x1;x++){ const p=(y*w+x)*4; buf[p]=col[0]; buf[p+1]=col[1]; buf[p+2]=col[2]; } };
  fillR(cRgba,cw,70,95,330,240,[168,172,178]);
  fillR(cRgba,cw,70,95,130,240,[68,72,78]);
  fillR(cRgba,cw,150,62,245,95,[152,156,162]);
  fillR(cRgba,cw,150,94,245,96,[75,78,82]);
  fillR(cRgba,cw,270,74,310,95,[118,122,128]);
  for(let y=114;y<=222;y++) for(let x=171;x<=279;x++){
    const d=Math.hypot(x-225,y-168);
    if(d<=52){ const p=(y*cw+x)*4; cRgba[p]=52; cRgba[p+1]=56; cRgba[p+2]=62; }
    if(d<=24){ const p=(y*cw+x)*4; cRgba[p]=236; cRgba[p+1]=239; cRgba[p+2]=242; }
  }
  for(const granularity of ['standard','fine']){
    const det=vectorize.detectFromImage(cRgba,cw,ch,{minPixels:Math.round(cw*ch/9000),minArea:cw*ch*0.00055,maxParts:16,granularity});
    assert.equal(det.mode,'render');
    assert.equal(det.parts.length,6,`granularity=${granularity} 应拆出含暗筒亮白镜片的全部 6 件，实际 ${det.parts.length}`);
    const lens=det.parts.find(part=>part.layout.depthLayer===2);
    assert.ok(lens, granularity);
    let intersection=0,union=0;
    for(let y=140;y<=196;y++) for(let x=197;x<=253;x++){
      const expected=Math.hypot(x-225,y-168)<=24;
      const actual=vectorize.pointInPolygon({x:x+.5,y:y+.5},lens.points);
      if(expected&&actual) intersection++;
      if(expected||actual) union++;
    }
    assert.ok(intersection/union>=.94, granularity+' 镜片 IoU '+intersection/union);
  }

  // 2) 负对照：单一带倒角受光白盒（在 standard 与 fine 下均保持 1 件 render，不得误切倒角或误切回 lineart）
  const bw=360,bh=280,bRgba=new Uint8ClampedArray(bw*bh*4);
  for(let i=0;i<bw*bh;i++){ bRgba[i*4]=240; bRgba[i*4+1]=240; bRgba[i*4+2]=242; bRgba[i*4+3]=255; }
  for(let y=60;y<=220;y++) for(let x=70;x<=290;x++){
    const qx=Math.abs(x-180)-89,qy=Math.abs(y-140)-59;
    const d=Math.hypot(Math.max(qx,0),Math.max(qy,0))+Math.min(Math.max(qx,qy),0)-16;
    if(d>0) continue;
    const ny=(y-140)/75,nx=(x-180)/105;
    let v=212+nx*12-ny*22;
    if(d>-5&&ny<-0.5) v=d>-2.5?242:186;
    if(d>-5&&ny>0.5) v=d>-2.5?160:182;
    if(d>-1.2) v=Math.min(v,140);
    const p=(y*bw+x)*4; bRgba[p]=Math.round(v); bRgba[p+1]=Math.round(v); bRgba[p+2]=Math.round(v-2);
  }
  for(const granularity of ['standard','fine']){
    const det=vectorize.detectFromImage(bRgba,bw,bh,{minPixels:Math.round(bw*bh/9000),minArea:bw*bh*0.00055,maxParts:22,granularity});
    assert.equal(det.mode,'render',`单一倒角白盒 (${granularity}) 不应被线稿兜底劫持`);
    assert.equal(det.parts.length,1,`单一倒角白盒 (${granularity}) 应严格保持 1 个整体部件，实际 ${det.parts.length}`);
  }
});

test('detectFromImage：识别与浅色背景仅相差数个色阶的三个台灯部件', () => {
  const {rgba, w, h, fill} = makeDrawCanvas(300, 340, [242, 241, 239]);
  fill([[72, 40], [224, 40], [254, 96], [45, 96]], [235, 234, 232]);
  fill([[135, 99], [163, 99], [169, 246], [132, 246]], [230, 229, 227]);
  fill([[103, 249], [195, 249], [230, 284], [71, 284]], [234, 233, 231]);

  for (const granularity of ['coarse', 'standard', 'fine']) {
    const result = vectorize.detectFromImage(rgba, w, h, {granularity, minArea: 60});
    assert.equal(result.mode, 'render', granularity);
    assert.equal(result.parts.length, 3, granularity);
    const boxes = result.parts.map(part => part.bounds).sort((a, b) => a.y - b.y);
    const expectedWidths = [209, 37, 159];
    const expectedTops = [40, 99, 249];
    for (let i = 0; i < boxes.length; i++) {
      assert.ok(Math.abs(boxes[i].width - expectedWidths[i]) <= 6, granularity);
      assert.ok(Math.abs(boxes[i].y - expectedTops[i]) <= 6, granularity);
    }
  }
});

test('detectFromImage：低对比度补检排除均匀背景、细线框和柔和投影', () => {
  const bg = [242, 241, 239];
  const empty = makeDrawCanvas(256, 192, bg);
  const outline = makeDrawCanvas(256, 192, bg);
  outline.poly([[64, 40], [190, 40], [190, 115], [64, 115]], 4, [234, 233, 231]);
  const shadow = makeDrawCanvas(256, 192, bg);
  for (let y = 0; y < shadow.h; y++) {
    for (let x = 0; x < shadow.w; x++) {
      const falloff = Math.max(0, 1 - ((x - 128) / 82) ** 2 - ((y - 116) / 47) ** 2);
      const value = Math.round(10 * falloff);
      const p = (y * shadow.w + x) * 4;
      shadow.rgba[p] -= value;
      shadow.rgba[p + 1] -= value;
      shadow.rgba[p + 2] -= value;
    }
  }
  for (const {rgba, w, h} of [empty, outline, shadow]) {
    assert.equal(vectorize.detectFromImage(rgba, w, h, {minArea: 60}).parts.length, 0);
  }
});

test('detectFromImage：金属外壳的轮廓反光并回主体，保留封闭的网罩和旋钮', () => {
  const w = 384, h = 288;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const roundedBox = (x, y, cx, cy, hw, hh, radius) => {
    const dx = Math.abs(x - cx) - hw + radius;
    const dy = Math.abs(y - cy) - hh + radius;
    return Math.hypot(Math.max(0, dx), Math.max(0, dy)) + Math.min(0, Math.max(dx, dy)) - radius;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const boundary = roundedBox(x, y, 191, 143, 151, 100, 27);
      let value = 216 + (x / w) * 5 - (y / h) * 14;
      if (boundary <= 0) {
        value = 187 - (x - 40) * .32 - (y - 44) * .3 + Math.max(0, 1 + boundary / 12) * 10;
        const reflection = ((x - 329) / 29) ** 2 + ((y - 59) / 18) ** 2;
        if (reflection <= 1) value += 38 * (1 - reflection * .35);
        if (roundedBox(x, y, 163, 121, 108, 46, 16) <= 0) value = 40 + (y - 83) * .27;
        const knobRadius = Math.hypot(x - 224, y - 199);
        if (knobRadius <= 12) value = knobRadius > 10 ? 42 : 160 + (x - 222) * 3 - (y - 199) * 2;
        if (boundary >= -1.4) value = Math.min(value, 72);
      }
      const p = (y * w + x) * 4;
      rgba[p] = rgba[p + 1] = rgba[p + 2] = value;
      rgba[p + 3] = 255;
    }
  }
  const detected = vectorize.detectFromImage(rgba, w, h, {
    granularity: 'fine', maxParts: 22, minArea: w * h * .00055, minPixels: Math.round(w * h / 9000)
  });
  assert.equal(detected.mode, 'render');
  assert.equal(detected.parts.length, 3);
  const [housing, grille, knob] = detected.parts;
  assert.ok(vectorize.pointInPolygon({x: 329, y: 59}, housing.points), '倒角反光归入外壳轮廓');
  assert.ok(vectorize.pointInPolygon({x: 163, y: 121}, grille.points), '网罩仍是独立部件');
  assert.ok(vectorize.pointInPolygon({x: 224, y: 199}, knob.points), '小旋钮仍是独立部件');
});

test('detectFromImage：按原图校准带薄边的圆形及斜置椭圆内嵌件，避免将噪声当成外圈或把菱形改成圆形',()=>{
  for(const {rx,ry,angle=0,rim=0,noise=0,diamond=false} of [
    {rx:12,ry:12,rim:2},
    {rx:18,ry:23,rim:2.3,angle:.48,noise:2},
    {rx:12,ry:12,noise:10},
    {rx:9,ry:9,noise:7},
    {rx:16,ry:16,diamond:true}
  ]){
    const {w,h,rgba}=makeDrawCanvas(360,280,[247,246,245]);
    const expected=new Uint8Array(w*h);
    for(let y=0;y<h;y++) for(let x=0;x<w;x++){
      const dx=x-184,dy=y-138;
      const u=(dx*Math.cos(angle)+dy*Math.sin(angle))/rx;
      const v=(dy*Math.cos(angle)-dx*Math.sin(angle))/ry;
      const r=diamond?Math.abs(u)+Math.abs(v):Math.hypot(u,v);
      let value=247;
      if(x>=w*.12&&x<=w*.88&&y>=h*.22&&y<=h*.81) value=194-dx*.07+dy*.08;
      if(Math.abs(dx)<=w*.18&&Math.abs(dy)<=h*.22){
        value=(Math.abs(dx)>w*.17||Math.abs(dy)>h*.205)?71:147+.18*dx-.23*dy;
      }
      if(r<=1){
        expected[y*w+x]=1;
        value=r<=1-rim/rx?238-r*5:121;
      }
      value+=noise*Math.sin(x*1.764+y*71.76+x*y);
      const p=(y*w+x)*4;
      rgba[p]=value; rgba[p+1]=value-1; rgba[p+2]=value-2;
    }
    const det=vectorize.detectFromImage(rgba,w,h,{granularity:'standard',minArea:66,minPixels:11,maxParts:16});
    assert.equal(det.parts.length,3);
    const inset=det.parts.find(p=>p.layout.depthLayer===2);
    assert.ok(inset);
    let intersection=0,union=0;
    for(let y=0;y<h;y++) for(let x=0;x<w;x++){
      const actual=vectorize.pointInPolygon({x:x+.5,y:y+.5},inset.points);
      if(expected[y*w+x]||actual) union++;
      if(expected[y*w+x]&&actual) intersection++;
    }
    if(diamond){
      // 斜边经过像素中心，按四个尖角和四条斜边外的点验证，防止误圆化。
      for(const sx of [-1,1]) for(const sy of [-1,1]){
        const contains=(dx,dy)=>vectorize.pointInPolygon({x:184.5+sx*dx,y:138.5+sy*dy},inset.points);
        assert.ok(contains(14,0)&&contains(0,14)&&!contains(9,9));
      }
    }else assert.ok(intersection/union>=.95,JSON.stringify({rx,ry,rim,noise,iou:intersection/union}));
  }
});

test('detectFromImage：横贯底座的明暗分界不会把上方支架拉进底座',()=>{
  const {w,h,rgba,fill}=makeDrawCanvas(300,260,[236,236,236]);
  fill([[128,45],[172,45],[172,165],[128,165]],[158,158,158]);
  fill([[60,165],[240,165],[240,189],[60,189]],[160,160,160]);
  fill([[60,189],[240,189],[240,223],[60,223]],[147,147,147]);
  for(const granularity of ['standard','fine']){
    const det=vectorize.detectFromImage(rgba,w,h,{granularity,minArea:50});
    assert.equal(det.parts.length,2,granularity);
    const stem=det.parts.find(p=>vectorize.pointInPolygon({x:150,y:80},p.points));
    assert.ok(stem&&Math.abs(stem.bounds.y+stem.bounds.height-165)<=2,granularity);
  }
});

function makeGroundShadowScene({mirror=false, shadow=true, feet=false, transparent=false}={}) {
  const w=400, h=300, rgba=new Uint8ClampedArray(w*h*4);
  for(let y=0;y<h;y++) for(let x=0;x<w;x++){
    const sx=mirror?w-1-x:x;
    const i=(y*w+x)*4;
    const drop=shadow?130*Math.exp(-(((sx-296)/67)**2+((y-232)/16)**2)):0;
    let r=219-drop,g=208-drop,b=201-drop,a=transparent?0:255;
    if(sx>=55&&sx<=310&&y>=57&&y<=232){
      r=g=b=166-(sx-55)*.26-(y-57)*.21;
      a=255;
      if(sx>=78&&sx<=269&&y>=85&&y<=160) r=g=b=44+.1*(y-85);
      if(Math.hypot(sx-187,y-198)<=14) r=g=b=202;
    }
    if(feet&&((sx>=79&&sx<=118)||(sx>=245&&sx<=284))&&y>=233&&y<=239){
      r=g=b=35;
      a=255;
    }
    rgba[i]=r; rgba[i+1]=g; rgba[i+2]=b; rgba[i+3]=a;
  }
  return {w,h,rgba};
}

test('detectFromImage：向左右延伸的渐变地影不拆件，也不拉长金属外壳',()=>{
  for(const mirror of [false,true]){
    const {w,h,rgba}=makeGroundShadowScene({mirror});
    for(const granularity of ['coarse','standard','fine']){
      const det=vectorize.detectFromImage(rgba,w,h,{granularity,minArea:66,maxParts:22,minPixels:13});
      assert.equal(det.parts.length,3,granularity);
      const box=det.parts[0].bounds;
      assert.ok(Math.abs(box.x-(mirror?89:55))<=2&&Math.abs(box.width-256)<=2,JSON.stringify(box));
      assert.ok(Math.abs(box.y+box.height-233)<=2,JSON.stringify(box));
      assert.ok(vectorize.pointInPolygon({x:mirror?212:187,y:198},det.parts[2].points),'保留亮色旋钮');
    }
  }
});

test('detectFromImage：不透明底、透明底及渐变投影中的薄黑色脚垫保留实体轮廓',()=>{
  for(const options of [{shadow:false},{shadow:false,transparent:true},{shadow:true}]){
    const {w,h,rgba}=makeGroundShadowScene({...options,feet:true});
    const det=vectorize.detectFromImage(rgba,w,h,{granularity:'fine',minArea:66,maxParts:22,minPixels:13});
    for(const x of [95,260]){
      assert.ok(det.parts.some(p=>vectorize.pointInPolygon({x,y:236},p.points)),JSON.stringify({options,x}));
    }
    assert.ok(!det.parts.some(p=>vectorize.pointInPolygon({x:316,y:230},p.points)));
  }
});

test('detectFromImage：受光球体的矢量轮廓贴合原图像素边界',()=>{
  const {w,h,rgba}=makeDrawCanvas(240,240,[244,244,246]);
  const inside=(x,y)=>(x-120)**2+(y-120)**2<=75**2;
  for(let y=45;y<=195;y++) for(let x=45;x<=195;x++){
    if(!inside(x,y)) continue;
    const dx=(x-120)/75,dy=(y-120)/75;
    const v=95+135*Math.max(0,-.45*dx-.55*dy+.7*Math.sqrt(Math.max(0,1-dx*dx-dy*dy)));
    const i=(y*w+x)*4;
    rgba[i]=v; rgba[i+1]=v*.92; rgba[i+2]=v*.86;
  }
  const det=vectorize.detectFromImage(rgba,w,h,{granularity:'fine',minArea:50});
  assert.equal(det.parts.length,1);
  let union=0,intersection=0;
  for(let y=0;y<h;y++) for(let x=0;x<w;x++){
    const expected=inside(x,y),actual=vectorize.pointInPolygon({x:x+.5,y:y+.5},det.parts[0].points);
    if(expected||actual) union++;
    if(expected&&actual) intersection++;
  }
  assert.ok(intersection/union>=.99,'球体轮廓 IoU '+intersection/union);
  for(const factor of [.35,.5,.75,1.5,2,3]){
    const scaled=detectScaledRender(rgba,w,h,factor);
    assert.equal(scaled.parts.length,1,factor+' 倍缩放后的球体暗面不应单独成件');
  }
  // 同一受光曲面加上真实的高对比内嵌件，检查其边界仍能检出。
  for(let y=85;y<=115;y++) for(let x=85;x<=115;x++){
    if(Math.hypot(x-100,y-100)>15) continue;
    const p=(y*w+x)*4;
    rgba[p]=rgba[p+1]=rgba[p+2]=28;
  }
  const withButton=detectScaledRender(rgba,w,h,1.5);
  assert.ok(withButton.parts.some(p=>p.layout.depthLayer===1&&Math.abs(p.bounds.width-45)<4));
});

test('detectFromImage：浓接地影的边缘收回且保留暖色实体脚垫', () => {
  const w = 400, h = 300;
  for (const warmFoot of [false, true]) {
    const rgba = new Uint8ClampedArray(w * h * 4);
    const classification = (x, y) => {
      const dx = Math.abs(x - 182) - 116;
      const dy = Math.abs(y - 137) - 70;
      const shell = Math.hypot(Math.max(0, dx), Math.max(0, dy)) + Math.min(0, Math.max(dx, dy)) <= 16;
      if (shell) return 'shell';
      const horizontalFoot = (x >= 86 && x <= 124) || (x >= 245 && x <= 283);
      if (horizontalFoot && y >= 222 && y <= 234) return 'foot';
      return 'ground';
    };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const drop = 105 * Math.exp(-(((x - 215) / 129) ** 2 + ((y - 228) / 5) ** 2));
        const warmth = 1 - drop / 300;
        let r = 216 - drop, g = r - 12 * warmth, b = r - 19 * warmth;
        const material = classification(x, y);
        if (material === 'shell') {
          r = g = b = 180 - .31 * (x - 50) - .26 * (y - 51);
          if (x >= 78 && x <= 269 && y >= 85 && y <= 160) r = g = b = 44 + .1 * (y - 85);
          if (Math.hypot(x - 187, y - 198) <= 14) r = g = b = 202;
        }
        if (material === 'foot') {
          [r, g, b] = warmFoot ? [43, 33.65, 26] : [26, 26, 26];
        }
        const i = (y * w + x) * 4;
        rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
      }
    }
    const detection = vectorize.detectFromImage(rgba, w, h, {
      granularity: 'fine', maxParts: 22, minArea: 66, minPixels: 13
    });
    assert.equal(detection.mode, 'render');
    const covered = (x, y) => detection.parts.some(part => vectorize.pointInPolygon({x, y}, part.points));
    let shadowPixels = 0, retainedFootPixels = 0, footPixels = 0;
    for (let y = 210; y < 260; y++) {
      for (let x = 42; x < 350; x++) {
        const material = classification(x, y);
        if (material === 'foot') footPixels++;
        if (!covered(x, y)) continue;
        if (material === 'ground') shadowPixels++;
        if (material === 'foot') retainedFootPixels++;
      }
    }
    assert.ok(shadowPixels <= 250, '误纳阴影像素：' + shadowPixels);
    assert.ok(retainedFootPixels >= footPixels * .94, '保留脚垫像素：' + retainedFootPixels + '/' + footPixels);
    for (const x of [105, 265]) assert.ok(covered(x, 230), '保留两只脚垫的中心');
  }
});
