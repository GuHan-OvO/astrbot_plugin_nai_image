/* api.js — 真实数据通道。
 *
 * 工坊里插件页有两种运行形态，能力不同，必须分开处理：
 *   1) AstrBot 面板内嵌：iframe 带 sandbox（无 allow-same-origin），
 *      cookie / fetch / <img src> 全部不可用，只能走 postMessage bridge。
 *   2) 直接打开 content_path（调试/独立窗口）：同源 + cookie 可用，
 *      bridge 的 apiGet 无人应答，必须走 fetch / <img src>。
 * 两条通道返回同一个 data 形状，上层无感。
 */

// 相册已于 2026-11-29 并入 astrbot_plugin_nai_image：插件名跟随宿主，
// bridge 模式会自动补前缀，这里的常量只用于「直接打开 content_path」的 fetch 兜底。
const PLUGIN = 'astrbot_plugin_nai_image';
const framed = window.parent !== window;
const bridge = window.AstrBotPluginView || null;

export const mode = framed && bridge ? 'bridge' : 'fetch';
export const isFramed = framed;

export class ApiError extends Error {
  constructor(message, { status = 0, name = '' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.endpoint = name;
  }
}

function withTimeout(promise, ms, label) {
  let timer = 0;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new ApiError(`${label} 超时（${ms}ms）`, { name: label })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function unwrap(payload, name) {
  if (!payload || typeof payload !== 'object') return payload;
  if (payload.status === 'error') {
    throw new ApiError(payload.message || '请求失败', { name });
  }
  // bridge 已解包一层 data；fetch 需要自己解
  return Object.prototype.hasOwnProperty.call(payload, 'data') ? payload.data : payload;
}

async function viaBridge(name, { method, body, params }) {
  const endpoint = `api/${name}`;
  const call =
    method === 'GET'
      ? bridge.apiGet(endpoint, params || {})
      : bridge.apiPost(endpoint, body || {});
  try {
    return unwrap(await withTimeout(call, 20000, name), name);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(error?.message || 'bridge 调用失败', { name });
  }
}

async function viaFetch(name, { method, body, params }) {
  const query = params ? `?${new URLSearchParams(params)}` : '';
  const url = `/api/plug/${PLUGIN}/api/${name}${query}`;
  let response;
  try {
    response = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: method === 'GET' ? undefined : { 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(body || {}),
    });
  } catch (error) {
    throw new ApiError(error?.message || '网络请求失败', { name });
  }
  if (response.status === 401 || response.status === 403) {
    throw new ApiError('未登录 AstrBot 面板，无法读取相册数据', { status: response.status, name });
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    throw new ApiError(`响应不是 JSON（HTTP ${response.status}）`, { status: response.status, name });
  }
  if (!response.ok && payload?.status !== 'error') {
    throw new ApiError(payload?.message || `HTTP ${response.status}`, { status: response.status, name });
  }
  return unwrap(payload, name);
}

/** 底层调用：所有接口都过这里，便于统一超时与错误。 */
export function call(name, { method = 'POST', body = null, params = null } = {}) {
  return mode === 'bridge'
    ? viaBridge(name, { method, body, params })
    : viaFetch(name, { method, body, params });
}

/* ── 具体接口（与 docs/API契约.md 一一对应） ─────────────────── */

export const api = {
  list(body) {
    return call('list', { method: 'POST', body });
  },
  sources() {
    return call('sources', { method: 'GET' });
  },
  stats() {
    return call('stats', { method: 'GET' });
  },
  reindex() {
    return call('reindex', { method: 'POST', body: {} });
  },
  nsfw(id, value) {
    return call('nsfw', { method: 'POST', body: { id, value } });
  },
  favorite(id, value) {
    return call('favorite', { method: 'POST', body: { id, value } });
  },
  remove(ids) {
    const list = Array.isArray(ids) ? ids : [ids];
    return call('delete', { method: 'POST', body: { ids: list } });
  },
  restore(ids) {
    const list = Array.isArray(ids) ? ids : [ids];
    return call('restore', { method: 'POST', body: { ids: list } });
  },
  uiStateGet() {
    return call('ui-state', { method: 'GET' });
  },
  uiStateSave(data) {
    return call('ui-state', { method: 'POST', body: data });
  },
  thumbs(ids) {
    return call('thumbs', { method: 'POST', body: { ids } });
  },
  thumbData(id) {
    return call('thumb', { method: 'GET', params: { id, format: 'dataurl' } });
  },
  imageData(id) {
    return call('image', { method: 'GET', params: { id, format: 'dataurl' } });
  },
};

/* 顶格模式下图片可直接用原生 URL（同源 + cookie），无需 data URL */
export function thumbUrl(id) {
  return `/api/plug/${PLUGIN}/api/thumb?id=${encodeURIComponent(id)}`;
}
export function imageUrl(id) {
  return `/api/plug/${PLUGIN}/api/image?id=${encodeURIComponent(id)}`;
}
