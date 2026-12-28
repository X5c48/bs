// 读取独立浏览器验收项目，按输入白模与着色遮罩检查相同像素的主色方向。
const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs'),path=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT_PATH||'playwright');
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH});
 try{
 const page=await browser.newPage();
 for(const dir of process.argv.slice(2)){
  const db=new DatabaseSync(path.join(dir,'workspace.sqlite'),{readOnly:true});
  const doc=JSON.parse(db.prepare('SELECT document FROM projects').get().document);
  const job=Object.values(doc.jobs).find(j=>j.settings.finalRender&&j.status==='done');
  const get=key=>{
    const {digest}=db.prepare('SELECT digest FROM media WHERE key=?').get(key);
    if(!/^[a-f0-9]{64}$/.test(digest))throw Error('媒体摘要无效');
    return fs.readFileSync(path.join(dir,'media',digest.slice(0,2),digest)).toString('base64');
  };
  const data=await page.evaluate(async ([src,dst,map])=>{
    const decode=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
    const pixels=async s=>{
      const b=await createImageBitmap(new Blob([decode(s)],{type:'image/png'}));
      const c=new OffscreenCanvas(b.width,b.height).getContext('2d');
      c.drawImage(b,0,0);b.close();
      return c.getImageData(0,0,c.canvas.width,c.canvas.height).data;
    };
    const [a,b]=await Promise.all([pixels(src),pixels(dst)]),mask=decode(map);
    if(a.length!==b.length||mask.length*4!==a.length)throw Error('尺寸不匹配');
    let colored=0,lost=0,neutral=0,spill=0,unbound=0,unboundSpill=0;
    for(let j=0;j<mask.length;j++){
      const i=j*4;
      if(a[i+3]!==255)continue;
      const chroma=(c)=>Math.max(c[i],c[i+1],c[i+2])-Math.min(c[i],c[i+1],c[i+2]);
      if(!mask[j]){unbound++;if(chroma(b)>32)unboundSpill++;continue}
      if(chroma(a)<24){neutral++;if(chroma(b)>32)spill++;continue}
      if(chroma(a)<48)continue;
      colored++;
      const axis=a[i]>a[i+2]?1:-1;
      if((b[i]-b[i+2])*axis<24)lost++;
    }
    return {colored,lost,neutral,spill,unbound,unboundSpill};
  },[get(job.inputBlobId),get(job.outputs[0].blobId),get(job.finishMask.blobId)]);
  const record={id:path.basename(dir),seed:job.settings.seed,finishes:job.settings.finishes.map(f=>[f.name,f.color,f.material]),...data};
  fs.writeFileSync(path.join(dir,'color-check.json'),JSON.stringify(record,null,2));
  console.log(JSON.stringify(record));db.close();
 }
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});

