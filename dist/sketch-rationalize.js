// 基于产品方向的草图结构规范化引擎（纯几何 + 语义先验，UMD：浏览器与 Node 单测共用）
// 目的：在把用户粗略手绘送入 Qwen / SD 渲染之前，结合产品方向（出行/车、灯具、钟表/相机/音箱、器皿/家电等）
// 自动滤除孤立杂点、将不够圆的轮子/表盘/镜头修正为标准正圆、对齐车轮水平接地线、规范矩形/圆角框与横平竖直轮廓，
// 并输出结构化语义描述注入提示词，从「输入参考图 + 提示词」双端彻底消除歪斜描线感。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WuyingSketchRationalize = factory();
})(globalThis, function () {
  'use strict';

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

  // 1. 产品方向语义先验：识别产品品类与应强化的几何规律
  const PROFILES = [
    {
      id: 'vehicle',
      label: '交通出行/车辆',
      pattern: /出行|拖拉机|汽车|卡车|工程车|挖掘机|推土机|货车|巴士|公交|越野|跑车|摩托|电动|单车|自行车|滑板车|推车|行李箱|拉杆箱|车|vehicle|car|truck|tractor|bike|bicycle|scooter|mobility|stroller|luggage/i,
      circleBias: 1.28,
      groundAlign: true,
      hasWheels: true,
      axisSnapDeg: 11,
      rectBias: 1.15
    },
    {
      id: 'circular_device',
      label: '圆形核心器物',
      pattern: /手表|腕表|闹钟|时钟|钟表|相机|镜头|音箱|音响|喇叭|耳机|风扇|吹风机|扫地机|表盘|watch|clock|camera|lens|speaker|headphone|fan|dryer/i,
      circleBias: 1.32,
      groundAlign: false,
      hasWheels: false,
      axisSnapDeg: 10,
      rectBias: 1.05
    },
    {
      id: 'lighting',
      label: '灯具',
      pattern: /台灯|落地灯|吊灯|壁灯|夜灯|灯具|灯|lamp|light|lantern/i,
      circleBias: 1.15,
      groundAlign: true,
      hasWheels: false,
      axisSnapDeg: 11,
      rectBias: 1.12
    },
    {
      id: 'vessel',
      label: '器皿/家电/家具',
      pattern: /杯|壶|瓶|花瓶|碗|咖啡机|家电|厨具|家具|椅|桌|柜|沙发|文具|笔筒|电脑|显示|屏幕|mug|cup|bottle|vase|kettle|coffee|appliance|furniture|chair|desk|stationery/i,
      circleBias: 1.1,
      groundAlign: true,
      hasWheels: false,
      axisSnapDeg: 11,
      rectBias: 1.18
    }
  ];

  function inferProductProfile(brief = '', theme = '') {
    const combined = String(brief || '') + ' ' + String(theme || '');
    for (const profile of PROFILES) {
      if (profile.pattern.test(combined)) return { ...profile };
    }
    return {
      id: 'general',
      label: '工业产品',
      circleBias: 1.05,
      groundAlign: false,
      hasWheels: false,
      axisSnapDeg: 9,
      rectBias: 1.05
    };
  }

  // 2. 基础几何辅助（所有计算均在像素坐标系中进行，避免宽高比拉伸导致圆误判为椭圆）
  function strokeLength(pts) {
    let total = 0;
    for (let i = 1; i < pts.length; i++) total += dist(pts[i - 1], pts[i]);
    return total;
  }

  function boundsOf(pts) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of pts) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
  }

  function polygonArea(pts) {
    let sum = 0;
    const n = pts.length;
    for (let i = 0; i < n; i++) {
      const a = pts[i], b = pts[(i + 1) % n];
      sum += a.x * b.y - b.x * a.y;
    }
    return Math.abs(sum) / 2;
  }

  // 沿弧长均匀重采样，消除手绘停顿点聚集造成的重心偏移
  function resample(pts, count = 48) {
    if (pts.length <= 2) return pts.slice();
    const total = strokeLength(pts);
    if (total < 1e-4) return [pts[0]];
    const step = total / (count - 1);
    const out = [{ x: pts[0].x, y: pts[0].y }];
    let acc = 0, prev = pts[0];
    for (let i = 1; i < pts.length; i++) {
      let cur = pts[i];
      let d = dist(prev, cur);
      while (acc + d >= step && out.length < count) {
        const t = (step - acc) / Math.max(d, 1e-6);
        const nx = prev.x + (cur.x - prev.x) * t;
        const ny = prev.y + (cur.y - prev.y) * t;
        const np = { x: nx, y: ny };
        out.push(np);
        prev = np;
        d = dist(prev, cur);
        acc = 0;
      }
      acc += d;
      prev = cur;
    }
    while (out.length < count) out.push({ x: pts[pts.length - 1].x, y: pts[pts.length - 1].y });
    return out;
  }

  // Ramer-Douglas-Peucker 折线简化（去掉手抖高频毛刺）
  function rdp(pts, epsilon) {
    if (pts.length <= 2) return pts.slice();
    const first = pts[0], last = pts[pts.length - 1];
    const dx = last.x - first.x, dy = last.y - first.y;
    const lenSq = dx * dx + dy * dy;
    let maxD = -1, idx = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const p = pts[i];
      let d;
      if (lenSq < 1e-6) {
        d = dist(p, first);
      } else {
        const t = clamp(((p.x - first.x) * dx + (p.y - first.y) * dy) / lenSq, 0, 1);
        d = Math.hypot(p.x - (first.x + t * dx), p.y - (first.y + t * dy));
      }
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > epsilon) {
      const left = rdp(pts.slice(0, idx + 1), epsilon);
      const right = rdp(pts.slice(idx), epsilon);
      return left.slice(0, -1).concat(right);
    }
    return [first, last];
  }

  // 把两段端点首尾相接的开放笔迹拼接，让分两笔画出的圆/框也能被整体识别
  function stitchStrokes(rawStrokes, threshold) {
    const items = rawStrokes.map(s => ({ ...s, pts: s.pts.slice() }));
    let merged = true;
    while (merged) {
      merged = false;
      for (let i = 0; i < items.length; i++) {
        const a = items[i];
        if (isClosedLoop(a.pts)) continue;
        for (let j = i + 1; j < items.length; j++) {
          const b = items[j];
          if (isClosedLoop(b.pts)) continue;
          const aStart = a.pts[0], aEnd = a.pts[a.pts.length - 1];
          const bStart = b.pts[0], bEnd = b.pts[b.pts.length - 1];
          const pairs = [
            { d: dist(aEnd, bStart), combine: () => a.pts.concat(b.pts.slice(1)) },
            { d: dist(aEnd, bEnd), combine: () => a.pts.concat(b.pts.slice(0, -1).reverse()) },
            { d: dist(aStart, bEnd), combine: () => b.pts.concat(a.pts.slice(1)) },
            { d: dist(aStart, bStart), combine: () => b.pts.slice().reverse().concat(a.pts.slice(1)) }
          ];
          pairs.sort((p, q) => p.d - q.d);
          if (pairs[0].d <= threshold) {
            a.pts = pairs[0].combine();
            a.size = Math.max(a.size, b.size);
            items.splice(j, 1);
            merged = true;
            break;
          }
        }
        if (merged) break;
      }
    }
    return items;
  }

  function isClosedLoop(pts) {
    if (pts.length < 6) return false;
    const b = boundsOf(pts);
    const diag = Math.hypot(b.w, b.h);
    if (diag < 10) return false;
    const gap = dist(pts[0], pts[pts.length - 1]);
    const len = strokeLength(pts);
    // 手画圆/框经常收口不严或轻微过冲：只要起终点距离不超过对角线的 38% 且周长足够围绕包围盒即可判闭环
    return gap <= diag * .38 && len >= (b.w + b.h) * 1.45;
  }

  // 3. 闭环几何识别：正圆 / 椭圆 / 圆角矩形
  function classifyClosedLoop(pts, profile) {
    const b = boundsOf(pts);
    if (b.w < 10 || b.h < 10) return null;
    const closedPts = dist(pts[0], pts[pts.length - 1]) > 1 ? pts.concat([pts[0]]) : pts;
    const uniform = resample(closedPts, 64);
    const area = polygonArea(uniform);
    const boxArea = Math.max(1, b.w * b.h);
    const rectFill = area / boxArea;
    const aspect = b.w / b.h;

    // 3a. 质心 + 均方根半径误差检测（手绘歪圆检测）
    let cx = 0, cy = 0;
    for (const p of uniform) { cx += p.x; cy += p.y; }
    cx /= uniform.length;
    cy /= uniform.length;
    const radii = uniform.map(p => Math.hypot(p.x - cx, p.y - cy));
    const meanR = radii.reduce((s, r) => s + r, 0) / radii.length;
    const rmsR = Math.sqrt(radii.reduce((s, r) => s + (r - meanR) ** 2, 0) / radii.length);
    const circleErr = meanR > 1 ? rmsR / meanR : 1;

    // 3b. 轴对齐椭圆拟合误差检测
    const rx = b.w / 2, ry = b.h / 2;
    let ellErrSum = 0;
    for (const p of uniform) {
      const nx = (p.x - b.cx) / Math.max(rx, 1);
      const ny = (p.y - b.cy) / Math.max(ry, 1);
      const d = Math.hypot(nx, ny) - 1;
      ellErrSum += d * d;
    }
    const ellipseErr = Math.sqrt(ellErrSum / uniform.length);

    // 3c. 矩形边贴合检测（统计点距离四条包围盒边的归一化距离）
    let rectEdgeErrSum = 0;
    const minSide = Math.min(b.w, b.h);
    let cornerOccupancy = 0;
    const cornerMargin = minSide * .22;
    for (const p of uniform) {
      const dEdge = Math.min(p.x - b.x, (b.x + b.w) - p.x, p.y - b.y, (b.y + b.h) - p.y);
      rectEdgeErrSum += (dEdge / Math.max(minSide, 1)) ** 2;
      const nearX = (p.x - b.x < cornerMargin) || ((b.x + b.w) - p.x < cornerMargin);
      const nearY = (p.y - b.y < cornerMargin) || ((b.y + b.h) - p.y < cornerMargin);
      if (nearX && nearY) cornerOccupancy++;
    }
    const rectEdgeErr = Math.sqrt(rectEdgeErrSum / uniform.length);
    const cornerFrac = cornerOccupancy / uniform.length;

    // 矩形优先判据：面积占比高且贴边紧、四角明显有像素（避免把方框误判为圆）
    const isRectLike = rectFill >= .78 && rectEdgeErr <= .095 * profile.rectBias && cornerFrac >= .16;

    // 正圆判据：手绘车轮/表盘经常画成歪椭圆或鸡蛋形，结合 profile.circleBias 适度放宽
    const maxAspectForCircle = 1 + .45 * profile.circleBias; // general ~1.47, vehicle ~1.58
    const minAspectForCircle = 1 / maxAspectForCircle;
    const maxCircleErr = .20 * profile.circleBias; // general ~0.21, vehicle ~0.256
    if (!isRectLike && aspect >= minAspectForCircle && aspect <= maxAspectForCircle && circleErr <= maxCircleErr && rectFill >= .58) {
      // 圆心取质心与包围盒中心加权平均，半径取等面积等效半径与均半径均值，比例最自然
      const rArea = Math.sqrt(area / Math.PI);
      const radius = (meanR * .65 + rArea * .35);
      return {
        kind: 'circle',
        cx: cx * .6 + b.cx * .4,
        cy: cy * .6 + b.cy * .4,
        r: Math.max(6, radius),
        bounds: b,
        error: circleErr
      };
    }

    // 椭圆判据（例如透视杯口、底座椭圆）
    if (!isRectLike && aspect >= .36 && aspect <= 2.75 && ellipseErr <= .19 * profile.circleBias && rectFill >= .58) {
      return {
        kind: 'ellipse',
        cx: b.cx,
        cy: b.cy,
        rx: Math.max(5, rx),
        ry: Math.max(5, ry),
        bounds: b,
        error: ellipseErr
      };
    }

    // 圆角矩形判据（车窗、屏幕、按键、箱体外壳、灯座）
    if (rectFill >= .72 && rectEdgeErr <= .11 * profile.rectBias) {
      const roundness = clamp((.95 - rectFill) * 1.4, .06, .32);
      return {
        kind: 'rect',
        x: b.x,
        y: b.y,
        w: b.w,
        h: b.h,
        radius: Math.round(minSide * roundness),
        bounds: b,
        error: rectEdgeErr
      };
    }

    return null;
  }

  // 4. 自由轮廓规整：RDP 去抖 + 近水平/近竖直线段拉直 + Chaikin 平滑倒角
  function fairContour(pts, closed, axisSnapDeg, diag) {
    const eps = Math.max(2.2, diag * .011);
    let simple = rdp(pts, eps);
    if (simple.length < 2) return pts.slice();

    // 逐段吸附接近水平/竖直的边（保留折角连贯）
    const radLimit = (axisSnapDeg * Math.PI) / 180;
    const work = simple.map(p => ({ x: p.x, y: p.y }));
    for (let i = 1; i < work.length; i++) {
      const a = work[i - 1], b = work[i];
      const dx = b.x - a.x, dy = b.y - a.y;
      const segLen = Math.hypot(dx, dy);
      if (segLen < diag * .04) continue;
      const angle = Math.atan2(Math.abs(dy), Math.abs(dx));
      if (angle <= radLimit) {
        const midY = (a.y + b.y) / 2;
        a.y = b.y = midY;
      } else if (Math.abs(Math.PI / 2 - angle) <= radLimit) {
        const midX = (a.x + b.x) / 2;
        a.x = b.x = midX;
      }
    }
    if (closed && work.length >= 3) {
      work[work.length - 1] = { x: work[0].x, y: work[0].y };
    }

    // 轻度 Chaikin 顺滑（只做 1 轮，既去掉生硬折点，又保留工业设计的利落拐角）
    if (work.length <= 2) return work;
    const out = [];
    if (!closed) out.push(work[0]);
    const end = closed ? work.length - 1 : work.length - 1;
    for (let i = 0; i < end; i++) {
      const a = work[i], b = work[(i + 1) % work.length];
      out.push({ x: a.x * .82 + b.x * .18, y: a.y * .82 + b.y * .18 });
      out.push({ x: a.x * .18 + b.x * .82, y: a.y * .18 + b.y * .82 });
    }
    if (!closed) out.push(work[work.length - 1]);
    else if (out.length) out.push({ x: out[0].x, y: out[0].y });
    return out;
  }

  // 5. 主入口：分析可见手绘图层 -> 去杂点 -> 几何分类 -> 语义角色分配 -> 部件关系对齐（接地/同心）
  function rationalizeLayers(layers, { width = 1024, height = 768, brief = '', theme = '', tier = 'balanced' } = {}) {
    const profile = inferProductProfile(brief, theme);
    const diag = Math.hypot(width, height);
    const rawStrokes = [];
    let removedNoiseDots = 0;

    for (const layer of layers || []) {
      if (layer.visible === false || (layer.opacity ?? 1) <= 0) continue;
      if (layer.kind && layer.kind !== 'ink') continue;
      for (const stroke of layer.strokes || []) {
        if (stroke.erase || !stroke.points?.length) continue;
        const pts = stroke.points
          .filter(p => Number.isFinite(p?.x) && Number.isFinite(p?.y))
          .map(p => ({ x: p.x * width, y: p.y * height }));
        if (!pts.length) continue;
        const b = boundsOf(pts);
        const span = Math.hypot(b.w, b.h);
        const len = strokeLength(pts);
        // 过滤误触杂点（小黑点 / 极短误碰）
        if (span < diag * .014 && len < diag * .022) {
          removedNoiseDots += 1;
          continue;
        }
        rawStrokes.push({
          pts,
          size: clamp(Number(stroke.size) || 4, 1.5, 40),
          color: stroke.color || '#22242b'
        });
      }
    }

    if (!rawStrokes.length) {
      return {
        hasInk: false,
        profile,
        shapes: [],
        groundY: null,
        stats: { wheels: 0, circles: 0, ellipses: 0, rects: 0, contours: 0, removedNoiseDots },
        summaryZh: '',
        summaryEn: '',
        badge: ''
      };
    }

    // 拼接首尾几乎相接的开放笔迹
    const stitched = stitchStrokes(rawStrokes, Math.max(14, diag * .026));
    const allPts = stitched.flatMap(s => s.pts);
    const subject = boundsOf(allPts);

    // 逐条笔迹进行几何分类
    const shapes = [];
    for (const item of stitched) {
      const closed = isClosedLoop(item.pts);
      let geom = closed ? classifyClosedLoop(item.pts, profile) : null;
      if (!geom) {
        // 如果车辆模式下某条底部封闭/半封闭曲线接近车轮位置且略歪，给第二次宽容正圆判定
        const b = boundsOf(item.pts);
        const nearBottom = (b.y + b.h) >= subject.y + subject.h * .68;
        if (profile.hasWheels && closed && nearBottom) {
          geom = classifyClosedLoop(item.pts, { ...profile, circleBias: profile.circleBias * 1.18 });
        }
      }
      if (geom) {
        shapes.push({ ...geom, role: geom.kind, size: item.size, color: item.color });
      } else {
        const faired = fairContour(item.pts, closed, profile.axisSnapDeg, diag);
        shapes.push({
          kind: 'polyline',
          role: 'contour',
          pts: faired,
          closed,
          bounds: boundsOf(faired),
          size: item.size,
          color: item.color
        });
      }
    }

    // 6. 语义角色标注与跨部件几何对齐
    // 6a. 车辆轮子识别与共线接地
    const wheels = [];
    if (profile.hasWheels) {
      for (const s of shapes) {
        if (s.kind !== 'circle' && s.kind !== 'ellipse') continue;
        const r = s.kind === 'circle' ? s.r : (s.rx + s.ry) / 2;
        const bottom = s.cy + (s.kind === 'circle' ? s.r : s.ry);
        // 位于主体下半部、且不是极小的螺丝孔 -> 车轮
        if (s.cy >= subject.y + subject.h * .44 && bottom >= subject.y + subject.h * .72 && r >= subject.h * .08) {
          // 车轮强制归正为完美正圆
          s.kind = 'circle';
          s.r = r;
          delete s.rx; delete s.ry;
          s.role = 'wheel';
          wheels.push(s);
        }
      }
    }

    // 接地线对齐：多个车轮底边统一落到同一水平地面线，消除高低悬空
    let groundY = null;
    if (wheels.length >= 2) {
      const bottoms = wheels.map(w => w.cy + w.r);
      groundY = Math.max(...bottoms) * .55 + (bottoms.reduce((a, b) => a + b, 0) / bottoms.length) * .45;
      groundY = clamp(groundY, subject.y + subject.h * .5, height - 10);
      for (const w of wheels) {
        w.cy = groundY - w.r;
      }
    } else if (wheels.length === 1) {
      groundY = wheels[0].cy + wheels[0].r;
    }

    // 6b. 车窗 / 镜头 / 表盘 / 底座等语义角色标注
    for (const s of shapes) {
      if (s.role === 'wheel') continue;
      if (profile.hasWheels && s.kind === 'rect') {
        const areaFrac = (s.w * s.h) / Math.max(1, subject.w * subject.h);
        if (s.y <= subject.y + subject.h * .48 && areaFrac < .16) {
          s.role = 'window';
        }
      } else if (profile.id === 'circular_device' && s.kind === 'circle') {
        s.role = 'dial';
      } else if (profile.groundAlign && s.kind === 'rect') {
        const bottom = s.y + s.h;
        if (bottom >= subject.y + subject.h * .84 && s.w >= subject.w * .25) {
          s.role = 'base';
        }
      }
    }

    // 6c. 同心圆吸附（例如表盘外圈与内圈、镜头环、轮毂与轮胎）
    const circles = shapes.filter(s => s.kind === 'circle').sort((a, b) => b.r - a.r);
    for (let i = 0; i < circles.length; i++) {
      for (let j = i + 1; j < circles.length; j++) {
        const outer = circles[i], inner = circles[j];
        const centerDist = Math.hypot(outer.cx - inner.cx, outer.cy - inner.cy);
        if (inner.r < outer.r * .86 && centerDist < outer.r * .22) {
          inner.cx = outer.cx;
          inner.cy = outer.cy;
          inner.concentric = true;
        }
      }
    }

    // 7. 生成统计、中文/英文语义结构说明与界面角标
    const stats = {
      wheels: shapes.filter(s => s.role === 'wheel').length,
      windows: shapes.filter(s => s.role === 'window').length,
      dials: shapes.filter(s => s.role === 'dial').length,
      bases: shapes.filter(s => s.role === 'base').length,
      circles: shapes.filter(s => s.kind === 'circle' && s.role !== 'wheel' && s.role !== 'dial').length,
      ellipses: shapes.filter(s => s.kind === 'ellipse').length,
      rects: shapes.filter(s => s.kind === 'rect' && s.role !== 'window' && s.role !== 'base').length,
      contours: shapes.filter(s => s.kind === 'polyline').length,
      removedNoiseDots
    };

    const partsZh = [], partsEn = [], tags = [];
    if (stats.wheels) {
      const sorted = [...wheels].sort((a, b) => a.cx - b.cx);
      const sizeNote = sorted.length === 2 && Math.abs(sorted[0].r - sorted[1].r) > Math.max(sorted[0].r, sorted[1].r) * .22
        ? (sorted[0].r > sorted[1].r ? '（后轮大、前轮小，底边已对齐同一水平接地线）' : '（前轮大、后轮小，底边已对齐同一水平接地线）')
        : (sorted.length >= 2 ? '（底边已对齐同一水平接地线）' : '');
      partsZh.push(stats.wheels + ' 个标准正圆车轮' + sizeNote + '，请渲染为真实立体的橡胶轮胎与精致金属轮毂');
      partsEn.push(stats.wheels + ' true circular wheels aligned on a flat ground plane with realistic rubber tires and machined rims');
      tags.push(stats.wheels + '车轮');
    }
    if (stats.windows) {
      partsZh.push(stats.windows + ' 处驾驶室车窗，请渲染为清透反光玻璃与规整窗框');
      partsEn.push(stats.windows + ' clean cabin window opening with realistic glass and neat bezel');
      tags.push(stats.windows + '车窗');
    }
    if (stats.dials) {
      partsZh.push(stats.dials + ' 个标准正圆核心功能区（表盘/镜头/出风口），请保持绝对正圆与同心精度');
      partsEn.push(stats.dials + ' precision circular core element (dial/lens/grille) with exact concentric alignment');
      tags.push(stats.dials + '正圆');
    }
    if (stats.bases) {
      partsZh.push(stats.bases + ' 处水平稳固底座');
      partsEn.push(stats.bases + ' level horizontal base');
      tags.push('水平底座');
    }
    if (stats.circles) {
      partsZh.push(stats.circles + ' 个已规整为正圆的圆形结构');
      partsEn.push(stats.circles + ' geometrically true circular structure');
      tags.push(stats.circles + '正圆');
    }
    if (stats.ellipses) {
      partsZh.push(stats.ellipses + ' 处规整椭圆曲面结构');
      partsEn.push(stats.ellipses + ' clean elliptical section');
      tags.push(stats.ellipses + '椭圆');
    }
    if (stats.rects) {
      partsZh.push(stats.rects + ' 处规整圆角矩形体块');
      partsEn.push(stats.rects + ' clean rounded-rectangular housing block');
      tags.push(stats.rects + '矩形');
    }
    if (stats.contours) {
      partsZh.push(stats.contours + ' 条已顺滑拉直的主体结构轮廓');
      partsEn.push('cleanly faired main body contours');
    }

    const summaryZh = partsZh.length
      ? '图1已结合产品方向完成几何合理化校正：包含' + partsZh.join('、') + '。请在此规整结构基础上深入刻画材质、体块倒角与真实工业细节。'
      : '';
    const summaryEn = partsEn.length
      ? 'Rationalized structure guide containing ' + partsEn.join(', ') + '.'
      : '';
    const badge = tags.length
      ? '已规范：' + tags.join(' · ')
      : (removedNoiseDots ? '已清理杂点' : '已顺滑轮廓');

    return {
      hasInk: true,
      profile,
      shapes,
      groundY,
      subject,
      stats,
      summaryZh,
      summaryEn,
      badge,
      tier
    };
  }

  // 8. 把规范化几何绘制为干净的参考引导图（兼容浏览器 Offscreen / HTMLCanvasElement）
  function renderRationalizedCanvas(result, { width = 1024, height = 768, tier = 'balanced', target = 'qwen', createCanvas } = {}) {
    const make = createCanvas || ((w, h) => {
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      return c;
    });
    const base = make(width, height);
    const ctx = base.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const baseLine = Math.max(2.2, Math.min(width, height) / 210);

    // 淡灰接地参考线（有车轮时帮助模型锚定水平地面接触影）
    if (result.groundY && result.stats.wheels >= 2 && target === 'qwen') {
      ctx.save();
      ctx.strokeStyle = '#d4d6dc';
      ctx.lineWidth = Math.max(1.5, baseLine * .5);
      ctx.beginPath();
      ctx.moveTo(Math.max(20, result.subject.x - 40), result.groundY);
      ctx.lineTo(Math.min(width - 20, result.subject.x + result.subject.w + 40), result.groundY);
      ctx.stroke();
      ctx.restore();
    }

    // 先画主体非轮轮廓，再画车轮与窗口，保证前层部件线条干净
    const ordered = [...result.shapes].sort((a, b) => {
      const rank = s => s.role === 'wheel' ? 2 : s.role === 'window' ? 3 : 1;
      return rank(a) - rank(b);
    });

    for (const s of ordered) {
      ctx.strokeStyle = s.color || '#1b1d24';
      ctx.lineWidth = clamp(s.size ? Math.max(baseLine, s.size * .85) : baseLine, 2, 10);

      if (s.kind === 'circle') {
        if (s.role === 'wheel') {
          // 车轮：淡淡的白底遮住被轮胎挡住的车身底线 + 外胎正圆 + 内轮毂同心圆（让模型一眼认出是车轮）
          ctx.save();
          ctx.fillStyle = '#f3f4f6';
          ctx.beginPath();
          ctx.arc(s.cx, s.cy, s.r, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          ctx.lineWidth = Math.max(1.6, ctx.lineWidth * .65);
          ctx.strokeStyle = '#525666';
          ctx.beginPath();
          ctx.arc(s.cx, s.cy, s.r * .56, 0, Math.PI * 2);
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(s.cx, s.cy, s.r * .16, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        } else {
          ctx.beginPath();
          ctx.arc(s.cx, s.cy, s.r, 0, Math.PI * 2);
          ctx.stroke();
        }
      } else if (s.kind === 'ellipse') {
        ctx.beginPath();
        ctx.ellipse(s.cx, s.cy, s.rx, s.ry, 0, 0, Math.PI * 2);
        ctx.stroke();
      } else if (s.kind === 'rect') {
        const r = clamp(s.radius || 0, 0, Math.min(s.w, s.h) / 2);
        ctx.beginPath();
        ctx.moveTo(s.x + r, s.y);
        ctx.lineTo(s.x + s.w - r, s.y);
        ctx.quadraticCurveTo(s.x + s.w, s.y, s.x + s.w, s.y + r);
        ctx.lineTo(s.x + s.w, s.y + s.h - r);
        ctx.quadraticCurveTo(s.x + s.w, s.y + s.h, s.x + s.w - r, s.y + s.h);
        ctx.lineTo(s.x + r, s.y + s.h);
        ctx.quadraticCurveTo(s.x, s.y + s.h, s.x, s.y + s.h - r);
        ctx.lineTo(s.x, s.y + r);
        ctx.quadraticCurveTo(s.x, s.y, s.x + r, s.y);
        ctx.closePath();
        if (s.role === 'window') {
          ctx.save();
          ctx.fillStyle = '#eef1f6';
          ctx.fill();
          ctx.restore();
        }
        ctx.stroke();
      } else if (s.kind === 'polyline' && s.pts?.length >= 2) {
        ctx.beginPath();
        ctx.moveTo(s.pts[0].x, s.pts[0].y);
        for (let i = 1; i < s.pts.length; i++) ctx.lineTo(s.pts[i].x, s.pts[i].y);
        if (s.closed) ctx.closePath();
        ctx.stroke();
      }
    }

    // SD ControlNet 需要高对比度锐利黑线；Qwen 按「贴线/推敲/发散」做适度柔化以平衡忠实度与造型发散自由度
    if (target !== 'qwen') return base;
    const soft = {
      strict: { blur: .2, alpha: .98 },
      tight: { blur: .4, alpha: .94 },
      balanced: { blur: .9, alpha: .85 },
      loose: { blur: 2.2, alpha: .68 }
    }[tier] || { blur: .9, alpha: .85 };
    const out = make(width, height);
    const octx = out.getContext('2d');
    octx.fillStyle = '#fff';
    octx.fillRect(0, 0, width, height);
    if (soft.blur > 0 && 'filter' in octx) octx.filter = 'blur(' + soft.blur + 'px)';
    octx.globalAlpha = soft.alpha;
    octx.drawImage(base, 0, 0);
    octx.filter = 'none';
    octx.globalAlpha = 1;
    return out;
  }

  return {
    inferProductProfile,
    rationalizeLayers,
    renderRationalizedCanvas
  };
});
