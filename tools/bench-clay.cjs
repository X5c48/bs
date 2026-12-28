// CPU raster pass only. Compare the resulting bytes as well as wall time.
const {createHash}=require('node:crypto');
(async()=>{
  const {draw}=await import('../dist/sculta-geometry.js');
  const {surfaceMesh}=await import('../dist/studio-surfaces.js');
  const meshes=[
    ['case',0,0,0,440,280,155],
    ['barrel',-175,0,-105,55,206,70],
    ['disc',55,10,-120,185,185,114],
    ['ring',55,10,-183,165,165,40],
    ['case',28,-166,4,142,52,116],
    ['vessel',164,-150,0,44,20,44]
  ].map(([surface,x,y,z,width,height,depth],id)=>surfaceMesh({surface,x,y,z,width,height,depth,angle:0},id));
  for(const width of [512,2048]){
    let image;
    const times=[];
    for(let i=0;i<4;i++){
      const start=performance.now();
      image=draw(meshes,{width,height:width*.75,azimuth:29,elevation:19,radius:335});
      if(i)times.push(performance.now()-start);
    }
    console.log(width,Math.round(times.sort((a,b)=>a-b)[1])+' ms',createHash('sha256').update(image).digest('hex'));
  }
})();