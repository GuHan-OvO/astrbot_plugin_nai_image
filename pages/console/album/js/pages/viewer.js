/* pages/viewer.js — 全屏查看器：共享元素转场、原图渐进加载、键盘导航。 */

import { $, esc, fmtBytes, fmtTime, icon, shortModel, codeOf } from '../dom.js';
import * as store from '../store.js';
import { state } from '../store.js';
import { loadFull, cachedFull, prefetchAdjacent, cachedThumb } from '../assets.js';
import { runTransition, sharedSwap, wait } from '../motion.js';
import { toast, anyOverlayOpen } from '../ui.js';

let root = null;
let stage = null;
let figure = null;
let imgEl = null;
let analyzerEl = null;
let sideBody = null;
let topCode = null;
let footEl = null;
let currentId = null;
let direction = 'next';
let loadSeq = 0;

export function initViewer() {
  root = document.getElementById('viewer');
  if (root) return; // 已构造
  root = document.createElement('div');
  root.className = 'viewer';
  root.id = 'viewer';
  root.dataset.side = 'closed';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-label', '资产查看器');
  root.innerHTML = `
    <div class="viewer-stage">
      <div class="viewer-top">
        <span class="code" id="viewer-code">ASSET <b>—</b></span>
        <span class="fill"></span>
        <label class="select is-sm" style="margin-right:6px">
          <span class="lbl">SIZE</span>
          <select id="viewer-fit" aria-label="显示方式">
            <option value="contain">完整</option>
            <option value="cover">铺满</option>
          </select>
        </label>
        <button class="viewer-close" type="button" id="viewer-close" aria-label="关闭查看器（Esc）">
          ${icon('close')}
        </button>
      </div>
      <div class="viewer-figure" id="viewer-figure"></div>
      <button class="viewer-nav is-prev" type="button" id="viewer-prev" aria-label="上一张（←）">
        ${icon('chevron-left')}
      </button>
      <button class="viewer-nav is-next" type="button" id="viewer-next" aria-label="下一张（→）">
        ${icon('chevron-right')}
      </button>
      <div class="viewer-foot" id="viewer-foot"></div>
    </div>
    <aside class="viewer-side" id="viewer-side">
      <div class="viewer-side-head">
        <span class="u-label">Inspector</span>
        <span class="fill"></span>
        <button class="btn is-icon is-quiet is-sm" type="button" id="viewer-side-close"
                aria-label="收起信息面板" data-tip="收起（I）">
          ${icon('chevron-right')}
        </button>
      </div>
      <div class="viewer-side-body" id="viewer-side-body"></div>
      <div class="viewer-side-foot" id="viewer-side-foot"></div>
    </aside>
  `;
  document.body.append(root);

  figure = $('#viewer-figure');
  sideBody = $('#viewer-side-body');
  topCode = $('#viewer-code');
  footEl = $('#viewer-foot');

  imgEl = document.createElement('img');
  imgEl.alt = '';
  imgEl.decoding = 'async';
  imgEl.draggable = false;

  // 分析框：四角定位 + 边刻度 + 真实坐标读数（原点 0,0 + 图片宽高）
  analyzerEl = document.createElement('div');
  analyzerEl.className = 'zmd-analyzer';
  analyzerEl.setAttribute('aria-hidden', 'true');
  analyzerEl.innerHTML = `
    <i class="corner tl"></i><i class="corner tr"></i><i class="corner br"></i><i class="corner bl"></i>
    <i class="edge top"></i><i class="edge bottom"></i><i class="edge left"></i><i class="edge right"></i>
    <i class="ruler-x top"></i><i class="ruler-x bottom"></i><i class="ruler-y left"></i><i class="ruler-y right"></i>
    <span class="coord tl">ORIGIN 0,0</span>
    <span class="coord br">—</span>
    <i class="scan"></i>
  `;
  figure.append(imgEl, analyzerEl);

  $('#viewer-close').addEventListener('click', () => closeViewer());
  $('#viewer-side-close').addEventListener('click', () => {
    root.dataset.side = root.dataset.side === 'open' ? 'closed' : 'open';
  });
  $('#viewer-prev').addEventListener('click', () => step(-1));
  $('#viewer-next').addEventListener('click', () => step(1));
  $('#viewer-fit').addEventListener('change', (event) => {
    imgEl.style.objectFit = event.target.value === 'cover' ? 'cover' : 'contain';
    imgEl.style.width = event.target.value === 'cover' ? '100%' : '';
    imgEl.style.height = event.target.value === 'cover' ? '100%' : '';
  });

  root.addEventListener('click', (event) => {
    if (event.target === root || event.target === stage) closeViewer();
  });

  document.addEventListener('keydown', onKey, true);
}

function onKey(event) {
  if (!isOpen()) return;
  if (anyOverlayOpen() && document.querySelector('.modal-mask.is-open, .drawer-mask.is-open')) return;
  switch (event.key) {
    case 'ArrowLeft':
      event.preventDefault();
      step(-1);
      break;
    case 'ArrowRight':
      event.preventDefault();
      step(1);
      break;
    case 'Escape':
      event.preventDefault();
      closeViewer();
      break;
    case 'f':
    case 'F':
      event.preventDefault();
      toggleFavorite();
      break;
    case 'n':
    case 'N':
      event.preventDefault();
      toggleNsfw();
      break;
    case 'i':
    case 'I':
      event.preventDefault();
      root.dataset.side = root.dataset.side === 'open' ? 'closed' : 'open';
      break;
    default:
      break;
  }
}

export function isOpen() {
  return Boolean(root && root.classList.contains('is-open'));
}

export function currentViewerId() {
  return currentId;
}

/** 打开查看器：从卡片位置做共享元素转场。 */
export async function openViewer(id, { fromCard = null } = {}) {
  const item = state.items.find((row) => row.id === id);
  if (!item) return;
  initViewer();
  if (isOpen()) {
    switchTo(id, id > currentId ? 'next' : 'prev', { animate: true });
    return;
  }

  const card = fromCard || document.querySelector(`.media-card[data-id="${id}"] img`);
  const fromImg = card?.tagName === 'IMG' ? card : card?.querySelector?.('img');

  // 先用卡片当前缩略图占位，原图到货后替换 —— 共享元素动画期间不会白屏
  const thumb = fromImg?.src || cachedThumb(id) || '';
  imgEl.src = thumb || '';
  figure.classList.toggle('is-loaded', Boolean(thumb));
  root.style.setProperty('--ox', '50%');
  root.style.setProperty('--oy', '50%');

  const first = fromImg?.getBoundingClientRect();
  if (first) {
    const cx = ((first.left + first.width / 2) / window.innerWidth) * 100;
    const cy = ((first.top + first.height / 2) / window.innerHeight) * 100;
    root.style.setProperty('--ox', `${cx.toFixed(2)}%`);
    root.style.setProperty('--oy', `${cy.toFixed(2)}%`);
  }

  currentId = id;
  store.setActive(id);
  renderSide(item);
  renderFoot(item);
  updateAnalyzer(item);

  const cardEl = fromImg?.closest?.('.media-card') || null;
  if (cardEl) {
    await sharedSwap(cardEl, figure, () => {
      root.classList.add('is-open');
    });
  } else {
    await runTransition(
      () => {
        root.classList.add('is-open');
      },
      { variant: 'shared' }
    );
  }
  figure.dataset.dir = 'none';
  figure.classList.remove('is-swapping');

  document.getElementById('viewer-close')?.focus({ preventScroll: true });

  // 原图渐进加载
  loadFull(item).then((src) => {
    if (!src || currentId !== id) return;
    if (imgEl.src === src) return;
    const preload = new Image();
    preload.onload = () => {
      imgEl.src = src;
      figure.classList.add('is-loaded');
      updateZoomHint(item);
    };
    preload.onerror = () => toast('原图读取失败', { tone: 'err' });
    preload.src = src;
  });
  prefetchAdjacent(state.items[state.items.indexOf(item) + 1]);
}

export function closeViewer() {
  if (!isOpen()) return;
  const id = currentId;
  const cardImg = document.querySelector(`.media-card[data-id="${id}"] img`);
  const cardEl = cardImg?.closest?.('.media-card') || null;
  const mutate = () => {
    root.classList.remove('is-open');
  };
  if (cardEl) {
    sharedSwap(figure, cardEl, mutate);
  } else {
    mutate();
  }
  currentId = null;
  store.setActive(null);
  const search = $('#search-input');
  if (search) search.focus({ preventScroll: true });
}

function step(delta) {
  const items = state.items;
  const index = items.findIndex((row) => row.id === currentId);
  if (index === -1) return;
  const next = items[index + delta];
  if (!next) {
    if (state.cursor && delta > 0) {
      store.loadMore().then(() => {
        const grown = state.items;
        const found = grown[grown.indexOf(grown.find((r) => r.id === currentId)) + delta];
        if (found) switchTo(found.id, delta > 0 ? 'next' : 'prev');
      });
      return;
    }
    toast(delta > 0 ? '已是最后一张' : '已是第一张', { tone: 'info', duration: 1500 });
    return;
  }
  switchTo(next.id, delta > 0 ? 'next' : 'prev');
}

function switchTo(id, dir) {
  const item = state.items.find((row) => row.id === id);
  if (!item) return;
  direction = dir;
  currentId = id;
  store.setActive(id);
  figure.dataset.dir = dir;
  figure.classList.remove('is-swapping');
  void figure.offsetWidth;
  figure.classList.add('is-swapping');
  const seq = ++loadSeq;

  const thumb = cachedThumb(id);
  if (thumb) {
    imgEl.src = thumb;
    figure.classList.add('is-loaded');
  } else {
    figure.classList.remove('is-loaded');
  }
  renderSide(item);
  renderFoot(item);
  updateAnalyzer(item);

  loadFull(item).then((src) => {
    if (!src || seq !== loadSeq) return;
    const preload = new Image();
    preload.onload = () => {
      if (seq !== loadSeq) return;
      imgEl.src = src;
      figure.classList.add('is-loaded');
      figure.classList.remove('is-swapping');
      updateZoomHint(item);
    };
    preload.src = src;
  });
  prefetchAdjacent(state.items[state.items.findIndex((row) => row.id === id) + 1]);
}

/** 分析框读数：全部来自真实元数据，不编造 */
function updateAnalyzer(item) {
  if (!analyzerEl || !item) return;
  const tl = analyzerEl.querySelector('[data-coord="tl"]');
  const br = analyzerEl.querySelector('[data-coord="br"]');
  if (tl) {
    const ext = (item.ext || '').toUpperCase();
    tl.textContent = `ORIGIN 0,0${ext ? ` · ${ext}` : ''}`;
  }
  if (br) {
    br.textContent = item.width && item.height ? `W ${item.width} · H ${item.height}` : 'DIM UNKNOWN';
  }
}

function updateZoomHint(item) {
  const box = figure.getBoundingClientRect();
  if (imgEl.naturalWidth && box.width) {
    const ratio = imgEl.naturalWidth / imgEl.naturalHeight;
    imgEl.style.maxWidth = ratio > 1 ? '100%' : 'auto';
  }
}

function renderFoot(item) {
  const items = state.items;
  const index = items.findIndex((row) => row.id === currentId) + 1;
  const total = state.filtered || items.length;
  footEl.innerHTML = `
    <span><b>${String(index).padStart(2, '0')}</b> / ${total}</span>
    <span>${esc(fmtBytes(item.size))}</span>
    <span>${item.width && item.height ? `${item.width} × ${item.height}` : '尺寸未知'}</span>
    <span class="fill"></span>
    <kbd>←</kbd><kbd>→</kbd><span>切换</span>
    <kbd>F</kbd><span>收藏</span>
    <kbd>N</kbd><span>敏感</span>
    <kbd>Esc</kbd><span>关闭</span>
  `;
  const code = topCode?.querySelector('b');
  if (code) code.textContent = codeOf(item.id);
  const prev = $('#viewer-prev');
  const next = $('#viewer-next');
  if (prev) prev.disabled = index === 1;
  if (next) next.disabled = index >= total && !state.cursor;
}

function renderSide(item) {
  const extra = item.extra && typeof item.extra === 'object' ? item.extra : {};
  const extraRows = Object.entries(extra)
    .filter(([, value]) => value !== null && value !== undefined && String(value).trim() !== '')
    .slice(0, 14)
    .map(
      ([key, value]) => `
      <div class="kv-row"><span class="k">${esc(key)}</span><span class="v is-mono" title="${esc(value)}">${esc(
        Array.isArray(value) ? value.join(', ') : String(value)
      )}</span></div>`
    )
    .join('');

  sideBody.innerHTML = `
    <div class="insp-block" style="padding-top:0">
      <div class="insp-block-head">
        <span class="no">${String(item.id).padStart(4, '0')}</span>
        <span class="u-label">Asset</span>
        <span class="spacer"></span>
        ${item.favorite ? `<span class="badge is-accent">收藏</span>` : ''}
        ${item.nsfw ? `<span class="badge is-sensitive">敏感</span>` : `<span class="badge is-ok">SFW</span>`}
      </div>
      <div class="kv-list">
        <div class="kv-row"><span class="k">来源</span><span class="v">${esc(item.source || '—')}</span></div>
        <div class="kv-row"><span class="k">创建</span><span class="v is-mono">${esc(fmtTime(item.created_at))}</span></div>
        <div class="kv-row"><span class="k">尺寸</span><span class="v">${item.width && item.height ? `${item.width} × ${item.height}` : '—'}</span></div>
        <div class="kv-row"><span class="k">大小</span><span class="v">${esc(fmtBytes(item.size))}</span></div>
        <div class="kv-row"><span class="k">判定</span><span class="v">${item.nsfw_src === 'manual' ? '人工标记' : item.nsfw_src === 'rule' ? '规则判定' : '未判定'}</span></div>
      </div>
    </div>

    <div class="insp-block">
      <div class="insp-block-head"><span class="no">01</span><span class="u-label">Prompt</span><span class="spacer"></span>
        <button class="btn is-icon is-quiet is-sm" type="button" data-vact="copy-prompt" aria-label="复制" data-tip="复制">
          ${icon('copy')}
        </button>
      </div>
      <div class="prompt-box ${item.prompt ? '' : 'is-empty'}">${item.prompt ? esc(item.prompt) : '该资产没有提示词记录'}</div>
    </div>

    <div class="insp-block">
      <div class="insp-block-head"><span class="no">02</span><span class="u-label">Parameters</span></div>
      <div class="spec-grid">
        <div class="spec-cell"><b>Model</b><span>${esc(shortModel(item.model))}</span></div>
        <div class="spec-cell"><b>Steps</b><span>${item.steps ?? '—'}</span></div>
        <div class="spec-cell"><b>Scale</b><span>${item.scale ?? '—'}</span></div>
        <div class="spec-cell"><b>Sampler</b><span>${esc(item.sampler || '—')}</span></div>
        <div class="spec-cell"><b>Seed</b><span>${esc(item.seed ?? '—')}</span></div>
        <div class="spec-cell"><b>Transport</b><span>${esc(item.transport || '—')}</span></div>
      </div>
    </div>

    <div class="insp-block">
      <div class="insp-block-head"><span class="no">03</span><span class="u-label">File</span></div>
      <div class="kv-list">
        <div class="kv-row"><span class="k">Name</span><span class="v is-mono" title="${esc(item.name)}">${esc(item.name)}</span></div>
        <div class="kv-row"><span class="k">Ext</span><span class="v is-mono">${esc(item.ext || '—')}</span></div>
        <div class="kv-row"><span class="k">Modified</span><span class="v is-mono">${esc(fmtTime(item.mtime_ns / 1e6))}</span></div>
      </div>
    </div>

    ${extraRows ? `
    <div class="insp-block">
      <div class="insp-block-head"><span class="no">04</span><span class="u-label">Extra</span></div>
      <div class="kv-list">${extraRows}</div>
    </div>` : ''}
  `;

  sideBody.querySelector('[data-vact="copy-prompt"]')?.addEventListener('click', async () => {
    if (!item.prompt) return toast('没有可复制的提示词', { tone: 'warn' });
    try {
      await navigator.clipboard.writeText(item.prompt);
      toast('提示词已复制', { tone: 'ok' });
    } catch {
      toast('剪贴板不可用（iframe 权限受限）', { tone: 'err' });
    }
  });

  const foot = document.getElementById('viewer-side-foot');
  foot.innerHTML = `
    <button class="btn is-sm" type="button" data-vact="fav" aria-pressed="${item.favorite}">
      ${icon(item.favorite ? 'star-fill' : 'star')}${item.favorite ? '取消收藏' : '收藏'}
    </button>
    <button class="btn is-sm" type="button" data-vact="nsfw">
      ${icon(item.nsfw ? 'unlock' : 'lock')}${item.nsfw ? '标为 SFW' : '标为敏感'}
    </button>
    <button class="btn is-sm is-wide ${state.route === 'trash' ? 'is-primary' : 'is-danger'}" type="button" data-vact="${state.route === 'trash' ? 'restore' : 'delete'}">
      ${state.route === 'trash' ? '恢复此项' : '移入回收站'}
    </button>
  `;
  foot.querySelector('[data-vact="fav"]')?.addEventListener('click', toggleFavorite);
  foot.querySelector('[data-vact="nsfw"]')?.addEventListener('click', toggleNsfw);
  foot.querySelector('[data-vact="delete"]')?.addEventListener('click', async () => {
    const ok = await store.deleteItems([currentId]);
    if (ok) {
      toast('已移入回收站', { tone: 'ok' });
      closeViewer();
    }
  });
  foot.querySelector('[data-vact="restore"]')?.addEventListener('click', async () => {
    await store.restoreItems([currentId]);
    toast('已恢复', { tone: 'ok' });
    closeViewer();
  });
}

async function toggleFavorite() {
  const item = state.items.find((row) => row.id === currentId);
  if (!item) return;
  const target = !item.favorite;
  const ok = await store.mutateFavorite(currentId, target);
  if (ok) {
    toast(target ? '已收藏' : '已取消收藏', { tone: 'ok', duration: 1600 });
    renderSide({ ...item, favorite: target });
  }
}

async function toggleNsfw() {
  const item = state.items.find((row) => row.id === currentId);
  if (!item) return;
  const target = !item.nsfw;
  const ok = await store.mutateNsfw(currentId, target);
  if (ok) {
    toast(target ? '已标记为敏感' : '已标记为 SFW', { tone: 'ok', duration: 1600 });
    renderSide({ ...item, nsfw: target, nsfw_src: 'manual' });
  }
}
