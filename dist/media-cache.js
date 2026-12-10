// 有界 ObjectURL LRU 缓存：防止长会话下缩略图/媒体 blob URL 持续累积，支持淘汰自动 revoke 与页面卸载清理。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.WuyingMediaCache = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  function createUrlCache({ maxEntries = 80, revoke } = {}) {
    const limit = Math.max(4, Math.floor(Number(maxEntries) || 80));
    const revokeFn = typeof revoke === 'function'
      ? revoke
      : url => { if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url); };
    const map = new Map();
    let hits = 0, misses = 0, evictions = 0;

    function touch(key, entry) {
      map.delete(key);
      map.set(key, entry);
    }

    function revokeBlobUrl(url) {
      if (typeof url === 'string' && url.startsWith('blob:')) {
        try { revokeFn(url); } catch {}
      }
    }

    function evictIfNeeded() {
      if (map.size <= limit) return;
      for (const [key, entry] of map) {
        if (map.size <= limit) break;
        if (entry.pinned > 0) continue;
        map.delete(key);
        evictions += 1;
        revokeBlobUrl(entry.url);
      }
    }

    function get(key, loader) {
      if (!key) return Promise.resolve(null);
      const existing = map.get(key);
      if (existing) {
        hits += 1;
        touch(key, existing);
        return existing.promise;
      }
      misses += 1;
      const entry = { promise: null, url: null, pinned: 0 };
      entry.promise = Promise.resolve().then(() => loader(key)).then(url => {
        if (typeof url === 'string' && url) {
          if (map.get(key) === entry) {
            entry.url = url;
          } else {
            revokeBlobUrl(url);
          }
          return url;
        }
        if (map.get(key) === entry) map.delete(key);
        return null;
      }).catch(() => {
        if (map.get(key) === entry) map.delete(key);
        return null;
      });
      map.set(key, entry);
      evictIfNeeded();
      return entry.promise;
    }

    function pin(key) {
      const entry = map.get(key);
      if (entry) entry.pinned += 1;
    }

    function unpin(key) {
      const entry = map.get(key);
      if (entry && entry.pinned > 0) entry.pinned -= 1;
    }

    function drop(key) {
      const entry = map.get(key);
      if (!entry) return false;
      map.delete(key);
      revokeBlobUrl(entry.url);
      return true;
    }

    function clear() {
      for (const entry of map.values()) revokeBlobUrl(entry.url);
      map.clear();
    }

    function stats() {
      return { size: map.size, maxEntries: limit, hits, misses, evictions };
    }

    return { get, pin, unpin, drop, clear, stats };
  }

  const STAGE_VIEW_PREFIX = 'wuying-stage-view-v1:';

  function saveStageViewState(key, patch, storage) {
    if (!key || !patch || typeof patch !== 'object') return null;
    const store = storage || (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
    if (!store) return null;
    try {
      const prev = loadStageViewState(key, store) || {};
      const next = { ...prev, ...patch, updatedAt: Date.now() };
      store.setItem(STAGE_VIEW_PREFIX + key, JSON.stringify(next));
      return next;
    } catch {
      return null;
    }
  }

  function loadStageViewState(key, storage) {
    if (!key) return null;
    const store = storage || (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
    if (!store) return null;
    try {
      const raw = store.getItem(STAGE_VIEW_PREFIX + key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  return { createUrlCache, saveStageViewState, loadStageViewState };
});
