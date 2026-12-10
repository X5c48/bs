// P2 异步重计算客户端：优先调度 compute-worker.js（Transferable 零阻塞），不可用或失败时自动回退主线程。
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.WuyingCompute = api;
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  function createComputeClient({
    workerUrl = 'compute-worker.js',
    WorkerCtor,
    fallbackVectorize,
    fallbackInflate,
    timeoutMs = 30000
  } = {}) {
    let worker = null;
    let workerBroken = false;
    let seq = 0;
    const inflight = new Map();
    let workerRuns = 0, fallbackRuns = 0;

    function resolveWorkerCtor() {
      if (WorkerCtor !== undefined) return WorkerCtor;
      if (typeof root?.location?.protocol === 'string' && root.location.protocol === 'file:') return null;
      return typeof root?.Worker === 'function' ? root.Worker : null;
    }

    function teardown(reason) {
      if (worker) {
        try { worker.terminate(); } catch {}
        worker = null;
      }
      for (const item of inflight.values()) {
        clearTimeout(item.timer);
        item.reject(new Error(reason || '计算 Worker 已中止。'));
      }
      inflight.clear();
    }

    function ensureWorker() {
      if (workerBroken) return null;
      if (worker) return worker;
      const Ctor = resolveWorkerCtor();
      if (!Ctor) return null;
      try {
        const w = new Ctor(workerUrl);
        w.onmessage = event => {
          const msg = event?.data;
          if (!msg) return;
          if (msg.id === 0 && !msg.ok) {
            workerBroken = true;
            teardown(msg.error);
            return;
          }
          const pending = inflight.get(msg.id);
          if (!pending) return;
          inflight.delete(msg.id);
          clearTimeout(pending.timer);
          if (msg.ok) pending.resolve(msg.result);
          else pending.reject(new Error(msg.error || 'Worker 计算失败。'), true);
        };
        w.onerror = () => {
          workerBroken = true;
          teardown('Worker 运行异常，已切换主线程降级。');
        };
        worker = w;
        return worker;
      } catch {
        workerBroken = true;
        return null;
      }
    }

    function dispatch(task, rgba, width, height, options, fallbackFn) {
      const w = ensureWorker();
      if (!w) {
        fallbackRuns += 1;
        return Promise.resolve().then(() => fallbackFn());
      }
      return new Promise((resolve, reject) => {
        const id = ++seq;
        const copy = new Uint8ClampedArray(rgba);
        const timer = setTimeout(() => {
          inflight.delete(id);
          workerBroken = true;
          teardown('Worker 计算超时。');
          fallbackRuns += 1;
          Promise.resolve().then(() => fallbackFn()).then(resolve, reject);
        }, timeoutMs);
        inflight.set(id, {
          timer,
          resolve: res => { workerRuns += 1; resolve(res); },
          reject: (error, retry = workerBroken) => {
            if (!retry) { reject(error); return; }
            fallbackRuns += 1;
            Promise.resolve().then(fallbackFn).then(resolve, reject);
          }
        });
        try {
          w.postMessage({ id, task, payload: { buffer: copy.buffer, width, height, options: options || {} } }, [copy.buffer]);
        } catch {
          clearTimeout(timer);
          inflight.delete(id);
          workerBroken = true;
          teardown('Worker 消息传递失败。');
          fallbackRuns += 1;
          Promise.resolve().then(() => fallbackFn()).then(resolve, reject);
        }
      });
    }

    function detectFromImage(rgba, width, height, options = {}) {
      return dispatch('detectFromImage', rgba, width, height, options, () => {
        const vec = fallbackVectorize || root?.WuyingVectorize;
        if (!vec?.detectFromImage) throw new Error('缺少矢量化模块 WuyingVectorize。');
        return vec.detectFromImage(rgba, width, height, options);
      }).catch(error => {
        console.warn('自动拆分未完成', error);
        throw new Error('没能自动拆分当前底图，原稿和部件已保留。可再试一次，或用「描轮廓」手动添加部件。');
      });
    }

    function inflateBuild(rgba, width, height, options = {}) {
      return dispatch('inflateBuild', rgba, width, height, options, () => {
        const inf = fallbackInflate || root?.WuyingInflate;
        if (!inf?.build) throw new Error('缺少 3D 体块模块 WuyingInflate。');
        const built = inf.build(rgba, width, height, options);
        const closed = typeof inf.isClosed === 'function' ? inf.isClosed(built.indices) : undefined;
        return { ...built, closed };
      });
    }

    function dispose() {
      teardown('页面卸载，释放计算 Worker。');
    }

    function stats() {
      return { workerRuns, fallbackRuns, workerActive: !!worker, workerBroken };
    }

    return { detectFromImage, inflateBuild, dispose, stats };
  }

  const shared = createComputeClient();
  if (typeof root?.addEventListener === 'function') {
    root.addEventListener('pagehide', event => { if (!event?.persisted) shared.dispose(); });
  }

  return {
    createComputeClient,
    detectFromImage: shared.detectFromImage,
    inflateBuild: shared.inflateBuild,
    dispose: shared.dispose,
    stats: shared.stats
  };
});
