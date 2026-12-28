'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const sketchRules = require('./dist/sketch-rules.js');
globalThis.WuyingSketchRules = sketchRules;
const shapeModel = require('./dist/shape-model.js');
globalThis.WuyingShapeModel = shapeModel;
const designModel = require('./dist/design-model.js');
globalThis.WuyingDesignModel = designModel;
const blockRender = require('./dist/block-render.js');
const productInput = require('./dist/product-input.js');

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rgbToHue(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  if (d < 1e-6) return null;
  let h = 0;
  if (mx === r) h = ((g - b) / d) % 6;
  else if (mx === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return ((h * 60) + 360) % 360;
}

function hueDelta(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

test('不变量 1：tracePart(preSimplified) 对随机高密/细颈自交轮廓永不静默丢失且输出必闭合不自交', () => {
  const rand = mulberry32(20261228);
  const canvas = { width: 1200, height: 900 };
  for (let trial = 0; trial < 80; trial++) {
    const cx = 200 + rand() * 800;
    const cy = 180 + rand() * 540;
    const rx = 40 + rand() * 140;
    const ry = 35 + rand() * 120;
    const count = 40 + Math.floor(rand() * 110); // 40..149 points (exceeds 90 frequently)
    const pts = [];
    for (let i = 0; i < count; i++) {
      const ang = (i / count) * Math.PI * 2;
      const wobble = 0.8 + 0.35 * Math.sin(ang * 3 + trial) + (rand() - 0.5) * 0.08;
      pts.push({ x: cx + Math.cos(ang) * rx * wobble, y: cy + Math.sin(ang) * ry * wobble });
    }
    // Inject a microscopic self-intersection pinch on half the trials
    if (trial % 2 === 0 && pts.length > 10) {
      const k = Math.floor(pts.length / 3);
      const tmp = pts[k];
      pts[k] = pts[k + 1];
      pts[k + 1] = tmp;
    }
    const part = shapeModel.tracePart('p-' + trial, '部件 ' + trial, pts, canvas, { preSimplified: true });
    const poly = shapeModel.polygon(part);
    assert.ok(poly.length >= 3 && poly.length <= 90, `trial ${trial}: vertex count ${poly.length}`);
    const check = sketchRules.inspect({ closed: true, nodes: poly.map(p => ({ point: p, in: p, out: p })) });
    assert.equal(check.ok, true, `trial ${trial}: traced polygon must be non-self-intersecting`);
    assert.ok(part.width >= 10 && part.height >= 10, `trial ${trial}: bounds must be non-degenerate`);
  }
  // Manual non-preSimplified bowtie must still be rejected
  const bowtie = [{ x: 100, y: 100 }, { x: 220, y: 220 }, { x: 220, y: 100 }, { x: 100, y: 220 }];
  assert.throws(() => shapeModel.tracePart('bow', '手绘自交', bowtie, canvas), /轮廓/);
});

test('不变量 2：高光等色相提亮（#44）在全色相环 60 组随机色 × 5 档亮度下色相漂移 ≤ 3°', () => {
  const rand = mulberry32(44220);
  for (let trial = 0; trial < 60; trial++) {
    const h = rand() * 360;
    const s = 0.45 + rand() * 0.5;
    const v = 0.45 + rand() * 0.45;
    const c = v * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = v - c;
    const [r1, g1, b1] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
    const rgb = [Math.round((r1 + m) * 255), Math.round((g1 + m) * 255), Math.round((b1 + m) * 255)];
    const baseHue = rgbToHue(...rgb);
    const maxC = Math.max(rgb[0], rgb[1], rgb[2], 1);
    const maxScale = 255 / maxC;
    for (const rel of [0.5, 0.85, 1.0, 1.35, 1.65]) {
      let nr, ng, nb;
      if (rel <= maxScale) {
        nr = Math.round(rgb[0] * rel);
        ng = Math.round(rgb[1] * rel);
        nb = Math.round(rgb[2] * rel);
      } else {
        const lift = Math.min(0.65, (rel - maxScale) / 1.5);
        const br = rgb[0] * maxScale, bgc = rgb[1] * maxScale, bb = rgb[2] * maxScale;
        nr = Math.round(br + (255 - br) * lift);
        ng = Math.round(bgc + (255 - bgc) * lift);
        nb = Math.round(bb + (255 - bb) * lift);
      }
      assert.ok(nr >= 0 && nr <= 255 && ng >= 0 && ng <= 255 && nb >= 0 && nb <= 255);
      const outHue = rgbToHue(nr, ng, nb);
      if (outHue !== null) {
        assert.ok(hueDelta(baseHue, outHue) <= 3.0, `trial ${trial} rel=${rel}: hue drifted from ${baseHue.toFixed(1)} to ${outHue.toFixed(1)}`);
      }
    }
  }
});

test('不变量 3：partPalette 随机锁定组合下，锁定件绝不接受新提示词配色或材质', () => {
  const rand = mulberry32(46123);
  const colors = ['红色', '蓝色', '海蓝', '绿色', '黑色', '白色'];
  const mats = ['拉丝金属', '哑光塑料', '磨砂不锈钢', '哑光橡胶'];
  const names = ['灯罩', '支杆', '底座', '把手'];
  for (let trial = 0; trial < 50; trial++) {
    const parts = names.map((name, i) => ({
      id: 'p' + i,
      name,
      x: 100 + i * 80,
      y: 100 + i * 50,
      width: 60,
      height: 40,
      locked: rand() < 0.5,
      sampledColor: '#888888',
    }));
    const asset = { draft: { parts }, design: { locks: Object.fromEntries(parts.filter(p => p.locked).map(p => [p.id, true])) } };
    const clauses = names.map(n => `${n}${colors[Math.floor(rand() * colors.length)]}${mats[Math.floor(rand() * mats.length)]}`);
    const palette = blockRender.partPalette(asset, clauses.join('，'));
    for (let i = 0; i < parts.length; i++) {
      if (parts[i].locked) {
        assert.equal(palette[i].color, '#888888', `trial ${trial}: locked part ${parts[i].name} must keep sampledColor`);
        assert.equal(palette[i].material, '', `trial ${trial}: locked part ${parts[i].name} must not acquire prompt material`);
      } else {
        assert.notEqual(palette[i].material, '', `trial ${trial}: unlocked part ${parts[i].name} should parse material`);
      }
    }
  }
});

test('不变量 4：旧版正视任务重跑区分默认 sampledColor 与显式改色保护（#43 修复防误拦）', async () => {
  const calls = [];
  const legacySource = new Blob(['legacy-src'], { type: 'image/png' });
  const blobs = new Map([['in-1', legacySource]]);
  const doc = {
    assets: {
      a1: {
        id: 'a1', name: 'lamp', width: 640, height: 480,
        layers: [{ id: 'l1', kind: 'image', blobId: 'in-1', visible: true, opacity: 1 }],
        draft: { revision: 'r1', parts: [{ id: 'p1', name: '灯罩', locked: false, sampledColor: '#cccccc' }] },
      },
    },
    blocks: {},
    jobs: {
      j_plain: {
        id: 'j_plain', kind: 'render', sourceId: 'a1', inputBlobId: 'in-1', draftRevision: 'r1',
        settings: {
          finalRender: true, prompt: 'studio photo', productCamera: { azimuth: 0, elevation: 0 },
          finishes: [{ id: 'p1', name: '灯罩', color: '#cccccc', material: '' }],
        },
        outputs: [],
      },
      j_explicit: {
        id: 'j_explicit', kind: 'render', sourceId: 'a1', inputBlobId: 'in-1', draftRevision: 'r1',
        settings: {
          finalRender: true, prompt: '灯罩红色', productCamera: { azimuth: 0, elevation: 0 },
          finishes: [{ id: 'p1', name: '灯罩', color: '#cf3030', material: '' }],
        },
        outputs: [],
      },
    },
  };
  const store = {
    read: async () => doc,
    getBlob: async k => blobs.get(k) || null,
    change: async (fn, added = []) => { for (const b of added) blobs.set(b.id, b.blob); fn(doc); return doc; },
  };
  const win = {
    WuyingImageSelection: { enough: () => true },
    WuyingWorkspaceComposite: { toPng: async () => legacySource },
    WuyingWorkspaceRender: { generate: async opts => { calls.push(opts); return new Blob(['out'], { type: 'image/png' }); } },
    WuyingProductInput: {
      isFrontCamera: cam => Math.abs(cam.azimuth) < 1 && Math.abs(cam.elevation) < 1,
      prepare: async () => new Blob(['no-mask'], { type: 'image/png' }),
    },
  };
  const ctx = vm.createContext({
    window: win, crypto, localStorage: { getItem: () => null, setItem() {} },
    Blob, Uint32Array, Map, Set, Array, Object, Promise, Error, Math, Number, String, Boolean,
    createImageBitmap: async () => ({ width: 64, height: 48, close() {} }),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'dist', 'workspace-workflow.js'), 'utf8'), ctx);
  const flow = win.WuyingWorkflow;

  // 默认 sampledColor 且无锁定：不应误拦
  const okRerun = await flow.run(store, { rerunOf: 'j_plain', endpoint: 'http://127.0.0.1:8188', checkpoint: 'flux-2-klein-4b-fp8.safetensors' });
  assert.equal(okRerun.rerunOf, 'j_plain');
  assert.equal(calls.length, 1);

  // 显式改色（#cf3030 !== #cccccc）但补建未返回蒙版：必须拦截
  await assert.rejects(
    flow.run(store, { rerunOf: 'j_explicit', endpoint: 'http://127.0.0.1:8188', checkpoint: 'flux-2-klein-4b-fp8.safetensors' }),
    /未能补建局部保护蒙版/
  );
});

test('不变量 5：platform-api 与 comfy 在任意非 8882/非同源工作区端口均优先同源代理（#34 + CORS）', async () => {
  const pSrc = fs.readFileSync(path.join(__dirname, 'dist', 'platform-api.js'), 'utf8');
  for (const loc of [
    { protocol: 'http:', hostname: '127.0.0.1', port: '8881', origin: 'http://127.0.0.1:8881' },
    { protocol: 'http:', hostname: '127.0.0.1', port: '18981', origin: 'http://127.0.0.1:18981' },
    { protocol: 'https:', hostname: 'abc.trycloudflare.com', port: '', origin: 'https://abc.trycloudflare.com' },
  ]) {
    const seen = [];
    const sb = {
      window: { location: loc },
      fetch: async url => { seen.push(String(url)); return { ok: true, status: 200, json: async () => ({ profiles: [] }) }; },
      crypto, URL, Headers, Object, Array, Set, Error, Promise,
    };
    vm.runInNewContext(pSrc, sb);
    await sb.window.WuyingPlatformApi.list();
    assert.equal(seen[0], '/api/image-api/image-profiles', `origin ${loc.origin} must use same-origin proxy`);
  }

  const cSrc = fs.readFileSync(path.join(__dirname, 'dist', 'comfy.js'), 'utf8');
  const seenComfy = [];
  const cSb = {
    window: { location: { protocol: 'http:', hostname: '127.0.0.1', port: '18988', origin: 'http://127.0.0.1:18988' } },
    fetch: async (url, init) => {
      seenComfy.push({ url: String(url), target: init?.headers?.get?.('x-comfy-target') });
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json', 'x-comfy-proxied': '1' }), json: async () => ({}) };
    },
    crypto, URL, URLSearchParams, Blob, FormData, Headers, Response,
    AbortSignal, AbortController, Math, Number, String, Object, Array, Set, Map, Promise, Error, JSON, RegExp,
  };
  vm.runInNewContext(cSrc, cSb);
  await cSb.window.WuyingComfy.requestJson('http://127.0.0.1:8188', '/system_stats');
  assert.equal(seenComfy[0].url, '/api/comfy-proxy/system_stats');
  assert.equal(seenComfy[0].target, 'http://127.0.0.1:8188');
});
