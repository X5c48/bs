// 精细微调模块 · P8 Krea 式 50/50 实时交互场景编辑控制器（从 shape-studio.js 拆分）
// 职责：左画布拼贴/手绘/体块灰模同步 + 右实时实景预览 + 底部悬浮命令坞 + 采纳/送入渲染生命周期管理
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WuyingShapeSceneController = factory();
})(globalThis, function () {
  'use strict';

  const SCENE_SWATCHES = ['#d64538', '#e87a2e', '#e5b949', '#6e9c4f', '#6da9d8', '#4d699e', '#9e744f', '#4e5058', '#dfd3bc', '#f4f4f2'];
  const SCENE_URL_CACHE_LIMIT = 12;

  function orbitToDegrees(orbit) {
    return {
      azimuth: Math.round(((orbit?.az) || 0) * 180 / Math.PI),
      elevation: Math.round(((orbit?.el) || 0) * 180 / Math.PI)
    };
  }

  // 与 shape-peek.js 保持完全一致的方位角方向：shape-peek 直接使用 +orbit.az，而 block-render.js 内部按 -azimuth 旋转，
  // 因此传给 block-render.js 的方位角必须取反并归一化到 [0, 360)，确保场景板与实景渲染视角与「体块预览」完全一致。
  function orbitToRenderAngles(orbit) {
    const rawAz = Math.round((-(orbit?.az || 0)) * 180 / Math.PI);
    return {
      azimuth: ((rawAz % 360) + 360) % 360,
      elevation: Math.round(((orbit?.el) || 0) * 180 / Math.PI)
    };
  }

  function createShapeSceneController(deps = {}) {
    const {
      $,
      id = '',
      store,
      flow,
      stageBook,
      uid,
      show = () => {},
      task = async fn => fn(),
      childPosition = () => ({}),
      getStepHref = () => ({}),
      setDoc = () => {},
      asset = () => null,
      parts = () => [],
      getOrbit = () => ({ az: 0.5, el: 0.42 }),
      onBeforeOpen = () => {},
      onAfterClose = () => {},
      docRef = typeof document !== 'undefined' ? document : null,
      winRef = typeof window !== 'undefined' ? window : globalThis
    } = deps;

    const byId = typeof $ === 'function' ? $ : key => docRef?.getElementById?.(key) || null;
    const qAll = selector => docRef?.querySelectorAll ? docRef.querySelectorAll(selector) : [];
    const sceneApi = () => winRef?.WuyingSceneBoard;

    let sceneOpen = false, sceneBusy = false, scenePending = null, sceneTimer = 0, sceneRevision = 0;
    let scenePreviewUrl = '', sceneSamplingUrl = '', sceneResult = null, sceneAbort = null, sceneActiveAutomatic = false;
    let sceneTool = 'select', sceneSelected = null, sceneTier = 'speed';
    let scenePaintSeq = 0, scenePaintRaf = 0, sceneLastRenderedSig = '';
    let scenePromptTimer = 0, scenePendingPrompt = null;
    let sceneStrengthTimer = 0, scenePendingStrength = null;
    let sceneWheelTimer = 0, scenePendingWheel = null;
    let sceneSamplingToken = 0, sceneLockBaseline = null, ephemeralBlock = null, ephemeralBlockUrl = '';
    const sceneBrush = { color: '#d64538', size: 38, opacity: .95, layer: 'back' };
    const sceneItemUrls = new Map();
    const sceneItemPending = new Map();
    const cutoutFallbacks = new Set();
    let sceneSessionGen = 0;

    function setSceneStatus(message, error = false) {
      const el = byId('sceneStatus');
      if (!el) return;
      el.textContent = message || '';
      el.dataset.error = String(!!error);
    }

    function sceneOf() {
      const api = sceneApi();
      return api ? api.normalizeScene(asset()?.render?.scene) : null;
    }

    async function writeScene(mutate, extraBlobs = []) {
      const api = sceneApi();
      if (!api || !store) return null;
      let snapshot = null;
      try {
        const nextDoc = await store.change(current => {
          const target = current.assets[id];
          if (!target) return;
          const scene = api.normalizeScene(target.render?.scene);
          mutate(scene);
          snapshot = scene;
          target.render = { ...(target.render || {}), scene };
        }, extraBlobs);
        setDoc(nextDoc);
        return snapshot;
      } catch (error) {
        setSceneStatus('保存场景状态失败：' + (error?.message || '请稍后重试'), true);
        return null;
      }
    }

    function findSceneItem(scene, kind, itemId) {
      if (!scene) return null;
      if (kind === 'product') return scene.product;
      if (kind === 'block') return (scene.blocks || []).find(b => b.id === itemId) || null;
      if (kind === 'stroke') return (scene.strokes || []).find(s => s.id === itemId) || null;
      return (scene.props || []).find(p => p.id === itemId) || null;
    }

    function paintSceneBackdrop(scene, width, height) {
      const bd = byId('sceneBackdrop');
      if (!bd || !scene) return;
      if (bd.width !== width || bd.height !== height) { bd.width = width; bd.height = height; }
      const context = bd.getContext('2d');
      context.fillStyle = scene.backdrop;
      context.fillRect(0, 0, width, height);
      for (const block of [...(scene.blocks || [])].sort((a, b) => b.y - a.y)) {
        context.fillStyle = block.color;
        context.fillRect(block.x * width, block.y * height, block.w * width, block.h * height);
      }
    }

    async function flushScenePendingEdits() {
      const hasPrompt = scenePendingPrompt !== null;
      const hasStrength = scenePendingStrength !== null;
      const hasWheel = scenePendingWheel !== null;
      if (!hasPrompt && !hasStrength && !hasWheel) return;
      clearTimeout(scenePromptTimer); scenePromptTimer = 0;
      clearTimeout(sceneStrengthTimer); sceneStrengthTimer = 0;
      clearTimeout(sceneWheelTimer); sceneWheelTimer = 0;
      const promptVal = scenePendingPrompt; scenePendingPrompt = null;
      const strengthVal = scenePendingStrength; scenePendingStrength = null;
      const wheelVal = scenePendingWheel; scenePendingWheel = null;
      await writeScene(scene => {
        if (hasPrompt) scene.prompt = promptVal;
        if (hasStrength) scene.strength = strengthVal;
        if (hasWheel && wheelVal) {
          const target = findSceneItem(scene, wheelVal.kind, wheelVal.id);
          if (target) target.scale = wheelVal.scale;
        }
      });
    }

    function clearEphemeralBlock() {
      ephemeralBlock = null;
      if (ephemeralBlockUrl) {
        URL.revokeObjectURL(ephemeralBlockUrl);
        ephemeralBlockUrl = '';
      }
    }

    async function syncSceneBlockFromParts(overrideParts = null, { dragging = false } = {}) {
      const list = Array.isArray(overrideParts) && overrideParts.length ? overrideParts : parts();
      if (!list.length || !winRef?.WuyingBlockRender?.renderBlockClayBlob) return false;
      try {
        const deg = orbitToRenderAngles(getOrbit());
        const dispDeg = orbitToDegrees(getOrbit());
        const blob = await winRef.WuyingBlockRender.renderBlockClayBlob(list, 640, 640, deg.azimuth, deg.elevation);
        if (!blob) return false;
        if (dragging) {
          // P3 拖动中免落盘直出实时体块：跳过 IndexedDB 写入开销，140ms 即刻触发实时出帧
          const nextId = 'ephemeral-block-' + (++sceneRevision);
          const nextUrl = URL.createObjectURL(blob);
          clearEphemeralBlock();
          ephemeralBlock = { blobId: nextId, blob, parts: structuredClone(list), angle: deg };
          ephemeralBlockUrl = nextUrl;
          sceneLastRenderedSig = '';
          if (sceneOpen) {
            const productImg = byId('sceneProduct');
            if (productImg) { productImg.dataset.blob = nextId + ':raw'; productImg.src = nextUrl; }
            scheduleSceneShot(140);
          }
          return true;
        }
        clearEphemeralBlock();
        const blobId = uid();
        await writeScene(scene => {
          const base = scene.product || sceneApi().newProduct({ blobId, source: 'block' });
          scene.product = { ...base, blobId, cutoutBlobId: blobId, source: 'block', angle: deg };
        }, [{ id: blobId, blob }]);
        sceneLastRenderedSig = '';
        if (sceneOpen) {
          await paintScene();
          setSceneStatus('已同步当前白模视角（水平 ' + dispDeg.azimuth + '° / 俯仰 ' + dispDeg.elevation + '°）。');
          scheduleSceneShot(140);
        }
        return true;
      } catch {
        return false;
      }
    }

    function sceneProductSource({ preferRendered = false } = {}) {
      const current = asset();
      if (preferRendered) {
        if (current?.render?.final?.blobId) return { blobId: current.render.final.blobId, source: 'final' };
        if (current?.render?.mold?.blobId) return { blobId: current.render.mold.blobId, source: 'mold' };
        const layers = current?.layers || [];
        for (let i = layers.length - 1; i >= 0; i -= 1) {
          if (layers[i]?.visible !== false && layers[i]?.blobId) return { blobId: layers[i].blobId, source: 'layer' };
        }
        if (current?.draft?.reference?.blobId) return { blobId: current.draft.reference.blobId, source: 'reference' };
        return null;
      }
      if (current?.render?.mold?.blobId) return { blobId: current.render.mold.blobId, source: 'mold' };
      if (current?.render?.final?.blobId) return { blobId: current.render.final.blobId, source: 'final' };
      if (current?.draft?.reference?.blobId) return { blobId: current.draft.reference.blobId, source: 'reference' };
      const layers = current?.layers || [];
      for (let i = layers.length - 1; i >= 0; i -= 1) {
        if (layers[i]?.visible !== false && layers[i]?.blobId) return { blobId: layers[i].blobId, source: 'layer' };
      }
      return null;
    }

    function sceneHasContent(scene) {
      if (!scene) return false;
      return !!(scene.product || scene.props?.length || scene.strokes?.length || scene.blocks?.length || String(scene.prompt || '').trim());
    }

    function sceneSizes() {
      const stage = byId('shapeStage');
      const current = asset();
      const srcW = current?.width || 1024;
      const srcH = current?.height || 768;
      if (sceneOpen && stage && stage.clientWidth > 120 && stage.clientHeight > 120) {
        const cols = winRef.getComputedStyle(stage).gridTemplateColumns.trim().split(/\s+/).length;
        const stacked = cols === 1;
        const dockReserve = stacked ? 176 : 160;
        const availW = stacked ? Math.max(120, stage.clientWidth - 32) : Math.max(120, (stage.clientWidth - 32 - 14) / 2);
        const availH = stacked ? Math.max(100, (stage.clientHeight - dockReserve - 14) / 2 - 28) : Math.max(120, stage.clientHeight - dockReserve - 30);
        const scale = Math.min(availW / srcW, availH / srcH);
        return { width: Math.max(96, Math.floor(srcW * scale)), height: Math.max(72, Math.floor(srcH * scale)) };
      }
      const scale = Math.min(480 / srcW, 360 / srcH);
      return { width: Math.max(96, Math.floor(srcW * scale)), height: Math.max(72, Math.floor(srcH * scale)) };
    }

    function pruneSceneItemUrls(keepKeys = new Set()) {
      for (const [key, url] of [...sceneItemUrls.entries()]) {
        if (!keepKeys.has(key) && sceneItemUrls.size > SCENE_URL_CACHE_LIMIT) {
          URL.revokeObjectURL(url);
          sceneItemUrls.delete(key);
        }
      }
    }

    async function resolveSceneDisplayUrl(cacheKey, blobId, cutout = false) {
      if (sceneItemUrls.has(cacheKey)) {
        const hit = sceneItemUrls.get(cacheKey);
        sceneItemUrls.delete(cacheKey);
        sceneItemUrls.set(cacheKey, hit);
        return hit;
      }
      if (sceneItemPending.has(cacheKey)) return sceneItemPending.get(cacheKey);
      const gen = sceneSessionGen;
      const pendingTask = (async () => {
        const blob = await store.getBlob(blobId).catch(() => null);
        if (!blob) return '';
        let finalBlob = blob;
        if (cutout && sceneApi()?.prepareProduct) {
          try {
            const prepared = await sceneApi().prepareProduct(blob, { cacheKey: 'disp:' + blobId });
            if (prepared?.canvas) {
              finalBlob = await new Promise(resolve => prepared.canvas.toBlob(b => resolve(b || blob), 'image/png'));
            }
          } catch {}
        }
        if (!sceneOpen || gen !== sceneSessionGen) return '';
        const url = URL.createObjectURL(finalBlob);
        const prev = sceneItemUrls.get(cacheKey);
        if (prev && prev !== url) URL.revokeObjectURL(prev);
        sceneItemUrls.set(cacheKey, url);
        pruneSceneItemUrls(new Set([cacheKey]));
        return url;
      })().finally(() => {
        if (sceneItemPending.get(cacheKey) === pendingTask) sceneItemPending.delete(cacheKey);
      });
      sceneItemPending.set(cacheKey, pendingTask);
      return pendingTask;
    }

    function waitImgSize(img) {
      return new Promise(resolve => {
        if (img.naturalWidth > 0) return resolve();
        img.addEventListener('load', resolve, { once: true });
        img.addEventListener('error', resolve, { once: true });
        setTimeout(resolve, 2000);
      });
    }

    function paintSceneStrokeLayers(scene, width, height, activeStroke = null, onlyLayer = null) {
      const api = sceneApi();
      if (!api) return;
      const list = activeStroke ? [...(scene?.strokes || []), activeStroke] : (scene?.strokes || []);
      const targets = onlyLayer === 'back'
        ? [['scenePaintBack', 'back']]
        : onlyLayer === 'front'
          ? [['scenePaintFront', 'front']]
          : [['scenePaintBack', 'back'], ['scenePaintFront', 'front']];
      for (const [canvasId, layerName] of targets) {
        const c = byId(canvasId);
        if (!c) continue;
        if (c.width !== width || c.height !== height) { c.width = width; c.height = height; }
        const ctx = c.getContext('2d');
        ctx.clearRect(0, 0, width, height);
        if (list.length) api.renderStrokes(ctx, list, width, height, layerName);
      }
    }

    function setSceneSelection(next) {
      sceneSelected = next;
      for (const el of qAll('#sceneLayer .scene-item')) {
        const match = !!next && el.dataset.itemKind === next.kind && el.dataset.itemId === next.id;
        el.dataset.selected = String(match);
      }
    }

    function setSceneTool(tool) {
      sceneTool = tool === 'brush' || tool === 'erase' ? tool : 'select';
      const board = byId('studioSceneBoard');
      if (board) board.dataset.sceneTool = sceneTool;
      for (const btn of qAll('[data-scene-tool]')) {
        btn.setAttribute('aria-pressed', String(btn.dataset.sceneTool === sceneTool));
      }
      if (sceneTool !== 'select') setSceneSelection(null);
      const cursor = byId('sceneBrushCursor');
      if (cursor && sceneTool === 'select') cursor.hidden = true;
      const tip = byId('sceneTip');
      if (tip) {
        tip.textContent = sceneTool === 'brush'
          ? '画笔模式：直接涂色块/画人物 · 右侧实时生成实景'
          : sceneTool === 'erase'
            ? '橡皮模式：擦除当前层的手绘笔迹'
            : '选择模式：可点选并拖动产品、色块或涂抹笔迹 · 拉四角缩放 · Delete 删除';
      }
    }

    function syncBrushUi() {
      const dot = byId('sceneColorDot');
      if (dot) dot.style.background = sceneBrush.color;
      const summary = byId('sceneBrushSummary');
      if (summary) summary.textContent = Math.round(sceneBrush.size) + 'px';
      const colorInput = byId('sceneBrushColor');
      if (colorInput && docRef?.activeElement !== colorInput) colorInput.value = sceneBrush.color;
      const opInput = byId('sceneBrushOpacity');
      if (opInput) opInput.value = String(Math.round(sceneBrush.opacity * 100));
      const opOut = byId('sceneBrushOpacityVal');
      if (opOut) opOut.textContent = Math.round(sceneBrush.opacity * 100) + '%';
      const szInput = byId('sceneBrushSize');
      if (szInput) szInput.value = String(Math.round(sceneBrush.size));
      const szOut = byId('sceneBrushSizeVal');
      if (szOut) szOut.textContent = Math.round(sceneBrush.size) + ' px';
      for (const sw of qAll('#sceneSwatches .scene-swatch')) {
        sw.setAttribute('aria-pressed', String(sw.dataset.color?.toLowerCase() === sceneBrush.color.toLowerCase()));
      }
      for (const btn of qAll('[data-paint-layer]')) {
        btn.setAttribute('aria-pressed', String(btn.dataset.paintLayer === sceneBrush.layer));
      }
    }

    async function removeSceneItem(kind, itemId) {
      await writeScene(scene => {
        if (kind === 'product') scene.product = null;
        else if (kind === 'block') scene.blocks = (scene.blocks || []).filter(b => b.id !== itemId);
        else if (kind === 'stroke') scene.strokes = (scene.strokes || []).filter(s => s.id !== itemId);
        else scene.props = (scene.props || []).filter(p => p.id !== itemId);
      });
      setSceneSelection(null);
      await paintScene();
      scheduleSceneShot();
    }

    function bindSceneItem(wrap, img, kind, itemId) {
      let drag = null;
      const api = sceneApi();
      wrap.addEventListener('pointerdown', event => {
        if (event.button !== 0 || sceneTool !== 'select') return;
        event.preventDefault();
        event.stopPropagation();
        setSceneSelection({ kind, id: itemId });
        const rect = byId('studioSceneBoard').getBoundingClientRect();
        const scene = sceneOf();
        const item = findSceneItem(scene, kind, itemId);
        if (!item) return;
        const handle = event.target.closest('.scene-handle');
        if (kind === 'block') {
          if (handle) {
            drag = {
              mode: 'resize-block', corner: handle.dataset.corner,
              startX: event.clientX, startY: event.clientY,
              x: item.x, y: item.y, w: item.w, h: item.h,
              width: rect.width, height: rect.height
            };
          } else {
            drag = {
              mode: 'move-block', startX: event.clientX, startY: event.clientY,
              x: item.x, y: item.y, w: item.w, h: item.h,
              width: rect.width, height: rect.height
            };
          }
        } else if (kind === 'stroke') {
          const box = api.strokeBounds ? api.strokeBounds(item, rect.width, rect.height) : null;
          if (!box) return;
          if (handle) {
            const cx = rect.left + box.centerX, cy = rect.top + box.centerY;
            const startDist = Math.max(12, Math.hypot(event.clientX - cx, event.clientY - cy));
            drag = {
              mode: 'resize-stroke', cx, cy, startDist,
              centerXNorm: box.centerX / Math.max(1, rect.width),
              centerYNorm: box.centerY / Math.max(1, rect.height),
              origStroke: structuredClone(item),
              width: rect.width, height: rect.height
            };
          } else {
            drag = {
              mode: 'move-stroke', startX: event.clientX, startY: event.clientY,
              origStroke: structuredClone(item),
              width: rect.width, height: rect.height
            };
          }
        } else if (handle) {
          const box = api.productBox(item, rect.width, rect.height, img.naturalWidth || 1, img.naturalHeight || 1);
          const cx = rect.left + box.centerX, cy = rect.top + box.baseY - box.height / 2;
          const startDist = Math.max(12, Math.hypot(event.clientX - cx, event.clientY - cy));
          drag = { mode: 'resize', cx, cy, startDist, scale: item.scale, width: rect.width, height: rect.height, item };
        } else {
          drag = { mode: 'move', startX: event.clientX, startY: event.clientY, x: item.x, y: item.y, width: rect.width, height: rect.height };
        }
        wrap.dataset.drag = 'true';
        wrap.setPointerCapture(event.pointerId);
      });
      wrap.addEventListener('pointermove', event => {
        if (!drag) return;
        const scene = sceneOf();
        const item = findSceneItem(scene, kind, itemId);
        if (!item) return;
        if (drag.mode === 'move-block' || drag.mode === 'resize-block') {
          const dx = (event.clientX - drag.startX) / Math.max(1, drag.width);
          const dy = (event.clientY - drag.startY) / Math.max(1, drag.height);
          let nx = drag.x, ny = drag.y, nw = drag.w, nh = drag.h;
          if (drag.mode === 'move-block') {
            nx = Math.min(1 - Math.min(nw, .95), Math.max(-.15, drag.x + dx));
            ny = Math.min(1 - Math.min(nh, .95), Math.max(-.15, drag.y + dy));
          } else {
            const c = drag.corner || 'se';
            if (c.includes('e')) nw = Math.min(1.2, Math.max(.04, drag.w + dx));
            if (c.includes('s')) nh = Math.min(1.2, Math.max(.03, drag.h + dy));
            if (c.includes('w')) {
              const nextW = Math.min(1.2, Math.max(.04, drag.w - dx));
              nx = drag.x + (drag.w - nextW);
              nw = nextW;
            }
            if (c.includes('n')) {
              const nextH = Math.min(1.2, Math.max(.03, drag.h - dy));
              ny = drag.y + (drag.h - nextH);
              nh = nextH;
            }
          }
          drag.nextBlock = { x: nx, y: ny, w: nw, h: nh };
          wrap.style.left = (nx * drag.width) + 'px';
          wrap.style.top = (ny * drag.height) + 'px';
          wrap.style.width = (nw * drag.width) + 'px';
          wrap.style.height = (nh * drag.height) + 'px';
          const previewScene = { ...scene, blocks: (scene.blocks || []).map(b => b.id === itemId ? { ...b, ...drag.nextBlock } : b) };
          paintSceneBackdrop(previewScene, drag.width, drag.height);
          return;
        }
        if (drag.mode === 'move-stroke' || drag.mode === 'resize-stroke') {
          let nextStroke = drag.origStroke;
          if (drag.mode === 'move-stroke') {
            const dx = (event.clientX - drag.startX) / Math.max(1, drag.width);
            const dy = (event.clientY - drag.startY) / Math.max(1, drag.height);
            nextStroke = api.moveStroke(drag.origStroke, dx, dy);
          } else {
            const dist = Math.max(8, Math.hypot(event.clientX - drag.cx, event.clientY - drag.cy));
            const ratio = Math.min(3.5, Math.max(.2, dist / drag.startDist));
            nextStroke = api.scaleStroke(drag.origStroke, ratio, ratio, drag.centerXNorm, drag.centerYNorm);
          }
          drag.nextStroke = nextStroke;
          const box = api.strokeBounds(nextStroke, drag.width, drag.height);
          if (box) {
            wrap.style.left = box.left + 'px'; wrap.style.top = box.top + 'px';
            wrap.style.width = box.width + 'px'; wrap.style.height = box.height + 'px';
          }
          const previewScene = { ...scene, strokes: (scene.strokes || []).map(s => s.id === itemId ? nextStroke : s) };
          paintSceneStrokeLayers(previewScene, drag.width, drag.height, null, nextStroke.layer || 'front');
          return;
        }
        if (drag.mode === 'resize') {
          const dist = Math.max(8, Math.hypot(event.clientX - drag.cx, event.clientY - drag.cy));
          const nextScale = Math.min(1.4, Math.max(.08, drag.scale * (dist / drag.startDist)));
          drag.nextScale = nextScale;
          const box = api.productBox({ ...item, scale: nextScale }, drag.width, drag.height, img.naturalWidth || 1, img.naturalHeight || 1);
          if (!box) return;
          wrap.style.left = box.left + 'px'; wrap.style.top = box.top + 'px'; wrap.style.width = box.width + 'px'; wrap.style.height = box.height + 'px';
          return;
        }
        const x = Math.min(1.08, Math.max(-.08, drag.x + (event.clientX - drag.startX) / drag.width));
        const y = Math.min(1.06, Math.max(.06, drag.y + (event.clientY - drag.startY) / drag.height));
        const box = api.productBox({ ...item, x, y }, drag.width, drag.height, img.naturalWidth || 1, img.naturalHeight || 1);
        if (!box) return;
        wrap.style.left = box.left + 'px'; wrap.style.top = box.top + 'px';
      });
      wrap.addEventListener('pointerup', async event => {
        if (!drag) return;
        const currentDrag = drag;
        drag = null;
        wrap.dataset.drag = 'false';
        if (currentDrag.mode === 'move-block' || currentDrag.mode === 'resize-block') {
          if (!currentDrag.nextBlock) return;
          await writeScene(scene => {
            const target = findSceneItem(scene, 'block', itemId);
            if (target) Object.assign(target, currentDrag.nextBlock);
          });
          scheduleSceneShot(220);
          return;
        }
        if (currentDrag.mode === 'move-stroke' || currentDrag.mode === 'resize-stroke') {
          if (!currentDrag.nextStroke) return;
          await writeScene(scene => {
            scene.strokes = (scene.strokes || []).map(s => s.id === itemId ? currentDrag.nextStroke : s);
          });
          scheduleSceneShot(220);
          return;
        }
        if (currentDrag.mode === 'resize') {
          if (!currentDrag.nextScale) return;
          await writeScene(scene => {
            const target = findSceneItem(scene, kind, itemId);
            if (target) target.scale = currentDrag.nextScale;
          });
          scheduleSceneShot(220);
          return;
        }
        const deltaX = event.clientX - currentDrag.startX, deltaY = event.clientY - currentDrag.startY;
        if (Math.abs(deltaX) < 1 && Math.abs(deltaY) < 1) return;
        await writeScene(scene => {
          const target = findSceneItem(scene, kind, itemId);
          if (!target) return;
          target.x = Math.min(1.08, Math.max(-.08, currentDrag.x + deltaX / currentDrag.width));
          target.y = Math.min(1.06, Math.max(.06, currentDrag.y + deltaY / currentDrag.height));
        });
        scheduleSceneShot(220);
      });
      const cancelDrag = () => {
        if (!drag) return;
        drag = null;
        wrap.dataset.drag = 'false';
        void paintScene();
      };
      wrap.addEventListener('pointercancel', cancelDrag);
      wrap.addEventListener('lostpointercapture', cancelDrag);
      wrap.addEventListener('wheel', event => {
        if (sceneTool !== 'select' || kind === 'block' || kind === 'stroke') return;
        event.preventDefault();
        const scene = sceneOf();
        const item = findSceneItem(scene, kind, itemId);
        if (!item) return;
        const baseScale = scenePendingWheel && scenePendingWheel.kind === kind && scenePendingWheel.id === itemId
          ? scenePendingWheel.scale : item.scale;
        const scale = Math.min(1.4, Math.max(.08, baseScale * (event.deltaY > 0 ? .94 : 1.06)));
        scenePendingWheel = { kind, id: itemId, scale };
        const rect = byId('studioSceneBoard').getBoundingClientRect();
        const box = api.productBox({ ...item, scale }, rect.width, rect.height, img.naturalWidth || 1, img.naturalHeight || 1);
        if (box) {
          wrap.style.left = box.left + 'px'; wrap.style.top = box.top + 'px'; wrap.style.width = box.width + 'px'; wrap.style.height = box.height + 'px';
        }
        clearTimeout(sceneWheelTimer);
        sceneWheelTimer = setTimeout(async () => {
          await flushScenePendingEdits();
          scheduleSceneShot(200);
        }, 160);
      }, { passive: false });
    }

    function createSceneItemEl(kind, itemId) {
      const wrap = docRef.createElement('div');
      wrap.className = 'scene-item';
      wrap.dataset.itemKind = kind;
      wrap.dataset.itemId = itemId;
      wrap.dataset.selected = 'false';
      let img = null;
      if (kind === 'product' || kind === 'prop') {
        img = docRef.createElement('img');
        if (kind === 'product') img.id = 'sceneProduct';
        img.alt = kind === 'product' ? '场景中的产品' : '场景素材';
        img.draggable = false;
        wrap.append(img);
      }
      for (const corner of ['nw', 'ne', 'sw', 'se']) {
        const handle = docRef.createElement('span');
        handle.className = 'scene-handle';
        handle.dataset.corner = corner;
        wrap.append(handle);
      }
      const del = docRef.createElement('button');
      del.type = 'button';
      del.className = 'scene-item-del';
      del.title = kind === 'stroke' ? '删除涂抹笔迹' : kind === 'block' ? '删除色块' : '删除对象';
      del.setAttribute('aria-label', del.title);
      del.textContent = '×';
      del.addEventListener('pointerdown', event => event.stopPropagation());
      del.addEventListener('click', event => {
        event.stopPropagation();
        void removeSceneItem(kind, itemId);
      });
      wrap.append(del);
      if (kind === 'stroke') {
        const layerBtn = docRef.createElement('button');
        layerBtn.type = 'button';
        layerBtn.className = 'scene-item-layer';
        layerBtn.title = '切换涂抹笔迹与产品的前后层级';
        layerBtn.addEventListener('pointerdown', event => event.stopPropagation());
        layerBtn.addEventListener('click', async event => {
          event.stopPropagation();
          await writeScene(scene => {
            const target = findSceneItem(scene, 'stroke', itemId);
            if (target) target.layer = (target.layer === 'back') ? 'front' : 'back';
          });
          await paintScene();
          scheduleSceneShot(180);
        });
        wrap.append(layerBtn);
      }
      bindSceneItem(wrap, img, kind, itemId);
      return wrap;
    }

    async function paintScene() {
      const api = sceneApi();
      if (!api || !sceneOpen) return;
      const paintId = ++scenePaintSeq;
      const scene = sceneOf();
      const current = asset();
      if (!scene || !current) return;
      const { width, height } = sceneSizes();
      const host = byId('studioSceneBoard');
      if (!host) return;
      host.style.width = width + 'px';
      host.style.height = height + 'px';
      const previewFrame = byId('scenePreviewFrame');
      if (previewFrame) {
        previewFrame.style.width = width + 'px';
        previewFrame.style.height = height + 'px';
      }
      paintSceneBackdrop(scene, width, height);
      paintSceneStrokeLayers(scene, width, height);
      const layer = byId('sceneLayer');
      if (!layer) return;
      const wanted = [];
      for (const block of scene.blocks || []) {
        wanted.push({ kind: 'block', id: block.id, item: block, zIndex: 1 });
      }
      for (const stroke of scene.strokes || []) {
        if (stroke.erase) continue;
        if ((stroke.layer || 'front') === 'back') wanted.push({ kind: 'stroke', id: stroke.id, item: stroke, zIndex: 2 });
      }
      for (const prop of scene.props || []) {
        wanted.push({ kind: 'prop', id: prop.id, item: prop, blobId: prop.blobId, cutout: true, zIndex: 3 });
      }
      if (scene.product) {
        const imageId = scene.product.cutoutBlobId || scene.product.blobId;
        wanted.push({ kind: 'product', id: 'product', item: scene.product, blobId: imageId, fallbackBlobId: scene.product.blobId, cutout: !scene.product.cutoutBlobId, zIndex: 3 });
      }
      for (const stroke of scene.strokes || []) {
        if (stroke.erase) continue;
        if ((stroke.layer || 'front') !== 'back') wanted.push({ kind: 'stroke', id: stroke.id, item: stroke, zIndex: 4 });
      }
      const wantedKeys = new Set(wanted.map(entry => entry.kind + ':' + entry.id));
      for (const child of [...layer.querySelectorAll('.scene-item')]) {
        const key = child.dataset.itemKind + ':' + child.dataset.itemId;
        if (!wantedKeys.has(key)) child.remove();
      }
      const empty = byId('sceneEmpty');
      if (empty) empty.hidden = !!(scene.product || (scene.props && scene.props.length) || (scene.strokes && scene.strokes.length));
      const activeCacheKeys = new Set();
      for (const entry of wanted) {
        if (paintId !== scenePaintSeq || !sceneOpen) return;
        let wrap = layer.querySelector(`.scene-item[data-item-kind="${entry.kind}"][data-item-id="${entry.id}"]`);
        if (!wrap) {
          wrap = createSceneItemEl(entry.kind, entry.id);
          layer.append(wrap);
        }
        wrap.style.zIndex = String(entry.zIndex || 2);
        if (entry.kind === 'block') {
          wrap.style.left = (entry.item.x * width) + 'px';
          wrap.style.top = (entry.item.y * height) + 'px';
          wrap.style.width = Math.max(12, entry.item.w * width) + 'px';
          wrap.style.height = Math.max(10, entry.item.h * height) + 'px';
          wrap.style.transform = '';
          const isPicked = !!sceneSelected && sceneSelected.kind === 'block' && sceneSelected.id === entry.id;
          wrap.dataset.selected = String(isPicked);
          continue;
        }
        if (entry.kind === 'stroke') {
          const box = api.strokeBounds ? api.strokeBounds(entry.item, width, height) : null;
          if (!box) continue;
          wrap.style.left = box.left + 'px';
          wrap.style.top = box.top + 'px';
          wrap.style.width = box.width + 'px';
          wrap.style.height = box.height + 'px';
          wrap.style.transform = '';
          const layerBtn = wrap.querySelector('.scene-item-layer');
          if (layerBtn) {
            const isBack = (entry.item.layer || 'front') === 'back';
            layerBtn.textContent = isBack ? '底层 · 置顶' : '顶层 · 置底';
          }
          const isPicked = !!sceneSelected && sceneSelected.kind === 'stroke' && sceneSelected.id === entry.id;
          wrap.dataset.selected = String(isPicked);
          continue;
        }
        const img = wrap.querySelector('img');
        const cacheKey = entry.blobId + (entry.cutout ? ':cutout' : ':raw');
        activeCacheKeys.add(cacheKey);
        if (img.dataset.blob !== cacheKey) {
          let url = await resolveSceneDisplayUrl(cacheKey, entry.blobId, entry.cutout);
          if (paintId !== scenePaintSeq || !sceneOpen) return;
          if (!url && entry.fallbackBlobId) {
            const fbKey = entry.fallbackBlobId + ':cutout';
            activeCacheKeys.add(fbKey);
            url = await resolveSceneDisplayUrl(fbKey, entry.fallbackBlobId, true);
            if (paintId !== scenePaintSeq || !sceneOpen) return;
          }
          if (!url) continue;
          img.dataset.blob = cacheKey;
          img.src = url;
          await waitImgSize(img);
          if (paintId !== scenePaintSeq || !sceneOpen) return;
        }
        const box = api.productBox(entry.item, width, height, img.naturalWidth || 1, img.naturalHeight || 1);
        if (!box) continue;
        wrap.style.left = box.left + 'px';
        wrap.style.top = box.top + 'px';
        wrap.style.width = box.width + 'px';
        wrap.style.height = box.height + 'px';
        wrap.style.transform = 'rotate(' + (Number(entry.item.rotate) || 0) + 'deg)';
        const isPicked = !!sceneSelected && sceneSelected.kind === entry.kind && sceneSelected.id === entry.id;
        wrap.dataset.selected = String(isPicked);
      }
      pruneSceneItemUrls(activeCacheKeys);
    }

    function bindScenePaintCanvas() {
      const front = byId('scenePaintFront');
      const cursor = byId('sceneBrushCursor');
      const board = byId('studioSceneBoard');
      if (!front || !board) return;
      let activeStroke = null, lastClient = null, cachedSceneForPaint = null;
      const scheduleStrokeRedraw = () => {
        if (scenePaintRaf) return;
        scenePaintRaf = requestAnimationFrame(() => {
          scenePaintRaf = 0;
          if (!activeStroke || !sceneOpen) return;
          paintSceneStrokeLayers(cachedSceneForPaint || sceneOf(), front.width, front.height, activeStroke, activeStroke.layer);
        });
      };
      const updateCursor = event => {
        if (!cursor) return;
        if (sceneTool === 'select') { cursor.hidden = true; return; }
        const rect = board.getBoundingClientRect();
        const x = event.clientX - rect.left, y = event.clientY - rect.top;
        const d = Math.max(6, sceneBrush.size);
        cursor.hidden = false;
        cursor.style.left = x + 'px'; cursor.style.top = y + 'px'; cursor.style.width = d + 'px'; cursor.style.height = d + 'px';
        cursor.style.background = sceneTool === 'erase' ? 'rgba(255,255,255,0.2)' : sceneBrush.color + '44';
      };
      front.addEventListener('pointerenter', updateCursor);
      front.addEventListener('pointerleave', () => { if (cursor && !activeStroke) cursor.hidden = true; });
      front.addEventListener('pointerdown', event => {
        if (event.button !== 0 || sceneTool === 'select') return;
        event.preventDefault();
        const pop = byId('sceneBrushPop');
        if (pop && !pop.hidden) { pop.hidden = true; byId('sceneBrushPopBtn')?.setAttribute('aria-expanded', 'false'); }
        const rect = front.getBoundingClientRect();
        if (!(rect.width > 0) || !(rect.height > 0)) return;
        const nx = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
        const ny = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
        const relSize = sceneBrush.size / Math.max(1, Math.min(rect.width, rect.height));
        cachedSceneForPaint = sceneOf();
        activeStroke = sceneApi().newStroke({
          color: sceneBrush.color, size: relSize, opacity: sceneBrush.opacity,
          erase: sceneTool === 'erase', layer: sceneBrush.layer, points: [{ x: nx, y: ny }]
        });
        lastClient = { x: event.clientX, y: event.clientY };
        front.setPointerCapture(event.pointerId);
        const empty = byId('sceneEmpty');
        if (empty) empty.hidden = true;
        paintSceneStrokeLayers(cachedSceneForPaint, front.width, front.height, activeStroke, activeStroke.layer);
        updateCursor(event);
      });
      front.addEventListener('pointermove', event => {
        updateCursor(event);
        if (!activeStroke) return;
        const samples = typeof event.getCoalescedEvents === 'function'
          ? (event.getCoalescedEvents().length ? event.getCoalescedEvents() : [event])
          : [event];
        const rect = front.getBoundingClientRect();
        if (!(rect.width > 0) || !(rect.height > 0)) return;
        let added = false;
        for (const sample of samples) {
          if (lastClient && Math.hypot(sample.clientX - lastClient.x, sample.clientY - lastClient.y) < 1.8) continue;
          lastClient = { x: sample.clientX, y: sample.clientY };
          const nx = Math.min(1, Math.max(0, (sample.clientX - rect.left) / rect.width));
          const ny = Math.min(1, Math.max(0, (sample.clientY - rect.top) / rect.height));
          activeStroke.points.push({ x: nx, y: ny });
          added = true;
        }
        if (added) scheduleStrokeRedraw();
      });
      const finishStroke = async () => {
        if (!activeStroke) return;
        if (scenePaintRaf) { cancelAnimationFrame(scenePaintRaf); scenePaintRaf = 0; }
        const committed = activeStroke;
        activeStroke = null; lastClient = null; cachedSceneForPaint = null;
        await writeScene(scene => { scene.strokes = [...(scene.strokes || []), committed]; });
        await paintScene();
        scheduleSceneShot(180);
      };
      front.addEventListener('pointerup', () => void finishStroke());
      front.addEventListener('pointercancel', () => void finishStroke());
      front.addEventListener('lostpointercapture', () => void finishStroke());
    }

    function setScenePreviewState(dotState, text, elapsed = '') {
      const dot = byId('scenePreviewDot');
      if (dot) dot.dataset.state = dotState;
      const label = byId('scenePreviewState');
      if (label) label.textContent = text;
      const time = byId('scenePreviewTime');
      if (time) time.textContent = elapsed;
      const progress = byId('scenePreviewProgress');
      if (progress) {
        progress.hidden = dotState !== 'running';
        const m = dotState === 'running' && typeof text === 'string' && text.match(/(\d+)\s*\/\s*(\d+)/);
        if (m && Number(m[2]) > 0) {
          const pct = Math.max(6, Math.min(100, Math.round((Number(m[1]) / Number(m[2])) * 100)));
          if (progress.dataset) progress.dataset.determinate = 'true';
          if (typeof progress.style?.setProperty === 'function') progress.style.setProperty('--scene-progress', pct + '%');
        } else {
          if (progress.dataset) delete progress.dataset.determinate;
          if (typeof progress.style?.removeProperty === 'function') progress.style.removeProperty('--scene-progress');
        }
      }
      const retry = byId('scenePreviewRetry');
      if (retry) retry.hidden = dotState !== 'error';
    }

    function setSceneAdoptEnabled(enabled) {
      const adopt = byId('sceneAdopt');
      if (adopt) adopt.disabled = !enabled;
      const dockAdopt = byId('sceneDockAdopt');
      if (dockAdopt) dockAdopt.disabled = !enabled;
      const toRender = byId('sceneToRender');
      if (toRender) toRender.disabled = !enabled;
    }

    function showSceneSampling(blob) {
      if (!blob || !sceneOpen) return;
      sceneSamplingToken += 1;
      if (sceneSamplingUrl) URL.revokeObjectURL(sceneSamplingUrl);
      sceneSamplingUrl = URL.createObjectURL(blob);
      const img = byId('sceneSamplingImage');
      if (img) { img.style.opacity = '1'; img.src = sceneSamplingUrl; img.hidden = false; }
      const empty = byId('scenePreviewEmpty');
      if (empty) empty.hidden = true;
    }

    function clearSceneSampling() {
      sceneSamplingToken += 1;
      const img = byId('sceneSamplingImage');
      if (img) { img.hidden = true; img.style.opacity = ''; img.removeAttribute('src'); }
      if (sceneSamplingUrl) { URL.revokeObjectURL(sceneSamplingUrl); sceneSamplingUrl = ''; }
    }

    function showScenePreview(blob, elapsedMs = 0, lockedProtected = false) {
      const handoffToken = ++sceneSamplingToken;
      if (scenePreviewUrl) URL.revokeObjectURL(scenePreviewUrl);
      scenePreviewUrl = URL.createObjectURL(blob);
      const img = byId('scenePreviewImage');
      if (img) {
        img.src = scenePreviewUrl;
        img.hidden = false;
        const finishHandoff = () => {
          if (handoffToken !== sceneSamplingToken) return;
          clearSceneSampling();
        };
        if (sceneSamplingUrl && typeof img.decode === 'function') {
          img.decode().then(finishHandoff, finishHandoff);
        } else {
          clearSceneSampling();
        }
      } else {
        clearSceneSampling();
      }
      const empty = byId('scenePreviewEmpty');
      if (empty) empty.hidden = true;
      const preview = byId('scenePreview');
      if (preview) preview.hidden = false;
      const sec = elapsedMs > 0 ? (elapsedMs / 1000).toFixed(1) + ' s' : '';
      setScenePreviewState('fresh', lockedProtected ? '已同步 · 锁定区像素保真' : '已同步最新画面', sec);
    }

    async function prepareSceneCutout(product, modelPrefs, revision) {
      if (!product || (product.cutoutBlobId && await store.getBlob(product.cutoutBlobId))) return;
      const sourceId = product.blobId;
      const cacheKey = (modelPrefs.endpoint || '') + '|' + sourceId;
      if (!modelPrefs.endpoint || cutoutFallbacks.has(cacheKey)) return;
      try {
        const source = await store.getBlob(sourceId);
        if (!source) return;
        const prepared = await sceneApi().prepareProduct(source);
        if (!prepared.cutout) { cutoutFallbacks.add(cacheKey); return; }
        if (sceneOpen && revision === sceneRevision) setSceneStatus('正在分离产品与原背景…');
        const { blob } = await winRef.WuyingComfy.runImageTool({
          kind: 'cutout', endpoint: modelPrefs.endpoint, sourceImage: source, slot: 'scene-cutout-' + id.slice(0, 28)
        });
        const check = await sceneApi().prepareProduct(blob);
        if (check.cutout || !check.alpha.some(a => a >= 230)) throw new Error('没有得到可用的透明主体。');
        const blobId = uid();
        const nextDoc = await store.change(current => {
          const target = current.assets[id]?.render?.scene?.product;
          if (target?.blobId === sourceId) target.cutoutBlobId = blobId;
        }, [{ id: blobId, blob }]);
        setDoc(nextDoc);
        product.cutoutBlobId = blobId;
        if (sceneOpen && sceneOf()?.product?.blobId === sourceId) void paintScene();
      } catch {
        cutoutFallbacks.add(cacheKey);
        if (sceneOpen && revision === sceneRevision) setSceneStatus('暂用基础抠图处理原背景。');
      }
    }

    function sceneBriefDirective() {
      const brief = asset()?.flow?.brief || {};
      return [byId('partPrompt')?.value?.trim(), brief.category, brief.text].filter(Boolean).join(', ');
    }

    async function shotScene(automatic = false, { force = false } = {}) {
      if (!sceneOpen) return;
      if (!automatic) clearTimeout(sceneTimer);
      await flushScenePendingEdits();
      const scene = sceneOf();
      if (!scene) return;
      if (!sceneHasContent(scene)) {
        setSceneStatus('先在左侧画几笔色块、导入素材或放入造型，再开始实时渲染。', true);
        setScenePreviewState('idle', '等待场景输入');
        return;
      }
      if (sceneBusy) {
        scenePending = scenePending === false ? false : automatic;
        if (sceneActiveAutomatic && sceneAbort) { try { sceneAbort.abort(); } catch {} }
        return;
      }
      let modelPrefs = flow.resolveLiveModelPrefs ? await flow.resolveLiveModelPrefs(flow.modelPrefs()) : flow.modelPrefs();
      if (!modelPrefs.checkpoint && typeof flow.checkModel === 'function') {
        const probeEndpoint = String(modelPrefs.endpoint || 'http://127.0.0.1:8188').trim();
        try {
          setSceneStatus('正在自动检测本机 ComfyUI 模型…');
          const found = await flow.checkModel(probeEndpoint);
          const imageCheckpoints = (found?.checkpoints || []).filter(name => typeof name === 'string' && !/^ltxv/i.test(name));
          const preferred = imageCheckpoints[0] || '';
          const preferredCtrl = modelPrefs.controlnet
            || (found?.controlnets || []).find(name => /scribble|lineart|line[_-]art/i.test(name))
            || found?.controlnets?.[0] || '';
          if (preferred) {
            modelPrefs = { ...modelPrefs, endpoint: probeEndpoint, checkpoint: preferred, controlnet: preferredCtrl };
            try { flow.saveModel?.(modelPrefs); } catch {}
          } else {
            const msg = '已连接 ComfyUI，但未找到可用于图像生成的底模（已跳过视频模型）。请在 ComfyUI 安装图像底模后重试。';
            setScenePreviewState('error', msg);
            setSceneStatus(msg, true);
            return;
          }
        } catch (probeError) {
          const detail = probeError?.message || '无法连接 ComfyUI，请确认服务已启动且地址正确。';
          setScenePreviewState('error', sceneResult ? '更新失败（保留上一帧）' : detail);
          setSceneStatus(detail, true);
          return;
        }
      }
      const source = asset();
      const longEdge = automatic ? (sceneTier === 'quality' ? 896 : sceneTier === 'balanced' ? 768 : 640) : 1024;
      const scale = Math.min(1, longEdge / Math.max(source.width, source.height));
      const size = { width: Math.round(source.width * scale), height: Math.round(source.height * scale) };
      const extraPrompt = [
        sceneBriefDirective(),
        winRef?.WuyingBlockRender?.lockedMaterialDirective
          ? winRef.WuyingBlockRender.lockedMaterialDirective(asset(), { lang: /^qwen[_ ]?image[_ ]?2\.?1/i.test(String(modelPrefs.checkpoint || '')) ? 'zh' : 'en' })
          : ''
      ].filter(Boolean).join(' ');
      const renderSig = (sceneApi()?.sceneSignature ? sceneApi().sceneSignature(scene, size, extraPrompt) : '')
        + '|' + String(modelPrefs.checkpoint || '') + '|' + (automatic ? sceneTier : 'final');
      if (automatic && !force && sceneResult && renderSig && renderSig === sceneLastRenderedSig) {
        setSceneAdoptEnabled(true);
        setScenePreviewState('fresh', '已同步最新画面');
        return;
      }
      const revision = sceneRevision;
      const startedAt = performance.now();
      sceneAbort = new AbortController();
      sceneActiveAutomatic = !!automatic;
      setSceneAdoptEnabled(false);
      sceneBusy = true;
      const shotBtn = byId('sceneShot');
      if (shotBtn) shotBtn.disabled = true;
      const dockShot = byId('sceneDockShot');
      if (dockShot) dockShot.disabled = true;
      setScenePreviewState('running', automatic ? '实时渲染中…' : '高清渲染中…');
      setSceneStatus(automatic ? '正在实时合成实景…' : '正在生成高清实景…');
      try {
        const isQwen = /^qwen[_ ]?image[_ ]?2\.?1/i.test(String(modelPrefs.checkpoint || ''));
        if (scene.product && !isQwen) await prepareSceneCutout(scene.product, modelPrefs, revision);
        if (!sceneOpen || revision !== sceneRevision) return;
        let deliveryProfile = null;
        if (!automatic && modelPrefs.provider === 'imageapi' && modelPrefs.apiProfileId && winRef?.WuyingPlatformApi?.getProfile) {
          deliveryProfile = await winRef.WuyingPlatformApi.getProfile(modelPrefs.apiProfileId, { signal: sceneAbort.signal }).catch(() => null);
        }
        const renderApi = winRef.WuyingWorkspaceRender;
        const activeEphemeral = ephemeralBlock;
        const effectiveScene = activeEphemeral && scene.product
          ? { ...scene, product: { ...scene.product, blobId: activeEphemeral.blobId, cutoutBlobId: activeEphemeral.blobId, angle: activeEphemeral.angle } }
          : scene;
        const runner = renderApi.renderKreaScene || renderApi.renderSceneBoard;
        const rawBlob = await runner({
          scene: effectiveScene, size, prompt: extraPrompt,
          liveTier: automatic ? sceneTier : undefined,
          resolve: blobId => (activeEphemeral && blobId === activeEphemeral.blobId ? Promise.resolve(activeEphemeral.blob) : store.getBlob(blobId)),
          provider: !automatic && modelPrefs.provider === 'imageapi' ? 'imageapi' : 'comfy',
          apiProfile: deliveryProfile,
          fallbackEndpoint: modelPrefs.endpoint,
          fallbackCheckpoint: modelPrefs.checkpoint,
          endpoint: modelPrefs.endpoint,
          checkpoint: modelPrefs.checkpoint,
          controlnet: modelPrefs.controlnet,
          seed: scene.seed || Number.parseInt(id.slice(0, 8), 16),
          slot: 'scene-' + id.slice(0, 28),
          signal: sceneAbort.signal,
          onPreview: previewBlob => {
            if (sceneOpen && revision === sceneRevision) showSceneSampling(previewBlob);
          },
          onStatus: message => {
            if (!sceneOpen || revision !== sceneRevision) return;
            const text = typeof message === 'string' ? message : '正在实时渲染…';
            setSceneStatus(text);
            setScenePreviewState('running', text);
          }
        });
        if (!sceneOpen || revision !== sceneRevision) return;
        // P3 锁定区实时出帧像素保真：当已锁定部件几何、机位与产品摆放均未变动时，
        // 将已确认基准帧中的锁定部件像素 bit-exact 贴回新出帧，保证锁定区零飘移。
        let finalBlob = rawBlob;
        let lockedProtected = false;
        const currentParts = activeEphemeral?.parts || parts();
        const currentLocks = winRef?.WuyingDesignModel?.locksOf ? winRef.WuyingDesignModel.locksOf(asset()) : (asset()?.design?.locks || {});
        const currentAngle = effectiveScene.product?.angle || orbitToDegrees(getOrbit());
        const currentPlacement = effectiveScene.product
          ? { x: effectiveScene.product.x, y: effectiveScene.product.y, scale: effectiveScene.product.scale, rotate: effectiveScene.product.rotate || 0 }
          : null;
        if (renderApi?.planLockedLiveFrame && renderApi?.compositeLockedLiveFrame && currentParts.length && effectiveScene.product) {
          const lockPlan = renderApi.planLockedLiveFrame({
            prevParts: sceneLockBaseline?.parts || [],
            nextParts: currentParts,
            locks: currentLocks,
            prevAngle: sceneLockBaseline?.angle || null,
            nextAngle: currentAngle,
            prevPlacement: sceneLockBaseline?.placement || null,
            nextPlacement: currentPlacement,
            hasPrevFrame: !!sceneLockBaseline?.blob
          });
          if (lockPlan.canReuseLockedPixels) {
            const pBox = sceneApi()?.productBox?.(effectiveScene.product, size.width, size.height, 640, 640) || null;
            finalBlob = await renderApi.compositeLockedLiveFrame({
              baseFrame: sceneLockBaseline.blob,
              nextFrame: rawBlob,
              parts: currentParts,
              locks: currentLocks,
              angle: currentAngle,
              productBox: pBox,
              canvasSize: size,
              feather: 2
            });
            lockedProtected = finalBlob !== rawBlob;
          } else {
            sceneLockBaseline = {
              blob: rawBlob,
              parts: structuredClone(currentParts),
              angle: { ...currentAngle },
              placement: currentPlacement ? { ...currentPlacement } : null
            };
          }
        }
        sceneResult = finalBlob;
        sceneLastRenderedSig = renderSig;
        setSceneAdoptEnabled(true);
        showScenePreview(finalBlob, performance.now() - startedAt, lockedProtected);
        setSceneStatus(lockedProtected
          ? '实时实景已更新（锁定部件像素保真），可点「采用为版本」或「以此图进渲染」。'
          : '实时实景已更新，可点「采用为版本」或「以此图进渲染」。');
      } catch (error) {
        if (error?.name === 'AbortError' || sceneAbort?.signal?.aborted) {
          clearSceneSampling();
        } else if (sceneOpen && revision === sceneRevision) {
          clearSceneSampling();
          if (sceneResult) setSceneAdoptEnabled(true);
          const detail = error?.message || '生成失败';
          setScenePreviewState('error', sceneResult ? '更新失败（保留上一帧）' : detail);
          setSceneStatus(detail + (sceneResult ? ' · 已保留上一帧，可点击「重试」。' : ''), true);
        }
      } finally {
        sceneBusy = false; sceneActiveAutomatic = false; sceneAbort = null;
        if (shotBtn) shotBtn.disabled = false;
        if (dockShot) dockShot.disabled = false;
        const next = scenePending;
        scenePending = null;
        if (sceneOpen && next !== null && (!next || byId('sceneLive')?.checked)) void shotScene(next);
      }
    }

    function scheduleSceneShot(delayMs = 240) {
      sceneRevision += 1;
      if (scenePending !== false) scenePending = null;
      if (!sceneResult) setSceneAdoptEnabled(false);
      if (sceneResult) setScenePreviewState('stale', '画布已更新 · 准备渲染');
      clearTimeout(sceneTimer);
      if (!byId('sceneLive')?.checked || !sceneOpen || !sceneHasContent(sceneOf())) return;
      if (sceneBusy && sceneActiveAutomatic && sceneAbort) {
        if (scenePending !== false) scenePending = true;
        try { sceneAbort.abort(); } catch {}
        return;
      }
      sceneTimer = setTimeout(() => { if (sceneOpen && byId('sceneLive')?.checked) void shotScene(true); }, delayMs);
    }

    function syncControls() {
      const api = sceneApi();
      const scene = sceneOf();
      if (!api || !scene) return;
      for (const button of qAll('#scenePresets [data-preset]')) {
        button.setAttribute('aria-pressed', String(button.dataset.preset === scene.scene));
      }
      for (const button of qAll('#sceneLightings [data-lighting]')) {
        button.setAttribute('aria-pressed', String(button.dataset.lighting === scene.lighting));
      }
      for (const button of qAll('#sceneMaterials [data-material]')) {
        button.setAttribute('aria-pressed', String(button.dataset.material === scene.material));
      }
      const promptEl = byId('scenePrompt');
      if (promptEl && docRef?.activeElement !== promptEl && scenePendingPrompt === null) promptEl.value = scene.prompt || '';
      const dockPrompt = byId('sceneDockPrompt');
      if (dockPrompt && docRef?.activeElement !== dockPrompt && scenePendingPrompt === null) dockPrompt.value = scene.prompt || '';
      const liveEl = byId('sceneLive');
      const dockLive = byId('sceneDockLive');
      if (dockLive && liveEl) dockLive.checked = liveEl.checked;
      const strengthPct = Math.round((scenePendingStrength !== null ? scenePendingStrength : (Number(scene.strength) || .68)) * 100);
      const strengthInput = byId('sceneStrength');
      if (strengthInput && docRef?.activeElement !== strengthInput && scenePendingStrength === null) strengthInput.value = String(strengthPct);
      const strengthOut = byId('sceneStrengthVal');
      if (strengthOut) strengthOut.textContent = strengthPct + '%';
      for (const btn of qAll('#sceneTier [data-scene-tier]')) {
        btn.setAttribute('aria-pressed', String(btn.dataset.sceneTier === sceneTier));
      }
      const backdropInput = byId('sceneBackdropInput');
      if (backdropInput) backdropInput.value = scene.backdrop || '#f0eeea';
      const toggleBtn = byId('sceneToggle');
      if (toggleBtn) {
        toggleBtn.setAttribute('aria-pressed', String(sceneOpen));
        toggleBtn.textContent = sceneOpen ? '关闭实时预览' : '开启实时预览';
      }
      syncBrushUi();
    }

    function setOpen(on) {
      const stage = byId('shapeStage');
      const sheet = byId('shapeSheet');
      sceneOpen = !!on;
      if (on) {
        onBeforeOpen();
        if (stage) stage.dataset.scene = 'true';
      } else {
        void flushScenePendingEdits();
        clearTimeout(sceneTimer); sceneTimer = 0;
        if (scenePaintRaf) { cancelAnimationFrame(scenePaintRaf); scenePaintRaf = 0; }
        try { sceneAbort?.abort(); } catch {}
        sceneRevision += 1; scenePending = null; sceneResult = null; sceneLastRenderedSig = '';
        sceneLockBaseline = null;
        clearEphemeralBlock();
        setSceneAdoptEnabled(false);
        clearSceneSampling();
        const img = byId('scenePreviewImage');
        if (img) { img.hidden = true; img.removeAttribute('src'); }
        if (scenePreviewUrl) { URL.revokeObjectURL(scenePreviewUrl); scenePreviewUrl = ''; }
        const empty = byId('scenePreviewEmpty');
        if (empty) empty.hidden = false;
        setScenePreviewState('idle', '等待场景输入');
        if (stage) delete stage.dataset.scene;
        const pop = byId('sceneBrushPop');
        if (pop) pop.hidden = true;
        sceneSessionGen += 1;
        for (const url of sceneItemUrls.values()) URL.revokeObjectURL(url);
        sceneItemUrls.clear();
        sceneItemPending.clear();
        const sceneLayer = byId('sceneLayer');
        if (sceneLayer) sceneLayer.replaceChildren();
        sceneApi()?.clearPreparedCache?.();
      }
      if (sheet) sheet.hidden = sceneOpen;
      const board = byId('studioSceneBoard');
      if (board) board.hidden = !sceneOpen;
      const preview = byId('scenePreview');
      if (preview) preview.hidden = !sceneOpen;
      const dock = byId('sceneDock');
      if (dock) dock.hidden = !sceneOpen;
      const sceneMore = byId('sceneMore');
      if (sceneOpen && sceneMore) sceneMore.open = true;
      syncControls();
      if (sceneOpen) void paintScene();
      else onAfterClose();
    }

    async function placeSceneProduct(mode = 'auto') {
      const api = sceneApi();
      if (!api) return;
      const rendered = sceneProductSource({ preferRendered: true });
      const hasFinishedRender = rendered && (rendered.source === 'final' || rendered.source === 'mold' || rendered.source === 'layer');
      const useClayBlock = mode === 'clay'
        || (mode === 'auto' && !hasFinishedRender && parts().length && winRef?.WuyingBlockRender?.renderBlockClayBlob)
        || (mode === 'product' && !rendered && parts().length && winRef?.WuyingBlockRender?.renderBlockClayBlob);
      if (useClayBlock && parts().length && winRef?.WuyingBlockRender?.renderBlockClayBlob) {
        if (!sceneOpen) setOpen(true);
        const ok = await syncSceneBlockFromParts();
        if (ok) {
          setSceneTool('select');
          setSceneSelection({ kind: 'product', id: 'product' });
          return;
        }
      }
      const source = mode === 'product' ? rendered : sceneProductSource();
      if (!source) {
        setSceneStatus('还没有部件造型或白模。你可以先添加部件、直接画笔涂色，或导入素材。', true);
        return;
      }
      await writeScene(scene => {
        const base = scene.product || api.newProduct(source);
        scene.product = { ...base, blobId: source.blobId, source: source.source };
        if (base.blobId !== source.blobId) delete scene.product.cutoutBlobId;
      });
      if (!sceneOpen) setOpen(true);
      setSceneTool('select');
      setSceneSelection({ kind: 'product', id: 'product' });
      await paintScene();
      const label = source.source === 'mold' ? '白模' : source.source === 'final' ? '成品渲染图' : source.source === 'reference' ? '产品原图' : '当前成品图层';
      setSceneStatus(label + '已放入场景，拖动摆放或拉角缩放。');
      scheduleSceneShot(220);
    }

    async function importScenePropFile(file) {
      if (!file) return;
      const api = sceneApi();
      if (!api) return;
      const blobId = uid();
      const jitterX = (Math.random() - .5) * .18;
      const jitterY = (Math.random() - .5) * .08;
      const prop = api.newProp({
        blobId,
        x: Math.min(.82, Math.max(.18, .42 + jitterX)),
        y: Math.min(.88, Math.max(.45, .76 + jitterY)),
        scale: .36,
        name: file.name || '素材'
      });
      await writeScene(scene => { scene.props = [...(scene.props || []), prop]; }, [{ id: blobId, blob: file }]);
      if (!sceneOpen) setOpen(true);
      setSceneTool('select');
      setSceneSelection({ kind: 'prop', id: prop.id });
      await paintScene();
      setSceneStatus('已导入素材并自动去白底，拖动摆放位置。');
      scheduleSceneShot(220);
    }

    async function adoptSceneResult() {
      if (!sceneResult) return;
      const blob = sceneResult, blobId = uid(), childId = uid();
      await task(async () => {
        const nextDoc = await store.change(current => {
          const parent = current.assets[id];
          if (!parent) return;
          const time = Date.now();
          const front = parent.design?.views?.front;
          if (front) front.renderBase = { blobId, parts: structuredClone(parent.draft?.parts || []), revision: parent.draft?.revision || uid() };
          parent.updatedAt = time;
          const child = structuredClone(parent);
          Object.assign(child, {
            id: childId, name: parent.name + ' · 实时场景', ...childPosition(current, parent, 0), createdAt: time, adopted: true,
            layers: [{ id: uid(), kind: 'image', name: '采用的实时场景', blobId, opacity: 1, visible: true }]
          });
          current.assets[childId] = child;
        }, [{ id: blobId, blob }]);
        setDoc(nextDoc);
        setSceneStatus('已采用实时场景并保存为新版本。');
        show('已采用实时场景并保存版本。');
      });
    }

    async function sendSceneToRender() {
      if (!sceneResult) return;
      const blob = sceneResult, blobId = uid();
      await task(async () => {
        const nextDoc = await store.change(current => {
          const target = current.assets[id];
          if (!target) return;
          target.layers ||= [];
          const existingIdx = target.layers.findIndex(l => l.kind === 'image' && l.fromRefine);
          const layer = { id: uid(), name: '微调实时场景底图', kind: 'image', blobId, visible: true, opacity: 1, fromRefine: true };
          if (existingIdx >= 0) target.layers.splice(existingIdx, 1, layer);
          else target.layers.push(layer);
          const next = { ...(target.flow || {}), stage: 'render' };
          next.stages = { ...(target.flow?.stages || {}) };
          if (target.draft?.revision) stageBook.capture(next, 'refine', { revision: target.draft.revision });
          target.flow = next;
          target.updatedAt = Date.now();
        }, [{ id: blobId, blob }]);
        setDoc(nextDoc);
        const hrefs = getStepHref();
        if (hrefs?.render) winRef.location.assign(hrefs.render);
      });
    }

    function dispose(persisted = false) {
      clearTimeout(sceneTimer); sceneTimer = 0;
      clearTimeout(scenePromptTimer); scenePromptTimer = 0;
      clearTimeout(sceneStrengthTimer); sceneStrengthTimer = 0;
      clearTimeout(sceneWheelTimer); sceneWheelTimer = 0;
      if (scenePaintRaf) { cancelAnimationFrame(scenePaintRaf); scenePaintRaf = 0; }
      try { sceneAbort?.abort(); } catch {}
      if (!persisted) {
        sceneSessionGen += 1;
        sceneLockBaseline = null;
        clearEphemeralBlock();
        if (scenePreviewUrl) { URL.revokeObjectURL(scenePreviewUrl); scenePreviewUrl = ''; }
        if (sceneSamplingUrl) { URL.revokeObjectURL(sceneSamplingUrl); sceneSamplingUrl = ''; }
        for (const url of sceneItemUrls.values()) URL.revokeObjectURL(url);
        sceneItemUrls.clear();
        sceneItemPending.clear();
        sceneApi()?.clearPreparedCache?.();
      }
    }

    function buildControls() {
      const api = sceneApi();
      if (!api || !docRef) return;
      const fill = (host, items, key, pick) => {
        if (!host) return;
        host.replaceChildren(...items.map(item => {
          const button = docRef.createElement('button');
          button.type = 'button';
          button.textContent = item.label;
          button.dataset[key] = item.id;
          button.setAttribute('aria-pressed', 'false');
          button.addEventListener('click', () => void pick(item));
          return button;
        }));
      };
      fill(byId('scenePresets'), api.sampleScenes, 'preset', async item => {
        await writeScene(scene => {
          scene.backdrop = item.backdrop;
          scene.blocks = item.blocks.map((block, index) => ({ id: 'scene-block-' + index, ...block }));
          scene.scene = item.id;
        });
        syncControls();
        await paintScene();
        scheduleSceneShot();
      });
      fill(byId('sceneLightings'), api.lightingPresets, 'lighting', async item => {
        await writeScene(scene => { scene.lighting = item.id; });
        syncControls();
        scheduleSceneShot();
      });
      fill(byId('sceneMaterials'), api.materialTags, 'material', async item => {
        const scene = sceneOf();
        const next = scene?.material === item.id ? '' : item.id;
        await writeScene(s => { s.material = next; });
        syncControls();
        scheduleSceneShot();
      });
      const swatchHost = byId('sceneSwatches');
      if (swatchHost) {
        swatchHost.replaceChildren(...SCENE_SWATCHES.map(hex => {
          const btn = docRef.createElement('button');
          btn.type = 'button';
          btn.className = 'scene-swatch';
          btn.dataset.color = hex;
          btn.style.background = hex;
          btn.title = hex;
          btn.setAttribute('aria-label', '选择颜色 ' + hex);
          btn.setAttribute('aria-pressed', String(hex === sceneBrush.color));
          btn.addEventListener('click', () => {
            sceneBrush.color = hex;
            if (sceneTool === 'select' || sceneTool === 'erase') setSceneTool('brush');
            syncBrushUi();
          });
          return btn;
        }));
      }
      for (const btn of qAll('[data-scene-tool]')) {
        btn.addEventListener('click', () => setSceneTool(btn.dataset.sceneTool));
      }
      for (const btn of qAll('[data-paint-layer]')) {
        btn.addEventListener('click', () => {
          sceneBrush.layer = btn.dataset.paintLayer === 'back' ? 'back' : 'front';
          syncBrushUi();
        });
      }
      byId('sceneBrushPopBtn')?.addEventListener('click', () => {
        const pop = byId('sceneBrushPop');
        if (!pop) return;
        pop.hidden = !pop.hidden;
        byId('sceneBrushPopBtn').setAttribute('aria-expanded', String(!pop.hidden));
      });
      byId('sceneBrushColor')?.addEventListener('input', event => {
        sceneBrush.color = event.target.value;
        if (sceneTool !== 'brush') setSceneTool('brush');
        syncBrushUi();
      });
      byId('sceneBrushOpacity')?.addEventListener('input', event => {
        sceneBrush.opacity = Math.min(1, Math.max(.15, Number(event.target.value) / 100));
        syncBrushUi();
      });
      byId('sceneBrushSize')?.addEventListener('input', event => {
        sceneBrush.size = Math.min(140, Math.max(6, Number(event.target.value)));
        syncBrushUi();
      });
      byId('sceneLayer')?.addEventListener('pointerdown', event => {
        if (event.target === byId('sceneLayer')) setSceneSelection(null);
      });
      bindScenePaintCanvas();
      byId('sceneToggle')?.addEventListener('click', () => {
        setOpen(!sceneOpen);
        if (!sceneOpen) return;
        if (!sceneOf()?.product && (parts().length || sceneProductSource())) void placeSceneProduct();
        else if (sceneHasContent(sceneOf())) scheduleSceneShot();
      });
      byId('sceneUseMold')?.addEventListener('click', () => void placeSceneProduct('auto'));
      byId('sceneUseMoldInPanel')?.addEventListener('click', () => void placeSceneProduct('clay'));
      byId('sceneDockProduct')?.addEventListener('click', () => void placeSceneProduct('product'));
      byId('sceneEmptyBrush')?.addEventListener('click', () => {
        setSceneTool('brush');
        const empty = byId('sceneEmpty');
        if (empty) empty.hidden = true;
      });
      const triggerPropUpload = () => byId('scenePropFile')?.click();
      byId('sceneDockPropBtn')?.addEventListener('click', triggerPropUpload);
      byId('sceneEmptyProp')?.addEventListener('click', triggerPropUpload);
      byId('scenePropFile')?.addEventListener('change', async event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) await importScenePropFile(file);
      });
      const addSceneBlock = async () => {
        const newId = 'scene-block-' + Date.now().toString(36);
        await writeScene(scene => {
          scene.blocks.push({ id: newId, color: sceneBrush.color || '#c9bda8', x: .12, y: .74, w: .76, h: .14 });
        });
        setSceneTool('select');
        setSceneSelection({ kind: 'block', id: newId });
        await paintScene();
        scheduleSceneShot();
      };
      byId('sceneAddBlock')?.addEventListener('click', () => void addSceneBlock());
      byId('sceneDockBlock')?.addEventListener('click', () => void addSceneBlock());
      const undoSceneStroke = async () => {
        const scene = sceneOf();
        if (!scene?.strokes?.length) return;
        await writeScene(s => { s.strokes = s.strokes.slice(0, -1); });
        await paintScene();
        scheduleSceneShot(220);
      };
      byId('sceneDockUndo')?.addEventListener('click', () => void undoSceneStroke());
      byId('sceneDockClear')?.addEventListener('click', async () => {
        if (!sceneOf()?.strokes?.length) return;
        await writeScene(s => { s.strokes = []; });
        await paintScene();
        scheduleSceneShot(220);
      });
      byId('sceneShot')?.addEventListener('click', () => void shotScene(false, { force: true }));
      byId('sceneDockShot')?.addEventListener('click', () => void shotScene(false, { force: true }));
      byId('scenePreviewRetry')?.addEventListener('click', () => void shotScene(true, { force: true }));
      const toggleSceneLive = checked => {
        const liveEl = byId('sceneLive');
        if (liveEl) liveEl.checked = checked;
        const dockLive = byId('sceneDockLive');
        if (dockLive) dockLive.checked = checked;
        if (checked) scheduleSceneShot(160);
        else { clearTimeout(sceneTimer); if (scenePending === true) scenePending = null; }
      };
      byId('sceneLive')?.addEventListener('change', event => toggleSceneLive(event.target.checked));
      byId('sceneDockLive')?.addEventListener('change', event => toggleSceneLive(event.target.checked));
      const rerollSeed = async () => {
        await flushScenePendingEdits();
        await writeScene(scene => { scene.seed = Math.floor(Math.random() * 1e9); });
        sceneLastRenderedSig = '';
        setSceneStatus('已换种子，重新出图…');
        void shotScene(false, { force: true });
      };
      byId('sceneSeed')?.addEventListener('click', () => void rerollSeed());
      byId('sceneDockSeed')?.addEventListener('click', () => void rerollSeed());
      byId('sceneStrength')?.addEventListener('input', event => {
        const pct = Math.min(90, Math.max(35, Number(event.target.value) || 68));
        const out = byId('sceneStrengthVal');
        if (out) out.textContent = pct + '%';
        scenePendingStrength = pct / 100;
        clearTimeout(sceneStrengthTimer);
        sceneStrengthTimer = setTimeout(async () => {
          await flushScenePendingEdits();
          scheduleSceneShot(200);
        }, 220);
      });
      for (const btn of qAll('#sceneTier [data-scene-tier]')) {
        btn.addEventListener('click', () => {
          sceneTier = btn.dataset.sceneTier || 'speed';
          syncControls();
          scheduleSceneShot(160);
        });
      }
      byId('sceneBackdropInput')?.addEventListener('change', async event => {
        await flushScenePendingEdits();
        await writeScene(scene => { scene.backdrop = event.target.value; });
        await paintScene();
        scheduleSceneShot();
      });
      const handlePromptInput = (value, sourceEl) => {
        const promptEl = byId('scenePrompt');
        if (promptEl && sourceEl !== promptEl) promptEl.value = value;
        const dockPrompt = byId('sceneDockPrompt');
        if (dockPrompt && sourceEl !== dockPrompt) dockPrompt.value = value;
        scenePendingPrompt = value;
        clearTimeout(scenePromptTimer);
        clearTimeout(sceneTimer); sceneRevision += 1;
        if (scenePending !== false) scenePending = null;
        if (sceneResult) setScenePreviewState('stale', '环境描述已更新 · 准备渲染');
        scenePromptTimer = setTimeout(async () => {
          await flushScenePendingEdits();
          scheduleSceneShot(180);
        }, 360);
      };
      byId('scenePrompt')?.addEventListener('input', event => handlePromptInput(event.target.value, event.target));
      byId('sceneDockPrompt')?.addEventListener('input', event => handlePromptInput(event.target.value, event.target));
      byId('sceneDockPrompt')?.addEventListener('keydown', async event => {
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          scenePendingPrompt = event.target.value;
          await flushScenePendingEdits();
          void shotScene(true, { force: true });
        }
      });
      byId('sceneAdopt')?.addEventListener('click', () => void adoptSceneResult());
      byId('sceneDockAdopt')?.addEventListener('click', () => void adoptSceneResult());
      byId('sceneToRender')?.addEventListener('click', () => void sendSceneToRender());
      winRef?.addEventListener?.('resize', () => { if (sceneOpen) void paintScene(); });
      winRef?.addEventListener?.('keydown', event => {
        if (!sceneOpen) return;
        const tag = docRef?.activeElement?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
          event.preventDefault();
          void undoSceneStroke();
          return;
        }
        if ((event.key === 'Delete' || event.key === 'Backspace') && sceneSelected) {
          event.preventDefault();
          void removeSceneItem(sceneSelected.kind, sceneSelected.id);
          return;
        }
        if (event.key === 'v' || event.key === 'V') setSceneTool('select');
        else if (event.key === 'b' || event.key === 'B') setSceneTool('brush');
        else if (event.key === 'e' || event.key === 'E') setSceneTool('erase');
        else if (event.key === '[') { sceneBrush.size = Math.max(6, sceneBrush.size - 6); syncBrushUi(); }
        else if (event.key === ']') { sceneBrush.size = Math.min(140, sceneBrush.size + 6); syncBrushUi(); }
      });
      setSceneTool('select');
    }

    buildControls();

    return {
      isOpen: () => sceneOpen,
      setOpen,
      syncControls,
      syncFromParts: syncSceneBlockFromParts,
      hasResult: () => !!sceneResult,
      dispose,
      setTool: setSceneTool,
      getTool: () => sceneTool
    };
  }

  createShapeSceneController.create = createShapeSceneController;
  createShapeSceneController.orbitToDegrees = orbitToDegrees;
  createShapeSceneController.orbitToRenderAngles = orbitToRenderAngles;
  createShapeSceneController.SCENE_SWATCHES = SCENE_SWATCHES;
  createShapeSceneController.SCENE_URL_CACHE_LIMIT = SCENE_URL_CACHE_LIMIT;

  return createShapeSceneController;
});
