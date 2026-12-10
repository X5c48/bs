// P2 离线重计算 Web Worker：把矢量化拆件与 3D 充气网格构建移出 UI 主线程，避免 1024×768 像素扫描掉帧。
'use strict';

if (typeof importScripts === 'function') {
  try {
    importScripts('./sketch-rules.js', './vectorize.js', './inflate-mesh.js');
  } catch (error) {
    self.postMessage({ id: 0, ok: false, error: 'Worker 脚本载入失败：' + (error?.message || String(error)) });
  }
}

function handleComputeTask(task, payload, env) {
  const scope = env || (typeof self !== 'undefined' ? self : globalThis);
  if (task === 'detectFromImage') {
    const vec = scope.WuyingVectorize;
    if (!vec?.detectFromImage) throw new Error('Worker 缺少 WuyingVectorize.detectFromImage。');
    const rgba = new Uint8ClampedArray(payload.buffer);
    return { result: vec.detectFromImage(rgba, payload.width, payload.height, payload.options || {}), transfers: [] };
  }
  if (task === 'inflateBuild') {
    const inf = scope.WuyingInflate;
    if (!inf?.build) throw new Error('Worker 缺少 WuyingInflate.build。');
    const rgba = new Uint8ClampedArray(payload.buffer);
    const built = inf.build(rgba, payload.width, payload.height, payload.options || {});
    const closed = typeof inf.isClosed === 'function' ? inf.isClosed(built.indices) : undefined;
    const transfers = [];
    if (built.positions?.buffer) transfers.push(built.positions.buffer);
    if (built.uvs?.buffer) transfers.push(built.uvs.buffer);
    if (built.indices?.buffer) transfers.push(built.indices.buffer);
    return { result: { ...built, closed }, transfers };
  }
  throw new Error('未知计算任务：' + String(task));
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function' && typeof window === 'undefined') {
  self.onmessage = event => {
    const { id, task, payload } = event.data || {};
    if (!id) return;
    try {
      const { result, transfers } = handleComputeTask(task, payload, self);
      self.postMessage({ id, ok: true, result }, transfers);
    } catch (error) {
      self.postMessage({ id, ok: false, error: error?.message || String(error) });
    }
  };
}

if (typeof module === 'object' && module.exports) {
  module.exports = { handleComputeTask };
}
