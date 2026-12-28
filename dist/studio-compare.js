// P2 并排对比控制器：支持多候选同步缩放/拖拽平移，以及源图/候选一键 A/B 拉帘叠图对比。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.WuyingStudioCompare = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  function clampZoom(scale) {
    const n = Number(scale);
    if (!Number.isFinite(n)) return 1;
    return Math.round(Math.min(4, Math.max(1, n)) * 100) / 100;
  }

  function clampPan(tx, ty, scale) {
    const s = clampZoom(scale);
    if (s <= 1.001) return { tx: 0, ty: 0 };
    const maxShift = (s - 1) * 50;
    const clampAxis = v => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.round(Math.min(maxShift, Math.max(-maxShift, n)) * 10) / 10 : 0;
    };
    return { tx: clampAxis(tx), ty: clampAxis(ty) };
  }

  function clampSplit(pct) {
    const n = Number(pct);
    return Number.isFinite(n) ? Math.round(Math.min(95, Math.max(5, n))) : 50;
  }

  function pickSplitPair(job, selectedOutputId) {
    const outputs = (job?.outputs || []).filter(out => !out.removedFromResults && out.blobId);
    if (!outputs.length) return null;
    const chosen = outputs.find(out => out.id === selectedOutputId) || outputs[0];
    if (job.inputBlobId) {
      return {
        beforeBlobId: job.inputBlobId,
        beforeLabel: '源图',
        afterBlobId: chosen.blobId,
        afterLabel: chosen.name || '候选'
      };
    }
    if (outputs.length < 2) return null;
    const other = outputs.find(out => out.id !== chosen.id) || outputs[0];
    return {
      beforeBlobId: other.blobId,
      beforeLabel: other.name || '候选 1',
      afterBlobId: chosen.blobId,
      afterLabel: chosen.name || '候选 2'
    };
  }

  function createController({
    $, element, control, thumb, status, kinds, getDoc, getPicked, onApplyState
  }) {
    const state = {
      jobId: undefined,
      outputId: undefined,
      zoom: 1,
      tx: 0,
      ty: 0,
      splitMode: false,
      splitPos: 50
    };

    function applyTransform() {
      const dialog = $('#studioCompare');
      if (!dialog) return;
      dialog.style.setProperty('--cmp-scale', String(state.zoom));
      dialog.style.setProperty('--cmp-tx', state.tx + '%');
      dialog.style.setProperty('--cmp-ty', state.ty + '%');
      dialog.dataset.zoomed = String(state.zoom > 1.01);
      const label = $('#studioCompareZoomValue');
      if (label) label.textContent = Math.round(state.zoom * 100) + '%';
      const reset = $('#studioCompareReset');
      if (reset) reset.disabled = state.zoom <= 1.01 && state.tx === 0 && state.ty === 0;
    }

    function applySplitPos(pct) {
      state.splitPos = clampSplit(pct);
      const splitStage = $('#studioCompareSplit');
      const line = $('#studioCompareSplitLine');
      if (splitStage) splitStage.style.setProperty('--cmp-split', state.splitPos + '%');
      if (line) line.setAttribute('aria-valuenow', String(state.splitPos));
    }

    function setZoom(nextZoom) {
      state.zoom = clampZoom(nextZoom);
      const pan = clampPan(state.tx, state.ty, state.zoom);
      state.tx = pan.tx;
      state.ty = pan.ty;
      applyTransform();
    }

    function resetView() {
      state.zoom = 1;
      state.tx = 0;
      state.ty = 0;
      applyTransform();
    }

    function currentJob() {
      const doc = getDoc();
      const original = doc?.jobs?.[state.jobId];
      if (!original) return null;
      return { ...original, outputs: original.outputs.filter(out => !out.removedFromResults) };
    }

    function choice() {
      const job = currentJob();
      return job && job.outputs.find(output => output.id === state.outputId);
    }

    function renderSplit(job) {
      const splitHost = $('#studioCompareSplit');
      const grid = $('#studioCompareGrid');
      const toggleBtn = $('#studioCompareSplitToggle');
      const pair = pickSplitPair(job, state.outputId);
      if (toggleBtn) {
        toggleBtn.disabled = !pair;
        toggleBtn.setAttribute('aria-pressed', String(state.splitMode && !!pair));
        toggleBtn.textContent = state.splitMode && pair ? '返回网格' : 'A/B 拉帘';
      }
      if (!splitHost) return;
      const showSplit = !!(state.splitMode && pair);
      splitHost.hidden = !showSplit;
      grid.hidden = showSplit;
      if (!showSplit) return;
      const beforeWrap = $('#studioCompareBefore');
      const afterWrap = $('#studioCompareAfter');
      if (beforeWrap) beforeWrap.replaceChildren(thumb(pair.beforeBlobId, 'compare-split-img'));
      if (afterWrap) afterWrap.replaceChildren(thumb(pair.afterBlobId, 'compare-split-img'));
      const beforeTag = $('#studioCompareBeforeTag');
      const afterTag = $('#studioCompareAfterTag');
      if (beforeTag) beforeTag.textContent = pair.beforeLabel;
      if (afterTag) afterTag.textContent = pair.afterLabel;
      applySplitPos(state.splitPos);
    }

    function render() {
      const doc = getDoc();
      const job = currentJob();
      const grid = $('#studioCompareGrid');
      grid.replaceChildren();
      if (!job) return;
      $('#studioCompareMeta').textContent = (kinds[job.kind] || '生成') + ' · ' + job.outputs.length + ' 个候选';
      if (job.inputBlobId) {
        const source = element('figure', 'compare-cell is-source');
        source.append(thumb(job.inputBlobId, ''), element('figcaption', '', '源图'));
        grid.append(source);
      }
      for (const [index, output] of job.outputs.entries()) {
        const name = output.name || '候选 ' + (index + 1);
        const cell = control('选择 ' + name, 'compare-cell', () => {
          state.outputId = output.id;
          render();
        });
        cell.dataset.outputId = output.id;
        cell.setAttribute('aria-pressed', String(state.outputId === output.id));
        if (output.blobId) cell.append(thumb(output.blobId, ''));
        cell.append(element('span', 'compare-name', name));
        grid.append(cell);
      }
      renderSplit(job);
      applyTransform();
      const chosen = job.outputs.find(output => output.id === state.outputId);
      const onBoard = !!(chosen && doc.assets[chosen.id]);
      $('#studioCompareApply').disabled = !chosen?.blobId;
      $('#studioComparePromote').disabled = !chosen || onBoard;
      $('#studioComparePromote').textContent = onBoard ? '已在项目画布' : '放到项目画布';
      if (!chosen) status($('#studioCompareStatus'), '点选一张候选，再采用或放到项目画布。');
      onApplyState?.(chosen, job);
    }

    function open(jobId,outputId) {
      const doc = getDoc();
      const job = doc?.jobs?.[jobId];
      if (!job?.outputs?.length) return;
      const picked = getPicked?.();
      state.jobId = jobId;
      state.outputId = job.outputs.some(item=>item.id===outputId && item.blobId && !item.removedFromResults)
        ? outputId : picked?.jobId === jobId ? picked.outputId : undefined;
      state.splitMode = false;
      state.splitPos = 50;
      resetView();
      render();
      const dialog = $('#studioCompare');
      if (!dialog.open) dialog.showModal();
    }

    function toggleSplit() {
      const job = currentJob();
      if (!pickSplitPair(job, state.outputId)) return;
      state.splitMode = !state.splitMode;
      render();
    }

    function bindEvents() {
      $('#studioCompareZoomOut')?.addEventListener('click', () => setZoom(state.zoom - 0.5));
      $('#studioCompareZoomIn')?.addEventListener('click', () => setZoom(state.zoom + 0.5));
      $('#studioCompareReset')?.addEventListener('click', () => resetView());
      $('#studioCompareSplitToggle')?.addEventListener('click', () => toggleSplit());

      const dialog = $('#studioCompare');
      const wheelHandler = event => {
        if (!dialog?.open) return;
        const target = event.target?.closest?.('#studioCompareGrid, #studioCompareSplit');
        if (!target) return;
        if (!event.ctrlKey && !event.metaKey && state.zoom <= 1.01 && event.deltaY > 0) return;
        event.preventDefault();
        const delta = event.deltaY < 0 ? 0.25 : -0.25;
        setZoom(state.zoom + delta);
      };
      dialog?.addEventListener('wheel', wheelHandler, { passive: false });

      let panDrag = null;
      const onPointerDown = event => {
        if (event.button !== 0 || state.zoom <= 1.01) return;
        const host = event.target?.closest?.('.compare-cell, #studioCompareSplit');
        if (!host || event.target?.closest?.('#studioCompareSplitLine')) return;
        panDrag = { x: event.clientX, y: event.clientY, tx: state.tx, ty: state.ty, rect: host.getBoundingClientRect() };
      };
      const onPointerMove = event => {
        if (!panDrag) return;
        const w = Math.max(100, panDrag.rect.width);
        const h = Math.max(100, panDrag.rect.height);
        const pan = clampPan(
          panDrag.tx + ((event.clientX - panDrag.x) / w) * 100,
          panDrag.ty + ((event.clientY - panDrag.y) / h) * 100,
          state.zoom
        );
        state.tx = pan.tx;
        state.ty = pan.ty;
        applyTransform();
      };
      const endPan = () => { panDrag = null; };
      dialog?.addEventListener('pointerdown', onPointerDown);
      dialog?.addEventListener('pointermove', onPointerMove);
      dialog?.addEventListener('pointerup', endPan);
      dialog?.addEventListener('pointercancel', endPan);

      const splitLine = $('#studioCompareSplitLine');
      const splitStage = $('#studioCompareSplit');
      if (splitLine && splitStage) {
        let draggingSplit = false;
        const moveSplit = clientX => {
          const rect = splitStage.getBoundingClientRect();
          if (rect.width < 10) return;
          applySplitPos(((clientX - rect.left) / rect.width) * 100);
        };
        splitLine.addEventListener('pointerdown', event => {
          if (event.button !== 0) return;
          event.preventDefault();
          draggingSplit = true;
          try { splitLine.setPointerCapture(event.pointerId); } catch {}
          moveSplit(event.clientX);
        });
        splitLine.addEventListener('pointermove', event => {
          if (draggingSplit) moveSplit(event.clientX);
        });
        const stopSplit = event => {
          if (!draggingSplit) return;
          draggingSplit = false;
          try { if (splitLine.hasPointerCapture?.(event.pointerId)) splitLine.releasePointerCapture(event.pointerId); } catch {}
        };
        splitLine.addEventListener('pointerup', stopSplit);
        splitLine.addEventListener('pointercancel', stopSplit);
        splitLine.addEventListener('keydown', event => {
          if (event.key === 'ArrowLeft') { event.preventDefault(); applySplitPos(state.splitPos - 5); }
          else if (event.key === 'ArrowRight') { event.preventDefault(); applySplitPos(state.splitPos + 5); }
        });
      }
    }

    bindEvents();
    return { open, render, choice, setZoom, resetView, toggleSplit, state };
  }

  return { clampZoom, clampPan, clampSplit, pickSplitPair, createController };
});
