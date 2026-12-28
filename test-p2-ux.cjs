'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const compare = require('./dist/studio-compare.js');
const { handleComputeTask } = require('./dist/compute-worker.js');
const { createComputeClient } = require('./dist/compute-client.js');

test('浏览器 Worker 自行加载拆分轮廓所需的草图规则', () => {
  const vm = require('node:vm');
  const messages = [];
  const worker = vm.createContext({ Uint8ClampedArray, postMessage: message => messages.push(message) });
  worker.self = worker;
  const load = script => vm.runInContext(fs.readFileSync(path.join(__dirname, 'dist', script), 'utf8'), worker);
  worker.importScripts = (...scripts) => scripts.forEach(load);
  load('compute-worker.js');
  assert.deepEqual(messages, [], messages[0]?.error);
  const size = 120;
  const rgba = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let y = 20; y < 100; y++) {
    for (let x = 25; x < 92; x++) {
      if (x >= 28 && x < 89 && y >= 23 && y < 97) continue;
      rgba.fill(0, (y * size + x) * 4, (y * size + x) * 4 + 3);
    }
  }
  worker.onmessage({ data: { id: 1, task: 'detectFromImage', payload: {buffer:rgba.buffer,width:size,height:size} } });
  assert.equal(messages.at(-1).ok, true, messages.at(-1).error);
  assert.ok(messages.at(-1).result.parts.length > 0);
});

test('重新拆分底图时，内嵌部件仍以已锁定的主体为父部件', async () => {
  const vm = require('node:vm');
  const model = require('./dist/shape-model.js');
  const vectorize = require('./dist/vectorize.js');
  const width = 512, height = 512;
  const source = { width, height, draft: { reference: { blobId: 'reference' } } };
  const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
  function paintRect(left, top, right, bottom, gray) {
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++) {
        const i = (y * width + x) * 4;
        rgba.fill(gray, i, i + 3);
      }
    }
  }
  paintRect(106, 151, 406, 361, 140);
  paintRect(210, 207, 290, 272, 55);
  const locked = model.createPart('body', 'rectangle', '主体', {
    x: 256, y: 256, width: 300, height: 210, angle: 0, depth: 90, z: 20, locked: true
  }, source);
  const lockedGeometry = structuredClone(locked);
  const page = fs.readFileSync(path.join(__dirname, 'dist', 'shape-studio.js'), 'utf8');
  const start = page.indexOf('  async function vectorizeReference()');
  const end = page.indexOf("  $('vectorize').onclick", start);
  let saved;
  await vm.runInNewContext(page.slice(start, end) + '\nvectorizeReference()', {
    $: () => ({ value: 'standard' }),
    asset: () => source,
    cachedUrl: async () => 'blob:reference',
    Image: class { set src(url) { this.onload(); } },
    document: { createElement: () => ({
      getContext: () => ({ drawImage() {}, getImageData: () => ({ data: rgba }) })
    }) },
    window: {}, structuredClone, model, vectorize, isLocked: part => part.locked,
    uid: () => 'new-inset',
    saveDraft: async update => { saved = update([locked], source); },
    selected: locked.id, selectedIds: new Set([locked.id])
  });
  assert.equal(saved.length, 2);
  assert.deepEqual(saved[0], lockedGeometry);
  const inset = saved[1];
  assert.equal(inset.parentId, locked.id);
  assert.equal(inset.depthLayer, 1);
  const front = locked.z - locked.depth / 2;
  assert.ok(inset.z - inset.depth / 2 < front && inset.z + inset.depth / 2 > front);
});

test('P2 对比弹窗数学工具：缩放夹紧、平移边界与 A/B 叠图配对', () => {
  assert.equal(compare.clampZoom(0.2), 1);
  assert.equal(compare.clampZoom(2.345), 2.35);
  assert.equal(compare.clampZoom(9), 4);
  assert.deepEqual(compare.clampPan(40, -30, 1), { tx: 0, ty: 0 });
  assert.deepEqual(compare.clampPan(90, -90, 2), { tx: 50, ty: -50 });
  assert.equal(compare.clampSplit(1), 5);
  assert.equal(compare.clampSplit(99), 95);

  const jobWithSource = {
    inputBlobId: 'src-1',
    outputs: [
      { id: 'o1', blobId: 'b1', name: '极简' },
      { id: 'o2', blobId: 'b2', name: '硬朗' }
    ]
  };
  assert.deepEqual(compare.pickSplitPair(jobWithSource, 'o2'), {
    beforeBlobId: 'src-1', beforeLabel: '源图', afterBlobId: 'b2', afterLabel: '硬朗'
  });

  const jobNoSource = {
    outputs: [
      { id: 'o1', blobId: 'b1', name: '方案 A' },
      { id: 'o2', blobId: 'b2', name: '方案 B' }
    ]
  };
  assert.deepEqual(compare.pickSplitPair(jobNoSource, 'o2'), {
    beforeBlobId: 'b1', beforeLabel: '方案 A', afterBlobId: 'b2', afterLabel: '方案 B'
  });
});

test('P2 compute-worker 任务分发与 Transferable 输出校验', () => {
  const rgba = new Uint8ClampedArray(16 * 16 * 4);
  const env = {
    WuyingVectorize: {
      detectFromImage: (data, w, h, opts) => ({
        parts: [{ id: 'p1', len: data.length, w, h, gran: opts.granularity }],
        mode: 'lineart'
      })
    },
    WuyingInflate: {
      build: () => ({
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
        indices: new Uint32Array([0, 1, 2]),
        stats: { triangles: 1 },
        size: { width: 1, height: 1, depth: 0.2 }
      }),
      isClosed: () => true
    }
  };

  const vecOut = handleComputeTask('detectFromImage', {
    buffer: rgba.buffer.slice(0), width: 16, height: 16, options: { granularity: 'fine' }
  }, env);
  assert.equal(vecOut.result.mode, 'lineart');
  assert.equal(vecOut.result.parts[0].gran, 'fine');

  const infOut = handleComputeTask('inflateBuild', {
    buffer: rgba.buffer.slice(0), width: 16, height: 16, options: { thickness: 0.5 }
  }, env);
  assert.equal(infOut.result.closed, true);
  assert.equal(infOut.transfers.length, 3);
});

test('P2 compute-client：优先走 Worker，不可用或崩溃时自动降级主线程', async () => {
  const rgba = new Uint8ClampedArray([10, 20, 30, 255, 40, 50, 60, 255]);
  const fallbackVectorize = {
    detectFromImage: (data, w, h) => ({ parts: [{ source: 'fallback', w, h, first: data[0] }], mode: 'lineart' })
  };
  const fallbackInflate = {
    build: () => ({ positions: new Float32Array(9), uvs: new Float32Array(6), indices: new Uint32Array(3), stats: { triangles: 1 }, size: { depth: 0.3 } }),
    isClosed: () => true
  };

  // 1) Worker 正常执行
  class MockWorker {
    postMessage(msg) {
      queueMicrotask(() => {
        const res = handleComputeTask(msg.task, msg.payload, {
          WuyingVectorize: { detectFromImage: (data, w, h) => ({ parts: [{ source: 'worker', w, h, first: data[0] }], mode: 'render' }) },
          WuyingInflate: fallbackInflate
        });
        this.onmessage?.({ data: { id: msg.id, ok: true, result: res.result } });
      });
    }
    terminate() {}
  }
  const client = createComputeClient({ WorkerCtor: MockWorker, fallbackVectorize, fallbackInflate });
  const r1 = await client.detectFromImage(rgba, 2, 1, {});
  assert.equal(r1.parts[0].source, 'worker');
  assert.equal(rgba[0], 10, '拷贝传输不破坏调用方原始像素缓冲');
  assert.equal(client.stats().workerRuns, 1);
  assert.equal(client.stats().fallbackRuns, 0);
  client.dispose();

  // 2) 无 Worker 时自动主线程降级
  const noWorker = createComputeClient({ WorkerCtor: null, fallbackVectorize, fallbackInflate });
  const r2 = await noWorker.inflateBuild(rgba, 2, 1, {});
  assert.equal(r2.closed, true);
  assert.equal(noWorker.stats().fallbackRuns, 1);

  // 3) Worker 运行中崩溃时无缝回退主线程
  class CrashingWorker {
    postMessage() {
      queueMicrotask(() => this.onerror?.(new Error('boom')));
    }
    terminate() {}
  }
  const recover = createComputeClient({ WorkerCtor: CrashingWorker, fallbackVectorize, fallbackInflate });
  const r3 = await recover.detectFromImage(rgba, 2, 1, {});
  assert.equal(r3.parts[0].source, 'fallback');
  assert.equal(recover.stats().workerBroken, true);
  assert.equal(recover.stats().fallbackRuns, 1);

  class FailedTaskWorker {
    postMessage({id}) {
      queueMicrotask(() => this.onmessage?.({data:{id,ok:false,error:'处理像素时失败'}}));
    }
    terminate() {}
  }
  const retry=createComputeClient({WorkerCtor:FailedTaskWorker,fallbackVectorize});
  assert.equal((await retry.detectFromImage(rgba,2,1)).parts[0].source,'fallback');
  retry.dispose();
});

test('P2 对比模块拆分与 Worker 客户端接线校验', () => {
  const read = file => fs.readFileSync(path.join(__dirname, 'dist', file), 'utf8');
  const html = read('image-studio.html');
  const css = read('image-studio.css');
  const js = read('image-studio.js');
  const view3d = read('view3d.js');
  const shapeHtml = read('shape-studio.html');
  const shapeJs = read('shape-studio.js');

  assert.match(html, /src="studio-compare\.js"/);
  assert.match(html, /src="compute-client\.js"/);
  assert.match(html, /id="studioCompareSplitToggle"/);
  assert.match(html, /id="studioCompareSplitLine"/);
  assert.match(css, /\.compare-split\b/);
  assert.match(css, /--cmp-scale/);
  assert.match(js, /WuyingStudioCompare\.createController/);
  assert.match(view3d, /WuyingCompute\.inflateBuild/);
  assert.match(shapeHtml, /src="compute-client\.js"/);
  assert.match(shapeJs, /WuyingCompute\.detectFromImage/);
});
