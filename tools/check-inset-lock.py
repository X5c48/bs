"""Local Chrome canvas regression for an inset in a locked photo shell."""
import os
from pathlib import Path

from playwright.sync_api import sync_playwright


with sync_playwright() as pw:
    chrome = os.getenv('CHROME_PATH', r'C:\Program Files\Google\Chrome\Application\chrome.exe')
    browser = pw.chromium.launch(executable_path=chrome, headless=True)
    page = browser.new_page()
    for name in ['sketch-rules', 'shape-model', 'block-render', 'workspace-composite', 'product-input']:
        page.add_script_tag(path=Path(__file__).resolve().parents[1] / 'dist' / (name + '.js'))
    result = page.evaluate("""async () => {
      const shell={id:'shell',x:100,y:60,width:180,height:110,shape:'rectangle',angle:0,locked:true};
      const grip={...shell,id:'grip',parentId:'shell',depthLayer:1,width:76,height:40,locked:false};
      const button={...shell,id:'button',x:122,width:14,height:14};
      const edit={part:grip,rgb:[244,81,24]};
      const canvas=document.createElement('canvas');
      canvas.width=200; canvas.height=120;
      const c=canvas.getContext('2d'), m=WuyingShapeModel, api=WuyingProductInput;
      c.fillStyle='#808080'; c.fillRect(0,0,200,120);
      const sample=()=>[35,100,122,150].map(x=>c.getImageData(x,60,1,1).data[0]);
      api.applyPartTint(canvas,m,[edit],[shell,button]);
      const red=sample();
      const mask=await api.buildLocalEditMask(200,120,m,[],[edit],[shell,button],[grip]);
      c.drawImage(await createImageBitmap(mask),0,0);
      const coverage=sample();
      const independent={...grip,parentId:undefined};
      const other=await api.buildLocalEditMask(200,120,m,[],[{part:independent}],[shell],[independent]);
      c.drawImage(await createImageBitmap(other),0,0);
      const unrelated=sample();

      // Multi-level nesting: shell(locked) -> panel(locked) -> chip(unlocked)
      const panel={id:'panel',parentId:'shell',depthLayer:1,x:100,y:60,width:100,height:60,shape:'rectangle',angle:0,locked:true};
      const chip={id:'chip',parentId:'panel',depthLayer:2,x:100,y:60,width:30,height:20,shape:'rectangle',angle:0,locked:false};
      const deepMask=await api.buildLocalEditMask(200,120,m,[],[{part:chip}],[shell,panel],[chip]);
      c.drawImage(await createImageBitmap(deepMask),0,0);
      const deep=[c.getImageData(35,60,1,1).data[0], c.getImageData(100,60,1,1).data[0]];

      // #46: Front local edit pure material change & material+color mix
      const mkPhoto=async()=>{
        const pc=document.createElement('canvas');pc.width=240;pc.height=180;
        const pctx=pc.getContext('2d');pctx.fillStyle='#d8dade';pctx.fillRect(0,0,240,180);
        pctx.fillStyle='#c4c6cc';pctx.fillRect(40,10,160,40);
        pctx.fillStyle='#8c9099';pctx.fillRect(100,60,40,50);
        pctx.fillStyle='#5c6068';pctx.fillRect(50,120,140,40);
        return await new Promise(r=>pc.toBlob(r,'image/png'));
      };
      const photoBlob=await mkPhoto();
      const store={getBlob:async()=>photoBlob};
      const mkLamp=(lockShade)=>{
        const parts=[
          {id:'shade',name:'灯罩',x:120,y:30,width:160,height:40,shape:'rectangle',angle:0,locked:lockShade,sampledColor:'#c4c6cc'},
          {id:'stem',name:'支杆',x:120,y:85,width:40,height:50,shape:'rectangle',angle:0,locked:false,sampledColor:'#8c9099'},
          {id:'base',name:'底座',x:120,y:140,width:140,height:40,shape:'rectangle',angle:0,locked:false,sampledColor:'#5c6068'}
        ];
        return {id:'lamp',width:240,height:180,layers:[{kind:'image',blobId:'b1',visible:true,opacity:1}],draft:{revision:'r1',reference:{blobId:'b1'},parts}};
      };
      const sampleLamp=async(maskBlob)=>{
        const mc=document.createElement('canvas');mc.width=240;mc.height=180;
        const mctx=mc.getContext('2d');mctx.drawImage(await createImageBitmap(maskBlob),0,0);
        return [30,85,140].map(y=>mctx.getImageData(120,y,1,1).data[0]);
      };
      const lamp1=mkLamp(true);
      const fin1=WuyingBlockRender.partPalette(lamp1,'支杆拉丝金属');
      const meta1={finishes:fin1};
      await api.prepare(lamp1,store,{azimuth:0,elevation:0},meta1);
      const matOnlyLocked=await sampleLamp(meta1.editMask);

      const lamp2=mkLamp(false);
      const fin2=WuyingBlockRender.partPalette(lamp2,'支杆拉丝金属');
      const meta2={finishes:fin2};
      await api.prepare(lamp2,store,{azimuth:0,elevation:0},meta2);
      const matOnlyUnlocked=meta2.frontLocalEdit ? await sampleLamp(meta2.editMask) : null;

      const lamp3=mkLamp(true);
      const fin3=WuyingBlockRender.partPalette(lamp3,'支杆拉丝金属，底座红色');
      const meta3={finishes:fin3};
      await api.prepare(lamp3,store,{azimuth:0,elevation:0},meta3);
      const matAndColor=await sampleLamp(meta3.editMask);

      return {red,coverage,unrelated,deep,matOnlyLocked,matOnlyUnlocked,matAndColor};
    }""")
    browser.close()
    print(result)
    assert result['coverage'] == [0, 255, 0, 0]
    assert result['red'][1] > 210 and result['red'][::2] == [128, 128] and result['red'][3] == 128
    assert result['unrelated'] == [0, 0, 0, 0]
    assert result['deep'][0] == 0 and result['deep'][1] >= 250
    assert result['matOnlyLocked'] == [0, 255, 0]
    assert result['matOnlyUnlocked'] == [0, 255, 0]
    assert result['matAndColor'] == [0, 255, 255]
