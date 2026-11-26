// P8 场景板出图层：分区去噪必须真的分成两段，且产品段与场景段用互斥遮罩。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function harness({cleanCutout=false}={}) {
  const calls = [];
  const outputs = [];
  const png = (tag = 'png') => new Blob([tag], { type: 'image/png' });
  const composeCalls = [], mergeCalls=[];
  const window = {
    WuyingShapeModel: require('./dist/shape-model.js'),
    WuyingComfy: {
      renderRegion: async options => {
        calls.push(options);
        const blob = png('out-' + calls.length);
        outputs.push(blob);
        return { blob };
      },
      renderLive: async options => {
        calls.push({ kind: 'live', ...options });
        return { blob: png('live-' + calls.length) };
      },
      renderQwen: async options => {
        calls.push({ kind: 'qwen', ...options });
        return { blob: png('qwen-' + calls.length) };
      }
    },
    WuyingSceneBoard: {
      normalizeScene: input => ({
        backdrop: '#f0eeea', blocks: [], props: [], strokes: [], product: null,
        prompt: '', lighting: 'studio', material: '', scene: 'studio', strength: .68, seed: 0,
        ...(input || {})
      }),
      compose: async (scene, size, resolve, options) => {
        composeCalls.push({ scene, size, resolve, options });
        return {
          image: png('image'), productMask: png('product-mask'), sceneMask: png('scene-mask'),
          cleanCutout,silhouetteMask:cleanCutout?png('silhouette-mask'):null,outline: png('outline'), box: { left: 10, top: 10, right: 90, bottom: 90 },
          ratio: { x: .1, y: .1, w: .3, h: .4, area: .12 }, cutout: true, width: size.width, height: size.height
        };
      },
      mergeRegion:async (base,patch,mask) => {
        mergeCalls.push({base,patch,mask});
        return png('merge-'+mergeCalls.length);
      },
      scenePrompt: (scene, extra) => 'PROMPT[' + (scene.lighting || '') + '|' + (scene.material || '') + '|' + (scene.prompt || '') + '|' + (extra || '') + ']',
      sceneQwenPrompt: (scene, extra) => 'QWEN[' + (scene.prompt || '') + '|' + (scene.strokes?.length || 0) + '|' + (extra || '') + ']',
      sceneNegative: 'SCENE-NEG'
    }
  };
  const context = vm.createContext({
    window, document: { createElement: () => ({ width: 0, height: 0, getContext: () => ({}), toBlob: cb => cb(png()) }) },
    Blob, Uint8ClampedArray, Uint32Array, crypto: { getRandomValues: array => { array[0] = 7; return array; } },
    Math, Number, Object, Array, String, JSON, Promise, Error, console
  });
  vm.runInContext(fs.readFileSync(__dirname + '/dist/workspace-render.js', 'utf8'), context);
  return { render: window.WuyingWorkspaceRender, calls, composeCalls, outputs, mergeCalls };
}

const scene = { lighting: 'window', material: 'matte', prompt: '户外草地', product: { blobId: 'mold-1' } };

test('场景板出图分成两段：产品区浅改、场景区深改，遮罩互斥', async () => {
  const { render, calls, outputs } = harness();
  await render.renderSceneBoard({
    scene, size: { width: 1024, height: 768 }, resolve: async () => null,
    endpoint: 'http://127.0.0.1:8188', checkpoint: 'v1-5-pruned-emaonly-fp16.safetensors',
    controlnet: 'control_v11p_sd15_scribble_fp16.safetensors', seed: 42, slot: 'scene-test'
  });
  assert.equal(calls.length, 2, '必须正好两段采样');
  const [first, second] = calls;
  assert.equal(first.maskImage.type, 'image/png');
  assert.notEqual(first.maskImage, second.maskImage, '两段不能用同一张遮罩');
  assert.ok(first.denoise <= .45, '产品段要浅，不超过 .45，实际 ' + first.denoise);
  assert.ok(second.denoise >= .7, '场景段要深，不少于 .7，实际 ' + second.denoise);
  assert.equal(second.sourceImage, outputs[0], '第二段以第一段结果为输入');
  assert.equal(first.guideImage.type, 'image/png', '产品轮廓要作控形条件');
  assert.equal(first.controlnet, 'control_v11p_sd15_scribble_fp16.safetensors');
  assert.match(first.prompt, /PROMPT\[window\|matte\|户外草地\|\]/);
  assert.equal(first.negative, 'SCENE-NEG');
  assert.equal(second.negative, 'SCENE-NEG');
  assert.equal(first.seed, 42);
  assert.equal(second.seed, 43, '两段换种子，避免同一噪声模式叠两次');
});

test('合成尺寸对齐到 8 的倍数，避免 VAE 裁掉几像素后对不上', async () => {
  const { render, composeCalls, calls } = harness();
  await render.renderSceneBoard({
    scene, size: { width: 1021, height: 767 }, resolve: async () => null,
    checkpoint: 'v1-5-pruned-emaonly-fp16.safetensors', seed: 1, slot: 's'
  });
  assert.equal(composeCalls[0].size.width, 1016);
  assert.equal(composeCalls[0].size.height, 760);
  assert.equal(calls.length, 2);
});

test('显式给的力度会被钳在安全区间，不允许把产品改形', async () => {
  const { render, calls } = harness();
  await render.renderSceneBoard({
    scene, size: { width: 512, height: 512 }, resolve: async () => null,
    checkpoint: 'v1-5-pruned-emaonly-fp16.safetensors', seed: 1, slot: 's',
    productDenoise: .9, sceneDenoise: .2
  });
  assert.equal(calls[0].denoise, .55, '产品段超过 .55 必须被压回来');
  assert.equal(calls[1].denoise, .45, '场景段低于 .45 必须被抬回去');
});

test('Qwen 通道直接拦掉：它没有局部重绘，走不了分区去噪', async () => {
  const { render, calls } = harness();
  await assert.rejects(
    () => render.renderSceneBoard({
      scene, size: { width: 512, height: 512 }, resolve: async () => null,
      checkpoint: 'qwen_image_2.1_turbo_int8_convrot.safetensors', seed: 1, slot: 's'
    }),
    /SD1\.5/
  );
  assert.equal(calls.length, 0);
});

test('没选模型时给出明确提示，不去跑半截链路', async () => {
  const { render, calls } = harness();
  await assert.rejects(
    () => render.renderSceneBoard({ scene, size: { width: 512, height: 512 }, resolve: async () => null }),
    /基础模型/
  );
  assert.equal(calls.length, 0);
});


test('实时复杂场景用外扩遮罩采样，最终按透明主体边缘合成', async () => {
  const {render,calls,composeCalls,mergeCalls}=harness({cleanCutout:true});
  const result=await render.renderSceneBoard({scene:{...scene,scene:'desk',material:'glass'},
    size:{width:640,height:480},resolve:async()=>null,endpoint:'http://127.0.0.1:8188',
    checkpoint:'v1-5-pruned-emaonly-fp16.safetensors',seed:42,slot:'live-desk',liveTier:'speed'});
  assert.equal(composeCalls[0].options.exactMasks,true);
  assert.equal(await calls[0].maskImage.text(),'product-mask');
  assert.equal(await mergeCalls[0].mask.text(),'silhouette-mask');
  assert.equal(await calls[1].sourceImage.text(),'merge-1');
  assert.equal(await mergeCalls[1].mask.text(),'scene-mask');
  assert.equal(await result.text(),'merge-2');
});

test('Krea 实时场景：Qwen 通道直接把拼贴+手绘合成图送入 Qwen 实时渲染', async () => {
  const { render, calls, composeCalls } = harness();
  const kreaScene = {
    prompt: '户外环境，草地背景',
    lighting: 'daylight',
    strokes: [{ color: '#d64538', layer: 'front', points: [{ x: .3, y: .7 }, { x: .7, y: .75 }] }]
  };
  const onPreview = () => {};
  const blob = await render.renderKreaScene({
    scene: kreaScene, size: { width: 1024, height: 768 }, resolve: async () => null,
    endpoint: 'http://127.0.0.1:8188', checkpoint: 'qwen_image_2.1_turbo_int8_convrot.safetensors',
    liveTier: 'speed', seed: 99, onPreview
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'qwen');
  assert.equal(calls[0].images.image_1.type, 'image/png');
  assert.match(calls[0].prompt, /QWEN\[户外环境，草地背景\|1\|\]/);
  assert.equal(calls[0].onPreview, onPreview);
  assert.equal(calls[0].width % 16, 0);
  assert.equal(calls[0].height % 16, 0);
  assert.equal(calls[0].cancelPending, true, '实时 Qwen 场景必须开启服务端 cancelPending 防止 GPU 队列堆积');
  assert.equal(composeCalls[0].options.masks, false, 'Qwen 实时合成应跳过冗余遮罩与轮廓编码以降低 CPU/内存占用');
  assert.equal(composeCalls[0].size.width, calls[0].width);
  assert.equal(await blob.text(), 'qwen-1');
});

test('Krea 实时场景：SD1.5 前景手绘笔迹走实时 img2img，纯产品摆放走两段保形分区去噪', async () => {
  const h1 = harness();
  await h1.render.renderKreaScene({
    scene: { ...scene, strength: .76, strokes: [{ color: '#4e5058', layer: 'front', points: [{ x: .5, y: .5 }] }] },
    size: { width: 640, height: 480 }, resolve: async () => null,
    checkpoint: 'v1-5-pruned-emaonly-fp16.safetensors', liveTier: 'speed', seed: 11
  });
  assert.equal(h1.calls.length, 1);
  assert.equal(h1.calls[0].kind, 'live');
  assert.equal(h1.calls[0].denoiseOverride, .76);

  const h2 = harness();
  await h2.render.renderKreaScene({
    scene: { ...scene, strength: .72, strokes: [] },
    size: { width: 640, height: 480 }, resolve: async () => null,
    checkpoint: 'v1-5-pruned-emaonly-fp16.safetensors', liveTier: 'speed', seed: 12
  });
  assert.equal(h2.calls.length, 2, '无前景手绘且有产品时走两段分区去噪');
});

test('视角生成（Qwen）：双图锁定角度球精确视角（图1外观+图2三维投影），不混入冲突的原视角词', async () => {
  const { render, calls } = harness();
  const source = new Blob(['product-img'], { type: 'image/png' });
  const guide = new Blob(['angle-3d-guide'], { type: 'image/png' });
  await render.generate({
    kind: 'view',
    source,
    structureImage: guide,
    viewAngle: { azimuth: 42, elevation: 23, view: 'front-right' },
    isMold: true,
    prompt: 'matte clay model',
    endpoint: 'http://127.0.0.1:8188',
    checkpoint: 'qwen_image_2.1_turbo_int8_convrot.safetensors',
    seed: 7
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'qwen');
  assert.equal(calls[0].sourceImage, source, '图1 应保留原始产品外观参考');
  assert.equal(calls[0].guideImage, guide, '图2 应传入角度球三维结构投影图');
  assert.equal(calls[0].steps, 16, '最终视角/白模出图应走 16 步高清晰度采样');
  assert.match(calls[0].prompt, /42°/);
  assert.match(calls[0].prompt, /\+23°/);
  assert.match(calls[0].prompt, /图2/);
  assert.doesNotMatch(calls[0].prompt, /Keep its silhouette, part layout, proportions and camera angle cleanly aligned/);
});

test('structureSketchBlob 方位角方向与角度球预览一致（右前 42° 露出右侧面而非镜像左侧）', async () => {
  const model = require('./dist/shape-model.js');
  // 构造一个对称长方体：右前 42°（az = -42°）应看到右侧面（x=+half），右端面法线朝向相机
  const box = { id: 'p1', shape: 'rectangle', x: 0, y: 0, width: 100, height: 60, depth: 80, z: 0, angle: 0 };
  const facesSphere = model.blockFaces(box, -42 * Math.PI / 180, 23 * Math.PI / 180);
  const facesWrong = model.blockFaces(box, +42 * Math.PI / 180, 23 * Math.PI / 180);
  // 提取非 front/back 的可见侧面 x 中心：右前视角右侧面在画面右半区（平均 x > 0）
  const sideMeanX = faces => {
    const walls = faces.filter(f => f.id.startsWith('wall-') && Math.abs(f.points.reduce((s,p)=>s+p.x,0)) > 1);
    const maxWall = walls.sort((a,b) => Math.abs(b.points.reduce((s,p)=>s+p.x,0)) - Math.abs(a.points.reduce((s,p)=>s+p.x,0)))[0];
    return maxWall.points.reduce((s,p)=>s+p.x,0) / maxWall.points.length;
  };
  assert.ok(sideMeanX(facesSphere) > 0, '右前 42° 时右侧面应在画面右侧');
  assert.ok(sideMeanX(facesWrong) < 0, '旧的正号逻辑会把侧面画到左侧造成左右镜像');
});
