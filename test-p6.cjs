'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const flowStages = require('./dist/flow-stages.js');
const composite = require('./dist/workspace-composite.js');
const workflow = require('./dist/workspace-workflow.js');
const projectStore = require('./dist/project-store.js');
const workspaceRender = require('./dist/workspace-render.js');
const comfy = require('./dist/comfy.js');

// ── R1: 一键转线稿保留原草图并自动降低不透明度 ──────────────────────────
test('R1: applyLineartLayers dims visible sketch layers without modifying strokes and appends multiply lineart on top', () => {
  const origStrokes = [
    { color: '#202020', size: 6, erase: false, points: [{ x: 0.1, y: 0.2 }, { x: 0.8, y: 0.7 }] },
    { color: '#000', size: 12, erase: true, points: [{ x: 0.3, y: 0.4 }] }
  ];
  const before = [
    { id: 'layer-1', name: '草图', kind: 'ink', visible: true, opacity: 1, strokes: structuredClone(origStrokes) }
  ];

  const after = flowStages.applyLineartLayers(before, { id: 'line-1', blobId: 'blob-line-1' });
  assert.equal(after.length, 2);
  assert.equal(after[0].id, 'layer-1');
  assert.equal(after[0].opacity, 0.35);
  assert.deepEqual(after[0].strokes, origStrokes);
  // Original input array/objects remain unmutated
  assert.equal(before[0].opacity, 1);

  const lineart = after[1];
  assert.deepEqual(lineart, {
    id: 'line-1',
    name: '整理线稿',
    kind: 'image',
    blobId: 'blob-line-1',
    visible: true,
    opacity: 1,
    blendMode: 'multiply',
    lineart: true
  });
});

test('R1: applyLineartLayers handles multiple layers, hidden layers, underlays, already-low opacity, and re-clicks', () => {
  const before = [
    { id: 'underlay', name: '参考底图', kind: 'image', blobId: 'b0', visible: true, opacity: 0.35, underlay: true },
    { id: 'ink-full', name: '手绘 1', kind: 'ink', visible: true, opacity: 1, strokes: [{ points: [{ x: 0.2, y: 0.2 }] }] },
    { id: 'ink-low', name: '手绘 2', kind: 'ink', visible: true, opacity: 0.2, strokes: [{ points: [{ x: 0.5, y: 0.5 }] }] },
    { id: 'ink-zero', name: '手绘 3', kind: 'ink', visible: true, opacity: 0, strokes: [{ points: [{ x: 0.6, y: 0.6 }] }] },
    { id: 'ink-hidden', name: '隐藏层', kind: 'ink', visible: false, opacity: 1, strokes: [{ points: [{ x: 0.7, y: 0.7 }] }] },
    { id: 'line-prev', name: '整理线稿', kind: 'image', blobId: 'b-prev', visible: true, opacity: 1, blendMode: 'multiply', lineart: true }
  ];

  const after = flowStages.applyLineartLayers(before, { id: 'line-2', blobId: 'b-next' });
  assert.equal(after.length, 7);
  assert.equal(after.find(l => l.id === 'underlay').opacity, 0.35);
  assert.equal(after.find(l => l.id === 'ink-full').opacity, 0.35);
  assert.equal(after.find(l => l.id === 'ink-low').opacity, 0.2);
  assert.equal(after.find(l => l.id === 'ink-zero').opacity, 0);
  assert.equal(after.find(l => l.id === 'ink-hidden').opacity, 1);
  assert.equal(after.find(l => l.id === 'line-prev').opacity, 1);
  assert.equal(after.find(l => l.id === 'line-prev').blendMode, 'multiply');
  assert.equal(after.at(-1).id, 'line-2');
  assert.equal(after.at(-1).lineart, true);
  assert.equal(after.at(-1).blendMode, 'multiply');

  // Downstream consumers still see dimmed 0.35 ink layers as active ink
  const activeInk = after.filter(l => l.visible !== false && l.opacity !== 0 && (l.opacity ?? 1) > 0 && l.kind === 'ink');
  assert.deepEqual(activeInk.map(l => l.id), ['ink-full', 'ink-low']);
});

test('R1: applyLineartLayers requires id and blobId, triggers layersSig stale detection, and supports 1-step Undo equivalence', () => {
  assert.throws(() => flowStages.applyLineartLayers([], { id: 'a' }), /缺少线稿/);
  assert.throws(() => flowStages.applyLineartLayers([], { blobId: 'b' }), /缺少线稿/);

  const before = [{ id: 's1', name: '草图', kind: 'ink', visible: true, opacity: 1, strokes: [{ points: [{ x: 0.1, y: 0.1 }] }] }];
  const snap = flowStages.layersSig(before);
  const flowState = { stage: 'sketch', stages: { sketch: { snapshot: { layersSig: snap } }, refine: { at: 1 }, ortho: { at: 2 }, render: { at: 3 } } };

  const after = flowStages.applyLineartLayers(before, { id: 'line-1', blobId: 'blob-1' });
  assert.equal(flowStages.sigMatches(after, snap), false);
  flowStages.markStale(flowState, 'sketch', true);
  assert.equal(flowStages.staleOf(flowState, 'refine'), true);
  assert.equal(flowStages.staleOf(flowState, 'ortho'), true);
  assert.equal(flowStages.staleOf(flowState, 'render'), true);

  // 1-step Undo restores `before`
  assert.equal(flowStages.sigMatches(before, snap), true);
  flowStages.markStale(flowState, 'sketch', false);
  assert.equal(flowStages.staleOf(flowState, 'refine'), false);
});

test('R1: applyLineartLayers treats null/empty sketchOpacity as 0.35 fallback while honoring explicit 0', () => {
  const base = [{ id: 's1', name: '草图', kind: 'ink', visible: true, opacity: 1, strokes: [{ points: [{ x: 0.2, y: 0.2 }] }] }];
  const withNull = flowStages.applyLineartLayers(base, { id: 'l-null', blobId: 'b-null', sketchOpacity: null });
  assert.equal(withNull[0].opacity, 0.35);

  const withEmpty = flowStages.applyLineartLayers(base, { id: 'l-empty', blobId: 'b-empty', sketchOpacity: '' });
  assert.equal(withEmpty[0].opacity, 0.35);

  const withZero = flowStages.applyLineartLayers(base, { id: 'l-zero', blobId: 'b-zero', sketchOpacity: 0 });
  assert.equal(withZero[0].opacity, 0);
});

test('R1: workspace-composite UMD exports blendModes, normalizeBlend, and isTransparent', () => {
  assert.equal(composite.blendModes.multiply, '正片叠底');
  assert.equal(composite.normalizeBlend('multiply'), 'multiply');
  assert.equal(composite.normalizeBlend('unknown-mode'), 'source-over');
  const layers = flowStages.applyLineartLayers(
    [{ id: 's1', kind: 'ink', visible: true, opacity: 1, strokes: [] }],
    { id: 'l1', blobId: 'b1' }
  );
  assert.equal(composite.isTransparent({ layers }), false);
});

// ── R2: 草图阶段一键 4 视图参考入口 ──────────────────────────────────────
function createMockStore(initialDoc) {
  let doc = structuredClone(initialDoc);
  const blobs = new Map();
  return {
    blobs,
    async read() { return structuredClone(doc); },
    async change(mutator, newBlobs = []) {
      const next = structuredClone(doc);
      await mutator(next);
      for (const { id, blob } of newBlobs) blobs.set(id, blob);
      doc = next;
      return structuredClone(doc);
    },
    async getBlob(id) { return blobs.get(id) || null; }
  };
}

test('R2: viewPresets and normalizeViews support the 4 sketch reference views in order', () => {
  const order = ['front', 'left', 'top', 'front-right'];
  for (const v of order) {
    assert.ok(workflow.viewPresets[v], `missing preset ${v}`);
  }
  assert.deepEqual(workflow.normalizeViews(order), order);
});

test('R2: flow.run with referenceOnly persists job.referenceOnly, generates 4 views, never mutates design/draft, and skips structureSketchBlob', async (t) => {
  const prevComposite = globalThis.WuyingWorkspaceComposite;
  const prevRender = globalThis.WuyingWorkspaceRender;
  const prevBlockRender = globalThis.WuyingBlockRender;
  t.after(() => {
    globalThis.WuyingWorkspaceComposite = prevComposite;
    globalThis.WuyingWorkspaceRender = prevRender;
    globalThis.WuyingBlockRender = prevBlockRender;
  });

  let structureSketchCalls = 0;
  const generateCalls = [];
  globalThis.WuyingWorkspaceComposite = {
    toPng: async () => ({ size: 16, type: 'image/png', width: 1024, height: 768 }),
    isTransparent: () => false
  };
  globalThis.WuyingBlockRender = {
    lockedMaterialDirective: () => '',
    renderDepthBlob: async () => { throw new Error('should not render depth for referenceOnly'); }
  };
  globalThis.WuyingWorkspaceRender = {
    resolveViewAngle: (view) => ({ azimuth: view === 'front' ? 0 : 45, elevation: 0 }),
    cameraAnglePrompt: (angle) => `azimuth ${angle.azimuth}`,
    orthoSnapshot: () => { throw new Error('should not compute orthoSnapshot for referenceOnly'); },
    structureSketchBlob: async () => { structureSketchCalls += 1; return { size: 8, type: 'image/png' }; },
    generate: async (opts) => {
      generateCalls.push(opts);
      return { size: 32, type: 'image/png', width: 1024, height: 768 };
    }
  };

  const designSnap = { views: { front: { parts: [{ id: 'p1', shape: 'box' }] } } };
  const draftSnap = { revision: 'rev-1', parts: [{ id: 'p1', name: '主体', x: 0.2, y: 0.2, w: 0.5, h: 0.5, locked: true }] };
  const store = createMockStore({
    assets: {
      a1: {
        id: 'a1', name: '草图 1', width: 1024, height: 768,
        layers: [{ id: 'l1', kind: 'ink', visible: true, opacity: 1, strokes: [{ points: [{ x: 0.2, y: 0.2 }, { x: 0.7, y: 0.7 }] }] }],
        design: structuredClone(designSnap),
        draft: structuredClone(draftSnap)
      }
    },
    blocks: {},
    jobs: {}
  });

  const job = await workflow.run(store, {
    kind: 'view',
    sourceId: 'a1',
    views: ['front', 'left', 'top', 'front-right'],
    quantity: 4,
    referenceOnly: true,
    orthographic: false,
    strength: 0.65,
    prompt: 'minimalist lamp',
    provider: 'comfy',
    endpoint: 'http://127.0.0.1:8188',
    checkpoint: 'sd15.safetensors'
  });

  assert.equal(job.referenceOnly, true);
  assert.equal(job.outputs.length, 4);
  assert.deepEqual(job.outputs.map(o => o.view), ['front', 'left', 'top', 'front-right']);
  assert.equal(structureSketchCalls, 0);
  assert.equal(generateCalls.length, 4);

  const afterDoc = await store.read();
  assert.equal(afterDoc.jobs[job.id].referenceOnly, true);
  assert.deepEqual(afterDoc.assets.a1.design, designSnap);
  assert.deepEqual(afterDoc.assets.a1.draft, draftSnap);
});

test('R2: referenceOnly rejects empty sketch canvas even when draft.parts exists', async () => {
  const store = createMockStore({
    assets: {
      a1: {
        id: 'a1', name: '空草图', width: 1024, height: 768,
        layers: [{ id: 'l1', kind: 'ink', visible: true, opacity: 1, strokes: [] }],
        draft: { revision: 'rev-1', parts: [{ id: 'p1', name: '部件' }] }
      }
    },
    blocks: {},
    jobs: {}
  });

  await assert.rejects(
    () => workflow.run(store, {
      kind: 'view',
      sourceId: 'a1',
      views: ['front', 'left', 'top', 'front-right'],
      quantity: 4,
      referenceOnly: true,
      prompt: 'test',
      provider: 'comfy',
      endpoint: 'http://127.0.0.1:8188',
      checkpoint: 'sd15.safetensors'
    }),
    /先画几笔/
  );
});

test('R2: referenceOnly supports AbortSignal cancellation mid-batch', async (t) => {
  const prevComposite = globalThis.WuyingWorkspaceComposite;
  const prevRender = globalThis.WuyingWorkspaceRender;
  t.after(() => {
    globalThis.WuyingWorkspaceComposite = prevComposite;
    globalThis.WuyingWorkspaceRender = prevRender;
  });

  const controller = new AbortController();
  globalThis.WuyingWorkspaceComposite = {
    toPng: async () => ({ size: 16, type: 'image/png', width: 1024, height: 768 }),
    isTransparent: () => false
  };
  globalThis.WuyingWorkspaceRender = {
    resolveViewAngle: () => ({ azimuth: 0, elevation: 0 }),
    cameraAnglePrompt: () => 'front',
    generate: async () => {
      controller.abort(new DOMException('Aborted', 'AbortError'));
      return { size: 16, type: 'image/png', width: 1024, height: 768 };
    }
  };

  const store = createMockStore({
    assets: {
      a1: {
        id: 'a1', name: '草图 1', width: 1024, height: 768,
        layers: [{ id: 'l1', kind: 'ink', visible: true, opacity: 1, strokes: [{ points: [{ x: 0.1, y: 0.1 }] }] }]
      }
    },
    blocks: {},
    jobs: {}
  });

  await assert.rejects(
    () => workflow.run(store, {
      kind: 'view', sourceId: 'a1', views: ['front', 'left', 'top', 'front-right'],
      quantity: 4, referenceOnly: true, prompt: 'test',
      provider: 'comfy', endpoint: 'http://127.0.0.1:8188', checkpoint: 'sd15.safetensors'
    }, { signal: controller.signal }),
    err => err.name === 'AbortError'
  );

  const afterDoc = await store.read();
  const jobs = Object.values(afterDoc.jobs);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, 'canceled');
  assert.equal(jobs[0].referenceOnly, true);
});

test('R2: isFinalViewCandidate and shouldExcludeFromFinalViews exclude referenceOnly jobs', () => {
  const refJob = { id: 'j1', sourceId: 'a1', kind: 'view', referenceOnly: true, draftRevision: 'r1', prompt: 'x' };
  const orthoJob = { id: 'j2', sourceId: 'a1', kind: 'view', ortho: { front: {} }, draftRevision: 'r1', prompt: 'x' };

  assert.equal(workflow.shouldExcludeFromFinalViews(refJob), true);
  assert.equal(workflow.shouldExcludeFromFinalViews(orthoJob), false);
  assert.equal(workflow.isFinalViewCandidate(refJob, { sourceId: 'a1', revision: 'r1', hasParts: false }), false);
  assert.equal(workflow.isFinalViewCandidate(orthoJob, { sourceId: 'a1', revision: 'r1', hasParts: true }), true);
});

// ── R3: 新建画布比例选择与 SD1.5 自适应尺寸 ────────────────────────────
test('R3: CANVAS_PRESETS and resolveCanvasSize validate presets and custom dimensions', () => {
  assert.deepEqual(projectStore.resolveCanvasSize(), { aspect: '4:3', width: 1024, height: 768 });
  assert.deepEqual(projectStore.resolveCanvasSize({ aspect: '4:3' }), { aspect: '4:3', width: 1024, height: 768 });
  assert.deepEqual(projectStore.resolveCanvasSize({ aspect: '1:1' }), { aspect: '1:1', width: 1024, height: 1024 });
  assert.deepEqual(projectStore.resolveCanvasSize({ aspect: '16:9' }), { aspect: '16:9', width: 1024, height: 576 });
  assert.deepEqual(projectStore.resolveCanvasSize({ aspect: '3:4' }), { aspect: '3:4', width: 768, height: 1024 });
  assert.deepEqual(projectStore.resolveCanvasSize({ aspect: '9:16' }), { aspect: '9:16', width: 576, height: 1024 });

  // Valid custom sizes
  assert.deepEqual(projectStore.resolveCanvasSize({ aspect: 'custom', width: 64, height: 64 }), { aspect: 'custom', width: 64, height: 64 });
  assert.deepEqual(projectStore.resolveCanvasSize({ aspect: 'custom', width: '4096', height: '4096' }), { aspect: 'custom', width: 4096, height: 4096 });
  assert.deepEqual(projectStore.resolveCanvasSize({ aspect: 'custom', width: 4096, height: 1024 }), { aspect: 'custom', width: 4096, height: 1024 });
  assert.deepEqual(projectStore.resolveCanvasSize({ aspect: 'custom', width: 1001, height: 701 }), { aspect: 'custom', width: 1001, height: 701 });

  // Invalid custom sizes
  assert.throws(() => projectStore.resolveCanvasSize({ aspect: 'custom', width: 63, height: 512 }), /64 到 4096/);
  assert.throws(() => projectStore.resolveCanvasSize({ aspect: 'custom', width: 4097, height: 1024 }), /64 到 4096/);
  assert.throws(() => projectStore.resolveCanvasSize({ aspect: 'custom', width: 100.5, height: 200 }), /整数/);
  assert.throws(() => projectStore.resolveCanvasSize({ aspect: 'custom', width: '', height: 200 }), /整数/);
  assert.throws(() => projectStore.resolveCanvasSize({ aspect: 'custom', width: 4096, height: 1023 }), /4:1/);
  assert.throws(() => projectStore.resolveCanvasSize({ aspect: 'custom', width: 100, height: 500 }), /4:1/);
  assert.throws(() => projectStore.resolveCanvasSize({ aspect: 'invalid-ratio' }), /画布比例/);
});

test('R3: canvasFromLocation parses URL canvas param and safely falls back on invalid values', () => {
  assert.equal(projectStore.canvasFromLocation('https://localhost/workbench.html?project=123'), null);

  const portrait = encodeURIComponent(JSON.stringify({ aspect: '9:16', width: 576, height: 1024 }));
  assert.deepEqual(
    projectStore.canvasFromLocation(`https://localhost/workbench.html?project=123&canvas=${portrait}`),
    { aspect: '9:16', width: 576, height: 1024 }
  );

  const custom = encodeURIComponent(JSON.stringify({ aspect: 'custom', width: 800, height: 600 }));
  assert.deepEqual(
    projectStore.canvasFromLocation(`https://localhost/workbench.html?canvas=${custom}`),
    { aspect: 'custom', width: 800, height: 600 }
  );

  assert.deepEqual(
    projectStore.canvasFromLocation('https://localhost/workbench.html?canvas=%7Bbad-json'),
    { aspect: '4:3', width: 1024, height: 768 }
  );
  const badRatio = encodeURIComponent(JSON.stringify({ aspect: 'custom', width: 5000, height: 10 }));
  assert.deepEqual(
    projectStore.canvasFromLocation(`https://localhost/workbench.html?canvas=${badRatio}`),
    { aspect: '4:3', width: 1024, height: 768 }
  );
});

test('R3: modelFrameFor computes 8-aligned aspect-preserving frames and defaults to 1280x1024 when omitted', () => {
  assert.deepEqual(workspaceRender.modelFrameFor(), { width: 1280, height: 1024 });
  assert.deepEqual(workspaceRender.modelFrameFor(null), { width: 1280, height: 1024 });
  assert.deepEqual(workspaceRender.modelFrameFor({ width: 0, height: 0 }), { width: 1280, height: 1024 });

  const cases = [
    { width: 1024, height: 768 },
    { width: 1024, height: 1024 },
    { width: 1024, height: 576 },
    { width: 768, height: 1024 },
    { width: 576, height: 1024 },
    { width: 1001, height: 701 },
    { width: 4096, height: 1024 }
  ];
  for (const input of cases) {
    const frame = workspaceRender.modelFrameFor(input);
    assert.equal(frame.width % 8, 0);
    assert.equal(frame.height % 8, 0);
    assert.ok(frame.width >= 64 && frame.width <= 2048);
    assert.ok(frame.height >= 64 && frame.height <= 2048);
    if (input.width > input.height) assert.ok(frame.width > frame.height);
    if (input.width < input.height) assert.ok(frame.width < frame.height);
    if (input.width === input.height) assert.equal(frame.width, frame.height);
    const ratioErr = Math.abs((frame.width / frame.height) - (input.width / input.height)) / (input.width / input.height);
    assert.ok(ratioErr < 0.02, `aspect drift too large for ${input.width}x${input.height}: got ${frame.width}x${frame.height}`);
  }
});

test('R3: modelFrameFor handles Infinity inputs and extreme finite aspect ratios without NaN or overflow', () => {
  assert.deepEqual(workspaceRender.modelFrameFor({ width: Infinity, height: 768 }), { width: 1280, height: 1024 });
  assert.deepEqual(workspaceRender.modelFrameFor({ width: 768, height: Infinity }), { width: 1280, height: 1024 });
  assert.deepEqual(workspaceRender.modelFrameFor({ width: Infinity, height: Infinity }), { width: 1280, height: 1024 });
  assert.deepEqual(workspaceRender.modelFrameFor({ width: -Infinity, height: 768 }), { width: 1280, height: 1024 });

  for (const extreme of [
    { width: 1e308, height: 1 },
    { width: 1, height: 1e308 },
    { width: 1e308, height: 1e-100 },
    { width: 1e-100, height: 1e308 }
  ]) {
    const frame = workspaceRender.modelFrameFor(extreme);
    assert.ok(Number.isFinite(frame.width) && Number.isFinite(frame.height), `non-finite frame for ${extreme.width}x${extreme.height}`);
    assert.equal(frame.width % 8, 0);
    assert.equal(frame.height % 8, 0);
    assert.ok(frame.width >= 64 && frame.width <= 2048);
    assert.ok(frame.height >= 64 && frame.height <= 2048);
  }
  assert.deepEqual(workspaceRender.modelFrameFor({ width: 1e308, height: 1 }), { width: 2048, height: 64 });
  assert.deepEqual(workspaceRender.modelFrameFor({ width: 1, height: 1e308 }), { width: 64, height: 2048 });
});

test('R3: comfy.liveWorkflow preserves 1280x1024 default and honors custom 8-aligned finalWidth/finalHeight', () => {
  const base = {
    input: 'sketch',
    quality: 'final',
    controlnet: 'scribble.safetensors',
    strength: 0.8,
    prompt: 'product sketch',
    inputImage: 'in.png',
    seed: 42
  };

  const defaultStd = comfy.liveWorkflow({ ...base, checkpoint: 'sd15.safetensors' });
  assert.equal(defaultStd[12].class_type, 'LatentUpscale');
  assert.equal(defaultStd[12].inputs.width, 1280);
  assert.equal(defaultStd[12].inputs.height, 1024);

  const defaultCyber = comfy.liveWorkflow({ ...base, checkpoint: 'CyberRealistic_FINAL_FP16.safetensors' });
  assert.equal(defaultCyber[17].class_type, 'ImageScale');
  assert.equal(defaultCyber[17].inputs.width, 1280);
  assert.equal(defaultCyber[17].inputs.height, 1024);

  const portraitStd = comfy.liveWorkflow({
    ...base,
    checkpoint: 'sd15.safetensors',
    latentWidth: 536,
    latentHeight: 952,
    finalWidth: 856,
    finalHeight: 1528
  });
  assert.equal(portraitStd[12].inputs.width, 856);
  assert.equal(portraitStd[12].inputs.height, 1528);

  const unalignedCyber = comfy.liveWorkflow({
    ...base,
    checkpoint: 'CyberRealistic_FINAL_FP16.safetensors',
    finalWidth: 853,
    finalHeight: 1523
  });
  assert.equal(unalignedCyber[17].inputs.width, 856);
  assert.equal(unalignedCyber[17].inputs.height, 1520);
});
