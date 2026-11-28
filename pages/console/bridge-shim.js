/* bridge-shim.js — 子页（studio / album）内的 AstrBot Bridge 替身。
 *
 * 为什么需要它：宿主的 plugin_page_bridge.js 用 window.parent.postMessage 与
 * 「直接父窗口」通信，并在收消息时校验 event.source === window.parent。
 * 子页被壳页面（pages/console）内嵌后，它的 window.parent 是壳而不是宿主面板，
 * 真 SDK 的请求会发到壳上、无人应答。这里把同一套形状的 SDK 挂到子页上，
 * 请求走「子页 → 壳 → 宿主」的两跳中继。
 *
 * 消息协议（channel = "nai-console-bridge"）：
 *   子页 → 壳
 *     { channel, kind: "ready" }
 *     { channel, kind: "request", requestId, action: "api:get",  endpoint, params }
 *     { channel, kind: "request", requestId, action: "api:post", endpoint, body }
 *   壳 → 子页
 *     { channel, kind: "response", requestId, ok: true,  data }
 *     { channel, kind: "response", requestId, ok: false, error }
 *     { channel, kind: "context", context }
 *
 * 与真 SDK 的差异：不支持 upload / download / subscribeSSE（studio、album 未使用）。
 * 不加请求超时：生图接口可能超过一分钟，真 SDK 本身也没有超时。
 */
(function attachConsoleBridgeShim() {
  "use strict";

  if (window.__NAI_CONSOLE_SHIM__) return;
  window.__NAI_CONSOLE_SHIM__ = true;

  const CHANNEL = "nai-console-bridge";
  const SELF_ORIGIN = window.location.origin;
  const pending = new Map();
  const contextHandlers = new Set();
  let requestCounter = 0;
  let context = null;
  let resolveReady = null;

  const readyPromise = new Promise((resolve) => {
    resolveReady = resolve;
  });

  // srcdoc / sandbox 下 origin 是 "null"，此时只能用 "*" 作为 targetOrigin；
  // 接收方向的可信度靠 event.source === window.parent 这条引用比对保证。
  function targetOrigin() {
    return SELF_ORIGIN && SELF_ORIGIN !== "null" ? SELF_ORIGIN : "*";
  }

  function send(kind, payload) {
    window.parent.postMessage(
      {
        channel: CHANNEL,
        kind,
        ...(payload || {}),
      },
      targetOrigin(),
    );
  }

  function makeRequest(action, payload) {
    return new Promise((resolve, reject) => {
      requestCounter += 1;
      const requestId = `shim_req_${requestCounter}`;
      pending.set(requestId, { resolve, reject });
      send("request", { requestId, action, ...(payload || {}) });
    });
  }

  function getByPath(source, key) {
    if (!source || typeof source !== "object" || !key) return undefined;
    return String(key)
      .split(".")
      .reduce((current, part) => {
        if (!current || typeof current !== "object" || !(part in current)) {
          return undefined;
        }
        return current[part];
      }, source);
  }

  function translate(key, fallback) {
    const locale = context && context.locale;
    const messages = context && context.i18n;
    const locales = [locale, "zh-CN", "en-US"].filter(Boolean);
    let value;
    for (const candidate of locales) {
      value = getByPath(messages && messages[candidate], key);
      if (value !== undefined && value !== null) break;
    }
    if (value === undefined || value === null) return fallback || "";
    return typeof value === "string" ? value : String(value);
  }

  function applyContext(nextContext) {
    if (!nextContext || typeof nextContext !== "object") return;
    context = { ...(context || {}), ...nextContext };
    if (resolveReady) {
      resolveReady(context);
      resolveReady = null;
    }
    contextHandlers.forEach((handler) => {
      try {
        handler(context);
      } catch (error) {
        console.error("NAI console shim context handler failed:", error);
      }
    });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    if (event.origin !== "null" && event.origin !== SELF_ORIGIN) return;

    const message = event.data;
    if (!message || message.channel !== CHANNEL) return;

    if (message.kind === "context") {
      applyContext(message.context);
      return;
    }

    if (message.kind === "response") {
      const entry = pending.get(message.requestId);
      if (!entry) return;
      pending.delete(message.requestId);
      if (message.ok) entry.resolve(message.data);
      else entry.reject(new Error(message.error || "插件页请求失败"));
    }
  });

  const api = {
    ready() {
      // 子页的请求不依赖 context，ready 立即兑现；context 到达后再广播给 onContext。
      if (resolveReady) {
        resolveReady(context);
        resolveReady = null;
      }
      return readyPromise;
    },
    getContext() {
      return context;
    },
    getLocale() {
      return (context && context.locale) || "zh-CN";
    },
    getI18n() {
      return (context && context.i18n) || {};
    },
    t(key, fallback) {
      return translate(key, fallback);
    },
    onContext(handler) {
      if (typeof handler !== "function") return () => {};
      contextHandlers.add(handler);
      if (context) handler(context);
      return () => {
        contextHandlers.delete(handler);
      };
    },
    __setInitialContext(nextContext) {
      applyContext(nextContext);
    },
    apiGet(endpoint, params) {
      return makeRequest("api:get", { endpoint, params: params || {} });
    },
    apiPost(endpoint, body) {
      return makeRequest("api:post", { endpoint, body: body || {} });
    },
  };

  // 用访问器占住这两个名字：宿主会往子页 HTML 里注入真 SDK，它落地时会把
  // window.AstrBotPluginView / AstrBotPluginPage 直接赋值 —— 那是寄给壳的
  // 请求通道，在子 iframe 里没人应答，必须让赋值落空、保留 shim。
  function install(name) {
    try {
      Object.defineProperty(window, name, {
        configurable: false,
        enumerable: false,
        get() {
          return api;
        },
        set() {
          /* 忽略宿主注入的真 SDK */
        },
      });
    } catch (error) {
      window[name] = api;
    }
  }

  install("AstrBotPluginView");
  install("AstrBotPluginPage");

  send("ready");
})();
