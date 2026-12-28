const test=require('node:test'),assert=require('node:assert/strict');
const {warp,correspondences,isInk}=require('./dist/product-input.js');
const model=require('./dist/shape-model.js');
const {partPalette}=require('./dist/block-render.js');
const shape={id:'body',name:'机身',shape:'rectangle',x:45,y:40,width:40,height:30,angle:0,z:0,depth:20};
test('指环产品输入已按机位投影，侧视和俯视不要求补画被遮住的孔',()=>{
  const {cameraDirective}=require('./dist/product-input.js');
  const asset={draft:{parts:[shape]},render:{mold:{clay:{assembly:'grip'}}}};
  const describe=(azimuth,elevation=18)=>cameraDirective(asset,{azimuth,elevation});
  for(const azimuth of [32,328,0])assert.match(describe(azimuth),/already in the target view.*open finger ring.*visible buttons/);
  for(const directive of [describe(90),describe(270),describe(0,85)])assert.match(directive,/all occlusions.*solid side walls/);
  asset.render.mold.clay.assembly='studio';
  assert.doesNotMatch(describe(32),/already in the target view/);
});
function compare(edit={},old=shape){
  return correspondences({draft:{productBase:{blobId:'input',parts:[old]},reference:{blobId:'input'},parts:[{...old,...edit}]}},model);
}
test('Camera-only and depth-only changes leave the input pixels unchanged',()=>{
  const pixels=new Uint8ClampedArray(80*80*4).fill(255);
  assert.equal(warp(pixels,80,80,compare()),pixels);
  assert.equal(warp(pixels,80,80,compare({depth:30})),pixels);
  assert.deepEqual(compare({depth:30}).changes[0].fields,['depth 20 to 30']);
  assert.equal(compare({color:'#000000'}).regions.length,0);
});
test('A moved visible surface maps back to its original photograph coordinates',()=>{
  const old={...shape,photoBox:{x:23,y:18,width:24,height:12}};
  const edits=compare({x:51,width:30},old);
  assert.equal(edits.regions[0].part.x,29);
  assert.equal(edits.regions[0].part.width,18);
  const pixels=new Uint8ClampedArray(80*80*4);
  for(let i=0;i<6400;i++)pixels[4*i]=i%80;
  const warped=warp(pixels,80,80,edits);
  assert.ok(Math.abs(warped[4*(18*80+29)]-23)<=1);
});
test('Ink detection excludes saturated product photographs on white backgrounds',()=>{
  const pixels=new Uint8ClampedArray(400).fill(255);
  assert.equal(isInk(pixels),false);
  for(let i=0;i<40;i+=4)pixels.fill(20,i,i+3);
  assert.equal(isInk(pixels),true);
  for(let i=0;i<40;i+=4)pixels[i]=245;
  assert.equal(isInk(pixels),false);
});
test('Adjacent named finishes keep distinct colours',()=>{
  const palette=partPalette({draft:{parts:[shape,{...shape,id:'top',name:'顶盖'}]}},'哑光黑色机身和银色顶盖');
  assert.deepEqual(palette.map(p=>p.color),['#222326','#a5adb8']);
});
test('Oblique sketch projection respects signed yaw and keeps all corners on canvas',()=>{
  const {plane}=require('./dist/product-input.js');
  for(const [w,h] of [[1024,768],[1800,360],[500,700]]){
    for(const azimuth of [331,32]){
      const {a,b,d}=plane({azimuth,elevation:24},w,h);
      assert.ok(a>0&&a<=1&&d>0&&d<=1);
      assert.ok(w*Math.abs(b)+h*d<=h+1e-8);
      const expected=Math.tan(azimuth*Math.PI/180)*Math.sin(24*Math.PI/180);
      assert.ok(Math.abs(b/a-expected)<1e-8);
    }
  }
  for(const azimuth of [0,90,180,270,NaN])assert.equal(plane({azimuth,elevation:24},800,600),null);
});
test('Prompt anchors an edited dimension to an unchanged part only',t=>{
  const {describe}=require('./dist/product-input.js');
  const peer={...shape,id:'base',name:'底座',width:50};
  const asset={draft:{lineage:{parts:[shape,peer]},parts:[{...shape,width:32},peer]}};
  const previous=global.WuyingShapeModel;
  global.WuyingShapeModel=model;
  t.after(()=>{global.WuyingShapeModel=previous});
  assert.match(describe(asset),/机身 width is 0.640 times 底座 width/);
  asset.draft.parts[1]={...peer,width:60};
  assert.doesNotMatch(describe(asset),/times/);
  asset.draft.parts=[shape,peer];
  assert.equal(describe(asset),'');
});
test('cameraDirective covers oblique, eye-level, strict side, rear, top-down and asymmetric landmarks',()=>{
  const {cameraDirective,plane}=require('./dist/product-input.js');
  const kettle={draft:{parts:[
    {id:'body',name:'壶身',x:500,y:420,width:220,height:260},
    {id:'spout',name:'壶嘴',x:300,y:400,width:120,height:140},
    {id:'handle',name:'把手',x:690,y:420,width:110,height:180}
  ]}};
  const leftOblique=cameraDirective(kettle,{azimuth:-29,elevation:24});
  assert.match(leftOblique,/LEFT side face on the left/);
  assert.match(leftOblique,/rise from left to right/);
  assert.match(leftOblique,/壶嘴 on the LEFT side/);
  assert.match(leftOblique,/把手 on the RIGHT side/);
  const rightEye=cameraDirective(kettle,{azimuth:32,elevation:0});
  assert.match(rightEye,/RIGHT side face on the right/);
  assert.match(rightEye,/remain horizontal/);
  assert.ok(plane({azimuth:32,elevation:0},1024,768));
  const strictSide=cameraDirective(kettle,{azimuth:90,elevation:5});
  assert.match(strictSide,/Strict RIGHT side profile/);
  assert.match(strictSide,/near\/foreground/);
  const rearOblique=cameraDirective(kettle,{azimuth:145,elevation:18});
  assert.match(rearOblique,/Rear-right oblique view/);
  assert.match(rearOblique,/壶嘴 on the RIGHT side/);
  const topDown=cameraDirective(kettle,{azimuth:0,elevation:56});
  assert.match(topDown,/Steep high-angle top-down view/);
  // Symmetric pair should not emit false asymmetric landmarks.
  const sym={draft:{parts:[
    {id:'top',name:'桌面',x:500,y:300,width:400,height:40},
    {id:'l',name:'左腿',x:350,y:450,width:30,height:200},
    {id:'r',name:'右腿',x:650,y:450,width:30,height:200}
  ]}};
  assert.doesNotMatch(cameraDirective(sym,{azimuth:-29,elevation:24}),/asymmetric orientation/);
});
test('Changing lampshade finish preserves locked neighbours and resolves colour inside finish',()=>{
  const lamp={draft:{parts:[{...shape,name:'上盖 01'},{...shape,id:'stem',name:'支杆 02',locked:true,color:'#aaaaaa'}]}};
  const a=partPalette(lamp,'灯罩哑光白色塑料，支杆红色金属');
  const b=partPalette(lamp,'灯罩海蓝色拉丝金属，支杆黑色塑料');
  assert.deepEqual([a[0].color,a[0].material],['#fafafa','哑光塑料']);
  assert.deepEqual([b[0].color,b[0].material],['#0077be','拉丝金属']);
  assert.deepEqual(a[1],b[1]);
});
test('Oblique describe preserves locked rigidity and estimateBackground detects studio tone',t=>{
  const {describe,estimateBackground}=require('./dist/product-input.js');
  const peer={...shape,id:'base',name:'底座',width:50,locked:true};
  const asset={draft:{lineage:{parts:[shape,peer]},parts:[{...shape,width:32},peer]}};
  const previous=global.WuyingShapeModel;
  global.WuyingShapeModel=model;
  t.after(()=>{global.WuyingShapeModel=previous});
  const text=describe(asset,{azimuth:-29,elevation:24});
  assert.match(text,/机身 width is 0.640 times 底座 width/);
  assert.match(text,/keep unchanged locked parts strictly rigid: 底座/);
  assert.match(describe(asset,{azimuth:0,elevation:0}),/keep unchanged locked parts strictly rigid: 底座/);
  const gray=new Uint8ClampedArray(64*64*4);
  for(let i=0;i<gray.length;i+=4){gray[i]=232;gray[i+1]=234;gray[i+2]=238;gray[i+3]=255;}
  assert.equal(estimateBackground(gray,64,64),'#e8eaee');
});

test('steep pitch takes priority over side and rear instructions',()=>{
  const {cameraDirective}=require('./dist/product-input.js');
  for(const azimuth of [0,32,90,180,270])for(const elevation of [-85,85]){
    const prompt=cameraDirective({draft:{parts:[shape]}},{azimuth,elevation});
    assert.match(prompt,elevation>0?/top-down/:/bottom-up/);
    assert.doesNotMatch(prompt,/profile|oblique|rear elevation|closest to the viewer/);
  }
});

test('applyPartTint 保留已改色锁定件的颜色、保护未改色锁定件，且高光段不向青色漂移',t=>{
  const {applyPartTint}=require('./dist/product-input.js');
  const w=20,h=10;
  function makeMockCanvas(initPixels){
    let data=initPixels?new Uint8ClampedArray(initPixels):new Uint8ClampedArray(w*h*4);
    let pathPts=[];
    const ctx={
      fillStyle:'#fff',strokeStyle:'#fff',lineWidth:1,
      clearRect(){data.fill(0);},
      beginPath(){pathPts=[];},
      moveTo(x,y){pathPts.push([x,y]);},
      lineTo(x,y){pathPts.push([x,y]);},
      closePath(){},
      fill(){
        if(!pathPts.length)return;
        const xs=pathPts.map(p=>p[0]),ys=pathPts.map(p=>p[1]);
        const x0=Math.max(0,Math.floor(Math.min(...xs))),x1=Math.min(w-1,Math.ceil(Math.max(...xs)));
        const y0=Math.max(0,Math.floor(Math.min(...ys))),y1=Math.min(h-1,Math.ceil(Math.max(...ys)));
        for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++){
          const o=(y*w+x)*4;
          data[o]=255;data[o+1]=255;data[o+2]=255;data[o+3]=255;
        }
      },
      stroke(){},
      getImageData(){return {width:w,height:h,data:new Uint8ClampedArray(data)};},
      putImageData(img){data.set(img.data);}
    };
    return {width:w,height:h,getContext(){return ctx;},_data:()=>data};
  }
  const prevDoc=global.document;
  global.document={createElement:()=>makeMockCanvas()};
  t.after(()=>{global.document=prevDoc;});
  // 左半部 body (x=0..9) 浅灰未改色锁定件；右半部 handle (x=10..19) 深灰+高光带，改钴蓝 #3264C8 后锁定
  const pixels=new Uint8ClampedArray(w*h*4);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){
    const o=(y*w+x)*4;
    if(x<10){pixels[o]=220;pixels[o+1]=220;pixels[o+2]=220;pixels[o+3]=255;}
    else{
      const v=x>=17?180:60; // x>=17 模拟高光亮带（srcLum/meanLum > 1.5）
      pixels[o]=v;pixels[o+1]=v;pixels[o+2]=v;pixels[o+3]=255;
    }
  }
  const canvas=makeMockCanvas(pixels);
  const body={id:'body',shape:'rectangle',x:4.5,y:4.5,width:9,height:9,angle:0,locked:true,sampledColor:'#dcdcdc'};
  const handle={id:'handle',shape:'rectangle',x:14.5,y:4.5,width:9,height:9,angle:0,locked:true,color:'#3264c8',sampledColor:'#3c3c3c'};
  applyPartTint(canvas,model,[{part:handle,color:'#3264c8',rgb:[50,100,200]}],[body,handle]);
  const out=canvas._data();
  // 1) 未改色锁定件 body 保持原像素 (220,220,220)
  const bIdx=(5*w+4)*4;
  assert.deepEqual([out[bIdx],out[bIdx+1],out[bIdx+2]],[220,220,220]);
  // 2) 已改色后锁定的 handle 成功着色为钴蓝，且高光像素色相保持 ~220°（不漂移到 ~197° 青色）
  const hueOf=(r,g,b)=>{
    const mx=Math.max(r,g,b),mn=Math.min(r,g,b),d=mx-mn;
    if(!d)return 0;
    return mx===b?60*(((r-g)/d)+4):mx===g?60*(((b-r)/d)+2):60*(((g-b)/d)%6);
  };
  const midIdx=(5*w+13)*4;
  const hiIdx=(5*w+18)*4;
  assert.ok(out[midIdx+2]>out[midIdx+1]&&out[midIdx+1]>out[midIdx],'中灰区应呈蓝色');
  const midHue=hueOf(out[midIdx],out[midIdx+1],out[midIdx+2]);
  const hiHue=hueOf(out[hiIdx],out[hiIdx+1],out[hiIdx+2]);
  assert.ok(Math.abs(midHue-220)<3,`中灰区色相应接近 220°，实际 ${midHue.toFixed(1)}°`);
  assert.ok(Math.abs(hiHue-220)<3,`高光区色相应接近 220°，避免截断偏青，实际 ${hiHue.toFixed(1)}°`);
});

test('正视原图改色后再锁定（#45）：生成输入与合成底图均保留目标色，且锁定件在蒙版中受保护',async t=>{
  const {prepare}=require('./dist/product-input.js');
  const w=20,h=10;
  function makeCanvas(init){
    let data=init?new Uint8ClampedArray(init):new Uint8ClampedArray(w*h*4);
    let pathPts=[];
    const parseColor=hex=>{
      if(hex==='#000'||hex==='#000000')return [0,0,0,255];
      return [255,255,255,255];
    };
    const ctx={
      fillStyle:'#fff',strokeStyle:'#fff',lineWidth:1,lineJoin:'miter',lineCap:'butt',globalCompositeOperation:'source-over',filter:'none',
      save(){},restore(){},
      clearRect(){data.fill(0);},
      fillRect(x,y,rw,rh){
        const c=parseColor(ctx.fillStyle);
        for(let j=y;j<Math.min(h,y+rh);j++)for(let i=x;i<Math.min(w,x+rw);i++){
          const o=(j*w+i)*4;
          data[o]=c[0];data[o+1]=c[1];data[o+2]=c[2];data[o+3]=c[3];
        }
      },
      beginPath(){pathPts=[];},
      moveTo(x,y){pathPts.push([x,y]);},
      lineTo(x,y){pathPts.push([x,y]);},
      closePath(){},
      fill(){
        if(!pathPts.length)return;
        const xs=pathPts.map(p=>p[0]),ys=pathPts.map(p=>p[1]);
        const x0=Math.max(0,Math.floor(Math.min(...xs))),x1=Math.min(w-1,Math.ceil(Math.max(...xs)));
        const y0=Math.max(0,Math.floor(Math.min(...ys))),y1=Math.min(h-1,Math.ceil(Math.max(...ys)));
        const c=parseColor(ctx.fillStyle);
        for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++){
          const o=(y*w+x)*4;
          if(ctx.globalCompositeOperation==='destination-out'){data[o+3]=0;continue;}
          data[o]=c[0];data[o+1]=c[1];data[o+2]=c[2];data[o+3]=c[3];
        }
      },
      stroke(){},
      drawImage(src){
        const s=src._data();
        for(let i=0;i<data.length;i+=4){
          if(s[i+3]>0){data[i]=s[i];data[i+1]=s[i+1];data[i+2]=s[i+2];data[i+3]=s[i+3];}
        }
      },
      getImageData(){return {width:w,height:h,data:new Uint8ClampedArray(data)};},
      putImageData(img){data.set(img.data);}
    };
    return {width:w,height:h,getContext(){return ctx;},toBlob(cb){cb(new Blob([new Uint8Array(data)],{type:'image/png'}));},_data:()=>data};
  }
  const prevDoc=global.document,prevModel=global.WuyingShapeModel,prevComp=global.WuyingWorkspaceComposite;
  global.document={createElement:()=>makeCanvas()};
  global.WuyingShapeModel=model;
  global.WuyingWorkspaceComposite={
    draw:async(asset,store,canvas)=>{
      canvas.width=w;canvas.height=h;
      const d=canvas._data();
      for(let y=0;y<h;y++)for(let x=0;x<w;x++){
        const o=(y*w+x)*4;
        if(x<10){d[o]=0x88;d[o+1]=0x44;d[o+2]=0x33;d[o+3]=255;}
        else{d[o]=0xaa;d[o+1]=0xaa;d[o+2]=0xaa;d[o+3]=255;}
      }
    }
  };
  t.after(()=>{global.document=prevDoc;global.WuyingShapeModel=prevModel;global.WuyingWorkspaceComposite=prevComp;});
  const partA={id:'a',name:'左件',shape:'rectangle',x:4.5,y:4.5,width:9,height:9,angle:0,locked:true,color:'#3264c8',sampledColor:'#884433'};
  const partB={id:'b',name:'右件',shape:'rectangle',x:14.5,y:4.5,width:9,height:9,angle:0,locked:false,sampledColor:'#aaaaaa'};
  const asset={id:'x',width:w,height:h,layers:[{kind:'image',blobId:'img1',visible:true,opacity:1}],
    draft:{reference:{blobId:'img1'},parts:[partA,partB]}};
  const meta={size:{width:w,height:h},finishes:[{id:'a',color:'#3264c8'},{id:'b',color:'#aaaaaa'}]};
  const inputBlob=await prepare(asset,{},{azimuth:0,elevation:0},meta);
  assert.equal(meta.frontLocalEdit,true);
  const inputPx=new Uint8Array(await inputBlob.arrayBuffer());
  const origPx=new Uint8Array(await meta.originalImage.arrayBuffer());
  const maskPx=new Uint8Array(await meta.editMask.arrayBuffer());
  const aIdx=(5*w+4)*4, bIdx=(5*w+15)*4;
  // 1) 生成输入和合成底图中，已改色并锁定的左件均呈钴蓝（B > G > R），不退回 #884433
  assert.ok(inputPx[aIdx+2]>inputPx[aIdx+1]&&inputPx[aIdx+1]>inputPx[aIdx],'生成输入应保留锁定件新颜色');
  assert.ok(origPx[aIdx+2]>origPx[aIdx+1]&&origPx[aIdx+1]>origPx[aIdx],'合成底图应保留锁定件新颜色');
  // 2) 蒙版中，已改色并锁定的左件为黑（受保护不重绘），未锁右件为白（允许编辑）
  assert.equal(maskPx[aIdx],0,'已改色锁定件应受保护（蒙版为黑）');
  assert.equal(maskPx[bIdx],255,'未锁部件允许编辑（蒙版为白）');

  // 3) 若左件 A 同时改形（加宽）+ 改色后再锁定，右件 B 改红：A 中心蒙版仍为 0、B 中心为 255，且合成底图已保留 A 的改形与新颜色
  const prevImageData=global.ImageData;
  global.ImageData=class{constructor(d,iw,ih){this.data=d;this.width=iw;this.height=ih;}};
  t.after(()=>{global.ImageData=prevImageData;});
  const baseA={id:'a',name:'左件',shape:'rectangle',x:4.5,y:4.5,width:6,height:8,angle:0,sampledColor:'#884433'};
  const wideLockedA={...baseA,width:8,locked:true,color:'#3264c8'};
  const redB={...partB,color:'#cc2222'};
  const reshapedAsset={id:'x2',width:w,height:h,layers:[{kind:'image',blobId:'img1',visible:true,opacity:1}],
    draft:{reference:{blobId:'img1'},productBase:{blobId:'img1',parts:[baseA,partB]},parts:[wideLockedA,redB]}};
  const meta2={size:{width:w,height:h},finishes:[{id:'a',color:'#3264c8'},{id:'b',color:'#cc2222'}]};
  const inputBlob2=await prepare(reshapedAsset,{},{azimuth:0,elevation:0},meta2);
  const inputPx2=new Uint8Array(await inputBlob2.arrayBuffer());
  const origPx2=new Uint8Array(await meta2.originalImage.arrayBuffer());
  const maskPx2=new Uint8Array(await meta2.editMask.arrayBuffer());
  assert.equal(maskPx2[aIdx],0,'改形+改色后再锁定的 A 中心蒙版必须为 0');
  assert.equal(maskPx2[bIdx],255,'未锁改红的 B 中心蒙版必须为 255');
  assert.ok(origPx2[aIdx+2]>origPx2[aIdx+1]&&origPx2[aIdx+1]>origPx2[aIdx],'合成底图应保留改形锁定件的新颜色');
  assert.ok(inputPx2[bIdx]>inputPx2[bIdx+1]&&inputPx2[bIdx]>inputPx2[bIdx+2],'生成输入中 B 应被着红色');
});
