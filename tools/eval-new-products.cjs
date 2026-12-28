// Fixed synthetic challenge set. All labels defined as polygons before detection.
const {run}=require('./eval-lineart-robustness.cjs');
const rect=(x,y,w,h)=>[[x,y],[x+w,y],[x+w,y+h],[x,y+h]];
const circle=(x,y,r)=>Array.from({length:48},(_,i)=>[x+r*Math.cos(i*Math.PI/24),y+r*Math.sin(i*Math.PI/24)]);
const cases={
  '洗手液泵瓶':[
    [[340,630],[340,330],[450,255],[570,255],[680,330],[680,630]],
    rect(450,195,120,60),rect(485,135,50,60),rect(485,104,237,31)
  ],
  '厨房电子秤':[
    [[205,555],[245,414],[779,414],[819,555]],rect(460,360,104,54),
    rect(181,317,662,43),rect(420,452,184,69),circle(710,486,27),circle(310,486,27)
  ],
  '带轮工具箱':[
    rect(192,281,640,270),rect(192,208,640,73),
    [[380,208],[380,110],[644,110],[644,208],[608,208],[608,146],[416,146],[416,208]],
    rect(275,281,57,84),rect(692,281,57,84),circle(281,593,42),circle(743,593,42)
  ],
  '非对称电吹风':[
    rect(300,190,340,150),
    rect(200,210,100,110),
    rect(640,206,58,118),
    [[430,340],[540,340],[585,610],[475,610]],
    rect(468,395,38,68)
  ],
  '非对称锂电钻':[
    rect(320,180,350,145),
    rect(220,212,100,82),
    rect(115,244,105,18),
    [[455,325],[570,325],[615,545],[500,545]],
    rect(440,545,245,95),
    [[430,335],[468,335],[478,408],[442,408]]
  ],
  '非对称手冲壶':[
    [[360,590],[405,270],[605,270],[650,590]],
    [[405,270],[430,220],[580,220],[605,270]],
    circle(505,196,24),
    [[378,510],[255,440],[215,280],[250,272],[288,415],[388,472]],
    [[618,315],[745,315],[765,525],[642,540],[636,506],[725,494],[710,348],[612,348]]
  ]
};
for(const [name,expect] of Object.entries(cases)){
  const build=c=>expect.forEach(p=>c.poly(p));
  const {got,hit,extra,ious}=run({name,expect,build});
  if(hit!==expect.length||extra)process.exitCode=1;
  console.log(name,{expected:expect.length,got,hit,extra,ious});
}