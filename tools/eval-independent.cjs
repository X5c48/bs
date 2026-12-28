// Retrospective annotations on non-library products. Measures bounding boxes, not masks.
// node tools/eval-independent.cjs <directory containing the multi-product run>
const fs=require('node:fs'),path=require('node:path'),{decodePng}=require('./png-lib.cjs');
const {detectFromImage}=require('../dist/vectorize.js');
const cases={
  '3':[[219,215,539,141],[218,414,559,44],[249,315,451,63],[270,342,411,43],[658,343,99,78],[699,300,41,41]],
  '1':[[366,274,349,281],[714,304,189,203],[418,205,188,50],[196,253,175,144]],
  'product-nMvVFC/export':[[369,286,264,264],[412,258,143,68],[236,339,160,95],[598,290,129,158]],
  'product-MTBoLw/export':[[184,135,475,390],[286,220,316,201],[479,394,39,39]],
  'product-MGFajr/export':[[218,257,562,200],[225,400,567,191],[330,395,385,82],[412,418,289,65],[736,352,33,37]]
};
function iou([x,y,w,h],{bounds:b}){
  const overlap=(x,w,a,d)=>Math.max(0,Math.min(x+w,a+d)-Math.max(x,a));
  const area=overlap(x,w,b.x,b.width)*overlap(y,h,b.y,b.height);
  return area/(w*h+b.width*b.height-area);
}
// Maximise one-to-one matches above threshold, then total IoU.
function match(labels,parts,index=0,used=0){
  if(index===labels.length)return {hits:0,sum:0};
  let best=match(labels,parts,index+1,used);
  parts.forEach((part,i)=>{
    if(used&(1<<i))return;
    const score=iou(labels[index],part);
    if(score<.5)return;
    const rest=match(labels,parts,index+1,used|(1<<i));
    const hits=rest.hits+1,sum=rest.sum+score;
    if(hits>best.hits||hits===best.hits&&sum>best.sum)best={hits,sum};
  });
  return best;
}
const dir=process.argv[2]||path.resolve(__dirname,'../../06_物映测试与数据/02_端到端测试/多产品实测-1797576836155');
for(const multiScale of [false,true]){
  let expected=0,found=0,tp=0,total=0;
  for(const [file,labels] of Object.entries(cases)){
    const {width:w,height:h,data,channels:c}=decodePng(fs.readFileSync(path.join(dir,file+'.png')));
    const rgba=new Uint8ClampedArray(w*h*4);
    for(let i=0;i<w*h;i++){
      for(let k=0;k<3;k++)rgba[i*4+k]=data[i*c+k];
      rgba[i*4+3]=c===4?data[i*c+3]:255;
    }
    const {parts}=detectFromImage(rgba,w,h,{minArea:w*h*.00065,minPixels:Math.round(w*h/9000),maxParts:16,multiScale});
    const {hits,sum}=match(labels,parts);
    console.log(file,{hits,miss:labels.length-hits,extra:parts.length-hits});
    expected+=labels.length;found+=parts.length;tp+=hits;total+=sum;
  }
  console.log({multiScale,expected,found,tp,precision:tp/found,recall:tp/expected,meanBoxIoU:total/expected});
}