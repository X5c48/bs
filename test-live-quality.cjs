'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {translateDesignHint:translate,regionPalette,bindBodyColor}=require('./dist/workspace-render.js');
const {liveWorkflow}=require('./dist/comfy.js');

test('中文提示保留各部件颜色、材质和顺序',()=>{
 assert.equal(translate('现代红色台灯，红色锥形灯罩，银色金属灯杆，圆形红色底座'),'modern red desk lamp, red conical lampshade, silver metal stem, round red base');
 assert.equal(translate('阳极氧化铝机身、磨砂灯罩、柔和棚拍光'),'anodized aluminium body, frosted lampshade, soft studio lighting');
 assert.equal(bindBodyColor(translate('便携式蓝牙音箱，蓝色外壳，两个黑色圆形扬声器')),'blue portable bluetooth speaker, blue enclosure, two black round speaker drivers');
 assert.equal(translate('RGB #cc0000, curved'), 'RGB #cc0000, curved');
 assert.match(translate('蓝色外壳，榫卯'),/榫.*卯/);
});
test('闭合区域配色不填充背景，也不猜测未指定颜色',()=>{
 const data=new Uint8ClampedArray(100*100*4).fill(255);
 assert.equal(regionPalette(data,100,100,'blue enclosure'),false);
 for(let y=20;y<=80;y++)for(let x=10;x<=90;x++)if(x===10||x===90||y===20||y===80)data[4*(y*100+x)]=0;
 assert.equal(regionPalette(data,100,100,'speaker'),false);
 assert.equal(regionPalette(data,100,100,'blue enclosure'),true);
 assert.equal(data[0],255);
 assert.ok(data[5050*4+2]>data[5050*4]);
});
test('高清只细化当前帧，保持种子和描述',()=>{
 const graph=liveWorkflow({quality:'final',input:'image',inputImage:'current.webp',checkpoint:'sd15',seed:34,prompt:'blue enclosure',refinePreview:true,denoiseOverride:.21,latentWidth:1320,latentHeight:992});
 assert.equal(graph[4].inputs.image,'current.webp');
 assert.equal(graph[2].inputs.text,'blue enclosure');
 assert.equal(graph[9].inputs.seed,34);
 assert.equal(graph[9].inputs.denoise,.21);
 assert.equal(graph[13],undefined);
 assert.equal(graph[10].inputs.samples[0],'9');
});
