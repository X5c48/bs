const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const block=require('./dist/block-render.js');
const vector=require('./dist/vectorize.js');
const model=require('./dist/shape-model.js');

test('small pad dimensions accepted in editor and thin internal lip joins its rail',()=>{
  const html=fs.readFileSync(__dirname+'/dist/shape-studio.html','utf8');
  for(const field of ['partWidth','partHeight']) assert.ok(new RegExp('id="'+field+'"[^>]*min="3"').test(html));
  const size={width:640,height:480};
  const make=(id,width,height,center)=>model.createPart(id,'rectangle',id,{x:300,y:center,width,height,angle:0},size);
  const rail=make('rail',420,40,180),lip=make('lip',324,16,210);
  assert.equal(model.isDecorativeLip(rail,lip),true);
  assert.equal(model.isDecorativeLip({...rail,parentId:'lid'},{...lip,parentId:rail.id,depthLayer:0}),true);
  assert.equal(model.isDecorativeLip(rail,make('pad',45,6,205)),false);
  assert.equal(model.isDecorativeLip(rail,make('separate',324,16,250)),false);
  assert.equal(model.isDecorativeLip(rail,{...lip,locked:true}),false);
});

test('coarse local pass distinguishes aligned internal seam from external pad',()=>{
  assert.equal(vector.decorativeSeam('coarse',true,0.92,0.05,5),true);
  assert.equal(vector.decorativeSeam('fine',true,0.92,0.05,5),false);
  assert.equal(vector.decorativeSeam('coarse',true,0.92,0.42,5),false);
});

test('manual pad split supports independent color and retry keeps edited names',()=>{
  const size={width:400,height:300};
  const base=model.createPart('base','rectangle','底座',{x:200,y:200,width:240,height:70,angle:0},size);
  const pieces=model.splitPart(base,{x:50,y:220},{x:350,y:220},['base1','pad'],size);
  const edited=model.updatePart(pieces,'pad',{color:'#223344',name:'防滑脚垫'},size);
  assert.equal(edited[0].color,undefined);
  assert.equal(edited[1].color,'#223344');
  const candidate={bounds:model.outlineBounds(edited[1]),layout:{proportionClass:'plinth'}};
  const retry=vector.matchNamedPart(candidate,edited.map(part=>({part,bounds:model.outlineBounds(part)})));
  assert.equal(retry.name,'防滑脚垫');
  assert.equal(vector.suggestPartName({layout:{}},'04'),'部件 04');
  assert.equal(vector.suggestPartName({layout:{proportionClass:'canopy'}},'01'),'上盖 01');
});

test('white input returns zero for standard and fine',()=>{
  for(const granularity of ['standard','fine']){
    assert.equal(vector.detectFromImage(new Uint8ClampedArray(128*128*4).fill(255),128,128,{granularity}).parts.length,0);
  }
});
const studio=fs.readFileSync(__dirname+'/dist/image-studio.js','utf8');
const vm=require('node:vm');
const shape=fs.readFileSync(__dirname+'/dist/shape-studio.js','utf8');

function section(source,start,end){
  const from=source.indexOf(start),to=source.indexOf(end,from);
  assert.ok(from>=0&&to>from,start);
  return source.slice(from,to);
}

test('automatic first split, retry, merge history and manual additions persist in the document',async()=>{
  const designModel=require('./dist/design-model.js');
  const original={width:256,height:256,draft:{autoSplit:true,revision:'initial',parts:[],reference:{blobId:'input'}}};
  designModel.migrate(original);
  const pixels=new Uint8ClampedArray(256*256*4).fill(255);
  for(let row=70;row<160;row++) for(let col=32;col<220;col++){
    const offset=4*(row*256+col);
    pixels.fill(80,offset,offset+3);
  }
  let saved={assets:{source:original}};
  const store={
    read:()=>structuredClone(saved),
    change(update){
      const current=structuredClone(saved);
      update(current);
      saved=JSON.parse(JSON.stringify(current));
      return structuredClone(saved);
    }
  };
  const sandbox={
    doc:store.read(),id:'source',model,designModel,store,structuredClone,uid:()=>crypto.randomUUID(),
    asset:()=>sandbox.doc.assets.source,parts:()=>sandbox.asset().draft.parts,
    isLocked:part=>part.locked,vectorize:vector,window:{},$:()=>({value:'standard'}),
    cachedUrl:async()=> 'blob:input',Image:class{set src(url){this.onload();}},
    document:{createElement:()=>({getContext:()=>({drawImage(){},getImageData:()=>({data:pixels})})})},
    sceneCtrl:null,MAX_UNDO:50,undoStack:[],redoStack:[],selectedIds:new Set(),busy:false,
    setSelection(){},updateButtons(){},render(){},show(message,error){if(error) throw Error(message);},
    location:{search:''},URLSearchParams
  };
  const run=code=>vm.runInNewContext(code,sandbox);
  run(section(shape,'async function task(action)','function selectAllParts()')+
    section(shape,'async function vectorizeReference()',"$('vectorize').onclick"));
  const init=section(shape,'const params=new URLSearchParams(location.search);','}catch(error){show(error.message,true);}');
  await run('(async()=>{'+init+'})()');
  assert.equal(sandbox.parts().length,1);
  assert.equal(sandbox.asset().draft.autoSplit,undefined);
  await run("saveDraft((items,source)=>model.updatePart(items,items[0].id,{name:'手动盖'},source))");
  await run('vectorizeReference()');
  assert.equal(sandbox.parts()[0].name,'手动盖');
  await run("saveDraft((items,source)=>items.concat(model.createPart('pad','rectangle','脚垫',{x:128,y:170,width:120,height:20,angle:0},source)))");
  sandbox.doc=store.read();
  assert.equal(sandbox.parts()[1].name,'脚垫');
  await run("saveDraft((items,source)=>model.mergeParts(items,items.map(part=>part.id),'merged',source).parts)");
  assert.equal(sandbox.parts().length,1);
  await run('undoDraft()');
  assert.equal(sandbox.parts().length,2);
  await run('redoDraft()');
  assert.equal(sandbox.parts().length,1);
});

test('compare and cards promote an explicit candidate through one handler',async()=>{
  assert.ok(studio.includes('promoteCandidate(compareController.state.jobId,chosen)'));
  assert.ok(studio.includes('promoteCandidate(job.id,output)'));
  assert.ok(!studio.includes('compareState.jobId'));
  const outputs=[{id:'first',blobId:'a'},{id:'second',blobId:'b'}];
  const doc={assets:{},blocks:{},jobs:{batch:{id:'batch',outputs}}};
  const sandbox={crypto,window:{},doc,pending:Promise.resolve(),store:{change(update){update(doc);return doc;}}};
  vm.runInNewContext(fs.readFileSync(__dirname+'/dist/workspace-workflow.js','utf8'),sandbox);
  sandbox.flow=sandbox.window.WuyingWorkflow;
  vm.runInNewContext(section(studio,'async function promoteCandidate','function syncResults'),sandbox);
  await Promise.all([1,2].map(()=>sandbox.promoteCandidate('batch',outputs[1])));
  assert.deepEqual(Object.keys(doc.assets),['second']);
  assert.equal(doc.assets.second.layers[0].blobId,'b');
});

test('reference-only draft displays the snapshot without rewriting six parts or locks',async()=>{
  const reads=[];
  const context={fillRect(){},drawImage(){}};
  const canvas={getContext:()=>context};
  const sandbox={document:{createElement:()=>canvas},createImageBitmap:async()=>({width:100,height:100,close(){}})};
  vm.runInNewContext(fs.readFileSync(__dirname+'/dist/workspace-composite.js','utf8'),sandbox);
  const draft={reference:{blobId:'original'},parts:Array.from({length:6},(_,index)=>({locked:index===0}))};
  const asset={layers:[],draft,flow:{stage:'sketch'}};
  const store={getBlob:async id=>reads.push(id)};
  for(const current of [asset,structuredClone(asset)]) await sandbox.WuyingWorkspaceComposite.draw(current,store,canvas,{includeDraft:false});
  assert.deepEqual(reads,['original','original']);
  assert.equal(asset.layers.length,0);
  assert.equal(draft.parts.length,6);
  assert.equal(draft.parts.filter(part=>part.locked).length,1);
});

test('workbench thumbnail uses all six contours even in sketch mode after reload',async()=>{
  const workbench=fs.readFileSync(__dirname+'/dist/workbench.js','utf8');
  const marks=[];
  const context={fillRect(){},drawImage(){},beginPath(){},moveTo(){},lineTo(){},closePath(){},fill(){},stroke(){marks.push(this.fillStyle);}};
  const canvas={getContext:()=>context,toBlob:resolve=>resolve(new Blob(['png']))};
  const sandbox={document:{createElement:()=>canvas},WuyingShapeModel:model,thumbs:new Map(),store:{},URL};
  vm.runInNewContext(fs.readFileSync(__dirname+'/dist/workspace-composite.js','utf8'),sandbox);
  sandbox.composite=sandbox.WuyingWorkspaceComposite;
  vm.runInNewContext(section(workbench,'function thumbnail(','function addGrip('),sandbox);
  const parts=Array.from({length:6},(_,index)=>({shape:'rectangle',x:20+index*10,y:50,width:10,height:10,angle:0,color:'#0077be'}));
  const asset={id:'draft',flow:{stage:'sketch'},draft:{parts},layers:[]};
  for(const current of [asset,structuredClone(asset)]){
    sandbox.thumbs.clear();
    sandbox.thumbnail(current,{isConnected:true});
    const url=await sandbox.thumbs.get('draft').promise;
    assert.ok(url);
    URL.revokeObjectURL(url);
  }
  assert.deepEqual(marks,Array(12).fill('#0077be'));
});

test('台灯配色支持部件别名，整机色跳过锁定件和已指定颜色',()=>{
  const parts=['上盖 01','底座 02','支杆 03'].map((name,i)=>({id:String(i),name}));
  const asset={draft:{parts},design:{locks:{1:true}}};
  const colors=text=>block.partPalette(asset,text).map(p=>p.color);
  assert.deepEqual(colors('灯罩海蓝色、灯杆银色，白色背景'),['#0077be','','#a5adb8']);
  assert.deepEqual(colors('整机蓝色，灯杆银色'),['#1467d1','','#a5adb8']);
  parts[0].color='#339900';
  assert.deepEqual(colors('整机蓝色'),['#339900','','#1467d1']);
});

test('part palette and depth-tested clay retain distinct finishes',async()=>{
  const parts=['上压盖','钉槽','底座'].map((name,index)=>({id:String(index),name}));
  const palette=block.partPalette({draft:{parts}},'海蓝色上盖、银色钉槽、浅灰底座');
  assert.deepEqual(palette.map(item=>item.color),['#0077be','#a5adb8','#d4d5d6']);
  const numbered=parts.map((part,index)=>({...part,y:index*50,width:180,height:30,name:'部件 0'+(index+1)}));
  const guessed=block.partPalette({draft:{parts:numbered}},'海蓝上压盖搭配银色钉槽、浅灰底座');
  assert.deepEqual(guessed.map(item=>item.color),palette.map(item=>item.color));
  const named=block.partPalette({draft:{parts:[{name:'海蓝上压盖',id:'lid'}]}},'上压盖海蓝哑光塑料，钉槽拉丝银钢');
  assert.equal(named[0].material,'哑光塑料');
  const {draw}=await import('./dist/sculta-geometry.js');
  const mesh={id:0,v:[-.09,.06,0,.09,.06,0,0,-.09,0],n:[0,0,1,0,0,1,0,0,1],idx:[0,1,2]};
  const view={width:100,height:100,radius:100,azimuth:0,elevation:0};
  const white=draw([mesh],view),blue=draw([mesh],{...view,colors:[[0,119,190]]});
  for(const offset of [4140,4352,4560].map(point=>point*4)){
    console.log(offset/4,white.slice(offset,offset+3),blue.slice(offset,offset+3));
    assert.ok(blue[offset+2]-blue[offset]>100);
  }
  assert.deepEqual(blue.filter((_,index)=>index%4===3),white.filter((_,index)=>index%4===3));
});
