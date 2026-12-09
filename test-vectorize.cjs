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
