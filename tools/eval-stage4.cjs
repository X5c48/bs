const {run}=require('./eval-lineart-robustness.cjs');
const rect=(x,y,w,h)=>[[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
const ring=(x,y,r)=>Array.from({length:64},(_,k)=>[x+r*Math.cos(k*Math.PI/32),y+r*Math.sin(k*Math.PI/32)]);
const samples={
 recorder:[rect(320,100,380,560),rect(367,156,286,185),ring(510,484,76),ring(510,484,29),ring(378,585,15),ring(642,585,15)],
 caliper:[rect(144,341,730,46),rect(146,190,50,151),rect(275,190,50,151),rect(428,265,208,76)],
 timer:[ring(510,386,258),ring(510,386,190),ring(510,386,26),rect(475,62,70,66)],
 dock:[rect(182,258,660,252),...Array.from({length:5},(_,i)=>rect(246+i*106,335,66,42)),ring(755,431,16)]
};
for(const [name,expect] of Object.entries(samples)){
 for(const wash of [false,true]){
 const result=run({name,expect,opts:{multiScale:true},build(c){
 if(wash){
 c.poly(rect(92,40,835,675),{r:2,v:195});
 for(let i=0;i<12;i++)c.line(174,675+i*2,820,675+i*2,{v:193,r:2});
 }
 expect.forEach(p=>c.poly(p,{r:2,v:36,wobble:0.7}));
 }});
 console.log(name,wash,result.hit,result.expect,result.extra,result.ious);
 if(!result.ok)process.exitCode=1;
 }
}

// Optional local regression. The annotated thresholds apply to this exact drawing only.
if(process.argv.includes('--ring')){
 const {decodePng}=require('./png-lib.cjs');
 const {detectFromImage,pointInPolygon}=require('../dist/vectorize.js');
 const {width:w,height:h,data,channels}=decodePng(require('fs').readFileSync(require('path').resolve(__dirname,'../../04_参考素材/e5deb26b3b19e0d1a2a87b20f7f3899e.png')));
 const rgba=new Uint8ClampedArray(w*h*4);
 for(let i=0;i<w*h;i++){
   rgba.set(data.subarray(i*channels,i*channels+3),i*4);
   rgba[i*4+3]=channels===4?data[i*channels+3]:255;
 }
 const original=new Uint32Array(rgba.buffer);
 for(const [scale,mirror,maxParts,bilinear] of [[1,false,12,false],[1,false,16,false],[1,true,16,false],
   [0.75,false,16,false],[0.75,true,16,false],[0.75,false,16,true],[0.75,true,16,true],
   [1.25,false,16,false],[1.25,true,16,false],[1.5,false,16,false],[1.5,true,16,false]]){
   const W=Math.round(w*scale),H=Math.round(h*scale);
   let buf;
   if(bilinear){
     buf=new Uint8ClampedArray(W*H*4);
     for(let y=0;y<H;y++){
       const fy=(y+.5)/scale-.5,y0=Math.max(0,Math.floor(fy)),y1=Math.min(h-1,y0+1),wy=fy-y0;
       for(let x=0;x<W;x++){
         const fx=(x+.5)/scale-.5,x0=Math.max(0,Math.floor(fx)),x1=Math.min(w-1,x0+1),wx=fx-x0;
         const sx0=mirror?w-1-x0:x0,sx1=mirror?w-1-x1:x1;
         const i00=(y0*w+sx0)*4,i10=(y0*w+sx1)*4,i01=(y1*w+sx0)*4,i11=(y1*w+sx1)*4,o=(y*W+x)*4;
         for(let c=0;c<4;c++)buf[o+c]=Math.round((rgba[i00+c]*(1-wx)+rgba[i10+c]*wx)*(1-wy)+(rgba[i01+c]*(1-wx)+rgba[i11+c]*wx)*wy);
       }
     }
   }else{
     const pixels=new Uint32Array(W*H);
     for(let i=0;i<pixels.length;i++){
       const x=Math.floor(i%W/scale),y=Math.floor(Math.floor(i/W)/scale);
       pixels[i]=original[y*w+(mirror?w-1-x:x)];
     }
     buf=new Uint8ClampedArray(pixels.buffer);
   }
   checkKeys(buf,W,H,scale,mirror,maxParts,bilinear);
 }
 function checkKeys(rgba,w,h,scale,mirror,maxParts,bilinear=false){
 const {parts}=detectFromImage(rgba,w,h,{minArea:w*h*.00065,minPixels:Math.round(w*h/9000),maxParts});
 const keys=[[356,119],[430,104],[438,135],[490,117]].map(([x,y])=>[(mirror?w-(x+1)*scale:x*scale),y*scale]);
 const matches=keys.map(([x,y])=>parts.filter(p=>p.bounds.width<95*scale&&p.bounds.height<70*scale&&pointInPolygon({x,y},p.points)));
 const boxes=parts.map(p=>p.bounds);
 const checks={
   topKeys:matches.every(m=>m.length===1)&&new Set(matches.flat()).size===4,
   ...((scale===1||bilinear&&scale===0.75)&&maxParts===16?{frontControl:parts.some(p=>p.panelRole==='滑键')&&parts.some(p=>p.panelRole==='面板框')}:{}),
   ...(!mirror&&scale===1&&{
   noMergedKeys:!parts.some(p=>p.bounds.width<w*.5&&keys.filter(([x,y])=>pointInPolygon({x,y},p.points)).length>1),
   shadow:!boxes.some(b=>b.y>600&&b.y+b.height>690),
   stick:boxes.some(b=>b.y<40&&b.x>500&&b.width>100&&b.width<165),
   trigger:boxes.some(b=>b.x>655&&b.y>360&&b.y<415&&b.height>120),
   sideKey:boxes.some(b=>b.x>650&&b.y>190&&b.y<250&&b.height<120)
   })
 };
 console.log('Ring drawing landmarks',scale,mirror,maxParts,bilinear?'bi':'nn',checks);
 if(!Object.values(checks).every(Boolean))process.exitCode=1;
 }
}
