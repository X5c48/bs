// Input: PNG contact sheet, then x,y,width,height for each product.
const fs=require('node:fs'),{png,decodePng}=require('./png-lib.cjs');
const {fitStructure,scene,segmentVisible}=require('../dist/structure-fit.js');
const library=require('../dist/product-structures.js'),model=require('../dist/shape-model.js');
const {draw}=require('../dist/sculta-geometry.js');
const [file,out,...regions]=process.argv.slice(2);
const src=decodePng(fs.readFileSync(file));
const size=480;
const masks=[];
const results=regions.map(region=>{
  const [left,top,w,h]=region.split(',').map(Number);
  const rgba=new Uint8ClampedArray(w*h*4);
  for(let i=0;i<w*h;i++){
    const j=((top+Math.floor(i/w))*src.width+left+i%w)*src.channels;
    rgba.set(src.data.subarray(j,j+3),i*4);rgba[4*i+3]=255;
  }
  const m=fitStructure(rgba,w,h,library);
  if(!m?.accepted)throw Error('No reliable fit: '+region);
  masks.push(segmentVisible(rgba,w,h,m,library));
  const {parts,colors,...stats}=m;
  console.log({...stats,count:parts.length,sampled:colors.filter(Boolean).length});
  const list=parts.map((p,i)=>model.createPart('id'+i,p.shape,p.name,p,{width:w,height:h}));
  const {objects,radius}=scene(list);
  return draw(objects,{...stats,width:size,height:size,radius:radius*.89});
});
fs.writeFileSync(out,png(size*2,size*Math.ceil(results.length/2),(x,y)=>{
  const data=results[Math.floor(x/size)+2*Math.floor(y/size)],i=4*(x%size+y%size*size);
  return data?.[i+3]?data.slice(i,i+4):[246,245,243,255];
}));
fs.writeFileSync(out.replace(/\.png$/i,'-分件.png'),png(1024,512*Math.ceil(masks.length/2),(x,y)=>{
  const data=masks[Math.floor(x/512)+2*Math.floor(y/512)],i=4*(x%512+y%512*512);
  return data?data.slice(i,i+4):[255,255,255,255];
}));