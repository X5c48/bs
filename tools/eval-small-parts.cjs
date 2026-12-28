// Small adjacent buttons, repeated vents and thin slides at two stroke weights.
const {run}=require('./eval-lineart-robustness.cjs');
const rect=(x,y,w,h)=>[[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
const circle=(x,y,r)=>Array.from({length:48},(_,i)=>[x+r*Math.cos(i*Math.PI/24),y+r*Math.sin(i*Math.PI/24)]);
for(const r of [1.5,2.5]){
  const body=rect(215,170,594,390);
  for(const [name,details] of Object.entries({
    remote:Array.from({length:8},(_,i)=>circle(370+80*(i%4),320+78*Math.floor(i/4),15)),
    vent:Array.from({length:6},(_,i)=>rect(520+32*i,265,14,145)),
    mixer:Array.from({length:5},(_,i)=>rect(315,245+51*i,355,19)),
    switch:[circle(340,355,50),rect(465,305,165,100),circle(710,355,12)],
    panel:[rect(315,290,135,120),...Array.from({length:4},(_,i)=>rect(520+50*i,340,24,36))]
  })){
    const expect=[body,...details];
    const result=run({name,expect,opts:{multiScale:!process.argv.includes('--baseline')},build:c=>expect.forEach(p=>c.poly(p,{r,wobble:.6}))});
    console.log(name,r,'hit',result.hit+'/'+expect.length,'extra',result.extra,'ms',result.ms);
    if(!result.ok)process.exitCode=1;
  }
}