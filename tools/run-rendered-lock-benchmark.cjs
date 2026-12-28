#!/usr/bin/env node
'use strict';
// 物映平台 · P1-1 真实出图一致性对比评测器（Baseline 无锁定 vs 物映局部锁定）
// 严格区分两档评测：
//   1) 档位 A（同视角像素级 · 阶段 3 精细微调）：front (0°/0°) 局部锁定重绘 vs 无锁定全局重绘
//   2) 档位 B（换视角结构级 · 角度球多机位）：0°/15°、30°/15°、330°/15° 部件投影线稿+材质冻结 vs 无结构锁基线
//
// 用法：
//   node tools/run-rendered-lock-benchmark.cjs
//   node tools/run-rendered-lock-benchmark.cjs --endpoint http://127.0.0.1:8188 --runs 1 --size 512
//   node tools/run-rendered-lock-benchmark.cjs --out "d:/毕设/06_物映测试与数据/02_端到端测试/2026-12-10_真实出图一致性评测留档"

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const comfy = require(path.join(ROOT, 'dist', 'comfy.js'));
const shapeModel = require(path.join(ROOT, 'dist', 'shape-model.js'));
const designModel = require(path.join(ROOT, 'dist', 'design-model.js'));
const blockRender = require(path.join(ROOT, 'dist', 'block-render.js'));
const lockEval = require(path.join(ROOT, 'dist', 'lock-iou-eval.js'));

function parseArgs(argv) {
  const args = {
    endpoint: process.env.COMFY_URL || 'http://127.0.0.1:8188',
    size: 512,
    runs: 1,
    outDir: path.resolve(ROOT, '..', '06_物映测试与数据', '02_端到端测试', '2026-12-10_真实出图一致性评测留档'),
    views: 'front,mv30,mv330',
    checkpoint: '',
    controlnet: ''
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--endpoint' && argv[i + 1]) args.endpoint = argv[++i];
    else if (a === '--size' && argv[i + 1]) args.size = Math.max(256, Math.round((Number(argv[++i]) || 512) / 8) * 8);
    else if (a === '--runs' && argv[i + 1]) args.runs = Math.max(1, Math.min(5, Number(argv[++i]) || 1));
    else if (a === '--out' && argv[i + 1]) args.outDir = path.resolve(argv[++i]);
    else if (a === '--views' && argv[i + 1]) args.views = argv[++i];
    else if (a === '--checkpoint' && argv[i + 1]) args.checkpoint = argv[++i];
    else if (a === '--controlnet' && argv[i + 1]) args.controlnet = argv[++i];
  }
  return args;
}

/* ── 零依赖 PNG 编解码 ── */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const body = Buffer.concat([tag, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePngRgba(rgba, width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * (width * 4 + 1);
    raw[rowOff] = 0;
    const srcOff = y * width * 4;
    for (let x = 0; x < width * 4; x += 1) raw[rowOff + 1 + x] = rgba[srcOff + x];
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function decodePngRgbaBuffer(buf) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(sig)) throw new Error('无效 PNG 数据');
  let offset = 8, width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('不支持的 PNG 格式');
  const ch = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * ch;
  const recon = new Uint8Array(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
  };
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const val = raw[rowIn + x];
      const left = x >= ch ? recon[rowOut + x - ch] : 0;
      const up = y > 0 ? recon[rowOut - stride + x] : 0;
      const upLeft = (y > 0 && x >= ch) ? recon[rowOut - stride + x - ch] : 0;
      let out = val;
      if (filter === 1) out = (val + left) & 255;
      else if (filter === 2) out = (val + up) & 255;
      else if (filter === 3) out = (val + ((left + up) >> 1)) & 255;
      else if (filter === 4) out = (val + paeth(left, up, upLeft)) & 255;
      recon[rowOut + x] = out;
    }
  }
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const s = i * ch, d = i * 4;
    if (ch === 4) { rgba[d] = recon[s]; rgba[d + 1] = recon[s + 1]; rgba[d + 2] = recon[s + 2]; rgba[d + 3] = recon[s + 3]; }
    else if (ch === 3) { rgba[d] = recon[s]; rgba[d + 1] = recon[s + 1]; rgba[d + 2] = recon[s + 2]; rgba[d + 3] = 255; }
    else if (ch === 2) { rgba[d] = rgba[d + 1] = rgba[d + 2] = recon[s]; rgba[d + 3] = recon[s + 1]; }
    else { rgba[d] = rgba[d + 1] = rgba[d + 2] = recon[s]; rgba[d + 3] = 255; }
  }
  return { width, height, rgba };
}

function resizeRgbaNearest(src, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return src;
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  for (let y = 0; y < dstH; y += 1) {
    const sy = Math.min(srcH - 1, Math.floor((y + 0.5) * srcH / dstH));
    for (let x = 0; x < dstW; x += 1) {
      const sx = Math.min(srcW - 1, Math.floor((x + 0.5) * srcW / dstW));
      const si = (sy * srcW + sx) * 4, di = (y * dstW + x) * 4;
      out[di] = src[si]; out[di + 1] = src[si + 1]; out[di + 2] = src[si + 2]; out[di + 3] = src[si + 3];
    }
  }
  return out;
}

/* ── 纯 JS 2.5D 线稿光栅化与掩膜生成 ── */
function drawThickLine(rgba, w, h, x0, y0, x1, y1, radius, r, g, b) {
  const dx = x1 - x0, dy = y1 - y0;
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy)));
  for (let i = 0; i <= steps; i += 1) {
    const cx = Math.round(x0 + (dx * i) / steps);
    const cy = Math.round(y0 + (dy * i) / steps);
    for (let oy = -radius; oy <= radius; oy += 1) {
      const py = cy + oy;
      if (py < 0 || py >= h) continue;
      for (let ox = -radius; ox <= radius; ox += 1) {
        if (ox * ox + oy * oy > radius * radius + 0.5) continue;
        const px = cx + ox;
        if (px < 0 || px >= w) continue;
        const off = (py * w + px) * 4;
        rgba[off] = r; rgba[off + 1] = g; rgba[off + 2] = b; rgba[off + 3] = 255;
      }
    }
  }
}

function renderProjectedSketchPng(asset, azimuth, elevation, width, height, refFrame) {
  const parts = shapeModel.normalizeParts(asset.draft.parts);
  const proj = lockEval.projectPartsFixedFrame(parts, { azimuth, elevation, width, height, frame: refFrame });
  const rgba = new Uint8ClampedArray(width * height * 4);
  rgba.fill(255); // 纯白底色，供 Scribble ControlNet 反色提取线稿
  for (const face of proj.faces) {
    const pts = face.points || [];
    if (pts.length < 2) continue;
    // 轮廓面轻微浅灰填充以传达前后遮挡层次，再用深黑粗线描边
    const mask = lockEval.rasterizePolygons([pts], width, height);
    const shade = face.id === 'front' ? 244 : face.id === 'top' ? 248 : 234;
    for (let i = 0; i < width * height; i += 1) {
      if (!mask[i]) continue;
      const off = i * 4;
      rgba[off] = shade; rgba[off + 1] = shade; rgba[off + 2] = shade; rgba[off + 3] = 255;
    }
    for (let i = 0; i < pts.length; i += 1) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      drawThickLine(rgba, width, height, a.x, a.y, b.x, b.y, 1.8, 18, 18, 22);
    }
  }
  return encodePngRgba(rgba, width, height);
}

function buildProjectedMasks(asset, azimuth, elevation, width, height, refFrame) {
  const parts = shapeModel.normalizeParts(asset.draft.parts);
  const lockedSet = lockEval.resolveLockedSet(asset);
  const proj = lockEval.projectPartsFixedFrame(parts, { azimuth, elevation, width, height, frame: refFrame });
  const lockedPolys = proj.faces.filter(f => lockedSet.has(f.partId)).map(f => f.points);
  const unlockedPolys = proj.faces.filter(f => !lockedSet.has(f.partId)).map(f => f.points);
  const lockedMask = lockEval.rasterizePolygons(lockedPolys, width, height);
  const unlockedMask = lockEval.rasterizePolygons(unlockedPolys, width, height);
  return { lockedMask, unlockedMask };
}

function dilateMask(mask, width, height, radius) {
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!mask[y * width + x]) continue;
      for (let dy = -radius; dy <= radius; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -radius; dx <= radius; dx += 1) {
          if (dx * dx + dy * dy > radius * radius) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          out[ny * width + nx] = 1;
        }
      }
    }
  }
  return out;
}

function maskToPng(mask, width, height) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const v = mask[i] ? 255 : 0;
    const off = i * 4;
    rgba[off] = v; rgba[off + 1] = v; rgba[off + 2] = v; rgba[off + 3] = 255;
  }
  return encodePngRgba(rgba, width, height);
}

// 阶段 3 局部锁定保护合成：锁定掩膜内像素 bit-exact 保持原图，保护区外围 3 px 柔和过渡避免接缝
function compositeProtectedLockedPixels(beforeRgba, generatedRgba, lockedMask, width, height) {
  const out = new Uint8ClampedArray(generatedRgba);
  const ring1 = dilateMask(lockedMask, width, height, 2);
  const ring2 = dilateMask(lockedMask, width, height, 4);
  for (let i = 0; i < width * height; i += 1) {
    const off = i * 4;
    if (lockedMask[i]) {
      out[off] = beforeRgba[off];
      out[off + 1] = beforeRgba[off + 1];
      out[off + 2] = beforeRgba[off + 2];
      out[off + 3] = 255;
    } else if (ring1[i]) {
      out[off] = Math.round(beforeRgba[off] * 0.5 + generatedRgba[off] * 0.5);
      out[off + 1] = Math.round(beforeRgba[off + 1] * 0.5 + generatedRgba[off + 1] * 0.5);
      out[off + 2] = Math.round(beforeRgba[off + 2] * 0.5 + generatedRgba[off + 2] * 0.5);
      out[off + 3] = 255;
    } else if (ring2[i]) {
      out[off] = Math.round(beforeRgba[off] * 0.2 + generatedRgba[off] * 0.8);
      out[off + 1] = Math.round(beforeRgba[off + 1] * 0.2 + generatedRgba[off + 1] * 0.8);
      out[off + 2] = Math.round(beforeRgba[off + 2] * 0.2 + generatedRgba[off + 2] * 0.8);
      out[off + 3] = 255;
    }
  }
  return out;
}

/* ── 3 个标准工业设计测试用例（与 eval-multiview-lock-iou.cjs 保持一致） ── */
function makeAsset(id, name, width, height, rawParts, materials = {}) {
  const size = { width, height };
  const parts = rawParts.map(spec => {
    const part = shapeModel.createPart(spec.id, spec.shape, spec.name, spec.values, size);
    if (materials[spec.id]) {
      part.material = materials[spec.id].material || '';
      part.color = materials[spec.id].color || '';
    }
    return part;
  });
  const asset = { id, name, width, height, draft: { revision: 'rev-before', parts } };
  designModel.migrate(asset);
  return asset;
}

function buildCases() {
  // 1. 台灯
  const lampBefore = makeAsset('eval-lamp', '台灯', 1024, 768, [
    { id: 'base', shape: 'rectangle', name: '灯座', values: { x: 512, y: 635, width: 340, height: 76, depth: 180, z: 0, angle: 0, locked: true } },
    { id: 'stem', shape: 'rectangle', name: '支架', values: { x: 512, y: 440, width: 48, height: 320, depth: 48, z: 0, angle: 0, locked: true } },
    { id: 'shade', shape: 'ellipse', name: '灯罩', values: { x: 512, y: 215, width: 390, height: 210, depth: 240, z: 0, angle: 0, locked: false } }
  ], { base: { material: 'brushed titanium metal', color: 'titanium gray' }, stem: { material: 'brushed titanium metal', color: 'titanium gray' } });
  const lampAfter = structuredClone(lampBefore);
  lampAfter.draft.parts = shapeModel.updatePart(lampAfter.draft.parts, 'shade', { width: 470, height: 185, depth: 290 }, lampAfter);

  // 2. 无线鼠标
  const mouseBefore = makeAsset('eval-mouse', '无线鼠标', 1024, 768, [
    { id: 'chassis', shape: 'rectangle', name: '底壳', values: { x: 512, y: 480, width: 460, height: 96, depth: 240, z: 0, angle: 0, locked: true } },
    { id: 'wheel', shape: 'ellipse', name: '滚轮', values: { x: 645, y: 365, width: 52, height: 78, depth: 36, z: 0, angle: 0, locked: true } },
    {
      id: 'shell', shape: 'polygon', name: '上盖',
      values: {
        x: 512, y: 365, width: 440, height: 180, depth: 220, z: 0, angle: 0, locked: false,
        points: [{ x: -0.48, y: 0.45 }, { x: -0.35, y: -0.35 }, { x: 0.05, y: -0.48 }, { x: 0.42, y: -0.25 }, { x: 0.48, y: 0.45 }]
      }
    }
  ], { chassis: { material: 'matte charcoal plastic', color: 'charcoal black' }, wheel: { material: 'anodized silver aluminum', color: 'silver' } });
  const mouseAfter = structuredClone(mouseBefore);
  const sIdx = mouseAfter.draft.parts.findIndex(p => p.id === 'shell');
  const editedShell = shapeModel.editNode(mouseAfter.draft.parts[sIdx], 2, 'point', { x: 0.12, y: -0.18 });
  mouseAfter.draft.parts[sIdx] = shapeModel.updatePart([editedShell.part], 'shell', { height: 225, depth: 265 }, mouseAfter)[0];

  // 3. 意式咖啡机
  const coffeeBefore = makeAsset('eval-coffee', '意式咖啡机', 1024, 768, [
    { id: 'tray', shape: 'rectangle', name: '接水底座', values: { x: 500, y: 635, width: 420, height: 74, depth: 280, z: 0, angle: 0, locked: true } },
    { id: 'body', shape: 'rectangle', name: '主机身', values: { x: 460, y: 380, width: 260, height: 420, depth: 250, z: -10, angle: 0, locked: true } },
    { id: 'wand', shape: 'rectangle', name: '蒸汽棒', values: { x: 640, y: 390, width: 32, height: 190, depth: 32, z: 30, angle: -18, locked: false } },
    { id: 'tank', shape: 'rectangle', name: '后置水箱', values: { x: 300, y: 390, width: 90, height: 320, depth: 190, z: -30, angle: 0, locked: false } }
  ], { tray: { material: 'brushed stainless steel', color: 'silver gray' }, body: { material: 'matte cream ceramic', color: 'warm cream' } });
  const coffeeAfter = structuredClone(coffeeBefore);
  coffeeAfter.draft.parts = shapeModel.updatePart(coffeeAfter.draft.parts, 'wand', { angle: -34, height: 230, x: 668 }, coffeeAfter);
  coffeeAfter.draft.parts = shapeModel.updatePart(coffeeAfter.draft.parts, 'tank', { width: 126, depth: 235 }, coffeeAfter);

  return [
    {
      id: 'lamp', name: '台灯', seed: 10101,
      before: lampBefore, after: lampAfter,
      beforePrompt: 'minimalist modern desk lamp, brushed titanium metal base and stem, warm white matte shade, clean industrial product studio photography, softbox lighting, neutral light gray seamless background',
      afterPrompt: 'minimalist modern desk lamp with wider flat terracotta matte ceramic lampshade, industrial product studio photography, softbox lighting, neutral light gray seamless background'
    },
    {
      id: 'mouse', name: '无线鼠标', seed: 20202,
      before: mouseBefore, after: mouseAfter,
      beforePrompt: 'ergonomic wireless computer mouse, matte charcoal black bottom chassis, silver anodized scroll wheel, off-white top shell, clean industrial product studio photography, neutral light gray background',
      afterPrompt: 'ergonomic wireless computer mouse with taller sculpted sage green matte polycarbonate top shell, clean industrial product studio photography, softbox lighting, neutral light gray background'
    },
    {
      id: 'coffee', name: '意式咖啡机', seed: 30303,
      before: coffeeBefore, after: coffeeAfter,
      beforePrompt: 'compact espresso coffee machine, brushed stainless steel drip tray base, matte cream ceramic main body, chrome steam wand and clear side water tank, clean industrial product studio photography, neutral light gray background',
      afterPrompt: 'compact espresso coffee machine with wider smoked dark charcoal rear water tank and angled stainless steel steam wand, clean industrial product studio photography, neutral light gray background'
    }
  ];
}

const VIEW_SPECS = {
  front: { id: 'front', label: '同视角像素级(正视 0°/0°)', tier: 'same-view-pixel', azimuth: 0, elevation: 0, angleText: 'straight-on front elevation view' },
  mv30: { id: 'mv30', label: '换视角结构级(右前 30°/15°)', tier: 'multiview-structure', azimuth: 30, elevation: 15, angleText: 'front-right three-quarter view at 30 degrees azimuth, 15 degrees elevation' },
  mv330: { id: 'mv330', label: '换视角结构级(左前 330°/15°)', tier: 'multiview-structure', azimuth: 330, elevation: 15, angleText: 'front-left three-quarter view at 330 degrees azimuth, 15 degrees elevation' }
};

const NEGATIVE = 'lowres, worst quality, blurry, sketch lines, watermark, text, deformed, cluttered background, extra objects';

async function blobToPngBuffer(blob, expectedSize) {
  const rawBuf = Buffer.from(await blob.arrayBuffer());
  const decoded = decodePngRgbaBuffer(rawBuf);
  if (decoded.width === expectedSize && decoded.height === expectedSize) {
    return { buf: rawBuf, rgba: decoded.rgba };
  }
  const resized = resizeRgbaNearest(decoded.rgba, decoded.width, decoded.height, expectedSize, expectedSize);
  return { buf: encodePngRgba(resized, expectedSize, expectedSize), rgba: resized };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  fs.mkdirSync(args.outDir, { recursive: true });

  console.log(`[benchmark] 连接 ComfyUI: ${args.endpoint}`);
  const conn = await comfy.testConnection(args.endpoint);
  const checkpoint = args.checkpoint
    || conn.checkpoints.find(c => /cyberrealistic|v1-5|sd15/i.test(c))
    || conn.checkpoints[0];
  const controlnet = args.controlnet
    || conn.controlnets.find(c => /scribble|lineart|canny/i.test(c))
    || conn.controlnets[0] || '';
  if (!checkpoint) throw new Error('ComfyUI 未检测到可用 Checkpoint 模型');
  console.log(`[benchmark] 模型: checkpoint=${checkpoint}, controlnet=${controlnet || '无'}, size=${args.size}, runs=${args.runs}`);

  const selectedViews = args.views.split(',').map(s => VIEW_SPECS[s.trim()]).filter(Boolean);
  if (!selectedViews.length) throw new Error('未指定有效视角（可选 front,mv30,mv330）');

  const cases = buildCases();
  const manifestCases = [];
  const startAll = Date.now();

  for (const c of cases) {
    const refFrame = lockEval.computeReferenceFrame(shapeModel.normalizeParts(c.before.draft.parts));
    const freezeDirective = blockRender.lockedMaterialDirective(c.after, { lang: 'en' });

    for (const v of selectedViews) {
      const beforeSketchBuf = renderProjectedSketchPng(c.before, v.azimuth, v.elevation, args.size, args.size, refFrame);
      const afterSketchBuf = renderProjectedSketchPng(c.after, v.azimuth, v.elevation, args.size, args.size, refFrame);
      const { lockedMask } = buildProjectedMasks(c.before, v.azimuth, v.elevation, args.size, args.size, refFrame);
      const { unlockedMask: afterUnlocked } = buildProjectedMasks(c.after, v.azimuth, v.elevation, args.size, args.size, refFrame);
      const { unlockedMask: beforeUnlocked } = buildProjectedMasks(c.before, v.azimuth, v.elevation, args.size, args.size, refFrame);

      // 未锁编辑掩膜 = 修改前与修改后未锁区域并集外扩 10px，但严格剔除已锁定像素
      const unionUnlocked = new Uint8Array(args.size * args.size);
      for (let i = 0; i < unionUnlocked.length; i += 1) {
        if (beforeUnlocked[i] || afterUnlocked[i]) unionUnlocked[i] = 1;
      }
      const editRegionMask = dilateMask(unionUnlocked, args.size, args.size, 10);
      for (let i = 0; i < editRegionMask.length; i += 1) {
        if (lockedMask[i]) editRegionMask[i] = 0;
      }

      const maskFile = `${c.id}_${v.id}_locked_mask.png`;
      fs.writeFileSync(path.join(args.outDir, maskFile), maskToPng(lockedMask, args.size, args.size));
      fs.writeFileSync(path.join(args.outDir, `${c.id}_${v.id}_sketch_before.png`), beforeSketchBuf);
      fs.writeFileSync(path.join(args.outDir, `${c.id}_${v.id}_sketch_after.png`), afterSketchBuf);

      for (let r = 0; r < args.runs; r += 1) {
        const seedBase = c.seed + v.azimuth * 17 + r * 997;
        const prefix = `${c.id}_${v.id}_r${r + 1}`;
        const t0 = Date.now();
        console.log(`[benchmark] 运行 ${c.name} · ${v.label} (run ${r + 1}/${args.runs}) ...`);

        // 1) 生成修改前基准图（Before）
        const beforeRes = await comfy.renderLive({
          endpoint: args.endpoint, checkpoint, controlnet,
          input: 'sketch', quality: 'final', strength: 0.92,
          prompt: `${c.beforePrompt}, ${v.angleText}`,
          negative: NEGATIVE,
          sourceImage: new Blob([beforeSketchBuf], { type: 'image/png' }),
          latentWidth: args.size, latentHeight: args.size,
          finalWidth: args.size, finalHeight: args.size,
          seed: seedBase, slot: `bench-${prefix}-before`
        });
        const beforeImg = await blobToPngBuffer(beforeRes.blob, args.size);
        const beforeFile = `${prefix}_before.png`;
        fs.writeFileSync(path.join(args.outDir, beforeFile), beforeImg.buf);

        // 2) Baseline（无局部锁定：整图 img2img 重绘）
        const baseRes = await comfy.renderLive({
          endpoint: args.endpoint, checkpoint, controlnet: '',
          input: 'image', quality: 'final', strength: 0.45,
          denoiseOverride: 0.62,
          prompt: `${c.afterPrompt}, ${v.angleText}`,
          negative: NEGATIVE,
          sourceImage: new Blob([beforeImg.buf], { type: 'image/png' }),
          latentWidth: args.size, latentHeight: args.size,
          finalWidth: args.size, finalHeight: args.size,
          seed: seedBase + 101, slot: `bench-${prefix}-baseline`
        });
        const baseImg = await blobToPngBuffer(baseRes.blob, args.size);
        const baselineFile = `${prefix}_baseline.png`;
        fs.writeFileSync(path.join(args.outDir, baselineFile), baseImg.buf);

        // 3) 物映局部锁定
        let lockedImg;
        if (v.tier === 'same-view-pixel') {
          // 档位 A（同视角像素级）：局部掩膜重绘 + 锁定区像素级保护合成
          const editMaskBuf = maskToPng(editRegionMask, args.size, args.size);
          const regRes = await comfy.renderRegion({
            endpoint: args.endpoint, checkpoint, controlnet,
            prompt: `${c.afterPrompt}, ${freezeDirective}, ${v.angleText}`,
            negative: NEGATIVE,
            denoise: 0.72,
            controlStrength: 0.95,
            sourceImage: new Blob([beforeImg.buf], { type: 'image/png' }),
            maskImage: new Blob([editMaskBuf], { type: 'image/png' }),
            guideImage: new Blob([afterSketchBuf], { type: 'image/png' }),
            seed: seedBase + 101, slot: `bench-${prefix}-locked`
          });
          const rawReg = await blobToPngBuffer(regRes.blob, args.size);
          const protectedRgba = compositeProtectedLockedPixels(beforeImg.rgba, rawReg.rgba, lockedMask, args.size, args.size);
          lockedImg = { buf: encodePngRgba(protectedRgba, args.size, args.size), rgba: protectedRgba };
        } else {
          // 档位 B（换视角结构级）：纯 ComfyUI 2.5D 投影线稿 ControlNet + 基准图配色/光影延续 + 锁定材质冻结提示词（不做像素拷贝）
          const mvRes = await comfy.renderLive({
            endpoint: args.endpoint, checkpoint, controlnet,
            input: 'sketch', quality: 'final', strength: 0.95,
            controlStrength: 1.0,
            denoiseOverride: 0.62,
            prompt: `${c.afterPrompt}, ${freezeDirective}, ${v.angleText}`,
            negative: NEGATIVE,
            sourceImage: new Blob([afterSketchBuf], { type: 'image/png' }),
            colorGuideImage: new Blob([beforeImg.buf], { type: 'image/png' }),
            latentWidth: args.size, latentHeight: args.size,
            finalWidth: args.size, finalHeight: args.size,
            seed: seedBase + 101, slot: `bench-${prefix}-locked`
          });
          lockedImg = await blobToPngBuffer(mvRes.blob, args.size);
        }
        const lockedFile = `${prefix}_locked.png`;
        fs.writeFileSync(path.join(args.outDir, lockedFile), lockedImg.buf);

        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(`[benchmark] 完成 ${prefix} (${elapsed}s)`);

        manifestCases.push({
          id: prefix,
          tier: v.tier,
          label: `${c.name} · ${v.label}${args.runs > 1 ? ` #${r + 1}` : ''}`,
          before: beforeFile,
          baselineAfter: baselineFile,
          lockedAfter: lockedFile,
          mask: maskFile,
          diffThreshold: 12
        });
      }
    }
  }

  const manifestPath = path.join(args.outDir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({
    generatedAt: new Date().toISOString(),
    endpoint: args.endpoint,
    checkpoint,
    controlnet,
    size: args.size,
    runs: args.runs,
    cases: manifestCases
  }, null, 2), 'utf8');

  console.log(`\n[benchmark] 全部 ${manifestCases.length} 组对照出图完成（总耗时 ${((Date.now() - startAll) / 1000).toFixed(1)}s），开始汇总评测报告...`);
  const evalScript = path.join(__dirname, 'eval-multiview-lock-iou.cjs');
  const out = execFileSync(process.execPath, [evalScript, '--rendered', manifestPath, '--live'], { encoding: 'utf8' });
  console.log(out);
}

main().catch(err => {
  console.error('[benchmark] 失败:', err?.stack || err);
  process.exit(1);
});
