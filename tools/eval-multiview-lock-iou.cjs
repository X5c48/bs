#!/usr/bin/env node
'use strict';
// 多视角局部锁定 IoU 自动化评测 CLI（面向「精细微调」模块与论文量化验证）
// 用法：
//   node tools/eval-multiview-lock-iou.cjs              # 离线几何+像素锁全量评测（默认）
//   node tools/eval-multiview-lock-iou.cjs --live       # 附带探测本机 ComfyUI (8188) 健康状态
//   node tools/eval-multiview-lock-iou.cjs --size 320   # 指定光栅化分辨率（默认 256）

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const shapeModel = require(path.join(ROOT, 'dist', 'shape-model.js'));
const designModel = require(path.join(ROOT, 'dist', 'design-model.js'));
const lockEval = require(path.join(ROOT, 'dist', 'lock-iou-eval.js'));

function parseArgs(argv) {
  const args = { live: false, size: 256, outDir: __dirname };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--live') args.live = true;
    else if (a === '--size' && argv[i + 1]) args.size = Math.max(64, Number(argv[++i]) || 256);
    else if (a === '--out' && argv[i + 1]) args.outDir = path.resolve(argv[++i]);
  }
  return args;
}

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
  const asset = {
    id,
    name,
    width,
    height,
    draft: { revision: 'rev-before', parts }
  };
  designModel.migrate(asset);
  return asset;
}

function cloneAsset(asset, nextRev = 'rev-after') {
  const next = structuredClone(asset);
  next.draft.revision = nextRev;
  if (next.design) {
    next.design.revision = nextRev;
    if (next.design.views?.front) next.design.views.front.revision = nextRev;
  }
  return next;
}

// 构造合成 RGBA 图对：模拟「阶段 3 精细微调」像素级锁定合成（仅在未锁区域重绘，锁定区 bit-exact 保留）
function buildPixelLockPair(assetBefore, width, height) {
  const lockedMask = lockEval.buildFrontLockedMask(assetBefore, width, height);
  const rgbaBefore = new Uint8ClampedArray(width * height * 4);
  const rgbaAfter = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = y * width + x;
      const off = idx * 4;
      const r = (x * 3 + 40) & 255;
      const g = (y * 2 + 80) & 255;
      const b = ((x + y) + 120) & 255;
      rgbaBefore[off] = r; rgbaBefore[off + 1] = g; rgbaBefore[off + 2] = b; rgbaBefore[off + 3] = 255;
      if (lockedMask[idx] > 0) {
        // 锁定区像素原样保留
        rgbaAfter[off] = r; rgbaAfter[off + 1] = g; rgbaAfter[off + 2] = b; rgbaAfter[off + 3] = 255;
      } else {
        // 非锁定区模拟 AI 局部微调与材质重绘
        rgbaAfter[off] = (r + 55) & 255;
        rgbaAfter[off + 1] = (g + 30) & 255;
        rgbaAfter[off + 2] = (b + 75) & 255;
        rgbaAfter[off + 3] = 255;
      }
    }
  }
  return { rgbaBefore, rgbaAfter, pixelWidth: width, pixelHeight: height };
}

function buildFixtures(size) {
  // 用例 1：台灯（灯座 + 支架锁定，微调灯罩宽/厚 + 阶段 3 像素级锁定校验）
  const lampBefore = makeAsset('eval-lamp', '台灯', 1024, 768, [
    { id: 'base', shape: 'rectangle', name: '灯座', values: { x: 512, y: 635, width: 340, height: 76, depth: 180, z: 0, angle: 0, locked: true } },
    { id: 'stem', shape: 'rectangle', name: '支架', values: { x: 512, y: 440, width: 48, height: 320, depth: 48, z: 0, angle: 0, locked: true } },
    { id: 'shade', shape: 'ellipse', name: '灯罩', values: { x: 512, y: 215, width: 390, height: 210, depth: 240, z: 0, angle: 0, locked: false } }
  ], {
    base: { material: '拉丝金属', color: '钛灰' },
    stem: { material: '拉丝金属', color: '钛灰' }
  });
  const lampAfter = cloneAsset(lampBefore);
  lampAfter.draft.parts = shapeModel.updatePart(lampAfter.draft.parts, 'shade', { width: 470, height: 185, depth: 290 }, lampAfter);
  const lampPixels = buildPixelLockPair(lampBefore, 192, 144);

  // 用例 2：无线鼠标（底壳 + 滚轮锁定，通过多边形节点编辑调整上盖轮廓与高度）
  const mouseBefore = makeAsset('eval-mouse', '无线鼠标', 1024, 768, [
    { id: 'chassis', shape: 'rectangle', name: '底壳', values: { x: 512, y: 480, width: 460, height: 96, depth: 240, z: 0, angle: 0, locked: true } },
    { id: 'wheel', shape: 'ellipse', name: '滚轮', values: { x: 645, y: 365, width: 52, height: 78, depth: 36, z: 0, angle: 0, locked: true } },
    {
      id: 'shell', shape: 'polygon', name: '上盖',
      values: {
        x: 512, y: 365, width: 440, height: 180, depth: 220, z: 0, angle: 0, locked: false,
        points: [
          { x: -0.48, y: 0.45 }, { x: -0.35, y: -0.35 }, { x: 0.05, y: -0.48 },
          { x: 0.42, y: -0.25 }, { x: 0.48, y: 0.45 }
        ]
      }
    }
  ], {
    chassis: { material: '磨砂塑料', color: '炭黑' },
    wheel: { material: '阳极氧化铝', color: '银色' }
  });
  const mouseAfter = cloneAsset(mouseBefore);
  const shellIdx = mouseAfter.draft.parts.findIndex(p => p.id === 'shell');
  const editedShell = shapeModel.editNode(mouseAfter.draft.parts[shellIdx], 2, 'point', { x: 0.12, y: -0.18 });
  if (!editedShell.ok) throw new Error('鼠标上盖节点编辑用例构造失败');
  mouseAfter.draft.parts[shellIdx] = shapeModel.updatePart([editedShell.part], 'shell', { height: 225, depth: 265 }, mouseAfter)[0];

  // 用例 3：意式咖啡机（底座 + 主机身锁定，旋转并放大蒸汽棒与水箱）
  const coffeeBefore = makeAsset('eval-coffee', '意式咖啡机', 1024, 768, [
    { id: 'tray', shape: 'rectangle', name: '接水底座', values: { x: 500, y: 635, width: 420, height: 74, depth: 280, z: 0, angle: 0, locked: true } },
    { id: 'body', shape: 'rectangle', name: '主机身', values: { x: 460, y: 380, width: 260, height: 420, depth: 250, z: -10, angle: 0, locked: true } },
    { id: 'wand', shape: 'rectangle', name: '蒸汽棒', values: { x: 640, y: 390, width: 32, height: 190, depth: 32, z: 30, angle: -18, locked: false } },
    { id: 'tank', shape: 'rectangle', name: '后置水箱', values: { x: 300, y: 390, width: 90, height: 320, depth: 190, z: -30, angle: 0, locked: false } }
  ], {
    tray: { material: '拉丝不锈钢', color: '银灰' },
    body: { material: '陶瓷釉面', color: '奶白' }
  });
  const coffeeAfter = cloneAsset(coffeeBefore);
  coffeeAfter.draft.parts = shapeModel.updatePart(coffeeAfter.draft.parts, 'wand', { angle: -34, height: 230, x: 668 }, coffeeAfter);
  coffeeAfter.draft.parts = shapeModel.updatePart(coffeeAfter.draft.parts, 'tank', { width: 126, depth: 235 }, coffeeAfter);

  // 用例 4：负对照（故意绕过保护篡改已锁定底座位置与宽度，验证评测器能稳定检出违规）
  const tamperedAfter = cloneAsset(lampBefore, 'rev-tampered');
  tamperedAfter.draft.parts = tamperedAfter.draft.parts.map(p => (
    p.id === 'base' ? { ...p, x: p.x + 56, width: p.width + 80, depth: p.depth + 45 } : p
  ));

  return [
    {
      id: 'lamp',
      label: '台灯（锁灯座+支架，改灯罩宽/厚 + 像素锁）',
      expectPass: true,
      before: lampBefore,
      after: lampAfter,
      options: { width: size, height: size, ...lampPixels }
    },
    {
      id: 'mouse',
      label: '无线鼠标（锁底壳+滚轮，节点调上盖曲线）',
      expectPass: true,
      before: mouseBefore,
      after: mouseAfter,
      options: { width: size, height: size }
    },
    {
      id: 'coffee',
      label: '意式咖啡机（锁机身+底座，转蒸汽棒+扩水箱）',
      expectPass: true,
      before: coffeeBefore,
      after: coffeeAfter,
      options: { width: size, height: size }
    },
    {
      id: 'negative-tamper',
      label: '负对照（篡改已锁灯座位置与尺寸）',
      expectPass: false,
      before: lampBefore,
      after: tamperedAfter,
      options: { width: size, height: size, requireUnlockedChange: false }
    }
  ];
}

async function probeLiveComfy() {
  const endpoint = process.env.COMFY_URL || 'http://127.0.0.1:8188';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await fetch(`${endpoint}/system_stats`, { signal: ctrl.signal });
    if (!res.ok) return { reachable: false, endpoint, status: res.status };
    const data = await res.json();
    const device = data?.devices?.[0]?.name || 'unknown';
    return { reachable: true, endpoint, device };
  } catch (err) {
    return { reachable: false, endpoint, error: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const fixtures = buildFixtures(args.size);
  const results = [];
  let allOk = true;

  for (const fx of fixtures) {
    const report = lockEval.evaluateMultiViewLockConsistency(fx.before, fx.after, {
      name: fx.label,
      ...fx.options
    });
    const caseOk = fx.expectPass ? report.pass === true : report.pass === false;
    if (!caseOk) allOk = false;
    results.push({ id: fx.id, label: fx.label, expectPass: fx.expectPass, ok: caseOk, report });
  }

  let liveProbe = null;
  if (args.live) {
    liveProbe = await probeLiveComfy();
  }

  const suite = {
    generatedAt: new Date().toISOString(),
    mode: args.live ? 'offline+live-probe' : 'offline',
    resolution: `${args.size}×${args.size}`,
    viewCount: lockEval.DEFAULT_VIEWS.length,
    allOk,
    liveProbe,
    cases: results
  };

  const md = lockEval.formatMarkdownReport(suite);
  const mdPath = path.join(args.outDir, 'multiview-lock-iou-report.md');
  const jsonPath = path.join(args.outDir, 'multiview-lock-iou-report.json');
  fs.mkdirSync(args.outDir, { recursive: true });
  fs.writeFileSync(mdPath, md, 'utf8');
  fs.writeFileSync(jsonPath, JSON.stringify(suite, null, 2), 'utf8');

  console.log('=== 物映 · 精细微调多视角局部锁定 IoU 自动化评测 ===');
  for (const c of results) {
    const r = c.report;
    const tag = c.ok ? 'PASS' : 'FAIL';
    const note = c.expectPass ? '' : ' [负对照检出]';
    console.log(
      `[${tag}] ${c.label}${note}: minIoU=${r.minLockedIoU.toFixed(4)}, meanIoU=${r.meanLockedIoU.toFixed(4)}, ` +
      `nodeErr=${r.nodeCheck.maxNodeErrorPx}px, align=${(r.orthoCheck.maxDiff * 100).toFixed(2)}%, ` +
      `unlockDelta=${(r.meanUnlockedChangeRatio * 100).toFixed(1)}%` +
      (r.pixelLockCheck ? `, pixelLock=${r.pixelLockCheck.zeroDiffPass ? '0-diff' : 'DRIFT'}` : '')
    );
  }
  if (liveProbe) {
    console.log(`[LIVE] ComfyUI ${liveProbe.endpoint}: ${liveProbe.reachable ? `在线 (${liveProbe.device})` : `未连接 (${liveProbe.error || liveProbe.status})`}`);
  }
  console.log(`报告已生成:\n  - ${mdPath}\n  - ${jsonPath}`);

  process.exitCode = allOk ? 0 : 1;
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
