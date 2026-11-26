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
