const test = require('node:test');
const assert = require('node:assert/strict');
const { testConnection, generate } = require('./dist/comfy.js');

const endpoint = 'http://localhost:8188';
const sketch = new Blob(['sketch'], { type: 'image/png' });
const resultImage = new Blob(['rendered image'], { type: 'image/png' });

test('native upscale uses the ComfyArt model when available and exact Lanczos target dimensions', async t=>{
  const {runImageTool}=require('./dist/comfy.js');
  for(const models of [['4x-UltraSharp.pth'],[]]){
    const fetch=t.mock.method(global,'fetch',async (url,init)=>{
      const {pathname}=new URL(url);
      if(pathname==='/object_info/UpscaleModelLoader') return Response.json({UpscaleModelLoader:{input:{required:{model_name:[models]}}}});
      if(pathname==='/upload/image') return Response.json({name:'lamp.png',type:'temp'});
      if(pathname==='/prompt'){
        const graph=JSON.parse(init.body).prompt;
        assert.equal(Object.values(graph).some(node=>node.class_type==='ImageUpscaleWithModel'),!!models.length);
        const resize=Object.values(graph).find(node=>node.class_type==='ImageScale').inputs;
        assert.deepEqual([resize.width,resize.height,resize.upscale_method],[640,480,'lanczos']);
        assert.equal(graph['11'].class_type,'SaveImage');
        const [, join]=Object.entries(graph).find(([,node])=>node.class_type==='JoinImageWithAlpha');
        assert.equal(graph[join.inputs.alpha[0]].class_type,'ImageToMask');
        return Response.json({prompt_id:'upscale'});
      }
      if(pathname==='/history/upscale') return Response.json({upscale:{outputs:{'11':{images:[{filename:'studio.png'}]}}}});
      if(pathname==='/view') return new Response(resultImage);
      throw new Error('Unexpected route '+pathname);
    });
    const result=await runImageTool({kind:'upscale',endpoint,sourceImage:sketch,size:{width:640,height:480}});
    assert.equal(await result.blob.text(),'rendered image');
    fetch.mock.restore();
  }
});

test('native cutout uses the BiRefNet alpha graph and explains missing model before upload', async t=>{
  const {runImageTool}=require('./dist/comfy.js');
  let installed=false, reachedPrompt=false, modern=false;
  t.mock.method(global,'fetch',async (url,init)=>{
    const {pathname}=new URL(url);
    if(pathname==='/object_info/LoadBackgroundRemovalModel'){
      return Response.json({LoadBackgroundRemovalModel:{input:{required:{bg_removal_name:modern?['COMBO',{options:['birefnet.safetensors']}]:[installed?['birefnet.safetensors']:[]]}}}});
    }
    if(pathname==='/upload/image') return Response.json({name:'lamp.png',type:'temp'});
    if(pathname==='/prompt'){
      const graph=JSON.parse(init.body).prompt;
      assert.equal(graph['19:14'].inputs.bg_removal_name,'birefnet.safetensors');
      assert.equal(graph['19:16'].class_type,'JoinImageWithAlpha');
      reachedPrompt=true;
      return Response.json({prompt_id:'cutout'});
    }
    if(pathname==='/history/cutout') return Response.json({cutout:{outputs:{'11':{images:[{filename:'alpha.png'}]}}}});
    if(pathname==='/view') return new Response(resultImage);
    throw new Error('Unexpected route '+pathname);
  });
  const request={kind:'cutout',endpoint,sourceImage:sketch,size:{width:320,height:240}};
  await assert.rejects(runImageTool(request),/BiRefNet/);
  assert.equal(reachedPrompt,false);
  installed=true;
  assert.equal((await runImageTool(request)).blob.type,'image/png');
  assert.equal(reachedPrompt,true);
  modern=true;
  reachedPrompt=false;
  assert.equal((await runImageTool(request)).blob.type,'image/png');
  assert.equal(reachedPrompt,true);
});


test('regional edits use the selected source pixels and a separate mask', async (t) => {
  const { renderRegion } = require('./dist/comfy.js');
  const source = new Blob(['selected-image-B'], { type: 'image/png' });
  const mask = new Blob(['selection-mask'], { type: 'image/png' });
  const uploaded = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    const { pathname } = new URL(url);
    if (pathname === '/upload/image') {
      const data = await init.body.get('image').text();
      uploaded.push(data);
      return Response.json({ name: data + '.png', type: 'temp' });
    }
    if (pathname === '/prompt') {
      const graph = JSON.parse(init.body).prompt;
      const node = name => Object.entries(graph).find(([, value]) => value.class_type === name);
      const [, sampler] = node('KSampler');
      const [latentId, latent] = node('SetLatentNoiseMask');
      const [maskId, maskNode] = node('ImageToMask');
      assert.equal(maskNode.inputs.channel, 'red');
      assert.equal(graph[maskNode.inputs.image[0]].inputs.image, 'selection-mask.png [temp]');
      assert.deepEqual(latent.inputs.mask, [maskId, 0]);
      const [, encode] = node('VAEEncode');
      assert.equal(graph[encode.inputs.pixels[0]].inputs.image, 'selected-image-B.png [temp]');
      assert.deepEqual(sampler.inputs.latent_image, [latentId, 0]);
      assert.equal(sampler.inputs.denoise, 0.72);
      return Response.json({ prompt_id: 'region-job' });
    }
    if (pathname === '/history/region-job') {
      return Response.json({ 'region-job': { outputs: { 11: { images: [{ filename: 'edit.png', type: 'temp' }] } } } });
    }
    if (pathname === '/view') return new Response(resultImage);
    assert.fail('Unexpected route ' + pathname);
  });
  const result = await renderRegion({
    endpoint, checkpoint: 'sd15.safetensors', prompt: 'brushed copper', denoise: 0.72,
    sourceImage: source, maskImage: mask, slot: 'region-test'
  });
  assert.deepEqual(uploaded, ['selected-image-B', 'selection-mask']);
  assert.equal(result.promptId, 'region-job');
  assert.equal(await result.blob.text(), 'rendered image');
});

const settings = {
  endpoint,
  checkpoint: 'sd15.safetensors',
  controlnet: 'scribble.safetensors',
  strength: 0.86,
  prompt: 'blue radio, brushed aluminum, studio lighting',
  negative: 'changed shape',
  sketch
};

test('lists installed model choices through native routes', async (t) => {
  t.mock.method(global, 'fetch', async (url, init) => {
    assert.equal(init.mode, 'cors');
    assert.equal(init.credentials, 'omit');
    if (url === 'https://comfy.example/proxy/models/checkpoints') {
      return Response.json(['sd15.safetensors']);
    }
    if (url === 'https://comfy.example/proxy/models/diffusion_models') {
      return new Response(null, { status: 404 });
    }
    assert.equal(url, 'https://comfy.example/proxy/models/controlnet');
    return Response.json(['scribble.safetensors']);
  });
  assert.deepEqual(await testConnection('https://comfy.example/proxy/'), {
    checkpoints: ['sd15.safetensors'], controlnets: ['scribble.safetensors'], qwen: [], flux2: []
  });
});

test('uploads the sketch and runs a scribble-conditioned workflow', async (t) => {
  const statuses = [];
  const paths = [];
  let saveNodeId;
  t.mock.method(global, 'fetch', async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    paths.push(pathname);
    switch (pathname) {
      case '/upload/image': {
        assert.equal(init.method, 'POST');
        assert.equal(init.body.get('image').type, 'image/png');
        assert.equal(await init.body.get('image').text(), 'sketch');
        assert.equal(init.body.get('type'), 'input');
        return Response.json({ name: 'sketch.png', subfolder: 'wuying' });
      }
      case '/prompt': {
        const { prompt } = JSON.parse(init.body);
        const byClass = (name) => Object.entries(prompt).find(([, node]) => node.class_type === name);
        const [loadId, load] = byClass('LoadImage');
        const [invertId, invert] = byClass('ImageInvert');
        const [controlId, control] = byClass('ControlNetLoader');
        const [applyId, apply] = byClass('ControlNetApplyAdvanced');
        const [latentId, latent] = byClass('EmptyLatentImage');
        assert.equal(byClass('CheckpointLoaderSimple')[1].inputs.ckpt_name, settings.checkpoint);
        assert.equal(load.inputs.image, 'wuying/sketch.png');
        assert.deepEqual(invert.inputs.image, [loadId, 0]);
        assert.equal(control.inputs.control_net_name, settings.controlnet);
        assert.deepEqual(apply.inputs.image, [invertId, 0]);
        assert.deepEqual(apply.inputs.control_net, [controlId, 0]);
        assert.equal(apply.inputs.strength, settings.strength);
        assert.equal(prompt[apply.inputs.positive[0]].inputs.text, settings.prompt);
        assert.equal(prompt[apply.inputs.negative[0]].inputs.text, settings.negative);
        assert.equal(latent.inputs.width / latent.inputs.height, 1.25);
        const sample = byClass('KSampler')[1];
        assert.deepEqual(sample.inputs.positive, [applyId, 0]);
        assert.deepEqual(sample.inputs.negative, [applyId, 1]);
        assert.deepEqual(sample.inputs.latent_image, [latentId, 0]);
        [saveNodeId] = byClass('SaveImage');
        return Response.json({ prompt_id: 'job-123' });
      }
      case '/history/job-123':
        return Response.json({
          'job-123': { outputs: { [saveNodeId]: { images: [{ filename: 'final.png', subfolder: 'render', type: 'output' }] } } }
        });
      case '/view':
        assert.deepEqual(Object.fromEntries(searchParams), {
          filename: 'final.png', subfolder: 'render', type: 'output'
        });
        return new Response(resultImage);
      default:
        assert.fail('Unexpected route ' + pathname);
    }
  });
  const result = await generate({ ...settings, onStatus: (status) => statuses.push(status) });
  assert.equal(result.promptId, 'job-123');
  assert.equal(await result.blob.text(), 'rendered image');
  assert.deepEqual(paths, ['/upload/image', '/prompt', '/history/job-123', '/view']);
  assert.equal(statuses.length, 4);
  assert.ok(statuses.every((status) => typeof status === 'string' && status.length > 0));
});

test('reports validation, network, and execution errors', async (t) => {
  const fetchMock = t.mock.method(global, 'fetch', async (url) => {
    switch (new URL(url).pathname) {
      case '/upload/image': return Response.json({ name: 'sketch.png' });
      case '/prompt': return Response.json({ prompt_id: 'bad-job' });
      case '/history/bad-job':
        return Response.json({
          'bad-job': { status: { status_str: 'error', messages: [['execution_error', {
            exception_message: 'CUDA out of memory'
          }]] } }
        });
      default: throw new TypeError('Failed to fetch');
    }
  });
  await assert.rejects(testConnection('http://192.168.0.2:8188'), /HTTPS/);
  await assert.rejects(testConnection('https://user:secret@comfy.example'), /凭据/);
  assert.equal(fetchMock.mock.callCount(), 0);
  await assert.rejects(testConnection(endpoint), /CORS/);
  await assert.rejects(generate(settings), /CUDA out of memory/);
});

test('cancelled requests reject as AbortError before contacting ComfyUI', async (t) => {
  const fetchMock = t.mock.method(global, 'fetch', async () => assert.fail('Unexpected fetch'));
  await assert.rejects(generate({ ...settings, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('polling waits for a queued job and can be cancelled', async (t) => {
  const controller = new AbortController();
  const paths = [];
  t.mock.method(global, 'fetch', async (url) => {
    const { pathname } = new URL(url);
    paths.push(pathname);
    switch (pathname) {
      case '/upload/image': return Response.json({ name: 'sketch.png' });
      case '/prompt': return Response.json({ prompt_id: 'pending-job' });
      case '/history/pending-job':
        setTimeout(() => controller.abort(), 0);
        return Response.json({});
      default: assert.fail('Unexpected route ' + pathname);
    }
  });
  await assert.rejects(generate({ ...settings, signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(paths, ['/upload/image', '/prompt', '/history/pending-job']);
});

test('Krea 2 reads native model options and sends a text-only Turbo workflow', async (t) => {
  const {testKreaConnection,renderKrea} = require('./dist/comfy.js');
  const fields={
    UNETLoader:{unet_name:[['krea/krea2_turbo_fp8_scaled.safetensors']]},
    CLIPLoader:{type:[['stable_diffusion','krea2']],clip_name:[['qwen3vl_4b_fp8_scaled.safetensors']]},
    VAELoader:{vae_name:[['qwen_image_vae.safetensors']]}
  };
  const routes=[];
  t.mock.method(global,'fetch',async (url,options)=>{
    const path=new URL(url).pathname;
    routes.push(path);
    if(path.startsWith('/object_info/')){
      const name=path.split('/').at(-1);
      return Response.json({[name]:{input:{required:fields[name]}}});
    }
    if(path==='/prompt'){
      const graph=JSON.parse(options.body).prompt;
      assert.ok(Object.values(graph).every(node=>node.class_type!=='LoadImage'));
      assert.equal(graph[1].inputs.unet_name,'krea/krea2_turbo_fp8_scaled.safetensors');
      assert.equal(graph[2].inputs.type,'krea2');
      assert.equal(graph[9].inputs.steps,8);
      assert.deepEqual([graph[8].inputs.width,graph[8].inputs.height],[1280,1024]);
      return Response.json({prompt_id:'krea-job'});
    }
    if(path==='/history/krea-job')return Response.json({'krea-job':{outputs:{11:{images:[{filename:'krea.png'}]}}}});
    if(path==='/view')return new Response(new Blob(['rendered'],{type:'image/png'}));
    assert.fail('Unexpected route '+path);
  });
  const krea=await testKreaConnection(endpoint);
  const job={endpoint,krea,quality:'final',seed:6,prompt:'product concept'};
  await assert.rejects(renderKrea({...job,input:'sketch'}),/文字输入/);
  assert.equal((await renderKrea({...job,input:'text'})).promptId,'krea-job');
  assert.ok(!routes.includes('/upload/image'));
});

test('surfaces native prompt validation details', async (t) => {
  t.mock.method(global, 'fetch', async (url) => {
    if (new URL(url).pathname === '/upload/image') return Response.json({ name: 'sketch.png' });
    return Response.json({
      error: { message: 'Prompt outputs failed validation' },
      node_errors: { 6: { errors: [{ details: 'Scribble model is missing' }] } }
    }, { status: 400 });
  });
  await assert.rejects(generate(settings), /HTTP 400。Scribble model is missing/);
});

test('uses the conditioning format expected by each sketch ControlNet', () => {
  const { liveWorkflow } = require('./dist/comfy.js');
  const graph = (controlnet) => liveWorkflow({ ...settings, input:'sketch', inputImage:'lines.png', quality:'preview', controlnet });
  const scribble = graph('control_v11p_sd15_scribble.safetensors');
  assert.equal(scribble[5].class_type, 'ImageInvert');
  assert.deepEqual(scribble[7].inputs.image, ['5', 0]);
  const lineart = graph('mistoline_rank256.safetensors');
  assert.deepEqual(lineart[7].inputs.image, ['4', 0]);
  assert.equal(lineart[5], undefined);
  const canny = graph('control_v11p_sd15_canny.safetensors');
  assert.equal(canny[5].class_type, 'Canny');
  assert.deepEqual(canny[7].inputs.image, ['5', 0]);
});

test('combines a color guide latent with separate line conditioning in both preview and HD passes', () => {
  const { liveWorkflow } = require('./dist/comfy.js');
  const job = { ...settings, input:'sketch', inputImage:'lines.png', colorGuide:'colors.png', seed:13 };
  const preview = liveWorkflow({ ...job, quality:'preview' });
  const final = liveWorkflow({ ...job, quality:'final' });
  assert.equal(preview[7].class_type,'ControlNetApplyAdvanced');
  const [scaleId] = preview[8].inputs.pixels;
  const [guideId] = preview[scaleId].inputs.image;
  assert.equal(preview[guideId].inputs.image,'colors.png');
  assert.equal(preview[4].inputs.image,'lines.png');
  assert.deepEqual(preview[9].inputs.positive,['7',0]);
  assert.deepEqual(final[13].inputs.positive,['7',0]);
  assert.deepEqual(final[9],preview[9]);
  const sketch = (strength) => liveWorkflow({ ...job, colorGuide:undefined, controlnet:'', strength, quality:'preview' });
  assert.ok(sketch(.9)[9].inputs.denoise < sketch(.2)[9].inputs.denoise);
});

test('live 上传复用固定文件名并覆盖：temp 目录不再随帧数无限增长', async (t) => {
  const { renderLive } = require('./dist/comfy.js');
  const uploads = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    switch (new URL(url).pathname) {
      case '/upload/image': {
        const file = init.body.get('image');
        assert.equal(init.body.get('type'),'temp');
        assert.equal(init.body.get('overwrite'),'true');
        assert.match(file.name,/^wuying-view-1-(input|color)\.png$/);
        uploads.push({ name:file.name, data:await file.text() });
        return Response.json({ name:file.name, type:'temp', subfolder:'wuying-live' });
      }
      case '/prompt': {
        const { prompt } = JSON.parse(init.body);
        const files = Object.values(prompt).filter(node => node.class_type==='LoadImage').map(node => node.inputs.image);
        assert.deepEqual(files,uploads.slice(-2).map(file=>'wuying-live/'+file.name+' [temp]'));
        return Response.json({prompt_id:'live-job'});
      }
      case '/history/live-job':
        return Response.json({'live-job':{outputs:{11:{images:[{filename:'live.png',type:'temp'}]}}}});
      case '/view': return new Response(resultImage);
      default: assert.fail('Unexpected '+url);
    }
  });
  const job = { ...settings, input:'sketch', sourceImage:sketch,
    colorGuideImage:new Blob(['guide'],{type:'image/png'}), quality:'preview', slot:'view-1' };
  await renderLive(job);
  await renderLive(job);
  assert.deepEqual(uploads.map(file=>file.data),['sketch','guide','sketch','guide']);
  // 同名覆盖：两帧只占两个临时文件（旧实现每帧新名 → temp 膨胀 → ComfyUI 退出）
  assert.equal(new Set(uploads.map(file=>file.name)).size,2);
});

for (const legacy of [false, true]) {
  test(legacy ? 'older ComfyUI deletes only our queued prompt' : 'ComfyUI cancels only our job by ID', async (t) => {
    const { renderLive } = require('./dist/comfy.js');
    const abort = new AbortController();
    const paths = [];
    t.mock.method(global, 'fetch', async (url, init) => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path === '/prompt') return Response.json({ prompt_id: 'our/id' });
      if (path === '/history/our%2Fid') {
        abort.abort();
        return Response.json({});
      }
      if (path === '/api/jobs/our%2Fid/cancel') {
        assert.equal(init.method, 'POST');
        assert.equal(init.signal.aborted, false);
        return new Response(null, { status: legacy ? 404 : 200 });
      }
      if (legacy && path === '/queue') {
        assert.deepEqual(JSON.parse(init.body), { delete: ['our/id'] });
        assert.equal(init.signal.aborted, false);
        return new Response(null, { status: 200 });
      }
      assert.fail('Unexpected ' + path);
    });
    await assert.rejects(renderLive({ ...settings, input: 'text', quality: 'preview', signal: abort.signal }), { name: 'AbortError' });
    await new Promise(setImmediate);
    const expected = ['/prompt', '/history/our%2Fid', '/api/jobs/our%2Fid/cancel'];
    if (legacy) expected.push('/queue');
    assert.deepEqual(paths, expected);
  });
}

test('stopping while the live submission is acknowledged still cancels its job', async (t) => {
  const { renderLive } = require('./dist/comfy.js');
  const abort = new AbortController();
  const paths = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path === '/prompt') {
      abort.abort();
      assert.equal(init.signal.aborted, false);
      return Response.json({ prompt_id: 'just-submitted' });
    }
    if (path === '/api/jobs/just-submitted/cancel') return new Response(null, { status: 200 });
    assert.fail('Unexpected ' + path);
  });
  await assert.rejects(renderLive({ ...settings, input: 'text', quality: 'preview', signal: abort.signal }), { name: 'AbortError' });
  assert.deepEqual(paths, ['/prompt', '/api/jobs/just-submitted/cancel']);
});

test('the CyberRealistic HD workflow preserves image detail through pixel-space scaling', () => {
  const { liveWorkflow } = require('./dist/comfy.js');
  const options={ ...settings, checkpoint:'CyberRealistic_FINAL_FP16.safetensors', input:'sketch', inputImage:'ink.png' };
  const preview=liveWorkflow({ ...options, quality:'preview' });
  const final=liveWorkflow({ ...options, quality:'final' });
  assert.equal(preview[9].inputs.steps,12);
  assert.equal(final[9].inputs.sampler_name,'dpmpp_2m');
  assert.equal(final[16].class_type,'VAEDecode');
  assert.deepEqual(final[16].inputs.samples,['9',0]);
  assert.equal(final[17].class_type,'ImageScale');
  assert.deepEqual(final[17].inputs,{image:['16',0],upscale_method:'lanczos',width:1280,height:1024,crop:'disabled'});
  assert.equal(final[12].class_type,'VAEEncode');
  assert.deepEqual(final[13].inputs.latent_image,['12',0]);
});

test('实时辅助档用更少步数，最终档不变', () => {
  const { liveWorkflow } = require('./dist/comfy.js');
  const base = { input:'sketch', checkpoint:'v1-5.safetensors', controlnet:'scribble.safetensors', strength:.6, prompt:'x', inputImage:'a.png', seed:1 };
  const steps = quality => Object.values(liveWorkflow({ ...base, quality })).find(n => n.class_type === 'KSampler').inputs.steps;
  assert.equal(steps('live'), 10);
  assert.equal(steps('preview'), 12);
  assert.equal(steps('live') < steps('preview'), true);
  const turbo = Object.values(liveWorkflow({ ...base, checkpoint:'sdxl_turbo.safetensors', quality:'live' })).find(n => n.class_type === 'KSampler').inputs.steps;
  assert.equal(turbo, 4);
});


test('实时三档：步数递增、采样器统一、latent 尺寸等比且 8 对齐', () => {
  const { liveWorkflow } = require('./dist/comfy.js');
  const base = { input:'sketch', checkpoint:'v1-5.safetensors', controlnet:'scribble.safetensors', strength:.6, prompt:'x', inputImage:'a.png', colorGuide:'b.png', seed:1, quality:'live' };
  const sample = opts => Object.values(liveWorkflow({ ...base, ...opts })).find(n => n.class_type === 'KSampler').inputs;
  assert.equal(sample({ tier:'speed' }).steps, 6);
  assert.equal(sample({ tier:'balanced' }).steps, 10);
  assert.equal(sample({ tier:'quality' }).steps, 16);
  for (const tier of ['speed','balanced','quality']) {
    assert.equal(sample({ tier }).sampler_name, 'dpmpp_2m');
    assert.equal(sample({ tier }).scheduler, 'karras');
  }
  const cyber = tier => Object.values(liveWorkflow({ ...base, checkpoint:'CyberRealistic_FINAL.safetensors', tier })).find(n => n.class_type === 'KSampler').inputs.steps;
  assert.equal(cyber('speed'), 8); assert.equal(cyber('balanced'), 12); assert.equal(cyber('quality'), 20);
  // latent 尺寸跟随档位，且保持 1280×1024 的 5:4 比例、8 对齐
  for (const [w,h] of [[640,512],[800,640],[960,768]]) {
    const g = liveWorkflow({ ...base, latentWidth:w, latentHeight:h });
    const scale = Object.values(g).find(n => n.class_type === 'ImageScale');
    assert.equal(scale.inputs.width, w); assert.equal(scale.inputs.height, h);
    assert.equal(w % 8, 0); assert.equal(h % 8, 0);
    assert.ok(Math.abs(w / h - 1280 / 1024) < 1e-9, '比例必须等于 5:4，否则裁切会变形');
  }
  // preview / final 不受影响
  assert.equal(sample({ quality:'preview' }).steps, 12);
});

test('高清增强档：latent 跟随档位，二次采样固定放大到 1280×1024 并落盘保存', () => {
  const { liveWorkflow } = require('./dist/comfy.js');
  const base = { input:'sketch', checkpoint:'v1-5.safetensors', controlnet:'scribble.safetensors', strength:.6, prompt:'x', inputImage:'a.png', colorGuide:'b.png', seed:1 };
  const graph = liveWorkflow({ ...base, colorGuide:undefined, quality:'final', tier:'quality', latentWidth:960, latentHeight:768 });
  assert.equal(graph[8].class_type, 'EmptyLatentImage');
  assert.equal(graph[8].inputs.width, 960);
  assert.equal(graph[8].inputs.height, 768);
  const upscale = Object.values(graph).find(n => n.class_type === 'LatentUpscale');
  assert.equal(upscale.inputs.width, 1280);
  assert.equal(upscale.inputs.height, 1024);
  const saved = Object.values(graph).find(n => n.class_type === 'SaveImage');
  assert.equal(saved.inputs.filename_prefix, 'Wuying/hd');
  // CyberRealistic 走像素空间 lanczos 放大再编码，同样锁定 1280×1024
  const cyber = liveWorkflow({ ...base, checkpoint:'CyberRealistic_FINAL.safetensors', quality:'final', tier:'speed', latentWidth:640, latentHeight:512 });
  const scales = Object.values(cyber).filter(n => n.class_type === 'ImageScale');
  const hd = scales.find(n => n.inputs.width === 1280);
  assert.ok(hd, 'CyberRealistic 高清档必须有 1280×1024 的 lanczos 放大');
  assert.equal(hd.inputs.upscale_method, 'lanczos');
});

test('Qwen-Image-2.1 工作流：Turbo 8 级 sigma、CFG 1、latent 取编码器输出、保存节点对齐', () => {
  const { qwenWorkflow } = require('./dist/comfy.js');
  const graph = qwenWorkflow({ checkpoint:'qwen_image_2.1_turbo_int8_convrot.safetensors', prompt:'a lamp', seed:7 });
  assert.equal(graph['1'].class_type, 'UNETLoader');
  assert.equal(graph['1'].inputs.unet_name, 'qwen_image_2.1_turbo_int8_convrot.safetensors');
  assert.equal(graph['3'].class_type, 'CLIPLoader');
  assert.equal(graph['3'].inputs.type, 'qwen_image');
  assert.equal(graph['3'].inputs.clip_name, 'qwen3vl_8b_int8_convrot.safetensors');
  const encode = graph['5'];
  assert.equal(encode.class_type, 'TextEncodeQwenImage21');
  assert.equal(encode.inputs.resolution, 1024);
  assert.ok(!('images' in encode.inputs), '无参考时不应带 images');
  const guider = graph['8'];
  assert.equal(guider.class_type, 'CFGGuider');
  assert.equal(guider.inputs.cfg, 1);
  assert.deepEqual(guider.inputs.positive, ['5', 0]);
  assert.deepEqual(guider.inputs.negative, ['5', 1]);
  const sigmas = graph['9'].inputs.sigmas.split(',').map(Number);
  assert.equal(sigmas.length, 9, 'turbo 固定 8 步（9 级 sigma）');
  const sampler = graph['10'];
  assert.equal(sampler.class_type, 'SamplerCustomAdvanced');
  assert.deepEqual(sampler.inputs.latent_image, ['5', 2], 'latent 必须取编码器输出，跟随参考图长宽比');
  assert.equal(graph['11'].class_type, 'SaveImage');
  assert.equal(graph['11'].inputs.filename_prefix, 'Wuying/qwen21');
  assert.equal(graph['14'], undefined);
});

test('Qwen-Image-2.1 带参考图：LoadImage 供图，参考图用扁平动态键 images.image_1 接入并接 vae', () => {
  const { qwenWorkflow } = require('./dist/comfy.js');
  const graph = qwenWorkflow({ checkpoint:'qwen_image_2.1_turbo_int8_convrot.safetensors', prompt:'a lamp', reference:'wuying-live/input-1.png [temp]', seed:1 });
  assert.equal(graph['14'].class_type, 'LoadImage');
  assert.equal(graph['14'].inputs.image, 'wuying-live/input-1.png [temp]');
  // Autogrow 动态输入在 API 里是扁平键；写成 {images:{image_1:...}} 会被服务端静默丢弃，
  // 模型退化成纯文生图（历史 bug：渲染结果与草图造型完全无关）。
  assert.deepEqual(graph['5'].inputs['images.image_1'], ['14', 0]);
  assert.equal(graph['5'].inputs.images, undefined);
  // 不接 vae 只做视觉塔编码，参考 latent 拼不进序列，造型依然锁不住
  assert.deepEqual(graph['5'].inputs.vae, ['4', 0]);
});

test('Qwen-Image-2.1 校验：非 qwen 模型、缺提示词、缺端点都要拦截', async () => {
  const { renderQwen } = require('./dist/comfy.js');
  await assert.rejects(renderQwen({ endpoint:'http://localhost:8188', checkpoint:'v1-5.safetensors', prompt:'x' }), /Qwen-Image-2\.1/);
  await assert.rejects(renderQwen({ endpoint:'http://localhost:8188', checkpoint:'qwen_image_2.1_turbo_int8_convrot.safetensors', prompt:'  ' }), /画面描述/);
  await assert.rejects(renderQwen({ endpoint:'', checkpoint:'qwen_image_2.1_turbo_int8_convrot.safetensors', prompt:'x' }), /ComfyUI/);
});

test('Qwen-Image-2.1 渲染：上传参考图后提交正确工作流并取回结果', async t => {
  const { renderQwen } = require('./dist/comfy.js');
  let submitted;
  const fetch = t.mock.method(global, 'fetch', async (url, init) => {
    const { pathname } = new URL(url);
    if (pathname === '/upload/image') return Response.json({ name:'lamp.png', type:'temp', subfolder:'wuying-live' });
    if (pathname === '/prompt') {
      submitted = JSON.parse(init.body).prompt;
      return Response.json({ prompt_id:'qwen-job' });
    }
    if (pathname === '/history/qwen-job') return Response.json({ 'qwen-job': { outputs: { '11': { images: [{ filename:'qwen.png' }] } } } });
    if (pathname === '/view') return new Response(resultImage);
    throw new Error('Unexpected route ' + pathname);
  });
  const result = await renderQwen({ endpoint, checkpoint:'qwen_image_2.1_turbo_int8_convrot.safetensors', prompt:'a lamp', sourceImage:sketch, seed:42, slot:'live-x' });
  assert.equal(await result.blob.text(), 'rendered image');
  assert.equal(submitted['5'].class_type, 'TextEncodeQwenImage21');
  assert.equal(submitted['14'].class_type, 'LoadImage');
  assert.ok(submitted['14'].inputs.image.startsWith('wuying-live/lamp.png'));
  assert.equal(submitted['7'].inputs.noise_seed, 42);
  fetch.mock.restore();
});

test('连接检测把 Qwen-Image-2.1 diffusion 模型并入基础模型列表，老版本端点缺失可容错', async t => {
  const { testConnection } = require('./dist/comfy.js');
  for (const [diffusion, expectQwen] of [
    [[{ not:'array' }], false],
    [['sd_xl.safetensors', 'qwen_image_2.1_turbo_int8_convrot.safetensors'], true],
    [['only_sd.safetensors'], false]
  ]) {
    const fetch = t.mock.method(global, 'fetch', async url => {
      const { pathname } = new URL(url);
      if (pathname === '/models/checkpoints') return Response.json(['v1-5.safetensors']);
      if (pathname === '/models/controlnet') return Response.json(['scribble.safetensors']);
      if (pathname === '/models/diffusion_models') {
        if (Array.isArray(diffusion)) return Response.json(diffusion);
        return new Response(null, { status: 404 });
      }
      throw new Error('Unexpected route ' + pathname);
    });
    const found = await testConnection('http://localhost:8188');
    fetch.mock.restore();
    assert.equal(found.checkpoints.includes('qwen_image_2.1_turbo_int8_convrot.safetensors'), expectQwen);
    assert.equal(found.checkpoints[0], 'v1-5.safetensors');
    assert.equal(found.qwen.length, expectQwen ? 1 : 0);
  }
});

test('草图影响力：endPercent 联动 end_percent，未传时保持 1（实时链路不变）', () => {
  const { liveWorkflow, workflow } = require('./dist/comfy.js');
  const base = { input:'sketch', checkpoint:'v1-5.safetensors', controlnet:'scribble.safetensors', strength:.8, prompt:'x', inputImage:'a.png', seed:1 };
  const endOf = opts => Object.values(liveWorkflow({ ...base, ...opts })).find(n => n.class_type === 'ControlNetApplyAdvanced').inputs.end_percent;
  assert.equal(endOf({}), 1, '实时预览不传 endPercent 必须保持全程控制');
  assert.equal(endOf({ quality:'preview' }), 1);
  assert.equal(endOf({ quality:'final', tier:'quality' }), 1);
  assert.equal(endOf({ endPercent:.88 }), .88);
  const plain = workflow({ checkpoint:'v1-5.safetensors', controlnet:'scribble.safetensors', strength:1.2, prompt:'x', negative:'', image:'a.png', seed:1, endPercent:.64 });
  const apply = Object.values(plain).find(n => n.class_type === 'ControlNetApplyAdvanced');
  assert.equal(apply.inputs.strength, 1.2);
  assert.equal(apply.inputs.end_percent, .64);
});

test('generate 放宽草图影响力到 0–1.5 并透传 endPercent', async t => {
  let saveId;
  const fetch = t.mock.method(global, 'fetch', async (url, init) => {
    const { pathname } = new URL(url);
    if (pathname === '/upload/image') return Response.json({ name:'sketch.png', subfolder:'wuying' });
    if (pathname === '/prompt') {
      const graph = JSON.parse(init.body).prompt;
      [saveId] = Object.entries(graph).find(([, n]) => n.class_type === 'SaveImage');
      const [, apply] = Object.entries(graph).find(([, n]) => n.class_type === 'ControlNetApplyAdvanced');
      assert.equal(apply.inputs.strength, 1.5);
      assert.equal(apply.inputs.end_percent, 1);
      return Response.json({ prompt_id:'influence-job' });
    }
    if (pathname === '/history/influence-job') {
      return Response.json({ 'influence-job': { outputs: { [saveId]: { images: [{ filename:'out.png' }] } } } });
    }
    if (pathname === '/view') return new Response(resultImage);
    assert.fail('Unexpected ' + pathname);
  });
  const result = await generate({ ...settings, strength:1.5, endPercent:1 });
  assert.equal(await result.blob.text(), 'rendered image');
  await assert.rejects(generate({ ...settings, strength:1.6 }), /0 到 1\.5/);
  await assert.rejects(generate({ ...settings, strength:-0.1 }), /0 到 1\.5/);
  fetch.mock.restore();
});

test('草图影响力映射：influence → strength + end_percent（方案 §7.3）', () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const window = {};
  vm.runInContext(fs.readFileSync(__dirname + '/dist/workspace-render.js', 'utf8'),
    vm.createContext({ window, Blob, URL }));
  const { influenceMapping } = window.WuyingWorkspaceRender;
  // vm 跨 realm 对象原型不同，逐字段断言。
  const check=(input,strength,endPercent,message)=>{
    const mapping=influenceMapping(input);
    assert.equal(mapping.strength,strength,message);
    assert.equal(mapping.endPercent,endPercent,message);
  };
  check(0,0,.4,'影响力 0：只控制前 40%');
  check(.8,.8,.88,'方案默认 0.8');
  check(1,1,1,'1 起全程控制');
  check(1.5,1.5,1,'上限 1.5');
  check(2,1.5,1,'超过 1.5 收敛到上限');
  check(-.5,0,.4,'负值收敛到 0');
  check('abc',0,.4,'非法输入收敛到 0');
});

test('Qwen 实时通道：分辨率透传编码器，中止时取消挂起任务', async t => {
  const { renderQwen } = require('./dist/comfy.js');
  const abort = new AbortController();
  const paths = [];
  const fetch = t.mock.method(global, 'fetch', async (url, init) => {
    const { pathname } = new URL(url);
    paths.push(pathname);
    if (pathname === '/upload/image') return Response.json({ name:'lamp.png', type:'temp', subfolder:'wuying-live' });
    if (pathname === '/prompt') {
      const graph = JSON.parse(init.body).prompt;
      assert.equal(graph['5'].inputs.resolution, 512, '画质档映射的分辨率必须传给编码器');
      assert.equal(graph['14'].inputs.image.startsWith('wuying-live/lamp.png'), true);
      abort.abort();
      return Response.json({ prompt_id:'qwen-live-job' });
    }
    if (pathname === '/history/qwen-live-job') {
      abort.abort();
      return Response.json({});
    }
    if (pathname === '/api/jobs/qwen-live-job/cancel') {
      assert.equal(init.method, 'POST');
      return new Response(null, { status: 200 });
    }
    assert.fail('Unexpected ' + pathname);
  });
  await assert.rejects(renderQwen({
    endpoint, checkpoint:'qwen_image_2.1_turbo_int8_convrot.safetensors', prompt:'a lamp',
    sourceImage: sketch, seed: 1, resolution: 512, slot:'qwen-live-1', cancelPending:true, signal: abort.signal
  }), { name: 'AbortError' });
  assert.ok(paths.includes('/api/jobs/qwen-live-job/cancel'), '实时通道必须能取消挂起的 Qwen 任务');
  fetch.mock.restore();
});

test('Qwen 实时通道：分辨率越界回落 1024，取消挂起默认关闭', async t => {
  const { renderQwen } = require('./dist/comfy.js');
  const fetch = t.mock.method(global, 'fetch', async (url, init) => {
    const { pathname } = new URL(url);
    if (pathname === '/upload/image') return Response.json({ name:'lamp.png', type:'temp' });
    if (pathname === '/prompt') {
      const graph = JSON.parse(init.body).prompt;
      assert.equal(graph['5'].inputs.resolution, 1024, 'resolution 越界必须回落 1024');
      return Response.json({ prompt_id:'qwen-res-job' });
    }
    if (pathname === '/history/qwen-res-job') return Response.json({ 'qwen-res-job': { outputs: { '11': { images: [{ filename:'q.png' }] } } } });
    if (pathname === '/view') return new Response(resultImage);
    assert.fail('Unexpected ' + pathname);
  });
  await renderQwen({ endpoint, checkpoint:'qwen_image_2.1_turbo_int8_convrot.safetensors', prompt:'a lamp', sourceImage: sketch, seed: 2, resolution: 99999 });
  fetch.mock.restore();
});

test('scene region edits add a scribble ControlNet on the sketch guide', async (t) => {
  const { renderRegion } = require('./dist/comfy.js');
  const uploaded = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    const { pathname } = new URL(url);
    if (pathname === '/upload/image') {
      const data = await init.body.get('image').text();
      uploaded.push(data);
      return Response.json({ name: data + '.png', type: 'temp' });
    }
    if (pathname === '/prompt') {
      const graph = JSON.parse(init.body).prompt;
      const node = name => Object.entries(graph).find(([, value]) => value.class_type === name);
      const [applyId, apply] = node('ControlNetApplyAdvanced');
      const [, loader] = node('ControlNetLoader');
      const [, invert] = node('ImageInvert');
      assert.equal(loader.inputs.control_net_name, 'scribble.safetensors');
      assert.equal(graph[invert.inputs.image[0]].inputs.image, 'sketch-guide.png [temp]');
      assert.equal(apply.inputs.strength, 0.95);
      const [, sampler] = node('KSampler');
      assert.deepEqual(sampler.inputs.positive, [applyId, 0]);
      assert.deepEqual(sampler.inputs.negative, [applyId, 1]);
      assert.ok(node('SetLatentNoiseMask'));
      assert.equal(Object.values(graph).filter(n => n.class_type === 'LoadImage').length, 3);
      assert.ok(node('PreviewImage') || node('SaveImage'), '输出节点不能被覆盖');
      return Response.json({ prompt_id: 'scene-job' });
    }
    if (pathname === '/history/scene-job') {
      return Response.json({ 'scene-job': { outputs: { 11: { images: [{ filename: 'scene.png', type: 'temp' }] } } } });
    }
    if (pathname === '/view') return new Response(resultImage);
    assert.fail('Unexpected route ' + pathname);
  });
  await renderRegion({
    endpoint, checkpoint: 'sd15.safetensors', prompt: 'lamp on desk', denoise: 0.85, controlnet: 'scribble.safetensors', controlStrength: 0.95,
    sourceImage: new Blob(['photo-crop'], { type: 'image/png' }), maskImage: new Blob(['mask'], { type: 'image/png' }),
    guideImage: new Blob(['sketch-guide'], { type: 'image/png' }), slot: 'scene-test'
  });
  assert.deepEqual(uploaded, ['photo-crop', 'sketch-guide', 'mask']);
});

test('renderLive 拒绝 Qwen 分体式模型：给出可执行提示而不是 ckpt_name 报错', async () => {
  const { renderLive } = require('./dist/comfy.js');
  await assert.rejects(renderLive({
    ...settings, input:'text', quality:'live', checkpoint:'qwen_image_2.1_turbo_int8_convrot.safetensors', prompt:'x'
  }), /Qwen-Image-2\.1 不能走 SD 实时通道/);
});

test('qwenSigmas：默认 8 步曲线不变，12 步按原曲线插值且末步归零', () => {
  const { qwenWorkflow } = require('./dist/comfy.js');
  const eight = qwenWorkflow({ checkpoint:'qwen_image_2.1_turbo_int8_convrot.safetensors', prompt:'x' });
  assert.equal(eight['9'].inputs.sigmas.split(',').length, 9);
  assert.equal(eight['9'].inputs.sigmas.split(',')[0].trim(), '1.0');
  const twelve = qwenWorkflow({ checkpoint:'qwen_image_2.1_turbo_int8_convrot.safetensors', prompt:'x', steps:12 });
  const values = twelve['9'].inputs.sigmas.split(',').map(Number);
  assert.equal(values.length, 13);
  assert.equal(values[0], 1);
  assert.equal(values.at(-1), 0);
  for (let i = 1; i < values.length; i++) assert.ok(values[i] <= values[i - 1], 'sigma 必须单调下降');
  // 非法步数回落到默认曲线
  assert.equal(qwenWorkflow({ checkpoint:'qwen_image_2.1_turbo_int8_convrot.safetensors', prompt:'x', steps:2 })['9'].inputs.sigmas.split(',').length, 9);
});

test('Qwen-Image-2.1 双图参考：产品原图接 image_1，角度球三维结构投影接 image_2', () => {
  const { qwenWorkflow } = require('./dist/comfy.js');
  const graph = qwenWorkflow({
    checkpoint: 'qwen_image_2.1_turbo_int8_convrot.safetensors',
    prompt: 'strict view match',
    reference: 'product.png [temp]',
    reference2: 'angle-guide.png [temp]',
    steps: 16
  });
  assert.equal(graph['14'].inputs.image, 'product.png [temp]');
  assert.equal(graph['15'].inputs.image, 'angle-guide.png [temp]');
  assert.deepEqual(graph['5'].inputs['images.image_1'], ['14', 0]);
  assert.deepEqual(graph['5'].inputs['images.image_2'], ['15', 0]);
  assert.equal(graph['9'].inputs.sigmas.split(',').length, 17);
});

test('Qwen fitted product uses one aligned reference for conditioning and low-noise sampling',()=>{
  const {qwenWorkflow}=require('./dist/comfy.js');
  const opts={reference:'camera.png',fittedSize:{width:1024,height:757}};
  const g=qwenWorkflow(opts);
  assert.equal(g[16].inputs.height,768);
  const large=qwenWorkflow({...opts,fittedSize:{width:4096,height:4096}});
  assert.equal(large[16].inputs.width,1024);
  assert.equal(g[16].inputs.crop,'disabled');
  assert.equal(g[5].inputs.resolution,0);
  assert.deepEqual(g[5].inputs['images.image_1'],g[17].inputs.pixels);
  assert.deepEqual(g[10].inputs.latent_image,['17',0]);
  assert.equal(g[17].class_type,'VAEEncode');
  const sigmas=g[9].inputs.sigmas.split(',').map(Number);
  assert.ok(sigmas[0]<.4&&sigmas.at(-1)===0&&sigmas.every((n,i)=>!i||n<sigmas[i-1]));
  for(const change of [{live:true},{reference:null},{reference2:'other.png'},{fittedSize:undefined}]){
    const other=qwenWorkflow({...opts,...change});
    assert.deepEqual(other[10].inputs.latent_image,['5',2]);
    assert.equal(other[17],undefined);
  }
});

test('Hunyuan3D workflow pads to square with lanczos and preserves aspect ratio with BiRefNet',()=>{
  const {hunyuan3dWorkflow}=require('./dist/comfy.js');
  const bare=hunyuan3dWorkflow({checkpoint:'hunyuan3d-dit-v2_fp16.safetensors',image:'prod.png'});
  assert.equal(bare['24'].class_type,'ResizeAndPadImage');
  assert.equal(bare['24'].inputs.target_width,1024);
  assert.equal(bare['24'].inputs.target_height,1024);
  assert.equal(bare['24'].inputs.padding_color,'white');
  assert.equal(bare['24'].inputs.interpolation,'lanczos');
  assert.equal(bare['3'].inputs.crop,'none');
  assert.deepEqual(bare['3'].inputs.image,['24',0]);
  const clean=hunyuan3dWorkflow({checkpoint:'hunyuan3d-dit-v2_fp16.safetensors',image:'prod.png',bgModel:'birefnet.safetensors'});
  assert.deepEqual(clean['21'].inputs.image,['24',0]);
  assert.equal(clean['23'].inputs.resize_source,false);
  assert.deepEqual(clean['23'].inputs.source,['24',0]);
  assert.deepEqual(clean['3'].inputs.image,['23',0]);
});

test('FLUX guideReference starts from clean noise latent to avoid grey clay residue on low-saturation products',()=>{
  const {flux2KleinWorkflow}=require('./dist/comfy.js');
  const g=flux2KleinWorkflow({checkpoint:'flux-2-klein-4b-fp8.safetensors',prompt:'',reference:'camera.png',guideReference:'clay3d.png',steps:4});
  assert.equal(g['23'].class_type,'ReferenceLatent');
  assert.deepEqual(g['12'].inputs.latent_image,['6',0]);
  assert.equal(g['19'],undefined);
  const anchored=flux2KleinWorkflow({checkpoint:'flux-2-klein-4b-fp8.safetensors',prompt:'',reference:'grip.png',steps:4,anchorSketch:true,fittedView:true});
  assert.equal(anchored['19'].class_type,'SplitSigmas');
  assert.deepEqual(anchored['12'].inputs.latent_image,['16',0]);
});

test('3D input frames off-centre products without cropping weak edges or changing proportions',()=>{
  const {foregroundFrame}=require('./dist/comfy.js');
  const data=new Uint8ClampedArray(200*100*4);
  assert.equal(foregroundFrame(data,200,100),null);
  for(let y=0;y<45;y++)for(let x=90;x<180;x++)data[4*(200*y+x)+3]=255;
  data[4*(200*10+185)+3]=64;
  const {x,y,side}=foregroundFrame(data,200,100);
  assert.equal(side,Math.ceil(96/.86));
  assert.ok(y<0&&y+side>=45&&x<90&&x+side>185);
  assert.equal(foregroundFrame(data.fill(255),200,100),null);
});

test('Qwen frontLocalEdit maskReference wires SetLatentNoiseMask without low-sigma override',()=>{
  const {qwenWorkflow}=require('./dist/comfy.js');
  const g=qwenWorkflow({
    checkpoint:'qwen_image_2.1_turbo_int8_convrot.safetensors',
    prompt:'keep body, blue handle',
    reference:'edited.png',
    maskReference:'mask.png',
    fittedSize:{width:1024,height:757},
    steps:16
  });
  assert.equal(g['16'].class_type,'ImageScale');
  assert.equal(g['16'].inputs.crop,'disabled');
  assert.equal(g['17'].class_type,'VAEEncode');
  assert.equal(g['18'].class_type,'LoadImage');
  assert.equal(g['18'].inputs.image,'mask.png');
  assert.equal(g['19'].class_type,'ImageScale');
  assert.equal(g['19'].inputs.width,g['16'].inputs.width);
  assert.equal(g['19'].inputs.height,g['16'].inputs.height);
  assert.equal(g['19'].inputs.crop,'disabled');
  assert.equal(g['20'].class_type,'ImageToMask');
  assert.equal(g['20'].inputs.channel,'red');
  assert.equal(g['21'].class_type,'SetLatentNoiseMask');
  assert.deepEqual(g['21'].inputs.samples,['17',0]);
  assert.deepEqual(g['21'].inputs.mask,['20',0]);
  assert.deepEqual(g['10'].inputs.latent_image,['21',0]);
  assert.equal(g['9'].inputs.sigmas.split(',').length,17);
  assert.equal(Number(g['9'].inputs.sigmas.split(',')[0]),1);
});

test('renderQwen uploads maskImage and rejects invalid mask blobs',async(t)=>{
  const {renderQwen}=require('./dist/comfy.js');
  const validPng=new Blob(['png'],{type:'image/png'});
  await assert.rejects(renderQwen({
    endpoint:'http://localhost:8188',
    checkpoint:'qwen_image_2.1_turbo_int8_convrot.safetensors',
    prompt:'a lamp',
    sourceImage:validPng,
    maskImage:new Blob(['bad'],{type:'text/plain'})
  }),/局部编辑蒙版/);
  let submittedPrompt=null;
  const uploaded=[];
  t.mock.method(global,'fetch',async(url,init)=>{
    const {pathname}=new URL(url);
    if(pathname==='/upload/image'){
      const data=await init.body.get('image').text();
      uploaded.push(data);
      return Response.json({name:data+'.png',type:'temp'});
    }
    if(pathname==='/prompt'){
      submittedPrompt=JSON.parse(init.body).prompt;
      return Response.json({prompt_id:'qwen-mask-1'});
    }
    if(pathname==='/history/qwen-mask-1'){
      return Response.json({'qwen-mask-1':{outputs:{11:{images:[{filename:'out.png',type:'temp'}]}},status:{completed:true}}});
    }
    if(pathname==='/view') return new Response(resultImage);
    assert.fail('Unexpected route '+pathname);
  });
  await renderQwen({
    endpoint,
    checkpoint:'qwen_image_2.1_turbo_int8_convrot.safetensors',
    prompt:'a lamp',
    sourceImage:new Blob(['edited-src'],{type:'image/png'}),
    maskImage:new Blob(['edit-mask'],{type:'image/png'}),
    fittedSize:{width:1024,height:768},
    seed:7,
    steps:16
  });
  assert.deepEqual(uploaded,['edited-src','edit-mask']);
  assert.equal(submittedPrompt['21'].class_type,'SetLatentNoiseMask');
  assert.equal(submittedPrompt['18'].inputs.image,'edit-mask.png [temp]');
  assert.deepEqual(submittedPrompt['10'].inputs.latent_image,['21',0]);
});
