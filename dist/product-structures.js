(function(root){
// Editable component-level fixtures, in pixels on a 1000 × 800 sheet.
const black='#252931',silver='#b2bac1',dark='#464d57',cream='#ece9df',blue='#226194',orange='#e46922';
const metal='拉丝铝合金',rubber='哑光橡胶',paint='缎面烤漆',glass='镜片玻璃';
function product(name,build){
  const parts=[];
  function add(label,surface,x,y,width,height,depth,z,color,material=paint,angle=0,wall=18){
    const id='p'+parts.length;
    parts.push({id,name:label,shape:['disc','ring'].includes(surface)?'ellipse':'rectangle',
      surface,x,y,width,height,depth,z,color,material,angle,wall,locked:false});
  }
  build(add);
  return {name,parts};
}
const library={
 dryer:product('吹风机',a=>{
  a('握柄','case',605,522,100,380,101,0,blue,paint,-12);
  a('包胶','case',622,618,104,160,105,0,black,rubber,-12);
  a('调速键','case',556,487,29,70,14,-53,silver,metal,-12);
  a('风筒','barrel',522,282,465,244,244,0,blue);
  a('进风罩','barrel',756,282,54,225,225,0,dark,'金属细孔网罩');
  a('尾圈','barrel',730,282,15,246,246,0,silver,metal);
  a('接口','barrel',301,282,36,218,218,0,black,rubber);
  a('集风嘴','nozzle',217,282,161,181,180,0,dark);
  a('装饰圈','barrel',328,282,8,244,244,0,silver,metal);
 }),
 camera:product('微单相机',a=>{
  a('机身','case',500,423,632,350,208,0,black,rubber);
  a('顶盖','case',500,260,632,83,207,0,silver,metal);
  a('握把','case',248,443,128,312,136,-93,dark,rubber);
  a('取景器','case',535,198,195,70,155,24,silver,metal);
  a('快门','vessel',268,203,77,34,77,-15,black);
  a('拨轮','vessel',718,201,99,39,99,4,dark,metal);
  a('卡口','disc',543,424,322,322,60,-113,silver,metal);
  a('镜筒','disc',543,424,298,298,155,-206,black,metal);
  a('对焦环','ring',543,424,307,307,58,-240,dark,rubber,0,12);
  a('镜片','disc',543,424,233,233,10,-288,'#123446',glass);
  a('镜圈','ring',543,424,291,291,47,-292,black,metal,0,24);
  a('指示灯','disc',727,343,19,19,7,-105,orange);
 }),
 coffee:product('意式咖啡机',a=>{
  a('背箱','case',500,382,464,494,160,96,cream);
  a('顶盖','case',500,189,482,187,435,-9,cream);
  a('面板','case',500,198,445,131,18,-228,silver,metal);
  for(const x of [344,654])a('旋钮'+x,'disc',x,199,73,73,48,-251,black,rubber);
  a('压力表','disc',500,199,95,95,18,-241,cream,glass);
  a('表圈','ring',500,199,104,104,28,-242,black,metal);
  a('指针','case',507,189,4,34,4,-252,black,paint,34);
  a('冲煮头','vessel',475,310,188,74,185,-122,silver,metal);
  a('手柄','barrel',331,339,258,40,40,-144,black,rubber);
  a('蒸汽管','case',665,393,18,249,18,-145,silver,metal,-9);
  a('底座','case',500,644,483,86,443,-10,black);
  a('接水盘','case',500,603,453,19,265,-94,silver,metal);
  a('杯把','frame',559,521,95,97,28,-110,cream,'陶瓷',0,30);
  a('杯身','vessel',458,520,144,154,144,-110,cream,'陶瓷');
 }),
 drill:product('充电电钻',a=>{
  a('握把','case',624,487,119,347,126,0,orange,paint,-12);
  a('防滑包胶','case',637,505,90,237,133,0,black,rubber,-12);
  a('电池','case',619,673,310,115,208,0,black,rubber);
  a('电池盖','case',617,613,289,43,189,0,orange);
  a('扳机','case',522,400,86,70,68,0,black,rubber);
  a('动力壳','barrel',602,268,428,224,218,0,orange);
  a('尾盖','barrel',803,268,61,211,208,0,dark);
  for(let i=0;i<5;i++)a('散热槽'+i,'case',677+i*16,270,8,65,12,-106,black,rubber,12);
  a('扭矩环','barrel',389,268,105,209,209,0,black,rubber);
  a('钢圈','barrel',333,268,24,178,178,0,silver,metal);
  a('夹头','nozzle',267,268,128,157,157,0,dark,metal);
  a('钻头','barrel',154,268,143,20,20,0,silver,metal);
 }),
 fan:product('便携风扇',a=>{
  a('手柄','case',500,585,115,325,100,0,cream);
  a('按键','disc',500,601,48,48,11,-52,blue);
  a('外圈','ring',500,280,481,481,109,0,cream,paint,0,8);
  for(let i=0;i<7;i++){
    const t=i*2*Math.PI/7;
    a('叶片'+i,'disc',500+125*Math.cos(t),280+125*Math.sin(t),186,80,19,0,blue,paint,(i*360/7+19+180)%360-180);
  }
  for(let i=0;i<10;i++)a('护栏'+i,'case',500,280,456,7,12,-47,cream,paint,i*18);
  a('轴盖','disc',500,280,127,127,70,-34,cream);
  a('中心环','ring',500,280,101,101,7,-68,silver,metal,0,9);
 })
};

if(typeof module==='object'&&module.exports) module.exports=library;
else root.WuyingStructures=library;
})(globalThis);
