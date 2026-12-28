'use strict';
// 部件拆分准确性离线量化评测脚本（覆盖 T1~T8 典型场景与匈牙利匹配指标）
// 用法：node tools/eval-part-split.cjs [--json] [--strict] [--scales]
const scalePartFixture = require('./scale-part-fixture.cjs');
const fs = require('node:fs');
const path = require('node:path');
const vectorize = require('../dist/vectorize.js');
const shapeModel = require('../dist/shape-model.js');
const rules = require('../dist/sketch-rules.js');

const ARGS = new Set(process.argv.slice(2));
const STRICT = ARGS.has('--strict');
const JSON_OUT = ARGS.has('--json');

// ── 栅格化与几何评测工具 ──
function rasterizePolygon(pts, w, h) {
  const mask = new Uint8Array(w * h);
  if (!pts || pts.length < 3) return mask;
  let minY = h, maxY = -1;
  for (const p of pts) {
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const y0 = Math.max(0, Math.floor(minY));
  const y1 = Math.min(h - 1, Math.ceil(maxY));
  const n = pts.length;
  for (let y = y0; y <= y1; y++) {
    const sy = y + 0.5;
    const xs = [];
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const a = pts[j], b = pts[i];
      if ((a.y <= sy && b.y > sy) || (b.y <= sy && a.y > sy)) {
        xs.push(a.x + ((sy - a.y) / (b.y - a.y)) * (b.x - a.x));
      }
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const x0 = Math.max(0, Math.ceil(xs[k] - 0.5));
      const x1 = Math.min(w - 1, Math.floor(xs[k + 1] - 0.5));
      const row = y * w;
      for (let x = x0; x <= x1; x++) mask[row + x] = 1;
    }
  }
  return mask;
}

function maskIou(a, b) {
  let inter = 0, union = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i], vb = b[i];
    if (va && vb) inter++;
    if (va || vb) union++;
  }
  return union ? inter / union : 0;
}

function boundaryPoints(mask, w, h) {
  const pts = [];
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (!mask[i]) continue;
      if (x === 0 || x === w - 1 || y === 0 || y === h - 1 ||
        !mask[i - 1] || !mask[i + 1] || !mask[i - w] || !mask[i + w]) {
        pts.push([x, y]);
      }
    }
  }
  return pts;
}

function boundaryMetrics(maskPred, maskGt, w, h, tolPx) {
  const bp = boundaryPoints(maskPred, w, h);
  const bg = boundaryPoints(maskGt, w, h);
  if (!bp.length || !bg.length) return { bf1: 0, hd95: Math.max(w, h) };
  // 抽样最多 320 个边界点保持快速确定性
  const sample = (arr, cap = 320) => {
    if (arr.length <= cap) return arr;
    const step = arr.length / cap;
    const out = [];
    for (let i = 0; i < cap; i++) out.push(arr[Math.floor(i * step)]);
    return out;
  };
  const sp = sample(bp), sg = sample(bg);
  const minDists = (src, dst) => src.map(([x, y]) => {
    let best = Infinity;
    for (let i = 0; i < dst.length; i++) {
      const dx = x - dst[i][0], dy = y - dst[i][1];
      const d2 = dx * dx + dy * dy;
      if (d2 < best) best = d2;
    }
    return Math.sqrt(best);
  });
  const dPG = minDists(sp, sg);
  const dGP = minDists(sg, sp);
  const prec = dPG.filter(d => d <= tolPx).length / dPG.length;
  const rec = dGP.filter(d => d <= tolPx).length / dGP.length;
  const bf1 = (prec + rec) > 0 ? (2 * prec * rec) / (prec + rec) : 0;
  const all = dPG.concat(dGP).sort((a, b) => a - b);
  const hd95 = all[Math.min(all.length - 1, Math.floor(all.length * 0.95))];
  return { bf1, hd95 };
}

// 精确匈牙利算法（最大化收益矩阵，用于 GT ↔ Pred 一对一匹配）
function hungarianMax(scores) {
  const nRows = scores.length;
  const nCols = nRows ? scores[0].length : 0;
  const n = Math.max(nRows, nCols);
  if (!n) return [];
  const cost = Array.from({ length: n + 1 }, () => new Float64Array(n + 1));
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= n; j++) {
      const s = (i <= nRows && j <= nCols) ? scores[i - 1][j - 1] : 0;
      cost[i][j] = 1 - s;
    }
  }
  const u = new Float64Array(n + 1), v = new Float64Array(n + 1);
  const p = new Int32Array(n + 1), way = new Int32Array(n + 1);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(n + 1).fill(Infinity);
    const used = new Uint8Array(n + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = Infinity, j1 = 0;
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const cur = cost[i0][j] - u[i0] - v[j];
        if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) { u[p[j]] += delta; v[j] -= delta; }
        else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0);
  }
  const pairs = [];
  for (let j = 1; j <= nCols; j++) {
    if (p[j] >= 1 && p[j] <= nRows) {
      pairs.push({ gt: p[j] - 1, pred: j - 1, iou: scores[p[j] - 1][j - 1] });
    }
  }
  return pairs;
}

function polyPerimeter(pts) {
  let perim = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    perim += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return perim;
}

// ── 合成评测场景构造器（T1~T8） ──
function makeStudioBg(w, h, topLeft, botRight, vignette = 0) {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const t = (x / w) * 0.55 + (y / h) * 0.45;
      const dx = (x - w * 0.52) / (w * 0.55), dy = (y - h * 0.45) / (h * 0.55);
      const vig = vignette * Math.min(1, dx * dx + dy * dy);
      const p = (y * w + x) * 4;
      rgba[p] = Math.max(0, Math.min(255, Math.round(topLeft[0] + (botRight[0] - topLeft[0]) * t - vig)));
      rgba[p + 1] = Math.max(0, Math.min(255, Math.round(topLeft[1] + (botRight[1] - topLeft[1]) * t - vig)));
      rgba[p + 2] = Math.max(0, Math.min(255, Math.round(topLeft[2] + (botRight[2] - topLeft[2]) * t - vig)));
      rgba[p + 3] = 255;
    }
  }
  return rgba;
}

function setPx(rgba, w, h, x, y, r, g, b) {
  if (x < 0 || y < 0 || x >= w || y >= h) return;
  const p = (y * w + x) * 4;
  rgba[p] = Math.max(0, Math.min(255, Math.round(r)));
  rgba[p + 1] = Math.max(0, Math.min(255, Math.round(g)));
  rgba[p + 2] = Math.max(0, Math.min(255, Math.round(b)));
  rgba[p + 3] = 255;
}

function sdRoundBox(px, py, cx, cy, hx, hy, rad) {
  const qx = Math.abs(px - cx) - (hx - rad);
  const qy = Math.abs(py - cy) - (hy - rad);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rad;
}

// T1：单色哑光米白 3D 渲染产品（还原用户截图：长条头+顶部/底部倒角+左侧暗凹槽与亮白圆镜头+大圆角颈+圆盘底座+侧底柔和影）
function buildT1() {
  const w = 512, h = 384;
  const rgba = makeStudioBg(w, h, [228, 226, 222], [238, 236, 230], 14);
  const gtHead = new Uint8Array(w * h);
  const gtRecess = new Uint8Array(w * h);
  const gtLens = new Uint8Array(w * h);
  const gtNeck = new Uint8Array(w * h);
  const gtBase = new Uint8Array(w * h);

  // 柔和地面投影（左侧延展）
  for (let y = 260; y <= 345; y++) {
    for (let x = 70; x <= 340; x++) {
      const d = ((x - 185) / 108) ** 2 + ((y - 306) / 34) ** 2;
      if (d <= 1) {
        const drop = (1 - d) * 32;
        const p = (y * w + x) * 4;
        rgba[p] = Math.max(0, Math.round(rgba[p] - drop));
        rgba[p + 1] = Math.max(0, Math.round(rgba[p + 1] - drop));
        rgba[p + 2] = Math.max(0, Math.round(rgba[p + 2] - drop));
      }
    }
  }

  // 1) 圆盘底座（包含左侧曲面阴影、底部接地倒角暗边、右侧与背景接近的浅白顶面）
  for (let y = 228; y <= 332; y++) {
    for (let x = 116; x <= 376; x++) {
      const nx = (x - 246) / 124;
      const ny = (y - 282) / 48;
      const ell = nx * nx + ny * ny;
      if (ell > 1) continue;
      gtBase[y * w + x] = 1;
      // 模拟哑光米白 3D 受光：右上接近背景 [242,238,230]，左下暗弧面 [176,172,166]，最底沿 3px 倒角暗边
      const topSide = ny < 0.25 ? 1 : 0;
      let v = topSide
        ? 236 + nx * 10 - ny * 12 - Math.max(0, -nx) * 26
        : 205 - (ny - 0.25) * 48 + nx * 16;
      // 模拟圆盘外缘 3px 倒角暗棱线
      if (ell > 0.84 && ell <= 0.94 && ny > -0.1) v -= 24;
      if (ell > 0.94) v = Math.min(v, 146);
      setPx(rgba, w, h, x, y, v, v - 2, v - 6);
    }
  }

  // 2) 竖直平滑过渡颈部（带右侧亮面 + 左侧圆弧阴暗面倒角 + 底部大圆角融合入底座）
  for (let y = 148; y <= 278; y++) {
    const t = (y - 148) / 130;
    const flare = t > 0.65 ? ((t - 0.65) / 0.35) ** 2 * 36 : 0;
    const xL = Math.round(156 - flare);
    const xR = Math.round(218 + flare * 0.45);
    for (let x = xL; x <= xR; x++) {
      const u = (x - xL) / Math.max(1, xR - xL);
      gtNeck[y * w + x] = 1;
      gtBase[y * w + x] = 0; // 颈部遮挡后方底座
      // 左侧阴暗过渡面 + 中右受光米白
      let v = u < 0.28 ? 166 + u * 110 : 226 - (u - 0.28) * 14 - t * 10;
      if (x === xL || x === xL + 1) v -= 24;
      if (y > 268 && x > xL + 8 && x < xR - 8) v -= 18; // 底座接缝微弱阴影
      setPx(rgba, w, h, x, y, v, v - 2, v - 6);
    }
  }

  // 3) 顶部横向圆角长方体灯头（含顶边 4px 高光倒角带 + 底边 4px 阴影倒角带）
  for (let y = 44; y <= 156; y++) {
    for (let x = 138; x <= 378; x++) {
      const d = sdRoundBox(x, y, 258, 100, 118, 52, 14);
      if (d > 0) continue;
      gtHead[y * w + x] = 1;
      gtNeck[y * w + x] = 0;
      const nx = (x - 258) / 118;
      const ny = (y - 100) / 52;
      let v = 224 + nx * 10 - ny * 16;
      // 顶部 4px 高光倒角棱（经典 3D 倒角暗谷+高光边，旧版算法必误拆为部件 02/03）
      if (d > -5 && ny < -0.5) v = d > -2.5 ? 246 : 196;
      // 底部 4px 阴影倒角带（旧版算法必误拆为部件 04）
      if (d > -5.5 && ny > 0.55) v = d > -2.5 ? 168 : 188;
      // 外轮廓抗锯齿暗边
      if (d > -1.3) v = Math.min(v, 142);
      setPx(rgba, w, h, x, y, v, v - 2, v - 5);
    }
  }

  // 4) 左侧内嵌镜头暗凹槽 + 5) 中央高亮白色圆形镜头（接近背景色，旧版 isShadowOrBgPocket 会误删！）
  for (let y = 62; y <= 138; y++) {
    for (let x = 156; x <= 224; x++) {
      const d = sdRoundBox(x, y, 190, 100, 32, 34, 10);
      if (d > 0) continue;
      gtRecess[y * w + x] = 1;
      const rLens = Math.hypot(x - 190, y - 100);
      if (rLens <= 15.5) {
        gtLens[y * w + x] = 1;
        // 亮白色发光圆镜头（与浅米白背景极接近）
        const v = rLens > 13.5 ? 172 : 244 - (rLens / 15.5) * 8;
        setPx(rgba, w, h, x, y, v, v - 1, v - 2);
      } else {
        // 凹槽内部柔和灰影 + 外沿深色斜框
        let v = d > -3.5 ? 118 : 178 + ((x - 190) / 32) * 16 - ((y - 100) / 34) * 14;
        setPx(rgba, w, h, x, y, v, v - 2, v - 4);
      }
    }
  }

  return {
    id: 'T1_matte_white_lamp',
    name: 'T1 单色哑光米白 3D 产品（截图同款）',
    w, h, rgba,
    gt: [
      { name: 'head', mask: gtHead, inset: false },
      { name: 'base', mask: gtBase, inset: false },
      { name: 'neck', mask: gtNeck, inset: false },
      { name: 'lens_recess', mask: gtRecess, inset: true },
      { name: 'lens_circle', mask: gtLens, inset: true }
    ]
  };
}

// T2：高反光亮银金属 3D 台灯（含高光带、地平线暗带、暖白透镜、深色镜头、侧倒角立柱、多折面底座 + 游离细线）
function buildT2() {
  const w = 420, h = 320;
  const rgba = makeStudioBg(w, h, [224, 223, 219], [242, 242, 240], 0);
  const gtHead = new Uint8Array(w * h);
  const gtLens = new Uint8Array(w * h);
  const gtBarrel = new Uint8Array(w * h);
  const gtStem = new Uint8Array(w * h);
  const gtBase = new Uint8Array(w * h);

  const hcx = 190, hcy = 86, hrx = 96, hry = 44;
  for (let y = Math.floor(hcy - hry); y <= Math.ceil(hcy + hry); y++) {
    for (let x = Math.floor(hcx - hrx); x <= Math.ceil(hcx + hrx); x++) {
      const d = ((x - hcx) / hrx) ** 2 + ((y - hcy) / hry) ** 2;
      if (d > 1) continue;
      gtHead[y * w + x] = 1;
      const ny = (y - hcy) / hry;
      let v = Math.round(188 - 58 * ny + 56 * Math.exp(-(((ny + 0.55) / 0.38) ** 2)) - 42 * Math.exp(-(((ny - 0.08) / 0.16) ** 2)));
      if (d > 0.90) v = Math.min(v, 150);
      v = Math.max(40, Math.min(248, v));
      setPx(rgba, w, h, x, y, v, v, v + 1);
    }
  }
  for (let y = 58; y <= 114; y++) {
    for (let x = 122; x <= 162; x++) {
      const d = ((x - 142) / 18) ** 2 + ((y - 86) / 25) ** 2;
      if (d <= 1.18 && d > 0.88) { gtLens[y * w + x] = 1; setPx(rgba, w, h, x, y, 88, 89, 92); }
      else if (d <= 0.88) { gtLens[y * w + x] = 1; setPx(rgba, w, h, x, y, 246, 236, 218); }
    }
  }
  for (let y = 64; y <= 108; y++) {
    for (let x = 230; x <= 268; x++) {
      const d = ((x - 249) / 17) ** 2 + ((y - 86) / 20) ** 2;
      if (d <= 1) { gtBarrel[y * w + x] = 1; setPx(rgba, w, h, x, y, 56, 58, 62); }
    }
  }
  for (let y = 130; y <= 252; y++) {
    for (let x = 172; x <= 214; x++) {
      gtStem[y * w + x] = 1;
      const v = x < 182 ? 132 : Math.round(202 - (y - 130) * 0.16 - (x - 182) * 0.4);
      setPx(rgba, w, h, x, y, v, v, v + 1);
    }
  }
  for (let y = 253; y <= 288; y++) {
    const inset = y < 265 ? Math.round((265 - y) * 1.5) : Math.round((y - 276) * 0.8);
    const x0 = 118 + Math.max(0, inset), x1 = 268 - Math.max(0, inset);
    for (let x = x0; x <= x1; x++) {
      gtBase[y * w + x] = 1;
      let v = y < 267 ? (x < 168 ? 196 : x < 220 ? 232 : 216) : (x < 168 ? 152 : x < 220 ? 134 : 198);
      if (y === 253 || y === 288 || x === x0 || x === x1) v = Math.min(v, 148);
      setPx(rgba, w, h, x, y, v, v, v);
    }
  }
  // 游离背景细线
  for (let y = 160; y <= 164; y++) for (let x = 345; x <= 405; x++) setPx(rgba, w, h, x, y, 36, 36, 38);

  return {
    id: 'T2_metallic_lamp',
    name: 'T2 高反光亮银金属 3D 台灯',
    w, h, rgba,
    gt: [
      { name: 'head', mask: gtHead, inset: false },
      { name: 'stem', mask: gtStem, inset: false },
      { name: 'base', mask: gtBase, inset: false },
      { name: 'warm_lens', mask: gtLens, inset: true },
      { name: 'dark_barrel', mask: gtBarrel, inset: true }
    ]
  };
}

// T4：多级双极性内嵌相机（L0 机身+L0 握把+L0 顶取景器+L0 快门 + L1 深镜头筒 + L2 亮白反光镜片）
function buildT4() {
  const w = 400, h = 300;
  const rgba = makeStudioBg(w, h, [242, 243, 246], [246, 247, 249], 0);
  const gtBody = new Uint8Array(w * h);
  const gtGrip = new Uint8Array(w * h);
  const gtFinder = new Uint8Array(w * h);
  const gtShutter = new Uint8Array(w * h);
  const gtBarrel = new Uint8Array(w * h);
  const gtGlass = new Uint8Array(w * h);

  const fillR = (x0, y0, x1, y1, col, gtMask) => {
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      setPx(rgba, w, h, x, y, col[0], col[1], col[2]);
      if (gtMask) gtMask[y * w + x] = 1;
    }
  };
  fillR(70, 95, 330, 240, [168, 172, 178], gtBody);
  fillR(70, 95, 130, 240, [68, 72, 78], gtGrip);
  for (let i = 0; i < w * h; i++) if (gtGrip[i]) gtBody[i] = 0;
  fillR(150, 62, 245, 95, [152, 156, 162], gtFinder);
  fillR(150, 94, 245, 96, [75, 78, 82], null);
  fillR(270, 74, 310, 95, [118, 122, 128], gtShutter);
  for (let y = 114; y <= 222; y++) for (let x = 171; x <= 279; x++) {
    const d = Math.hypot(x - 225, y - 168);
    if (d <= 52) {
      gtBarrel[y * w + x] = 1;
      setPx(rgba, w, h, x, y, 52, 56, 62);
    }
    if (d <= 24) {
      gtGlass[y * w + x] = 1;
      // 亮白反光玻璃镜片（接近浅灰背景色）
      setPx(rgba, w, h, x, y, 236, 239, 242);
    }
  }
  return {
    id: 'T4_bipolar_camera',
    name: 'T4 双极性多级内嵌相机（含暗筒亮镜片）',
    w, h, rgba,
    gt: [
      { name: 'body', mask: gtBody, inset: false },
      { name: 'grip', mask: gtGrip, inset: false },
      { name: 'finder', mask: gtFinder, inset: false },
      { name: 'shutter', mask: gtShutter, inset: false },
      { name: 'barrel', mask: gtBarrel, inset: true },
      { name: 'bright_glass', mask: gtGlass, inset: true }
    ]
  };
}

// T8：负对照（单一带倒角受光白盒 + 单一平滑受光球体，必须严格为 1 件）
function buildT8Box() {
  const w = 360, h = 280;
  const rgba = makeStudioBg(w, h, [236, 236, 238], [244, 244, 246], 6);
  const gtBox = new Uint8Array(w * h);
  for (let y = 60; y <= 220; y++) {
    for (let x = 70; x <= 290; x++) {
      const d = sdRoundBox(x, y, 180, 140, 105, 75, 16);
      if (d > 0) continue;
      gtBox[y * w + x] = 1;
      const ny = (y - 140) / 75, nx = (x - 180) / 105;
      let v = 212 + nx * 12 - ny * 22;
      if (d > -5 && ny < -0.5) v = d > -2.5 ? 242 : 186;
      if (d > -5 && ny > 0.5) v = d > -2.5 ? 160 : 182;
      if (d > -1.2) v = Math.min(v, 140);
      setPx(rgba, w, h, x, y, v, v, v - 2);
    }
  }
  return {
    id: 'T8_single_bevel_box',
    name: 'T8 负对照·单一圆角倒角哑光白盒',
    w, h, rgba,
    gt: [{ name: 'box', mask: gtBox, inset: false }]
  };
}

function buildT8Sphere() {
  const w = 240, h = 240;
  const rgba = makeStudioBg(w, h, [244, 244, 246], [244, 244, 246], 0);
  const gtSphere = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const dx = (x - 120) / 75, dy = (y - 120) / 75, r2 = dx * dx + dy * dy;
    if (r2 <= 1) {
      gtSphere[y * w + x] = 1;
      const lit = Math.max(0, -0.45 * dx - 0.55 * dy + 0.70 * Math.sqrt(1 - r2));
      const val = Math.round(95 + lit * 135);
      setPx(rgba, w, h, x, y, val, val * 0.92, val * 0.86);
    }
  }
  return {
    id: 'T8_single_sphere',
    name: 'T8 负对照·单一受光球体',
    w, h, rgba,
    gt: [{ name: 'sphere', mask: gtSphere, inset: false }]
  };
}

// ── 执行单个场景评测 ──
function evaluateScenario(sc, granularity) {
  const maxParts = granularity === 'coarse' ? 8 : granularity === 'fine' ? 22 : 16;
  const minAreaFactor = granularity === 'coarse' ? 0.0018 : granularity === 'fine' ? 0.00055 : 0.00065;
  const opts = {
    minPixels: Math.round((sc.w * sc.h) / 9000),
    minArea: sc.w * sc.h * minAreaFactor,
    maxParts,
    granularity
  };
  const t0 = performance.now();
  const det = vectorize.detectFromImage(sc.rgba, sc.w, sc.h, opts);
  const elapsedMs = performance.now() - t0;

  const predMasks = det.parts.map(p => rasterizePolygon(p.points, sc.w, sc.h));
  const scores = sc.gt.map(g => predMasks.map(pm => maskIou(g.mask, pm)));
  const matches = hungarianMax(scores);

  const matchedPred = new Set();
  const gtIous = new Float64Array(sc.gt.length);
  const scaleTo1024 = 1024 / Math.max(sc.w, sc.h);
  const tolPx = 4 / scaleTo1024;
  let bf1Sum = 0, hd95Sum = 0, matchedGtCnt = 0;

  for (const m of matches) {
    gtIous[m.gt] = m.iou;
    if (m.iou >= 0.45) {
      matchedPred.add(m.pred);
      const bm = boundaryMetrics(predMasks[m.pred], sc.gt[m.gt].mask, sc.w, sc.h, tolPx);
      bf1Sum += bm.bf1;
      hd95Sum += bm.hd95 * scaleTo1024;
      matchedGtCnt++;
    }
  }

  let validCount = 0;
  let sliverCount = 0;
  const sliverLimitPx = 8 / scaleTo1024;
  for (let i = 0; i < det.parts.length; i++) {
    const p = det.parts[i];
    try {
      const traced = shapeModel.tracePart('p' + i, 'part', p.points, { width: sc.w, height: sc.h });
      const check = rules.inspect({ closed: true, nodes: shapeModel.polygon(traced).map(pt => ({ point: pt, in: pt, out: pt })) });
      if (check.ok) validCount++;
    } catch {}
    if (!matchedPred.has(i)) {
      const perim = Math.max(1, polyPerimeter(p.points));
      const tEff = (2 * p.area) / perim;
      if (tEff <= sliverLimitPx) sliverCount++;
    }
  }

  const mIoU = gtIous.reduce((s, v) => s + v, 0) / Math.max(1, sc.gt.length);
  const overSplitRate = det.parts.length ? (det.parts.length - matchedPred.size) / det.parts.length : 0;
  const missCount = [...gtIous].filter(v => v < 0.5).length;
  const missRate = missCount / Math.max(1, sc.gt.length);
  const insetGts = sc.gt.map((g, idx) => ({ g, idx })).filter(x => x.g.inset);
  const insetRec = insetGts.length
    ? insetGts.filter(x => gtIous[x.idx] >= 0.55).length / insetGts.length
    : 1;
  const sliverRate = det.parts.length ? sliverCount / det.parts.length : 0;

  return {
    id: sc.id,
    name: sc.name,
    granularity,
    mode: det.mode,
    gtCount: sc.gt.length,
    predCount: det.parts.length,
    countErr: Math.abs(det.parts.length - sc.gt.length),
    mIoU: Number(mIoU.toFixed(4)),
    bf1: Number((matchedGtCnt ? bf1Sum / matchedGtCnt : 0).toFixed(4)),
    hd95: Number((matchedGtCnt ? hd95Sum / matchedGtCnt : 999).toFixed(1)),
    overSplitRate: Number(overSplitRate.toFixed(4)),
    missRate: Number(missRate.toFixed(4)),
    insetRecall: Number(insetRec.toFixed(4)),
    sliverRate: Number(sliverRate.toFixed(4)),
    validRate: Number((det.parts.length ? validCount / det.parts.length : 1).toFixed(4)),
    elapsedMs: Number(elapsedMs.toFixed(1)),
    gtDetail: sc.gt.map((g, idx) => ({ name: g.name, iou: Number(gtIous[idx].toFixed(3)) }))
  };
}

const scenarios = [buildT1(), buildT2(), buildT4(), buildT8Box(), buildT8Sphere()];
const results = [];
const scales = ARGS.has('--scales') ? [.35, .5, .75, 1, 1.5, 2, 3] : [1];
for (const sc of scenarios) {
  for (const scale of scales) {
    const input = scale === 1 ? sc : scalePartFixture(sc, scale);
    for (const gran of ['standard', 'fine']) {
      const result = evaluateScenario(input, gran);
      if (ARGS.has('--scales')) result.scale = scale;
      results.push(result);
    }
  }
}

const avg = key => Number((results.reduce((s, r) => s + r[key], 0) / results.length).toFixed(4));
const summary = {
  countMAE: avg('countErr'),
  mIoU: avg('mIoU'),
  bf1: avg('bf1'),
  hd95: Number((results.reduce((s, r) => s + r.hd95, 0) / results.length).toFixed(1)),
  overSplitRate: avg('overSplitRate'),
  missRate: avg('missRate'),
  insetRecall: avg('insetRecall'),
  sliverRate: avg('sliverRate'),
  validRate: avg('validRate'),
  avgMs: Number((results.reduce((s, r) => s + r.elapsedMs, 0) / results.length).toFixed(1))
};

if (ARGS.has('--scales')) {
  summary.exactCount = results.filter(r => r.countErr === 0).length;
  summary.total = results.length;
}
if (JSON_OUT) {
  console.log(JSON.stringify({ summary, results }, null, 2));
} else {
  console.log('\n=== 部件拆分准确性量化评测 ===');
  console.log('场景 | 粒度 | GT/Pred | mIoU | BF1@4 | HD95 | OverSplit | Miss | InsetRec | Sliver | ms');
  console.log('---|---|---|---|---|---|---|---|---|---|---');
  for (const r of results) {
    if (r.scale) process.stdout.write(r.scale + '× ');
    console.log(
      `${r.id} | ${r.granularity} | ${r.gtCount}/${r.predCount} | ${r.mIoU.toFixed(3)} | ${r.bf1.toFixed(3)} | ${r.hd95}px | ${(r.overSplitRate * 100).toFixed(1)}% | ${(r.missRate * 100).toFixed(1)}% | ${(r.insetRecall * 100).toFixed(0)}% | ${(r.sliverRate * 100).toFixed(1)}% | ${r.elapsedMs}`
    );
  }
  console.log('\n汇总：', JSON.stringify(summary));
}

if (STRICT) {
  const failures = [];
  if (summary.mIoU < 0.80) failures.push(`mIoU ${summary.mIoU} < 0.80`);
  if (summary.overSplitRate > 0.12) failures.push(`overSplitRate ${summary.overSplitRate} > 0.12`);
  if (summary.sliverRate > 0.05) failures.push(`sliverRate ${summary.sliverRate} > 0.05`);
  if (summary.validRate < 1) failures.push(`validRate ${summary.validRate} < 1.0`);
  if (failures.length) {
    console.error('STRICT CHECK FAILED:', failures.join('; '));
    process.exit(1);
  }
}
